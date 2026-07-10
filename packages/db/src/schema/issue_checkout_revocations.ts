import { pgTable, uuid, text, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";
import { agents } from "./agents.js";
import { heartbeatRuns } from "./heartbeat_runs.js";

// Records that `runId` (owned by `agentId`) held the checkout/execution lock on
// `issueId` when a reassignment revoked it mid-run. The originating run keeps a
// one-shot write grace on the issue (comment + captured-update trace) so its
// final work report is not silently lost to a 403 (TWX-1313). The service
// consumes the row atomically when authorizing that final write.
export const issueCheckoutRevocations = pgTable(
  "issue_checkout_revocations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    runId: uuid("run_id").notNull().references(() => heartbeatRuns.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    revokedByAgentId: uuid("revoked_by_agent_id"),
    revokedByUserId: text("revoked_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    issueRunUnique: uniqueIndex("issue_checkout_revocations_issue_run_idx").on(table.issueId, table.runId),
    companyIssueIdx: index("issue_checkout_revocations_company_issue_idx").on(table.companyId, table.issueId),
  }),
);
