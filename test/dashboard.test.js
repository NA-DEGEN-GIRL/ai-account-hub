import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hub } from "../src/hub/store.js";
import { listen } from "../src/hub/web.js";
import { removeAccount } from "../src/hub/remove-account.js";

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
  test("a fresh browser can edit a display name and call ID and reload routes without a key", async (t) => {
    const { page, hub, dir, errors, url } = await dashboard(t);
    const identity = "personal@example.test";
    const alias = "개인용 <b>1</b>";
    await page.route("**/api/identity", (route) => route.fulfill({ json: { identity } }));
    await page.goto(url);
    await page.click("#add");
    assert.match(await page.inputValue("#create [name=id]"), /^[a-z][a-z0-9_-]{0,47}$/);
    await page.fill("#newAlias", "테스트 계정");
    await page.fill("#create [name=id]", "local-test");
    await page.click("#create button:not([type=button])");
    await page.locator("#rows").getByText("local-test", { exact: true }).waitFor();
    await page.locator("#rows").getByText(identity).waitFor();
    await page.click(".manage");
    assert.equal(await page.inputValue("#alias"), "테스트 계정");
    assert.equal(await page.inputValue("#callId"), "local-test");
    await page.fill("#alias", "  " + alias + "  ");
    await page.fill("#callId", "codex-home");
    await page.click("#saveAlias");
    await page.locator("#managedAccount").getByText(alias, { exact: true }).waitFor();
    assert.equal(await page.locator("#managedAccount .accountMeta strong").textContent(), "codex-home");
    await page.click("#closeManager");
    await page.locator(".manage:focus").waitFor();
    await page.click("[data-tab=routes]");
    await page.click("#save");
    await page.getByText("호출 순서를 저장했습니다.").waitFor();
    assert.deepEqual(hub.routes(), []); // An untouched default must still follow future priority changes.
    await page.reload();
    await page.click("[data-tab=routes]");
    assert.equal(await page.locator(".orderRow .rank").textContent(), "1");
    assert.equal(await page.locator(".orderRow .accountMeta strong").textContent(), "codex-home");
    await page.locator(".orderRow").getByText(identity).waitFor();
    assert.equal(await page.locator(".orderRow .alias").textContent(), alias);
    assert.equal(existsSync(path.join(dir, "admin.secret")), false);
    assert.deepEqual(errors, []);
  });

  test("agy exposes a Nano Banana login order separately from chat and OpenAI", async (t) => {
    const { page, hub, errors, url } = await dashboard(t);
    hub.add({ id: "primary", provider: "antigravity", mode: "profile", priority: 5 });
    hub.add({ id: "backup", provider: "antigravity", mode: "system" });
    hub.add({ id: "openai", provider: "codex" });
    await page.route("**/api/identity", (route) => route.fulfill({ json: { identity: null } }));
    await page.goto(url);
    await page.click("[data-tab=routes]");
    await page.selectOption("#service", "antigravity");
    await page.selectOption("#purpose", "image");
    assert.match(await page.textContent("#purpose option:checked"), /Nano Banana/);
    assert.match(await page.textContent("#billing"), /agy 로그인 계정만/);
    assert.equal(await page.locator('.orderRow[data-id="openai"]').count(), 0);
    await page.getByRole("button", { name: "primary 아래로", exact: true }).click();
    await page.click("#save");
    await page.getByText("호출 순서를 저장했습니다.").waitFor();
    assert.deepEqual(hub.routes(), [
      { provider: "antigravity", purpose: "image", order: ["backup", "primary"] },
    ]);
    await page.selectOption("#purpose", "chat");
    assert.equal(await page.locator("#order .orderRow").first().getAttribute("data-id"), "primary");
    assert.deepEqual(errors, []);
  });

  test("default routes support arrows, exclusion, adding back, dragging, saving and resetting", async (t) => {
    const { page, hub, errors, url } = await dashboard(t);
    const defaults = ["primary", "backup", "travel"];
    hub.add({ id: "travel", provider: "codex", mode: "profile", priority: 30 });
    hub.add({ id: "backup", provider: "codex", mode: "profile", priority: 20 });
    hub.add({ id: "primary", provider: "codex", mode: "profile", priority: 10 });
    hub.add({ id: "api", provider: "codex", mode: "key", priority: 40, keyRef: "HUB_KEY_TEST" });
    await page.route("**/api/identity", (route) => route.fulfill({ json: { identity: null } }));
    await page.goto(url);
    await page.click("[data-tab=routes]");
    const rows = page.locator("#order .orderRow");
    const order = () => rows.evaluateAll((items) => items.map((item) => item.dataset.id));
    const save = async (expected, excludeAll = false) => {
      const [response] = await Promise.all([page.waitForResponse("**/api/routes"), page.click("#save")]);
      assert.equal(response.status(), 200);
      await page.getByText("호출 순서를 저장했습니다.").waitFor();
      const posted = response.request().postDataJSON();
      assert.match(posted.expectedRouteRevision, /^[a-f0-9]{64}$/);
      assert.deepEqual(posted.order, expected);
      assert.equal(posted.excludeAll ?? false, excludeAll);
    };
    assert.deepEqual(await order(), defaults);
    await page.locator('#available .orderRow[data-id="api"]').getByText("추가").waitFor();
    await page.getByRole("button", { name: "primary 아래로", exact: true }).click();
    assert.deepEqual(await order(), ["backup", "primary", "travel"]);
    await page.getByRole("button", { name: "primary 위로", exact: true }).click();
    assert.deepEqual(await order(), defaults);
    await page.locator('#order .orderRow[data-id="backup"]').getByText("제외").click();
    assert.deepEqual(await order(), ["primary", "travel"]);
    await page.selectOption("#purpose", "analysis");
    assert.deepEqual(await order(), defaults);
    assert.equal(await page.locator('.orderRow[data-id="api"]').count(), 0);
    assert.match(await page.textContent("#billing"), /로그인 계정만/);
    await page.locator('#order .orderRow[data-id="backup"]').getByText("제외").click();
    await save(["primary", "travel"]);
    assert.deepEqual(
      hub.candidates("codex", "analysis").map((a) => a.id),
      ["primary", "travel"],
    );
    await page.click("#resetOrder");
    await save([]);
    assert.deepEqual(await order(), defaults);
    await page.selectOption("#purpose", "chat");
    assert.deepEqual(await order(), ["primary", "travel"]);
    await page.locator('#available .orderRow[data-id="backup"]').getByText("추가").click();
    assert.deepEqual(await order(), ["primary", "travel", "backup"]);

    const handle = rows.first().locator(".dragHandle");
    await handle.hover();
    const last = await rows.last().boundingBox();
    await page.mouse.down();
    await page.mouse.move(last.x + 20, last.y + last.height * 0.8, { steps: 5 });
    await page.keyboard.press("Escape");
    await page.mouse.up();
    assert.deepEqual(await order(), ["primary", "travel", "backup"]);
    await handle.hover();
    await page.mouse.down();
    await page.mouse.move(last.x + last.width / 2, last.y + last.height * 0.8, { steps: 12 });
    await page.mouse.up();
    const reordered = ["travel", "backup", "primary"];
    assert.deepEqual(await order(), reordered);
    await save(reordered);
    await page.reload();
    await page.click("[data-tab=routes]");
    assert.deepEqual(await order(), reordered);
    for (const id of reordered)
      await page.locator(`#order .orderRow[data-id="${id}"]`).getByText("제외").click();
    assert.deepEqual(await order(), []);
    assert.equal(await page.textContent("#save"), "모두 제외하고 저장");
    await save([], true);
    await page.reload();
    await page.click("[data-tab=routes]");
    assert.deepEqual(await order(), []);
    assert.throws(() => hub.candidates("codex", "chat"), /All accounts excluded/);
    assert.deepEqual(
      hub.candidates("codex", "analysis").map((a) => a.id),
      defaults,
    );
    assert.equal(hub.candidates("codex", "chat", "primary")[0].id, "primary");
    assert.equal(hub.list().length, 4);
    await page.click("#resetOrder");
    assert.deepEqual(await order(), defaults);
    await save([]);
    assert.deepEqual(hub.routes(), []);
    assert.deepEqual(
      hub.candidates("codex", "chat").map((a) => a.id),
      defaults,
    );
    assert.deepEqual(errors, []);
  });

  test("an API key alone can serve chat and images but never appears in video analysis", async (t) => {
    const { page, hub, errors, url } = await dashboard(t);
    hub.add({ id: "api", provider: "codex", mode: "key", keyRef: "HUB_KEY_TEST" });
    await page.goto(url);
    await page.click("[data-tab=routes]");
    for (const purpose of ["chat", "image"]) {
      await page.selectOption("#purpose", purpose);
      assert.equal(await page.locator('#order .orderRow[data-id="api"]').count(), 1);
      assert.match(await page.textContent("#billing"), /별도 요금/);
    }
    await page.selectOption("#purpose", "analysis");
    assert.equal(await page.locator(".orderRow").count(), 0);
    assert.match(await page.textContent("#billing"), /Codex 로그인 계정만/);
    await page.selectOption("#purpose", "audio");
    assert.equal(await page.locator(".orderRow").count(), 0);
    assert.match(await page.textContent("#billing"), /오디오 분석.*로그인 계정만/);
    assert.equal(await page.locator("#billing.paid").count(), 0);
    assert.equal(await page.isDisabled("#save"), true);
    assert.deepEqual(errors, []);
  });

  test("a previous key-only analysis route stays excluded until the user selects a login", async (t) => {
    const { page, hub, dir, errors, url } = await dashboard(t);
    hub.add({ id: "api", provider: "codex", mode: "key", keyRef: "HUB_KEY_TEST" });
    hub.add({ id: "personal", provider: "codex", mode: "profile" });
    hub.db.prepare("INSERT INTO route VALUES(?,?,?)").run("codex", "analysis", JSON.stringify(["api"]));
    new Hub(dir).close(); // Reopen the old database to apply the upgrade.
    await page.route("**/api/identity", (route) => route.fulfill({ json: { identity: null } }));
    await page.goto(url);
    await page.click("[data-tab=routes]");
    await page.selectOption("#purpose", "analysis");
    assert.equal(await page.textContent("#orderMode"), "모두 제외");
    assert.equal(await page.locator("#order .orderRow").count(), 0);
    assert.equal(await page.locator('.orderRow[data-id="api"]').count(), 0);
    await page.locator('#available .orderRow[data-id="personal"]').getByText("추가").click();
    await page.click("#save");
    await page.getByText("호출 순서를 저장했습니다.").waitFor();
    assert.deepEqual(hub.routes(), [{ provider: "codex", purpose: "analysis", order: ["personal"] }]);
    assert.deepEqual(errors, []);
  });

  test("accounts group by full provider name and keep priority order across filters on mobile", async (t) => {
    const { page, hub, errors, url } = await dashboard(t);
    // Interleave providers and make insertion and alphabetical order differ from priority order.
    hub.add({ id: "backup", provider: "codex", mode: "profile", priority: 30 });
    hub.add({ id: "studio", provider: "claude", mode: "profile", priority: 20 });
    hub.add({ id: "primary", provider: "codex", mode: "profile", priority: 10 });
    const longIdentity = "personal".repeat(8) + "@example.test";
    await page.route("**/api/identity", (route) => {
      const { id } = route.request().postDataJSON();
      return route.fulfill({ json: { identity: id === "primary" ? longIdentity : id + "@example.test" } });
    });
    await page.setViewportSize({ width: 360, height: 800 });
    await page.goto(url);
    const groups = page.locator("#rows > section.providerGroup");
    const codex = page.locator('#rows > section.providerGroup[data-provider="codex"]');
    const claude = page.locator('#rows > section.providerGroup[data-provider="claude"]');
    const codexIds = () =>
      codex.locator(".account .manage").evaluateAll((buttons) => buttons.map((b) => b.dataset.id));
    const filter = (name) => page.locator("#filters").getByRole("button", { name, exact: true }).click();
    await codex.getByText(longIdentity, { exact: true }).waitFor();
    await claude.getByText("studio@example.test", { exact: true }).waitFor();
    assert.equal(await groups.count(), 2);
    assert.equal(await codex.locator("h2").innerText(), "Codex");
    assert.equal(await claude.locator("h2").innerText(), "Claude");
    assert.equal(await codex.locator(".count").innerText(), "2");
    assert.deepEqual(await codexIds(), ["primary", "backup"]);
    assert.equal(await page.locator("#rows .account .mark").count(), 0);
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
    );

    const heading = codex.getByRole("button", { name: "Codex", exact: true });
    await heading.press("Enter");
    assert.equal(await heading.getAttribute("aria-expanded"), "false");
    assert.equal(await codex.locator(".account:visible").count(), 0);
    assert.equal(await claude.locator(".account:visible").count(), 1);
    await page.getByRole("button", { name: "모두 접기" }).click();
    assert.equal(await groups.locator(".account:visible").count(), 0);
    await page.getByRole("button", { name: "모두 펼치기" }).click();
    assert.equal(await groups.locator(".account:visible").count(), 3);
    await heading.click();
    await filter("Claude");
    assert.deepEqual(await groups.locator("h2").allInnerTexts(), ["Claude"]);
    await filter("Codex");
    assert.deepEqual(await groups.locator("h2").allInnerTexts(), ["Codex"]);
    assert.equal(await codex.locator(".account:visible").count(), 2);
    await filter("전체");
    assert.equal(await groups.count(), 2);
    assert.deepEqual(await codexIds(), ["primary", "backup"]);
    await page.setViewportSize({ width: 889, height: 1011 });
    assert.ok(
      await groups
        .locator(".account")
        .evaluateAll((rows) => rows.every((row) => row.scrollWidth <= row.clientWidth)),
    );
    // The blank part of the header is also a target, including while hovered.
    await codex.locator(".groupHead").click({ position: { x: 400, y: 24 } });
    assert.equal(await heading.getAttribute("aria-expanded"), "false");
    const toggle = claude.getByRole("button", { name: "studio 활성화" });
    await toggle.press("Enter");
    await claude.locator('.switch[aria-pressed="false"]:focus').waitFor();
    assert.equal(await heading.getAttribute("aria-expanded"), "false");
    assert.deepEqual(errors, []);
  });

  test("a stale browser cannot enable, rename or route a replacement billing account", async (t) => {
    const { page, hub, errors, url } = await dashboard(t);
    const data = { id: "billing", provider: "codex", mode: "key", enabled: false };
    hub.add({ ...data, keyRef: "HUB_KEY_OLD" });
    const [response] = await Promise.all([page.waitForResponse("**/api/summary"), page.goto(url)]);
    const before = await response.json();
    await page.locator("#enabled-billing").waitFor();
    await removeAccount(hub, { id: "billing", expectedCallId: "billing", confirm: true });
    hub.add({ ...data, keyRef: "HUB_KEY_NEW" });
    const stale = async (route, selector) => {
      const [response] = await Promise.all([page.waitForResponse("**/api/" + route), page.click(selector)]);
      assert.equal(response.status(), 409);
      const posted = response.request().postDataJSON();
      if (route === "routes") assert.equal(posted.expectedRouteRevision, before.routeRevisions.codex);
      else assert.equal(posted.expectedRegistration, before.accounts[0].registration);
    };
    await stale("update", "#enabled-billing");
    await page.click("#manage-billing");
    await page.fill("#alias", "stale");
    await stale("names", "#saveAlias");
    await page.click("#closeManager");
    await page.click("[data-tab=routes]");
    await page.locator('#available .orderRow[data-id="billing"]').getByText("추가").click();
    await stale("routes", "#save");
    assert.equal(hub.get("billing").enabled, false);
    assert.deepEqual(hub.routes(), []);
    assert.equal(hub.db.prepare("SELECT count(*) n FROM account_alias").get().n, 0);
    assert.deepEqual(errors, []);
  });

  test("registration conflicts during an auth poll or cancellation unlock the row and reload it", async (t) => {
    const { page, hub, errors, url } = await dashboard(t);
    const actions = ["status", "cancel"];
    for (const id of actions) hub.add({ id, provider: "codex" });
    const conflicts = [];
    await page.route("**/api/identity", (route) => route.fulfill({ json: { identity: null } }));
    await page.route("**/api/auth**", async (route) => {
      const { id } = route.request().postDataJSON();
      // Never run a login. Send only the old poll/cancel request to the real local server.
      if (!route.request().url().endsWith("/auth/" + id))
        return route.fulfill({ json: { state: "pending", action: "login" } });
      conflicts.push(id);
      await removeAccount(hub, { id, expectedCallId: id, confirm: true });
      hub.add({ id, provider: "codex", alias: "replacement-" + id });
      return route.continue();
    });
    await page.goto(url);
    for (const id of actions) {
      await page.click("#manage-" + id);
      const conflict = page.waitForResponse("**/api/auth/" + id, { timeout: 30000 });
      await confirmAction(page, "#login", true);
      if (id === "cancel") await page.click("#cancelAuth");
      assert.equal((await conflict).status(), 409);
      await page.locator("#rows").getByText("replacement-" + id).waitFor();
      await page.locator("#toast").getByText(/새로고침/).waitFor();
      assert.equal(await page.isVisible("#manager"), false);
      assert.equal(await page.isEnabled("#probe-" + id), true);
      assert.doesNotMatch(await page.textContent("#manage-" + id), /진행 중/);
    }
    assert.deepEqual(conflicts, actions);
    assert.deepEqual(errors, []);
  });

  test("account actions require confirmation, resume in progress, and clear device data on cancel", async (t) => {
    const { page, hub, errors, url } = await dashboard(t);
    const id = "codex-test";
    hub.add({ id, provider: "codex", mode: "profile" });
    hub.recordProbe(id, "ready");
    hub.add({ id: "key-test", provider: "codex", mode: "key", keyRef: "HUB_KEY_TEST" });
    let identity = "studio@example.test";
    const { registration: expectedRegistration } = hub.db
      .prepare("SELECT registration FROM account_registration WHERE accountId=?")
      .get(id);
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
    assert.deepEqual(starts, [{ id, expectedRegistration, action: "relogin", confirm: true }]);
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
    assert.deepEqual(cancellations, [{ id, expectedRegistration }]);
    assert.equal(await page.textContent("#authCode"), "");
    assert.equal(await page.getAttribute("#authUrl", "href"), null);
    assert.equal(await page.isVisible("#providerLogout"), true);
    await confirmAction(page, "#providerLogout", true);
    await page.locator("#managedAccount").getByText("로그인 필요").waitFor();
    await page.locator("#managedAccount .accountName b").waitFor({ state: "detached" });
    assert.deepEqual(starts[1], { id, expectedRegistration, action: "logout", confirm: true });
    assert.ok(lookups.length >= 2 && lookups.every((account) => account === id));
    assert.deepEqual(errors, []);
  });
}
