import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Hub } from "../src/hub/store.js";

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hub-names-"));
  const connections = [];
  t.after(() => {
    for (const hub of connections) hub.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const open = () => {
    const hub = new Hub(home);
    connections.push(hub);
    return hub;
  };
  return { hub: open(), open };
}
const alias = (hub, id) => hub.db.prepare("SELECT alias FROM account_alias WHERE accountId=?").get(id)?.alias;

test("call IDs survive reopening and renaming back without changing the account or its routes", (t) => {
  const { hub, open } = setup(t);
  const a = hub.add({ id: "a", provider: "codex", alias: "  업무용  " });
  const b = hub.add({ id: "b", provider: "codex" });
  const route = hub.setRoute({ provider: "codex", purpose: "image", order: ["b", "a"] });
  hub.event("a", "image", "ok");
  hub.db.prepare("INSERT INTO pin VALUES('codex','session','a')").run();
  assert.equal(alias(hub, "a"), "업무용");
  assert.equal(hub.callId("a"), "a");
  hub.setNames("a", { callId: "work", alias: "회사" });
  hub.setNames("a", { callId: "work-2" });
  const other = open();
  assert.deepEqual(other.callIds(), new Map([["a", "work-2"]]));
  assert.equal(alias(other, "a"), "회사");
  for (const id of ["a", "work", "work-2"]) assert.equal(other.resolveId(id), "a");
  assert.equal(other.resolveId("unknown"), "unknown");
  assert.throws(() => other.get("work"), /Unknown account/);
  assert.deepEqual(other.list(), [a, b]);
  assert.deepEqual(other.routes(), [route]);
  assert.deepEqual(other.candidates("codex", "image"), [b, a]);
  assert.deepEqual(
    other.snapshot().accounts.map((row) => row.id),
    ["a", "b"],
  );
  assert.equal(other.snapshot().recent[0].accountId, "a");
  assert.equal(other.db.prepare("SELECT accountId FROM pin").get().accountId, "a");
  assert.deepEqual(fs.readdirSync(other.profiles).sort(), ["a", "b"]);
  other.setNames("a", { callId: "work" });
  assert.equal(hub.callId("a"), "work");
  other.setNames("a", { callId: "a" });
  assert.equal(hub.callId("a"), "a");
  assert.equal(hub.callIds().size, 0);
  for (const id of ["work", "work-2"]) assert.equal(hub.resolveId(id), "a");
});

test("canonical, current and historical call IDs stay reserved across providers and connections", (t) => {
  const { hub, open } = setup(t);
  const other = open();
  hub.add({ id: "a", provider: "claude" });
  other.add({ id: "b", provider: "codex", alias: "유지" });
  other.setNames("b", { callId: "my-b" });
  hub.setNames("a", { callId: "old" });
  hub.setNames("a", { callId: "current" });
  for (const id of ["a", "old", "current"]) {
    assert.throws(() => other.add({ id, provider: "grok", alias: "실패" }), /^Error: Account name/);
    assert.throws(() => other.setNames("b", { callId: id, alias: "실패" }), /^Error: Account name/);
    assert.equal(hub.callId("b"), "my-b");
    assert.equal(alias(hub, "b"), "유지");
    assert.equal(other.resolveId(id), "a");
  }
  assert.equal(hub.list().length, 2);
  assert.deepEqual(fs.readdirSync(hub.profiles).sort(), ["a", "b"]);
});

test("editing from a stale tab cannot overwrite a newer call ID or display name", (t) => {
  const { hub, open } = setup(t);
  const other = open();
  hub.add({ id: "a", provider: "codex" });
  other.setNames("a", { callId: "work", alias: "업무", expectedCallId: "a", expectedAlias: "" });
  for (const stale of [{ expectedAlias: "" }, { expectedCallId: "a" }]) {
    assert.throws(
      () => hub.setNames("a", { callId: "stale", alias: "오래된 이름", ...stale }),
      /^Error: Account names changed/,
    );
    assert.equal(hub.resolveId("stale"), "stale");
    assert.equal(other.callId("a"), "work");
    assert.equal(alias(other, "a"), "업무");
  }
  hub.setAlias("a", "  ");
  assert.equal(alias(other, "a"), undefined);
  assert.equal(other.callId("a"), "work");
});

test("strict names and atomic registration guard both the alias and account", (t) => {
  const { hub } = setup(t);
  const account = { id: "a", provider: "muse" };
  hub.add({ ...account, alias: "가".repeat(50) });
  for (const name of ["nul", "aux", "X", "a/b", "호출", "a".repeat(49), ""]) {
    assert.throws(() => hub.resolveId(name));
    assert.throws(() => hub.setNames("a", { callId: name, alias: "실패" }));
  }
  for (const invalid of [
    { alias: "가".repeat(51) },
    { alias: "a\u202eb" },
    { alias: "a\nb" },
    { extra: 1 },
  ]) {
    assert.throws(() => hub.add({ ...account, id: "other", ...invalid }));
    assert.throws(() => hub.setNames("a", { callId: "changed", ...invalid }));
  }
  assert.throws(() => hub.add({ ...account, id: "other", callId: "extra" }));
  assert.throws(() => hub.setAlias("a", undefined));
  assert.equal(alias(hub, "a"), "가".repeat(50));
  assert.equal(hub.callId("a"), "a");
  assert.equal(fs.existsSync(path.join(hub.profiles, "other")), false);
  fs.writeFileSync(path.join(hub.profiles, "other"), "occupied");
  assert.throws(() => hub.add({ ...account, id: "other", alias: "원자적 등록" }));
  assert.throws(() => hub.get("other"), /Unknown account/);
  assert.equal(alias(hub, "other"), undefined);
});
