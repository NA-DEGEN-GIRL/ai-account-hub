import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Hub } from "../src/hub/store.js";
import { listen } from "../src/hub/web.js";

const executablePath = process.env.AI_HUB_TEST_CHROME;
const browserTest = (name, fn) => test(name, { skip: !executablePath }, fn);
const modelList = 'select[aria-label="서버 모델 목록"]';
async function dashboard(t) {
  const { chromium } = await import("playwright-core");
  const dir = mkdtempSync(path.join(tmpdir(), "hub-local-ui-"));
  const hub = new Hub(dir);
  const errors = [];
  let server, browser;
  t.after(async () => {
    await browser?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    hub.close();
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  server = await listen(hub, 0);
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route(/\/api\/(identity|auth|private-key|cli|settings)\b/, (route) => {
    errors.push("Unexpected login, key or CLI request " + route.request().url());
    return route.abort();
  });
  await page.goto("http://127.0.0.1:" + server.address().port + "/");
  await page.click("#add");
  await page.selectOption("#provider", "local");
  return { page, hub };
}

browserTest("local models can be discovered, probed, edited, routed, disabled and removed", async (t) => {
  const requests = [];
  const mock = createServer((req, res) => {
    requests.push(req.method + " " + req.url);
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        data: [
          {
            id: "test-a",
            reasoning_efforts: ["low", "high", "xhigh", "max"],
            default_reasoning_effort: "max",
          },
          { id: "test-b" },
        ],
      }),
    );
  });
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => mock.close(resolve)));
  const baseUrl = "http://127.0.0.1:" + mock.address().port + "/v1";
  const { page, hub } = await dashboard(t);
  await page.setViewportSize({ width: 360, height: 740 });
  assert.equal(await page.inputValue("#mode"), "local");
  assert.ok(await page.isDisabled("#mode"));
  assert.ok(await page.isHidden("#keyOptions"));
  assert.ok(await page.inputValue("#create [name=id]"));
  await page.fill("#create [name=id]", "desk");
  await page.fill("#newLocal [name=baseUrl]", baseUrl + "/");
  await page.click("#newLocal button");
  await page.locator("#newLocal " + modelList).waitFor();
  assert.equal(await page.inputValue("#newLocal " + modelList), "");
  await page.selectOption("#newLocal " + modelList, "test-a");
  assert.deepEqual(await page.locator("#newLocal [name=effort] option").allTextContents(), [
    "서버 기본값 (max)",
    "low",
    "high",
    "xhigh",
    "max",
  ]);
  await page.selectOption("#newLocal [name=effort]", "high");
  await page.selectOption("#newLocal " + modelList, "test-b");
  assert.equal(await page.inputValue("#newLocal [name=effort]"), "");
  await page.selectOption("#newLocal " + modelList, "test-a");
  assert.equal(await page.inputValue("#newLocal [name=effort]"), "high");
  await page.selectOption("#newLocal " + modelList, "test-b");
  const [created] = await Promise.all([page.waitForRequest("**/api/accounts"), page.click("#register")]);
  assert.ok(!("effort" in created.postDataJSON()));
  assert.ok(!("modelAlias" in created.postDataJSON()));
  await page.locator("#accounts-local").getByText("test-b", { exact: true }).waitFor();
  assert.equal(hub.get("desk").baseUrl, baseUrl);
  assert.equal(hub.get("desk").model, "test-b");
  assert.ok(!(await page.textContent("#accounts-local")).includes("CLI"));
  assert.equal(await page.locator("#serviceList [data-provider=local]").count(), 1);
  await page.click("#probe-desk");
  await page.locator("#accounts-local .ready").waitFor();
  await Promise.all([page.waitForResponse("**/api/local/models"), page.click("#manage-desk")]);
  assert.ok(await page.isHidden("#login"));
  assert.ok(await page.isHidden("#privateKeyForm"));
  assert.equal(await page.inputValue("#editLocal [name=model]"), "test-b");
  const changedUrl = baseUrl.replace("127.0.0.1", "localhost");
  await page.fill("#editLocal [name=baseUrl]", changedUrl);
  await page.click("#editLocal button");
  await page.selectOption("#editLocal " + modelList, "test-a");
  assert.ok(
    await page.evaluate(() =>
      ["dialog", "manager"].every((id) => {
        const el = document.getElementById(id);
        return el.scrollWidth <= el.clientWidth;
      }),
    ),
  );
  await page.click("#saveLocal");
  await page.locator("#managedAccount").getByText("test-a").waitFor();
  assert.equal(hub.get("desk").baseUrl, changedUrl);
  assert.equal(hub.get("desk").status, "unchecked");
  await page.click("#closeManager");
  await page.click("[data-filter=local]");
  await page.click("#add");
  assert.equal(await page.inputValue("#provider"), "local");
  await page.fill("#create [name=id]", "backup");
  await page.fill("#newLocal [name=baseUrl]", baseUrl);
  await page.fill("#newLocal [name=model]", "unlisted");
  await page.fill("#create [name=priority]", "200");
  await page.click("#register");
  await page.click("#probe-backup");
  await page.locator("#accounts-local .model-missing").waitFor();
  assert.deepEqual(requests, Array(5).fill("GET /v1/models"));
  await page.click("[data-provider=local] .configure");
  assert.equal(await page.inputValue("#service"), "local");
  assert.deepEqual(await page.locator("#purpose option").allTextContents(), ["대화"]);
  assert.equal(await page.locator("#order .orderRow").count(), 2);
  assert.doesNotMatch(await page.textContent("#billing"), /로그인|API 키/);
  assert.match(await page.textContent("#billing"), /모델 호출명.*로드된 모델.*여러 개.*같은 모델/s);
  await page.click("#move1-desk");
  await page.click("#save");
  await page.getByText("호출 순서를 저장했습니다.").waitFor();
  assert.deepEqual(hub.routes(), [{ provider: "local", purpose: "chat", order: ["backup", "desk"] }]);
  await page.click("[data-tab=accounts]");
  await page.click("#enabled-backup");
  await page.locator('#enabled-backup[aria-pressed="false"]').waitFor();
  assert.equal(Boolean(hub.get("backup").enabled), false);
  await page.click("#manage-backup");
  const confirmed = page.waitForEvent("dialog").then(async (dialog) => {
    await dialog.accept();
    return dialog.message();
  });
  await page.click("#removeAccount");
  assert.match(await confirmed, /서버와 모델 파일은 유지/);
  await page.locator("#manage-backup").waitFor({ state: "detached" });
  assert.deepEqual(hub.routes()[0].order, ["desk"]);
});

