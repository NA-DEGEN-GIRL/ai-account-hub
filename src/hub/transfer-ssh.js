import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { acquire } from "./locks.js";
import { isPrivateKeyRef } from "./private-keys.js";
import {
  inventory,
  preview,
  prepare,
  receive,
  prepareSettings,
  receiveSettings,
  finishPull,
  requestSchema,
  TransferError,
} from "./transfer.js";

const profile = z.object({
  host: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/),
  port: z.number().int().min(1024).max(65535),
});
export const messageSchema = profile.extend({ request: requestSchema }).strict();
const limit = 8 * 1024 * 1024;
// The service environment is fixed, but an account may be registered while
// another item is importing. Resolve only references still registered at
// each read, including the duplicate check inside the write transaction.
export function serviceKeyEnvironment(hub, entries) {
  const registered = hub.db.prepare("SELECT 1 FROM account WHERE mode='key' AND keyRef=?");
  return new Proxy(Object.create(null), {
    get(_, ref) {
      if (typeof ref !== "string" || !/^HUB_KEY_[A-Z0-9_]{1,72}$/.test(ref) || isPrivateKeyRef(ref)) return;
      if (!registered.get(ref)) return;
      return entries.find((entry) => entry.startsWith(ref + "="))?.slice(ref.length + 1);
    },
  });
}

export function sshArgs(input) {
  const { host, port } = profile.parse(input);
  // Invoke the same Node executable and release as the systemd service.
  // No client file names, credentials or user-entered commands reach a shell.
  const remote = [
    "set -eu",
    "unit=ai-account-hub.service",
    'systemctl --user start "$unit"',
    'pid=$(systemctl --user show "$unit" -p MainPID --value)',
    'case "$pid" in ""|0|*[!0-9]*) exit 1;; esac',
    'for i in 1 2 3 4 5 6 7 8 9 10; do ss -H -4 -lntp "sport = :' +
      port +
      '" | grep -F "127.0.0.1:' +
      port +
      ' " | grep -Fq "pid=$pid," && break; [ "$i" != 10 ] || exit 1; sleep .2; done',
    'cd "/proc/$pid/cwd"',
    "if [ ! -f ./bin/account-transfer.js ]; then echo HUB_UPDATE; exit 1; fi",
    'exec "/proc/$pid/exe" ./bin/account-transfer.js receive "$pid" settings-v1',
  ].join("; ");
  return [
    "-T",
    "-a",
    "-x",
    "-S",
    "none",
    ...[
      "IgnoreUnknown=ForkAfterAuthentication,StdinNull",
      "BatchMode=yes",
      "ForwardAgent=no",
      "StrictHostKeyChecking=yes",
      "UpdateHostKeys=no",
      "ClearAllForwardings=yes",
      "Tunnel=no",
      "PermitLocalCommand=no",
      "RemoteCommand=none",
      "ForkAfterAuthentication=no",
      "StdinNull=no",
      "ConnectTimeout=12",
      "ServerAliveInterval=15",
      "ServerAliveCountMax=2",
    ].flatMap((s) => ["-o", s]),
    host,
    remote,
  ];
}
export async function* frames(stream) {
  let chunks = [],
    size = 0;
  for await (let chunk of stream) {
    while (chunk.length) {
      const end = chunk.indexOf(10),
        part = end < 0 ? chunk : chunk.subarray(0, end);
      if ((size += part.length) > limit) throw new TransferError("ssh");
      chunks.push(part);
      if (end < 0) break;
      const line = Buffer.concat(chunks).toString("utf8").trim();
      if (line === "HUB_UPDATE") throw new TransferError("update");
      const message = JSON.parse(line);
      if (message?.error)
        throw new TransferError(
          ["busy", "changed", "update", "ssh", "names"].includes(message.error) ? message.error : "failed",
        );
      yield message;
      chunks = [];
      size = 0;
      chunk = chunk.subarray(end + 1);
    }
  }
  if (size) throw new TransferError("ssh");
}
export function send(stream, message) {
  const line = JSON.stringify(message) + "\n";
  if (Buffer.byteLength(line) > limit) throw new TransferError("ssh");
  return new Promise((resolve, reject) => stream.write(line, (e) => (e ? reject(e) : resolve())));
}
async function next(iterator) {
  const { value, done } = await iterator.next();
  if (done) throw new TransferError("ssh");
  return value;
}
export async function serveTransfer(
  hub,
  input,
  output,
  keyEnvironment = process.env,
  includeSettings = true,
) {
  const release = acquire(hub, "transfer:receive");
  if (!release) throw new TransferError("busy");
  try {
    const target = await inventory(hub, false, keyEnvironment, includeSettings);
    await send(output, target);
    // A suspended stream iterator keeps stdin in readable mode and can
    // hide a later SSH EOF from the disconnect listener. Release the
    // iterator without destroying the peer's still-open input pipe.
    const packets = frames(input.iterator({ destroyOnReturn: false }));
    const packet = await next(packets);
    await packets.return();
    if (packet.action === "close") return;
    // stdin remains open until the desktop has received its report. Without a
    // PTY a dead SSH connection can deliver only EOF, not a hangup signal.
    const disconnect = () => hub.stopping.abort();
    input.once("end", disconnect).once("close", disconnect).once("error", disconnect);
    output.once("close", disconnect).once("error", disconnect);
    try {
      if (input.readableEnded || input.destroyed || output.destroyed) disconnect();
      input.resume();
      const handle = packet.action === "settings" ? receiveSettings : receive;
      await send(output, await handle(hub, target, packet, keyEnvironment));
    } finally {
      for (const event of ["end", "close", "error"]) input.off(event, disconnect);
      for (const event of ["close", "error"]) output.off(event, disconnect);
    }
  } finally {
    release();
  }
}

