import { describe, expect, it } from "vitest";
import { deriveAppDatabaseUrl } from "../src/server/env";

describe("deriveAppDatabaseUrl", () => {
  it("keeps host, port and database but uses the restricted role", () => {
    const url = deriveAppDatabaseUrl(
      "postgresql://postgres:ownerpw@postgres.railway.internal:5432/railway",
      "s3cretAppPassword",
    );
    expect(url).toBe(
      "postgresql://teamspace_app:s3cretAppPassword@postgres.railway.internal:5432/railway",
    );
  });

  it("encodes characters that are special in URLs", () => {
    const url = new URL(deriveAppDatabaseUrl("postgres://u:p@h:5432/db", "a/b@c:d"));
    expect(decodeURIComponent(url.password)).toBe("a/b@c:d");
  });
});
