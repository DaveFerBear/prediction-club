# Regression tests

Run `yarn test` from the repository root with Node 22.12+, Yarn 1 and local PostgreSQL tools on PATH (including `initdb`, `pg_ctl`, `createdb`, `psql`). Use a non-root account. After installing dependencies, generate the Prisma client once with `DATABASE_URL=postgresql://fixture@127.0.0.1:1/unused yarn db:generate`.

`yarn test:regression` runs only the integration suite. Pass `--test-name-pattern=deposit` to select tests. The runner creates a fresh temporary PostgreSQL cluster with TCP disabled, creates each test database from the current Prisma model, and removes it on exit. The tests use fake sessions, a simulated injected wallet and mock Polygon responses. They do not require project credentials, migrations or a running web server.

Add integration files as `tests/regression/<name>.test.cjs` and require `./fixtures.cjs` first. Each file has a separate database containing one private club, an admin, a member, a nonmember and a pending prediction. Use `@/` for imports from the web workspace.

The ordinary suite includes the original failure cases, including concurrent deposits, private reads, misleading metrics, phantom exposure and worker queue starvation. The seed test starts with empty tables so it can check both initialization and repeat-run refusal.
