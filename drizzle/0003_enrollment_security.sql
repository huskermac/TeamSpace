-- =============================================================================
-- 0003_enrollment_security: access rules for invitations and join requests
-- =============================================================================
--
-- Same model as 0001_security.sql. The web app (role teamspace_app) reads these
-- tables through Row-Level Security. State changes that cross a trust boundary
-- go through the SECURITY DEFINER functions below, each of which checks the
-- caller's rights itself and does the whole change in one step:
--
--   app.invitation_preview(token_hash)   what an invite link shows, before sign-in
--   app.accept_invitation(token_hash)    redeem an invite: become an active member
--   app.join_options(slug)               a school's name and eras, for the request form
--   app.request_to_join(...)             create a pending membership + join request
--   app.decide_join_request(...)         moderator/admin approves or declines
--
-- Why functions and not plain policies: a person accepting an invitation or
-- asking to join is, by definition, not yet a member, so RLS correctly hides
-- the school's data from them. The functions reveal or change exactly one
-- thing, for exactly the caller, after checking the rules.
-- =============================================================================

-- Deleting an era clears it from invitations and requests (they were only a
-- suggestion), instead of blocking the delete. SET NULL with a column list
-- (Postgres 15+) leaves school_id alone, which must never be NULL.
ALTER TABLE public.invitations DROP CONSTRAINT invitations_era_fk;
--> statement-breakpoint
ALTER TABLE public.invitations ADD CONSTRAINT invitations_era_fk
  FOREIGN KEY (school_id, era_id) REFERENCES public.eras (school_id, id)
  ON DELETE SET NULL (era_id);
--> statement-breakpoint
ALTER TABLE public.join_requests DROP CONSTRAINT join_requests_era_fk;
--> statement-breakpoint
ALTER TABLE public.join_requests ADD CONSTRAINT join_requests_era_fk
  FOREIGN KEY (school_id, era_id) REFERENCES public.eras (school_id, id)
  ON DELETE SET NULL (era_id);
--> statement-breakpoint

CREATE TRIGGER invitations_touch_updated_at BEFORE UPDATE ON public.invitations
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
--> statement-breakpoint
CREATE TRIGGER join_requests_touch_updated_at BEFORE UPDATE ON public.join_requests
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Who may invite
-- ---------------------------------------------------------------------------
-- Moderators and admins always may. Plain members may unless the school's
-- settings say {"whoCanInvite": "moderators"} (architecture.md 6.2: default is
-- that members can invite directly).
CREATE FUNCTION app.can_invite(p_school_id uuid) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  SELECT app.has_school_role(p_school_id, '{moderator,admin}')
      OR (app.has_school_role(p_school_id, '{member}')
          AND coalesce((SELECT s.settings ->> 'whoCanInvite'
                          FROM public.schools s WHERE s.id = p_school_id), 'members') = 'members')
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Invitations
-- ---------------------------------------------------------------------------

