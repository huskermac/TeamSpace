# Account setup and first deploy

Steps that need a person with the account logins. Do them in order; most take a few minutes and
none needs a terminal (the optional developer section at the end does). Secrets go into
**Infisical** only, never into the repository, a chat message, or Railway's variable screens. Why
and how is in [secrets.md](secrets.md).

Services needed **now** (Phase 0): GitHub (done), Infisical, Clerk, Railway.
Services needed **in Phase 1**: Cloudflare R2, Mux, Resend, Twilio, Sentry. Twilio's carrier
registration is worth **starting now** because its review takes up to about 5 business days
(step 8).

---

## 1. GitHub: protect `main`

1. Repository **Settings → General → Default branch**: switch to `main`.
2. **Settings → Rules → Rulesets → New branch ruleset** for `main`:
   - Require a pull request before merging.
   - Require status checks to pass, and add the five CI checks (they appear after the first CI run):
     _Secret scan_; _Lint, format, types, migrations in sync_; _Tests (real Postgres…)_;
     _Production build_; _Docker image…_.
   - Block force pushes.

Result: nothing reaches production without review and every check, including the secret scan.

## 2. Infisical: create the vault

1. Sign up at infisical.com (the free plan covers TeamSpace's needs).
2. **Create a project** named `TeamSpace` (type: Secrets Management). It comes with three
   environments: **Development**, **Staging**, **Production**. Keep those names.
3. In each environment, add these two secrets now (the Clerk ones come in step 3):
   - `APP_DB_PASSWORD`: a different random string in each environment, **letters and digits only**,
     40+ characters. Infisical's secret editor and most password managers can generate one.
   - `PLATFORM_ADMIN_EMAILS`: the email you will sign in to TeamSpace with.
4. In **Development** only, also add
   `DATABASE_URL` = `postgres://postgres:postgres@localhost:5432/teamspace` (the local database a
   developer runs; not a real secret).

The full list with explanations is the catalogue in [secrets.md](secrets.md).

## 3. Clerk: sign-in

1. Sign up at clerk.com and **create an application** named `TeamSpace` (done:
   `app_3NKf0F27L8H1WycIAN8rOlt6hMc`).
2. Sign-in options: **Email** with **verification code** (no passwords to forget), plus **Google**
   and **Apple**. Password off. First and last name required, so teammates recognise each other.
3. Open **API keys**. Copy each into Infisical, in **Development**, **Staging** and **Production**:
   - `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` (starts `pk_test_`)
   - `CLERK_SECRET_KEY` (starts `sk_test_`)

That is Clerk's free **development** instance, fine for all three environments while we test.
Before inviting real teammates, we create Clerk's **production** instance (it needs our own domain
name, decision 4 in the architecture doc) and replace the two Production values in Infisical.
Railway picks up the change automatically.

## 4. Railway: project, environments, database, services

1. **New Project → Deploy from GitHub repo →** `huskermac/TeamSpace`. Rename the service `web`.
2. **+ Create → Database → PostgreSQL**. Keep the name `Postgres`.
3. **+ Create → GitHub Repo →** the same repo again. Rename this service `worker`.
4. Apply the service settings from the repo instead of clicking them in: Railway's older
   per-service "Config-as-code" files are deprecated, and new services cannot use them. The
   settings live in `.railway/railway.ts`. From a computer with the Railway CLI (5.42.1 or newer),
   in the repo folder: `railway link` (choose the environment), `railway config plan` to see what
   would change, then `railway config apply` and confirm. Repeat for each environment. These set the build,
   start command, health check, and the pre-deploy step that prepares the database.
5. In **both** `web` and `worker`, open **Variables** and add exactly one variable:

   ```
   DATABASE_URL=${{Postgres.DATABASE_URL}}
   ```

   This is a Railway _reference_ to the database in the same environment. It is the only variable
   managed in Railway; Infisical supplies everything else (see secrets.md for why).
6. **Create the staging environment:** environment dropdown at the top → **New Environment →
   Duplicate `production`**, name it `staging`. It gets its own web, worker and Postgres. Check that
   `DATABASE_URL` in its services still reads `${{Postgres.DATABASE_URL}}`.
7. **PR environments:** Project **Settings → Environments → enable PR Environments**, with
   **base environment: `staging`**. Every pull request then gets a temporary copy of staging (its
   own address and database), deleted when the PR closes. Previews never see production keys.
8. **Public address:** in each environment, `web` → **Settings → Networking → Generate Domain**
   (port `3000`).
9. **Before real members' data goes in:** on the production `Postgres` service, enable
   **point-in-time recovery** and scheduled backups (Pro plan). Also set a workspace **usage alert**
   (for example $50/month).

The first deploys will fail their health check until step 5 delivers the secrets. That is expected.

## 5. Connect Infisical to Railway (the secret syncs)

**a. Two Railway tokens, one per environment.** Railway project **Settings → Tokens → Create**:
one token for `staging`, one for `production`. A project token can only touch its own
environment, so even if one leaked it could not reach the other.

**b. Two Infisical connections.** Infisical → **Organization → App Connections → Add →
Railway**, method **Project Token**. Create `railway-staging` with the staging token and
`railway-production` with the production token. Once saved, Infisical encrypts the tokens and never
shows them again, and nobody needs to keep a copy.

**c. Four syncs.** In the TeamSpace project → **Integrations → Secret Syncs → Add → Railway**.
Create one for each row:

