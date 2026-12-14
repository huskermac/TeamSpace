import { describe, expect, it } from "vitest";
import { migrateDatabase } from "../src/server/db/migrate";

describe("deploy step", () => {
  it("refuses an APP_DB_PASSWORD the web app would reject, before connecting", async () => {
    await expect(
      migrateDatabase({
        // Never reached: the check runs before any connection is opened.
        databaseUrl: "postgres://nobody:nothing@127.0.0.1:1/none",
        appDbPassword: "too-short",
        migrationsFolder: "drizzle",
        log: () => {},
      }),
    ).rejects.toThrow(/at least 16 characters/);
  });
});