-- What an invite link shows. Works without a signed-in user: knowing the token
-- (256 random-looking bits) is the proof. Returns no row for an unknown token.
CREATE FUNCTION app.invitation_preview(p_token_hash text)
  RETURNS TABLE (school_name text, inviter_name text, invitee_name text, era_name text, state text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  SELECT s.name,
         inviter.display_name,
         i.invitee_name,
         e.name,
         CASE
           WHEN i.status <> 'pending' THEN i.status::text
           WHEN i.expires_at <= now() THEN 'expired'
           WHEN s.status <> 'active' THEN 'revoked'
           ELSE 'pending'
         END
    FROM public.invitations i
    JOIN public.schools s ON s.id = i.school_id
    JOIN public.users inviter ON inviter.id = i.invited_by
    LEFT JOIN public.eras e ON e.school_id = i.school_id AND e.id = i.era_id
   WHERE i.token_hash = p_token_hash
$$;
--> statement-breakpoint

-- Redeem an invitation as the current user. Returns an outcome rather than
-- raising, so the page can explain what happened:
--   joined          now an active member
--   already_member  was already active (the invitation is used up anyway)
--   not_found | expired | revoked | used | suspended
-- Only 'joined' and 'already_member' change anything.
CREATE FUNCTION app.accept_invitation(p_token_hash text)
  RETURNS TABLE (outcome text, school_slug text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_inv public.invitations%ROWTYPE;
  v_school public.schools%ROWTYPE;
  v_membership public.memberships%ROWTYPE;
  v_email text;
  v_outcome text;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'accept_invitation: no user';
  END IF;

  -- Lock the invitation so two clicks cannot both redeem it.
  SELECT * INTO v_inv FROM public.invitations WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::text; RETURN;
  END IF;
  SELECT * INTO v_school FROM public.schools WHERE id = v_inv.school_id;

  IF v_inv.status = 'revoked' OR v_school.status <> 'active' THEN
    RETURN QUERY SELECT 'revoked'::text, NULL::text; RETURN;
  END IF;
  IF v_inv.status = 'accepted' THEN
    IF v_inv.accepted_by = v_user THEN
      RETURN QUERY SELECT 'already_member'::text, v_school.slug; RETURN;
    END IF;
    RETURN QUERY SELECT 'used'::text, NULL::text; RETURN;
  END IF;
  IF v_inv.expires_at <= now() THEN
    RETURN QUERY SELECT 'expired'::text, NULL::text; RETURN;
  END IF;
  -- An invitation is only as good as its sender: if they have since been
  -- suspended or removed, their open invitations stop working.
  IF NOT EXISTS (SELECT 1 FROM public.memberships m
                  WHERE m.school_id = v_inv.school_id AND m.user_id = v_inv.invited_by
                    AND m.status = 'active') THEN
    RETURN QUERY SELECT 'revoked'::text, NULL::text; RETURN;
  END IF;

  SELECT * INTO v_membership FROM public.memberships
   WHERE school_id = v_inv.school_id AND user_id = v_user FOR UPDATE;

  IF FOUND AND v_membership.status = 'suspended' THEN
    -- Leave the invitation unused; an admin must lift the suspension.
    RETURN QUERY SELECT 'suspended'::text, NULL::text; RETURN;
  ELSIF FOUND AND v_membership.status = 'active' THEN
    v_outcome := 'already_member';
  ELSIF FOUND THEN
    UPDATE public.memberships
       SET status = 'active', joined_at = now(), approved_by = v_inv.invited_by
     WHERE id = v_membership.id;
    v_outcome := 'joined';
  ELSE
    INSERT INTO public.memberships (school_id, user_id, role, status, approved_by, joined_at)
    VALUES (v_inv.school_id, v_user, 'member', 'active', v_inv.invited_by, now())
    RETURNING * INTO v_membership;
    v_outcome := 'joined';
  END IF;

  IF v_inv.era_id IS NOT NULL THEN
    INSERT INTO public.membership_eras (school_id, membership_id, era_id)
    VALUES (v_inv.school_id, v_membership.id, v_inv.era_id)
    ON CONFLICT DO NOTHING;
  END IF;

  -- Any open request to join is settled by the invitation.
  UPDATE public.join_requests
     SET status = 'approved', decided_by = v_inv.invited_by, decided_at = now(),
         decision_note = 'Accepted an invitation'
   WHERE school_id = v_inv.school_id AND user_id = v_user AND status = 'pending';

  UPDATE public.invitations
     SET status = 'accepted', accepted_at = now(), accepted_by = v_user
   WHERE id = v_inv.id;

  -- Record whether the person who accepted signed in with the invited address.
  -- A mismatch is allowed (people often sign in with another address, such as
  -- Google), but moderators can see it.
  SELECT email INTO v_email FROM public.users WHERE id = v_user;
  INSERT INTO public.audit_log (school_id, actor_id, action, target_type, target_id, details)
  VALUES (v_inv.school_id, v_user, 'invitation.accepted', 'invitation', v_inv.id::text,
          jsonb_build_object(
            'invitedBy', v_inv.invited_by,
            'outcome', v_outcome,
            'emailMatches', CASE WHEN v_inv.email IS NULL THEN NULL
                                 ELSE lower(v_inv.email) = lower(v_email) END));

  RETURN QUERY SELECT v_outcome, v_school.slug;
END
$$;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Join requests
-- ---------------------------------------------------------------------------

-- A school's eras, for someone who is not a member yet (era names and years are
-- not sensitive; members, photos and everything else stay hidden). Active
-- schools only; signed-in users only, the same as the schools policy.
CREATE FUNCTION app.join_options(p_slug text)
  RETURNS TABLE (school_id uuid, school_name text, era_id uuid, era_name text,
                 start_year integer, end_year integer)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
  SELECT s.id, s.name, e.id, e.name, e.start_year, e.end_year
    FROM public.schools s
    LEFT JOIN public.eras e ON e.school_id = s.id
   WHERE s.slug = p_slug AND s.status = 'active' AND app.current_user_id() IS NOT NULL
   ORDER BY e.start_year, e.name
$$;
--> statement-breakpoint

-- Ask to join a school as the current user. Outcomes:
--   requested        a new pending request (and pending membership) exists
--   already_pending  there is already an open request
--   already_member   already active
--   suspended        suspended members cannot re-request
--   not_found        no such active school
-- Returns the request ID when one was created.
CREATE FUNCTION app.request_to_join(
    p_school_id uuid, p_era_id uuid, p_years_text text, p_position text, p_message text)
  RETURNS TABLE (outcome text, request_id uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_membership public.memberships%ROWTYPE;
  v_request_id uuid;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'request_to_join: no user';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.schools WHERE id = p_school_id AND status = 'active') THEN
    RETURN QUERY SELECT 'not_found'::text, NULL::uuid; RETURN;
  END IF;

  SELECT * INTO v_membership FROM public.memberships
   WHERE school_id = p_school_id AND user_id = v_user FOR UPDATE;
  IF FOUND AND v_membership.status = 'active' THEN
    RETURN QUERY SELECT 'already_member'::text, NULL::uuid; RETURN;
  ELSIF FOUND AND v_membership.status = 'suspended' THEN
    RETURN QUERY SELECT 'suspended'::text, NULL::uuid; RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM public.join_requests
              WHERE school_id = p_school_id AND user_id = v_user AND status = 'pending') THEN
    RETURN QUERY SELECT 'already_pending'::text, NULL::uuid; RETURN;
  END IF;

  IF NOT FOUND THEN
    INSERT INTO public.memberships (school_id, user_id, role, status)
    VALUES (p_school_id, v_user, 'member', 'pending');
  END IF;

  -- The composite foreign key rejects an era from another school.
  INSERT INTO public.join_requests (school_id, user_id, era_id, years_text, position, message)
  VALUES (p_school_id, v_user, p_era_id,
          nullif(left(btrim(p_years_text), 100), ''),
          nullif(left(btrim(p_position), 100), ''),
          nullif(left(btrim(p_message), 2000), ''))
  RETURNING id INTO v_request_id;

  INSERT INTO public.audit_log (school_id, actor_id, action, target_type, target_id)
  VALUES (p_school_id, v_user, 'join_request.created', 'join_request', v_request_id::text);

  RETURN QUERY SELECT 'requested'::text, v_request_id;
