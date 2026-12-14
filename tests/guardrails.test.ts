/**
 * Structural guardrails: these fail if a future change quietly weakens the
 * security model (for example a new table added without Row-Level Security).
 */
import { afterAll, describe, expect, it } from "vitest";
import { closePools, ownerPool } from "./helpers";

afterAll(closePools);

describe("database guardrails", () => {
  it("every table in the public schema has Row-Level Security enabled", async () => {
    const { rows } = await ownerPool.query<{ table: string }>(`
      select c.relname as table
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity`);
    expect(rows.map((r) => r.table)).toEqual([]);
  });

  it("every RLS-enabled table has at least one policy", async () => {
    const { rows } = await ownerPool.query<{ table: string }>(`
      select c.relname as table
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind in ('r', 'p')
         and not exists (select 1 from pg_policy p where p.polrelid = c.oid)`);
    expect(rows.map((r) => r.table)).toEqual([]);
  });

  it("the app role cannot bypass RLS and owns nothing", async () => {
    const { rows } = await ownerPool.query(`
      select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb
        from pg_roles where rolname = 'teamspace_app'`);
    expect(rows[0]).toEqual({
      rolsuper: false,
      rolbypassrls: false,
      rolcreaterole: false,
      rolcreatedb: false,
    });
    const owned = await ownerPool.query(`
      select c.relname from pg_class c join pg_roles r on r.oid = c.relowner
       where r.rolname = 'teamspace_app'`);
    expect(owned.rows).toEqual([]);
  });

  it("security-definer helper functions pin their search_path", async () => {
    const { rows } = await ownerPool.query<{ name: string }>(`
      select p.proname as name
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'app' and p.prosecdef
         and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%')`);
    expect(rows.map((r) => r.name)).toEqual([]);
  });
});
