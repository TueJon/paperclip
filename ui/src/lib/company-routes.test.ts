import { readFileSync } from "node:fs";
import { PLUGIN_RESERVED_COMPANY_ROUTE_SEGMENTS } from "@paperclipai/shared/constants";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  applyCompanyPrefix,
  BOARD_ROUTE_ROOTS,
  extractCompanyPrefixFromPath,
  GLOBAL_ROUTE_ROOTS,
  isBoardPathWithoutPrefix,
  isGlobalPath,
  toCompanyRelativePath,
} from "./company-routes";

function literalRoutePaths(functionName: string): string[] {
  const appSource = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
  const sourceFile = ts.createSourceFile(
    "App.tsx",
    appSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let target: ts.FunctionDeclaration | undefined;

  for (const node of sourceFile.statements) {
    if (
      ts.isFunctionDeclaration(node) &&
      node.name?.text === functionName
    ) {
      target = node;
      break;
    }
  }

  if (!target?.body) {
    throw new Error(`Could not locate ${functionName}() in App.tsx`);
  }

  const paths: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isJsxAttribute(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "path" &&
      node.initializer &&
      ts.isStringLiteral(node.initializer)
    ) {
      paths.push(node.initializer.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(target.body);

  return paths;
}

function literalBoardRouteRoots(): string[] {
  const roots = literalRoutePaths("boardRoutes")
    .map((path) => path.split("/")[0]!)
    .filter((root) => root !== "*" && !root.startsWith(":"));

  // Team Catalog currently emits company-relative navigation paths from its
  // embedded surface even though it is not registered as a literal App route.
  return [...new Set([...roots, "teams-catalog"])].sort();
}

describe("company routes", () => {
  it("treats execution workspace paths as board routes that need a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/execution-workspaces/workspace-123")).toBe(true);
    expect(isBoardPathWithoutPrefix("/execution-workspaces/workspace-123/routines")).toBe(true);
    expect(extractCompanyPrefixFromPath("/execution-workspaces/workspace-123")).toBeNull();
    expect(applyCompanyPrefix("/execution-workspaces/workspace-123", "PAP")).toBe(
      "/PAP/execution-workspaces/workspace-123",
    );
    expect(applyCompanyPrefix("/execution-workspaces/workspace-123/routines", "PAP")).toBe(
      "/PAP/execution-workspaces/workspace-123/routines",
    );
  });

  it("normalizes prefixed execution workspace paths back to company-relative paths", () => {
    expect(toCompanyRelativePath("/PAP/execution-workspaces/workspace-123")).toBe(
      "/execution-workspaces/workspace-123",
    );
    expect(toCompanyRelativePath("/PAP/execution-workspaces/workspace-123/routines")).toBe(
      "/execution-workspaces/workspace-123/routines",
    );
  });

  it("treats /search as a board route that needs a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/search")).toBe(true);
    expect(extractCompanyPrefixFromPath("/search")).toBeNull();
    expect(applyCompanyPrefix("/search", "PAP")).toBe("/PAP/search");
    expect(applyCompanyPrefix("/search?q=hello%20world", "PAP")).toBe("/PAP/search?q=hello%20world");
    expect(toCompanyRelativePath("/PAP/search?q=foo")).toBe("/search?q=foo");
  });

  // Regression for TWX-1319: the new Work sidebar links (Favourites, Research)
  // — and the older pipelines/review-queue/learnings routes — were missing from
  // the board-route allowlist, so `extractCompanyPrefixFromPath` misread the
  // first segment as a company prefix, NavLink skipped the rewrite, and the
  // router resolved e.g. `/favourites` as company "FAVOURITES" → error page.
  it("re-prefixes favourites/research and other board roots missing from the allowlist", () => {
    for (const root of ["favourites", "research", "pipelines", "review-queue", "learnings"]) {
      expect(isBoardPathWithoutPrefix(`/${root}`)).toBe(true);
      expect(extractCompanyPrefixFromPath(`/${root}`)).toBeNull();
      expect(applyCompanyPrefix(`/${root}`, "TWX")).toBe(`/TWX/${root}`);
      expect(toCompanyRelativePath(`/TWX/${root}`)).toBe(`/${root}`);
    }
    // Already-prefixed paths stay untouched (idempotent — no double prefix).
    expect(applyCompanyPrefix("/TWX/favourites", "TWX")).toBe("/TWX/favourites");
  });
  it("rewrites company package paths with the active prefix", () => {
    expect(applyCompanyPrefix("/company/export", "NEU")).toBe("/NEU/company/export");
    expect(applyCompanyPrefix("/company/import", "NEU")).toBe("/NEU/company/import");
    expect(applyCompanyPrefix("/company/settings/cloud-upstream", "NEU")).toBe(
      "/NEU/company/settings/cloud-upstream",
    );
    expect(applyCompanyPrefix("/org", "NEU")).toBe("/NEU/org");
  });

  it("does not double-apply the company prefix", () => {
    expect(applyCompanyPrefix("/NEU/company/export", "NEU")).toBe("/NEU/company/export");
  });

  it("normalizes prefixed company export file URLs for parsing", () => {
    expect(toCompanyRelativePath("/NEU/company/export/files/agents/ceo/AGENTS.md")).toBe(
      "/company/export/files/agents/ceo/AGENTS.md",
    );
  });

  // Regression for PAP-10257: Team Catalog navigation (auto-select + row/file
  // clicks) produces company-relative `/teams-catalog/<key>` paths. Without
  // `teams-catalog` in the board-route allowlist, `extractCompanyPrefixFromPath`
  // misread the first segment as a company prefix and `useNavigate` skipped the
  // rewrite, dropping the `/PAP/` prefix and crashing into "Company not found".
  it("re-prefixes team catalog routes so navigate preserves the company prefix", () => {
    expect(isBoardPathWithoutPrefix("/teams")).toBe(false);
    expect(isBoardPathWithoutPrefix("/teams-catalog")).toBe(true);
    expect(isBoardPathWithoutPrefix("/teams-catalog/core-exec-team")).toBe(true);
    expect(extractCompanyPrefixFromPath("/teams-catalog/core-exec-team")).toBeNull();

    // Auto-select effect: `/teams-catalog/<first-key>` must gain the `/PAP/` prefix.
    expect(applyCompanyPrefix("/teams-catalog/core-exec-team", "PAP")).toBe(
      "/PAP/teams-catalog/core-exec-team",
    );
    // File-tree click: nested `/files/<encoded>` path is preserved under the prefix.
    expect(applyCompanyPrefix("/teams-catalog/core-exec-team/files/TEAM.md", "PAP")).toBe(
      "/PAP/teams-catalog/core-exec-team/files/TEAM.md",
    );
    // Already-prefixed paths are left untouched (idempotent — no double prefix).
    expect(applyCompanyPrefix("/PAP/teams-catalog/core-exec-team", "PAP")).toBe(
      "/PAP/teams-catalog/core-exec-team",
    );
    // Round-trips back to a company-relative path.
    expect(toCompanyRelativePath("/PAP/teams-catalog/core-exec-team")).toBe(
      "/teams-catalog/core-exec-team",
    );
  });

  it("keeps the board-route allowlist exactly aligned with literal company routes", () => {
    const literalRoots = literalBoardRouteRoots();
    expect(literalRoots).toContain("dashboard");
    expect(literalRoots.length).toBeGreaterThan(20);

    const expectedBoardRoots = literalRoots.filter((root) => !GLOBAL_ROUTE_ROOTS.has(root));
    expect([...BOARD_ROUTE_ROOTS].sort()).toEqual(expectedBoardRoots);

    for (const root of expectedBoardRoots) {
      expect(applyCompanyPrefix(`/${root}`, "TWX"), root).toBe(`/TWX/${root}`);
    }

    for (const root of literalRoots.filter((root) => GLOBAL_ROUTE_ROOTS.has(root))) {
      expect(isGlobalPath(`/${root}`), root).toBe(true);
    }
  });

  it("keeps plugin-reserved company route segments aligned with literal company routes", () => {
    expect([...PLUGIN_RESERVED_COMPANY_ROUTE_SEGMENTS].sort()).toEqual(literalBoardRouteRoots());
  });

  it("keeps global instance and test paths out of company-relative rewriting", () => {
    expect(toCompanyRelativePath("/TWX/instance/settings/adapters")).toBe(
      "/TWX/instance/settings/adapters",
    );
    expect(toCompanyRelativePath("/TWX/tests/perf/long-thread")).toBe(
      "/TWX/tests/perf/long-thread",
    );
  });

  it("redirects bare and nested unprefixed plugin paths into the active company", () => {
    expect(literalRoutePaths("App")).toContain("plugins/*");

    for (const path of [
      "/plugins",
      "/plugins/example-plugin",
      "/plugins/example-plugin/settings?tab=advanced#section",
    ]) {
      expect(isBoardPathWithoutPrefix(path)).toBe(true);
      expect(extractCompanyPrefixFromPath(path)).toBeNull();
      expect(applyCompanyPrefix(path, "TWX")).toBe(`/TWX${path}`);
      expect(toCompanyRelativePath(`/TWX${path}`)).toBe(path);
    }
  });

  it("treats /artifacts as a board route that needs a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/artifacts")).toBe(true);
    expect(extractCompanyPrefixFromPath("/artifacts")).toBeNull();
    expect(applyCompanyPrefix("/artifacts", "PAP")).toBe("/PAP/artifacts");
    expect(toCompanyRelativePath("/PAP/artifacts")).toBe("/artifacts");
  });

  it("treats /tools routes as board routes that need a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/tools")).toBe(true);
    expect(isBoardPathWithoutPrefix("/tools/runtime")).toBe(true);
    expect(extractCompanyPrefixFromPath("/tools")).toBeNull();
    expect(applyCompanyPrefix("/tools", "PAP")).toBe("/PAP/tools");
    expect(applyCompanyPrefix("/tools/runtime", "PAP")).toBe("/PAP/tools/runtime");
    expect(applyCompanyPrefix("/PAP/tools/runtime", "PAP")).toBe("/PAP/tools/runtime");
    expect(toCompanyRelativePath("/PAP/tools/runtime")).toBe("/tools/runtime");
  });

  it("recognizes Decisions without retaining the legacy attention route", () => {
    expect(isBoardPathWithoutPrefix("/decisions")).toBe(true);
    expect(extractCompanyPrefixFromPath("/decisions")).toBeNull();
    expect(applyCompanyPrefix("/decisions", "PAP")).toBe("/PAP/decisions");

    expect(isBoardPathWithoutPrefix("/attention")).toBe(false);
    expect(extractCompanyPrefixFromPath("/attention")).toBe("ATTENTION");
  });

  it("treats /timeline as a board route that needs a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/timeline")).toBe(true);
    expect(extractCompanyPrefixFromPath("/timeline")).toBeNull();
    expect(applyCompanyPrefix("/timeline", "PAP")).toBe("/PAP/timeline");
    expect(toCompanyRelativePath("/PAP/timeline")).toBe("/timeline");
  });

  it("treats Skill Studio create mode as an unprefixed board route", () => {
    expect(isBoardPathWithoutPrefix("/skills/studio/new")).toBe(true);
    expect(extractCompanyPrefixFromPath("/skills/studio/new")).toBeNull();
    expect(applyCompanyPrefix("/skills/studio/new?forkFrom=skill-1", "PAP")).toBe(
      "/PAP/skills/studio/new?forkFrom=skill-1",
    );
    expect(toCompanyRelativePath("/PAP/skills/studio/new?forkFrom=skill-1")).toBe(
      "/skills/studio/new?forkFrom=skill-1",
    );
  });

  it("preserves artifact deep-link anchors when applying the company prefix", () => {
    expect(applyCompanyPrefix("/issues/PAP-10205#work-product-wp-1", "PAP")).toBe(
      "/PAP/issues/PAP-10205#work-product-wp-1",
    );
    expect(applyCompanyPrefix("/issues/PAP-10306#attachment-att-1", "PAP")).toBe(
      "/PAP/issues/PAP-10306#attachment-att-1",
    );
    // Already-prefixed paths are returned untouched.
    expect(applyCompanyPrefix("/PAP/artifacts", "PAP")).toBe("/PAP/artifacts");
  });
});
