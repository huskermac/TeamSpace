import Link from "next/link";
import { notFound } from "next/navigation";
import { SchoolNav } from "@/app/_components/school-nav";
import { requireUser } from "@/server/auth/session";
import { getMembershipEras, getSchoolAccess, listEras } from "@/server/data/enrollment";
import { listMyUnfinished } from "@/server/data/media";
import { Uploader } from "./uploader";

export const metadata = { title: "Upload" };

export default async function UploadPage(props: PageProps<"/s/[slug]/upload">) {
  const { slug } = await props.params;
  const user = await requireUser();
  const access = await getSchoolAccess(user.id, slug);
  if (!access) notFound();
  const [eras, mine, unfinished] = await Promise.all([
    listEras(user.id, access.school.id),
    getMembershipEras(user.id, access.school.id, access.membershipId),
    listMyUnfinished(user.id, access.school.id),
  ]);

  return (
    <section>
      <h1>Upload photos and videos</h1>
      <SchoolNav access={access} />
      <p className="muted">
        Everything you upload is visible only to members of {access.school.name}. You can edit or
        remove your uploads at any time.
      </p>
      <Uploader
        slug={slug}
        eras={eras.map((e) => ({ id: e.id, name: e.name }))}
        myEraIds={mine.map((m) => m.eraId)}
      />
      {unfinished.length > 0 && (
        <div className="card">
          <h2>Your recent uploads not in the gallery yet</h2>
          <ul className="plain">
            {unfinished.map((m) => (
              <li key={m.id}>
                {m.filename}{" "}
                <span className="badge">
                  {m.status === "uploading"
                    ? "upload not finished"
                    : m.status === "processing"
                      ? m.kind === "video"
                        ? "preparing for streaming"
                        : "processing"
                      : "failed"}
                </span>
                {m.status === "failed" && m.failureReason && (
                  <div className="hint error-text">{m.failureReason}</div>
                )}
                {m.status === "uploading" && (
                  <div className="hint">Choose the same file above to resume.</div>
                )}
                {m.status === "failed" && (
                  <div className="hint">
                    <Link href={`/s/${slug}/media/${m.id}`}>Details</Link>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
