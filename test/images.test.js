import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { Hub } from "../src/hub/store.js";
import { route } from "../src/hub/accounts.js";
import { current, withAccount } from "../src/hub/context.js";
import { lookupJob } from "../src/hub/jobs.js";
import { dispatch } from "../src/hub/dispatch.js";
import { generateImage } from "../src/hub/images.js";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGElEQVR4nGNgYPj/nzI8asCoAaMGDBMDADKm/hDlteSrAAAAAElFTkSuQmCC",
  "base64",
);
const response = () =>
  Response.json({ data: [{ b64_json: png.toString("base64") }], usage: { output_tokens: 19 } });
async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "hub-image-"));
  const h = new Hub(home);
  t.after(async () => {
    h.close();
    await fs.rm(home, { recursive: true, force: true });
    delete process.env.HUB_KEY_MOCK;
  });
  process.env.HUB_KEY_MOCK = "mock-only";
  h.add({ id: "api", mode: "key", keyRef: "HUB_KEY_MOCK", provider: "codex" });
  h.add({ id: "sub", provider: "codex" });
  h.setRoute({ provider: "codex", purpose: "image", order: ["api", "sub"] });
  return h;
}
const options = { prompt: "A ceramic cup", idempotencyKey: "cup-v1" };
const plan = { provider: "codex", purpose: "image", check: async () => "ready" };
function mockNative(thread = "12345678-1234-1234-1234-123456789abc") {
  return async (cmd, args, opts) => {
    assert.equal(cmd, "codex");
    assert.ok(args.includes("image_generation"));
    assert.ok(args.includes('cli_auth_credentials_store="file"'));
    opts.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: thread }));
    const dir = path.join(current().env.CODEX_HOME, "generated_images", thread);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "exec-example.png"), png);
    return { code: 0 };
  };
}
test("401 or 429 enables API to Codex fallback once, then replays without any account", async (t) => {
  const h = await setup(t);
  let requests = 0;
  const generate = () =>
    generateImage(options, false, {
      fetch: async (url, { body, headers, redirect }) => {
        assert.equal(url, "https://api.openai.com/v1/images/generations");
        assert.equal(redirect, "error");
        assert.equal(headers.Authorization, "Bearer mock-only");
        assert.equal(JSON.parse(body).n, 1);
        requests++;
        return new Response("quota", { status: 429 });
      },
      run: mockNative(),
    });
  const r = await route(h, plan, generate);
  assert.equal(r.status, "completed");
  assert.equal(r.accountId, "sub");
  assert.equal(r.source, "codex.image_generation");
  assert.equal(requests, 1);
  assert.deepEqual(await fs.readFile(r.imagePath), png);
  assert.ok(!JSON.stringify(r).includes("mock-only"));
  assert.equal(lookupJob(h, "image", { nonce: r.nonce }).imagePath, r.imagePath);
  for (const id of ["sub", "api"]) h.update(id, { enabled: false });
  const reused = await dispatch(h, "image_generate", options, {}, () => assert.fail());
  assert.equal(reused.reused, true);
  assert.equal(reused.nonce, r.nonce);
  await assert.rejects(
    dispatch(h, "image_generate", { ...options, account: "api" }, {}, () => assert.fail()),
    /different account/,
  );
});
test("an uncertain transport, 5xx and a corrupt response are terminal and never cross accounts", async (t) => {
  const h = await setup(t);
  let count = 0;
  for (const send of [
    () => {
      throw Error("connection dropped");
    },
    () => new Response("", { status: 503 }),
    () => Response.json({ data: [{ b64_json: "bad" }] }),
  ]) {
    const o = { ...options, idempotencyKey: "unknown-" + count };
    const run = () =>
      generateImage(o, false, {
        fetch: async () => {
          count++;
          return send();
        },
        run: () => assert.fail(),
      });
    const first = await route(h, plan, run);
    assert.equal(first.status, "unknown");
    assert.equal((await route(h, plan, run)).nonce, first.nonce);
  }
  assert.equal(count, 3);
});
test("simultaneous identical requests claim once, different prompts conflict", async (t) => {
  const h = await setup(t);
  await withAccount(h, h.get("api"), async () => {
    let release, started;
    const wait = new Promise((r) => (release = r)),
      ready = new Promise((r) => (started = r));
    let submitted = 0;
    const once = () =>
      generateImage(options, false, {
        fetch: async () => {
          submitted++;
          started();
          await wait;
          return response();
        },
      });
    const first = once();
    await ready;
    const second = await once();
    assert.equal(second.status, "running");
    assert.equal(second.reused, true);
    await assert.rejects(generateImage({ ...options, prompt: "new prompt" }), /different inputs/);
    release();
    assert.equal((await first).nonce, second.nonce);
    assert.equal(submitted, 1);
  });
});
test("multipart edits preserve reference order, quality and format without leaking filenames", async (t) => {
  const h = await setup(t);
  const inputs = [path.join(h.home, "private-name-a.png"), path.join(h.home, "b.png")];
  await Promise.all(inputs.map((f) => fs.writeFile(f, png)));
  const opts = { ...options, images: inputs, quality: "medium" };
  const r = await withAccount(h, h.get("api"), () =>
    generateImage(opts, true, {
      fetch: async (url, { body }) => {
        assert.ok(url.endsWith("/images/edits"));
        assert.equal(body.get("quality"), "medium");
        assert.deepEqual(
          body.getAll("image[]").map((f) => f.name),
          ["reference-1.png", "reference-2.png"],
        );
        assert.equal(body.get("output_format"), "png");
        return response();
      },
    }),
  );
  assert.equal(r.source, "openai.images");
  assert.equal(r.usage.output_tokens, 19);
  assert.equal(r.width, 16);
  assert.equal(r.height, 16);
  await withAccount(h, h.get("sub"), () =>
    assert.rejects(generateImage({ ...opts, format: "jpeg" }, true), /requires/),
  );
});
test("OAuth edits stage references in order, remove copies and never trust an agent-reported path", async (t) => {
  const h = await setup(t);
  const p = path.join(h.home, "image.png");
  await fs.writeFile(p, png);
  let stage;
  const fake = mockNative();
  await withAccount(h, h.get("sub"), async () => {
    const r = await generateImage({ ...options, images: [p] }, true, {
      run: async (cmd, args, o) => {
        stage = args[args.indexOf("--image") + 1];
        assert.deepEqual(args.slice(-2), ["--", "-"]);
        assert.notEqual(stage, p);
        assert.deepEqual(await fs.readFile(stage), png);
        return fake(cmd, args, o);
      },
    });
    await assert.rejects(fs.access(stage));
    assert.equal(r.status, "completed");
    const liar = await generateImage({ ...options, idempotencyKey: "liar" }, false, {
      run: async (cmd, args, o) => {
        o.onStdoutLine(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: p } }));
        return { code: 0 };
      },
    });
    assert.equal(liar.status, "unknown");
    assert.equal(liar.imagePath, undefined);
  });
});

