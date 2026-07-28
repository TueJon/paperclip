-- Hardening pass over 0189's liveness-epoch triggers (TWB-4985 / TWB-4852 review):
--   * gate the routine-binding bulk bump on an actual status change so a plain
--     re-parent/rename no longer resets the retry bound on every open execution
--     issue bound to the routine;
--   * fix the approval-link re-point trigger to evaluate OLD/NEW pending state
--     independently (it previously gated the OLD-side bump on the NEW-side
--     EXISTS check) and to cover approval_id-only changes on an unchanged issue;
--   * make hold-member removal (not just insertion) advance the epoch, so
--     un-pausing a single issue out of an active hold is observed;
--   * pin search_path on every function;
--   * order multi-row epoch bumps by id to keep concurrent bumps' lock
--     acquisition order deterministic and avoid deadlocks.
-- The approvals/issue_tree_holds triggers stay BEFORE (not AFTER, despite every
-- other liveness trigger being AFTER) — see the comments at each CREATE TRIGGER
-- below; switching them to AFTER looks like a consistency fix but breaks the
-- cascade-delete case, where the linked rows are already gone by AFTER time.
-- The DROP/CREATE TRIGGER statements below take ACCESS EXCLUSIVE on five
-- tables (metadata-only, sub-millisecond) — bound how long they can queue
-- behind a long-running transaction instead of stalling the migration.
SET lock_timeout = '3s';--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_bump_issue_liveness_epoch(
  target_company_id uuid,
  target_issue_id uuid
) RETURNS void
LANGUAGE sql
SET search_path = pg_catalog, public, pg_temp
AS $$
  UPDATE issues
  SET liveness_epoch = liveness_epoch + 1
  WHERE company_id = target_company_id
    AND id = target_issue_id;
$$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_bump_interaction_liveness_epoch()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status = 'pending' THEN
      PERFORM paperclip_bump_issue_liveness_epoch(NEW.company_id, NEW.issue_id);
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.status = 'pending' THEN
      PERFORM paperclip_bump_issue_liveness_epoch(OLD.company_id, OLD.issue_id);
    END IF;
  ELSIF (OLD.company_id, OLD.issue_id) IS DISTINCT FROM (NEW.company_id, NEW.issue_id) THEN
    IF OLD.status = 'pending' THEN
      PERFORM paperclip_bump_issue_liveness_epoch(OLD.company_id, OLD.issue_id);
    END IF;
    IF NEW.status = 'pending' THEN
      PERFORM paperclip_bump_issue_liveness_epoch(NEW.company_id, NEW.issue_id);
    END IF;
  ELSIF (
    OLD.status,
    OLD.continuation_policy,
    OLD.target_user_id
  ) IS DISTINCT FROM (
    NEW.status,
    NEW.continuation_policy,
    NEW.target_user_id
  ) AND (OLD.status = 'pending' OR NEW.status = 'pending') THEN
    PERFORM paperclip_bump_issue_liveness_epoch(NEW.company_id, NEW.issue_id);
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_bump_issue_approval_link_liveness_epoch()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF EXISTS (
      SELECT 1 FROM approvals
      WHERE id = NEW.approval_id
        AND company_id = NEW.company_id
        AND status = 'pending'
    ) THEN
      PERFORM paperclip_bump_issue_liveness_epoch(NEW.company_id, NEW.issue_id);
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (
      SELECT 1 FROM approvals
      WHERE id = OLD.approval_id
        AND company_id = OLD.company_id
        AND status = 'pending'
    ) THEN
      PERFORM paperclip_bump_issue_liveness_epoch(OLD.company_id, OLD.issue_id);
    END IF;
    RETURN OLD;
  END IF;

  -- UPDATE: re-point (company/issue changed) and/or an approval_id-only change
  -- on the same link both need the OLD and NEW pending state evaluated
  -- independently — re-pointing to a non-pending approval must not suppress
  -- the OLD side's bump, and vice versa.
  IF (OLD.company_id, OLD.issue_id, OLD.approval_id)
    IS DISTINCT FROM (NEW.company_id, NEW.issue_id, NEW.approval_id) THEN
    IF EXISTS (
      SELECT 1 FROM approvals
      WHERE id = OLD.approval_id
        AND company_id = OLD.company_id
        AND status = 'pending'
    ) THEN
      PERFORM paperclip_bump_issue_liveness_epoch(OLD.company_id, OLD.issue_id);
    END IF;
    IF EXISTS (
      SELECT 1 FROM approvals
      WHERE id = NEW.approval_id
        AND company_id = NEW.company_id
        AND status = 'pending'
    ) THEN
      PERFORM paperclip_bump_issue_liveness_epoch(NEW.company_id, NEW.issue_id);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint

