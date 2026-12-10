# TeamSpace: Architecture and Plan

**Status:** Draft for review (v0.3, 2026-12-10: Railway hosting; text-message invites; face recognition assessed)
**Owner:** Steve
**Purpose:** Define how TeamSpace is built before any code is written: data model, access rules, sign-in and enrollment, media handling, technology stack, costs, and a phased roadmap.

---

## 1. What we are building

TeamSpace is a private web app where alumni of a school, starting with Hastings College football players, can find each other again and share photos and videos from their playing days and since.

**Day one:** one school (Hastings College), one group of teammates, a shared gallery that members can upload to, browse, and download from.

**Long term:**
- **Eras** within a school, such as "Football 1976–1981". Members belong to one or more eras.
- **Multiple schools.** Every school is a separate, walled-off community.
- **Visibility rule:** within a school, every member sees content from *every* era. Between schools, nothing is visible.

That visibility rule is the most important architectural constraint. In software terms, each school is a **tenant**, and TeamSpace is a **multi-tenant** application. Section 4 explains how isolation is enforced.

## 2. Assumptions (please correct any that are wrong)

These are stated so the design has something concrete to aim at. Each one is easy to revisit.

| # | Assumption | Why it matters |
|---|---|---|
| A1 | **Enrollment is invite-or-request with approval.** Members can invite teammates directly. Anyone can also ask to join, and a school admin (or an existing member who vouches) approves them. No open sign-up. | Content is personal (old team photos, faces, names). We want a closed community without making growth depend on one admin. |
| A2 | **Scale at launch:** 50–300 members, a few thousand photos, a few hundred videos in year one. | Sizes the database and storage. The design comfortably handles 100x this. |
| A3 | **Videos are mostly clips** (phone video, digitized VHS/film), typically under 10 minutes, with a hard cap of about 4 GB per file. Full-game film is allowed but rare. | Drives the upload method and video costs. |
| A4 | **Budget ceiling around $100/month** at launch scale, with no strong cloud preference. | Favors managed services with low fixed fees over running our own servers. |
| A5 | **Web first, phone friendly.** A responsive website that works well on phones. Native iOS/Android apps are not in scope, but nothing here prevents them later. | Many uploads will come from phones. |
| A6 | Steve is the first **platform admin**; Hastings College gets one or two **school admins**. | Defines the starting roles. |

## 3. Architecture at a glance

```
                ┌──────────────── Railway project ──────────────────┐
  Browser /     │  Web app (Next.js)       Worker (background jobs) │
  phone   ─────▶│   - Pages, server API     - thumbnails            │
                │   - all access checks     - hand videos to Mux    │
                │          │                - emails (Resend)       │
                │          ▼                        │               │
                │      PostgreSQL  ◀────────────────┘               │
                │      (data + job queue, point-in-time recovery)   │
                └──────────┬───────────────────────┬────────────────┘
                 sign-in   │                       │ signed, short-lived URLs
          ┌────────────────▼┐            ┌─────────▼─────┐   ┌────────────────┐
          │ Clerk           │            │ Cloudflare R2 │──▶│ Mux (video     │
          │ (identity only) │            │ (originals,   │   │ streaming)     │
          └─────────────────┘            │ photos,thumbs)│   └────────────────┘
                                         └───────────────┘
```

The key ideas:

1. **The web app is the only gatekeeper.** Every request for data or media goes through our server code, which checks "is this person an active member of this school?" before doing anything.
2. **Files never pass through our servers.** The browser uploads directly to storage using a one-time, signed upload link, and views/downloads through short-lived signed links. This keeps the app fast and cheap no matter how large the files are.
3. **We own the membership and permission data.** The sign-in vendor (Clerk) only answers "who is this person?" Everything about *which schools and eras they belong to and what they can do* lives in our own database. That keeps us free to change sign-in vendors later and avoids vendor limits (Clerk's free plan, for example, caps its built-in "organizations" at 20 members, so we deliberately don't use that feature for schools).
4. **The original file is always kept.** Every upload is stored at full quality in our own storage. Video streaming copies are made from it. Downloads give back the original.

## 4. Tenancy and access rules

### 4.1 Rules in plain language

