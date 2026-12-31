import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { cliProviders as providers, purposes, supports } from "./store.js";
import { readDefaults } from "./model-defaults.js";
import { copyDefaults } from "./transfer-settings.js";
import { fingerprint } from "./transfer-login.js";

// Existing-account transfers carry identity fingerprints and settings only.
// No account creation, deletion, authentication, renaming or enabling is possible here.
const provider = z.enum(providers);
const unique = (xs) => new Set(xs).size === xs.length;
export const digest = z.string().regex(/^[a-f0-9]{64}$/);
const selection = {
  action: z.literal("settings"),
  direction: z.enum(["push", "pull"]),
  providers: z.array(provider).min(1).max(providers.length).refine(unique),
  routes: z.boolean(),
  defaults: z.boolean(),
};
const hasSelection = (s) => s.routes || s.defaults;
export const settingsRequest = z.strictObject({ ...selection, stamp: digest }).refine(hasSelection);
const route = z
  .strictObject({
    purpose: z.enum(purposes),
    mode: z.enum(["auto", "manual"]),
    order: z.array(digest).refine(unique),
  })
  .refine((r) => r.mode === "auto" || r.order.length <= 128);
const group = z.strictObject({
  provider,
  identities: z.array(digest).min(1).refine(unique),
  routes: z
    .array(route)
    .max(purposes.length)
    .refine((rows) => unique(rows.map((r) => r.purpose))),
  defaults: z.record(z.string(), z.unknown()),
});
export const bundles = z
  .array(group)
  .min(1)
  .max(providers.length)
  .refine((rows) => unique(rows.map((r) => r.provider)));
export const settingsPacket = z
  .strictObject({
    ...selection,
    revision: digest,
    data: bundles.optional(),
  })
  .refine((s) => hasSelection(s) && (s.direction === "push") === !!s.data);
export const summaries = z
  .array(
    z.strictObject({
      provider,
      routes: z.number().int().min(0).max(purposes.length),
      defaults: z
        .number()
        .int()
        .min(0)
        .max(purposes.length + 1),
      paid: z.boolean(),
    }),
  )
  .max(providers.length)
  .refine((rows) => unique(rows.map((r) => r.provider)));

export function settingsIdentity(a) {
  if (a.busy || !a.key) return null;
  if (a.mode === "key") return fingerprint("existing-key", a.provider, a.key);
  if (["codex", "claude"].includes(a.provider))
    return a.subject ? fingerprint("existing-login", a.provider, a.subject, a.key) : null;
  // These CLIs expose an active email but no stable subject. Require a second,
  // operator-controlled match and never derive this from a pending login.
  return fingerprint("existing-cli", a.provider, a.key, a.callId);
}
const own = (accounts, name) => accounts.filter((a) => a.provider === name);
function identities(rows) {
  const ids = rows.map((a) => a.settingsId);
  if (!ids.length || ids.some((id) => !id) || !unique(ids)) return null;
  for (const type of [true, false]) {
    const group = rows.filter((a) => (a.mode === "key") === type);
    if (!unique(group.map((a) => a.key)) || !unique(group.map((a) => a.subject).filter(Boolean))) return null;
  }
  return ids.sort();
}

function automatic(hub, name, purpose, accounts) {
  // With only disabled keys, preserve their relative order for the usual
  // purposes that support keys.
  const group = hub.defaultBilling(name, accounts)[purpose] ?? "api";
  // Compare the order within the chosen billing group. Availability is a
  // local switch, not an implicit exclusion from the destination's order.
  return accounts
    .filter((a) => supports(a, purpose) && (a.mode === "key") === (group === "api"))
    .map((a) => a.id);
}

function routesFor(hub, name, accounts) {
  const saved = own(hub.routes(), name);
  const routes = [];
  for (const purpose of Object.keys(hub.defaultBilling(name, accounts))) {
    const manual = saved.find((r) => r.purpose === purpose);
    const order = manual ? manual.order : automatic(hub, name, purpose, accounts);
    // Include empty automatic routes too: a destination may still have a paid override.
    routes.push({ purpose, mode: manual ? "manual" : "auto", order });
  }
  return routes;
}

export function summarizeSettings(hub) {
  const all = hub.list();
  return providers
    .filter((name) => own(all, name).length)
    .map((name) => {
      const accounts = own(all, name);
      const routes = routesFor(hub, name, accounts);
      const keys = new Set(accounts.filter((a) => a.mode === "key").map((a) => a.id));
      return {
        provider: name,
        routes: routes.length,
        defaults: Object.keys(readDefaults(hub, name)).length,
        paid: routes.some((r) => r.order.some((id) => keys.has(id))),
      };
    });
}