DROP TRIGGER IF EXISTS issue_approvals_liveness_epoch ON issue_approvals;--> statement-breakpoint
CREATE TRIGGER issue_approvals_liveness_epoch
AFTER INSERT OR UPDATE OR DELETE ON issue_approvals
FOR EACH ROW EXECUTE FUNCTION paperclip_bump_issue_approval_link_liveness_epoch();--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_bump_approval_decision_liveness_epoch()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'pending' THEN
      WITH targets AS (
        SELECT issue_id
        FROM issue_approvals
        WHERE company_id = OLD.company_id
          AND approval_id = OLD.id
        ORDER BY issue_id
        FOR UPDATE
      )
      UPDATE issues
      SET liveness_epoch = liveness_epoch + 1
      FROM targets
      WHERE issues.company_id = OLD.company_id
        AND issues.id = targets.issue_id;
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status IS DISTINCT FROM NEW.status
    AND (OLD.status = 'pending' OR NEW.status = 'pending') THEN
    WITH targets AS (
      SELECT issue_id
      FROM issue_approvals
      WHERE company_id = NEW.company_id
        AND approval_id = NEW.id
      ORDER BY issue_id
      FOR UPDATE
    )
    UPDATE issues
    SET liveness_epoch = liveness_epoch + 1
    FROM targets
    WHERE issues.company_id = NEW.company_id
      AND issues.id = targets.issue_id;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint

-- Deliberately BEFORE (not AFTER, despite every other liveness trigger being
-- AFTER): a DELETE here is commonly a cascade from an approval row deletion,
-- and BEFORE runs before the ON DELETE CASCADE removal of the linking
-- issue_approvals rows, so the linked-issue lookup below can still see them.
DROP TRIGGER IF EXISTS approvals_liveness_epoch ON approvals;--> statement-breakpoint
CREATE TRIGGER approvals_liveness_epoch
BEFORE UPDATE OR DELETE ON approvals
FOR EACH ROW EXECUTE FUNCTION paperclip_bump_approval_decision_liveness_epoch();--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_bump_hold_member_liveness_epoch()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF EXISTS (
      SELECT 1 FROM issue_tree_holds
      WHERE id = NEW.hold_id
        AND company_id = NEW.company_id
        AND mode = 'pause'
        AND status = 'active'
    ) THEN
      PERFORM paperclip_bump_issue_liveness_epoch(NEW.company_id, NEW.issue_id);
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (
      SELECT 1 FROM issue_tree_holds
      WHERE id = OLD.hold_id
        AND company_id = OLD.company_id
        AND mode = 'pause'
        AND status = 'active'
    ) THEN
      PERFORM paperclip_bump_issue_liveness_epoch(OLD.company_id, OLD.issue_id);
    END IF;
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint

DROP TRIGGER IF EXISTS issue_tree_hold_members_liveness_epoch
  ON issue_tree_hold_members;--> statement-breakpoint
