/**
 * Invitation link tokens.
 *
 * The token in an invite link is HMAC-SHA256(INVITE_LINK_SECRET, invitation ID),
 * base64url encoded (43 characters, 256 bits). Consequences:
 *
 * - The database stores only SHA-256(token) (invitations.token_hash). Someone
 *   who reads the database cannot build a working link without the secret.
 * - The worker can rebuild the exact same link for the invitation email from
 *   the invitation ID alone, so the token never sits in the job queue either.
 * - Rotating INVITE_LINK_SECRET invalidates every outstanding invitation link
 *   (useful in an emergency; otherwise leave it alone).
 */
import { createHash, createHmac } from "node:crypto";
import { env } from "../env";

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function inviteToken(invitationId: string, secret = env("invites").INVITE_LINK_SECRET) {
  return createHmac("sha256", secret)
    .update(`teamspace-invite:v1:${invitationId}`)
    .digest("base64url");
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Cheap shape check before touching the database. */
export function isWellFormedToken(token: string): boolean {
  return TOKEN_RE.test(token);
}

export function inviteUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/invite/${token}`;
}
