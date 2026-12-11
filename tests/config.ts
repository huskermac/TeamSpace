/** Connection settings for the test database. */
const adminUrl = new URL(
  process.env.TEST_DATABASE_ADMIN_URL ?? "postgres://postgres:postgres@localhost:5432/postgres",
);

export const TEST_DB_NAME = "teamspace_test";
// The teamspace_app role is shared by every database on one Postgres server, so
// the test run reuses your local APP_DB_PASSWORD (if set) rather than changing it.
export const TEST_APP_PASSWORD = process.env.APP_DB_PASSWORD ?? "teamspace_test_app_pw";

export const adminDatabaseUrl = adminUrl.toString();

const owner = new URL(adminUrl);
owner.pathname = `/${TEST_DB_NAME}`;
export const ownerDatabaseUrl = owner.toString();

const app = new URL(owner);
app.username = "teamspace_app";
app.password = TEST_APP_PASSWORD;
export const appDatabaseUrl = app.toString();
