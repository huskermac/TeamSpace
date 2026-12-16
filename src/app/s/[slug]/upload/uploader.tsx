"use client";
/**
 * The uploader. Files go from the browser straight to storage, in 8 MB parts:
 *
 *   1. POST /api/s/{slug}/uploads        the server checks membership and the file
 *   2. POST /api/uploads/{id}/parts      signed links for the next parts
 *   3. PUT each part to storage          up to 4 at once, each retried on its own
 *   4. POST /api/uploads/{id}/complete   the server verifies and queues processing
 *
 * If the connection drops or the page is closed, choosing the same file again
 * (here, on the same device) resumes: the server reports which parts already
 * arrived and only the rest are sent.
 */
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { ACCEPT_ATTRIBUTE, classify, formatBytes, maxBytes } from "@/server/media/rules";

type Era = { id: string; name: string };
type Status = "waiting" | "uploading" | "finishing" | "done" | "error" | "cancelled";
type Row = {
  key: string;
  file: File;
  status: Status;
  sent: number;
  error?: string;
  mediaId?: string;
};

const PARALLEL_PARTS = 4;
const PART_RETRIES = 6;

class UploadError extends Error {}

async function call<T>(url: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: init?.json !== undefined ? { "content-type": "application/json" } : undefined,
    body: init?.json !== undefined ? JSON.stringify(init.json) : init?.body,
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new UploadError(data.error ?? `Request failed (${res.status}).`);
  return data;
}

function resumeKey(slug: string, f: File) {
  return `teamspace-upload:${slug}:${f.name}:${f.size}:${f.lastModified}`;
}

