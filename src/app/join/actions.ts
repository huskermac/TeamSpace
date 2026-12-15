"use server";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireUser } from "@/server/auth/session";
import { requestToJoin } from "@/server/data/enrollment";

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((s) => s || null)
    .nullable()
    .catch(null);

const schema = z.object({
  schoolId: z.uuid(),
  eraId: z
    .string()
    .transform((s) => s || null)
    .pipe(z.uuid().nullable())
    .catch(null),
  yearsText: text(100),
  position: text(100),
  message: text(2000),
});

export async function requestToJoinAction(slug: string, form: FormData) {
  const user = await requireUser();
  const parsed = schema.safeParse({
    schoolId: form.get("schoolId"),
    eraId: form.get("eraId") ?? "",
    yearsText: form.get("yearsText"),
    position: form.get("position"),
    message: form.get("message"),
  });
  if (!parsed.success) redirect(`/join/${slug}?notice=invalid`);
  const outcome = await requestToJoin(user.id, parsed.data);
  if (outcome === "already_member") redirect(`/s/${slug}`);
  redirect(`/home?notice=${outcome}`);
}
