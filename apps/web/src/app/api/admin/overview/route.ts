import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { loadAdminOverview } from '@/lib/admin-overview';
import {
  apiResponse,
  forbiddenError,
  serverError,
  unauthorizedError,
  validationError,
} from '@/lib/api';
import { getCurrentUser } from '@/lib/auth';
import { isSystemAdmin } from '@/lib/system-admin';

export const dynamic = 'force-dynamic';

const querySchema = z.object({
  range: z.enum(['24h', '7d', '30d']).default('7d'),
  filter: z.enum(['all', 'placed', 'unfilled']).default('all'),
  page: z.coerce.number().int().positive().safe().default(1),
});

export async function GET(request: NextRequest) {
  try {
    const user = await getCurrentUser(request);
    if (!user) return unauthorizedError();
    if (!isSystemAdmin(user.id)) return forbiddenError();

    const query = querySchema.safeParse(Object.fromEntries(request.nextUrl.searchParams));
    if (!query.success) return validationError('Invalid overview filters.');
    return apiResponse(await loadAdminOverview(query.data));
  } catch {
    return serverError('Could not load the system overview.');
  }
}
