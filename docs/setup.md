# Account setup and first deploy

Steps that need a person with the account logins. Do them in this order; each takes a few minutes.
Nothing here needs a terminal. Where a value is secret, it goes into Railway's variables, never into
the repository or a chat message.

Services needed **now** (Phase 0): GitHub (done), Clerk, Railway.
Services needed **in Phase 1**: Cloudflare R2, Mux, Resend, Twilio, Sentry. The one to **start now**
anyway is Twilio's carrier registration, because its review takes up to about 5 business days
(step 6).

---

## 1. GitHub: protect `main`

1. Repository **Settings → General → Default branch**: switch to `main`.
2. **Settings → Branches → Add branch ruleset** (or "branch protection rule") for `main`:
   - Require a pull request before merging.
   - Require status checks to pass: select the four CI checks (they appear after the first CI run):
     _Lint, format, types, migrations in sync_; _Tests (real Postgres…)_; _Production build_;
     _Docker image…_.
   - Block force pushes.

Result: nothing reaches production without passing review and every check.

## 2. Clerk: sign-in

1. Sign up at clerk.com and **create an application** named `TeamSpace`.
2. Sign-in options: turn on **Email** with **verification code** (one-time code by email; no
   passwords to forget). Turn **Password off**. Optionally turn on **Google** and **Apple**.
3. Open **API keys** and keep the tab open. You need two values for Railway:
   - **Publishable key** (starts `pk_test_`)
   - **Secret key** (starts `sk_test_`)

This creates Clerk's free **development** instance, which is right until launch. Before inviting
real teammates we switch to a **production** instance, which needs our own domain name (decision 4
in the architecture doc).

The webhook is set up in step 4, once the site has an address.

## 3. Railway: project, database, and two services

You are on Railway already for other projects. For TeamSpace:

1. **New Project → Deploy from GitHub repo →** `huskermac/TeamSpace`. This creates the first
   service. Rename it `web`.
2. In the project, **+ Create → Database → PostgreSQL**. Leave the name `Postgres` (the variables
   below refer to it by that name).
3. **+ Create → GitHub Repo →** the same repo again. Rename this one `worker`.
4. Point each service at its config file: service **Settings → Config-as-code → Railway config
   file**:
   - `web`: `/railway/web.json`
   - `worker`: `/railway/worker.json`

   These files set the Dockerfile build, start command, health check, and the pre-deploy step that
   migrates the database.
5. **Shared variable** (Project **Settings → Shared Variables**), so both services use the same value:
   - `APP_DB_PASSWORD` = a long random string of **letters and digits only** (no symbols, because it
     goes inside a connection URL). 40+ characters. A password manager's generator is ideal.
6. **`web` service → Variables** (use **Raw Editor** and paste, then fill in the two Clerk keys):

   ```
   DATABASE_URL=${{Postgres.DATABASE_URL}}
   APP_DB_PASSWORD=${{shared.APP_DB_PASSWORD}}
   APP_DATABASE_URL=postgresql://teamspace_app:${{shared.APP_DB_PASSWORD}}@${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}
   NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_test_...
   CLERK_SECRET_KEY=sk_test_...
   NEXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in
   NEXT_PUBLIC_CLERK_SIGN_UP_URL=/sign-up
   SERVICE_NAME=web
   ```

7. **`worker` service → Variables:**

   ```
   DATABASE_URL=${{Postgres.DATABASE_URL}}
   APP_DB_PASSWORD=${{shared.APP_DB_PASSWORD}}
   PLATFORM_ADMIN_EMAILS=the-email-you-will-sign-in-with@example.com
   SERVICE_NAME=worker
   ```

   `PLATFORM_ADMIN_EMAILS` makes you an admin automatically the first time you sign in. Add more
   addresses later, separated by commas.

8. **`web` service → Settings → Networking → Generate Domain** (port `3000`). This gives a
   `*.up.railway.app` address. A custom domain can replace it later.
9. Deploy (Railway usually starts on its own after variable changes). In **Deployments**, a healthy
   `web` shows the pre-deploy step `[release] first school ready: Hastings College`, then passes the
   health check at `/api/health`.

**Why two database connection strings?** `DATABASE_URL` is the owner account, used only by the
deploy step and the worker. `APP_DATABASE_URL` is the restricted account the website uses, which
Row-Level Security applies to. See [foundations.md](foundations.md).

### Railway settings to turn on

- **Pull request environments:** Project **Settings → Environments → Enable PR Environments**.
  Each pull request then gets its own temporary copy of web, worker and Postgres, with its own
  address, so changes can be clicked through before merging. They are deleted when the PR closes.
- **Point-in-time recovery** on the `Postgres` service (**Backups** tab), and scheduled backups.
  This needs the Pro plan. Required before real members' data goes in; fine to defer while testing.
- **Usage alert:** Workspace **Usage → set a usage alert** (for example $50/month) so cost
  surprises arrive by email.

## 4. Clerk webhook (keeps names and emails current)

1. In Clerk, **Webhooks → Add endpoint**:
   - URL: `https://<your web domain>/api/webhooks/clerk`
   - Events: `user.updated` and `user.deleted`
2. Copy the endpoint's **Signing secret** (starts `whsec_`).
3. In Railway, add it to the **`web`** service: `CLERK_WEBHOOK_SIGNING_SECRET=whsec_...`

## 5. First sign-in

1. Open the web address, choose **Sign in**, then **Sign up** with the email you put in
   `PLATFORM_ADMIN_EMAILS`, and enter the code Clerk emails you.
2. Within a few seconds the worker makes you an admin. Go to **My schools**: Hastings College
   appears with role `admin`. Open it to see the era and member list.

If it does not appear after a minute, check the `worker` service's logs for `granted bootstrap
admin` (or an error), or ask Claude to run the fallback `admin:grant` script.

## 6. Twilio: start carrier registration now (Phase 1 texting)

US carriers must approve business texting before it works (A2P 10DLC; architecture doc 6.3). Vetting
takes up to ~5 business days, so start early. **This depends on one open decision:** will TeamSpace
have a business entity with an EIN (for example an LLC)?

- **No EIN:** register as a **Sole Proprietor** brand (one phone number, low volume limits; plenty
  for invites). Uses your personal details and a mobile number for verification.
- **EIN/LLC:** register as a **Low-Volume Standard** brand under the business.

Steps once decided: create a Twilio account, upgrade from trial, buy one local number, and complete
**Messaging → Regulatory Compliance → A2P 10DLC** (brand, then campaign). Campaign description and
sample messages can be taken from architecture doc 6.3; Claude can draft the exact wording.

## 7. Phase 1 accounts (when Phase 1 starts)

- **Cloudflare:** create an account, enable **R2**, create one private bucket per environment.
- **Mux:** create an account and an environment; create an API access token and a signing key.
- **Resend:** create an account; verifying a sending domain needs the domain name decision.
- **Sentry:** create a Next.js project.

`.env.example` lists every variable these will need.

---

## Local development (optional, for developers)

```bash
docker compose up -d          # local Postgres 17
cp .env.example .env.local    # then fill in Clerk development keys
npm ci
npm run db:migrate && npm run db:seed
npm run dev                   # web app on http://localhost:3000
npm run dev:worker            # background worker, in a second terminal
npm test                      # full test suite (uses a separate teamspace_test database)
```
