"use server";
/**
 * Form actions for a school's enrollment pages. Each one re-checks who the
 * user is and what they may do (never trusting the page that rendered the
 * form), then calls the data layer, where Row-Level Security applies again.
 */
import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireUser } from "@/server/auth/session";
import {
  createInvitation,
  decideJoinRequest,
  getSchoolAccess,
  revokeInvitation,
  setMembershipEras,
  updateMembership,
} from "@/server/data/enrollment";

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((s) => s || null)
    .nullable()
    .catch(null);
const optionalUuid = z
  .string()
  .transform((s) => s || null)
  .pipe(z.uuid().nullable())
  .nullable()
  .catch(null);

async function accessOrNotFound(slug: string) {
  const user = await requireUser();
  const access = await getSchoolAccess(user.id, slug);
  if (!access) redirect("/home");
  return { user, access };
}

const PAGES = new Set(["invite", "manage", "profile"]);

function back(slug: string, page: string, notice: string): never {
  const target = PAGES.has(page) ? page : "";
  redirect(`/s/${encodeURIComponent(slug)}/${target}?notice=${encodeURIComponent(notice)}`);
}

// ---------------------------------------------------------------------------
// Invitations
// ---------------------------------------------------------------------------

export type InviteFormState =
  | { status: "idle" }
  | { status: "error"; message: string }
  | {
      status: "created";
      link: string;
      emailQueued: boolean;
      email: string | null;
      name: string | null;
    };

const inviteSchema = z.object({
  email: z
    .string()
    .trim()
    .transform((s) => s || null)
    .pipe(z.email("That email address does not look right.").nullable()),
  inviteeName: optionalText(100),
  eraId: optionalUuid,
});

export async function createInvitationAction(
  slug: string,
  _prev: InviteFormState,
  form: FormData,
): Promise<InviteFormState> {
  const { user, access } = await accessOrNotFound(slug);
  const parsed = inviteSchema.safeParse({
    email: form.get("email") ?? "",
    inviteeName: form.get("inviteeName"),
    eraId: form.get("eraId"),
  });
  if (!parsed.success) {
    return { status: "error", message: parsed.error.issues[0]?.message ?? "Check the form." };
  }
  const result = await createInvitation(user.id, access.school.id, parsed.data);
  if (!result.ok) return { status: "error", message: result.error };
  refresh();
  return {
    status: "created",
    link: result.link,
    emailQueued: result.emailQueued,
    email: parsed.data.email,
    name: parsed.data.inviteeName,
  };
}

export async function revokeInvitationAction(slug: string, page: string, form: FormData) {
  const user = await requireUser();
  const id = z.uuid().safeParse(form.get("invitationId"));
  if (!id.success) back(slug, page, "invalid");
  const ok = await revokeInvitation(user.id, id.data);
  back(slug, page, ok ? "revoked" : "revoke-failed");
}

// ---------------------------------------------------------------------------
// Join requests
// ---------------------------------------------------------------------------

export async function decideJoinRequestAction(slug: string, form: FormData) {
  const { user, access } = await accessOrNotFound(slug);
  if (!access.canModerate) back(slug, "manage", "not-allowed");
  const requestId = z.uuid().safeParse(form.get("requestId"));
  if (!requestId.success) back(slug, "manage", "invalid");
  const approve = form.get("decision") === "approve";
  const outcome = await decideJoinRequest(user.id, {
    requestId: requestId.data,
    approve,
    eraId: optionalUuid.parse(form.get("eraId")),
    note: optionalText(1000).parse(form.get("note")),
  });
  back(slug, "manage", outcome);
}

// ---------------------------------------------------------------------------
// Members
// ---------------------------------------------------------------------------

const erasSchema = z.object({
  membershipId: z.uuid(),
  eraIds: z.array(z.uuid()).max(20),
  yearsText: optionalText(100),
  position: optionalText(100),
});

export async function setErasAction(slug: string, page: string, form: FormData) {
  const { user, access } = await accessOrNotFound(slug);
  const parsed = erasSchema.safeParse({
    membershipId: form.get("membershipId"),
    eraIds: form.getAll("eraIds"),
    yearsText: form.get("yearsText"),
    position: form.get("position"),
  });
  if (!parsed.success) back(slug, page, "invalid");
  const result = await setMembershipEras(user.id, { schoolId: access.school.id, ...parsed.data });
  back(slug, page, result.ok ? "saved" : "not-allowed");
}

const memberUpdateSchema = z.object({
  membershipId: z.uuid(),
  role: z.enum(["member", "moderator", "admin"]).optional(),
  status: z.enum(["active", "suspended"]).optional(),
});

export async function updateMemberAction(slug: string, form: FormData) {
  const { user, access } = await accessOrNotFound(slug);
  if (!access.canModerate) back(slug, "manage", "not-allowed");
  const parsed = memberUpdateSchema.safeParse({
    membershipId: form.get("membershipId"),
    role: form.get("role") || undefined,
    status: form.get("status") || undefined,
  });
  if (!parsed.success) back(slug, "manage", "invalid");
  const result = await updateMembership(user.id, { schoolId: access.school.id, ...parsed.data });
  back(slug, "manage", result.ok ? "saved" : result.error);
}
