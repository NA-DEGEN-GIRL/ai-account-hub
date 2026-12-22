import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hub } from "../src/hub/store.js";
import { listen } from "../src/hub/web.js";

// Use an installed Chrome and a disposable hub. Never touch real accounts.
const executablePath = process.env.AI_HUB_TEST_CHROME;
async function dashboard(t) {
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
  return { page, hub, dir, errors, url: "http://127.0.0.1:" + server.address().port + "/" };
}

async function confirmAction(page, selector, accept) {
  const [message] = await Promise.all([
    page.waitForEvent("dialog").then(async (dialog) => {
      const text = dialog.message();
      if (accept) await dialog.accept();
      else await dialog.dismiss();
      return text;
    }),
    page.click(selector),
  ]);
  return message;
}

if (executablePath) {
  test("a fresh browser opens the dashboard, saves an account and route and reloads without a key", async (t) => {
    const { page, dir, errors, url } = await dashboard(t);
    const identity = "personal@example.test";
    const alias = "개인용 <b>1</b>";
    await page.route("**/api/identity", (route) => route.fulfill({ json: { identity } }));
    await page.goto(url);
    await page.click("#add");
    await page.fill("#create [name=id]", "local-test");
    await page.click("#create button:not([type=button])");
    await page.locator("#rows").getByText("local-test", { exact: true }).waitFor();
    await page.locator("#rows").getByText(identity).waitFor();
    await page.click(".manage");
    await page.fill("#alias", "  " + alias + "  ");
    await page.click("#saveAlias");
    await page.locator("#managedAccount").getByText(alias, { exact: true }).waitFor();
    await page.click("#closeManager");
    await page.click("[data-tab=routes]");
    await page.locator(".orderRow").getByText("추가").click();
    await page.click("#save");
    await page.getByText("호출 순서를 저장했습니다.").waitFor();
    await page.reload();
    await page.click("[data-tab=routes]");
    assert.equal(await page.locator(".orderRow .rank").textContent(), "1");
    assert.equal(await page.locator(".orderRow strong").textContent(), "local-test");
    await page.locator(".orderRow").getByText(identity).waitFor();
    assert.equal(await page.locator(".orderRow .alias").textContent(), alias);
    assert.equal(existsSync(path.join(dir, "admin.secret")), false);
    assert.deepEqual(errors, []);
  });

  test("account actions require confirmation, resume in progress, and clear device data on cancel", async (t) => {
    const { page, hub, errors, url } = await dashboard(t);
    const id = "codex-test";
    hub.add({ id, provider: "codex", mode: "profile" });
    hub.recordProbe(id, "ready");
    hub.add({ id: "key-test", provider: "codex", mode: "key", keyRef: "HUB_KEY_TEST" });
    let identity = "studio@example.test";
    const starts = [],
      cancellations = [],
      lookups = [];
    const challenge = {
      state: "pending",
      action: "relogin",
      code: "TEST-1234",
      url: "https://example.test/device",
    };
    await page.route("**/api/identity", (route) => {
      lookups.push(route.request().postDataJSON().id);
      return route.fulfill({ json: { identity } });
    });
    // Intercept every login endpoint before opening the page. No provider process should run.
    await page.route("**/api/auth**", (route) => {
      const req = route.request(),
        data = req.postDataJSON();
      switch (new URL(req.url()).pathname) {
        case "/api/auth/status":
          return route.fulfill({ json: challenge });
        case "/api/auth/cancel":
          cancellations.push(data);
          return route.fulfill({ json: { state: "error", action: "relogin", message: "인증 취소됨" } });
        case "/api/auth":
          starts.push(data);
          if (data.action === "logout") {
            identity = null;
            hub.recordProbe(id, "login-required");
            return route.fulfill({ json: { state: "done", action: "logout", message: "로그아웃했습니다." } });
          }
          return route.fulfill({ json: challenge });
        default:
          return route.abort();
      }
    });
    await page.goto(url);
    await page.locator("#rows").getByText(identity).waitFor();
    const manage = page.locator('.manage[data-id="codex-test"]');
    await manage.click();
    // The CLI may switch profiles in a separate SSH terminal while the dialog is open.
    identity = "updated@example.test";
    const logout = await confirmAction(page, "#providerLogout", false);
    assert.ok(logout.includes(identity) && logout.includes(id) && logout.includes("전용 프로필"));
    assert.match(await confirmAction(page, "#relogin", false), /먼저 로그아웃/);
    assert.deepEqual(starts, []);
    await confirmAction(page, "#relogin", true);
    await page.locator("#authCode").getByText(challenge.code).waitFor();
    assert.deepEqual(starts, [{ id, action: "relogin", confirm: true }]);
    assert.equal(await page.getAttribute("#authUrl", "href"), challenge.url);
    assert.equal(await page.isVisible("#authActions"), false);
    await page.click("#closeManager");
    await page.waitForFunction(() => document.getElementById("authCode").textContent === "");
    assert.equal(await page.getAttribute("#authUrl", "href"), null);
    assert.match(await manage.textContent(), /진행 중/);
    await page.click('.manage[data-id="key-test"]');
    assert.equal(await page.isVisible("#authActions"), false);
    assert.match(await page.textContent("#scope"), /HUB_KEY_TEST/);
    assert.equal(await page.isVisible("#authSteps"), false);
    await page.click("#closeManager");
    await manage.click();
    await page.getByText(challenge.code).waitFor();
    await page.click("#cancelAuth");
    await page.getByText("인증 취소됨").waitFor();
    assert.deepEqual(cancellations, [{ id }]);
    assert.equal(await page.textContent("#authCode"), "");
    assert.equal(await page.getAttribute("#authUrl", "href"), null);
    assert.equal(await page.isVisible("#providerLogout"), true);
    await confirmAction(page, "#providerLogout", true);
    await page.locator("#managedAccount").getByText("로그인 필요").waitFor();
    await page.locator("#managedAccount .accountName b").waitFor({ state: "detached" });
    assert.deepEqual(starts[1], { id, action: "logout", confirm: true });
    assert.ok(lookups.length >= 2 && lookups.every((account) => account === id));
    assert.deepEqual(errors, []);
  });
}
