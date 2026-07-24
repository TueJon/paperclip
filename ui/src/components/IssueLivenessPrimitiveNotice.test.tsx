// @vitest-environment jsdom

import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import type { IssueLivenessPrimitive, IssueLivenessPrimitiveType } from "@paperclipai/shared";
import { IssueLivenessPrimitiveNotice } from "./IssueLivenessPrimitiveNotice";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function act<T>(callback: () => T): T {
  let result: T | undefined;
  flushSync(() => {
    result = callback();
  });
  return result as T;
}

let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
  }
  root = null;
  container?.remove();
  container = null;
});

function render(element: ReactElement) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root?.render(element));
  return container;
}

function primitive(
  type: IssueLivenessPrimitiveType,
  overrides: Partial<IssueLivenessPrimitive> = {},
): IssueLivenessPrimitive {
  return {
    type,
    detail: `detail for ${type}`,
    routineId: null,
    recoveryActionId: null,
    ...overrides,
  };
}

describe("IssueLivenessPrimitiveNotice", () => {
  it("renders nothing when the primitive is absent (older API / permission-limited / not fetched)", () => {
    const node = render(<IssueLivenessPrimitiveNotice primitive={undefined} />);
    expect(node.querySelector('[data-testid="issue-liveness-primitive-notice"]')).toBeNull();
    expect(node.textContent).toBe("");
  });

  it("renders nothing when the primitive is explicitly null", () => {
    const node = render(<IssueLivenessPrimitiveNotice primitive={null} />);
    expect(node.querySelector('[data-testid="issue-liveness-primitive-notice"]')).toBeNull();
  });

  it("shows a loading placeholder and skips the notice while loading, even with data", () => {
    const node = render(
      <IssueLivenessPrimitiveNotice primitive={primitive("routine")} isLoading />,
    );
    expect(node.querySelector('[data-testid="issue-liveness-primitive-loading"]')).not.toBeNull();
    expect(node.querySelector('[data-testid="issue-liveness-primitive-notice"]')).toBeNull();
  });

  const liveTypes: IssueLivenessPrimitiveType[] = ["routine", "monitor", "run", "wake", "participant"];
  for (const type of liveTypes) {
    it(`renders a "live" toned notice for primitive type "${type}"`, () => {
      const node = render(<IssueLivenessPrimitiveNotice primitive={primitive(type)} />);
      const el = node.querySelector('[data-testid="issue-liveness-primitive-notice"]');
      expect(el).not.toBeNull();
      expect(el?.getAttribute("data-liveness-type")).toBe(type);
      expect(el?.getAttribute("data-liveness-tone")).toBe("live");
      expect(el?.textContent).toContain("Live");
      expect(el?.textContent).toContain(`detail for ${type}`);
    });
  }

  it('renders a "waiting" toned notice for a blocker primitive without implying detached-process ownership', () => {
    const node = render(<IssueLivenessPrimitiveNotice primitive={primitive("blocker")} />);
    const el = node.querySelector('[data-testid="issue-liveness-primitive-notice"]');
    expect(el?.getAttribute("data-liveness-tone")).toBe("waiting");
    expect(el?.textContent).toContain("Waiting");
  });

  it('renders a "recovery" toned notice for a recovery_action primitive', () => {
    const node = render(<IssueLivenessPrimitiveNotice primitive={primitive("recovery_action")} />);
    const el = node.querySelector('[data-testid="issue-liveness-primitive-notice"]');
    expect(el?.getAttribute("data-liveness-tone")).toBe("recovery");
    expect(el?.textContent).toContain("Recovery");
  });

  it('renders a calm, non-alarming "none" notice that states the fact plainly', () => {
    const node = render(
      <IssueLivenessPrimitiveNotice
        primitive={primitive("none", {
          detail: "no durable primitive currently owns this issue's next check",
        })}
      />,
    );
    const el = node.querySelector('[data-testid="issue-liveness-primitive-notice"]');
    expect(el?.getAttribute("data-liveness-tone")).toBe("none");
    expect(el?.textContent).toContain("No live continuation");
    expect(el?.textContent).toContain("no durable primitive currently owns this issue's next check");
    // Must never claim a detached PID/log/shell watcher as the owner.
    expect(el?.textContent).not.toContain("PID");
  });

  it("has an accessible status role naming the state", () => {
    const node = render(<IssueLivenessPrimitiveNotice primitive={primitive("monitor")} />);
    const el = node.querySelector('[role="status"]');
    expect(el).not.toBeNull();
    expect(el?.getAttribute("aria-label")).toBe("Live — scheduled monitor");
  });

  it('degrades an unrecognized primitive type to "none" instead of throwing', () => {
    // Simulates a client build older than the API's primitive-type set (or a
    // future type this build doesn't know yet).
    const unknown = primitive("routine", { type: "future_primitive" as IssueLivenessPrimitiveType });
    expect(() => render(<IssueLivenessPrimitiveNotice primitive={unknown} />)).not.toThrow();
    const el = document.querySelector('[data-testid="issue-liveness-primitive-notice"]');
    expect(el?.getAttribute("data-liveness-tone")).toBe("none");
  });

  it("suppresses the notice on a done issue", () => {
    const node = render(
      <IssueLivenessPrimitiveNotice primitive={primitive("routine")} issueStatus="done" />,
    );
    expect(node.querySelector('[data-testid="issue-liveness-primitive-notice"]')).toBeNull();
    expect(node.textContent).toBe("");
  });

  it("suppresses the notice on a cancelled issue", () => {
    const node = render(
      <IssueLivenessPrimitiveNotice primitive={primitive("routine")} issueStatus="cancelled" />,
    );
    expect(node.querySelector('[data-testid="issue-liveness-primitive-notice"]')).toBeNull();
  });

  it("still renders the notice for non-terminal statuses", () => {
    const node = render(
      <IssueLivenessPrimitiveNotice primitive={primitive("routine")} issueStatus="in_progress" />,
    );
    expect(node.querySelector('[data-testid="issue-liveness-primitive-notice"]')).not.toBeNull();
  });
});
