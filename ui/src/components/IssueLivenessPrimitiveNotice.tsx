import type { IssueLivenessPrimitive, IssueLivenessPrimitiveType } from "@paperclipai/shared";
import {
  AlarmClock,
  CircleSlash,
  Link2,
  PlayCircle,
  RefreshCw,
  Repeat,
  UserCheck,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * TWB-4850 (Phase 4B of TWB-4753): compact, accessible surface for
 * `issue.livenessPrimitive` — the durable Paperclip primitive (if any) that
 * currently satisfies this issue's liveness, per TWB-4849's resolver.
 *
 * Distinguishes four operator-facing postures without ever implying a
 * detached PID/log/shell watcher is itself a control-plane owner (the
 * product contract in TWB-4753's plan): "live" (a routine/monitor/run/
 * wake/participant owns the next check), "waiting" (blocked on a
 * dependency), "recovery" (an active recovery action owns it — normally
 * rendered by the fuller `IssueRecoveryActionCard` instead; this notice is
 * the fallback when only the primitive summary is visible, e.g. before the
 * full action loads), and "none" (no durable primitive currently owns the
 * next check — a plain, non-alarming statement of fact, not an escalation).
 */

export type LivenessNoticeTone = "live" | "waiting" | "recovery" | "none";

const PRIMITIVE_META: Record<
  IssueLivenessPrimitiveType,
  { label: string; Icon: LucideIcon; tone: LivenessNoticeTone }
> = {
  routine: { label: "Live — active routine", Icon: Repeat, tone: "live" },
  monitor: { label: "Live — scheduled monitor", Icon: AlarmClock, tone: "live" },
  run: { label: "Live — active run", Icon: PlayCircle, tone: "live" },
  wake: { label: "Live — scheduled wake", Icon: AlarmClock, tone: "live" },
  participant: { label: "Live — review participant", Icon: UserCheck, tone: "live" },
  blocker: { label: "Waiting — blocked by a dependency", Icon: Link2, tone: "waiting" },
  recovery_action: { label: "Recovery — active recovery action", Icon: RefreshCw, tone: "recovery" },
  none: { label: "No live continuation", Icon: CircleSlash, tone: "none" },
};

const TONE_CLASS: Record<LivenessNoticeTone, string> = {
  live: "border-emerald-400/50 bg-emerald-500/10 text-emerald-800 dark:border-emerald-500/40 dark:text-emerald-200",
  waiting: "border-amber-300/70 bg-amber-50/80 text-amber-900 dark:border-amber-500/40 dark:bg-amber-500/10 dark:text-amber-100",
  recovery: "border-sky-300/70 bg-sky-50/80 text-sky-900 dark:border-sky-500/40 dark:bg-sky-500/10 dark:text-sky-100",
  none: "border-border bg-muted/40 text-muted-foreground",
};

export interface IssueLivenessPrimitiveNoticeProps {
  /**
   * `undefined` covers "absent" — an older API response, a redacted/
   * permission-limited projection, or a caller that hasn't fetched the
   * field. `null` is a valid resolved value ("no primitive"), distinct from
   * "not yet known". Both render nothing unless `isLoading` is set.
   */
  primitive: IssueLivenessPrimitive | null | undefined;
  /** Shows a skeleton placeholder instead of rendering (or omitting) the primitive. */
  isLoading?: boolean;
  /**
   * A done/cancelled issue has no next check to report on — the notice would
   * either be stale (describing a primitive from before closure) or a
   * confusing "no live continuation" statement on a card that isn't supposed
   * to have one. Suppress it for terminal statuses.
   */
  issueStatus?: string | null;
  className?: string;
}

function isTerminalIssueStatus(issueStatus: string | null | undefined) {
  return issueStatus === "done" || issueStatus === "cancelled";
}

export function IssueLivenessPrimitiveNotice({
  primitive,
  isLoading = false,
  issueStatus = null,
  className,
}: IssueLivenessPrimitiveNoticeProps) {
  if (isTerminalIssueStatus(issueStatus)) return null;

  if (isLoading) {
    return (
      <div
        data-testid="issue-liveness-primitive-loading"
        role="status"
        aria-label="Loading liveness status"
        className={cn(
          "flex h-6 w-40 animate-pulse items-center gap-1.5 rounded-md border border-border/60 bg-muted/40",
          className,
        )}
      />
    );
  }

  // Absent: nothing to say. This is a legitimate, covered state (older API,
  // permission-limited projection) — render nothing rather than guessing.
  if (!primitive) return null;

  // An unrecognized primitive type (older client build vs. newer API, or a
  // future type this build doesn't know yet) must degrade to "none" rather
  // than throw on the missing PRIMITIVE_META lookup.
  const meta = PRIMITIVE_META[primitive.type] ?? PRIMITIVE_META.none;
  const Icon = meta.Icon;

  return (
    <div
      data-testid="issue-liveness-primitive-notice"
      data-liveness-type={primitive.type}
      data-liveness-tone={meta.tone}
      role="status"
      aria-label={meta.label}
      className={cn(
        "flex items-start gap-1.5 rounded-md border px-2.5 py-1.5 text-xs leading-5",
        TONE_CLASS[meta.tone],
        className,
      )}
    >
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
      <span>
        <span className="font-medium">{meta.label}</span>
        {primitive.detail ? <span className="opacity-80"> — {primitive.detail}</span> : null}
      </span>
    </div>
  );
}

export default IssueLivenessPrimitiveNotice;
