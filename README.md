# TeamSpace

A private web app where school alumni, starting with Hastings College football players, reconnect and share photos and videos. Each school is a separate, private community; within a school, members see content from every era.

- Architecture and plan: [docs/architecture.md](docs/architecture.md)
- How the foundations work (tenancy, Row-Level Security, sign-in, jobs, CI): [docs/foundations.md](docs/foundations.md)
- Account setup and first deploy (Infisical, Clerk, Railway, Twilio): [docs/setup.md](docs/setup.md)
- Secrets (Infisical is the source of truth; catalogue of every key): [docs/secrets.md](docs/secrets.md)

Status: Phase 0 (foundations). Next.js + TypeScript web app and a background worker on Railway, Postgres with Row-Level Security, Clerk sign-in.

## Common commands

| Command | What it does |
| --- | --- |
| `npm run dev` / `npm run dev:worker` | Run the web app / worker locally (secrets from Infisical `dev`) |
| `npm test` | Full test suite against a real Postgres |
| `npm run lint`, `npm run typecheck`, `npm run format` | Code quality checks |
| `npm run db:generate` | Create a migration after editing `src/server/db/schema.ts` |
| `npm run db:migrate`, `npm run db:seed` | Apply migrations / create the first school |