END
$$;
--> statement-breakpoint

-- Approve or decline a pending request. Moderators and admins of the request's
-- school only. On approval the pending membership becomes active and the era
-- (the requester's choice, or p_era_id if the moderator corrected it) is
-- recorded. On decline the pending membership is removed; the request row
-- stays as the record. Outcomes: approved | declined | not_found | already_decided.
CREATE FUNCTION app.decide_join_request(
    p_request_id uuid, p_approve boolean, p_era_id uuid, p_note text)
  RETURNS text
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  v_user uuid := app.current_user_id();
  v_req public.join_requests%ROWTYPE;
  v_membership_id uuid;
  v_era uuid;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'decide_join_request: no user';
  END IF;
  SELECT * INTO v_req FROM public.join_requests WHERE id = p_request_id FOR UPDATE;
  -- Someone without rights in that school learns nothing, not even that it exists.
  IF NOT FOUND OR NOT (app.has_school_role(v_req.school_id, '{moderator,admin}')
                       OR app.is_platform_admin()) THEN
    RETURN 'not_found';
  END IF;
  IF v_req.status <> 'pending' THEN
    RETURN 'already_decided';
  END IF;

  IF p_approve THEN
    v_era := coalesce(p_era_id, v_req.era_id);
    INSERT INTO public.memberships (school_id, user_id, role, status, approved_by, joined_at)
    VALUES (v_req.school_id, v_req.user_id, 'member', 'active', v_user, now())
    ON CONFLICT (school_id, user_id) DO UPDATE
       SET status = 'active', approved_by = v_user, joined_at = now()
     WHERE public.memberships.status = 'pending'
    RETURNING id INTO v_membership_id;
    IF v_membership_id IS NULL THEN
      -- The membership exists but is not pending (for example suspended): leave it alone.
      SELECT id INTO v_membership_id FROM public.memberships
       WHERE school_id = v_req.school_id AND user_id = v_req.user_id;
    END IF;
    IF v_era IS NOT NULL THEN
      INSERT INTO public.membership_eras (school_id, membership_id, era_id, years_text, position)
      VALUES (v_req.school_id, v_membership_id, v_era, v_req.years_text, v_req.position)
      ON CONFLICT (membership_id, era_id) DO UPDATE
         SET years_text = coalesce(public.membership_eras.years_text, EXCLUDED.years_text),
             position   = coalesce(public.membership_eras.position, EXCLUDED.position);
    END IF;
    UPDATE public.join_requests
       SET status = 'approved', decided_by = v_user, decided_at = now(),
           decision_note = nullif(left(btrim(p_note), 1000), ''),
           era_id = v_era
     WHERE id = v_req.id;
  ELSE
    DELETE FROM public.memberships
     WHERE school_id = v_req.school_id AND user_id = v_req.user_id AND status = 'pending';
    UPDATE public.join_requests
       SET status = 'declined', decided_by = v_user, decided_at = now(),
           decision_note = nullif(left(btrim(p_note), 1000), '')
     WHERE id = v_req.id;
  END IF;

  INSERT INTO public.audit_log (school_id, actor_id, action, target_type, target_id, details)
  VALUES (v_req.school_id, v_user,
          CASE WHEN p_approve THEN 'join_request.approved' ELSE 'join_request.declined' END,
          'join_request', v_req.id::text,
          jsonb_build_object('userId', v_req.user_id, 'eraId', v_era));

  RETURN CASE WHEN p_approve THEN 'approved' ELSE 'declined' END;
END
$$;
--> statement-breakpoint

REVOKE ALL ON FUNCTION
  app.can_invite(uuid),
  app.invitation_preview(text),
  app.accept_invitation(text),
  app.join_options(text),
  app.request_to_join(uuid, uuid, text, text, text),
  app.decide_join_request(uuid, boolean, uuid, text)
FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION
  app.can_invite(uuid),
  app.invitation_preview(text),
  app.accept_invitation(text),
  app.join_options(text),
  app.request_to_join(uuid, uuid, text, text, text),
  app.decide_join_request(uuid, boolean, uuid, text)
TO teamspace_app;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Table privileges for the app role
-- ---------------------------------------------------------------------------
-- Invitations: create, read, and revoke (the only column changes allowed).
-- Acceptance goes through app.accept_invitation; "sent" is set by the worker.
GRANT SELECT, INSERT ON public.invitations TO teamspace_app;
--> statement-breakpoint
GRANT UPDATE (status, revoked_at, revoked_by) ON public.invitations TO teamspace_app;
--> statement-breakpoint
-- Join requests: read only. Created and decided through the functions above.
GRANT SELECT ON public.join_requests TO teamspace_app;
--> statement-breakpoint

-- ---------------------------------------------------------------------------
-- Row-Level Security
-- ---------------------------------------------------------------------------

ALTER TABLE public.invitations ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.join_requests ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint

-- invitations -----------------------------------------------------------------
-- You see the invitations you sent (while you are still active there).
-- Moderators and admins see all of their school's invitations.
CREATE POLICY invitations_select ON public.invitations FOR SELECT TO teamspace_app
  USING (
    (invited_by = app.current_user_id() AND school_id IN (SELECT app.active_school_ids()))
    OR app.has_school_role(school_id, '{moderator,admin}')
    OR app.is_platform_admin()
  );
--> statement-breakpoint
-- Only as yourself, only where you may invite, only as a fresh pending
-- invitation that expires within 30 days.
CREATE POLICY invitations_insert ON public.invitations FOR INSERT TO teamspace_app
  WITH CHECK (
    invited_by = app.current_user_id()
    AND app.can_invite(school_id)
    AND status = 'pending'
    AND accepted_at IS NULL AND accepted_by IS NULL
    AND revoked_at IS NULL AND revoked_by IS NULL
    AND sent_at IS NULL
    AND expires_at <= now() + interval '30 days'
  );
--> statement-breakpoint
-- The only permitted change: revoke a pending invitation, as yourself. The
-- sender may revoke their own; moderators and admins any in their school.
CREATE POLICY invitations_revoke ON public.invitations FOR UPDATE TO teamspace_app
  USING (
    status = 'pending'
    AND ((invited_by = app.current_user_id() AND school_id IN (SELECT app.active_school_ids()))
         OR app.has_school_role(school_id, '{moderator,admin}')
         OR app.is_platform_admin())
  )
  WITH CHECK (status = 'revoked' AND revoked_by = app.current_user_id());
--> statement-breakpoint

-- join_requests ---------------------------------------------------------------
-- Your own requests, and every request in a school you moderate or administer.
CREATE POLICY join_requests_select ON public.join_requests FOR SELECT TO teamspace_app
  USING (
    user_id = app.current_user_id()
    OR app.has_school_role(school_id, '{moderator,admin}')
    OR app.is_platform_admin()
  );
--> statement-breakpoint

-- users -------------------------------------------------------------------------
-- Moderators keep seeing who asked to join even after declining (the pending
-- membership is gone by then). This check goes through join_requests' own policy.
CREATE POLICY users_select_requesters ON public.users FOR SELECT TO teamspace_app
  USING (EXISTS (SELECT 1 FROM public.join_requests r WHERE r.user_id = users.id));
