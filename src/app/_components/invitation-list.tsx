import { revokeInvitationAction } from "@/app/s/[slug]/actions";
import type { listInvitations } from "@/server/data/enrollment";

type Rows = Awaited<ReturnType<typeof listInvitations>>;

const fmt = (d: Date | null) =>
  d ? d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "";

function stateLabel(r: Rows[number]) {
  switch (r.state) {
    case "accepted":
      return `Joined ${fmt(r.acceptedAt)}${r.acceptedName ? ` as ${r.acceptedName}` : ""}`;
    case "revoked":
      return "Revoked";
    case "expired":
      return "Expired";
    default:
      return r.channel === "email"
        ? r.sentAt
          ? `Emailed ${fmt(r.sentAt)}`
          : "Email queued"
        : "Link created";
  }
}

/** A table of invitations with a revoke button on the open ones. */
export function InvitationList({
  rows,
  slug,
  page,
  showSender,
  eraNames,
}: {
  rows: Rows;
  slug: string;
  page: string;
  showSender: boolean;
  eraNames: Map<string, string>;
}) {
  if (rows.length === 0) return <p className="muted">No invitations yet.</p>;
  const revoke = revokeInvitationAction.bind(null, slug, page);
  return (
    <table className="list">
      <thead>
        <tr>
          <th>Invited</th>
          <th>Era</th>
          {showSender && <th>By</th>}
          <th>Status</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.id}>
            <td>
              {r.inviteeName || r.email || <span className="muted">Shared link</span>}
              {r.inviteeName && r.email && <div className="hint">{r.email}</div>}
              <div className="hint">Created {fmt(r.createdAt)}</div>
            </td>
            <td>{r.eraId ? eraNames.get(r.eraId) : ""}</td>
            {showSender && <td>{r.inviterName}</td>}
            <td>
              {stateLabel(r)}
              {r.state === "accepted" &&
                r.email &&
                r.acceptedEmail &&
                r.email.toLowerCase() !== r.acceptedEmail.toLowerCase() && (
                  <div className="hint">Signed in as {r.acceptedEmail}</div>
                )}
            </td>
            <td>
              {r.state === "pending" && (
                <form action={revoke}>
                  <input type="hidden" name="invitationId" value={r.id} />
                  <button type="submit" className="secondary">
                    Revoke
                  </button>
                </form>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
