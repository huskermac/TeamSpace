import Link from "next/link";
import { notFound } from "next/navigation";
import { SchoolNav } from "@/app/_components/school-nav";
import { requireUser } from "@/server/auth/session";
import { getSchoolAccess } from "@/server/data/enrollment";
import { getSchoolOverview } from "@/server/data/schools";

export default async function SchoolPage(props: PageProps<"/s/[slug]">) {
  const { slug } = await props.params;
  const { notice } = await props.searchParams;
  const user = await requireUser();
  const [overview, access] = await Promise.all([
    getSchoolOverview(user.id, slug),
    getSchoolAccess(user.id, slug),
  ]);
  // Not a member (or no such school): answer exactly the same way, so outsiders
  // cannot even confirm which schools exist.
  if (!overview || !access) notFound();

  const { school, eras, members, memberEras } = overview;
  const eraName = new Map(eras.map((e) => [e.id, e.name]));

  return (
    <section>
      <h1>{school.name}</h1>
      <SchoolNav access={access} />
      {notice === "welcome" && (
        <p className="notice notice-ok" role="status">
          Welcome to {school.name}! <Link href={`/s/${slug}/profile`}>Add your era and years</Link>{" "}
          so teammates can find you.
        </p>
      )}

      <div className="card">
        <h2>Eras</h2>
        {eras.length === 0 ? (
          <p className="muted">No eras yet.</p>
        ) : (
          <ul className="plain">
            {eras.map((e) => (
              <li key={e.id}>
                {e.name}{" "}
                <span className="muted">
                  ({e.startYear}–{e.endYear})
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="card">
        <h2>Members ({members.length})</h2>
        <ul className="plain">
          {members.map((m) => {
            const names = memberEras
              .filter((me) => me.membershipId === m.membershipId)
              .map((me) => eraName.get(me.eraId))
              .filter(Boolean);
            return (
              <li key={m.userId}>
                {m.displayName || "Unnamed member"}
                {m.role !== "member" && <span className="badge">{m.role}</span>}
                {names.length > 0 && <span className="muted"> · {names.join(", ")}</span>}
              </li>
            );
          })}
        </ul>
      </div>

      <div className="card muted">Photo and video gallery arrives in Phase 1.</div>
    </section>
  );
}