test("paid native output survives CLI failure and status can recover a PNG delivered after timeout", async (t) => {
  const h = await setup(t);
  const { imageStatus, inlineImage } = await import("../src/hub/images.js");
  await withAccount(h, h.get("sub"), async () => {
    const late = await generateImage(options, false, {
      run: async (...args) => {
        await mockNative()(...args);
        return { code: 1 };
      },
    });
    assert.equal(late.status, "completed");
    const thread = "ac52e19e-62a4-4b6a-97d0-5c1a888382ed";
    const r = await generateImage({ ...options, idempotencyKey: "late" }, false, {
      run: async (cmd, args, o) => {
        assert.ok(args.includes("--ignore-user-config"));
        o.onStdoutLine(JSON.stringify({ type: "thread.started", thread_id: thread }));
        throw Error("lost connection");
      },
    });
    assert.equal(r.status, "unknown");
    const dir = path.join(current().env.CODEX_HOME, "generated_images", thread);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "exec-result.png"), png);
    const recovered = await imageStatus(h, { idempotencyKey: "late" });
    assert.equal(recovered.recovered, true);
    assert.equal(recovered.status, "completed");
    assert.equal((await inlineImage(h, recovered)).data, png.toString("base64"));
    await fs.writeFile(recovered.imagePath, Buffer.from("tampered"));
    assert.equal((await imageStatus(h, { nonce: r.nonce })).status, "unknown");
  });
});
test("a policy refusal never falls back, leaks no provider response and cannot become unknown", async (t) => {
  const h = await setup(t);
  const r = await route(h, plan, () =>
    generateImage(options, false, {
      fetch: async () =>
        Response.json(
          { error: { code: "moderation_blocked", message: "sensitive service text" } },
          { status: 400 },
        ),
      run: () => assert.fail(),
    }),
  );
  assert.equal(r.status, "failed");
  assert.match(r.error, /moderation_blocked/);
  assert.doesNotMatch(r.error, /sensitive/);
});
test("status reconciles interrupted local publication without submitting again", async (t) => {
  const h = await setup(t);
  const { imageStatus } = await import("../src/hub/images.js");
  const r = await withAccount(h, h.get("api"), () =>
    generateImage(options, false, { fetch: async () => response() }),
  );
  await fs.rename(r.imagePath, path.join(path.dirname(r.imagePath), "image.pending"));
  h.db.prepare("UPDATE job SET state='unknown',result=NULL WHERE nonce=?").run(r.nonce);
  const next = await imageStatus(h, { nonce: r.nonce });
  assert.equal(next.status, "completed");
  assert.equal(next.recovered, true);
  assert.equal(next.sha256, r.sha256);
});

