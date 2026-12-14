import Link from "next/link";
import { requireUser } from "@/server/auth/session";
import { listMyMemberships } from "@/server/data/schools";

export const metadata = { title: "My schools" };

export default async function HomePage() {
  const user = await requireUser();
  const memberships = await listMyMemberships(user.id);

  return (
    <section>
      <h1>My schools</h1>
      {memberships.length === 0 ? (
        <div className="card">
          <p>You are not a member of any school yet.</p>
          <p className="muted">
            Ask a teammate for an invitation. Requests to join arrive in the next release.
          </p>
        </div>
      ) : (
        <ul className="plain card">
          {memberships.map((m) => (
            <li key={m.schoolId}>
              {m.status === "active" ? (
                <Link href={`/s/${m.schoolSlug}`}>{m.schoolName}</Link>
              ) : (
                <span>{m.schoolName}</span>
              )}
              <span className="badge">{m.role}</span>
              {m.status !== "active" && <span className="badge">{m.status}</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
