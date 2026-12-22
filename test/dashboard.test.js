import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hub } from "../src/hub/store.js";
import { listen } from "../src/hub/web.js";

// Use an installed Chrome and a disposable hub. Never touch real accounts.
const executablePath = process.env.AI_HUB_TEST_CHROME;
if (executablePath) {
  test("a fresh browser opens the dashboard, saves an account and route and reloads without a key", async (t) => {
    const { chromium } = await import("playwright-core");
    const dir = mkdtempSync(path.join(os.tmpdir(), "hub-dashboard-"));
    const hub = new Hub(dir);
    let server, browser;
    t.after(async () => {
      await browser?.close();
      if (server) await new Promise((resolve) => server.close(resolve));
      hub.close();
      rmSync(dir, { recursive: true, force: true });
    });
    server = await listen(hub, 0);
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    page.on("request", (req) => {
      if (req.headers().authorization) errors.push("Unexpected browser authorization");
    });
    await page.goto("http://127.0.0.1:" + server.address().port + "/");
    await page.click("#add");
    await page.fill("#create [name=id]", "local-test");
    await page.click("#create button:not([type=button])");
    await page.locator("#rows").getByText("local-test", { exact: true }).waitFor();
    await page.click("[data-tab=routes]");
    await page.locator(".orderRow").getByText("추가").click();
    await page.click("#save");
    await page.getByText("호출 순서를 저장했습니다.").waitFor();
    await page.reload();
    await page.click("[data-tab=routes]");
    assert.equal(await page.locator(".orderRow .rank").textContent(), "1");
    assert.equal(await page.locator(".orderRow strong").textContent(), "local-test");
    assert.equal(existsSync(path.join(dir, "admin.secret")), false);
    assert.deepEqual(errors, []);
  });
}
