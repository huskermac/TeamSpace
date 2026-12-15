import Link from "next/link";
import { requireUser } from "@/server/auth/session";
import { listJoinableSchools } from "@/server/data/enrollment";

export const metadata = { title: "Join a school" };

export default async function JoinPage() {
  const user = await requireUser();
  const schools = await listJoinableSchools(user.id);
  return (
    <section>
      <h1>Join a school</h1>
      <p className="muted">
        If a teammate sent you an invitation link, use that instead: it lets you in right away.
        Otherwise, ask to join and a moderator will review your request.
      </p>
      {schools.length === 0 ? (
        <div className="card">You are already a member of every school on TeamSpace.</div>
      ) : (
        <ul className="plain card">
          {schools.map((s) => (
            <li key={s.id}>
              {s.name}{" "}
              {s.membershipStatus === "pending" ? (
                <span className="badge">request pending</span>
              ) : s.membershipStatus === "suspended" ? (
                <span className="badge">suspended</span>
              ) : (
                <Link href={`/join/${s.slug}`}>Ask to join →</Link>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
