# How the TeamSpace foundations work

This explains what Phase 0 built and why, for a reader who knows application architecture but not
this codebase. The plan it implements is [architecture.md](architecture.md).

## The pieces

```
Railway project (one per environment: production, and one per pull request)
├── web       Next.js app. Pages, server code, every access check.     -> node server.js
├── worker    Background jobs (pg-boss). No web traffic.               -> node dist/worker.mjs
└── Postgres  Data, Row-Level Security policies, and the job queue.
```

Both `web` and `worker` are built from the same `Dockerfile` into one image and differ only in the
start command. Railway's settings for both live in one file, `.railway/railway.ts` (Railway
"infrastructure as code"), applied to each environment with `railway config apply`. Before Railway starts a new version of
either, it runs `node dist/release.mjs`, which:

1. applies any new database migrations (`drizzle/*.sql`),
2. sets the password of the restricted database role the web app uses (web only: the worker runs
   it with `--skip-app-password`, so two deploys can never overwrite each other's password),
3. installs or upgrades the job-queue tables and creates the queues,
4. makes sure the first school (Hastings College, era "Football 1976–1981") exists.

If that step fails, Railway keeps the old version running. It is safe for both services to run it at
once: it takes a database lock, so one waits for the other.

## Folder map

| Path                           | What it is                                                                   |
| ------------------------------ | ---------------------------------------------------------------------------- |
| `src/app/`                     | Pages and API routes (Next.js App Router).                                   |
| `src/proxy.ts`                 | Runs before each request: requires sign-in everywhere except public pages.   |
| `src/server/db/schema.ts`      | Tables and columns (source of truth for migrations).                         |
| `drizzle/`                     | Migrations, as reviewed SQL. `0001_security.sql` holds every RLS policy.     |
| `src/server/db/index.ts`       | `withUser()`: the only way page code reaches member data.                    |
| `src/server/auth/session.ts`   | Maps the Clerk sign-in to our own user row.                                  |
| `src/server/data/`             | Queries used by pages (always inside `withUser`).                            |
| `src/server/jobs/`             | Job catalogue (`queues.ts`) and how the web app sends jobs.                  |
| `src/worker/`                  | The worker process and one handler per queue.                                |
| `scripts/`                     | Deploy step, seed, and admin scripts.                                        |
| `tests/`                       | Tests against a real Postgres, including the cross-school isolation suite.   |
| `.github/workflows/ci.yml`     | Checks every pull request must pass.                                         |

## Data model so far

Phase 0 creates the tenancy core; Phase 1 adds media, invitations and join requests on the same
pattern.

- **schools**: the tenant. Slug is the short name in links (`/s/hastings`).
- **eras**: belong to a school, with a year range.
- **users**: one row per person who has signed in, keyed by Clerk's user ID. Global, because one
  person can belong to several schools.
- **memberships**: user + school + role (`member`, `moderator`, `admin`) + status (`pending`,
  `active`, `suspended`).
- **membership_eras**: which era(s) a member played in, with free-text years and position.
- **audit_log**: append-only record of sensitive actions.
- **invitations** and **join_requests**: how people get in. See [enrollment.md](enrollment.md).
- **media_items** and **media_eras**: photos and videos, and the eras they belong to. Files live in
  Cloudflare R2 and Mux, never in the database. See [media.md](media.md).

Rows that link two school-owned things (a membership to an era) carry `school_id` and use a
**composite foreign key** on `(school_id, id)`. The database therefore refuses, even for the owner, to
attach a Hastings membership to another school's era. That is a structural guarantee, independent
of the access policies below.

## How one school is kept invisible to another

There are three independent layers, so a single mistake does not become a leak.

**1. Two database roles.** The web app connects as `teamspace_app`, a role that owns no tables, is
not a superuser, and cannot bypass Row-Level Security. The worker and the deploy step connect as the
database owner. The web app never holds a connection that can see across schools.

**2. Row-Level Security (RLS) in Postgres.** Every request's database work runs inside
`withUser(userId, ...)`, which opens a transaction and tells Postgres who the user is for that
transaction only (`set_config('app.user_id', ..., true)`). Policies on every table then filter rows.
In plain terms:

| Table           | You can see                                                                        | You can change                                                         |
| --------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| schools         | Names of active schools (needed to request to join)                                 | Admins: their school's settings. Platform admin: create schools.       |
| eras            | All eras of schools where you are an **active** member                              | School admins                                                          |
| memberships     | Your own; active members of your schools; moderators/admins also see pending ones   | Request to join (as pending member only). Moderators approve plain members. Admins manage roles. |
| membership_eras | Those in your schools, and your own                                                 | Your own; admins anyone's in their school                              |
| users           | Yourself, and anyone whose membership you can see                                   | Your own display name and photo only                                   |
| audit_log       | Moderators and admins of that school                                                | Add entries as yourself only; never edit or delete                     |

If the user is not set (a bug), every policy evaluates to false and the app sees nothing: the
system **fails closed**. Platform admins (Steve) can see all schools, for support.

**3. Application checks.** Before showing a school page, server code separately confirms you have an
active membership there. If not, it returns "not found", exactly as for a school that does not exist,
so outsiders cannot even confirm which schools exist.

The media layer (private storage, short-lived signed links) sits on top: see [media.md](media.md).

### How we know it works

`tests/tenant-isolation.test.ts` builds two schools with members in every role and runs queries as
the restricted app role, the same way the app does. It checks, among others, that a member of one
school gets nothing from the other even when asking by ID or with raw SQL; that pending and
suspended members see no content; that an admin of one school cannot create, move, edit or delete
anything in another; that nobody can promote themselves or make themselves a platform admin; and
that the audit log cannot be edited.

`tests/guardrails.test.ts` fails the build if anyone later adds a table without RLS, a table without
policies, gives the app role bypass rights, or writes an unsafe privileged function. So the rule
"every new table must be protected" is enforced by CI, not by memory.

## Sign-in (Clerk) and our own users

Clerk handles the sign-in screens, email codes, sessions and account recovery. It only answers
"who is this?" On the first request after someone signs in, `getCurrentUser()` copies their basic
profile into our `users` table and, in the same database transaction, queues a
`users.first-sign-in` job. Memberships, roles and eras live only in our database.

A Clerk webhook (`/api/webhooks/clerk`) keeps names and emails current and marks deleted accounts.
Because users are also created on first sign-in, a missed webhook never locks anyone out.

**First admin.** People whose email is listed in `PLATFORM_ADMIN_EMAILS` (a secret in
Infisical)
become platform admins and admins of Hastings College automatically on their first sign-in. Clerk
verifies that a person owns their email address before they can sign in, so nobody else can claim
it. A manual fallback script exists (`npm run admin:grant`).

## Background jobs (pg-boss)

The job queue lives in Postgres (schema `pgboss`), so jobs share the database's backups and there
is no extra service to run. Each queue is declared once in `src/server/jobs/queues.ts` with its
payload shape and retry policy, and the worker has one handler per queue (the build fails if one is
missing).

The key property: the web app can create a job **inside the same transaction** as the data it is
about. If the request fails, the job disappears with it; if it commits, the job is guaranteed to
exist. Phase 1 relies on this for "upload finished, now make thumbnails".

Two queues came first: `maintenance.heartbeat` (every 5 minutes, writes "worker heartbeat" to the
logs, an easy way to see the worker is alive) and `users.first-sign-in` (records the sign-in in the
audit log and applies the admin bootstrap; Phase 1 adds the welcome email). Enrollment emails and
media processing added more; the full list is `src/server/jobs/queues.ts`.

On redeploy, Railway sends the worker a stop signal; it finishes in-flight jobs (up to 30 seconds)
before exiting. Failed jobs retry with backoff according to their queue's policy.

## Continuous integration

Every pull request runs five jobs on GitHub Actions; all must pass:

1. **Secret scan:** fails if an API key, token or password appears anywhere in the Git history.
2. **Checks:** lint, formatting, TypeScript types, and "migrations in sync" (fails if someone edited
   the schema without generating a migration).
3. **Tests:** the full suite against a real Postgres 17 (same major version family as Railway).
4. **Build:** the production Next.js build and the worker bundles.
5. **Docker:** builds the exact image Railway will deploy.

## Secrets

Every key lives in Infisical, which pushes them to Railway's staging and production environments and
supplies them to developers' machines at run time. Railway manages only `DATABASE_URL`, a reference
to the database in the same environment; the web app derives its restricted connection from it plus
`APP_DB_PASSWORD`. CI scans the Git history for leaked keys on every pull request. Details:
[secrets.md](secrets.md).

## Not in this phase

Sentry error tracking and spend alerts (small follow-up once accounts exist), and Twilio texting.
Invitations and join requests are built ([enrollment.md](enrollment.md)), and so are uploads and
the gallery ([media.md](media.md)).
