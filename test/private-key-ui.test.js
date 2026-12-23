import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hub } from "../src/hub/store.js";
import { listen } from "../src/hub/web.js";

const executablePath = process.env.AI_HUB_TEST_CHROME;
const browserTest = (title, fn) => test(title, { skip: !executablePath }, fn);
const fixture = "private-ui-fixture-only";
async function dashboard(t, seed = () => {}) {
  const { chromium } = await import("playwright-core");
  const dir = mkdtempSync(path.join(tmpdir(), "hub-private-key-ui-"));
  const hub = new Hub(dir);
  const errors = [];
  let server, browser;
  t.after(async () => {
    await browser?.close();
    if (server) await new Promise((done) => server.close(done));
    hub.close();
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  seed(hub);
  server = await listen(hub, 0);
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.text().includes(fixture)) errors.push("Key in console");
  });
  page.on("request", (req) => {
    if (req.url().includes(fixture) || JSON.stringify(req.headers()).includes(fixture))
      errors.push("Key outside request body");
    if (req.postData()?.includes(fixture) && !/\/api\/private-key\/(add|replace|convert)$/.test(req.url()))
      errors.push("Key sent to unrelated endpoint");
  });
  // Never run a real provider CLI, including status and identity commands.
  await page.route("**/api/identity", (route) => route.fulfill({ json: { identity: null } }));
  const initial = page.waitForResponse("**/api/summary");
  await page.goto("http://127.0.0.1:" + server.address().port + "/");
  await page.waitForSelector("#add");
  return { page, hub, summary: await (await initial).json() };
}

async function confirm(page, selector, accept = true) {
  const [message] = await Promise.all([
    page.waitForEvent("dialog").then(async (dialog) => {
      const text = dialog.message();
      if (accept) await dialog.accept();
      else await dialog.dismiss();
      assert.ok(!text.includes(fixture));
      return text;
    }),
    page.click(selector),
  ]);
  return message;
}

async function cleared(page) {
  assert.ok(
    await page.evaluate(
      (value) =>
        [...document.querySelectorAll("input[type=password]")].every(
          (el) => !el.value && !el.name && el.autocomplete === "off",
        ) &&
        ![document.body.innerHTML, JSON.stringify(localStorage), JSON.stringify(sessionStorage)].some(
          (text) => text.includes(value),
        ),
      fixture,
    ),
  );
}

browserTest(
  "private key entry is write-only, supports replacement, deletion and recovery, and rejects stale edits",
  async (t) => {
    const { page, hub } = await dashboard(t);
    await page.setViewportSize({ width: 360, height: 740 });
    await page.click("#add");
    await page.selectOption("#mode", "key");
    assert.equal(await page.inputValue("#keyStorage"), "private");
    assert.equal(await page.isVisible("#ref"), false);
    await page.fill("#create [name=id]", "studio");
    await page.fill("#newKey", fixture + " invalid");
    await page.click("#register");
    await page.locator("#formError").getByText(/공백/).waitFor();
    assert.equal(hub.list().length, 0);
    await cleared(page);
    await page.fill("#newKey", "  " + fixture + "  ");
    const [response] = await Promise.all([
      page.waitForResponse("**/api/private-key/add"),
      page.click("#register"),
    ]);
    assert.equal(response.status(), 200);
    assert.equal(response.request().postDataJSON().key, fixture);
    assert.doesNotMatch(await response.text(), /private-ui-fixture|HUB_KEY_PRIVATE/);
    const { registration } = (await response.json()).accounts[0];
    await page.locator("#rows").getByText("API 키 · 직접 저장").waitFor();
    await cleared(page);
    await page.click("#manage-studio");
    assert.ok(
      await page.evaluate(() =>
        ["dialog", "manager"].every((id) => {
          const el = document.getElementById(id);
          return el.scrollWidth <= el.clientWidth;
        }),
      ),
    );
    await page.fill("#replacementKey", fixture + "-next");
    assert.match(await confirm(page, "#saveKey", false), /교체/);
    await cleared(page);
    await page.fill("#replacementKey", fixture + "-next");
    const [replace] = await Promise.all([
      page.waitForRequest("**/api/private-key/replace"),
      confirm(page, "#saveKey"),
    ]);
    assert.equal(replace.postDataJSON().expectedRegistration, registration);
    await page.locator("#keyMessage").getByText("새 키를 저장했습니다.").waitFor();
    await cleared(page);
    await confirm(page, "#deleteKey", false);
    assert.equal(await page.isVisible("#deleteKey"), true);
    const [remove] = await Promise.all([
      page.waitForRequest("**/api/private-key/delete"),
      confirm(page, "#deleteKey"),
    ]);
    assert.equal(remove.postDataJSON().expectedRegistration, registration);
    await page.locator("#managedAccount").getByText("키 없음").waitFor();
    assert.equal(await page.isVisible("#deleteKey"), false);
    assert.equal(hub.get("studio").status, "key-missing");
    await page.fill("#replacementKey", fixture + "-restored");
    await confirm(page, "#saveKey");
    await page.locator("#managedAccount").getByText("키 설정됨").waitFor();
    hub.markLoginChange("studio");
    await page.fill("#replacementKey", fixture + "-stale");
    await confirm(page, "#saveKey");
    await page
      .locator("#keyError")
      .getByText(/새로고침/)
      .waitFor();
    await cleared(page);
    await page.fill("#replacementKey", fixture + "-cancel");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.getElementById("replacementKey").value);
    await cleared(page);
    await page.click("#manage-studio");
    assert.match(await confirm(page, "#removeAccount"), /저장한 API 키도 삭제/);
    await page
      .locator("#rows")
      .getByText(/등록된 계정이 없습니다/)
      .waitFor();
    assert.equal(hub.list().length, 0);
  },
);