| Infisical environment | Connection           | Railway environment | Service  |
| --------------------- | -------------------- | ------------------- | -------- |
| Staging               | `railway-staging`    | staging             | `web`    |
| Staging               | `railway-staging`    | staging             | `worker` |
| Production            | `railway-production` | production          | `web`    |
| Production            | `railway-production` | production          | `worker` |

For each: **Secret path** `/`; **Initial sync behavior: Import Secrets (Prioritize Infisical)**;
**Auto-Sync** on; **Disable Secret Deletion on** (this protects Railway's `DATABASE_URL`). Leave the
Key Schema empty.

After the syncs run, each Railway service shows the Infisical secrets in its Variables tab and
redeploys. A healthy `web` deploy logs `[release] first school ready: Hastings College` and passes
the health check at `/api/health`.

## 6. Clerk webhook (keeps names and emails current)

For each of staging and production:

1. Clerk → **Webhooks → Add endpoint**: URL `https://<that environment's web address>/api/webhooks/clerk`,
   events `user.updated` and `user.deleted`.
2. Copy the endpoint's **Signing secret** (starts `whsec_`) into Infisical as
   `CLERK_WEBHOOK_SIGNING_SECRET` in the matching environment. The sync delivers it.

## 7. First sign-in

1. Open the production web address, **Sign in → Sign up** with the email in
   `PLATFORM_ADMIN_EMAILS`, and enter the code Clerk emails you.
2. Within a few seconds the worker makes you an admin. **My schools** shows Hastings College with
   role `admin`; open it to see the era and members.

If it does not appear after a minute, check the production `worker` logs for `granted bootstrap
admin` (or an error), or ask Claude to look.

## 8. Twilio: start carrier registration now (Phase 1 texting)

US carriers must approve business texting before it works (A2P 10DLC; architecture doc 6.3). Vetting
takes up to ~5 business days. **This depends on one open decision:** will TeamSpace have a business
entity with an EIN (for example an LLC)?

- **No EIN:** register as a **Sole Proprietor** brand (one phone number, low volume limits; plenty
  for invites).
- **EIN/LLC:** register as a **Low-Volume Standard** brand under the business.

Once decided: create a Twilio account, upgrade from trial, buy one local number, and complete
**Messaging → Regulatory Compliance → A2P 10DLC** (brand, then campaign). Claude can draft the
campaign description and sample messages. Twilio's keys then go into Infisical.

## 9. Photos and videos: Cloudflare R2 and Mux

Background: [media.md](media.md). Every key goes into Infisical; nothing changes in Railway.

**Cloudflare R2 (file storage)**

1. Sign up or sign in at dash.cloudflare.com. Open **R2 Object Storage** and subscribe to R2 (a
   card is required; the first 10 GB a month are free and downloads are always free).
2. Create three buckets, location **Automatic**, default storage class:
   `teamspace-dev`, `teamspace-staging`, `teamspace-prod`. Leave public access **off**.
3. In each bucket: **Settings → CORS Policy → Add CORS policy → JSON**, paste the policy from
   [media.md](media.md#configuration) with that bucket's allowed origins.
4. R2 overview → **Manage R2 API Tokens → Create API token**, once per bucket: permission
   **Object Read & Write**, **Apply to specific buckets only** → that bucket. Copy the **Access
   Key ID** and **Secret Access Key** straight into Infisical (the secret is shown once).
5. Infisical, per environment: `R2_ACCOUNT_ID` (shown on the R2 overview page), `R2_BUCKET`,
   `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`.

**Mux (video streaming)**

1. Sign up at mux.com. Mux's free plan stops at 10 videos, so switch the account to
   **pay as you go** under Billing (no monthly fee; expected cost a few dollars a month).
2. Mux has **environments**. Use **Development** for Infisical dev and staging, and
   **Production** for prod. In each of the two:
   - **Settings → Access Tokens → Generate new token**, permission **Mux Video: Read and
     Write** → `MUX_TOKEN_ID`, `MUX_TOKEN_SECRET`.
   - **Settings → Signing Keys → Generate new key** (type: video) → `MUX_SIGNING_KEY_ID`,
     `MUX_SIGNING_KEY_PRIVATE`.
3. **Settings → Webhooks → Create new webhook**, in the Development environment with the URL
   `https://<staging web address>/api/webhooks/mux`, and in Production with the production address.
   Copy each one's **signing secret** into `MUX_WEBHOOK_SECRET` (staging and prod). Local
   development needs no webhook.

## 10. Other Phase 1 accounts

Resend (email) and Sentry (error tracking). Each one's keys go into Infisical (names are listed in
secrets.md); nothing changes in Railway.

---

## Local development (for developers)

Requires Docker, Node.js 22+, and the Infisical CLI (`npm install -g @infisical/cli`, or see
Infisical's install docs).

```bash
infisical login              # one time: opens the browser to sign in to Infisical
docker compose up -d         # local Postgres 17
npm ci
npm run db:migrate && npm run db:seed
npm run dev                  # web app on http://localhost:3000
npm run dev:worker           # background worker, in a second terminal
npm test                     # tests (no secrets needed; uses a local teamspace_test database)
```

Every `npm run` command that needs secrets goes through `scripts/with-secrets.mjs`, which runs
`infisical run` against the TeamSpace project (its ID is in that file) and the Development
environment. Secrets go into that process only. Nothing is written to disk, and there are no `.env`
files to share or leak. To point a command at another environment, set `INFISICAL_ENV`, for example
`INFISICAL_ENV=staging`. Your Infisical login must have access to that environment.
