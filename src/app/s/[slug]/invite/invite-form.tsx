"use client";
/**
 * The invite form. After a successful submit it shows the invitation link so
 * the member can also send it themselves (a text message from their own phone
 * is often the most trusted way to reach an old teammate).
 */
import { useActionState, useState } from "react";
import { createInvitationAction, type InviteFormState } from "../actions";

type Era = { id: string; name: string };

export function InviteForm({
  slug,
  schoolName,
  eras,
}: {
  slug: string;
  schoolName: string;
  eras: Era[];
}) {
  const [state, formAction, pending] = useActionState<InviteFormState, FormData>(
    createInvitationAction.bind(null, slug),
    { status: "idle" },
  );
  const [copied, setCopied] = useState(false);

  if (state.status === "created") {
    const textBody = `${state.name ? `Hi ${state.name}, ` : ""}I invited you to ${schoolName} on TeamSpace, our private photo and video site. Join here: ${state.link}`;
    return (
      <div className="card">
        <h2>Invitation created</h2>
        {state.emailQueued ? (
          <p>
            We are emailing the invitation to <strong>{state.email}</strong>. You can also send the
            link yourself:
          </p>
        ) : (
          <p>Send this link to your teammate. It works once and expires in 14 days.</p>
        )}
        <div className="linkbox">
          <input
            type="text"
            readOnly
            value={state.link}
            aria-label="Invitation link"
            onFocus={(e) => e.currentTarget.select()}
          />
          <button
            type="button"
            className="secondary"
            onClick={async () => {
              await navigator.clipboard.writeText(state.link);
              setCopied(true);
            }}
          >
            {copied ? "Copied" : "Copy link"}
          </button>
          <a className="button secondary" href={`sms:?&body=${encodeURIComponent(textBody)}`}>
            Text it from my phone
          </a>
        </div>
        <p className="hint">
          Anyone with this link can use it once, so send it only to the person you are inviting.
        </p>
        <p>
          <a href={`/s/${slug}/invite`}>Invite someone else</a>
        </p>
      </div>
    );
  }

  return (
    <form action={formAction} className="stack card">
      {state.status === "error" && <p className="notice notice-error">{state.message}</p>}
      <label>
        Their name <span className="hint">(optional, used in the greeting)</span>
        <input type="text" name="inviteeName" maxLength={100} autoComplete="off" />
      </label>
      <label>
        Their email{" "}
        <span className="hint">(optional: leave empty to get a link to send yourself)</span>
        <input type="email" name="email" maxLength={254} autoComplete="off" />
      </label>
      {eras.length > 0 && (
        <label>
          Era <span className="hint">(they will be placed in it when they join)</span>
          <select name="eraId" defaultValue={eras.length === 1 ? eras[0].id : ""}>
            <option value="">Not sure</option>
            {eras.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <div>
        <button type="submit" disabled={pending}>
          {pending ? "Creating…" : "Create invitation"}
        </button>
      </div>
    </form>
  );
}