| Who | Can see | Can do |
|---|---|---|
| Visitor (not signed in) | Landing page, "request to join" form | Nothing else |
| Signed in, but not a member of a school | Their own pending requests | Wait for approval |
| **Member** of a school | All media, albums, and member profiles in *that school*, across all eras | Upload, download, comment, invite, edit/delete their own uploads |
| **Moderator** of a school | Same as member | Approve join requests, hide/remove any content in the school |
| **School admin** | Same as member | Everything a moderator can, plus manage eras, roles, school settings |
| **Platform admin** (Steve) | Everything, for support | Create schools, appoint school admins |

A person can belong to more than one school (for example, someone who transferred). Each membership is separate, and the app always works "inside" one school at a time, so content from two schools is never mixed on screen.

### 4.2 How isolation is enforced (defense in depth)

Relying on every developer remembering to add "where school = X" to every query is the most common way multi-tenant apps leak data. We use three layers so that one mistake does not become a breach:

1. **Every tenant-owned row carries a `school_id`.** Media, albums, comments, invitations all record which school they belong to.
2. **Application layer:** a single data-access module resolves the current user's active membership for the school being viewed and refuses to run otherwise. Page code never queries tables directly.
3. **Database layer, Postgres Row-Level Security (RLS):** the database itself filters every query to the schools the current user is an active member of. Even a buggy query physically cannot return another school's rows. The app sets the current user on each database transaction; RLS policies do the rest.
4. **Media layer:** files are stored under keys that start with the school's ID (`schools/{school_id}/...`), the bucket is private, and signed links are only minted after the checks above pass. Links expire in minutes, so a forwarded link stops working quickly.

Automated tests will include a "cross-tenant" suite that creates two schools and asserts that nothing from one is reachable from the other, through every API.

## 5. Data model

Plain-language version first, then the table sketch.

- A **school** is a tenant (Hastings College).
- An **era** belongs to a school and has a name and year range (Football 1976–1981). Eras can overlap.
- A **user** is a person with a login. A **membership** links a user to a school with a role and a status (pending, active, suspended).
- A membership can be linked to one or more eras ("I played 1977–1980").
- A **media item** (photo or video) belongs to a school, was uploaded by a user, and can be tagged with eras, a year, an album, and the people in it.
- **Albums** group media (for example, "1979 Homecoming").
- **Invitations** and **join requests** drive enrollment.
- An **audit log** records sensitive actions (approvals, role changes, deletions).

```
schools          (id, name, slug, status, settings, created_at)
eras             (id, school_id, name, start_year, end_year, description)
users            (id, auth_provider_id, display_name, email, avatar_key, created_at)
memberships      (id, school_id, user_id, role[member|moderator|admin],
                  status[pending|active|suspended], approved_by, joined_at)
membership_eras  (membership_id, era_id, years_text, position)
invitations      (id, school_id, channel[email|sms|share_link], email?, phone?,
                  invitee_name?, invited_by, era_id?, token_hash,
                  sent_at, delivery_status, opened_at, expires_at, accepted_at)
sms_opt_outs     (phone, opted_out_at)
join_requests    (id, school_id, user_id, message, claimed_eras, vouched_by?,
                  status, decided_by, decided_at)
albums           (id, school_id, title, description, cover_media_id, created_by)
media_items      (id, school_id, uploader_id, kind[photo|video],
                  status[uploading|processing|ready|failed|removed],
                  original_key, original_filename, content_type, size_bytes,
                  width, height, duration_s, taken_at, taken_year, caption,
                  thumb_key, display_key, mux_asset_id, mux_playback_id,
                  checksum_sha256, created_at, removed_at, removed_by)
media_eras       (media_id, era_id)
album_media      (album_id, media_id, position)
person_tags      (media_id, user_id | free_text_name, tagged_by)
comments         (id, school_id, media_id, author_id, body, created_at, removed_at)
audit_log        (id, school_id?, actor_id, action, target_type, target_id,
                  details_json, created_at)
```

Notes:
- **Soft delete.** Removing content marks it `removed` and hides it; actual file deletion happens after a grace period (for example 30 days) so mistakes can be undone.
- **People tags can be free text** ("Coach Smith") because many people in old photos won't be members. A free-text tag can later be linked to a real member.
- **`taken_year`** matters more than exact dates for decades-old photos, so it's a first-class field.
- **Checksums** let us detect duplicate uploads of the same scan.

