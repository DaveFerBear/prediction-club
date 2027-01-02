import { prisma, type Prisma } from '@prediction-club/db';
import { slugify } from '@prediction-club/shared';
import { activeRoundWhere, effectiveRoundStatus } from '@/lib/round-status';
import { memberAlias } from '@/lib/display-name';
import { aiModelForClub } from '@/lib/ai-managers';
import { searchPublicClubs } from '@/lib/public-club-search';
import type { ClubSort, DirectoryPerformance } from '@/lib/club-directory';
import { loadDirectoryPerformance } from '@/lib/club-rankings';
import { PICK_WINDOW_DAYS } from '@/lib/performance';

function withAiModel<T extends { slug: string }>(club: T) {
  return { ...club, aiModel: aiModelForClub(club.slug) };
}

export interface CreateClubInput {
  name: string;
  slug?: string;
  description?: string;
  isPublic?: boolean;
}

export interface ListClubsInput {
  page?: number;
  pageSize?: number;
  userId: string;
}

export interface ListPublicClubsInput {
  page?: number;
  pageSize?: number;
  query?: string;
  sort?: ClubSort;
}

export interface UpdateClubInput {
  name: string;
  description?: string | null;
  isPublic: boolean;
}

// An inaccessible slug and an unknown slug both miss the same query.
export function visibleClubWhere(
  slug: string,
  viewerId: string | null
): Prisma.ClubWhereUniqueInput {
  if (!viewerId) return { slug, isPublic: true };
  return {
    slug,
    OR: [{ isPublic: true }, { members: { some: { userId: viewerId, status: 'ACTIVE' } } }],
  };
}

export class ClubController {
  static async isAdmin(clubId: string, userId: string) {
    const member = await prisma.clubMember.findFirst({
      where: {
        clubId,
        userId,
        status: 'ACTIVE',
        role: 'ADMIN',
      },
    });

    return !!member;
  }

  static async getActiveMembers(clubId: string) {
    return prisma.clubMember.findMany({
      where: {
        clubId,
        status: 'ACTIVE',
      },
      select: {
        userId: true,
      },
    });
  }

  static async requireAdmin(clubId: string, userId: string) {
    const isAdmin = await this.isAdmin(clubId, userId);
    if (!isAdmin) {
      throw new ClubError('FORBIDDEN', 'Only club admins can perform this action');
    }
  }

  /**
   * Create a new club
   */
  static async create(input: CreateClubInput, userId: string) {
    const { name, description, isPublic = false } = input;
    const slug = input.slug || slugify(name);

    // Check if slug is already taken
    const existingClub = await prisma.club.findUnique({
      where: { slug },
    });

    if (existingClub) {
      throw new ClubError('SLUG_TAKEN', 'This club slug is already taken');
    }

    return prisma.$transaction(async (tx) => {
      const createdClub = await tx.club.create({
        data: {
          name,
          slug,
          description,
          isPublic,
          createdByUserId: userId,
          members: {
            create: {
              userId,
              role: 'ADMIN',
              status: 'ACTIVE',
            },
          },
        },
      });

      return createdClub;
    });
  }

  /**
   * List clubs with pagination
   */
  static async listForUser(input: ListClubsInput) {
    const { page = 1, pageSize = 10, userId } = input;
    const skip = (page - 1) * pageSize;
    const where = {
      members: { some: { userId, status: 'ACTIVE' as const } },
    };

    const [clubs, total] = await Promise.all([
      prisma.club.findMany({
        where,
        skip,
        take: pageSize,
        orderBy: { createdAt: 'desc' },
        include: {
          _count: {
            select: { members: { where: { status: 'ACTIVE' } }, predictionRounds: true },
          },
        },
      }),
      prisma.club.count({ where }),
    ]);

    return {
      items: clubs.map(withAiModel),
      total,
      page,
      pageSize,
      hasMore: skip + clubs.length < total,
    };
  }

