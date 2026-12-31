# The database

Postgres on Supabase. Two places hold its definition:

| Where | What |
|---|---|
| `supabase/schema.sql` | The whole database in one file: tables, functions, row-level security, access rules, storage buckets and the app's reference rows. Its fourth line, `-- Migrations through: <version>`, says how new it is. |
| `supabase/migrations/` | Changes made after that file was written, one file each, named `<14-digit version>_<name>.sql`. Empty when the file is current. |

## A new database

Apply `supabase/schema.sql` once to a new, empty Supabase project (the SQL editor, or `psql "<connection string>" -f supabase/schema.sql`), then run any migrations with `pnpm db:migrate`. On HighLevel AI Studio the `/setup` page does both: `docs/self-host-ai-studio.md`.

## Changing the database

Add a migration to `supabase/migrations/` with a version later than every other and later than the schema file's. Do not edit `schema.sql` by hand and do not edit a migration that an install has run.

- `pnpm db:push` (or `db:migrate`) runs the migrations an install has not run.
- An install set up through `/setup` is offered them on its `/setup` page (`lib/setup/upgrades.ts`).
- A migration runs inside one transaction: no `begin`/`commit` of its own and no `CONCURRENTLY`.

## Rebuilding the one file

`scripts/tanstack/schema-file.mjs` writes `schema.sql` from a database. There are two ways to give it one:

- **From the linked Supabase project** (`node scripts/tanstack/schema-file.mjs`): the project must already have every migration.
- **On this computer, with no project** (`scripts/tanstack/schema-rebuild.sh`): a throwaway Postgres is loaded with the current `schema.sql`, the migrations are applied in order and the file is written again from the result. It needs Postgres 17 or newer with pgvector (`brew install postgresql@18 pgvector`).

`scripts/tanstack/schema-rebuild.sh --squash` also removes the migrations the file now holds. Squash only what every install has already run, then set `UPGRADE_FLOOR` in `lib/setup/upgrades.ts` to the file's new version: an install older than the floor is not offered the removed files and has to be updated with the release before the squash first.

## Tests

`test/helpers/schema-sql.ts` reads tables, columns, indexes and functions out of `schema.sql` for tests that check the code against the database's shape. `test/setup-upgrades.test.ts` checks that every migration is newer than the schema file and has a version of its own.

`test/sql/run.sh` runs the functions that hold the money rules of paid runs (`test/sql/checked.mjs` names them) on a throwaway Postgres on this computer: what each answers and writes, and many calls at the same moment. It also checks what deleting an account leaves of the HighLevel connections it was on (`test/sql/location-accounts.sql`). It then writes a mark of each function, and of the tables they work on, to `test/sql/checked.json`. The unit tests have no Postgres, so `test/sql-checked.test.ts` compares the marks and fails when one of them was changed since: run the script again. In the unit tests, `test/helpers/paid-runs-db.ts` plays the two functions that put a run's price aside, with the same rules.
