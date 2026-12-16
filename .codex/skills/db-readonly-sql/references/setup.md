# Provision the Neon reader

The database owner runs these steps once on the intended branch and database. Agents must never run this setup during a lookup. Follow [Neon's restricted role procedure](https://neon.com/docs/manage/roles#create-a-restricted-role-without-exposing-its-password) to keep the real password out of SQL history.

## Create the role with login disabled

Connect as the owner in `psql`. Check the target with `\conninfo`. If the role already exists, stop and review its privileges before reusing it. These column grants support counts and operational status checks. Omit any grants you don't need.

```sql
\set ON_ERROR_STOP on
BEGIN;
SELECT gen_random_uuid()::text AS throwaway \gset
CREATE ROLE prediction_club_reader NOLOGIN NOINHERIT PASSWORD :'throwaway';
\unset throwaway
ALTER ROLE prediction_club_reader SET default_transaction_read_only = on;
ALTER ROLE prediction_club_reader SET statement_timeout = '10s';
GRANT CONNECT ON DATABASE :"DBNAME" TO prediction_club_reader;
GRANT USAGE ON SCHEMA public TO prediction_club_reader;
GRANT SELECT ("createdAt") ON public."User" TO prediction_club_reader;
GRANT SELECT (id, "isPublic", "createdAt") ON public."Club" TO prediction_club_reader;
GRANT SELECT ("clubId", role, status, "joinedAt") ON public."ClubMember" TO prediction_club_reader;
GRANT SELECT ("clubId", status, "createdAt") ON public."Application" TO prediction_club_reader;
GRANT SELECT (status, "createdAt") ON public."Verification" TO prediction_club_reader;
GRANT SELECT ("clubId", "provisioningStatus", "isDisabled", "provisionedAt")
  ON public."ClubWallet" TO prediction_club_reader;
GRANT SELECT (id, "clubId", status, "createdAt", "marketEndAt", "resolvedAt", "settledAt")
  ON public."PredictionRound" TO prediction_club_reader;
GRANT SELECT ("predictionRoundId", "orderId", "orderStatus", "orderCreatedAt", "settledAt")
  ON public."PredictionRoundMember" TO prediction_club_reader;
GRANT SELECT ("predictionRoundId", "clubId", type, asset, "createdAt")
  ON public."LedgerEntry" TO prediction_club_reader;
COMMIT;
```

Check effective privileges, including grants to `PUBLIC`. The first query should return zero rows. Compare the second query's readable columns with the grants above. Investigate unexpected access before enabling login.

```sql
SELECT c.relname
FROM pg_class c
WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m','f')
  AND (has_table_privilege('prediction_club_reader', c.oid, 'SELECT,DELETE,TRUNCATE,TRIGGER')
    OR has_any_column_privilege('prediction_club_reader', c.oid, 'INSERT,UPDATE'));

SELECT c.relname, array_agg(a.attname ORDER BY a.attnum) AS readable_columns
FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m','f')
  AND a.attnum > 0 AND NOT a.attisdropped
  AND has_column_privilege('prediction_club_reader', c.oid, a.attnum, 'SELECT')
GROUP BY c.relname ORDER BY c.relname;
```

For other lookups, have the owner review the Prisma schema and grant only the additional safe columns needed. Keep the role free of other role memberships. Avoid blanket grants, automatic grants on future tables and access to credentials or personal data.

## Enable login and verify

In the Neon Console, reset the password for `prediction_club_reader` on this branch. Only after the reset succeeds, run the following as the owner.

```sql
ALTER ROLE prediction_club_reader LOGIN;
```

Save the reader's Neon connection string with `sslmode=verify-full` as `DATABASE_READONLY_URL` in the shell environment or the ignored repository-root `.env`. Keep it out of chat, command arguments and version control. Leave the application's `DATABASE_URL` unchanged.

Run this from the repository root. Expect one count of unsubmitted member orders in unsettled pending rounds with only pUSD commits. This measures recorded intent, independent of live exchange status or worker eligibility.

```bash
node .codex/skills/db-readonly-sql/scripts/query.cjs <<'SQL'
SELECT count(*) AS unsubmitted_orders
FROM public."PredictionRoundMember" m
JOIN public."PredictionRound" r ON r.id = m."predictionRoundId"
WHERE r.status = 'PENDING' AND r."settledAt" IS NULL
  AND m."orderId" IS NULL AND m."orderStatus" IS NULL
  AND (SELECT bool_and(l.asset = 'pUSD') FROM public."LedgerEntry" l
       WHERE l."predictionRoundId" = r.id AND l.type = 'COMMIT')
SQL
```
