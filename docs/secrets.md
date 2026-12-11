# Secrets and configuration

Infisical project ID: `d7e7b3f2-f6d2-4a7f-b662-74e8ec79439c` (not a secret; it grants nothing
without an Infisical login that has access to the project).

**Infisical is the single source of truth for every secret.** Nobody keeps keys in files, chat
messages, or Railway's variable screens. Infisical pushes them to Railway automatically, and
developers' machines read them from Infisical when a command starts.

## How the pieces connect

```
                     Infisical project "TeamSpace"
        ┌──────────────────┬──────────────────┬──────────────────┐
        │ Development      │ Staging          │ Production       │
        │ (dev)            │ (staging)        │ (prod)           │
        └────────┬─────────┴────────┬─────────┴────────┬─────────┘
                 │                  │ Secret Syncs     │ Secret Syncs
   Infisical CLI │                  │ (automatic)      │ (automatic)
   "infisical    ▼                  ▼                  ▼
    run"   developer laptop   Railway "staging"   Railway "production"
                              web + worker        web + worker
                                   │
                                   └─▶ PR environments are copied from staging
```

- **Development (`dev`)**: used on developers' own computers. Local database, Clerk development
  keys. Read by the Infisical CLI: `npm run dev` runs `next dev` through
  `scripts/with-secrets.mjs`, which calls `infisical run` for the TeamSpace project.
- **Staging (`staging`)**: synced to Railway's `staging` environment. Railway's pull-request
  preview environments are copies of staging, so every PR preview gets staging's keys, never
  production's.
- **Production (`prod`)**: synced to Railway's `production` environment only.

Infisical's free plan covers this exactly: 3 environments, up to 10 syncs (we use 4: web and worker,
for staging and production), up to 5 people or machines.

### What stays in Railway, and why

One variable per service is **not** in Infisical: `DATABASE_URL=${{Postgres.DATABASE_URL}}`. It is a
Railway _reference_: Railway fills it in with the database that lives in the same environment, and
updates it if the database's address or password changes. Copying its value into Infisical would
create a second copy that could go stale. It contains a password Railway generated and manages,
which never needs to be seen by a person.

The app works out the restricted web-app connection from `DATABASE_URL` plus `APP_DB_PASSWORD`, so
nothing else needs wiring.

### Sync settings and why they matter

Each Infisical → Railway sync uses:

- **Initial sync behavior: Import Secrets (Prioritize Infisical)**, set up while the Railway service
  still has no variables, so nothing is imported.
- **Disable Secret Deletion: on.** Infisical adds and updates the variables it owns and never
  deletes others, so it cannot remove Railway's `DATABASE_URL` reference.
- **Auto-Sync: on.** Change a value in Infisical and Railway receives it within moments. Railway
  then redeploys the service with the new value.

## Catalogue

Set in **all three** Infisical environments unless noted. "Values differ" means use a different
value per environment.

| Key                                  | Used by        | What it is                                                                                   | Values                                                                                     |
| ------------------------------------ | -------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `DATABASE_URL`                       | all            | Database owner connection                                                                    | **dev only:** `postgres://postgres:postgres@localhost:5432/teamspace`. Railway provides it in staging/prod. |
| `APP_DB_PASSWORD`                    | web, worker    | Password for the restricted `teamspace_app` database login. Letters and digits, 40+ chars.  | Differ                                                                                     |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`  | web            | Clerk public key (also baked into the browser code at build time)                            | dev + staging: Clerk development instance. prod: Clerk production instance.                |
| `CLERK_SECRET_KEY`                   | web            | Clerk server key                                                                             | Same split as above                                                                        |
| `CLERK_WEBHOOK_SIGNING_SECRET`       | web            | Verifies Clerk's webhook calls                                                               | One per webhook endpoint (staging, prod). Not needed in dev.                               |
| `NEXT_PUBLIC_CLERK_SIGN_IN_URL`      | web            | `/sign-in`                                                                                   | Same everywhere                                                                            |
| `NEXT_PUBLIC_CLERK_SIGN_UP_URL`      | web            | `/sign-up`                                                                                   | Same everywhere                                                                            |
| `PLATFORM_ADMIN_EMAILS`              | worker         | Emails that become admins on first sign-in, comma separated                                  | Usually the same                                                                           |

The web and worker services receive the same set; each ignores what it does not use. Keeping one
list per environment is simpler and less error-prone than per-service folders, and both services are
ours.

**Phase 1 additions** (add when those services are set up): `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
`R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, `MUX_TOKEN_ID`, `MUX_TOKEN_SECRET`, `MUX_WEBHOOK_SECRET`,
`MUX_SIGNING_KEY_ID`, `MUX_SIGNING_PRIVATE_KEY`, `RESEND_API_KEY`, `EMAIL_FROM`,
`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_MESSAGING_SERVICE_SID`, `SENTRY_DSN`.

## Safety nets

- `.env` files are ignored by Git and excluded from Docker builds, in case one is ever created.
- CI runs Infisical's secret scanner over the whole Git history on every pull request and fails if
  it finds an API key, token or password.
- Railway's PR previews inherit **staging** keys, so an unmerged change never runs with production
  secrets.

## Rotating a secret

1. Generate the new value at the provider (for example Clerk → API keys → roll key).
2. Paste it into the right Infisical environment.
3. Auto-sync pushes it to Railway, which redeploys. Check the deploy succeeded.

`APP_DB_PASSWORD` rotates the same way: the deploy step sets the database login's password to the
new value before the new version starts.
