import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { readDefaults, readSettings, saveDefaults, SettingsError } from "./model-defaults.js";
import { accountId, providers, purposes, supports } from "./store.js";

const unique = (values) => new Set(values).size === values.length;
const providerNames = z.array(z.enum(providers)).max(providers.length);
const route = z.strictObject({
  purpose: z.enum(purposes),
  mode: z.enum(["auto", "manual", "unavailable"]),
  order: z.array(accountId).max(128),
});
const snapshotSchema = z
  .array(
    z.strictObject({
      provider: z.enum(providers),
      logins: z.array(accountId).refine(unique),
      routes: z
        .array(route)
        .max(purposes.length)
        .refine((rows) => unique(rows.map((r) => r.purpose))),
      defaults: z.record(z.string(), z.unknown()),
    }),
  )
  .max(providers.length)
  .refine((rows) => unique(rows.map((r) => r.provider)));

// Use immutable IDs, never call IDs, aliases, API key references or inherited
// environment settings. The account transfer builds the cross-host ID mapping.
export function snapshotTransferSettings(hub, requested) {
  const accounts = hub.list();
  const saved = hub.routes();
  return [...new Set(providerNames.parse(requested))].map((provider) => {
    const own = accounts.filter((a) => a.provider === provider && a.mode !== "key");
    const logins = own.map((a) => a.id);
    const routes = Object.entries(hub.defaultBilling(provider, accounts)).map(([purpose, group]) => {
      const manual = saved.find((r) => r.provider === provider && r.purpose === purpose);
      const order = manual ? manual.order : own.filter((a) => a.enabled).map((a) => a.id);
      // Never truncate a mixed or paid route into an apparently free one.
      if ((!manual && group !== "login") || order.length > 128 || order.some((id) => !logins.includes(id)))
        return { purpose, mode: "unavailable", order: [] };
      return { purpose, mode: manual ? "manual" : "auto", order };
    });
    return { provider, logins, routes, defaults: readDefaults(hub, provider) };
  });
}

function copyRoute(hub, provider, { purpose, order, mode }, ids, accounts) {
  if (mode === "unavailable" || !supports({ provider, mode: "profile" }, purpose)) return false;
  const mapped = order.map((id) => ids.get(id));
  if (mapped.includes(undefined) || !unique(mapped)) return false;
  if (mode === "auto") {
    if (!mapped.length) return false;
    // Automatic selection depends on local priorities, ID tie-breaks and billing.
    // Preserve it only if it produces this order without a possible paid fallback.
    const eligible = accounts.filter(
      (a) => supports(a, purpose) && (purpose !== "analysis" || a.mode !== "key"),
    );
    const current = eligible.filter((a) => a.enabled).map((a) => a.id);
    if (!eligible.some((a) => a.mode === "key") && isDeepStrictEqual(current, mapped)) {
      hub.setRoute({ provider, purpose, order: [] });
      return true;
    }
  }
  hub.setRoute({ provider, purpose, order: mapped, excludeAll: !mapped.length });
  return true;
}

export function copyDefaults(hub, provider, incoming) {
  // An empty choice resets that purpose in the settings editor. A transfer
  // only carries explicitly saved choices and cannot request such a reset.
  if (Object.values(incoming).some((choice) => !choice?.model && !choice?.effort)) return false;
  const current = readSettings(hub, provider);
  const defaults = { ...current.defaults, ...incoming };
  if (isDeepStrictEqual(defaults, current.defaults)) return true;
  try {
    // Validate against the destination CLI catalog and inherited effort as in the UI.
    saveDefaults(hub, { provider, defaults, expectedRevision: current.revision });
    return true;
  } catch (error) {
    if (error instanceof SettingsError || error instanceof z.ZodError) return false;
    throw error;
  }
}

export function applyTransferSettings(hub, snapshot, mapping, options = {}) {
  const counts = { routes: 0, defaults: 0, skipped: 0 };
  if (options.routes !== true && options.defaults !== true) return counts;
  const parsed = snapshotSchema.safeParse(snapshot);
  if (!parsed.success) return { ...counts, skipped: 1 };
  const all = hub.list();
  const saved = options.routes === true ? hub.routes() : [];
  for (const { provider, logins, routes, defaults } of parsed.data) {
    const accounts = all.filter((a) => a.provider === provider);
    const targets = new Set(accounts.filter((a) => a.mode !== "key").map((a) => a.id));
    const ids = new Map();
    for (const id of logins) {
      const target = mapping.get(id);
      if (targets.has(target)) ids.set(id, target);
    }
    // Even an exclusion or a provider-wide default requires a verified login.
    if (options.routes === true) {
      const billing = hub.defaultBilling(provider, accounts);
      for (const row of routes) {
        const manual = saved.find((r) => r.provider === provider && r.purpose === row.purpose);
        // Existing paid routes are a separate billing choice on this host.
        const paid = manual ? manual.order.some((id) => !targets.has(id)) : billing[row.purpose] === "api";
        if (ids.size && !paid && copyRoute(hub, provider, row, ids, accounts)) counts.routes++;
        else counts.skipped++;
      }
    }
    if (options.defaults === true && Object.keys(defaults).length) {
      if (ids.size && copyDefaults(hub, provider, defaults)) counts.defaults++;
      else counts.skipped++;
    }
  }
  return counts;
}