browserTest(
  "switching storage, provider or closing clears keys and preserves the environment-variable flow",
  async (t) => {
    const { page, hub } = await dashboard(t);
    await page.click("#add");
    await page.selectOption("#mode", "key");
    await page.fill("#newKey", fixture);
    await page.selectOption("#provider", "antigravity");
    assert.equal(await page.inputValue("#mode"), "profile");
    await cleared(page);
    await page.selectOption("#provider", "claude");
    await page.selectOption("#mode", "key");
    await page.fill("#newKey", fixture);
    await page.click("#cancel");
    await page.waitForFunction(() => !document.getElementById("newKey").value);
    await cleared(page);
    await page.click("#add");
    await page.selectOption("#mode", "key");
    await page.fill("#newKey", fixture);
    await page.selectOption("#keyStorage", "env");
    await cleared(page);
    await page.fill("#create [name=id]", "linked");
    await page.fill("[name=keyRef]", "HUB_KEY_UI_FIXTURE");
    await page.click("#register");
    await page.click("#manage-linked");
    assert.match(await page.textContent("#scope"), /HUB_KEY_UI_FIXTURE/);
    assert.equal(await page.isVisible("#privateKeyForm"), false);
    assert.match(await confirm(page, "#removeAccount", false), /환경 변수.*유지/);
    assert.equal(hub.get("linked").keyRef, "HUB_KEY_UI_FIXTURE");
  },
);

browserTest(
  "converting an environment reference is opt-in and preserves identity, order and pending edits",
  async (t) => {
    const { page, hub, summary } = await dashboard(t, (h) => {
      h.add({ id: "linked", provider: "codex", mode: "key", keyRef: "HUB_KEY_UI_CONVERT", priority: 17 });
      h.add({ id: "backup", provider: "codex", mode: "key", keyRef: "HUB_KEY_UI_BACKUP" });
      h.setNames("linked", { alias: "스튜디오", callId: "studio" });
      h.setRoute({ provider: "codex", purpose: "chat", order: ["linked", "backup"] });
    });
    const source = summary.accounts.find((a) => a.id === "linked");
    const saved = hub.routes();
    await page.click("[data-tab=routes]");
    await page.click("#select-backup");
    await page.click("[data-tab=accounts]");
    await page.click("#manage-linked");
    assert.equal(await page.isVisible("#replacementKey"), false);
    await page.click("#convertKey");
    assert.equal(await page.inputValue("#replacementKey"), "");
    assert.equal(await page.isVisible("#deleteKey"), false);
    await page.fill("#replacementKey", fixture);
    await page.click("#convertKey");
    await cleared(page);
    assert.equal(await page.isVisible("#replacementKey"), false);
    await page.click("#convertKey");
    await page.fill("#replacementKey", fixture);
    assert.match(await confirm(page, "#saveKey", false), /기존 환경 변수와 다른 계정/);
    await cleared(page);
    assert.equal(hub.get("linked").keyRef, "HUB_KEY_UI_CONVERT");
    await page.fill("#replacementKey", fixture);
    const [response] = await Promise.all([
      page.waitForResponse("**/api/private-key/convert"),
      confirm(page, "#saveKey"),
    ]);
    assert.equal(response.status(), 200);
    assert.deepEqual(response.request().postDataJSON(), {
      id: "linked",
      key: fixture,
      confirm: true,
      expectedRevision: source.loginRevision,
      expectedRegistration: source.registration,
    });
    assert.doesNotMatch(await response.text(), /private-ui-fixture|HUB_KEY_PRIVATE|HUB_KEY_UI_CONVERT/);
    const updated = (await response.json()).accounts.find((a) => a.id === "linked");
    assert.equal(updated.keyStorage, "private");
    assert.equal(updated.hasPrivateKey, true);
    for (const field of ["registration", "callId", "alias", "priority", "enabled"])
      assert.equal(updated[field], source[field]);
    await page
      .locator("#keyMessage")
      .getByText(/직접 저장으로 전환했습니다/)
      .waitFor();
    assert.equal(await page.isVisible("#convertKey"), false);
    assert.equal(await page.isVisible("#deleteKey"), true);
    assert.equal(await page.textContent("#saveKey"), "키 교체");
    await cleared(page);
    assert.equal(hub.get("backup").keyRef, "HUB_KEY_UI_BACKUP");
    assert.deepEqual(hub.routes(), saved);
    await page.click("#closeManager");
    await page.click("[data-tab=routes]");
    assert.equal(await page.locator("#order .orderRow").count(), 1);
    assert.equal(await page.locator("#order .orderRow").getAttribute("data-id"), "linked");
  },
);

