-- =============================================================================
-- 0001_security: database roles, Row-Level Security (RLS) and helper functions
-- =============================================================================
--
-- How tenant isolation works at the database layer (docs/architecture.md 4.2):
--
-- 1. The web app connects as the role `teamspace_app`. It does not own any
--    table, is not a superuser and cannot bypass RLS. Migrations, the seed
--    script and the background worker connect as the database owner instead.
--
-- 2. At the start of every transaction the app runs
--        SELECT set_config('app.user_id', '<our users.id>', true)
--    (the `true` makes it transaction-local, the same as SET LOCAL). This is
--    safe with connection pooling because it disappears at COMMIT/ROLLBACK.
--
-- 3. The policies below read that setting. If it is missing, app.current_user_id()
--    is NULL and every policy evaluates to false: the app sees nothing. In other
--    words, forgetting to set the user fails closed, not open.
--
-- RLS is the safety net for the tenant boundary and coarse roles. Finer rules
-- (for example "an admin may not demote the last admin") live in the
-- application layer, on top of this.
-- =============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'teamspace_app') THEN
    -- NOLOGIN until scripts/migrate.ts gives it a password from APP_DB_PASSWORD.
    CREATE ROLE teamspace_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$$;
--> statement-breakpoint

CREATE SCHEMA IF NOT EXISTS app;
--> statement-breakpoint
REVOKE ALL ON SCHEMA app FROM PUBLIC;
--> statement-breakpoint
GRANT USAGE ON SCHEMA app TO teamspace_app;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO teamspace_app;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Helper functions used by policies
-- ---------------------------------------------------------------------------

-- The TeamSpace user acting in this transaction, or NULL.
CREATE FUNCTION app.current_user_id() RETURNS uuid
  LANGUAGE sql STABLE
  SET search_path = pg_catalog
AS $$
  SELECT nullif(current_setting('app.user_id', true), '')::uuid
$$;
--> statement-breakpoint

-- The helpers below are SECURITY DEFINER: they run with the owner's rights so
-- they can read users/memberships without recursively triggering the policies
-- on those same tables. Each one only ever answers about the current user.

CREATE FUNCTION app.is_platform_admin() RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  SELECT coalesce(
    (SELECT u.is_platform_admin
       FROM public.users u
      WHERE u.id = app.current_user_id() AND u.deleted_at IS NULL),
    false)
$$;
--> statement-breakpoint

-- Schools where the current user is an ACTIVE member (any role).
CREATE FUNCTION app.active_school_ids() RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  SELECT m.school_id
    FROM public.memberships m
    JOIN public.users u ON u.id = m.user_id
   WHERE m.user_id = app.current_user_id()
     AND m.status = 'active'
     AND u.deleted_at IS NULL
$$;
--> statement-breakpoint

-- Does the current user hold one of these roles, actively, in this school?
CREATE FUNCTION app.has_school_role(p_school_id uuid, p_roles public.membership_role[])
  RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.memberships m
      JOIN public.users u ON u.id = m.user_id
     WHERE m.user_id = app.current_user_id()
       AND m.school_id = p_school_id
       AND m.status = 'active'
       AND m.role = ANY (p_roles)
       AND u.deleted_at IS NULL)
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Identity provisioning (called by the web app with a Clerk-verified ID)
-- ---------------------------------------------------------------------------

-- Look up our user ID for a sign-in provider ID. Returns NULL if unknown.
CREATE FUNCTION app.user_id_for_auth(p_auth_provider_id text) RETURNS uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  SELECT u.id FROM public.users u
   WHERE u.auth_provider_id = p_auth_provider_id AND u.deleted_at IS NULL
$$;
--> statement-breakpoint

-- Create or refresh a user from the sign-in provider's profile. Returns our ID.
-- Never touches is_platform_admin, and never revives a deleted user.
CREATE FUNCTION app.upsert_user_from_auth(
    p_auth_provider_id text,
    p_email text,
    p_display_name text,
    p_avatar_url text)
  RETURNS uuid
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_auth_provider_id IS NULL OR length(p_auth_provider_id) = 0 THEN
    RAISE EXCEPTION 'auth provider id is required';
  END IF;

  INSERT INTO public.users AS u (auth_provider_id, email, display_name, avatar_url)
  VALUES (p_auth_provider_id, p_email, coalesce(p_display_name, ''), p_avatar_url)
  ON CONFLICT (auth_provider_id) DO UPDATE
     SET email        = EXCLUDED.email,
         display_name = CASE WHEN EXCLUDED.display_name = '' THEN u.display_name
                             ELSE EXCLUDED.display_name END,
         avatar_url   = EXCLUDED.avatar_url
   WHERE u.deleted_at IS NULL
  RETURNING u.id INTO v_id;

  RETURN v_id; -- NULL if the user was deleted