## 6. Sign-in and enrollment

### 6.1 Sign-in

**Clerk** handles identity: email + one-time code or magic link (no passwords to forget, which suits an older audience), plus optional "Sign in with Google/Apple". Clerk manages sessions, account recovery, and bot protection. We store only Clerk's user ID and basic profile in our `users` table.

Why a managed identity provider rather than building our own: sign-in is security-critical and full of edge cases (account recovery, session theft, brute-force attempts). A specialist does it better than we would, and because we keep permissions in our own database, we could replace Clerk later with moderate effort.

### 6.2 Enrollment flows

**Invite (fastest path):**
1. A member enters a teammate's **email or mobile number** (and optionally their name and era).
2. The system sends a single-use invite link by email or text message (expires in 14 days).
3. The teammate signs in through the link and lands as an **active** member.

Many former teammates will have a known cell number but no known email, so text invites are a first-class option (section 6.3).

**Request to join (for people nobody has invited yet):**
1. Someone visits the school's page, signs in, and fills in "I played 1978–1981, position, a note."
2. The request appears in a queue for moderators and admins, who get an email.
3. A moderator approves or declines. Approval emails the person and activates the membership.
4. Optional later enhancement: two existing members from the same era can vouch, which auto-approves.

Settings per school decide whether members can invite directly or only nominate (admin approves). Default: members can invite directly.

### 6.3 Text-message (SMS) invites

Two complementary ways to invite by text:

**a) Sent by TeamSpace (Twilio).** The member types a number; our worker sends the text through **Twilio**, the most widely used SMS provider. Example message: *"Mike Jones invited you to TeamSpace, the private photo and video site for Hastings College football alumni. Join: https://… Reply STOP to opt out."* We see whether it was delivered, can send one reminder, and keep an audit trail.

**b) Sent from the member's own phone ("Text an invite").** On a phone, the app opens the member's own messaging app with the invite message and link already filled in; the member just presses Send. It costs nothing, needs no carrier registration, and arrives from a number the teammate already knows, which people trust far more than a text from an unfamiliar number. We still track when the link is opened and accepted, just not delivery.

Both use the same invitation record and single-use link. Recommendation: build both in Phase 1. (b) is very little work; (a) covers members on a computer and gives us delivery tracking.

**Carrier registration (A2P 10DLC).** US carriers require any business-style texting from an ordinary 10-digit number ("Application-to-Person", A2P) to be registered, or messages get blocked. Registration has two parts: a **brand** (who is sending) and a **campaign** (what the messages are and how recipients consent). Campaign vetting is manual and takes up to about 5 business days, so we start it in Phase 0. If TeamSpace has no business tax ID (EIN), it registers as a **Sole Proprietor** brand (one phone number, lower volume limits, plenty for invites); if Steve sets up an LLC, it registers as a **Low-Volume Standard** brand.

**Compliance rules we build in:**
- A text is only ever sent because a specific member asked for it, to a specific number, and the message names that member.
- Every message identifies TeamSpace and includes "Reply STOP to opt out". Twilio handles STOP/HELP automatically; we also record opt-outs (`sms_opt_outs`) and never text an opted-out number again, from any school.
- No marketing texts. At most one automatic reminder per invite.
- Per-member limits (for example 20 text invites per day) so a compromised account can't be used to spam.
- Texts are sent only during daytime hours in the recipient's likely time zone.

**Cost.** About $0.0083 per text plus a carrier fee of $0.0035–0.005, so roughly $0.013 per invite; 500 invites ≈ $6. Fixed costs: about $1.15/month for the number, $2/month campaign fee (Sole Proprietor), plus one-time $4.50 brand and $15 campaign vetting fees.

Later, the same setup can send opt-in text notifications (for example "your join request was approved"), and Clerk can offer sign-in by text code for members who prefer it.

## 7. Photos and video

### 7.1 Upload

1. The browser asks our server for permission to upload ("I'm adding a 2 GB video to Hastings College").
2. The server checks membership, creates a `media_items` row in `uploading` state, and returns a **signed upload link** for that one file.
3. The browser uploads straight to Cloudflare R2. Large files go up in chunks (multipart), so a dropped connection resumes instead of restarting. Upload progress is shown.
4. The browser tells the server it's done; the server verifies the file exists and its size, then marks it `processing` and queues a background job.

