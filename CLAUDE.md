# Working on TeamSpace

Read docs/foundations.md first. Rules that keep schools isolated:

- Page and API code reaches member data only through `withUser(userId, fn)` (src/server/db). Never
  use `asSystem()` / the owner connection to serve a member's request.
- Every new table in `public` needs RLS enabled and policies, in a hand-written SQL migration
  (`npx drizzle-kit generate --custom --name <name>`), plus explicit grants to `teamspace_app`.
  tests/guardrails.test.ts fails otherwise.
- Every school-owned row carries `school_id`; links between school-owned rows use composite
  foreign keys on `(school_id, id)`.
- Add a cross-school test to tests/tenant-isolation.test.ts for every new tenant table.
- New background work: declare the queue in src/server/jobs/queues.ts and a handler in
  src/worker/handlers.ts. Send jobs with `enqueueInTx` inside the request's transaction.
- Secrets live only in Infisical (docs/secrets.md). Never add `.env` files or hard-coded keys; add
  new keys to the catalogue in docs/secrets.md and to all three Infisical environments.
- After editing src/server/db/schema.ts run `npm run db:generate`; CI checks they are in sync.

@AGENTS.md
