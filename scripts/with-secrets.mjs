#!/usr/bin/env node
/**
 * Runs a command with secrets from Infisical, e.g.
 *   node scripts/with-secrets.mjs next dev
 *   INFISICAL_ENV=staging node scripts/with-secrets.mjs tsx scripts/seed.ts
 *
 * It calls `infisical run`, which fetches the environment's secrets into the
 * child process only (nothing is written to disk). Works on Windows, macOS and
 * Linux. Requires the Infisical CLI and a one-time `infisical login`.
 */
import { spawn, spawnSync } from "node:child_process";

// The TeamSpace project in Infisical. An ID, not a secret: it grants nothing
// without an Infisical login that has been given access to the project.
const PROJECT_ID = "d7e7b3f2-f6d2-4a7f-b662-74e8ec79439c";
const env = process.env.INFISICAL_ENV ?? "dev";
const command = process.argv.slice(2);
const isWindows = process.platform === "win32";

if (command.length === 0) {
  console.error("usage: node scripts/with-secrets.mjs <command> [args...]");
  process.exit(2);
}

const probe = spawnSync("infisical", ["--version"], { shell: isWindows, stdio: "ignore" });
if (probe.error || probe.status !== 0) {
  console.error(
    "The Infisical CLI is not installed. Install it with:\n" +
      "  npm install -g @infisical/cli\n" +
      "then run `infisical login` once. See docs/setup.md (Local development).",
  );
  process.exit(1);
}

const child = spawn(
  "infisical",
  ["run", `--projectId=${PROJECT_ID}`, `--env=${env}`, "--", ...command],
  { stdio: "inherit", shell: isWindows },
);
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