### 7.2 Processing (background jobs)

Jobs run on a dedicated **worker** service. The job queue lives in Postgres itself (using the pg-boss library), so queued work is covered by the same backups as everything else and there is no separate queue service to run or pay for.

- **Photos:** generate a thumbnail (~400 px) and a display version (~2000 px), both in a modern compressed format, plus read the photo's embedded date when present. Originals are untouched. Phone photos in HEIC format are converted for display.
- **Videos:** hand Mux a short-lived link to the original in R2. Mux makes streaming versions at several quality levels and a poster image, then notifies us via webhook, and the item becomes `ready`.
- Failures retry automatically, then mark the item `failed` and tell the uploader.

### 7.3 Viewing and downloading

- **Gallery** shows thumbnails, filterable by era, year, album, and person, with infinite scroll.
- **Photos** open the display version; **Download** gives the original via a signed link that expires in minutes.
- **Videos** play through Mux's player with adaptive streaming (quality adjusts to the viewer's connection). Playback uses signed tokens, so a copied video URL doesn't work for outsiders. **Download** gives the original file from R2.
- **Bulk download** (for example, a whole album as a zip) is a phase 2 feature, built as a background job that emails a link when ready.

### 7.4 Why these storage choices

- **Cloudflare R2** for files: S3-compatible (so code and tools are portable to AWS or others), and **no charge for downloads (egress)**. Egress is the cost that usually surprises photo/video sites; on AWS S3 it is roughly $0.09/GB, on R2 it's free.
- **Mux** for video streaming: turning raw video into smooth playback on every device is genuinely hard (formats, bitrates, phones, slow connections). Mux does it as a service, has signed playback, and its pricing fits a small community (basic encoding is free and the first 100,000 viewing minutes each month are free). Cloudflare Stream is a close alternative and could be swapped in, because originals live in our own R2 bucket.

## 8. Recommended stack

| Layer | Choice | Why | Swap-out path |
|---|---|---|---|
| Language | **TypeScript** everywhere | One language for front and back end; types catch errors early; largest hiring/help pool. | n/a |
| Web framework | **Next.js** (React) | Pages and server API in one project; mature; very large community. | Runs on any Node host or in a container. |
| Hosting | **Railway** (web app + worker) | Same platform as Steve's other projects: one bill, one operating playbook. Always-on servers keep a small, steady pool of database connections (no serverless connection storms) and have no function time limits. PR environments give a live preview per pull request. | Any container host (Render, Fly, AWS ECS); the app is a standard Node server. |
| Database | **PostgreSQL on Railway** | Postgres is the most robust general database and supports Row-Level Security. Railway adds point-in-time recovery (about 4 weeks), scheduled daily/weekly/monthly snapshots, and a built-in PgBouncer pooler if we ever need it. | Any managed Postgres (Neon, AWS RDS, Supabase) via standard dump/restore. |
| Database access | **Drizzle ORM** + SQL migrations | Typed queries, migrations checked into Git so every schema change is reviewed. | Plain SQL. |
| Identity | **Clerk** | Passwordless email codes, social login, session security, admin dashboard. | Auth.js, WorkOS, Cognito; our permissions don't depend on it. |
| File storage | **Cloudflare R2** | Free egress, S3 API. | AWS S3 or Backblaze B2. |
| Video | **Mux** | Adaptive streaming, signed playback, generous free viewing minutes. | Cloudflare Stream; originals are ours. |
| Background jobs | **Worker service on Railway + pg-boss** (queue stored in Postgres) | Retries, scheduling, and no extra vendor; jobs share the database's backups. | Inngest or Trigger.dev (hosted), or a queue on AWS. |
| Email | **Resend** | Invites and notifications; simple API; good deliverability. | Postmark, SES. |
| Error tracking | **Sentry** | See and fix errors users hit. | Any APM. |
| Code & CI | **GitHub + GitHub Actions** | Tests, type checks, and lint on every pull request; nothing merges red. | n/a |

### 8.1 Environments