browserTest("only a single verified loaded model can prefill a blank new connection", async (t) => {
  const { page, hub } = await dashboard(t);
  const field = "#newLocal [name=model]";
  const list = "#newLocal " + modelList;
  const baseUrl = "http://localhost:8000/v1";
  const models = ["first", "second", "third"];
  let modelDetails = [{ id: "first", loaded: false }, { id: "second", loaded: true }, { id: "third" }];
  await page.route("**/api/local/models", (route) => route.fulfill({ json: { models, modelDetails } }));
  const discover = async () => {
    await page.click("#newLocal button");
    await page.locator(list).waitFor();
  };
  await page.fill("#newLocal [name=baseUrl]", baseUrl);
  await discover();
  assert.equal(await page.inputValue(list), "second");
  assert.equal(await page.inputValue(field), "second");
  assert.deepEqual((await page.locator(list + " option").allTextContents()).slice(0, 3), [
    "first (미로드)",
    "second (로드됨)",
    "third",
  ]);
  await page.selectOption(list, "first");
  await discover();
  assert.equal(await page.inputValue(list), "first");
  await page.selectOption(list, "");
  await page.fill(field, "manual");
  await discover();
  assert.equal(await page.inputValue(field), "manual");
  assert.equal(await page.inputValue(list), "");
  await page.fill(field, "");
  modelDetails[0].loaded = true;
  await discover();
  assert.equal(await page.inputValue(field), "");
  assert.equal(await page.inputValue(list), "");
  await page.click("#cancel");
  modelDetails[0].loaded = false;
  hub.add({ id: "desk", provider: "local", mode: "local", baseUrl, model: "first" });
  await page.click("#reload");
  await page.click("#manage-desk");
  await page.click("#editLocal button");
  await page.locator("#editLocal " + modelList).waitFor();
  assert.equal(await page.inputValue("#editLocal " + modelList), "first");
  await page.selectOption("#editLocal " + modelList, "");
  await page.fill("#editLocal [name=model]", "");
  await page.click("#editLocal button");
  await page.locator("#editLocal " + modelList).waitFor();
  assert.equal(await page.inputValue("#editLocal [name=model]"), "");
  await page.click("#closeManager");
  assert.equal(hub.get("desk").status, "unchecked");
  hub.recordProbe("desk", "model-unloaded");
  await page.click("#reload");
  await page.locator("#accounts-local .model-unloaded").waitFor();
  assert.equal(await page.textContent("#accounts-local .model-unloaded"), "미로드");
  assert.equal(await page.textContent("#localModels .model-unloaded"), "미로드");
  assert.equal(await page.locator("#accounts-local .model-missing").count(), 0);
});

