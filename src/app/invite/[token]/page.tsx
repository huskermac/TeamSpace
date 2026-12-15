import Link from "next/link";
import { auth } from "@clerk/nextjs/server";
import { previewInvitation } from "@/server/data/enrollment";
import { acceptInvitationAction } from "./actions";

export const metadata = { title: "Your invitation" };

const PROBLEMS: Record<string, string> = {
  expired: "This invitation has expired. Ask the person who invited you to send a new one.",
  revoked: "This invitation was withdrawn. Ask a teammate who is a member to invite you again.",
  accepted: "This invitation has already been used.",
  used: "This invitation has already been used by someone else. Each link works once.",
  not_found: "This invitation link is not valid. Check that you copied all of it.",
  suspended: "Your membership in this school is suspended. Contact a school admin.",
};

/**
 * Public page (no sign-in needed to look): says who invited you and where,
 * then asks you to sign in or create an account, and to press Accept.
 */
export default async function InvitationPage(props: PageProps<"/invite/[token]">) {
  const { token } = await props.params;
  const { result } = await props.searchParams;
  const [invitation, { userId }] = await Promise.all([previewInvitation(token), auth()]);
  const problemKey =
    typeof result === "string" ? result : invitation ? invitation.state : "not_found";
  const problem = PROBLEMS[problemKey];

  if (!invitation || problem) {
    return (
      <section>
        <h1>Invitation</h1>
        <div className="card">
          <p>{problem ?? PROBLEMS.not_found}</p>
          <p>
            <Link href="/home">Go to TeamSpace</Link>
          </p>
        </div>
      </section>
    );
  }

  const here = `/invite/${token}`;
  return (
    <section>
      <h1>You are invited</h1>
      <div className="card">
        <p>
          {invitation.inviteeName ? `${invitation.inviteeName}, ` : ""}
          <strong>{invitation.inviterName || "A teammate"}</strong> invited you to join{" "}
          <strong>{invitation.schoolName}</strong>
          {invitation.eraName ? ` (${invitation.eraName})` : ""} on TeamSpace, a private place for
          old teammates to share photos and videos.
        </p>
        {userId ? (
          <form action={acceptInvitationAction.bind(null, token)}>
            <button type="submit">Accept and join</button>
          </form>
        ) : (
          <>
            <p>
              First, sign in, or create an account if you are new. It only takes a minute and no
              password is needed.
            </p>
            <p className="linkbox">
              <Link className="button" href={`/sign-up?redirect_url=${encodeURIComponent(here)}`}>
                Create an account
              </Link>
              <Link
                className="button secondary"
                href={`/sign-in?redirect_url=${encodeURIComponent(here)}`}
              >
                I already have an account
              </Link>
            </p>
            <p className="hint">You will come back to this page to accept.</p>
          </>
        )}
      </div>
    </section>
  );
}