- **Local:** each developer's machine, with Postgres in a local container.
- **Preview:** every pull request gets its own live URL and its own database branch, so changes can be clicked through before merging.
- **Production:** `main` branch only, deployed automatically after checks pass.

Each Railway environment (production, and a temporary one per pull request) has its own app, worker, and database, so previews never touch real member data.

Secrets (API keys) live in Railway's environment variables, never in the repo.

**Database connections and RLS.** The app tells the database who the current user is *inside each transaction* (`SET LOCAL`), not once per connection. That keeps Row-Level Security correct whether or not a connection pooler sits in between.

### 8.2 Alternatives considered

- **Supabase (all-in-one: Postgres + auth + storage).** Fewer vendors and RLS built in. Rejected as the primary choice because its storage charges for egress and it couples identity, data, and files to one vendor. A reasonable "simpler" option if vendor count becomes a concern.
- **Vercel (app) + Neon (database).** The original v0.1 proposal. Vercel has the most polished Next.js previews and a global CDN; Neon scales to zero when idle and gives each preview its own database branch. Set aside in favor of Railway for consistency with Steve's other projects, an always-on server (no serverless connection pooling concerns, no function time limits), and one fewer vendor. The heavy media is delivered by R2 and Mux anyway, so Vercel's CDN adds little here; Cloudflare can be put in front of Railway if we ever want edge caching.
- **AWS end-to-end (Cognito, RDS, S3, MediaConvert, CloudFront).** Most control and enterprise-familiar, but much more setup and operations work, a higher fixed monthly floor, and paid egress. Worth revisiting only at large scale.
- **Self-hosting video (ffmpeg + HLS ourselves).** Cheapest per minute at scale but a significant engineering and support burden. Not worth it at this size.

## 9. Security, privacy, and operations

- **Private by default.** No public pages show member content. Media links are signed and expire.
- **Least data.** We store names, emails, optional profile details. No passwords (Clerk handles sign-in).
- **Uploads are validated:** allowed types only (images, video), size caps, and files are never executed or served as web pages.
- **Location data:** phone photos often embed GPS coordinates. We strip location from display versions by default; originals keep it only if the uploader opts in.
- **Moderation:** report button, moderator "hide" action, audit log of removals.
- **Takedown and consent:** any member can request removal of a photo they appear in; moderators act on it. Terms of use and a privacy notice before launch.
- **Branding:** using the Hastings College name or logo should be cleared with the college (or the app should present itself as an independent alumni community).
- **Backups:** Railway point-in-time recovery for the database (must be switched on deliberately before launch; a restore creates a new database copy that we then cut over to) plus scheduled snapshots; a nightly job copies new originals to a second provider (for example Backblaze B2) so a single vendor problem or a bad bulk delete can't lose irreplaceable media. (Phase 2.)
- **Monitoring:** Sentry for errors, uptime checks, spend alerts on every paid service.

## 10. Cost estimate (December 2026 list prices)

Assumes launch scale from A2: about 200 members, 10,000 photos (~5 MB each, ~50 GB), 500 videos averaging 3 minutes (1,500 minutes stored, ~100 GB originals), 20,000 minutes watched per month.

| Service | Pricing basis | Est. monthly |
|---|---|---|
| Railway Pro (app, worker, Postgres) | $20/month incl. $20 usage credit; then $10/GB-month RAM, $20/vCPU-month, $0.15/GB-month volume. About 2 GB RAM across three services at low CPU. | $25–40 |
| Clerk | Free up to 50,000 monthly users; Pro ($25) adds multi-factor auth | $0–25 |
| Cloudflare R2 | ~$0.0185/GB-month (first 10 GB free), downloads free | ~$3 |
| Mux | Storage $0.003/min/month; first 100,000 viewing minutes free; basic encoding free | ~$5 |
| Twilio SMS invites | ~$3/month fixed (number + campaign) + ~$0.013 per text; ~$20 one-time setup | $3–8 |
| Resend, Sentry | Free tiers cover this scale | $0 |
| Domain name | ~$15/year | ~$1 |
| **Total** | | **~$40–85/month** |

At 10x the content (100,000 photos, 15,000 video minutes), the estimate rises to roughly $100–150/month, driven mostly by video storage and database size. Railway's $5 Hobby plan is fine during development; Pro is recommended for launch (larger volume limits, more replicas, and it turns on scheduled database backups by default).

