/**
 * Creates a fresh, fully migrated test database before the test run, using
 * exactly the same migration code that runs on Railway at deploy time.
 */
import path from "node:path";
import { Client } from "pg";
import { migrateDatabase } from "../src/server/db/migrate";
import { adminDatabaseUrl, ownerDatabaseUrl, TEST_APP_PASSWORD, TEST_DB_NAME } from "./config";

export default async function setup() {
  const admin = new Client({ connectionString: adminDatabaseUrl });
  await admin.connect();
  await admin.query(`drop database if exists ${TEST_DB_NAME} with (force)`);
  await admin.query(`create database ${TEST_DB_NAME}`);
  await admin.end();

  await migrateDatabase({
    databaseUrl: ownerDatabaseUrl,
    appDbPassword: TEST_APP_PASSWORD,
    migrationsFolder: path.resolve(import.meta.dirname, "../drizzle"),
    log: () => {},
  });
}
