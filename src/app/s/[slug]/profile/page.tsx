import { notFound } from "next/navigation";
import { Notice } from "@/app/_components/notice";
import { SchoolNav } from "@/app/_components/school-nav";
import { requireUser } from "@/server/auth/session";
import { getMembershipEras, getSchoolAccess, listEras } from "@/server/data/enrollment";
import { setErasAction } from "../actions";

export const metadata = { title: "My eras" };

export default async function ProfilePage(props: PageProps<"/s/[slug]/profile">) {
  const { slug } = await props.params;
  const { notice } = await props.searchParams;
  const user = await requireUser();
  const access = await getSchoolAccess(user.id, slug);
  if (!access) notFound();
  const [eras, mine] = await Promise.all([
    listEras(user.id, access.school.id),
    getMembershipEras(user.id, access.school.id, access.membershipId),
  ]);
  const setEras = setErasAction.bind(null, slug, "profile");

  return (
    <section>
      <h1>My eras at {access.school.name}</h1>
      <SchoolNav access={access} />
      <Notice code={notice} />
      <form action={setEras} className="stack card">
        <input type="hidden" name="membershipId" value={access.membershipId} />
        <fieldset className="checks" style={{ border: "none", padding: 0 }}>
          <legend style={{ fontWeight: 600, marginBottom: "0.4rem" }}>
            Which era(s) were you part of?
          </legend>
          {eras.map((e) => (
            <label key={e.id}>
              <input
                type="checkbox"
                name="eraIds"
                value={e.id}
                defaultChecked={mine.some((m) => m.eraId === e.id)}
              />
              {e.name}
            </label>
          ))}
        </fieldset>
        <label>
          Years you played <span className="hint">(for example 1977–1980)</span>
          <input
            type="text"
            name="yearsText"
            maxLength={100}
            defaultValue={mine[0]?.yearsText ?? ""}
          />
        </label>
        <label>
          Position
          <input
            type="text"
            name="position"
            maxLength={100}
            defaultValue={mine[0]?.position ?? ""}
          />
        </label>
        <div>
          <button type="submit">Save</button>
        </div>
      </form>
    </section>
  );
}
