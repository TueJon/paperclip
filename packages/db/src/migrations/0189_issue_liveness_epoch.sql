ALTER TABLE "issues"
  ADD COLUMN IF NOT EXISTS "liveness_epoch" integer DEFAULT 0 NOT NULL;

CREATE OR REPLACE FUNCTION paperclip_bump_issue_liveness_epoch(
  target_company_id uuid,
  target_issue_id uuid
) RETURNS void
LANGUAGE sql
AS $$
  UPDATE issues
  SET liveness_epoch = liveness_epoch + 1
  WHERE company_id = target_company_id
    AND id = target_issue_id;
$$;

CREATE OR REPLACE FUNCTION paperclip_bump_interaction_liveness_epoch()
RETURNS trigger
LANGUAGE plpgsql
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
$$;

DROP TRIGGER IF EXISTS issue_thread_interactions_liveness_epoch
  ON issue_thread_interactions;
CREATE TRIGGER issue_thread_interactions_liveness_epoch
AFTER INSERT OR UPDATE OR DELETE ON issue_thread_interactions
FOR EACH ROW EXECUTE FUNCTION paperclip_bump_interaction_liveness_epoch();

CREATE OR REPLACE FUNCTION paperclip_bump_issue_approval_link_liveness_epoch()
RETURNS trigger
LANGUAGE plpgsql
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
  ELSIF TG_OP = 'DELETE' THEN
    IF EXISTS (
      SELECT 1 FROM approvals
      WHERE id = OLD.approval_id
        AND company_id = OLD.company_id
        AND status = 'pending'
    ) THEN
      PERFORM paperclip_bump_issue_liveness_epoch(OLD.company_id, OLD.issue_id);
    END IF;
  ELSIF (OLD.company_id, OLD.issue_id) IS DISTINCT FROM (NEW.company_id, NEW.issue_id) THEN
    IF EXISTS (
      SELECT 1 FROM approvals
      WHERE id = NEW.approval_id
        AND company_id = NEW.company_id
        AND status = 'pending'
    ) THEN
      PERFORM paperclip_bump_issue_liveness_epoch(OLD.company_id, OLD.issue_id);
      PERFORM paperclip_bump_issue_liveness_epoch(NEW.company_id, NEW.issue_id);
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS issue_approvals_liveness_epoch ON issue_approvals;
CREATE TRIGGER issue_approvals_liveness_epoch
AFTER INSERT OR UPDATE OR DELETE ON issue_approvals
FOR EACH ROW EXECUTE FUNCTION paperclip_bump_issue_approval_link_liveness_epoch();

CREATE OR REPLACE FUNCTION paperclip_bump_approval_decision_liveness_epoch()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'pending' THEN
      UPDATE issues
      SET liveness_epoch = liveness_epoch + 1
      WHERE company_id = OLD.company_id
        AND id IN (
          SELECT issue_id
          FROM issue_approvals
          WHERE company_id = OLD.company_id
            AND approval_id = OLD.id
        );
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.status IS DISTINCT FROM NEW.status
    AND (OLD.status = 'pending' OR NEW.status = 'pending') THEN
    UPDATE issues
    SET liveness_epoch = liveness_epoch + 1
    WHERE company_id = NEW.company_id
      AND id IN (
        SELECT issue_id
        FROM issue_approvals
        WHERE company_id = NEW.company_id
          AND approval_id = NEW.id
      );
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS approvals_liveness_epoch ON approvals;
CREATE TRIGGER approvals_liveness_epoch
BEFORE UPDATE OR DELETE ON approvals
FOR EACH ROW EXECUTE FUNCTION paperclip_bump_approval_decision_liveness_epoch();

CREATE OR REPLACE FUNCTION paperclip_bump_hold_member_liveness_epoch()
RETURNS trigger
LANGUAGE plpgsql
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
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS issue_tree_hold_members_liveness_epoch
  ON issue_tree_hold_members;
CREATE TRIGGER issue_tree_hold_members_liveness_epoch
AFTER INSERT ON issue_tree_hold_members
FOR EACH ROW EXECUTE FUNCTION paperclip_bump_hold_member_liveness_epoch();

CREATE OR REPLACE FUNCTION paperclip_bump_hold_release_liveness_epoch()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.mode = 'pause'
    AND (TG_OP = 'DELETE' OR OLD.status IS DISTINCT FROM NEW.status) THEN
    UPDATE issues
    SET liveness_epoch = liveness_epoch + 1
    WHERE company_id = OLD.company_id
      AND id IN (
        SELECT issue_id
        FROM issue_tree_hold_members
        WHERE company_id = OLD.company_id
          AND hold_id = OLD.id
      );
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS issue_tree_holds_liveness_epoch ON issue_tree_holds;
CREATE TRIGGER issue_tree_holds_liveness_epoch
BEFORE UPDATE OR DELETE ON issue_tree_holds
FOR EACH ROW EXECUTE FUNCTION paperclip_bump_hold_release_liveness_epoch();

CREATE OR REPLACE FUNCTION paperclip_bump_routine_binding_liveness_epoch()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.parent_issue_id IS NOT NULL AND NEW.status = 'active' THEN
      PERFORM paperclip_bump_issue_liveness_epoch(NEW.company_id, NEW.parent_issue_id);
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.parent_issue_id IS NOT NULL AND OLD.status = 'active' THEN
      PERFORM paperclip_bump_issue_liveness_epoch(OLD.company_id, OLD.parent_issue_id);
    END IF;
  ELSIF (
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
    UPDATE issues
    SET liveness_epoch = liveness_epoch + 1
    WHERE company_id = NEW.company_id
      AND origin_kind = 'routine_execution'
      AND origin_id = NEW.id::text
      AND hidden_at IS NULL
      AND status NOT IN ('done', 'cancelled');
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS routines_liveness_epoch ON routines;
CREATE TRIGGER routines_liveness_epoch
AFTER INSERT OR UPDATE OR DELETE ON routines
FOR EACH ROW EXECUTE FUNCTION paperclip_bump_routine_binding_liveness_epoch();
