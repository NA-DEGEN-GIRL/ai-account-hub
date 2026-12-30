import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hub } from "../src/hub/store.js";
import { listen } from "../src/hub/web.js";
import { readSettings, saveDefaults } from "../src/hub/model-defaults.js";
import { modelCatalog } from "../src/hub/model-catalog.js";

const executablePath = process.env.AI_HUB_TEST_CHROME;
async function dashboard(t) {
  const { chromium } = await import("playwright-core");
  const home = mkdtempSync(path.join(os.tmpdir(), "hub-settings-ui-"));
  const hub = new Hub(home);
  const checks = [],
    updates = [],
    refreshes = [],
    errors = [];
  const gate = Promise.withResolvers();
  let server, browser;
  t.after(async () => {
    gate.resolve();
    await browser?.close();
    await Promise.allSettled([...hub.activeRequests]);
    if (server) await new Promise((done) => server.close(done));
    hub.close();
    rmSync(home, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  hub.add({ id: "example", provider: "codex", mode: "key", keyRef: "HUB_KEY_UI_DEMO" });
  server = await listen(hub, 0, {
    cliManager: {
      async check(provider, { latest }) {
        checks.push({ provider, latest });
        return {
          provider,
          installed: "1.0.0",
          latest: latest ? "1.0.1" : null,
          method: "test",
          canUpdate: true,
          updateAvailable: latest || null,
          checkedAt: Date.now(),
        };
      },
      async update(provider, expectedVersion) {
        updates.push({ provider, expectedVersion });
        await gate.promise;
        return {
          provider,
          outcome: "updated",
          installed: "1.0.1",
          latest: "1.0.1",
          canUpdate: true,
          updateAvailable: false,
          checkedAt: Date.now(),
        };
      },
    },
    async loadCatalog(target, provider, { refresh = false } = {}) {
      const data = await modelCatalog(target, provider);
      if (refresh) {
        refreshes.push(provider);
        data.imageModels.unshift("gpt-image-3.0-test");
        data.imageSource = "test API";
      }
      return data;
    },
  });
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("http://127.0.0.1:" + server.address().port + "/");
  await page.click(".configure");
  await page.waitForSelector("#model-chat");
  return { page, hub, checks, updates, refreshes, gate };
}

test(
  "dashboard saves feature defaults, keeps drafts, refreshes choices and handles conflicting edits",
  { skip: !executablePath },
  async (t) => {
    const { page, hub, refreshes } = await dashboard(t);
    assert.deepEqual(refreshes, []);
    assert.equal(await page.locator("#model-analysis option").count(), 2);
    assert.match(await page.textContent("#model-audio option:checked"), /gpt-6.3-astra/);
    await page.selectOption("#effort-audio", "high");
    assert.match(await page.textContent("#modelPanel"), /영상 분석은 Codex 로그인 계정으로만/);
    assert.equal(await page.locator("#effort-analysis option[value=minimal],#effort-imageApi").count(), 0);
    await page.selectOption("#model-chat", "gpt-6.3-astra");
    await page.selectOption("#effort-chat", "persistent");
    await page.selectOption("#model-chat", "gpt-5.5");
    assert.equal(await page.inputValue("#effort-chat"), "");
    await page.selectOption("#effort-chat", "high");
    await page.selectOption("#model-analysis", "gpt-6.3-astra");
    await page.selectOption("#effort-analysis", "xhigh");
    await page.click("#refreshModels");
    await page
      .locator("#modelPanel")
      .getByText(/test API/)
      .waitFor();
    assert.deepEqual(refreshes, ["codex"]);
    await page.selectOption("#model-imageApi", "gpt-image-3.0-test");
    await page.click(".serviceChoice[data-provider=antigravity]");
    await page.selectOption("#model-chat", "gemini-4-carbon-high");
    assert.match(await page.textContent("#modelPanel"), /이미지 모델 버전은 agy가 선택/);
    assert.match(await page.textContent("#model-image option:checked"), /gemini-4-neon/);
    assert.match(await page.textContent("#model-audio option:checked"), /gemini-4-neon/);
    assert.equal(await page.locator("#effort-audio option[value=max]").count(), 0);
    await page.selectOption("#effort-audio", "xhigh");
    assert.equal(await page.locator("#model-image option[value^=claude-], #model-imageApi").count(), 0);
    assert.ok(await page.locator("#model-chat option[value^=claude-]").count());
    assert.equal(await page.locator("#effort-image option[value=max]").count(), 0);
    assert.equal(await page.inputValue("#effort-image"), "");
    await page.selectOption("#model-image", "gemini-4-neon-high");
    await page.selectOption("#effort-image", "xhigh");
    assert.equal(await page.inputValue("#model-image"), "gemini-4-neon-xhigh");
    assert.equal(await page.inputValue("#effort-chat"), "high");
    await page.selectOption("#model-chat", "");
    assert.equal(await page.inputValue("#effort-chat"), "");
    await page.selectOption("#model-chat", "gemini-4-neon-low");
    await page.selectOption("#model-chat", "@manual");
    assert.equal(await page.inputValue("#effort-chat"), "");
    await page.getByLabel("대화 모델 ID").fill("gemini-future-high");
    assert.equal(await page.inputValue("#effort-chat"), "high");
    await page.getByLabel("대화 모델 ID").fill("gemini-future");
    assert.equal(await page.inputValue("#effort-chat"), "");
    await page.selectOption("#model-chat", "gemini-4-carbon-high");
    await page.selectOption("#effort-chat", "low");
    assert.equal(await page.inputValue("#model-chat"), "gemini-4-carbon-low");
    await page.click("#saveDefaults");
    await page.getByText("Antigravity 기본값을 저장했습니다.").waitFor();
    assert.deepEqual(readSettings(hub, "antigravity").defaults.chat, {
      model: "gemini-4-carbon-low",
      effort: "low",
    });
    assert.equal(readSettings(hub, "antigravity").defaults.audio.effort, "xhigh");
    assert.deepEqual(readSettings(hub, "antigravity").defaults.image, {
      model: "gemini-4-neon-xhigh",
      effort: "xhigh",
    });
    await page.click(".serviceChoice[data-provider=codex]");
    assert.equal(await page.inputValue("#model-imageApi"), "gpt-image-3.0-test");
    await page.click("#saveDefaults");
    await page.getByText("Codex 기본값을 저장했습니다.").waitFor();
    assert.deepEqual(readSettings(hub, "codex").defaults, {
      chat: { model: "gpt-5.5", effort: "high" },
      analysis: { model: "gpt-6.3-astra", effort: "xhigh" },
      audio: { effort: "high" },
      imageApi: { model: "gpt-image-3.0-test" },
    });
    await page.reload();
    await page.click("[data-tab=settings]");
    await page.waitForSelector("#model-chat");
    assert.equal(await page.inputValue("#effort-analysis"), "xhigh");
    assert.equal(await page.inputValue("#effort-audio"), "high");
    assert.equal(await page.getByLabel("이미지 · API 키 모델 ID").inputValue(), "gpt-image-3.0-test");
    for (const width of [320, 390, 720, 889, 1280]) {
      await page.setViewportSize({ width, height: 850 });
      assert.equal(await page.locator("body").evaluate((el) => el.scrollWidth), width);
    }
    await page.selectOption("#effort-analysis", "high");
    saveDefaults(hub, {
      provider: "codex",
      expectedRevision: 1,
      defaults: { chat: { model: "gpt-6.3-astra" } },
    });
    await page.click("#saveDefaults");
    await page.getByText(/다른 창에서 설정을 변경했습니다/).waitFor();
    await page.getByText("최신 설정 다시 불러오기").click();
    await page.waitForSelector("#model-chat");
    assert.equal(await page.inputValue("#model-chat"), "gpt-6.3-astra");
    await page.getByText("기본 설정으로 복원").click();
    await page.click("#saveDefaults");
    await page.getByText("Codex 기본값을 저장했습니다.").waitFor();
    assert.deepEqual(readSettings(hub, "codex").defaults, {});
  },
);

test(
  "model settings offer local add and edit without CLI operations or losing a CLI draft",
  { skip: !executablePath },
  async (t) => {
    const { page, checks, hub } = await dashboard(t);
    const local = page.locator("#serviceList [data-provider=local]");
    const panel = page.locator("#localPanel");
    const url = "http://localhost:8000/v1";
    const model = "long-model-".repeat(18) + "test";
    const invalid = [];
    page.on("request", (request) => {
      if (/\/api\/(cli|settings)\b/.test(request.url()) && request.postDataJSON()?.provider === "local")
        invalid.push(request.url());
    });
    await page.route("**/api/local/models", (route) =>
      route.fulfill({
        json: {
          models: [model],
          modelDetails: [{ id: model, efforts: ["low", "max"], defaultEffort: "max" }],
        },
      }),
    );
    await page.selectOption("#effort-chat", "high");
    await local.click();
    assert.match(await panel.textContent(), /등록된 로컬 모델이 없습니다/);
    assert.ok(await page.isHidden("#cliPanel"));
    assert.ok(await page.isHidden("#modelPanel"));
    await page.click("#addLocal");
    assert.equal(await page.inputValue("#provider"), "local");
    await page.fill("#create [name=id]", "desk");
    await page.fill("#newLocal [name=baseUrl]", url);
    await page.fill("#newLocal [name=model]", model);
    await page.click("#register");
    await panel.getByText(model, { exact: true }).waitFor();
    assert.ok((await panel.textContent()).includes(url));
    assert.match(await panel.textContent(), /추론 강도 서버 기본값/);
    for (const width of [320, 390, 720, 805, 889, 1280]) {
      await page.setViewportSize({ width, height: 850 });
      assert.equal(await page.locator("body").evaluate((el) => el.scrollWidth), width);
      await local.click({ trial: true });
    }
    await page.click("#editModel-desk");
    await page
      .locator("#editLocal [name=effort] option", {
        hasText: "서버 기본값 (max)",
      })
      .waitFor({ state: "attached" });
    await page.selectOption("#editLocal [name=effort]", "low");
    await page.click("#saveLocal");
    await panel.getByText("추론 강도 low").waitFor();
    await page.click("#closeManager");
    assert.equal(hub.get("desk").effort, "low");
    await page.click("#reload");
    await page.click("#allVersions");
    await page.waitForSelector("#allVersions:enabled");
    assert.equal(checks.filter((c) => c.latest).length, 5);
    assert.deepEqual(invalid, []);
    await page.click(".serviceChoice[data-provider=codex]");
    assert.equal(await page.inputValue("#effort-chat"), "high");
    assert.ok(await page.isVisible("#cliPanel"));
    assert.ok(await panel.isHidden());
  },
);

test(
  "UI checks local and latest versions separately, confirms updates, resumes status on reload",
  { skip: !executablePath },
  async (t) => {
    const { page, checks, updates, gate } = await dashboard(t);
    await page.waitForSelector("#allVersions:enabled");
    assert.equal(checks.length, 5);
    assert.ok(checks.every((c) => !c.latest));
    assert.equal(await page.locator("#updateCli").count(), 0);
    await page.click("#allVersions");
    await page.waitForSelector("#allVersions:enabled");
    assert.equal(checks.filter((c) => c.latest).length, 5);
    page.once("dialog", (d) => d.dismiss());
    await page.click("#updateCli");
    assert.deepEqual(updates, []);
    page.once("dialog", (d) => d.accept());
    await page.click("#updateCli");
    await page.getByText(/창을 닫아도 업데이트가 계속됩니다/).waitFor();
    assert.deepEqual(updates, [{ provider: "codex", expectedVersion: "1.0.0" }]);
    await page.reload();
    await page.click("[data-tab=settings]");
    await page.getByText(/창을 닫아도 업데이트가 계속됩니다/).waitFor();
    await page.route("**/api/cli/status", (route) => route.abort(), { times: 1 });
    await page.getByText(/서버에 다시 연결해/).waitFor();
    assert.equal(await page.locator("#updateCli").count(), 0);
    gate.resolve();
    await page.getByText(/1.0.0 → 1.0.1 업데이트 완료/).waitFor();
    assert.equal(await page.locator("#updateCli").count(), 0);
    assert.equal(updates.length, 1);
  },
);

test(
  "review required effort choices and never style manual updates as success",
  { skip: !executablePath },
  async (t) => {
    const { page } = await dashboard(t);
    await page.route("**/api/settings", async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      json.features.find((f) => f.purpose === "chat").inherited.effort = "ultra";
      await route.fulfill({ response, json });
    });
    await page.reload();
    await page.click("[data-tab=settings]");
    await page.selectOption("#model-chat", "gpt-5.5");
    assert.equal(await page.locator("#effort-chat:invalid").count(), 1);
    await page.selectOption("#effort-chat", "high");
    assert.equal(await page.locator("#effort-chat:invalid").count(), 0);
    await page.waitForSelector("#checkVersion:enabled");
    await page.click("#checkVersion");
    await page.route("**/api/cli/update", (route) =>
      route.fulfill({
        json: {
          provider: "codex",
          state: "finished",
          info: { installed: "1.0.0", outcome: "manual", message: "수동 업데이트 필요" },
        },
      }),
    );
    page.once("dialog", (d) => d.accept());
    await page.click("#updateCli");
    await page.locator("#cliPanel .error").getByText("수동 업데이트 필요").waitFor();
  },
);
