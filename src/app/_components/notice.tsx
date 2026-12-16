/**
 * Short confirmation or error banners after a form action. Actions redirect
 * with ?notice=<code>; only known codes are shown, so a crafted link cannot
 * put arbitrary text on a TeamSpace page.
 */
const NOTICES: Record<string, { text: string; kind: "ok" | "error" }> = {
  saved: { text: "Saved.", kind: "ok" },
  revoked: { text: "Invitation revoked. The link no longer works.", kind: "ok" },
  "revoke-failed": {
    text: "That invitation could not be revoked (already used or revoked?).",
    kind: "error",
  },
  approved: { text: "Approved. They are now a member and will get an email.", kind: "ok" },
  declined: { text: "Declined. They will get an email.", kind: "ok" },
  already_decided: { text: "Someone already decided that request.", kind: "error" },
  not_found: { text: "That request no longer exists.", kind: "error" },
  "not-allowed": { text: "You are not allowed to make that change.", kind: "error" },
  "not-found": { text: "That member was not found.", kind: "error" },
  self: { text: "You cannot change your own role or status.", kind: "error" },
  pending: { text: "Use the join requests list for pending members.", kind: "error" },
  "last-admin": { text: "A school must keep at least one active admin.", kind: "error" },
  invalid: { text: "Something in the form was not valid. Please try again.", kind: "error" },
  requested: {
    text: "Request sent. A moderator will review it, and you will get an email with the answer.",
    kind: "ok",
  },
  already_pending: { text: "You already have a request waiting for review.", kind: "ok" },
  already_member: { text: "You are already a member.", kind: "ok" },
  suspended: { text: "Your membership is suspended. Contact a school admin.", kind: "error" },
  removed: {
    text: "Removed from the gallery. The files are deleted after 14 days.",
    kind: "ok",
  },
  already_removed: { text: "That item was already removed.", kind: "ok" },
};

export function Notice({ code }: { code: string | string[] | undefined }) {
  const key = Array.isArray(code) ? code[0] : code;
  const n = key ? NOTICES[key] : undefined;
  if (!n) return null;
  return (
    <p className={`notice notice-${n.kind}`} role="status">
      {n.text}
    </p>
  );
}
