/**
 * Structured (JSON) logging. Railway's log viewer can filter on these fields,
 * for example `@level:error` or `@queue:users.first-sign-in`.
 */
import pino from "pino";

export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  base: { service: process.env.SERVICE_NAME ?? "teamspace" },
  redact: {
    paths: ["*.password", "*.token", "*.secret", "*.authorization", "*.email", "*.phone"],
    censor: "[redacted]",
  },
});