browserTest(
  "a public model alias can be created, changed and cleared independently of account names",
  async (t) => {
    const { page, hub } = await dashboard(t);
    const add = "#newLocal [name=modelAlias]";
    const edit = "#editLocal [name=modelAlias]";
    const row = page.locator("#accounts-local");
    await page.route("**/api/local/models", (route) =>
      route.fulfill({ json: { models: ["first", "second"] } }),
    );
    await page.fill("#create [name=id]", "desk");
    await page.fill("#newAlias", "개인 PC");
    await page.fill("#newLocal [name=baseUrl]", "http://localhost:8000/v1");
    await page.fill(add, "  빠른 모델  ");
    await page.click("#newLocal button");
    await page.locator("#newLocal " + modelList).waitFor();
    await page.selectOption("#newLocal " + modelList, "first");
    assert.equal(await page.getAttribute(add, "maxlength"), "50");
    assert.equal(await page.inputValue(add), "  빠른 모델  ");
    await page.selectOption("#newLocal " + modelList, "second");
    assert.equal(await page.inputValue(add), "");
    await page.selectOption("#newLocal " + modelList, "first");
    assert.equal(await page.inputValue(add), "  빠른 모델  ");
    const [created] = await Promise.all([page.waitForRequest("**/api/accounts"), page.click("#register")]);
    assert.equal(created.postDataJSON().modelAlias, "빠른 모델");
    await row.getByText("모델 호출명 빠른 모델").waitFor();
    assert.equal(hub.get("desk").modelAlias, "빠른 모델");
    assert.equal(await row.locator(".accountName .alias").textContent(), "개인 PC");
    assert.equal(await row.locator(".callRef strong").textContent(), "desk");
    assert.match(await page.textContent("#localModels"), /모델 호출명 빠른 모델/);
    await page.click("[data-provider=local] .configure");
    await page.locator("#order").getByText("모델 호출명 빠른 모델").waitFor();
    await page.click("[data-tab=accounts]");
    await page.click("#manage-desk");
    assert.equal(await page.inputValue(edit), "빠른 모델");
    await page.fill("#editLocal [name=baseUrl]", "http://localhost:8001/v1");
    assert.equal(await page.inputValue(edit), "빠른 모델");
    await page.fill("#editLocal [name=model]", "second");
    assert.equal(await page.inputValue(edit), "");
    await page.fill(edit, "  느린 모델  ");
    const [updated] = await Promise.all([page.waitForRequest("**/api/update"), page.click("#saveLocal")]);
    assert.equal(updated.postDataJSON().patch.modelAlias, "느린 모델");
    await page.locator("#managedAccount").getByText("모델 호출명 느린 모델").waitFor();
    assert.equal(hub.get("desk").modelAlias, "느린 모델");
    await page.fill(edit, "   ");
    const [cleared] = await Promise.all([page.waitForRequest("**/api/update"), page.click("#saveLocal")]);
    assert.equal(cleared.postDataJSON().patch.modelAlias, "");
    await page
      .locator("#managedAccount")
      .getByText(/모델 호출명/)
      .waitFor({ state: "detached" });
    assert.ok(!hub.get("desk").modelAlias);
    assert.equal(await page.inputValue("#alias"), "개인 PC");
    assert.equal(await page.inputValue("#callId"), "desk");
    await page.click("#closeManager");
    await page.click("#manage-desk");
    assert.equal(await page.inputValue(edit), "");
  },
);