Sources: [Mux pricing](https://www.mux.com/pricing), [Cloudflare R2 pricing](https://developers.cloudflare.com/r2/pricing/), [Cloudflare Stream pricing](https://developers.cloudflare.com/stream/pricing/), [Clerk pricing](https://clerk.com/pricing), [Railway pricing](https://docs.railway.com/pricing/plans), [Railway point-in-time recovery](https://docs.railway.com/volumes/point-in-time-recovery), [Railway backups](https://docs.railway.com/volumes/backups), [Railway PgBouncer](https://docs.railway.com/databases/postgresql-pgbouncer), [Twilio US SMS pricing](https://www.twilio.com/en-us/sms/pricing/us), [Twilio A2P 10DLC fees](https://support.twilio.com/hc/en-us/articles/1260803965530), [Amazon Rekognition pricing](https://aws.amazon.com/rekognition/pricing/).

## 11. Phased roadmap

Each phase ends with something usable. Multi-school support is designed in from day one (every table has `school_id`, RLS is on), even though only one school exists at first; retrofitting tenancy later is far more expensive than building it in.

**Phase 0: Foundations (1–2 weeks)**
- Repo structure, TypeScript, lint/format, CI on every pull request.
- Railway project with web, worker, and Postgres services; PR environments; point-in-time recovery enabled; migrations; Clerk dev instance; R2 buckets; Mux account.
- Schema for schools, users, memberships, eras; RLS policies; cross-tenant test suite.
- Sentry and spend alerts.
- Start Twilio A2P 10DLC brand and campaign registration (vetting takes up to ~5 business days).

**Phase 1: MVP for Hastings College football (3–5 weeks)**
- Sign-in, invites by email and text (Twilio-sent and "text from my phone"), request-to-join with moderator approval.
- Member profiles with era(s) and years.
- Photo and video upload (multipart, resumable), processing, gallery with filters by era and year, photo viewer, video player, single-item download.
- Edit/delete own uploads; moderator hide/remove; audit log.
- Terms and privacy pages. Invite a pilot group of 10–20 teammates.

**Phase 2: Community features (3–4 weeks)**
- Albums, people tagging, comments, "new uploads" email digest.
- Bulk album download, duplicate detection, HEIC handling polish.
- Backup copy of originals to a second provider.
- Vouching-based auto-approval.

**Phase 3: Multiple eras and schools (3–4 weeks)**
- Platform admin console: create a school, appoint admins, set eras.
- School switcher for people in more than one school; per-school landing page and branding.
- Per-school settings (who can invite, upload limits).
- Optional: each school at its own address (`hastings.teamspace.app`).

**Phase 4: Polish and growth**
- Installable phone app experience (PWA), better mobile upload from camera roll.
- Search by caption and people; "on this day" memories.
- Usage dashboards for admins.

**Phase 5 (optional): Face-assisted tagging**
- Opt-in "find photos of me" as described in section 11a, after a legal review of biometric privacy rules.

Durations assume one experienced developer (or an AI-assisted developer working with review) and are rough.

## 11a. Future option: finding photos by who is in them (face recognition)

**Goal:** search the gallery by person ("show me every photo with Dave Miller"), without someone tagging thousands of photos by hand.

### How it works
Face recognition software finds each face in a photo and converts it into a "face print": a list of numbers describing its geometry. Two prints that are numerically close are probably the same person. Searching by person means comparing prints.

### Options

| Option | How | Cost at our scale | Effort |
|---|---|---|---|
| **Managed: Amazon Rekognition** | Worker sends each photo to AWS; AWS stores face prints in a per-school "collection" and answers "who is this?" | ~$0.001–0.002 per photo processed, so 10,000 photos ≈ $10–20 once; storing 30,000 face prints ≈ $0.30/month | 2–3 weeks including review UI. Adds AWS as a vendor. |
| **Self-hosted open-source** | Run an open-source face model on our worker; store face prints in Postgres with the pgvector extension | Only extra worker compute (a few dollars a month, more during the initial backfill) | 4–6 weeks; we own model quality and updates. Some of the best pre-trained models are licensed for non-commercial use only, which needs checking. |
| **Manual tagging only** (already in Phase 2) | Members tag people; tags are searchable | $0 | Already planned |

Money is not the obstacle: either automated option costs little at this size. The real issues are accuracy on old photos and the law.

### Accuracy on decades-old photos
Matching a 2026 selfie against a 1978 team photo works poorly: faces age, and old prints and film are grainy, small, and often shot from a distance (team photos, game action, helmets). The practical approach is to have each member confirm a few photos of themselves *from their era*, and use those as the reference. Expect "suggestions to confirm", not reliable automatic identification.

### Privacy and legal issues (the deciding factor)
Face prints are **biometric data**, which several US states regulate strictly:
- **Illinois (BIPA):** written notice, consent (electronic is allowed), a published retention and deletion policy, and no selling. People can sue directly, including class actions, with statutory damages per violation. This is the law behind large settlements against photo-tagging features, including Facebook's.
- **Texas and Washington:** consent required, plus limits on retention and disclosure; enforced by the state attorney general. Texas has enforced actively.
- **Colorado** (and a growing list of states with comprehensive privacy laws) treat biometrics as sensitive data requiring consent.

The hard part: running face detection on a photo creates face prints of *everyone* in it, including teammates who never joined, coaches, and people who have since passed away. None of them consented.

### Recommended design, if we build it
1. **Opt-in only.** A member turns on "find photos of me", reads a plain-language notice, and consents. Nobody else is ever identified automatically.
2. **Reference from consenting members only.** Face prints are stored only for opted-in members, built from photos they confirm are them.
3. **Suggestions, not auto-tags.** The system suggests "this might be you"; the member (or a moderator) confirms before any tag appears.
4. **Discard everything else.** Face prints for faces that don't match an opted-in member are not kept.
5. **Isolated per school.** Each school has its own collection; prints are never compared across schools.
6. **Easy opt-out with deletion.** Turning it off deletes that member's face prints promptly, per a published retention policy.
7. **Legal review first.** A privacy lawyer reviews the notice, consent flow, and retention policy before launch, with particular attention to Illinois members.

### Recommendation
Don't build it yet. Ship manual people-tagging in Phase 2: it is free, works on any photo, can name people who will never join, and tells us whether people search by person often enough to justify more. If they do, add opt-in face-assisted tagging as **Phase 5**, using Amazon Rekognition (faster to build, better accuracy than we would get ourselves, negligible cost at our scale), following the design above. Nothing in the earlier phases needs to change to allow it later.

## 12. Decisions needed from Steve

1. **Enrollment model** (A1): invite-or-request with approval, as proposed?
2. **Video limits** (A3): 4 GB per file cap OK? Any need for full-game film?
3. **Budget and hosting** (A4): is ~$40–85/month at launch acceptable? (Hosting on Railway was confirmed by Steve on 2026-12-10; Clerk, R2, and Mux still to approve.)
4. **Name and domain:** is "TeamSpace" the public name, and should we register a domain now?
5. **College relationship:** independent alumni site, or coordinate with Hastings College alumni relations (affects use of name/logo)?
6. **First admins:** who besides Steve will moderate Hastings College?
7. **Texting identity:** will TeamSpace have a business entity with an EIN (for example an LLC), or register for texting as a sole proprietor? Either works; it changes the carrier registration type.
8. **Face recognition:** agree to defer it to an optional Phase 5 after manual tagging proves the need?

## 13. Glossary

- **Tenant:** a customer whose data must be kept separate; here, a school.
- **Row-Level Security (RLS):** a database feature that filters rows by who is asking, enforced inside the database.
- **Signed URL:** a link that includes a cryptographic signature and expiry time, granting temporary access to one file.
- **Egress:** data sent out of a cloud provider to users (downloads, viewing); often billed per GB.
- **Adaptive streaming:** video delivered in several qualities, with the player switching automatically to match the viewer's connection.
- **A2P 10DLC:** the US carrier registration system for business text messages sent from ordinary 10-digit numbers.
- **Biometric data / face print:** a numerical description of a person's face used to recognize them; regulated by several US states.
- **Multipart upload:** sending a large file in chunks that can be retried individually.
- **Webhook:** a service calling our app to say something finished (for example, "video ready").
- **Preview deployment:** a temporary live copy of the site built from a pull request, for review before merging.
