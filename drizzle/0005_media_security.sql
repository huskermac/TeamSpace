-- =============================================================================
-- 0005_media_security: access rules for photos and videos
-- =============================================================================
--
-- Same model as 0001_security.sql and 0003_enrollment_security.sql.
--
-- What the web app (role teamspace_app) may do directly, through RLS:
--   * read the media of schools where the user is an active member
--     (ready items for everyone; your own unfinished or failed uploads; and,
--     for moderators and admins, everything including removed items)
--   * create an upload row, as yourself, in a school you are active in
--   * change the caption and year of your own items (moderators: any item)
--   * set the eras of your own items (moderators: any item)
--
-- Everything else is a state change that must follow rules, so it goes through
-- the SECURITY DEFINER functions below:
--   app.finish_upload(id, size)   upload verified in storage: hand it to the worker
--   app.cancel_upload(id)         abandon an upload that has not finished
--   app.remove_media(id, reason)  take an item down (uploader, moderator, admin)
--
-- Columns that point at files or at Mux (thumb_key, display_key, mux_*) are
-- written only by the worker, which connects as the owner. The app role cannot
-- update them (no column grant) or supply them on insert (the insert policy),
-- and check constraints in 0004 tie every storage key to the item's own
-- school and ID.
-- =============================================================================

CREATE TRIGGER media_items_touch_updated_at BEFORE UPDATE ON public.media_items
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Functions
-- ---------------------------------------------------------------------------

-- The browser finished sending the file and the server checked it in storage
-- (p_size is the size storage reports, not what the browser claimed). Only the
-- uploader, only while uploading, only while still an active member.
-- Outcomes: processing | not_found | not_uploading
CREATE FUNCTION app.finish_upload(p_media_id uuid, p_size bigint) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_item public.media_items%ROWTYPE;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'finish_upload: no user';
  END IF;
  SELECT * INTO v_item FROM public.media_items WHERE id = p_media_id FOR UPDATE;
  IF NOT FOUND OR v_item.uploader_id <> v_user
     OR v_item.school_id NOT IN (SELECT app.active_school_ids()) THEN
    RETURN 'not_found';
  END IF;
  IF v_item.status <> 'uploading' THEN
    RETURN 'not_uploading';
  END IF;
  -- The size check constraint rejects a file over the limit for its kind.
  UPDATE public.media_items
     SET status = 'processing', size_bytes = p_size, upload_id = NULL
   WHERE id = v_item.id;
  INSERT INTO public.audit_log (school_id, actor_id, action, target_type, target_id, details)
  VALUES (v_item.school_id, v_user, 'media.uploaded', 'media', v_item.id::text,
          jsonb_build_object('kind', v_item.kind, 'sizeBytes', p_size));
  RETURN 'processing';
END
$$;
--> statement-breakpoint

-- Abandon an unfinished upload: the row goes away (the server aborts the
-- storage upload). Returns true if a row was deleted.
CREATE FUNCTION app.cancel_upload(p_media_id uuid) RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  v_user uuid := app.current_user_id();
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'cancel_upload: no user';
  END IF;
  DELETE FROM public.media_items
   WHERE id = p_media_id AND uploader_id = v_user AND status = 'uploading';
  RETURN FOUND;
END
$$;
--> statement-breakpoint

-- Take an item down. The uploader may remove their own (while still an active
-- member); moderators and admins any item in their school; platform admins any.
-- The item disappears from the gallery at once; the worker deletes the files
-- after a grace period (see media.purge). Outcomes: removed | not_found | already_removed
CREATE FUNCTION app.remove_media(p_media_id uuid, p_reason text) RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_item public.media_items%ROWTYPE;
  v_as_moderator boolean;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'remove_media: no user';
  END IF;
  SELECT * INTO v_item FROM public.media_items WHERE id = p_media_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;
  v_as_moderator := app.has_school_role(v_item.school_id, '{moderator,admin}')
                    OR app.is_platform_admin();
  -- Someone without rights learns nothing, not even that the item exists.
  IF NOT (v_as_moderator
          OR (v_item.uploader_id = v_user
              AND v_item.school_id IN (SELECT app.active_school_ids()))) THEN
    RETURN 'not_found';
  END IF;
  IF v_item.status = 'removed' THEN
    RETURN 'already_removed';
  END IF;
  UPDATE public.media_items
     SET status = 'removed', removed_at = now(), removed_by = v_user
   WHERE id = v_item.id;
  INSERT INTO public.audit_log (school_id, actor_id, action, target_type, target_id, details)
  VALUES (v_item.school_id, v_user, 'media.removed', 'media', v_item.id::text,
          jsonb_build_object(
            'uploaderId', v_item.uploader_id,
            'byUploader', v_item.uploader_id = v_user,
            'previousStatus', v_item.status,
            'reason', nullif(left(btrim(p_reason), 1000), '')));
  RETURN 'removed';