END
$$;
--> statement-breakpoint

-- Called when the sign-in provider reports the account was deleted.
CREATE FUNCTION app.mark_user_deleted(p_auth_provider_id text) RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  UPDATE public.users SET deleted_at = now()
   WHERE auth_provider_id = p_auth_provider_id AND deleted_at IS NULL
$$;
--> statement-breakpoint

-- Keep updated_at honest without relying on application code.
CREATE FUNCTION app.touch_updated_at() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
--> statement-breakpoint

CREATE TRIGGER schools_touch_updated_at BEFORE UPDATE ON public.schools
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER eras_touch_updated_at BEFORE UPDATE ON public.eras
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER users_touch_updated_at BEFORE UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER memberships_touch_updated_at BEFORE UPDATE ON public.memberships
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER membership_eras_touch_updated_at BEFORE UPDATE ON public.membership_eras
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
--> statement-breakpoint

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA app FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION
  app.current_user_id(),
  app.is_platform_admin(),
  app.active_school_ids(),
  app.has_school_role(uuid, public.membership_role[]),
  app.user_id_for_auth(text),
  app.upsert_user_from_auth(text, text, text, text),
  app.mark_user_deleted(text)
TO teamspace_app;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Table privileges for the app role (no ownership, no TRUNCATE, no DDL)
-- ---------------------------------------------------------------------------

GRANT SELECT, INSERT, UPDATE, DELETE ON public.schools, public.eras,
  public.memberships, public.membership_eras TO teamspace_app;
--> statement-breakpoint
-- Users are created only through app.upsert_user_from_auth. A user may edit
-- only harmless profile columns; is_platform_admin is not grantable here.
GRANT SELECT ON public.users TO teamspace_app;
--> statement-breakpoint
GRANT UPDATE (display_name, avatar_url) ON public.users TO teamspace_app;
--> statement-breakpoint
-- The audit log is append-only for the app.
GRANT SELECT, INSERT ON public.audit_log TO teamspace_app;
--> statement-breakpoint
GRANT USAGE ON SEQUENCE public.audit_log_id_seq TO teamspace_app;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Row-Level Security
-- ---------------------------------------------------------------------------

ALTER TABLE public.schools ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.eras ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.memberships ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.membership_eras ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint

-- schools ---------------------------------------------------------------------
-- Any signed-in user may see the name of an active school (needed for
-- "request to join"). Members see their own schools even if archived.
CREATE POLICY schools_select ON public.schools FOR SELECT TO teamspace_app
  USING (
    (status = 'active' AND app.current_user_id() IS NOT NULL)
    OR id IN (SELECT app.active_school_ids())
    OR app.is_platform_admin()
  );
--> statement-breakpoint
CREATE POLICY schools_insert ON public.schools FOR INSERT TO teamspace_app
  WITH CHECK (app.is_platform_admin());
--> statement-breakpoint
CREATE POLICY schools_update ON public.schools FOR UPDATE TO teamspace_app
  USING (app.is_platform_admin() OR app.has_school_role(id, '{admin}'))
  WITH CHECK (app.is_platform_admin() OR app.has_school_role(id, '{admin}'));
--> statement-breakpoint
CREATE POLICY schools_delete ON public.schools FOR DELETE TO teamspace_app
  USING (app.is_platform_admin());
--> statement-breakpoint

-- eras ------------------------------------------------------------------------
-- Every active member of a school sees all of its eras. Admins manage them.
CREATE POLICY eras_select ON public.eras FOR SELECT TO teamspace_app
  USING (school_id IN (SELECT app.active_school_ids()) OR app.is_platform_admin());
--> statement-breakpoint
CREATE POLICY eras_write ON public.eras FOR ALL TO teamspace_app
  USING (app.is_platform_admin() OR app.has_school_role(school_id, '{admin}'))
  WITH CHECK (app.is_platform_admin() OR app.has_school_role(school_id, '{admin}'));
--> statement-breakpoint