CREATE TRIGGER issue_tree_hold_members_liveness_epoch
AFTER INSERT OR DELETE ON issue_tree_hold_members
FOR EACH ROW EXECUTE FUNCTION paperclip_bump_hold_member_liveness_epoch();--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_bump_hold_release_liveness_epoch()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF OLD.mode = 'pause'
    AND (TG_OP = 'DELETE' OR OLD.status IS DISTINCT FROM NEW.status) THEN
    WITH targets AS (
      SELECT issue_id
      FROM issue_tree_hold_members
      WHERE company_id = OLD.company_id
        AND hold_id = OLD.id
      ORDER BY issue_id
      FOR UPDATE
    )
    UPDATE issues
    SET liveness_epoch = liveness_epoch + 1
    FROM targets
    WHERE issues.company_id = OLD.company_id
      AND issues.id = targets.issue_id;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint

-- Deliberately BEFORE, for the same cascade-visibility reason as
-- approvals_liveness_epoch above: a DELETE here can cascade-remove
-- issue_tree_hold_members rows, which the lookup below still needs to see.
DROP TRIGGER IF EXISTS issue_tree_holds_liveness_epoch ON issue_tree_holds;--> statement-breakpoint
CREATE TRIGGER issue_tree_holds_liveness_epoch
BEFORE UPDATE OR DELETE ON issue_tree_holds
FOR EACH ROW EXECUTE FUNCTION paperclip_bump_hold_release_liveness_epoch();--> statement-breakpoint

CREATE OR REPLACE FUNCTION paperclip_bump_routine_binding_liveness_epoch()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.parent_issue_id IS NOT NULL AND NEW.status = 'active' THEN
      PERFORM paperclip_bump_issue_liveness_epoch(NEW.company_id, NEW.parent_issue_id);
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.parent_issue_id IS NOT NULL AND OLD.status = 'active' THEN
      PERFORM paperclip_bump_issue_liveness_epoch(OLD.company_id, OLD.parent_issue_id);
    END IF;
    RETURN OLD;
  END IF;

  IF (
    OLD.parent_issue_id,
    OLD.status
  ) IS DISTINCT FROM (
    NEW.parent_issue_id,
    NEW.status
  ) AND (OLD.status = 'active' OR NEW.status = 'active') THEN
    IF OLD.parent_issue_id IS NOT NULL AND OLD.status = 'active' THEN
      PERFORM paperclip_bump_issue_liveness_epoch(OLD.company_id, OLD.parent_issue_id);
    END IF;
    IF NEW.parent_issue_id IS NOT NULL
      AND NEW.status = 'active'
      AND (
        OLD.status IS DISTINCT FROM 'active'
        OR NEW.parent_issue_id IS DISTINCT FROM OLD.parent_issue_id
      ) THEN
      PERFORM paperclip_bump_issue_liveness_epoch(NEW.company_id, NEW.parent_issue_id);
    END IF;
  END IF;

  -- A user-patchable re-parent/rename that leaves the routine's own status
  -- unchanged must not reset the retry bound on every open execution issue
  -- bound to it (TWB-4985 M2) — only an actual status transition where at
  -- least one side is 'active' does (TWB-5000 R4: a bare status-changed
  -- check also bumped inert-to-inert transitions like paused -> archived,
  -- widening the same fleet-wide blast radius M2 set out to shrink).
  IF OLD.status IS DISTINCT FROM NEW.status
    AND (OLD.status = 'active' OR NEW.status = 'active') THEN
    WITH targets AS (
      SELECT id
      FROM issues
      WHERE company_id = NEW.company_id
        AND origin_kind = 'routine_execution'
        AND origin_id = NEW.id::text
        AND hidden_at IS NULL
        AND status NOT IN ('done', 'cancelled')
      ORDER BY id
      FOR UPDATE
    )
    UPDATE issues
    SET liveness_epoch = liveness_epoch + 1
    FROM targets
    WHERE issues.company_id = NEW.company_id
      AND issues.id = targets.id;
  END IF;

  RETURN NEW;
END;
$$;--> statement-breakpoint

DROP TRIGGER IF EXISTS routines_liveness_epoch ON routines;--> statement-breakpoint
CREATE TRIGGER routines_liveness_epoch
AFTER INSERT OR UPDATE OR DELETE ON routines
FOR EACH ROW EXECUTE FUNCTION paperclip_bump_routine_binding_liveness_epoch();