browserTest(
  "local effort follows model capabilities, persists per account, and resets to server default",
  async (t) => {
    const { page, hub } = await dashboard(t);
    const add = "#newLocal [name=effort]";
    const edit = "#editLocal [name=effort]";
    const options = (selector) => page.locator(selector + " option").allTextContents();
    const models = ["fast", "deep"];
    let modelDetails = [
      { id: "fast", efforts: ["low", "high"], defaultEffort: "low" },
      { id: "deep", efforts: ["low", "high", "xhigh", "max"], defaultEffort: "max" },
    ];
    await page.route("**/api/local/models", (route) => route.fulfill({ json: { models, modelDetails } }));
    await page.fill("#create [name=id]", "desk");
    await page.fill("#newLocal [name=baseUrl]", "http://localhost:8000/v1");
    await page.click("#newLocal button");
    await page.locator("#newLocal " + modelList).waitFor();
    await page.selectOption("#newLocal " + modelList, "fast");
    assert.deepEqual(await options(add), ["서버 기본값 (low)", "low", "high"]);
    await page.selectOption("#newLocal " + modelList, "deep");
    assert.deepEqual(await options(add), ["서버 기본값 (max)", "low", "high", "xhigh", "max"]);
    await page.selectOption(add, "xhigh");
    await page.click("#register");
    await page.locator("#accounts-local").getByText("추론 강도 xhigh").waitFor();
    assert.equal(hub.get("desk").effort, "xhigh");

    // A server can change its list while a model is registered. Keep the saved
    // value visible and editable without changing the model or running a probe.
    modelDetails = [{ id: "deep", efforts: ["low", "max"], defaultEffort: "max" }];
    await page.click("#manage-desk");
    await page
      .locator(edit + " option")
      .filter({ hasText: "xhigh (확인 필요)" })
      .waitFor({ state: "attached" });
    assert.equal(await page.inputValue(edit), "xhigh");
    assert.equal(await page.inputValue("#editLocal [name=model]"), "deep");
    assert.equal(hub.get("desk").status, "unchecked");
    await page.fill("#editLocal [name=model]", "fast");
    assert.equal(await page.inputValue(edit), "");
    await page.fill("#editLocal [name=model]", "deep");
    assert.equal(await page.inputValue(edit), "xhigh");
    await page.selectOption(edit, "low");
    await page.click("#saveLocal");
    await page.locator("#managedAccount").getByText("추론 강도 low").waitFor();
    assert.equal(hub.get("desk").effort, "low");
    assert.deepEqual(await options(edit), ["서버 기본값 (max)", "low", "max"]);
    await page.selectOption(edit, "");
    const [saved] = await Promise.all([page.waitForRequest("**/api/update"), page.click("#saveLocal")]);
    assert.equal(saved.postDataJSON().patch.effort, null);
    assert.match(saved.postDataJSON().expectedRegistration, /^[a-f0-9]{32}$/);
    await page.locator("#managedAccount").getByText("추론 강도 서버 기본값").waitFor();
    assert.equal(hub.get("desk").effort ?? null, null);
    await page.click("#closeManager");
    await page.click("#manage-desk");
    await page
      .locator(edit + " option")
      .filter({ hasText: "서버 기본값 (max)" })
      .waitFor({ state: "attached" });
    assert.equal(await page.inputValue(edit), "");
  },
);

