import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Hub } from "../src/hub/store.js";
import { listen } from "../src/hub/web.js";

function fixture(t, provider) {
  const home = mkdtempSync(path.join(tmpdir(), "hub-billing-"));
  const hub = new Hub(home);
  t.after(() => {
    hub.close();
    rmSync(home, { recursive: true, force: true });
  });
  hub.add({ id: "local", provider, mode: "system" });
  return hub;
}

const purposes = {
  codex: ["chat", "image"],
  claude: ["chat"],
  grok: ["chat", "search", "video"],
  muse: ["chat", "video"],
};
for (const [provider, tasks] of Object.entries(purposes)) {
  test(provider + " defaults to login on equal priority regardless of key ID", (t) => {
    const hub = fixture(t, provider);
    hub.add({ id: "api", provider, mode: "key", keyRef: "HUB_KEY_TEST" });
    hub.add({ id: "profile", provider, priority: 200 });
    const ids = (task, account) => hub.candidates(provider, task, account).map((a) => a.id);
    for (const task of tasks) {
      assert.equal(hub.snapshot().defaultBilling[provider][task], "login");
      assert.deepEqual(ids(task), ["local", "profile"]);
      assert.deepEqual(ids(task, "api"), ["api"]);
      hub.setRoute({ provider, purpose: task, order: ["api", "local"] });
      assert.deepEqual(ids(task), ["api", "local"]);
      hub.setRoute({ provider, purpose: task, order: [] });
    }
    hub.update("local", { enabled: false });
    assert.deepEqual(ids("chat"), ["profile"]);
    hub.update("profile", { enabled: false });
    assert.throws(() => ids("chat"), /No enabled login/);
    hub.update("profile", { enabled: true });
    hub.update("local", { enabled: true });
    hub.update("api", { priority: 99 });
    for (const task of tasks) {
      assert.deepEqual(ids(task), ["api"]);
      assert.equal(hub.snapshot().defaultBilling[provider][task], "api");
    }
    if (provider === "codex") {
      assert.deepEqual(ids("analysis"), ["local", "profile"]);
      assert.equal(hub.snapshot().defaultBilling.codex.analysis, "login");
      assert.throws(() => ids("analysis", "api"), /requires a Codex login/);
      assert.throws(
        () =>
          hub.setRoute({
            provider,
            purpose: "analysis",
            order: ["local", "api"],
          }),
        /Incompatible/,
      );
    }
    hub.update("api", { enabled: false });
    assert.deepEqual(ids("chat"), ["local", "profile"]);
  });
}

test("add reports each default billing group without reading out the API secret", (t) => {
  const hub = fixture(t, "codex");
  const cli = fileURLToPath(new URL("../bin/ai-account-hub.js", import.meta.url));
  const add = (id, key, priority) => {
    const out = execFileSync(
      process.execPath,
      [cli, "--home", hub.home, "add", "codex", id, "--key-ref", key, "--priority", priority],
      {
        windowsHide: true,
        encoding: "utf8",
        env: { ...process.env, [key]: "fake-test-secret" },
      },
    );
    assert.doesNotMatch(out, /fake-test-secret/);
    return JSON.parse(out).defaultBilling;
  };
  assert.deepEqual(add("api", "HUB_KEY_TEST", "100"), {
    chat: "login",
    image: "login",
    analysis: "login",
    audio: "login",
    sound: "login",
  });
  assert.deepEqual(add("paid", "HUB_KEY_PAID", "10"), {
    chat: "api",
    image: "api",
    analysis: "login",
    audio: "login",
    sound: "login",
  });
});

const executablePath = process.env.AI_HUB_TEST_CHROME;
if (executablePath) {
  test("dashboard shows the default group, inactive logins and explicit API orders", async (t) => {
    const hub = fixture(t, "codex");
    hub.add({
      id: "api",
      provider: "codex",
      mode: "key",
      keyRef: "HUB_KEY_TEST",
    });
    const { chromium } = await import("playwright-core");
    const server = await listen(hub, 0);
    let browser;
    try {
      browser = await chromium.launch({ executablePath, headless: true });
      const page = await browser.newPage();
      page.setDefaultTimeout(10000);
      await page.route("**/api/identity", (route) => route.fulfill({ json: { identity: null } }));
      await page.goto("http://127.0.0.1:" + server.address().port + "/");
      await page.click("[data-tab=routes]");
      const billing = page.locator("#billing");
      assert.match(await billing.textContent(), /로그인 계정부터/);
      const selected = page.locator("#order .orderRow");
      assert.deepEqual(await selected.evaluateAll((rows) => rows.map((r) => r.dataset.id)), ["local"]);
      await page.locator('#available [data-id="api"].orderRow').getByText("추가").click();
      assert.match(await billing.textContent(), /로그인 계정과 API 키를 함께/);
      assert.match(await billing.textContent(), /별도 요금/);
      await page.locator('#order [data-id="local"].orderRow').getByText("제외").click();
      assert.match(await billing.textContent(), /API 키만/);
      hub.update("local", { enabled: false });
      await page.reload();
      await page.click("[data-tab=routes]");
      assert.match(await billing.textContent(), /모두 꺼져/);
      assert.equal(await selected.count(), 0);
      hub.update("api", { priority: 99 });
      await page.reload();
      await page.click("[data-tab=routes]");
      assert.match(await billing.textContent(), /API 키만/);
      assert.equal(await page.textContent("#orderMode"), "기본 순서");
      assert.deepEqual(await selected.evaluateAll((rows) => rows.map((r) => r.dataset.id)), ["api"]);
    } finally {
      await browser?.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });
}