-- memberships -----------------------------------------------------------------
-- You always see your own memberships (including pending ones). Active members
-- see the active members of their schools. Moderators and admins also see
-- pending and suspended memberships, so they can approve requests.
CREATE POLICY memberships_select ON public.memberships FOR SELECT TO teamspace_app
  USING (
    user_id = app.current_user_id()
    OR (school_id IN (SELECT app.active_school_ids())
        AND (status = 'active' OR app.has_school_role(school_id, '{moderator,admin}')))
    OR app.is_platform_admin()
  );
--> statement-breakpoint
-- A user may request to join (pending, plain member). Admins may add anyone.
CREATE POLICY memberships_insert ON public.memberships FOR INSERT TO teamspace_app
  WITH CHECK (
    (user_id = app.current_user_id() AND status = 'pending' AND role = 'member')
    OR app.has_school_role(school_id, '{admin}')
    OR app.is_platform_admin()
  );
--> statement-breakpoint
-- Admins manage any membership in their school. Moderators may only act on
-- plain members (approve, suspend) and may not hand out roles.
CREATE POLICY memberships_update ON public.memberships FOR UPDATE TO teamspace_app
  USING (
    app.is_platform_admin()
    OR app.has_school_role(school_id, '{admin}')
    OR (app.has_school_role(school_id, '{moderator}') AND role = 'member')
  )
  WITH CHECK (
    app.is_platform_admin()
    OR app.has_school_role(school_id, '{admin}')
    OR (app.has_school_role(school_id, '{moderator}') AND role = 'member')
  );
--> statement-breakpoint
-- Leave a school yourself, or be removed by an admin.
CREATE POLICY memberships_delete ON public.memberships FOR DELETE TO teamspace_app
  USING (
    user_id = app.current_user_id()
    OR app.has_school_role(school_id, '{admin}')
    OR app.is_platform_admin()
  );
--> statement-breakpoint

-- membership_eras -------------------------------------------------------------
-- Visible to every active member of the school, and to the membership's owner.
-- Members manage the eras on their own membership; admins manage anyone's.
CREATE POLICY membership_eras_select ON public.membership_eras FOR SELECT TO teamspace_app
  USING (
    school_id IN (SELECT app.active_school_ids())
    OR EXISTS (SELECT 1 FROM public.memberships m
                WHERE m.id = membership_id AND m.user_id = app.current_user_id())
    OR app.is_platform_admin()
  );
--> statement-breakpoint
CREATE POLICY membership_eras_write ON public.membership_eras FOR ALL TO teamspace_app
  USING (
    EXISTS (SELECT 1 FROM public.memberships m
             WHERE m.id = membership_id AND m.user_id = app.current_user_id())
    OR app.has_school_role(school_id, '{admin}')
    OR app.is_platform_admin()
  )
  WITH CHECK (
    EXISTS (SELECT 1 FROM public.memberships m
             WHERE m.id = membership_id AND m.user_id = app.current_user_id())
    OR app.has_school_role(school_id, '{admin}')
    OR app.is_platform_admin()
  );
--> statement-breakpoint

-- users -----------------------------------------------------------------------
-- You can see a user if you can see at least one of their memberships (that
-- check itself goes through the memberships policy above), or yourself.
CREATE POLICY users_select ON public.users FOR SELECT TO teamspace_app
  USING (
    id = app.current_user_id()
    OR EXISTS (SELECT 1 FROM public.memberships m WHERE m.user_id = users.id)
    OR app.is_platform_admin()
  );
--> statement-breakpoint
CREATE POLICY users_update_self ON public.users FOR UPDATE TO teamspace_app
  USING (id = app.current_user_id())
  WITH CHECK (id = app.current_user_id());
--> statement-breakpoint

-- audit_log -------------------------------------------------------------------
CREATE POLICY audit_log_select ON public.audit_log FOR SELECT TO teamspace_app
  USING (
    app.is_platform_admin()
    OR (school_id IS NOT NULL AND app.has_school_role(school_id, '{moderator,admin}'))
  );
--> statement-breakpoint
-- You may only record actions as yourself, in a school you are active in.
CREATE POLICY audit_log_insert ON public.audit_log FOR INSERT TO teamspace_app
  WITH CHECK (
    actor_id = app.current_user_id()
    AND (school_id IS NULL
         OR school_id IN (SELECT app.active_school_ids())
         OR app.is_platform_admin())
  );
