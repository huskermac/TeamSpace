import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Notice } from "@/app/_components/notice";
import { requireUser } from "@/server/auth/session";
import { getJoinOptions } from "@/server/data/enrollment";
import { requestToJoinAction } from "../actions";

export const metadata = { title: "Ask to join" };

export default async function JoinSchoolPage(props: PageProps<"/join/[slug]">) {
  const { slug } = await props.params;
  const { notice } = await props.searchParams;
  const user = await requireUser();
  const options = await getJoinOptions(user.id, slug);
  if (!options) notFound();
  if (options.myStatus === "active") redirect(`/s/${slug}`);

  return (
    <section>
      <h1>Ask to join {options.school.name}</h1>
      <Notice code={notice} />
      {options.myStatus === "pending" ? (
        <div className="card">
          Your request is waiting for a moderator. You will get an email when it is decided.{" "}
          <Link href="/home">Back to my schools</Link>
        </div>
      ) : options.myStatus === "suspended" ? (
        <div className="card">Your membership is suspended. Contact a school admin.</div>
      ) : (
        <form action={requestToJoinAction.bind(null, slug)} className="stack card">
          <input type="hidden" name="schoolId" value={options.school.id} />
          <p className="hint" style={{ margin: 0 }}>
            Tell the moderators who you are so they can recognize you. Only moderators and admins
            see this.
          </p>
          {options.eras.length > 0 && (
            <label>
              Era
              <select
                name="eraId"
                defaultValue={options.eras.length === 1 ? options.eras[0].id : ""}
              >
                <option value="">Not sure</option>
                {options.eras.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            Years you played <span className="hint">(for example 1977–1980)</span>
            <input type="text" name="yearsText" maxLength={100} />
          </label>
          <label>
            Position
            <input type="text" name="position" maxLength={100} />
          </label>
          <label>
            Anything else? <span className="hint">(coaches, teammates who can vouch for you…)</span>
            <textarea name="message" maxLength={2000} />
          </label>
          <div>
            <button type="submit">Send request</button>
          </div>
        </form>
      )}
    </section>
  );
}
