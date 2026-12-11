import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Produce a self-contained server (.next/standalone) so the Docker image
  // only carries what production needs. See Dockerfile.
  output: "standalone",
  // Cache Components is intentionally off: every TeamSpace page is private and
  // per-user, so we render on each request and never risk caching one
  // member's view for another. Revisit for public pages later.
  poweredByHeader: false,
  // pg-boss and pg are server-only Node libraries; keep them out of bundling.
  serverExternalPackages: ["pg", "pg-boss"],
};

export default nextConfig;
