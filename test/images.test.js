import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { PNG } from "pngjs";
import { Hub } from "../src/hub/store.js";
import { route } from "../src/hub/accounts.js";
import { current, withAccount } from "../src/hub/context.js";
import { digest, fingerprint, lookupJob } from "../src/hub/jobs.js";
import { dispatch } from "../src/hub/dispatch.js";
import { generateImage, imageSchema, imageStatus, prepareImage } from "../src/hub/images.js";
import { checkTransparency } from "../src/hub/image-alpha.js";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGElEQVR4nGNgYPj/nzI8asCoAaMGDBMDADKm/hDlteSrAAAAAElFTkSuQmCC",
  "base64",
);
const response = () =>
  Response.json({
    data: [{ b64_json: png.toString("base64") }],
    usage: { output_tokens: 19 },
  });
function alphaPng(width = 16, height = 16, offset = 3) {
  const data = Buffer.alloc(width * height * 4, 255);
  data[offset] = 0;
  return PNG.sync.write({ width, height, data });
}
async function fixtures(h) {
  const files = ["private-name.png", "private-detail.png", "private-mask.png"].map((name) =>
    path.join(h.exchange, name),
  );
  await Promise.all([png, alphaPng(), alphaPng(16, 16, 7)].map((data, i) => fs.writeFile(files[i], data)));
  return files;
}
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
const plan = {
  provider: "codex",
  purpose: "image",
  check: async () => "ready",
};
test("plain requests retain earlier fingerprints and validate custom size boundaries", async (t) => {
  const h = await setup(t);
  const [target] = await fixtures(h);
  for (const edit of [false, true]) {
    const expected = fingerprint({
      edit,
      prompt: options.prompt,
      size: "auto",
      quality: "auto",
      format: "png",
      images: edit ? [digest(png)] : [],
    });
    for (const background of [undefined, "auto"]) {
      const input = {
        ...options,
        background,
        ...(edit ? { images: [target] } : {}),
      };
      assert.equal((await prepareImage(input, edit)).hash, expected);
      assert.notEqual((await prepareImage({ ...input, background: "opaque" }, edit)).hash, expected);
    }
  }
  for (const size of ["auto", "1024x640", "3840x2160", "2160x3840", "3072x1024", "2048x2048"])
    assert.equal(imageSchema.size.safeParse(size).success, true, size);
  for (const size of [
    "1024x624",
    "3840x2176",
    "3856x2048",
    "3104x1024",
    "1535x1024",
    "0x1024",
    "1024x1024\n",
  ])
    assert.equal(imageSchema.size.safeParse(size).success, false, size);
});
test("API reference-only generation uses ordered private multipart inputs without changing edit semantics", async (t) => {
  const h = await setup(t);
  const [a, b] = await fixtures(h);
  const request = {
    ...options,
    referenceImages: [b, a],
    background: "transparent",
    model: "gpt-image-2.6-sunburst",
    size: "3840x2160",
    quality: "max",
  };
  let attempts = 0;
  const result = await withAccount(h, h.get("api"), () =>
    generateImage(request, false, {
      fetch: async (url, { body }) => {
        attempts++;
        assert.match(url, /\/images\/edits$/);
        assert.match(body.get("prompt"), /ordered references only.*no edit target/i);
        assert.ok(body.get("prompt").endsWith(options.prompt));
        assert.equal(body.get("quality"), "max");
        assert.equal(body.get("background"), "transparent");
        assert.equal(body.get("size"), "3840x2160");
        assert.equal(body.has("mask"), false);
        assert.equal(body.has("input_fidelity"), false);
        const refs = body.getAll("image[]");
        assert.deepEqual(
          refs.map((x) => x.name),
          ["reference-1.png", "reference-2.png"],
        );
        assert.deepEqual(Buffer.from(await refs[0].arrayBuffer()), alphaPng());
        assert.deepEqual(Buffer.from(await refs[1].arrayBuffer()), png);
        return Response.json({
          data: [{ b64_json: alphaPng().toString("base64") }],
        });
      },
    }),
  );
  assert.equal(result.status, "completed");
  assert.equal(result.transparency, "verified");
  assert.equal(result.requestedBackground, "transparent");
  assert.deepEqual(result.referenceHashes, [digest(alphaPng()), digest(png)]);
  assert.doesNotMatch(JSON.stringify(result), /private-detail|private-name/);
  const replay = (changes) =>
    dispatch(h, "image_generate", { ...request, ...changes }, {}, () => assert.fail());
  assert.equal((await replay({})).reused, true);
  await assert.rejects(replay({ referenceImages: [a, b] }), /different inputs/);
  await assert.rejects(replay({ background: "opaque" }), /different inputs/);
  assert.equal(attempts, 1);
});
test("masked edits preserve the first target, upload mask separately and recover its proof", async (t) => {
  const h = await setup(t);
  const [a, b, mask] = await fixtures(h);
  const request = {
    ...options,
    images: [a, b],
    mask,
    background: "transparent",
    quality: "xhigh",
    model: "gpt-image-2.5-flare-2026-09-08",
  };
  const result = await withAccount(h, h.get("api"), () =>
    generateImage(request, true, {
      fetch: async (url, { body }) => {
        assert.match(url, /\/images\/edits$/);
        assert.equal(body.get("prompt"), options.prompt);
        assert.equal(body.get("quality"), "xhigh");
        assert.equal(body.getAll("image[]").length, 2);
        assert.deepEqual(Buffer.from(await body.get("image[]").arrayBuffer()), png);
        assert.equal(body.get("mask").name, "mask.png");
        assert.deepEqual(Buffer.from(await body.get("mask").arrayBuffer()), alphaPng(16, 16, 7));
        return response();
      },
    }),
  );
  assert.equal(result.status, "completed");
  assert.equal(result.transparency, "opaque");
  assert.match(result.warning, /No transparent pixels/);
  assert.equal(result.maskHash, digest(alphaPng(16, 16, 7)));
  h.db.prepare("UPDATE job SET state='unknown',result=NULL WHERE nonce=?").run(result.nonce);
  const recovered = await imageStatus(h, { nonce: result.nonce });
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.maskHash, result.maskHash);
  assert.equal(recovered.transparency, "opaque");
  await fs.writeFile(mask, alphaPng());
  await assert.rejects(
    dispatch(h, "image_edit", request, {}, () => assert.fail()),
    /different inputs/,
  );
});
test("unsupported features, malformed masks and incompatible transparency never reach submission", async (t) => {
  const h = await setup(t);
  const [a, b, mask] = await fixtures(h);
  let submitted = 0;
  const attempt = (id, optionsOverride, edit = false) =>
    withAccount(h, h.get(id), () =>
      generateImage({ ...options, ...optionsOverride }, edit, {
        fetch: () => submitted++,
        run: () => submitted++,
      }),
    );
  for (const override of [{ size: "2048x2048" }, { quality: "xhigh" }, { quality: "max" }])
    await assert.rejects(attempt("sub", override), /API key/);
  await assert.rejects(attempt("sub", { images: [a], mask }, true), /API key/);
  for (const override of [{ quality: "max" }, { background: "transparent" }]) {
    await assert.rejects(attempt("api", { ...override, model: "gpt-image-2" }), /2.5 or 2.6/);
    await assert.rejects(attempt("api", { ...override, imageApiModel: "gpt-image-2" }), /2.5 or 2.6/);
  }
  await assert.rejects(attempt("api", { background: "transparent", format: "jpeg" }), /PNG or WebP/);
  await assert.rejects(attempt("api", { referenceImages: [a], prompt: "x".repeat(32000) }), /Shorten/);
  await assert.rejects(attempt("api", { referenceImages: Array(17).fill(a) }));
  await assert.rejects(attempt("api", { images: [a], referenceImages: [b] }, true), /generation/);
  await assert.rejects(attempt("api", { referenceImages: [a], mask }), /editing/);
  const wrongColor = PNG.sync.write(
    { width: 16, height: 16, data: Buffer.alloc(16 * 16 * 4) },
    { colorType: 2 },
  );
  const interlaced = alphaPng();
  interlaced[28] = 1;
  const corrupt = alphaPng();
  corrupt[corrupt.length - 13] ^= 1;
  const duplicate = Buffer.concat([png.subarray(0, 33), alphaPng().subarray(8)]);
  for (const [data, error] of [
    [wrongColor, /alpha channel/],
    [png, /fully transparent/],
    [alphaPng(2, 2), /dimensions/],
    [interlaced, /non-interlaced/],
    [corrupt, /Invalid mask/],
    [duplicate, /Invalid mask/],
  ]) {
    await fs.writeFile(mask, data);
    await assert.rejects(attempt("api", { images: [a, b], mask }, true), error);
  }
  assert.equal(submitted, 0);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM job").get().n, 0);
  assert.equal(checkTransparency(png, { format: "webp" }).transparency, "unverified");
  assert.equal(
    checkTransparency(interlaced, { format: "png", width: 16, height: 16 }).transparency,
    "unverified",
  );
});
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
test("OAuth uses ordered reference-only attachments, requests genuine alpha and reports opaque output", async (t) => {
  const h = await setup(t);
  const [a, b] = await fixtures(h);
  const request = {
    ...options,
    referenceImages: [b, a],
    background: "transparent",
    imageApiModel: "gpt-image-2",
  };
  const native = mockNative();
  let stage,
    attempts = 0;
  const result = await route(h, plan, () =>
    generateImage(request, false, {
      fetch: () => {
        attempts++;
        throw Error("unsupported transparent API");
      },
      run: async (cmd, args, o) => {
        stage = args.flatMap((x, i) => (x === "--image" ? [args[i + 1]] : []));
        assert.equal(stage.length, 2);
        assert.deepEqual(await fs.readFile(stage[0]), alphaPng());
        assert.deepEqual(await fs.readFile(stage[1]), png);
        assert.match(o.input, /ordered references only.*no edit target/i);
        assert.match(o.input, /transparent background with an alpha channel/);
        assert.doesNotMatch(o.input, /private-name|private-detail/);
        return native(cmd, args, o);
      },
    }),
  );
  assert.equal(attempts, 0);
  assert.equal(result.status, "completed");
  assert.equal(result.accountId, "sub");
  assert.equal(result.transparency, "opaque");
  assert.match(result.warning, /No transparent pixels/);
  for (const file of stage) await assert.rejects(fs.access(file));
});
test("JSON API generation handles transparent WebP and preserves supported GPT Image 2 settings", async (t) => {
  const h = await setup(t);
  await withAccount(h, h.get("api"), async () => {
    for (const request of [
      {
        model: "gpt-image-2",
        background: "opaque",
        quality: "medium",
        size: "2048x1152",
      },
      {
        model: "gpt-image-2.5-sunburst",
        background: "transparent",
        format: "webp",
        quality: "max",
      },
    ]) {
      const result = await generateImage({ ...options, ...request, idempotencyKey: request.model }, false, {
        fetch: async (url, { body }) => {
          assert.match(url, /\/generations$/);
          const payload = JSON.parse(body);
          assert.equal(payload.prompt, options.prompt);
          assert.equal(payload.background, request.background);
          assert.equal(payload.output_format, request.format ?? "png");
          assert.equal(payload.quality, request.quality);
          assert.equal(payload.size, request.size);
          assert.equal(payload.model, request.model);
          return response();
        },
      });
      assert.equal(result.status, "completed");
      if (request.format === "webp") assert.match(result.warning, /returned format differs/);
    }
  });
});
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
        o.onStdoutLine(
          JSON.stringify({
            type: "item.completed",
            item: { type: "agent_message", text: p },
          }),
        );
        return { code: 0 };
      },
    });
    assert.equal(liar.status, "unknown");
    assert.equal(liar.imagePath, undefined);
  });
});

