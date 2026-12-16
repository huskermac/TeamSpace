/**
 * Download the original file. The link on the page points here, not at
 * storage: the storage link is signed only when clicked, after the membership
 * check, and expires in minutes.
 */
import { z } from "zod";
import { requireUser } from "@/server/auth/session";
import { downloadLink } from "@/server/data/media";

export async function GET(_req: Request, ctx: RouteContext<"/api/media/[id]/download">) {
  const user = await requireUser();
  const id = z.uuid().safeParse((await ctx.params).id);
  const url = id.success ? await downloadLink(user.id, id.data) : null;
  if (!url) return new Response("Not found", { status: 404 });
  return new Response(null, {
    status: 302,
    headers: { location: url, "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
}
