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
      const tagged = page.getByText(/added needs-review to order #1042|already has the needs-review tag/);
      await visible(approval.or(tagged));
      if (await approval.isVisible()) await approval.click();
      await visible(tagged);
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

      await page.getByRole("button", { name: "Data", exact: true }).click();
      const dataName = `Imported data ${Date.now()}`;
      await page.getByLabel("Data source name").fill(dataName);
      await page.getByLabel("Orders CSV").setInputFiles({ name: "broken.csv", mimeType: "text/csv", buffer: Buffer.from("bad,header\n") });
      await page.getByRole("button", { name: "Preview import" }).click();
      await visible(page.getByRole("list", { name: "Import errors" }));
      assert.equal(await page.getByRole("button", { name: "Confirm import" }).count(), 0);
      await page.getByLabel("Orders CSV").setInputFiles({
        name: "orders.csv", mimeType: "text/csv",
        buffer: Buffer.from("number,status,channel,ordered_on,gross_cents,paid\n8801,Processing,Online,2026-11-03,17000,true\n"),
      });
      await page.getByLabel("Policy files").setInputFiles({
        name: "Exchange guide.md", mimeType: "text/markdown",
        buffer: Buffer.from("Exchanges for coats are allowed for 21 days with a receipt."),
      });
      await page.getByRole("button", { name: "Preview import" }).click();
      await visible(page.getByRole("table", { name: "Imported order preview" }));
      await page.getByRole("button", { name: "Confirm import" }).click();
      await visible(page.getByText(`Imported ${dataName} v1.`, { exact: true }));
      await visible(page.getByRole("list", { name: "Policy documents" }).getByText("Exchange guide.md"));
      for (const width of [320, 390, 768, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `Data tab overflowed at ${width}px`);
      }
      await page.getByRole("button", { name: "New agent" }).click();
      await page.getByLabel("Agent name").fill("Imported support");
      await page.getByLabel("Template", { exact: true }).selectOption("support");
      await page.getByLabel("Data source", { exact: true }).selectOption({ label: `${dataName} · v1` });
      await page.getByRole("button", { name: "Create agent", exact: true }).click();
      await visible(page.getByRole("heading", { name: "Imported support" }));
      await page.getByRole("button", { name: "Playground", exact: true }).click();
      await page.getByLabel("Message", { exact: true }).fill("Can I exchange my coat?");
      await page.getByRole("button", { name: "Start run" }).click();
      await visible(page.getByRole("list", { name: "Sources" }).getByText("Exchange guide.md"));

      await page.getByRole("button", { name: "Model settings", exact: true }).click();
      await visible(page.getByRole("heading", { name: "Model settings" }));
      const apiKey = page.getByLabel("OpenAI API key");
      assert.equal(await apiKey.getAttribute("type"), "password");
      if (process.env.WORKBENCH_TEST_PROVIDER === "stub") {
        await apiKey.fill("sk-workbench-test-project");
        await page.getByRole("button", { name: "Connect OpenAI" }).click();
        await visible(page.getByText("OpenAI connection verified.", { exact: true }));
        assert.equal(await apiKey.inputValue(), "");
        await page.getByRole("button", { name: "Remove key" }).click();
        await visible(page.getByText("OpenAI connection removed.", { exact: true }));
      }
      assert.deepEqual(errors, []);
      console.log("chromium: data preview, validation, import, agent citations and model settings passed");
    }
  } finally { await browser.close(); }
}