END
$$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION
  app.finish_upload(uuid, bigint),
  app.cancel_upload(uuid),
  app.remove_media(uuid, text)
FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION
  app.finish_upload(uuid, bigint),
  app.cancel_upload(uuid),
  app.remove_media(uuid, text)
TO teamspace_app;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Table privileges for the app role
-- ---------------------------------------------------------------------------
GRANT SELECT ON public.media_items TO teamspace_app;
--> statement-breakpoint
-- Creating an upload. (The query builder names every column, sending DEFAULT
-- for unset ones, so the grant is table-wide; the insert policy below refuses
-- any row that arrives with processing results already filled in.)
GRANT INSERT ON public.media_items TO teamspace_app;
--> statement-breakpoint
GRANT UPDATE (caption, taken_year) ON public.media_items TO teamspace_app;
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON public.media_eras TO teamspace_app;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Row-Level Security
-- ---------------------------------------------------------------------------

ALTER TABLE public.media_items ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.media_eras ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint

-- media_items -----------------------------------------------------------------
CREATE POLICY media_items_select ON public.media_items FOR SELECT TO teamspace_app
  USING (
    (school_id IN (SELECT app.active_school_ids())
     AND (status = 'ready'
          OR (uploader_id = app.current_user_id() AND status <> 'removed')
          OR app.has_school_role(school_id, '{moderator,admin}')))
    OR app.is_platform_admin()
  );
--> statement-breakpoint
-- Only as yourself, only where you are an active member, and only as a fresh
-- upload: everything the worker fills in must still be empty.
CREATE POLICY media_items_insert ON public.media_items FOR INSERT TO teamspace_app
  WITH CHECK (
    uploader_id = app.current_user_id()
    AND school_id IN (SELECT app.active_school_ids())
    AND status = 'uploading'
    AND thumb_key IS NULL AND display_key IS NULL
    AND mux_asset_id IS NULL AND mux_playback_id IS NULL
    AND checksum_sha256 IS NULL AND had_location IS NULL AND failure_reason IS NULL
    AND width IS NULL AND height IS NULL AND duration_s IS NULL AND taken_at IS NULL
    AND processed_at IS NULL AND removed_at IS NULL AND removed_by IS NULL
  );
--> statement-breakpoint
-- Editing caption and year: your own items, or any item if you moderate the
-- school. Removed items are frozen.
CREATE POLICY media_items_update ON public.media_items FOR UPDATE TO teamspace_app
  USING (
    status <> 'removed'
    AND ((uploader_id = app.current_user_id() AND school_id IN (SELECT app.active_school_ids()))
         OR app.has_school_role(school_id, '{moderator,admin}')
         OR app.is_platform_admin())
  )
  WITH CHECK (
    status <> 'removed'
    AND ((uploader_id = app.current_user_id() AND school_id IN (SELECT app.active_school_ids()))
         OR app.has_school_role(school_id, '{moderator,admin}')
         OR app.is_platform_admin())
  );
--> statement-breakpoint

-- media_eras ------------------------------------------------------------------
-- Visible whenever the item is visible (the subquery goes through the
-- media_items policy above).
CREATE POLICY media_eras_select ON public.media_eras FOR SELECT TO teamspace_app
  USING (EXISTS (SELECT 1 FROM public.media_items m WHERE m.id = media_id));
--> statement-breakpoint
-- Add or remove eras on items you could edit. The composite foreign keys
-- already guarantee the era and the item are in the same school.
CREATE POLICY media_eras_insert ON public.media_eras FOR INSERT TO teamspace_app
  WITH CHECK (
    EXISTS (SELECT 1 FROM public.media_items m
             WHERE m.id = media_id AND m.school_id = media_eras.school_id
               AND m.status <> 'removed'
               AND ((m.uploader_id = app.current_user_id()
                     AND m.school_id IN (SELECT app.active_school_ids()))
                    OR app.has_school_role(m.school_id, '{moderator,admin}')
                    OR app.is_platform_admin()))
  );
--> statement-breakpoint
CREATE POLICY media_eras_delete ON public.media_eras FOR DELETE TO teamspace_app
  USING (
    EXISTS (SELECT 1 FROM public.media_items m
             WHERE m.id = media_id
               AND m.status <> 'removed'
               AND ((m.uploader_id = app.current_user_id()
                     AND m.school_id IN (SELECT app.active_school_ids()))
                    OR app.has_school_role(m.school_id, '{moderator,admin}')
                    OR app.is_platform_admin()))
  );
--> statement-breakpoint

-- users -----------------------------------------------------------------------
-- Show who uploaded an item even if they have since left the school. This
-- check goes through the media_items policy, so it never crosses schools.
CREATE POLICY users_select_uploaders ON public.users FOR SELECT TO teamspace_app
  USING (EXISTS (SELECT 1 FROM public.media_items mi WHERE mi.uploader_id = users.id));
