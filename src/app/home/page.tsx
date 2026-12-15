import Link from "next/link";
import { Notice } from "@/app/_components/notice";
import { requireUser } from "@/server/auth/session";
import { listMyMemberships } from "@/server/data/schools";

export const metadata = { title: "My schools" };

export default async function HomePage(props: PageProps<"/home">) {
  const { notice } = await props.searchParams;
  const user = await requireUser();
  const memberships = await listMyMemberships(user.id);

  return (
    <section>
      <h1>My schools</h1>
      <Notice code={notice} />
      {memberships.length === 0 ? (
        <div className="card">
          <p>You are not a member of any school yet.</p>
          <p className="muted">
            If a teammate sent you an invitation link, open it to join right away. Otherwise you can{" "}
            <Link href="/join">ask to join a school</Link>.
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
              {m.status === "pending" ? (
                <span className="badge">request pending</span>
              ) : (
                m.status !== "active" && <span className="badge">{m.status}</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {memberships.length > 0 && (
        <p className="muted">
          <Link href="/join">Join another school</Link>
        </p>
      )}
    </section>
  );
}