test("verified model-access refusal can fall through but an unspecified 403 cannot", async (t) => {
  const h = await setup(t);
  for (const [key, code, expected] of [
    ["allow", "model_not_found", "completed"],
    ["block", "unrecognized", "failed"],
  ]) {
    const result = await route(h, plan, () =>
      generateImage({ ...options, idempotencyKey: key }, false, {
        fetch: async () => Response.json({ error: { code } }, { status: 403 }),
        run: expected === "completed" ? mockNative() : () => assert.fail("must not fall back"),
      }),
    );
    assert.equal(result.status, expected);
    assert.equal(result.accountId, expected === "completed" ? "sub" : "api");
  }
});

test("only pre-connection errors and explicit billing rejection allow image fallback", async (t) => {
  const h = await setup(t);
  const attempts = [
    ["ENOTFOUND", {}],
    ["EAI_AGAIN", {}],
    ["ECONNREFUSED", {}],
    ["ETIMEDOUT", { syscall: "connect" }],
    ["UND_ERR_CONNECT_TIMEOUT", {}],
    ["billing_hard_limit_reached", {}],
  ];
  for (const [code, fields] of attempts) {
    const input = { ...options, idempotencyKey: code };
    const result = await route(h, plan, () =>
      generateImage(input, false, {
        fetch: async () => {
          if (code === "billing_hard_limit_reached")
            return Response.json({ error: { code } }, { status: 400 });
          throw new TypeError("sensitive network detail", { cause: { code, ...fields } });
        },
        run: mockNative(),
      }),
    );
    assert.equal(result.status, "completed");
    assert.equal(result.accountId, "sub");
    const rejected = h.db
      .prepare("SELECT result FROM job WHERE state='rejected' ORDER BY rowid DESC LIMIT 1")
      .get();
    assert.equal(JSON.parse(rejected.result).code, code);
    assert.doesNotMatch(rejected.result, /sensitive/);
  }
  for (const code of ["ECONNRESET", "ETIMEDOUT", "UND_ERR_HEADERS_TIMEOUT"]) {
    const result = await withAccount(h, h.get("api"), () =>
      generateImage({ ...options, idempotencyKey: code + "-unknown" }, false, {
        fetch: async () => {
          throw new TypeError("unconfirmed", { cause: { code } });
        },
      }),
    );
    assert.equal(result.status, "unknown");
  }
});
