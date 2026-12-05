import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium, firefox, webkit } from "playwright";
import AxeBuilder from "@axe-core/playwright";

const url = process.env.WORKBENCH_TEST_URL ?? "http://127.0.0.1:4583";
const selected = (process.env.BROWSERS ?? "chromium,firefox,webkit").split(",");
const screenshots = process.env.WORKBENCH_SCREENSHOTS;
if (screenshots) await mkdir(screenshots, { recursive: true });

async function visible(locator) {
  await locator.waitFor({ state: "visible", timeout: 18000 });
}

for (const [name, engine] of Object.entries({ chromium, firefox, webkit })) {
  if (!selected.includes(name)) continue;
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (entry) => { if (entry.type() === "error") errors.push(entry.text()); });
    await page.goto(url);
    await visible(page.getByRole("heading", { name: "From chat to action." }));
    await page.getByRole("button", { name: "Run scenario" }).click();
    const approval = page.getByRole("button", { name: "Approve change" });
    await visible(approval);
    await page.reload();
    await visible(approval);
    if (screenshots && name === "chromium") await page.screenshot({ path: `${screenshots}/workbench-operations.png`, fullPage: true });
    await page.getByRole("button", { name: "Reject", exact: true }).click();
    await visible(page.getByText(/left order #1042 unchanged/));

    await page.getByRole("button", { name: /Commerce analytics/ }).click();
    await page.getByRole("button", { name: "Run scenario" }).click();
    await visible(page.getByText(/\$425.00 in gross revenue/));
    await visible(page.getByRole("table"));

    await page.getByRole("button", { name: /Customer support/ }).click();
    await page.getByRole("button", { name: "Run scenario" }).click();
    await visible(page.getByText(/Order #1042 is processing/));
    await visible(page.getByText("Shipping & processing", { exact: true }));
    await page.getByText("Returns", { exact: true }).click();
    await visible(page.getByRole("list", { name: "Sources" }).getByText(/Start a return with the support team/));
    for (const width of [320, 390, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, `${name}: horizontal overflow at ${width}px`);
    }
    if (screenshots && name === "chromium") {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: `${screenshots}/workbench-mobile.png`, fullPage: true });
    }
    const a11y = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
    assert.deepEqual(a11y.violations.map(({ id, nodes }) => [id, nodes.map(({ target }) => target)]), []);
    assert.deepEqual(errors, []);
    console.log(`${name}: demo, approval after reload, analytics, citations, overflow, axe and console passed`);

    if (name === "chromium") {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.getByRole("button", { name: "Workspace", exact: true }).click();
      await page.getByRole("button", { name: "New agent" }).click();
      const label = `Recruiter QA ${Date.now()}`;
      await page.getByLabel("Agent name").fill(label);
      await page.getByRole("button", { name: "Create agent", exact: true }).click();
      await visible(page.getByRole("heading", { name: label, exact: true }));
      await page.getByRole("button", { name: "Playground", exact: true }).click();
      await page.getByRole("button", { name: "Use example" }).click();
      await page.getByRole("button", { name: "Start run" }).click();
      await visible(approval);
      await approval.click();
      await visible(page.getByText(/added needs-review to order #1042|already has the needs-review tag/));
      await page.getByRole("button", { name: "Save evaluation case" }).click();
      await page.getByLabel("Case name").fill("Verified chat case");
      await page.getByRole("button", { name: "Save case", exact: true }).click();
      await visible(page.getByText("Case saved to the iteration dataset."));

      await page.getByRole("button", { name: "Evaluations", exact: true }).click();
      await page.getByLabel("Dataset").selectOption("held-out");
      await page.getByRole("button", { name: "Run evaluation" }).click();
      await visible(page.getByRole("button", { name: "Publish candidate" }));
      await page.getByRole("button", { name: "Publish candidate" }).click();
      await visible(page.getByText("Candidate published."));

      await page.getByRole("button", { name: "Agents", exact: true }).click();
      const prompt = page.getByLabel("System prompt");
      await prompt.fill((await prompt.inputValue()) + " Explain the exact target in the review summary.");
      await page.getByRole("button", { name: "Save new version" }).click();
      await page.waitForFunction(() => document.querySelector('select[aria-label="Select version"]')?.selectedOptions[0]?.textContent === "v2");
      await page.getByRole("button", { name: "Evaluations", exact: true }).click();
      await page.getByLabel("Dataset").selectOption("held-out");
      await page.getByRole("button", { name: "Run evaluation" }).click();
      await visible(page.getByRole("button", { name: "Publish candidate" }));
      await page.getByRole("button", { name: "Publish candidate" }).click();
      await visible(page.getByText("Candidate published."));
      await page.getByLabel("Select version").selectOption({ label: "v1" });
      await page.getByRole("button", { name: "Restore this release" }).click();
      await visible(page.getByText("Previous release restored."));
      await page.getByRole("button", { name: "Runs", exact: true }).click();
      await visible(page.getByRole("button", { name: new RegExp(label) }));
      assert.deepEqual(errors, []);
      console.log("chromium: workspace creation, approved write, saved eval, v1/v2 publish and rollback passed");
    }
  } finally { await browser.close(); }
}
