/**
 * Start an upload: checks membership and the file, opens a multipart upload in
 * storage and records the item as "uploading". The browser then asks for part
 * links (../../uploads/[id]/parts) and sends the file straight to storage.
 */
import { z } from "zod";
import { getSchoolAccess } from "@/server/data/enrollment";
import { startUpload } from "@/server/data/media";
import { api, fail, json, readJson } from "@/server/http";

const body = z.object({
  filename: z.string().min(1).max(1000),
  contentType: z.string().max(200),
  size: z.number().int().positive(),
  caption: z
    .string()
    .trim()
    .max(2000)
    .transform((s) => s || null)
    .nullable()
    .default(null),
  takenYear: z.number().int().min(1850).max(2200).nullable().default(null),
  eraIds: z.array(z.uuid()).max(20).default([]),
  keepLocation: z.boolean().default(false),
});

export async function POST(req: Request, ctx: RouteContext<"/api/s/[slug]/uploads">) {
  return api(req, async (user) => {
    const { slug } = await ctx.params;
    const access = await getSchoolAccess(user.id, slug);
    if (!access) return fail(404, "Not found.");
    const input = await readJson(req, body);
    const result = await startUpload(user.id, access.school.id, input);
    if (!result.ok) return fail(result.status ?? 400, result.error);
    return json(result, 201);
  });
}
