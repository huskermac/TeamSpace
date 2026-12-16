/** Signed links for the next parts of an upload (each valid for one part, briefly). */
import { z } from "zod";
import { presignParts } from "@/server/data/media";
import { api, fail, json, readJson } from "@/server/http";

const body = z.object({ partNumbers: z.array(z.number().int().min(1)).min(1).max(50) });

export async function POST(req: Request, ctx: RouteContext<"/api/uploads/[id]/parts">) {
  return api(req, async (user) => {
    const id = z.uuid().safeParse((await ctx.params).id);
    if (!id.success) return fail(404, "Upload not found.");
    const { partNumbers } = await readJson(req, body);
    const result = await presignParts(user.id, id.data, partNumbers);
    if (!result.ok) return fail(result.status ?? 400, result.error);
    return json(result);
  });
}
