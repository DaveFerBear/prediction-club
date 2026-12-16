#!/usr/bin/env bash
# No inherited database settings, credentials or TCP listener. One new database per test file.
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ -z "${PC_TEST_CLEAN:-}" ]]; then
  exec env -i PATH="$PATH" HOME="$HOME" LC_ALL=C TZ=UTC PC_TEST_CLEAN=1 CHECKPOINT_DISABLE=1 \
    bash tests/regression/run.sh "$@"
fi

dir=$(mktemp -d /tmp/pc-qa.XXXXXXXX)
dir=$(cd "$dir" && pwd -P)
cleanup() {
  if [[ -f "$dir/pg/postmaster.pid" ]]; then
    pg_ctl -D "$dir/pg" -m fast -w stop >/dev/null || return
  fi
  rm -rf -- "$dir"
}
trap cleanup EXIT

export PGHOST="$dir" PGPORT=5432 PGUSER=fixture PGDATABASE=postgres
initdb -D "$dir/pg" --auth-local=trust --auth-host=reject --encoding=UTF8 --no-sync -U fixture >/dev/null
pg_ctl -D "$dir/pg" -l "$dir/pg.log" -o "-h '' -k $dir -p 5432 -F" -w start >/dev/null
# Generate the schema from scratch. The project's seed and migration commands never run.
(
  cd packages/db
  DATABASE_URL=postgresql://fixture@127.0.0.1:1/unused node ../../node_modules/prisma/build/index.js \
    migrate diff --from-empty --to-schema prisma/schema.prisma --script
) | psql -X -q -v ON_ERROR_STOP=1

files=(tests/regression/*.test.cjs)
if [[ ${1:-} == --acceptance ]]; then files=(tests/regression/acceptance.cjs); shift; fi
for file in "${files[@]}"; do
  db=$(basename "$file" .cjs)
  createdb -T postgres "${db%.test}"
done
export TSX_TSCONFIG_PATH="$PWD/apps/web/tsconfig.json"
node --import tsx --test "$@" "${files[@]}"
