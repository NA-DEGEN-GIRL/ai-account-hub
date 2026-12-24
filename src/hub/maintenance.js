import { z } from "zod";
import { acquire, withCliUse } from "./locks.js";
import { cliProviders } from "./store.js";
import { createCliManager } from "./cli-manager.js";
import { modelCatalog } from "./model-catalog.js";
import { SettingsError, readSettings, saveDefaults } from "./model-defaults.js";

const providerRequest = z.object({ provider: z.enum(cliProviders) }).strict();
const checkRequest = providerRequest.extend({ latest: z.boolean().default(false) });
const updateRequest = providerRequest.extend({
  confirm: z.literal(true),
  expectedVersion: z.string().min(1).max(128),
});

export function maintenance(hub, { cliManager = createCliManager(hub), loadCatalog = modelCatalog } = {}) {
  const state = new Map();
  const checks = new Map();
  const refreshes = new Map();
  const get = (provider) => state.get(provider) || { provider, state: "idle" };
  function track(promise) {
    hub.activeRequests.add(promise);
    const done = () => hub.activeRequests.delete(promise);
    promise.then(done, done);
    return promise;
  }
  function check({ provider, latest }) {
    const current = get(provider);
    if (current.state === "updating") return current;
    const running = checks.get(provider);
    if (running) {
      if (latest && !running.latest) return running.promise.then(() => check({ provider, latest }));
      return running.promise;
    }
    if (!latest && current.info && Date.now() - current.info.checkedAt < 60000) return current;
    const promise = withCliUse(hub, provider, async () => {
      const info = await cliManager.check(provider, { latest });
      // A local rescan has no release data. Keep the last remote check and
      // update outcome across tabs until the installation actually changes.
      const same =
        !latest &&
        info.installed &&
        info.installed === current.info?.installed &&
        info.method === current.info?.method &&
        info.canUpdate === current.info?.canUpdate;
      const result =
        same && (current.info.latest || current.info.outcome)
          ? current
          : { provider, state: "checked", info };
      state.set(provider, result);
      return result;
    }).finally(() => checks.delete(provider));
    checks.set(provider, { latest, promise });
    return track(promise);
  }
  function start({ provider, expectedVersion }) {
    const current = get(provider);
    if (current.state === "updating" || checks.has(provider))
      throw new SettingsError("이미 확인하거나 업데이트하고 있습니다.", 409);
    if (
      !current.info?.canUpdate ||
      current.info.updateAvailable !== true ||
      current.info.installed !== expectedVersion
    )
      throw new SettingsError("설치 버전을 다시 확인한 후 업데이트하세요.", 409);
    const release = acquire(hub, "cli-update:" + provider);
    if (!release) throw new SettingsError("이 서비스가 사용 중입니다. 작업이 끝난 뒤 다시 시도하세요.", 409);
    const pending = { provider, state: "updating", info: current.info, startedAt: Date.now() };
    state.set(provider, pending);
    // This work belongs to the local server, not the browser connection.
    // Keep the startup and stop guards active even when the tab disappears.
    track(
      Promise.resolve()
        .then(() => cliManager.update(provider, expectedVersion))
        .then((info) => {
          state.set(provider, {
            provider,
            state: ["failed", "manual"].includes(info.outcome) ? "failed" : "finished",
            info,
            previous: expectedVersion,
          });
        })
        .catch(() => {
          state.set(provider, {
            provider,
            state: "failed",
            message: "업데이트 결과를 확인할 수 없습니다. 버전을 다시 확인하세요.",
          });
        })
        .finally(release),
    );
    return pending;
  }
  function refresh(provider) {
    if (refreshes.has(provider)) return refreshes.get(provider);
    const job = withCliUse(hub, provider, () => loadCatalog(hub, provider, { refresh: true })).finally(() =>
      refreshes.delete(provider),
    );
    refreshes.set(provider, job);
    return track(job);
  }
  return async (path, data) => {
    if (hub.draining) throw new SettingsError("서비스가 종료 중입니다.", 409);
    switch (path) {
      case "/api/cli/check":
        return check(checkRequest.parse(data));
      case "/api/cli/update":
        return start(updateRequest.parse(data));
      case "/api/cli/status":
        return get(providerRequest.parse(data).provider);
      case "/api/settings": {
        const { provider } = providerRequest.parse(data);
        return { ...readSettings(hub, provider), catalog: await loadCatalog(hub, provider) };
      }
      case "/api/settings/save":
        return saveDefaults(hub, data);
      case "/api/settings/models":
        return refresh(providerRequest.parse(data).provider);
      default:
        throw new SettingsError("지원하지 않는 요청입니다.", 404);
    }
  };
}
