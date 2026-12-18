import { randomUUID } from 'node:crypto';
import { prisma, Prisma } from '@prediction-club/db';
import { ClubController } from './ClubController';

export interface ApplyInput {
  clubSlug: string;
  userId: string;
  message?: string;
}

export interface ReviewInput {
  clubSlug: string;
  applicationId: string;
  adminUserId: string;
  decision: 'approve' | 'decline';
}

export interface ListApplicationsInput {
  clubSlug: string;
  status?: 'PENDING' | 'APPROVED' | 'REJECTED';
  page?: number;
  pageSize?: number;
}

export class ApplicationController {
  /**
   * List applications for a club
   */
  static async list(input: ListApplicationsInput) {
    const { clubSlug, status, page = 1, pageSize = 20 } = input;

    const club = await prisma.club.findUnique({
      where: { slug: clubSlug },
    });

    if (!club) {
      throw new ApplicationError('CLUB_NOT_FOUND', 'Club not found');
    }

    const skip = (page - 1) * pageSize;
    const where: Record<string, unknown> = { clubId: club.id };

    if (status) {
      where.status = status;
    }

    const [applications, total] = await Promise.all([
      prisma.application.findMany({
        where,
        skip,
        take: pageSize,
        orderBy: { createdAt: 'desc' },
        include: {
          user: {
            select: {
              id: true,
              walletAddress: true,
              email: true,
            },
          },
        },
      }),
      prisma.application.count({ where }),
    ]);

    return {
      items: applications,
      total,
      page,
      pageSize,
      hasMore: skip + applications.length < total,
    };
  }

  static async viewerApplication(slug: string, userId: string) {
    const row = await prisma.application.findFirst({
      where: { userId, club: { slug } },
      select: { id: true, status: true },
    });
    return { status: row?.status ?? null, id: row?.status === 'PENDING' ? row.id : undefined };
  }

  static async cancel(clubSlug: string, applicationId: string, userId: string) {
    // A review and a cancellation compete for the same pending row. A later
    // request gets a new ID, so an old tab cannot cancel it.
    const { count } = await prisma.application.deleteMany({
      where: { id: applicationId, userId, status: 'PENDING', club: { slug: clubSlug } },
    });
    return count === 1;
  }

  static async apply({ clubSlug, userId, message }: ApplyInput) {
    const club = await prisma.club.findUnique({
      where: { slug: clubSlug },
      select: { id: true, members: { where: { userId }, select: { userId: true } } },
    });
    if (!club) throw new ApplicationError('CLUB_NOT_FOUND', 'Club not found');
    if (club.members.length) {
      throw new ApplicationError('ALREADY_MEMBER', 'You are already a member of this club');
    }

    const key = { clubId: club.id, userId };
    const pending = new ApplicationError('APPLICATION_PENDING', 'Your request is already pending.');
    const prior = await prisma.application.findUnique({
      where: { clubId_userId: key },
      select: { id: true, status: true },
    });
    if (prior) {
      if (prior.status !== 'REJECTED') throw pending;
      // A stale review link must never decide a new request.
      const [reopened] = await prisma.application.updateManyAndReturn({
        where: { id: prior.id, status: 'REJECTED' },
        data: {
          id: randomUUID(),
          status: 'PENDING',
          message: message ?? null,
          createdAt: new Date(),
        },
      });
      if (!reopened) throw pending;
      return reopened;
    }
    try {
      return await prisma.application.create({ data: { ...key, message } });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw pending;
      throw error;
    }
  }

  static async review({ clubSlug, applicationId, adminUserId, decision }: ReviewInput) {
    const clubId = await ClubController.getVisibleClubId(clubSlug, adminUserId);
    if (!(await ClubController.isAdmin(clubId, adminUserId))) {
      throw new ApplicationError('FORBIDDEN', 'Only club admins can review applications');
    }

    try {
      return await prisma.$transaction(async (tx) => {
        // Only one reviewer can transition this pending request. A failed
        // membership insert must also undo approval.
        const key = { id: applicationId, clubId };
        const [application] = await tx.application.updateManyAndReturn({
          where: {
            ...key,
            status: 'PENDING',
            club: { members: { some: { userId: adminUserId, role: 'ADMIN', status: 'ACTIVE' } } },
          },
          data: { status: decision === 'approve' ? 'APPROVED' : 'REJECTED' },
        });
        if (!application) {
          const existing = await tx.application.findUnique({ where: key, select: { id: true } });
          if (!existing)
            throw new ApplicationError('APPLICATION_NOT_FOUND', 'Application not found');
          throw new ApplicationError('INVALID_STATUS', 'This request has already been reviewed.');
        }
        if (decision === 'decline') return { application, membership: null };
        const membership = await tx.clubMember.create({
          data: { clubId, userId: application.userId, role: 'MEMBER', status: 'ACTIVE' },
        });
        return { application, membership };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw new ApplicationError('INVALID_STATUS', 'The applicant is already a member.');
      throw error;
    }
  }
}

export class ApplicationError extends Error {
  constructor(
    public code: string,
    message: string
  ) {
    super(message);
    this.name = 'ApplicationError';
  }
}
