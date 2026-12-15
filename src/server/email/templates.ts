/**
 * Email wording. Plain, short and readable for an audience that may not be
 * used to apps: who sent it, what it is, one obvious button.
 */
import { esc } from "./index";

type Rendered = { subject: string; text: string; html: string };

function layout(bodyHtml: string): string {
  return `<!doctype html><html><body style="margin:0;background:#fafaf7;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#1d1d1b">
<div style="max-width:560px;margin:0 auto;padding:24px">
<div style="font-weight:700;font-size:20px;margin-bottom:16px">TeamSpace</div>
<div style="background:#fff;border:1px solid #e4e2dc;border-radius:10px;padding:24px;font-size:16px;line-height:1.5">
${bodyHtml}
</div>
<p style="color:#6b6b66;font-size:13px;margin-top:16px">TeamSpace is a private photo and video site for teammates. Content is only visible to members of the same school.</p>
</div></body></html>`;
}

function button(href: string, label: string): string {
  return `<p style="margin:24px 0"><a href="${esc(href)}" style="background:#7a1f2b;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block">${esc(label)}</a></p>`;
}

export function invitationEmail(p: {
  inviterName: string;
  schoolName: string;
  inviteeName: string | null;
  eraName: string | null;
  link: string;
  expiresAt: Date;
}): Rendered {
  const inviter = p.inviterName || "A teammate";
  const greeting = p.inviteeName ? `Hi ${p.inviteeName},` : "Hi,";
  const era = p.eraName ? ` (${p.eraName})` : "";
  const expires = p.expiresAt.toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  const subject = `${inviter} invited you to ${p.schoolName} on TeamSpace`;
  const text = `${greeting}

${inviter} invited you to join ${p.schoolName}${era} on TeamSpace, a private place for old teammates to share photos and videos.

Accept the invitation: ${p.link}

The link works once and expires on ${expires}. If you were not expecting this, you can ignore this email.`;
  const html = layout(`<p>${esc(greeting)}</p>
<p><strong>${esc(inviter)}</strong> invited you to join <strong>${esc(p.schoolName)}${esc(era)}</strong> on TeamSpace, a private place for old teammates to share photos and videos.</p>
${button(p.link, "Accept the invitation")}
<p style="color:#6b6b66;font-size:14px">The link works once and expires on ${esc(expires)}. If the button does not work, copy this address into your browser:<br>${esc(p.link)}</p>
<p style="color:#6b6b66;font-size:14px">If you were not expecting this, you can ignore this email.</p>`);
  return { subject, text, html };
}

export function joinRequestForModeratorsEmail(p: {
  requesterName: string;
  requesterEmail: string | null;
  schoolName: string;
  eraName: string | null;
  yearsText: string | null;
  position: string | null;
  message: string | null;
  link: string;
}): Rendered {
  const who = p.requesterName || p.requesterEmail || "Someone";
  const details = [
    p.requesterEmail && `Email: ${p.requesterEmail}`,
    p.eraName && `Era: ${p.eraName}`,
    p.yearsText && `Years: ${p.yearsText}`,
    p.position && `Position: ${p.position}`,
    p.message && `Message: ${p.message}`,
  ].filter(Boolean) as string[];
  const subject = `${who} asked to join ${p.schoolName} on TeamSpace`;
  const text = `${who} asked to join ${p.schoolName}.

${details.join("\n")}

Review the request: ${p.link}`;
  const html =
    layout(`<p><strong>${esc(who)}</strong> asked to join <strong>${esc(p.schoolName)}</strong>.</p>
${details.length ? `<ul>${details.map((d) => `<li>${esc(d)}</li>`).join("")}</ul>` : ""}
${button(p.link, "Review the request")}`);
  return { subject, text, html };
}

export function joinDecisionEmail(p: {
  approved: boolean;
  name: string;
  schoolName: string;
  note: string | null;
  link: string;
}): Rendered {
  const greeting = p.name ? `Hi ${p.name},` : "Hi,";
  if (p.approved) {
    const subject = `Welcome to ${p.schoolName} on TeamSpace`;
    const text = `${greeting}

Your request to join ${p.schoolName} on TeamSpace was approved.${p.note ? `\n\nNote: ${p.note}` : ""}

Open TeamSpace: ${p.link}`;
    const html = layout(`<p>${esc(greeting)}</p>
<p>Your request to join <strong>${esc(p.schoolName)}</strong> on TeamSpace was approved. Welcome!</p>
${p.note ? `<p><em>${esc(p.note)}</em></p>` : ""}
${button(p.link, "Open TeamSpace")}`);
    return { subject, text, html };
  }
  const subject = `Your request to join ${p.schoolName} on TeamSpace`;
  const text = `${greeting}

Your request to join ${p.schoolName} on TeamSpace was not approved.${p.note ? `\n\nNote from the moderator: ${p.note}` : ""}

If you think this is a mistake, ask a teammate who is already a member to send you an invitation.`;
  const html = layout(`<p>${esc(greeting)}</p>
<p>Your request to join <strong>${esc(p.schoolName)}</strong> on TeamSpace was not approved.</p>
${p.note ? `<p>Note from the moderator: <em>${esc(p.note)}</em></p>` : ""}
<p>If you think this is a mistake, ask a teammate who is already a member to send you an invitation.</p>`);
  return { subject, text, html };
}