browserTest("late model lists cannot replace manual edits or leak into non-local forms", async (t) => {
  const { page } = await dashboard(t);
  const url = "#newLocal [name=baseUrl]";
  const model = "#newLocal [name=model]";
  await page.fill(url, "http://localhost:8000/v1");
  const pending = Promise.withResolvers();
  await page.route("**/api/local/models", (route) => pending.resolve(route));
  await Promise.all([page.waitForRequest("**/api/local/models"), page.click("#newLocal button")]);
  const route = await pending.promise;
  assert.deepEqual(route.request().postDataJSON(), { baseUrl: "http://localhost:8000/v1" });
  await page.fill(url, "http://localhost:8001/v1");
  await page.fill(model, "manual");
  await route.fulfill({
    json: {
      models: ["stale"],
      modelDetails: [{ id: "manual", efforts: ["max"], defaultEffort: "max" }],
    },
  });
  await page.unroute("**/api/local/models");
  await page.route("**/api/local/models", (r) => r.fulfill({ status: 503, json: { error: "offline" } }));
  await page.click("#newLocal button");
  await page.locator("#newLocal .error").waitFor();
  assert.ok(await page.isHidden("#newLocal " + modelList));
  assert.equal(await page.inputValue(model), "manual");
  assert.deepEqual(await page.locator("#newLocal [name=effort] option").allTextContents(), [
    "서버 기본값",
    "none",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  await page.selectOption("#newLocal [name=effort]", "medium");
  await page.fill(url, "http://LOCALHOST:8001/v1/");
  assert.equal(await page.inputValue("#newLocal [name=effort]"), "medium");
  await page.fill(url, "http://localhost:8002/v1");
  assert.equal(await page.inputValue(model), "manual");
  assert.equal(await page.inputValue("#newLocal [name=effort]"), "");
  await page.fill(url, "http://localhost:8001/v1");
  assert.equal(await page.inputValue("#newLocal [name=effort]"), "medium");
  await page.fill("#newLocal [name=modelAlias]", "테스트");
  await page.selectOption("#provider", "codex");
  assert.equal(await page.inputValue("#mode"), "profile");
  assert.ok(await page.isEnabled("#mode"));
  assert.ok(await page.isHidden("#newLocal"));
  const data = await page.evaluate(() => Object.fromEntries(new FormData(document.getElementById("create"))));
  assert.ok(!("baseUrl" in data || "model" in data || "modelAlias" in data || "effort" in data));
});

browserTest("late summaries keep the latest local endpoint and its most recent probe", async (t) => {
  const { page, hub } = await dashboard(t);
  await page.click("#cancel");
  const oldUrl = "http://localhost:8000/v1";
  const newUrl = "http://localhost:8001/v1";
  hub.add({ id: "desk", provider: "local", mode: "local", baseUrl: oldUrl, model: "first" });
  hub.recordProbe("desk", "ready");
  await page.click("#reload");
  const row = page.locator("#accounts-local");
  await row.locator(".ready").waitFor();

  // Capture a real snapshot and deliver it only after a more recent render.
  async function holdSummary() {
    const pending = Promise.withResolvers();
    await page.route("**/api/summary", (r) => pending.resolve(r), { times: 1 });
    await Promise.all([page.waitForRequest("**/api/summary"), page.click("#reload")]);
    const route = await pending.promise;
    const response = await route.fetch();
    const [account] = (await response.json()).accounts;
    return {
      account,
      async release() {
        const previousRow = await row.elementHandle();
        await route.fulfill({ response });
        await previousRow.waitForElementState("hidden");
      },
    };
  }
  const beforeEdit = await holdSummary();
  await page.click("#manage-desk");
  await page.fill("#editLocal [name=baseUrl]", newUrl);
  await page.fill("#editLocal [name=model]", "second");
  await page.fill("#editLocal [name=modelAlias]", "새 모델");
  await page.selectOption("#editLocal [name=effort]", "high");
  const [edited] = await Promise.all([page.waitForResponse("**/api/update"), page.click("#saveLocal")]);
  assert.equal((await edited.json()).accounts[0].loginRevision, beforeEdit.account.loginRevision + 1);
  await page.locator("#managedAccount .unchecked").waitFor();
  await page.click("#closeManager");
  await beforeEdit.release();
  assert.equal(await row.locator(".accountName").textContent(), "second");
  assert.ok((await row.textContent()).includes(newUrl));
  assert.ok((await row.textContent()).includes("모델 호출명 새 모델"));
  assert.ok((await row.textContent()).includes("추론 강도 high"));
  assert.ok(await row.locator(".unchecked").isVisible());

  const beforeProbe = await holdSummary();
  hub.recordProbe("desk", "model-missing");
  await page.click("#reload");
  await row.locator(".model-missing").waitFor();
  await beforeProbe.release();
  assert.ok(await row.locator(".model-missing").isVisible());

  const beforeRename = await holdSummary();
  await page.click("#manage-desk");
  await page.fill("#editLocal [name=modelAlias]", "변경된 호출명");
  await page.click("#saveLocal");
  await page.locator("#managedAccount").getByText("모델 호출명 변경된 호출명").waitFor();
  await page.click("#closeManager");
  await beforeRename.release();
  assert.match(await row.textContent(), /모델 호출명 변경된 호출명/);
  assert.ok(await row.locator(".model-missing").isVisible());
});
