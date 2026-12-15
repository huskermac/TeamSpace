# How people join a school

This is how invitations, requests to join and era assignment work, for a reader who knows
application architecture but not this codebase. It builds on [foundations.md](foundations.md).

## The two ways in

```
            Invitation (fast path)                     Request to join (nobody invited them)
            ──────────────────────                     ─────────────────────────────────────
 Member ── "Invite a teammate" ──▶ invitation      Person ── /join/<school> form ──▶ join request
   (name, optional email, optional era)              (era, years, position, note)  + PENDING membership
            │                                                        │
            ├─ email given: worker emails the link                   └─ worker emails the school's
            └─ always: link shown to copy or                            moderators and admins
               "Text it from my phone"                                               │
            │                                        Moderator ── Manage page ── Approve / Decline
 Teammate opens /invite/<token>                        (can correct the era, add a note)
   sees who invited them and where                                   │
   signs in or creates an account                    Approve: membership ACTIVE, era recorded
   presses "Accept and join"                         Decline: pending membership removed,
            │                                                 request kept for the record
 ACTIVE member, placed in the invited era            Worker emails the person the answer
```

An invitation needs no further approval: the member who sends it vouches for the person
(architecture.md A1). A request to join always needs a moderator or admin.

Who may invite is a per-school setting. By default any active member may; a school whose settings
contain `{"whoCanInvite": "moderators"}` limits it to moderators and admins.

## Invitation links

- **Single use, 14 days.** The link stops working once accepted, when revoked, when it expires, or
  if the person who sent it is suspended or leaves the school.
- **Nothing usable is stored.** The token in the link is an HMAC of the invitation ID with the
  secret `INVITE_LINK_SECRET`. The database keeps only a SHA-256 hash of the token, and the email
  job carries only the invitation ID; the worker rebuilds the link when it sends the email. A copy of
  the database or the job queue therefore contains no working links.
- **Accepting is a button, not a page load.** Email security scanners and chat link previews open
  links automatically; if opening the link accepted it, a scanner could use up the invitation.
- **The email address is not enforced.** People often sign in with a different address (for
  example "Sign in with Google"), so whoever presses Accept with the link joins. The audit log
  records whether the address matched, and the invitation lists show "Signed in as …" when it did
  not, so a moderator can spot a forwarded link. This can be tightened per school later.
- **Limits.** One open invitation per email address per school. Members can create 20 invitations
  per 24 hours, moderators and admins 200, so a stolen account cannot be used to spam.

## Eras

A member's era(s) come from the invitation or the approved request. Members can change their own
under **My eras** (era, years played, position); admins can change anyone's on the Manage page.
Moderators can correct the era when approving a request.

## Roles on the Manage page

| Action                                | Member | Moderator              | Admin |
| ------------------------------------- | ------ | ---------------------- | ----- |
| Invite (default setting)              | yes    | yes                    | yes   |
| See and revoke own invitations        | yes    | yes                    | yes   |
| See and revoke everyone's invitations | no     | yes                    | yes   |
| Approve or decline requests           | no     | yes                    | yes   |
| Suspend or reinstate                  | no     | plain members only     | yes   |
| Change roles, change others' eras     | no     | no                     | yes   |

Nobody can change their own role or status there, and a school always keeps at least one active
admin.

## Where the rules are enforced

As everywhere in TeamSpace, twice:

1. **In Postgres** (`drizzle/0003_enrollment_security.sql`). Row-Level Security decides who can see
   invitations and requests. Actions that a non-member takes (accepting, asking to join) and
   approvals run through database functions that check the rules and do the whole change in one
   transaction (`app.accept_invitation`, `app.request_to_join`, `app.decide_join_request`). The app
   role can create and revoke invitations but cannot mark one accepted, extend it, delete it, or
   write join requests directly.
2. **In the app** (`src/server/data/enrollment.ts`): friendly messages, rate limits, the last-admin
   rule.

`tests/enrollment.test.ts` covers the flows and `tests/tenant-isolation.test.ts` proves one
school's admins cannot see, create, revoke or decide anything in another.

## Email

Pages never send email. They queue a job in the same database transaction as the change
(`invitations.send-email`, `join-requests.notify-moderators`, `join-requests.notify-decision`), and
the worker sends it through **Resend**. Each message has an idempotency key, so a retried job never
sends a duplicate. Failures retry with backoff for about an hour; an address the provider rejects
outright is logged and not retried.

Without `RESEND_API_KEY` (local development) the worker writes the email to its log instead. The
inviter always gets the link on screen too, so invitations work even before email is set up.

## Setup needed

1. In Infisical, add `INVITE_LINK_SECRET` to all three environments (a different random value of
   48+ letters and digits in each).
2. Create a Resend account, verify the sending domain (`theoldcrew.com`: Resend shows DNS records to
   add), and add `RESEND_API_KEY` and `EMAIL_FROM` to Infisical staging and production.
3. In production, set `APP_BASE_URL` to the public address once the domain is connected.

See [secrets.md](secrets.md) for the full catalogue.