const reportSchema = z.strictObject({
  results: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/),
        targetId: z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/),
        status: z.enum(["copied", "login", "failed", "busy", "duplicate"]),
      }),
    )
    .max(64),
  routes: z.number().int(),
  defaults: z.number().int(),
  skipped: z.number().int(),
});
export async function exchange(hub, message, input, output) {
  const { host, port, request } = messageSchema.parse(message);
  const remote = frames(input);
  // The remote can reject immediately. Do not start local identity probes
  // until it is ready, or they can outlive the one-shot helper's database.
  const target = await next(remote);
  const source = await inventory(hub, true, process.env, true);
  const destination = { host, port };
  if (request.action === "preview") {
    await send(output, { action: "close" });
    return preview(source, target, destination);
  }
  if (request.action === "settings") {
    const packet = await prepareSettings(hub, source, target, destination, request);
    await send(output, packet);
    const response = await next(remote);
    return request.direction === "push"
      ? reportSchema.parse(response)
      : finishPull(hub, source, target, request, response);
  }
  const packet = await prepare(hub, source, target, destination, request);
  await send(output, packet);
  return reportSchema.parse(await next(remote));
}

export async function runDesktop(hub, message) {
  const ssh = [path.join(process.env.SystemRoot, "System32"), process.env.ProgramFiles]
    .filter(Boolean)
    .map((root) => path.join(root, "OpenSSH", "ssh.exe"))
    .find(existsSync);
  if (!ssh) throw new TransferError("ssh");
  const child = spawn(ssh, sshArgs(message), {
    windowsHide: true,
    // OpenSSH may have user-configured SendEnv rules. Keep Hub variables
    // out of its environment even when copying one of the named accounts.
    env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^HUB_KEY_/i.test(name))),
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 220000,
  });
  child.stdin.on("error", () => {});
  const closed = new Promise((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  try {
    const result = await exchange(hub, message, child.stdout, child.stdin);
    child.stdin.end();
    if (!(await closed)) throw new TransferError("ssh");
    return result;
  } catch (e) {
    if (e instanceof TransferError) throw e;
    throw new TransferError("ssh");
  } finally {
    if (child.exitCode === null) child.kill();
  }
}