export function compareSettings(local, remote) {
  if (!local.settings || !remote.settings) return;
  const stats = (inv, name) => {
    const row = inv.settings.find((s) => s.provider === name);
    return { routes: row?.routes ?? 0, defaults: row?.defaults ?? 0, paid: row?.paid ?? false };
  };
  return providers.flatMap((name) => {
    const here = own(local.accounts, name),
      there = own(remote.accounts, name);
    if (!here.length && !there.length) return [];
    const ids = identities(here);
    const matched = !!ids && isDeepStrictEqual(ids, identities(there));
    return [
      {
        provider: name,
        accounts: here.length,
        matched,
        local: stats(local, name),
        remote: stats(remote, name),
      },
    ];
  });
}

export function exportSettings(hub, inv, selection) {
  return bundles.parse(
    selection.providers.map((name) => {
      const accounts = own(inv.accounts, name);
      const ids = new Map(accounts.map((a) => [a.id, a.settingsId]));
      const routes = selection.routes ? routesFor(hub, name, own(hub.list(), name)) : [];
      return {
        provider: name,
        identities: identities(accounts),
        routes: routes.map((r) => ({ ...r, order: r.order.map((id) => ids.get(id)) })),
        defaults: selection.defaults ? readDefaults(hub, name) : {},
      };
    }),
  );
}

// Called in one write transaction after both authorization and the preview
// revision have been checked. A changed or incomplete mapping aborts the batch.
export function importSettings(hub, inv, selection, data, expected) {
  const incoming = bundles.parse(data);
  if (
    !isDeepStrictEqual(
      incoming.map((s) => s.provider),
      selection.providers,
    )
  )
    throw Error("Wrong provider selection");
  const counts = { results: [], routes: 0, defaults: 0, skipped: 0 };
  for (const row of incoming) {
    const name = row.provider,
      accounts = own(inv.accounts, name);
    if (!isDeepStrictEqual(identities(accounts), row.identities)) throw Error("Accounts changed");
    const byIdentity = new Map(accounts.map((a) => [a.settingsId, a]));
    const stats = expected?.find((s) => s.provider === name);
    const n = Object.keys(row.defaults).length;
    const paid = row.routes.some((r) => r.order.some((id) => byIdentity.get(id)?.mode === "key"));
    if (
      (!selection.routes && row.routes.length) ||
      (!selection.defaults && n) ||
      (expected &&
        (!stats ||
          row.routes.length !== (selection.routes ? stats.routes : 0) ||
          n !== (selection.defaults ? stats.defaults : 0) ||
          (selection.routes && paid !== stats.paid)))
    )
      throw Error("Unexpected settings");
    const current = own(hub.list(), name);
    for (const { purpose, mode, order } of row.routes) {
      if (!supports({ provider: name, mode: "profile" }, purpose)) throw Error("Wrong purpose");
      const mapped = order.flatMap((id) => {
        const a = byIdentity.get(id);
        // Validate the sender's original billing summary above. Then apply the
        // same migration as a local upgrade to older explicit analysis orders.
        if (purpose === "analysis" && mode === "manual" && a?.mode === "key") return [];
        if (!a || !supports(a, purpose)) throw Error("Unmatched account");
        return [a.id];
      });
      // Reset to automatic only if it reproduces the source order. Otherwise
      // record the exact sequence without copying priorities or enabled flags.
      const reset = mode === "auto" && isDeepStrictEqual(mapped, automatic(hub, name, purpose, current));
      // A manual Grok video order authorizes API keys for Muse fallback.
      // Materializing an automatic order must never grant that permission.
      const grantsFallback =
        name === "grok" &&
        purpose === "video" &&
        mode === "auto" &&
        order.some((id) => byIdentity.get(id).mode === "key");
      // Copied API keys start disabled. An automatic key-first order from
      // the source must not replace a usable destination with only disabled
      // accounts. Explicit orders and exclusions still copy exactly.
      const allDisabled = mode === "auto" && mapped.length > 0 &&
        !current.some((a) => a.enabled && mapped.includes(a.id)) &&
        current.some((a) => a.enabled && supports(a, purpose));
      if (!reset && (mapped.length > 128 || grantsFallback || allDisabled)) {
        // Keep the existing route and skip only this purpose.
        counts.skipped++;
        continue;
      }
      hub.setRoute({
        provider: name,
        purpose,
        order: reset ? [] : mapped,
        excludeAll: !reset && !mapped.length,
      });
      counts.routes++;
    }
    if (n) {
      if (copyDefaults(hub, name, row.defaults)) counts.defaults += n;
      else counts.skipped += n;
    }
  }
  return counts;
}