  static async listPublic(input: ListPublicClubsInput = {}) {
    const { page = 1, pageSize = 36, sort } = input;
    const skip = (page - 1) * pageSize;
    const query = input.query?.trim();
    const where = { isPublic: true };
    const orderBy = [
      { createdAt: 'desc' },
      { id: 'asc' },
    ] satisfies Prisma.ClubOrderByWithRelationInput[];
    let matches = query
      ? await searchPublicClubs(query, sort === 'newest' ? 'newest' : 'relevance')
      : null;
    let performanceByClub: Map<string, DirectoryPerformance> | undefined;
    if (sort === 'return-30d' || sort === 'return-all') {
      if (!matches) {
        const candidates = await prisma.club.findMany({ where, orderBy, select: { id: true } });
        matches = candidates.map(({ id }) => id);
      }
      const scores = await loadDirectoryPerformance(
        matches,
        sort === 'return-all' ? null : PICK_WINDOW_DAYS
      );
      // Stable sort preserves relevance, recency and ID order for equal or missing scores.
      matches.sort((a, b) => {
        const left = scores.get(a)?.simpleReturn;
        const right = scores.get(b)?.simpleReturn;
        if (left == null) return right == null ? 0 : 1;
        return right == null ? -1 : right - left;
      });
      performanceByClub = scores;
    }
    const pageIds = matches?.slice(skip, skip + pageSize);

    const [clubs, total] = await Promise.all([
      prisma.club.findMany({
        where: pageIds ? { ...where, id: { in: pageIds } } : where,
        skip: pageIds ? 0 : skip,
        take: pageSize,
        orderBy,
        include: {
          _count: {
            select: { members: { where: { status: 'ACTIVE' } }, predictionRounds: true },
          },
        },
      }),
      matches ? matches.length : prisma.club.count({ where }),
    ]);

    if (pageIds) {
      const position = new Map(pageIds.map((id, index) => [id, index]));
      clubs.sort((a, b) => position.get(a.id)! - position.get(b.id)!);
    }

    return {
      performanceByClub,
      items: clubs.map(withAiModel),
      total,
      page,
      pageSize,
      hasMore: skip + clubs.length < total,
    };
  }

  static async getVisibleClubId(slug: string, viewerId: string | null) {
    const club = await prisma.club.findUnique({
      where: visibleClubWhere(slug, viewerId),
      select: { id: true },
    });
    if (!club) throw new ClubError('NOT_FOUND', 'Club not found');
    return club.id;
  }

  static async getForViewer(slug: string, viewerId: string | null) {
    const club = await this.getDetails(visibleClubWhere(slug, viewerId));
    const member = club.members.some(({ userId }) => userId === viewerId);
    return {
      ...withAiModel(club),
      activePredictionCount: await prisma.predictionRound.count({
        where: { clubId: club.id, ...activeRoundWhere },
      }),
      predictionRounds: club.predictionRounds.map(({ settledAt, ...round }) => ({
        ...round,
        status: effectiveRoundStatus({ ...round, settledAt }),
      })),
      members: club.members.map(({ id, role, user }) => ({
        role,
        user: {
          ...user,
          displayName: memberAlias(id),
          walletAddress: member ? user.walletAddress : null,
        },
      })),
    };
  }

  // Internal callers authorize a separate wallet or admin operation against this roster.
  static getBySlug(slug: string) {
    return this.getDetails({ slug });
  }

  private static async getDetails(where: Prisma.ClubWhereUniqueInput) {
    const club = await prisma.club.findUnique({
      where,
      include: {
        members: {
          where: { status: 'ACTIVE' },
          include: {
            user: {
              select: {
                id: true,
                walletAddress: true,
              },
            },
          },
        },
        predictionRounds: {
          orderBy: { createdAt: 'desc' },
          take: 10,
          select: { id: true, marketTitle: true, status: true, settledAt: true, stakeTotal: true },
        },
        _count: {
          select: {
            members: { where: { status: 'ACTIVE' } },
            predictionRounds: true,
          },
        },
      },
    });

    if (!club) {
      throw new ClubError('NOT_FOUND', 'Club not found');
    }

    return club;
  }

  /**
   * Update club details (admin only)
   */
  static async updateDetails(slug: string, input: UpdateClubInput, userId: string) {
    const club = await prisma.club.findUnique({
      where: { slug },
    });

    if (!club) {
      throw new ClubError('NOT_FOUND', 'Club not found');
    }

    const isAdmin = await ClubController.isAdmin(club.id, userId);

    if (!isAdmin) {
      throw new ClubError('FORBIDDEN', 'Only club admins can update club details');
    }

    const updatedClub = await prisma.club.update({
      where: { id: club.id },
      data: {
        name: input.name,
        description: input.description ?? null,
        isPublic: input.isPublic,
      },
    });

    return updatedClub;
  }
}

export class ClubError extends Error {
  constructor(
    public code: string,
    message: string
  ) {
    super(message);
    this.name = 'ClubError';
  }
}
