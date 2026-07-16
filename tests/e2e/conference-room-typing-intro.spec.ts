import { test, expect } from "@playwright/test";

/**
 * E2E: post-wizard onboarding launch.
 *
 * Completing the onboarding wizard now creates the first assigned task and
 * lands the user on the company dashboard. The chat intro still has unit
 * coverage in BoardChat tests; the wizard handoff no longer routes there.
 */

const COMPANY_NAME = `E2E-TypingIntro-${Date.now()}`;
const MISSION = "Verify the dashboard launch survives the wizard handoff.";
const FIRST_TASK_TITLE = "Hire your first engineer and create a hiring plan";

test.describe("Dashboard launch after onboarding wizard", () => {
  test("creates the first task and opens the dashboard", async ({
    page,
    baseURL,
  }) => {
    // Intercept env-test → instant pass (avoid running a real CLI check).
    await page.route("**/test-environment", (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ status: "pass", checks: [] }),
      }),
    );

    // Intercept hire → perform a REAL hire server-side with an inert http
    // adapter so no real agent process spawns.
    await page.route("**/agent-hires", async (route) => {
      const req = route.request();
      const body = JSON.parse(req.postData() || "{}");
      const auth = req.headers().authorization;
      const real = await fetch(new URL(req.url(), baseURL).toString(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(auth ? { Authorization: auth } : {}),
        },
        body: JSON.stringify({
          name: body.name,
          role: body.role,
          adapterType: "http",
          adapterConfig: { url: "http://127.0.0.1:1/dead" },
          runtimeConfig: { heartbeat: { enabled: false } },
        }),
      });
      await route.fulfill({
        status: real.status,
        contentType: "application/json",
        body: await real.text(),
      });
    });

    // Clear persisted launcher state before React reads it on first render.
    await page.addInitScript(() => window.localStorage.clear());
    await page.goto("/onboarding");

    // Route `/onboarding` opens step 1 directly in the stable path. If this
    // instance is in the launcher mode, explicitly start onboarding first.
    const startBtn = page.getByRole("button", { name: /Start Onboarding|New Company|Add Agent/i });
    const nameHeading = page.getByRole("heading", { name: "Name your company" });
    const welcomeHeading = page.getByRole("heading", { name: "Welcome to Paperclip" });
    const onboardingInput = page.getByPlaceholder("Acme Corp");

    // A cold Vite start can leave the root empty while dependencies are being
    // optimized. Wait for a real launcher/wizard state before choosing a path;
    // instantaneous count checks can otherwise miss the front door forever.
    await expect.poll(
      async () =>
        (await nameHeading.isVisible()) ||
        (await welcomeHeading.isVisible()) ||
        (await onboardingInput.isVisible()) ||
        (await startBtn.first().isVisible()),
      { timeout: 45_000 },
    ).toBe(true);

    if (
      !(await nameHeading.isVisible()) &&
      !(await welcomeHeading.isVisible()) &&
      !(await onboardingInput.isVisible())
    ) {
      if (await startBtn.first().isVisible()) await startBtn.first().click();
    }

    // Step 0 can be shown as a front door; enter the create path explicitly.
    if (await welcomeHeading.isVisible()) {
      await expect(welcomeHeading).toBeVisible({ timeout: 10_000 });
      await expect(page.getByRole("button", { name: /Build a new company/ })).toBeVisible({
        timeout: 10_000,
      });
      await page.getByRole("button", { name: /Build a new company/ }).first().click();
    }

    const frontDoor = page.getByRole("button", { name: /Build a new company/ });
    if (await frontDoor.isVisible()) await frontDoor.first().click();

    // Step 1: company name.
    await expect(onboardingInput).toBeVisible({ timeout: 20_000 });
    await page.getByPlaceholder("Acme Corp").fill(COMPANY_NAME);
    await page.getByRole("button", { name: /^Next/ }).click();

    // Step 2: mission (direct path default).
    await expect(
      page.getByRole("heading", { name: "Define your mission" }),
    ).toBeVisible({ timeout: 10_000 });
    await page
      .getByPlaceholder("What is your team trying to achieve?")
      .fill(MISSION);
    await page.getByRole("button", { name: /Confirm mission/ }).click();

    // Step 3: lead name (prefilled) → Next.
    await page.waitForSelector('input[placeholder="Chief of staff"]', {
      timeout: 15_000,
    });
    await page.getByRole("button", { name: /^Next/ }).click();

    // Step 4: adapter (claude_local default); heartbeat is intercepted.
    await page.getByRole("button", { name: /Give it a heartbeat/ }).click();

    // Step 5: review → Get started creates the first task and opens dashboard.
    const getStarted = page.getByRole("button", { name: /Get started/ });
    await getStarted.waitFor({ timeout: 20_000 });
    await getStarted.click();

    await expect(page).toHaveURL(/\/dashboard$/, { timeout: 30_000 });

    const companiesRes = await page.request.get("/api/companies");
    expect(companiesRes.ok()).toBe(true);
    const companies = await companiesRes.json();
    const company = companies.find((candidate: { name: string }) => candidate.name === COMPANY_NAME);
    expect(company).toBeTruthy();

    const issuesRes = await page.request.get(`/api/companies/${company.id}/issues`);
    expect(issuesRes.ok()).toBe(true);
    const issues = await issuesRes.json();
    const firstTask = issues.find((candidate: { title: string }) => candidate.title === FIRST_TASK_TITLE);
    expect(firstTask).toBeTruthy();
    await expect(page.getByText(FIRST_TASK_TITLE).first()).toBeVisible({ timeout: 15_000 });
  });
});
