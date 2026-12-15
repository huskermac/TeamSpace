"use server";
import { redirect } from "next/navigation";
import { requireUser } from "@/server/auth/session";
import { acceptInvitation } from "@/server/data/enrollment";

/**
 * Accepting is a deliberate button press (a POST), never a side effect of
 * opening the link: email scanners and link previews open links too.
 */
export async function acceptInvitationAction(token: string) {
  const user = await requireUser();
  const { outcome, schoolSlug } = await acceptInvitation(user.id, token);
  if ((outcome === "joined" || outcome === "already_member") && schoolSlug) {
    redirect(`/s/${schoolSlug}?notice=${outcome === "joined" ? "welcome" : "already_member"}`);
  }
  redirect(`/invite/${token}?result=${outcome}`);
}
