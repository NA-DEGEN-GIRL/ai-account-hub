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
    res.end(JSON.stringify({ data: [{ id: "test-a" }, { id: "test-b" }] }));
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
  await page.selectOption("#newLocal select", "test-b");
  await page.click("#register");
  await page.locator("#accounts-local").getByText("test-b", { exact: true }).waitFor();
  assert.equal(hub.get("desk").baseUrl, baseUrl);
  assert.equal(hub.get("desk").model, "test-b");
  assert.ok(!(await page.textContent("#accounts-local")).includes("CLI"));
  assert.equal(await page.locator("#serviceList [data-provider=local]").count(), 0);
  await page.click("#probe-desk");
  await page.locator("#accounts-local .ready").waitFor();
  await page.click("#manage-desk");
  assert.ok(await page.isHidden("#login"));
  assert.ok(await page.isHidden("#privateKeyForm"));
  assert.equal(await page.inputValue("#editLocal [name=model]"), "test-b");
  const changedUrl = baseUrl.replace("127.0.0.1", "localhost");
  await page.fill("#editLocal [name=baseUrl]", changedUrl);
  await page.click("#editLocal button");
  await page.selectOption("#editLocal select", "test-a");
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
  assert.deepEqual(requests, Array(4).fill("GET /v1/models"));
  await page.click("[data-provider=local] .configure");
  assert.equal(await page.inputValue("#service"), "local");
  assert.deepEqual(await page.locator("#purpose option").allTextContents(), ["대화"]);
  assert.equal(await page.locator("#order .orderRow").count(), 2);
  assert.doesNotMatch(await page.textContent("#billing"), /로그인|API 키/);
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
  await route.fulfill({ json: { models: ["stale"] } });
  await page.unroute("**/api/local/models");
  await page.route("**/api/local/models", (r) => r.fulfill({ status: 503, json: { error: "offline" } }));
  await page.click("#newLocal button");
  await page.locator("#newLocal .error").waitFor();
  assert.ok(await page.isHidden("#newLocal select"));
  assert.equal(await page.inputValue(model), "manual");
  await page.selectOption("#provider", "codex");
  assert.equal(await page.inputValue("#mode"), "profile");
  assert.ok(await page.isEnabled("#mode"));
  assert.ok(await page.isHidden("#newLocal"));
  const data = await page.evaluate(() => Object.fromEntries(new FormData(document.getElementById("create"))));
  assert.ok(!("baseUrl" in data || "model" in data));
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
  const [edited] = await Promise.all([page.waitForResponse("**/api/update"), page.click("#saveLocal")]);
  assert.equal((await edited.json()).accounts[0].loginRevision, beforeEdit.account.loginRevision + 1);
  await page.locator("#managedAccount .unchecked").waitFor();
  await page.click("#closeManager");
  await beforeEdit.release();
  assert.equal(await row.locator(".accountName").textContent(), "second");
  assert.ok((await row.textContent()).includes(newUrl));
  assert.ok(await row.locator(".unchecked").isVisible());

  const beforeProbe = await holdSummary();
  hub.recordProbe("desk", "model-missing");
  await page.click("#reload");
  await row.locator(".model-missing").waitFor();
  await beforeProbe.release();
  assert.ok(await row.locator(".model-missing").isVisible());
});
