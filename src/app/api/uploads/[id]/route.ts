/**
 * GET: what has arrived so far (lets an interrupted upload resume).
 * DELETE: abandon an unfinished upload.
 */
import { z } from "zod";
import { cancelUpload, uploadStatus } from "@/server/data/media";
import { api, fail, json } from "@/server/http";

const id = z.uuid();

export async function GET(req: Request, ctx: RouteContext<"/api/uploads/[id]">) {
  return api(req, async (user) => {
    const parsed = id.safeParse((await ctx.params).id);
    if (!parsed.success) return fail(404, "Upload not found.");
    const result = await uploadStatus(user.id, parsed.data);
    if (!result.ok) return fail(result.status ?? 400, result.error);
    return json(result);
  });
}

export async function DELETE(req: Request, ctx: RouteContext<"/api/uploads/[id]">) {
  return api(req, async (user) => {
    const parsed = id.safeParse((await ctx.params).id);
    if (!parsed.success) return fail(404, "Upload not found.");
    return (await cancelUpload(user.id, parsed.data))
      ? json({ ok: true })
      : fail(404, "Upload not found.");
  });
}
