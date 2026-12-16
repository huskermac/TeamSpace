import Link from "next/link";
import { notFound } from "next/navigation";
import { duration } from "@/app/_components/format";
import { Notice } from "@/app/_components/notice";
import { SchoolNav } from "@/app/_components/school-nav";
import { requireUser } from "@/server/auth/session";
import { getSchoolAccess, listEras } from "@/server/data/enrollment";
import { getMediaView } from "@/server/data/media";
import { formatBytes } from "@/server/media/rules";
import { removeMediaAction, updateMediaAction } from "./actions";
import { VideoPlayer } from "./video-player";

export const metadata = { title: "Photo or video" };

export default async function MediaPage(props: PageProps<"/s/[slug]/media/[id]">) {
  const { slug, id } = await props.params;
  const { notice } = await props.searchParams;
  const user = await requireUser();
  const access = await getSchoolAccess(user.id, slug);
  if (!access || !/^[0-9a-f-]{36}$/i.test(id)) notFound();
  const [view, eras] = await Promise.all([
    getMediaView(user.id, access.school.id, id, { canModerate: access.canModerate }),
    listEras(user.id, access.school.id),
  ]);
  if (!view) notFound();
  const { item } = view;
  const title = item.caption ?? (item.kind === "video" ? "Video" : "Photo");
  const eraNames = eras.filter((e) => view.eraIds.includes(e.id)).map((e) => e.name);

  return (
    <section>
      <p>
        <Link href={`/s/${slug}/gallery`}>← Gallery</Link>
      </p>
      <SchoolNav access={access} />
      <Notice code={notice} />

      <div className="viewer">
        {item.status === "ready" && view.photoUrl && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={view.photoUrl} alt={title} />
        )}
        {item.status === "ready" && view.video && (
          <VideoPlayer
            playbackId={view.video.playbackId}
            tokens={view.video.tokens}
            title={title}
          />
        )}
        {item.status === "processing" && (
          <div className="card muted">
            {item.kind === "video"
              ? "This video is being prepared for streaming. It usually takes a few minutes."
              : "This photo is being processed."}
          </div>
        )}
        {item.status === "uploading" && (
          <div className="card muted">The upload has not finished.</div>
        )}
        {item.status === "failed" && (
          <div className="notice notice-error">
            This file could not be processed. {item.failureReason}
          </div>
        )}
      </div>

      <div className="card">
        <h1 style={{ marginTop: 0 }}>{title}</h1>
        <p className="muted">
          Uploaded by {view.uploader.name} on{" "}
          {item.createdAt.toLocaleDateString("en-US", { dateStyle: "medium" })}
          {item.takenYear ? ` · ${item.takenYear}` : ""}
          {eraNames.length ? ` · ${eraNames.join(", ")}` : ""}
          {item.kind === "video" && item.durationS ? ` · ${duration(item.durationS)}` : ""}
          {item.width && item.height ? ` · ${item.width}×${item.height}` : ""}
        </p>
        {item.status === "ready" && (
          <p>
            <a className="button" href={`/api/media/${item.id}/download`}>
              Download original ({formatBytes(item.sizeBytes)})
            </a>
          </p>
        )}
        {view.isMine && item.kind === "photo" && item.hadLocation && (
          <p className="hint">
            {item.keepLocation
              ? "You chose to keep the GPS location in the original file."
              : "GPS location was removed from this photo."}
          </p>
        )}
      </div>

      {view.canEdit && (
        <details className="card">
          <summary>Edit{view.isMine ? "" : " (as moderator)"}</summary>
          <form action={updateMediaAction.bind(null, slug, item.id)} className="stack">
            <label>
              Caption
              <textarea name="caption" maxLength={2000} defaultValue={item.caption ?? ""} />
            </label>
            <label>
              Year
              <input
                type="number"
                name="takenYear"
                min={1850}
                max={2200}
                defaultValue={item.takenYear ?? ""}
              />
            </label>
            <fieldset className="checks" style={{ border: "none", padding: 0 }}>
              <legend style={{ fontWeight: 600, marginBottom: "0.4rem" }}>Era</legend>
              {eras.map((e) => (
                <label key={e.id}>
                  <input
                    type="checkbox"
                    name="eraIds"
                    value={e.id}
                    defaultChecked={view.eraIds.includes(e.id)}
                  />
                  {e.name}
                </label>
              ))}
            </fieldset>
            <div>
              <button type="submit">Save</button>
            </div>
          </form>
          <hr />
          <form action={removeMediaAction.bind(null, slug, item.id)} className="stack">
            {!view.isMine && (
              <label>
                Reason <span className="hint">(recorded in the audit log)</span>
                <input type="text" name="reason" maxLength={1000} />
              </label>
            )}
            <div>
              <button type="submit" className="button-danger">
                Remove from the gallery
              </button>
            </div>
          </form>
        </details>
      )}
    </section>
  );
}
