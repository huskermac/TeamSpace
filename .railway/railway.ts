/**
 * Railway infrastructure as code: the one description of how TeamSpace runs on Railway.
 *
 * Railway's CLI compares this file with a live environment and applies the difference:
 *   railway config plan    (read-only: shows what would change)
 *   railway config apply   (asks before changing anything)
 * The same file is applied to staging and production (PR preview environments copy staging),
 * so the environments cannot drift apart. See docs/setup.md, "Railway".
 *
 * What this file deliberately does NOT manage:
 * - Variables. Infisical is the only source of secrets and syncs them into Railway; Railway
 *   itself holds only DATABASE_URL = ${{Postgres.DATABASE_URL}}, set by hand once per service.
 * - Generated *.up.railway.app domains (Railway keeps those outside the file).
 *
 * Careful: a whole-project apply deletes any resource the file leaves out. Never remove the
 * Postgres entry below, and always read the plan before confirming an apply.
 */
import { defineRailway, github, postgres, project, service } from "railway/iac";

/** Where the services and the database run. Keep them together: the app talks to the database
 * over Railway's private network, which only stays fast within one region. */
const REGION = "us-east4-eqdc4a"; // US East (Virginia), chosen by Steve 2026-12-14

/** Files whose change should rebuild the background worker (it ignores pages and styles). */
const WORKER_WATCH = [
  "src/server/**",
  "src/worker/**",
  "scripts/**",
  "drizzle/**",
  "package*.json",
  "Dockerfile",
];

export default defineRailway(() => {
  const repo = github("huskermac/TeamSpace", { branch: "main", checkSuites: false });

  const db = postgres("Postgres", {
    region: REGION,
    volume: { allowOnlineResize: true, region: REGION, sizeMB: 5000 },
  });
  db.deploy = { multiRegionConfig: { [REGION]: { numReplicas: 1 } } };
  db.networking = { privateNetworkEndpoint: "postgres" };

  const web = service("Web", {
    source: repo,
    build: { builder: "DOCKERFILE", dockerfilePath: "Dockerfile", buildEnvironment: "V3" },
    deploy: {
      startCommand: "node server.js",
      // Migrate the database, set the web app's database password and seed the first school
      // before the new version takes traffic. If it fails, the old version keeps running.
      preDeployCommand: ["node dist/release.mjs"],
      // Railway only switches traffic once this returns 200 (it checks the database login too).
      healthcheckPath: "/api/health",
      healthcheckTimeout: 120,
      restartPolicyType: "ON_FAILURE",
      restartPolicyMaxRetries: 10,
    },
    replicas: { [REGION]: 1 },
    networking: { privateNetworkEndpoint: "teamspace" },
  });

  const worker = service("Worker", {
    source: repo,
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "Dockerfile",
      buildEnvironment: "V3",
      watchPatterns: WORKER_WATCH,
    },
    deploy: {
      startCommand: "node dist/worker.mjs",
      // Migrations only: the web service alone sets the web app's database password.
      preDeployCommand: ["node dist/release.mjs --skip-app-password"],
      restartPolicyType: "ALWAYS",
      // Give running jobs time to finish when a new version replaces this one.
      drainingSeconds: 30,
    },
    replicas: { [REGION]: 1 },
    networking: { privateNetworkEndpoint: "worker" },
  });

  return project("TeamSpace", {
    variables: { managed: false },
    resources: [web, worker, db],
  });
});
