import { prisma } from '../src';
import { initialAccounts, seedXAccounts } from './x-account-seed';

async function main() {
  if (process.argv.includes('--apply')) {
    if (!process.env.DATABASE_URL) throw new Error('Missing DATABASE_URL');
    console.log(await seedXAccounts(prisma));
    return;
  }
  const rows = initialAccounts();
  console.log({
    preview: true,
    accounts: rows.length,
    priorities: rows.filter((r) => r.pollMinutes === 20).map((r) => r.handle),
    checksPerDay: rows.reduce((total, r) => total + (r.pollMinutes ? 1440 / r.pollMinutes : 0), 0),
  });
}
main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : 'X account import failed');
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
