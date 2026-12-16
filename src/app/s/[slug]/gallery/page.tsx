import Link from "next/link";
import { notFound } from "next/navigation";
import { duration } from "@/app/_components/format";
import { Notice } from "@/app/_components/notice";
import { SchoolNav } from "@/app/_components/school-nav";
import { requireUser } from "@/server/auth/session";
import { getSchoolAccess, listEras } from "@/server/data/enrollment";
import { galleryYears, listGallery } from "@/server/data/media";

export const metadata = { title: "Gallery" };

function one(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

export default async function GalleryPage(props: PageProps<"/s/[slug]/gallery">) {
  const { slug } = await props.params;
  const sp = await props.searchParams;
  const user = await requireUser();
  const access = await getSchoolAccess(user.id, slug);
  if (!access) notFound();

  const eras = await listEras(user.id, access.school.id);
  const eraParam = one(sp.era);
  const eraId = eras.some((e) => e.id === eraParam) ? eraParam! : null;
  const yearParam = Number(one(sp.year));
  const year = Number.isInteger(yearParam) && yearParam >= 1850 ? yearParam : null;
  const kindParam = one(sp.kind);
  const kind = kindParam === "photo" || kindParam === "video" ? kindParam : null;
  const cursor = one(sp.after) ?? null;

  const [{ tiles, nextCursor }, years] = await Promise.all([
    listGallery(user.id, access.school.id, { eraId, year, kind, cursor }),
    galleryYears(user.id, access.school.id),
  ]);

  const query = (extra: Record<string, string | null>) => {
    const q = new URLSearchParams();
    const all = { era: eraId, year: year ? String(year) : null, kind, ...extra };
    for (const [k, v] of Object.entries(all)) if (v) q.set(k, v);
    const s = q.toString();
    return s ? `?${s}` : "";
  };

  return (
    <section>
      <h1>{access.school.name} gallery</h1>
      <SchoolNav access={access} />
      <Notice code={sp.notice} />

      <form className="inline filters" method="get">
        <select name="era" defaultValue={eraId ?? ""} aria-label="Era">
          <option value="">All eras</option>
          {eras.map((e) => (
            <option key={e.id} value={e.id}>
              {e.name}
            </option>
          ))}
        </select>
        <select name="year" defaultValue={year ? String(year) : ""} aria-label="Year">
          <option value="">Any year</option>
          {years.map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
        </select>
        <select name="kind" defaultValue={kind ?? ""} aria-label="Type">
          <option value="">Photos and videos</option>
          <option value="photo">Photos</option>
          <option value="video">Videos</option>
        </select>
        <button type="submit">Show</button>
        {(eraId || year || kind) && <Link href={`/s/${slug}/gallery`}>Clear</Link>}
      </form>

      {tiles.length === 0 ? (
        <div className="card muted">
          {cursor
            ? "No more items."
            : eraId || year || kind
              ? "Nothing matches these filters yet."
              : "Nothing here yet. "}
          {!cursor && !(eraId || year || kind) && (
            <Link href={`/s/${slug}/upload`}>Be the first to upload a photo or video.</Link>
          )}
        </div>
      ) : (
        <ul className="gallery-grid">
          {tiles.map((t) => (
            <li key={t.id}>
              <Link href={`/s/${slug}/media/${t.id}`} className="tile">
                {t.thumbUrl ? (
                  // Signed, short-lived storage links: plain <img>, no image optimizer.
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={t.thumbUrl} alt={t.caption ?? "Photo"} loading="lazy" />
                ) : (
                  <span className="tile-placeholder">{t.kind === "video" ? "Video" : "Photo"}</span>
                )}
                {t.kind === "video" && (
                  <span className="tile-badge">▶ {duration(t.durationS) ?? "Video"}</span>
                )}
                <span className="tile-caption">
                  {t.caption ?? t.uploaderName}
                  {t.takenYear ? ` · ${t.takenYear}` : ""}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}

      {nextCursor && (
        <p>
          <Link className="button" href={`/s/${slug}/gallery${query({ after: nextCursor })}`}>
            More
          </Link>
        </p>
      )}
    </section>
  );
}