/** PUT one part, reporting progress. Resolves when storage has it. */
function putPart(url: string, blob: Blob, onProgress: (n: number) => void, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve()
        : reject(new Error(`storage answered ${xhr.status}`));
    xhr.onerror = () => reject(new Error("network error"));
    xhr.onabort = () => reject(new DOMException("aborted", "AbortError"));
    signal.addEventListener("abort", () => xhr.abort(), { once: true });
    xhr.send(blob);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function Uploader({
  slug,
  eras,
  myEraIds,
}: {
  slug: string;
  eras: Era[];
  myEraIds: string[];
}) {
  const [rows, setRows] = useState<Row[]>([]);
  const [eraIds, setEraIds] = useState<string[]>(myEraIds);
  const [year, setYear] = useState("");
  const [caption, setCaption] = useState("");
  const [keepLocation, setKeepLocation] = useState(false);
  const [running, setRunning] = useState(false);
  const aborts = useRef(new Map<string, AbortController>());

  const update = (key: string, patch: Partial<Row>) =>
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  // Leaving the page mid-upload loses nothing (it resumes), but warn anyway.
  useEffect(() => {
    if (!running) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [running]);

  function addFiles(list: FileList | null) {
    if (!list) return;
    const added: Row[] = [];
    for (const file of Array.from(list)) {
      const kind = classify(file.name, file.type);
      const key = `${file.name}:${file.size}:${file.lastModified}:${Math.random()}`;
      let error: string | undefined;
      if (!kind) error = "This kind of file is not supported.";
      else if (file.size === 0) error = "This file is empty.";
      else if (file.size > maxBytes(kind.kind))
        error = `Too large: the limit for a ${kind.kind} is ${formatBytes(maxBytes(kind.kind))}.`;
      added.push({ key, file, status: error ? "error" : "waiting", sent: 0, error });
    }
    setRows((rs) => [...rs, ...added]);
  }

  async function uploadOne(row: Row) {
    const { file } = row;
    const ctrl = new AbortController();
    aborts.current.set(row.key, ctrl);
    update(row.key, { status: "uploading", error: undefined });
    const storageKey = resumeKey(slug, file);

    let mediaId: string | null = localStorage.getItem(storageKey);
    let partSize = 0;
    let partCount = 0;
    const done = new Map<number, number>(); // part -> bytes already stored

    if (mediaId) {
      try {
        const s = await call<{
          status: string;
          partSize: number;
          partCount: number;
          size: number;
          uploadedParts: { partNumber: number; size: number }[];
        }>(`/api/uploads/${mediaId}`);
        if (s.status === "uploading" && s.size === file.size) {
          partSize = s.partSize;
          partCount = s.partCount;
          for (const p of s.uploadedParts) done.set(p.partNumber, p.size);
        } else {
          mediaId = null;
        }
      } catch {
        mediaId = null;
      }
      if (!mediaId) localStorage.removeItem(storageKey);
    }

    if (!mediaId) {
      const started = await call<{ mediaId: string; partSize: number; partCount: number }>(
        `/api/s/${encodeURIComponent(slug)}/uploads`,
        {
          method: "POST",
          json: {
            filename: file.name,
            contentType: file.type,
            size: file.size,
            caption: caption.trim() || null,
            takenYear: year ? Number(year) : null,
            eraIds,
            keepLocation,
          },
        },
      );
      mediaId = started.mediaId;
      partSize = started.partSize;
      partCount = started.partCount;
      localStorage.setItem(storageKey, mediaId);
    }
    update(row.key, { mediaId });

    const inFlight = new Map<number, number>();
    const report = () => {
      let sent = 0;
      for (const n of done.values()) sent += n;
      for (const n of inFlight.values()) sent += n;
      update(row.key, { sent });
    };
    report();

    const todo = Array.from({ length: partCount }, (_, i) => i + 1).filter((n) => !done.has(n));
    const links = new Map<number, string>();
    const linkFor = async (n: number, fresh = false) => {
      if (!fresh && links.has(n)) return links.get(n)!;
      // Ask for this part and a few after it, to save round trips.
      const batch = [n, ...todo.filter((m) => m > n && !links.has(m)).slice(0, 19)];
      const { urls } = await call<{ urls: { partNumber: number; url: string }[] }>(
        `/api/uploads/${mediaId}/parts`,
        { method: "POST", json: { partNumbers: fresh ? [n] : batch } },
      );
      for (const u of urls) links.set(u.partNumber, u.url);
      return links.get(n)!;
    };

    const sendPart = async (n: number) => {
      const blob = file.slice((n - 1) * partSize, Math.min(n * partSize, file.size));
      for (let attempt = 1; ; attempt++) {
        if (ctrl.signal.aborted) throw new DOMException("aborted", "AbortError");
        try {
          const url = await linkFor(n, attempt > 1);
          await putPart(
            url,
            blob,
            (b) => {
              inFlight.set(n, b);
              report();
            },
            ctrl.signal,
          );
          inFlight.delete(n);
          done.set(n, blob.size);
          report();
          return;
        } catch (err) {
          inFlight.delete(n);
          if ((err as Error).name === "AbortError" || attempt >= PART_RETRIES) throw err;
          await sleep(Math.min(30_000, 1000 * 2 ** attempt)); // back off, then retry this part
        }
      }
    };

    const queue = [...todo];
    await Promise.all(
      Array.from({ length: Math.min(PARALLEL_PARTS, queue.length) }, async () => {
        for (let n = queue.shift(); n !== undefined; n = queue.shift()) await sendPart(n);
      }),
    );

    update(row.key, { status: "finishing" });
    await call(`/api/uploads/${mediaId}/complete`, { method: "POST", json: {} });
    localStorage.removeItem(storageKey);
    update(row.key, { status: "done", sent: file.size });
  }

  async function start() {
    setRunning(true);
    try {
      for (const row of rows) {
        if (row.status !== "waiting" && !(row.status === "error" && row.mediaId)) continue;
        try {
          await uploadOne(row);
        } catch (err) {
          if ((err as Error).name === "AbortError") update(row.key, { status: "cancelled" });
          else
            update(row.key, {
              status: "error",
              error: `${(err as Error).message} Choose Upload again to resume.`,
            });
        }
      }
    } finally {
      setRunning(false);
    }
  }

  async function cancel(row: Row) {
    aborts.current.get(row.key)?.abort();
    localStorage.removeItem(resumeKey(slug, row.file));
    if (row.mediaId)
      await fetch(`/api/uploads/${row.mediaId}`, { method: "DELETE" }).catch(() => {});
    update(row.key, { status: "cancelled" });
  }

  const pending = rows.filter((r) => r.status === "waiting" || (r.status === "error" && r.mediaId));
  const finished = rows.filter((r) => r.status === "done").length;
  const thisYear = new Date().getFullYear();

  return (
    <div className="uploader">
      <div className="card stack-form">
        <label className="dropzone">
          <input
            type="file"
            multiple
            accept={ACCEPT_ATTRIBUTE}
            disabled={running}
            onChange={(e) => {
              addFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <strong>Choose photos and videos</strong>
          <span className="muted">
            Photos up to {formatBytes(maxBytes("photo"))}, videos up to{" "}
            {formatBytes(maxBytes("video"))}. JPEG, HEIC, PNG, MP4, MOV and more.
          </span>
        </label>

        <fieldset className="checks" style={{ border: "none", padding: 0 }}>
          <legend style={{ fontWeight: 600, marginBottom: "0.4rem" }}>Era</legend>
          {eras.map((e) => (
            <label key={e.id}>
              <input
                type="checkbox"
                checked={eraIds.includes(e.id)}
                disabled={running}
                onChange={(ev) =>
                  setEraIds((ids) =>
                    ev.target.checked ? [...ids, e.id] : ids.filter((i) => i !== e.id),
                  )
                }
              />
              {e.name}
            </label>
          ))}
        </fieldset>
        <label>
          Year <span className="hint">(optional; read from the photo when it has a date)</span>
          <input
            type="number"
            min={1850}
            max={thisYear}
            value={year}
            disabled={running}
            onChange={(e) => setYear(e.target.value)}
          />
        </label>
        <label>
          Caption <span className="hint">(optional, applies to every file in this batch)</span>
          <textarea
            maxLength={2000}
            value={caption}
            disabled={running}
            onChange={(e) => setCaption(e.target.value)}
          />
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={keepLocation}
            disabled={running}
            onChange={(e) => setKeepLocation(e.target.checked)}
          />
          Keep GPS location in my original photos
          <span className="hint">
            {" "}
            (off by default: phones record where a photo was taken, and we remove it)
          </span>
        </label>
        <div>
          <button type="button" onClick={start} disabled={running || pending.length === 0}>
            {running ? "Uploading…" : `Upload ${pending.length || ""}`.trim()}
          </button>
        </div>
      </div>

      {rows.length > 0 && (
        <ul className="plain card upload-list">
          {rows.map((r) => {
            const pct = r.file.size ? Math.floor((r.sent / r.file.size) * 100) : 0;
            return (
              <li key={r.key}>
                <div className="upload-row">
                  <span className="upload-name">{r.file.name}</span>
                  <span className="muted">{formatBytes(r.file.size)}</span>
                  <span className={`upload-status status-${r.status}`}>
                    {r.status === "uploading" && `${pct}%`}
                    {r.status === "waiting" && "Waiting"}
                    {r.status === "finishing" && "Checking…"}
                    {r.status === "done" && "Uploaded"}
                    {r.status === "cancelled" && "Cancelled"}
                    {r.status === "error" && "Failed"}
                  </span>
                  {(r.status === "uploading" || (r.status === "error" && r.mediaId)) && (
                    <button type="button" className="link-button" onClick={() => cancel(r)}>
                      Cancel
                    </button>
                  )}
                </div>
                {r.status === "uploading" && <progress max={100} value={pct} />}
                {r.error && <div className="hint error-text">{r.error}</div>}
              </li>
            );
          })}
        </ul>
      )}
      {finished > 0 && !running && (
        <p className="notice notice-ok" role="status">
          {finished} uploaded. Photos appear in the <Link href={`/s/${slug}/gallery`}>gallery</Link>{" "}
          within a minute; videos take a few minutes to prepare for streaming.
        </p>
      )}
    </div>
  );
}
