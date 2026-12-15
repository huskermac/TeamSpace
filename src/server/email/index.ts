/**
 * Sending email.
 *
 * Only the worker sends email (pages queue a job instead), so a slow or failing
 * email provider never slows down or breaks a page, and failed sends retry
 * automatically according to the queue's policy.
 *
 * Two transports:
 * - Resend (https://resend.com), when RESEND_API_KEY is set. Each message has
 *   an idempotency key, so a retried job never sends the same email twice
 *   (Resend remembers keys for 24 hours).
 * - Log, when it is not (local development): the message is written to the
 *   worker's log instead and reported as not delivered.
 */
import type { Logger } from "pino";
import { env } from "../env";

export type EmailMessage = {
  to: string[];
  subject: string;
  text: string;
  html: string;
  /** Same key = same email. Use something like "invitation/<id>". */
  idempotencyKey: string;
  replyTo?: string;
};

export type SendResult = { delivered: boolean; providerId?: string };

export interface EmailTransport {
  readonly name: string;
  send(msg: EmailMessage): Promise<SendResult>;
}

/** A provider answer that retrying cannot fix (bad address, bad key...). */
export class PermanentEmailError extends Error {}

export function resendTransport(apiKey: string, from: string, fetchImpl = fetch): EmailTransport {
  return {
    name: "resend",
    async send(msg) {
      const res = await fetchImpl("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": msg.idempotencyKey.slice(0, 256),
        },
        body: JSON.stringify({
          from,
          to: msg.to,
          subject: msg.subject,
          text: msg.text,
          html: msg.html,
          ...(msg.replyTo ? { reply_to: msg.replyTo } : {}),
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        const body = (await res.json().catch(() => ({}))) as { id?: string };
        return { delivered: true, providerId: body.id };
      }
      const detail = await res.text().catch(() => "");
      // 429 (rate limit), 409 (same key still in flight) and 5xx are worth retrying.
      const retryable = res.status === 429 || res.status === 409 || res.status >= 500;
      const message = `Resend answered ${res.status}: ${detail.slice(0, 500)}`;
      throw retryable ? new Error(message) : new PermanentEmailError(message);
    },
  };
}

export function logTransport(log: Pick<Logger, "warn">): EmailTransport {
  return {
    name: "log",
    async send(msg) {
      log.warn(
        { to: msg.to, subject: msg.subject, text: msg.text },
        "RESEND_API_KEY is not set: email NOT sent, logged instead",
      );
      return { delivered: false };
    },
  };
}

/** A transport that keeps messages in memory (tests). */
export function memoryTransport(): EmailTransport & { sent: EmailMessage[] } {
  const sent: EmailMessage[] = [];
  return {
    name: "memory",
    sent,
    async send(msg) {
      sent.push(msg);
      return { delivered: true, providerId: `mem_${sent.length}` };
    },
  };
}

export function transportFromEnv(log: Pick<Logger, "warn">): EmailTransport {
  const e = env("email");
  if (e.RESEND_API_KEY && e.EMAIL_FROM) return resendTransport(e.RESEND_API_KEY, e.EMAIL_FROM);
  return logTransport(log);
}

/** Escape text for safe inclusion in HTML email bodies. */
export function esc(s: string | null | undefined): string {
  return (s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
