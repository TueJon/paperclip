import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  applyCompanyPrefix,
  extractCompanyPrefixFromPath,
  isBoardPathWithoutPrefix,
  toCompanyRelativePath,
} from "./company-routes";

function literalBoardRouteRoots(): string[] {
  const appSource = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
  const start = appSource.indexOf("function boardRoutes()");
  const end = appSource.indexOf("function InboxRootRedirect()", start);

  if (start < 0 || end < 0) {
    throw new Error("Could not locate boardRoutes() in App.tsx");
  }

  const roots = [...appSource.slice(start, end).matchAll(/<Route\b[^>]*\bpath="([^"]+)"/g)]
    .map(([, path]) => path!.split("/")[0]!)
    .filter((root) => root !== "*" && !root.startsWith(":"));

  return [...new Set(roots)].sort();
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

  it("keeps every literal company route root in the board-route allowlist", () => {
    for (const root of literalBoardRouteRoots()) {
      expect(isBoardPathWithoutPrefix(`/${root}`), root).toBe(true);
    }
  });

  it("does not reserve the stale teams-catalog root without an App route", () => {
    expect(literalBoardRouteRoots()).not.toContain("teams-catalog");
    expect(isBoardPathWithoutPrefix("/teams-catalog")).toBe(false);
  });

  it("re-prefixes plugin pages and preserves nested plugin paths", () => {
    expect(isBoardPathWithoutPrefix("/plugins/example-plugin")).toBe(true);
    expect(extractCompanyPrefixFromPath("/plugins/example-plugin")).toBeNull();
    expect(applyCompanyPrefix("/plugins/example-plugin", "TWX")).toBe(
      "/TWX/plugins/example-plugin",
    );
    expect(toCompanyRelativePath("/TWX/plugins/example-plugin")).toBe(
      "/plugins/example-plugin",
    );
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

  it("treats /artifacts as a board route that needs a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/artifacts")).toBe(true);
    expect(extractCompanyPrefixFromPath("/artifacts")).toBeNull();
    expect(applyCompanyPrefix("/artifacts", "PAP")).toBe("/PAP/artifacts");
    expect(toCompanyRelativePath("/PAP/artifacts")).toBe("/artifacts");
  });

  it("treats /timeline as a board route that needs a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/timeline")).toBe(true);
    expect(extractCompanyPrefixFromPath("/timeline")).toBeNull();
    expect(applyCompanyPrefix("/timeline", "PAP")).toBe("/PAP/timeline");
    expect(toCompanyRelativePath("/PAP/timeline")).toBe("/timeline");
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
