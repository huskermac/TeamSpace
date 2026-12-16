"use server";
/**
 * Edit or remove one photo or video. Each action re-checks who the user is;
 * Row-Level Security and app.remove_media decide what they may change.
 */
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireUser } from "@/server/auth/session";
import { getSchoolAccess } from "@/server/data/enrollment";
import { removeMedia, updateMedia } from "@/server/data/media";

const editSchema = z.object({
  caption: z
    .string()
    .trim()
    .max(2000)
    .transform((s) => s || null),
  takenYear: z
    .string()
    .trim()
    .transform((s) => (s ? Number(s) : null))
    .pipe(z.number().int().min(1850).max(2200).nullable()),
  eraIds: z.array(z.uuid()).max(20),
});

export async function updateMediaAction(slug: string, mediaId: string, form: FormData) {
  const user = await requireUser();
  const access = await getSchoolAccess(user.id, slug);
  if (!access || !z.uuid().safeParse(mediaId).success) redirect("/home");
  const parsed = editSchema.safeParse({
    caption: form.get("caption") ?? "",
    takenYear: form.get("takenYear") ?? "",
    eraIds: form.getAll("eraIds"),
  });
  const base = `/s/${encodeURIComponent(slug)}/media/${mediaId}`;
  if (!parsed.success) redirect(`${base}?notice=invalid`);
  const ok = await updateMedia(user.id, access.school.id, mediaId, parsed.data);
  redirect(`${base}?notice=${ok ? "saved" : "not-allowed"}`);
}

export async function removeMediaAction(slug: string, mediaId: string, form: FormData) {
  const user = await requireUser();
  const access = await getSchoolAccess(user.id, slug);
  if (!access || !z.uuid().safeParse(mediaId).success) redirect("/home");
  const reason =
    z
      .string()
      .trim()
      .max(1000)
      .catch("")
      .parse(form.get("reason") ?? "") || null;
  const outcome = await removeMedia(user.id, mediaId, reason);
  if (outcome === "not_found") {
    redirect(`/s/${encodeURIComponent(slug)}/media/${mediaId}?notice=not-allowed`);
  }
  redirect(`/s/${encodeURIComponent(slug)}/gallery?notice=${outcome}`);
}