browserTest(
  "account deletion explains its scope, confirms the current call ID, and prunes unsaved route drafts",
  async (t) => {
    const { page, hub, summary } = await dashboard(t, (h) => {
      h.add({ provider: "codex", mode: "system", id: "default" });
      h.add({ provider: "codex", mode: "profile", id: "original" });
      h.setNames("original", { callId: "renamed" });
    });
    await page.click("#manage-default");
    assert.match(await confirm(page, "#removeAccount", false), /기본 CLI의 로그인은 유지/);
    await page.click("#closeManager");
    await page.click("[data-tab=routes]");
    await page.click("#select-default");
    await page.click("[data-tab=accounts]");
    await page.click("#manage-original");
    assert.match(await confirm(page, "#removeAccount", false), /전용 프로필.*영구 삭제/);
    assert.equal(hub.list().length, 2);
    const [response] = await Promise.all([
      page.waitForResponse("**/api/remove"),
      confirm(page, "#removeAccount"),
    ]);
    const { registration } = summary.accounts.find((a) => a.id === "original");
    assert.match(registration, /^[0-9a-f]{32}$/);
    assert.deepEqual(response.request().postDataJSON(), {
      id: "original",
      confirm: true,
      expectedCallId: "renamed",
      expectedRegistration: registration,
    });
    await page.locator("#manage-original").waitFor({ state: "detached" });
    await page.click("[data-tab=routes]");
    assert.equal(await page.locator("#order .orderRow").count(), 0);
    assert.equal(await page.locator("#available .orderRow").count(), 1);
  },
);

browserTest(
  "reused IDs discard previous registration state and cleanup warnings survive refresh",
  async (t) => {
    const { page, summary } = await dashboard(t, (h) => {
      h.add({ id: "reuse", provider: "codex", mode: "profile" });
    });
    const a = summary.accounts[0];
    await page.route("**/api/summary", (r) => r.fulfill({ json: summary }));
    const reload = () => page.evaluate(() => document.getElementById("reload").click());
    Object.assign(a, { registration: "a".repeat(32), loginRevision: 9, status: "ready" });
    await reload();
    await page.locator("#rows").getByText("로그인 확인").waitFor();
    for (const fields of [
      { registration: "b".repeat(32), loginRevision: 0, status: "login-required" },
      {
        registration: undefined,
        mode: "key",
        keyStorage: "private",
        hasPrivateKey: true,
        loginRevision: 5,
        status: "key-present",
      },
      { keyStorage: "env", keyRef: "HUB_KEY_UI_REUSE", loginRevision: 0, status: "key-missing" },
      { mode: "profile", keyStorage: undefined, keyRef: undefined, loginRevision: 3, status: "ready" },
      { provider: "claude", loginRevision: 0, status: "login-required" },
    ]) {
      await page.click("#manage-reuse");
      Object.assign(a, fields);
      await reload();
      await page.locator("#manager").waitFor({ state: "hidden" });
      await page.locator("#rows .badge." + a.status).waitFor();
    }
    const warning = "계정 등록은 삭제됐지만 격리한 파일 일부가 남았습니다.";
    await page.route("**/api/remove", (r) => {
      summary.accounts = [];
      return r.fulfill({ json: { ok: true, warning } });
    });
    await page.click("#manage-reuse");
    await confirm(page, "#removeAccount");
    await page.locator("#toast").getByText(warning).waitFor();
    assert.equal(await page.locator("#rows .account").count(), 0);
  },
);
