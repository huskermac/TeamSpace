import { notFound } from "next/navigation";
import { InvitationList } from "@/app/_components/invitation-list";
import { Notice } from "@/app/_components/notice";
import { SchoolNav } from "@/app/_components/school-nav";
import { requireUser } from "@/server/auth/session";
import {
  getSchoolAccess,
  listEras,
  listInvitations,
  listJoinRequests,
  listMembersForManagement,
} from "@/server/data/enrollment";
import { decideJoinRequestAction, setErasAction, updateMemberAction } from "../actions";

export const metadata = { title: "Manage members" };

const fmt = (d: Date | null) =>
  d ? d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "";

export default async function ManagePage(props: PageProps<"/s/[slug]/manage">) {
  const { slug } = await props.params;
  const { notice } = await props.searchParams;
  const user = await requireUser();
  const access = await getSchoolAccess(user.id, slug);
  // Moderators and admins only; everyone else gets the same "not found".
  if (!access?.canModerate) notFound();

  const schoolId = access.school.id;
  const [eras, requests, invites, members] = await Promise.all([
    listEras(user.id, schoolId),
    listJoinRequests(user.id, schoolId),
    listInvitations(user.id, schoolId, false),
    listMembersForManagement(user.id, schoolId),
  ]);
  const eraNames = new Map(eras.map((e) => [e.id, e.name]));
  const pending = requests.filter((r) => r.status === "pending");
  const decided = requests.filter((r) => r.status !== "pending");
  const decide = decideJoinRequestAction.bind(null, slug);
  const updateMember = updateMemberAction.bind(null, slug);
  const setEras = setErasAction.bind(null, slug, "manage");

  return (
    <section>
      <h1>Manage {access.school.name}</h1>
      <SchoolNav access={access} />
      <Notice code={notice} />

      <div className="card" id="requests">
        <h2>Requests to join ({pending.length})</h2>
        {pending.length === 0 ? (
          <p className="muted">No requests waiting.</p>
        ) : (
          <ul className="plain">
            {pending.map((r) => (
              <li key={r.id}>
                <p>
                  <strong>{r.name || "Unnamed"}</strong>{" "}
                  <span className="muted">
                    {r.email} · asked {fmt(r.createdAt)}
                  </span>
                </p>
                <p className="hint">
                  {[
                    r.eraId && `Era: ${eraNames.get(r.eraId)}`,
                    r.yearsText && `Years: ${r.yearsText}`,
                    r.position && `Position: ${r.position}`,
                  ]
                    .filter(Boolean)
                    .join(" · ") || "No era or years given."}
                </p>
                {r.message && <blockquote>{r.message}</blockquote>}
                <form action={decide} className="inline">
                  <input type="hidden" name="requestId" value={r.id} />
                  <select name="eraId" defaultValue={r.eraId ?? ""} aria-label="Era">
                    <option value="">No era</option>
                    {eras.map((e) => (
                      <option key={e.id} value={e.id}>
                        {e.name}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    name="note"
                    placeholder="Note to them (optional)"
                    maxLength={1000}
                  />
                  <button type="submit" name="decision" value="approve">
                    Approve
                  </button>
                  <button type="submit" name="decision" value="decline" className="secondary">
                    Decline
                  </button>
                </form>
              </li>
            ))}
          </ul>
        )}
        {decided.length > 0 && (
          <details>
            <summary>Decided in the last 30 days ({decided.length})</summary>
            <ul className="plain">
              {decided.map((r) => (
                <li key={r.id}>
                  {r.name || r.email} · {r.status} by {r.decidedByName ?? "someone"} on{" "}
                  {fmt(r.decidedAt)}
                  {r.decisionNote && <span className="muted"> · “{r.decisionNote}”</span>}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>

      <div className="card" id="members">
        <h2>Members ({members.length})</h2>
        <table className="list">
          <thead>
            <tr>
              <th>Member</th>
              <th>Eras</th>
              <th>Role and status</th>
            </tr>
          </thead>
          <tbody>
            {members.map((m) => {
              const isSelf = m.userId === user.id;
              const canChange = !isSelf && (access.isAdmin || m.role === "member");
              return (
                <tr key={m.membershipId}>
                  <td>
                    {m.name || "Unnamed"}
                    <div className="hint">{m.email}</div>
                    {m.joinedAt && <div className="hint">Joined {fmt(m.joinedAt)}</div>}
                  </td>
                  <td>
                    {access.isAdmin ? (
                      <form action={setEras} className="stack">
                        <input type="hidden" name="membershipId" value={m.membershipId} />
                        <div className="checks">
                          {eras.map((e) => (
                            <label key={e.id}>
                              <input
                                type="checkbox"
                                name="eraIds"
                                value={e.id}
                                defaultChecked={m.eras.some((x) => x.eraId === e.id)}
                              />
                              {e.name}
                            </label>
                          ))}
                        </div>
                        <input
                          type="text"
                          name="yearsText"
                          placeholder="Years, e.g. 1977–1980"
                          defaultValue={m.eras[0]?.yearsText ?? ""}
                          maxLength={100}
                        />
                        <input
                          type="text"
                          name="position"
                          placeholder="Position"
                          defaultValue={m.eras[0]?.position ?? ""}
                          maxLength={100}
                        />
                        <div>
                          <button type="submit" className="secondary">
                            Save eras
                          </button>
                        </div>
                      </form>
                    ) : (
                      m.eras.map((x) => eraNames.get(x.eraId)).join(", ") || (
                        <span className="muted">None</span>
                      )
                    )}
                  </td>
                  <td>
                    <span className="badge">{m.role}</span>
                    {m.status !== "active" && <span className="badge">{m.status}</span>}
                    {canChange && (
                      <div style={{ marginTop: "0.5rem", display: "grid", gap: "0.4rem" }}>
                        {access.isAdmin && (
                          <form action={updateMember} className="inline">
                            <input type="hidden" name="membershipId" value={m.membershipId} />
                            <select name="role" defaultValue={m.role} aria-label="Role">
                              <option value="member">Member</option>
                              <option value="moderator">Moderator</option>
                              <option value="admin">Admin</option>
                            </select>
                            <button type="submit" className="secondary">
                              Set role
                            </button>
                          </form>
                        )}
                        <form action={updateMember}>
                          <input type="hidden" name="membershipId" value={m.membershipId} />
                          <input
                            type="hidden"
                            name="status"
                            value={m.status === "active" ? "suspended" : "active"}
                          />
                          <button type="submit" className="secondary">
                            {m.status === "active" ? "Suspend" : "Reinstate"}
                          </button>
                        </form>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <p className="hint">
          Suspended members keep their account but see nothing in this school, and invitations they
          sent stop working.
        </p>
      </div>

      <div className="card" id="invitations">
        <h2>All invitations</h2>
        <InvitationList rows={invites} slug={slug} page="manage" showSender eraNames={eraNames} />
      </div>
    </section>
  );
}