test("16-bit PNG alpha keeps its full range when checking transparency", () => {
  const info = { format: "png", width: 2, height: 1 };
  for (const [alpha, expected] of [
    [65535, "opaque"],
    [65534, "verified"],
    [0, "verified"],
  ]) {
    const pixels = new Uint16Array(8).fill(65535);
    pixels[3] = alpha;
    const data = PNG.sync.write({ ...info, data: Buffer.from(pixels.buffer) }, { bitDepth: 16 });
    const decoded = PNG.sync.read(data, { skipRescale: true });
    assert.ok(decoded.data instanceof Uint16Array);
    assert.equal(decoded.data[3], alpha);
    assert.equal(checkTransparency(data, info).transparency, expected);
  }
});
test("OAuth collaboration calls block publication and later recovery even with a valid PNG", async (t) => {
  const h = await setup(t);
  h.setRoute({ provider: "codex", purpose: "image", order: ["sub", "api"] });
  let requests = 0;
  for (const type of ["item.started", "item.completed"]) {
    const result = await route(h, plan, () =>
      generateImage({ ...options, idempotencyKey: type }, false, {
        run: async (cmd, args, o) => {
          await mockNative()(cmd, args, o);
          o.onStdoutLine(JSON.stringify({ type, item: { type: "collab_tool_call" } }));
          return { code: 0 };
        },
        fetch: async () => {
          requests++;
          return response();
        },
      }),
    );
    assert.equal(result.status, "unknown");
    assert.equal(result.imagePath, undefined);
    const status = await imageStatus(h, { nonce: result.nonce });
    assert.equal(status.status, "unknown");
    assert.match(status.warning, /Unexpected tool call/);
    assert.equal(status.imagePath, undefined);
  }
  assert.equal(requests, 0);
});
test("a started Codex image thread retains diagnostics and never falls back without verified output", async (t) => {
  const h = await setup(t);
  h.setRoute({ provider: "codex", purpose: "image", order: ["sub", "api"] });
  let paid = 0;
  for (const [key, fail, expected] of [
    ["failed", () => ({ code: 1, stderr: "sensitive failure" }), /Codex native tool run failed/],
    [
      "timeout",
      () => {
        throw Object.assign(Error("sensitive timeout"), {
          details: { timedOut: true },
        });
      },
      /Codex stopped before completion/,
    ],
    [
      "late-flag",
      () => {
        throw Object.assign(Error("sensitive message"), {
          details: { notSubmitted: true },
        });
      },
      /no verifiable image/,
    ],
    ["missing", () => ({ code: 0 }), /no verifiable image/],
  ]) {
    const input = { ...options, idempotencyKey: key };
    let runs = 0;
    const invoke = () =>
      route(h, plan, () =>
        generateImage(input, false, {
          run: async (cmd, args, o) => {
            runs++;
            o.onStdoutLine(
              JSON.stringify({
                type: "thread.started",
                thread_id: "12345678-1234-1234-1234-123456789abc",
              }),
            );
            return fail();
          },
          fetch: async () => {
            paid++;
            return response();
          },
        }),
      );
    const result = await invoke();
    assert.equal(result.status, "unknown");
    assert.equal(result.accountId, "sub");
    assert.match(result.error, expected);
    assert.match(result.error, /image_status/);
    assert.doesNotMatch(result.error, /ENOENT|sensitive|generated_images/);
    const status = await imageStatus(h, { nonce: result.nonce });
    assert.equal(status.error, result.error);
    assert.equal((await invoke()).nonce, result.nonce);
    assert.equal(runs, 1);
  }
  assert.equal(paid, 0);
});
test("a proven CLI startup failure before any output still permits configured fallback", async (t) => {
  const h = await setup(t);
  h.setRoute({ provider: "codex", purpose: "image", order: ["sub", "api"] });
  let requests = 0;
  const result = await route(h, plan, () =>
    generateImage(options, false, {
      run: async () => {
        throw Object.assign(Error("not started"), {
          details: { notSubmitted: true },
        });
      },
      fetch: async () => {
        requests++;
        return response();
      },
    }),
  );
  assert.equal(result.status, "completed");
  assert.equal(result.accountId, "api");
  assert.equal(requests, 1);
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
    const pending = path.join(h.state, "images", r.nonce, "image.pending");
    await fs.writeFile(pending, Buffer.from("unrelated"));
    assert.equal((await imageStatus(h, { nonce: r.nonce })).status, "unknown");
    assert.equal(await fs.readFile(pending, "utf8"), "unrelated");
    await fs.writeFile(pending, png.subarray(0, 9));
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
          {
            error: {
              code: "moderation_blocked",
              message: "sensitive service text",
            },
          },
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
          throw new TypeError("sensitive network detail", {
            cause: { code, ...fields },
          });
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
