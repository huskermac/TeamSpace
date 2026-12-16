/** Every part is sent: verify in storage, assemble, and hand to the worker. */
import { z } from "zod";
import { completeUpload } from "@/server/data/media";
import { api, fail, json } from "@/server/http";

export async function POST(req: Request, ctx: RouteContext<"/api/uploads/[id]/complete">) {
  return api(req, async (user) => {
    const id = z.uuid().safeParse((await ctx.params).id);
    if (!id.success) return fail(404, "Upload not found.");
    const result = await completeUpload(user.id, id.data);
    if (!result.ok) return fail(result.status ?? 400, result.error);
    return json(result);
  });
}
