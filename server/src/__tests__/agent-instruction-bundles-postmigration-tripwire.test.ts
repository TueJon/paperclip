import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, ne } from "drizzle-orm";
import { agents, companies, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { agentInstructionsService } from "../services/agent-instructions.js";
import { agentService } from "../services/agents.js";
import { reconcileBuiltInAgentsOnStartup } from "../services/built-in-agents.js";
import { readBuiltInAgentMarker } from "../services/built-in-agent-metadata.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping agent-instruction-bundles postmigration tripwire on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("agent-instruction-bundles postmigration tripwire", () => {
  const originalPaperclipHome = process.env.PAPERCLIP_HOME;
  const originalPaperclipInstanceId = process.env.PAPERCLIP_INSTANCE_ID;
  const scratchHome = mkdtempSync(path.join(tmpdir(), "paperclip-postmigration-tripwire-"));
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;

  beforeAll(async () => {
    process.env.PAPERCLIP_HOME = scratchHome;
    process.env.PAPERCLIP_INSTANCE_ID = "postmigration-tripwire";
    // The helper boots a disposable database and applies the current migration set.
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-postmigration-tripwire-db-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
    rmSync(scratchHome, { recursive: true, force: true });
    if (originalPaperclipHome === undefined) delete process.env.PAPERCLIP_HOME;
    else process.env.PAPERCLIP_HOME = originalPaperclipHome;
    if (originalPaperclipInstanceId === undefined) delete process.env.PAPERCLIP_INSTANCE_ID;
    else process.env.PAPERCLIP_INSTANCE_ID = originalPaperclipInstanceId;
  });

  it("reconciles pathless built-ins and leaves every live scratch agent with an existing bundle", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Postmigration Tripwire",
      issuePrefix: `T${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: "scratch-user",
      requireBoardApprovalForNewAgents: false,
    });

    const agentsSvc = agentService(db);
    const ceo = await agentsSvc.create(companyId, {
      name: "Scratch CEO",
      role: "ceo",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: { model: "gpt-5.4" },
      runtimeConfig: {},
      permissions: {},
    });
    const ceoBundle = await agentInstructionsService().materializeManagedBundle(
      ceo,
      { "AGENTS.md": "# Scratch CEO\n" },
      { replaceExisting: true },
    );
    await agentsSvc.update(ceo.id, { adapterConfig: ceoBundle.adapterConfig });

    await reconcileBuiltInAgentsOnStartup(db);
    const firstRows = await db
      .select()
      .from(agents)
      .where(ne(agents.status, "terminated"));
    const reflectionCoach = firstRows.find(
      (agent) => readBuiltInAgentMarker(agent.metadata)?.key === "reflection-coach",
    );
    expect(reflectionCoach).toBeDefined();

    const firstConfig = reflectionCoach!.adapterConfig as Record<string, unknown>;
    const originalInstructionsPath = firstConfig.instructionsFilePath;
    expect(originalInstructionsPath).toEqual(expect.any(String));
    expect(existsSync(originalInstructionsPath as string)).toBe(true);

    // Recreate the postmigration defect: the managed file survived on disk but
    // the built-in row retained only its skill-sync preference.
    await db
      .update(agents)
      .set({
        adapterConfig: {
          paperclipSkillSync: firstConfig.paperclipSkillSync,
        },
      })
      .where(eq(agents.id, reflectionCoach!.id));

    const reconciliation = await reconcileBuiltInAgentsOnStartup(db);
    expect(reconciliation).toMatchObject({ unknown: 0, duplicates: 0 });

    const liveRows = await db
      .select({ id: agents.id, name: agents.name, adapterConfig: agents.adapterConfig })
      .from(agents)
      .where(ne(agents.status, "terminated"));
    const failures = liveRows.flatMap((agent) => {
      const instructionsFilePath = (agent.adapterConfig as Record<string, unknown>).instructionsFilePath;
      if (typeof instructionsFilePath !== "string" || instructionsFilePath.length === 0) {
        return [`${agent.name}:no-path`];
      }
      return existsSync(instructionsFilePath) ? [] : [`${agent.name}:missing-file`];
    });

    expect(failures, `${liveRows.length} live scratch agents must have materialized instruction bundles`).toEqual([]);

    const recovered = liveRows.find((agent) => agent.id === reflectionCoach!.id)!;
    expect(recovered.adapterConfig).toMatchObject({
      instructionsBundleMode: "managed",
      instructionsEntryFile: "AGENTS.md",
      instructionsFilePath: originalInstructionsPath,
      paperclipSkillSync: firstConfig.paperclipSkillSync,
    });

    const recoveredConfig = recovered.adapterConfig;
    await reconcileBuiltInAgentsOnStartup(db);
    const repeated = await db
      .select({ adapterConfig: agents.adapterConfig })
      .from(agents)
      .where(eq(agents.id, reflectionCoach!.id))
      .then((rows) => rows[0]);
    expect(repeated?.adapterConfig).toEqual(recoveredConfig);
  });
});
