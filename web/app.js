import { createSettings } from "./settings.js";
const $ = (id) => document.getElementById(id);
const providers = {
  codex: "Codex",
  claude: "Claude",
  antigravity: "Antigravity",
  grok: "Grok",
  muse: "Muse Code",
  local: "로컬 모델",
};
const purposes = {
  chat: "대화",
  image: "이미지 생성·편집",
  analysis: "영상 분석",
  audio: "오디오 분석",
  sound: "사운드 생성",
  video: "영상 생성",
  search: "X 검색",
};
const per = {
  codex: ["chat", "analysis", "audio", "image", "sound"],
  claude: ["chat"],
  antigravity: ["chat", "image", "audio"],
  grok: ["chat", "search", "video"],
  muse: ["chat", "video"],
  local: ["chat"],
};
const modes = { profile: "전용 프로필", key: "API 키", system: "기본 CLI" };
const isPrivateKey = (a) => a.mode === "key" && a.keyStorage === "private";
const states = {
  ready: "로그인 확인",
  "key-present": "키 설정됨",
  "file-present": "인증 파일 있음",
  "login-required": "로그인 필요",
  "key-missing": "키 누락",
  "cli-missing": "CLI 미설치",
  unchecked: "미확인",
  "probe-error": "확인 실패",
  "model-missing": "목록에 모델 없음",
  "model-unloaded": "미로드",
  "local-unreachable": "서버 연결 불가",
  "local-interrupted": "연결 끊김",
  "local-tls": "인증서 확인 실패",
  "local-timeout": "응답 시간 초과",
  "local-invalid": "모델 목록 형식 오류",
  "api-login": "API 키로 별도 등록 필요",
  "plugin-missing": "영상 플러그인 필요",
  "quota-exhausted": "사용 한도 도달",
  ok: "성공",
  error: "오류",
  skipped: "건너뜀",
};
const routeDrafts = new Map();
const savingRoutes = new Set();
let cancelOrderDrag;
const currentRoute = () => $("service").value + "/" + $("purpose").value;
let view,
  filter = "all",
  order = [],
  timer;
// Clear a key left in this tab by older versions. Storage can be disabled.
try {
  sessionStorage.removeItem("hub");
} catch {}
function node(tag, text, cl) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cl) el.className = cl;
  return el;
}
// A request may replace the row or temporarily disable its active button.
// Leave focus alone if the user has already moved to another control.
function restoreFocus(id) {
  if (id && document.activeElement === document.body) $(id)?.focus({ preventScroll: true });
}
function button(label, action, cl = "small") {
  const b = node("button", label, cl);
  b.type = "button";
  b.onclick = async () => {
    const focused = document.activeElement === b;
    b.disabled = true;
    try {
      await action();
    } catch (e) {
      notice(e.message);
    } finally {
      b.disabled = false;
      if (focused) restoreFocus(b.id);
    }
  };
  return b;
}
function notice(message) {
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(timer);
  timer = setTimeout(() => ($("toast").hidden = true), 4500);
}
async function api(url, data) {
  const r = await fetch(url, {
    method: data ? "POST" : "GET",
    mode: "same-origin",
    credentials: "omit",
    redirect: "error",
    headers: { "X-AI-Hub": "local-ui", "Content-Type": "application/json" },
    body: data ? JSON.stringify(data) : undefined,
    signal: /^\/api\/(auth|identity|private-key|remove|local)\b/.test(url)
      ? AbortSignal.timeout(url === "/api/identity" ? 35000 : 20000)
      : undefined,
  });
  const json = await r.json();
  if (!r.ok) throw Object.assign(Error(json.error), { status: r.status });
  return json;
}
let snapshotRevision = 0;
// Login revisions are scoped to one registration. Older hubs omit the UUID.
const sameRegistration = (a, b) =>
  !!b && a.registration === b.registration && a.mode === b.mode && a.provider === b.provider;
const sameAccount = (a, b) => sameRegistration(a, b) && a.keyStorage === b.keyStorage;
async function request(url = "/api/summary", data, identityId) {
  const revision = authRevision;
  const before = snapshotRevision;
  const snapshot = await api(url, data);
  // Discard snapshots started before a removal or a model alias edit. Renaming
  // a model does not advance the login revision or invalidate running chats.
  if (before !== snapshotRevision) return request();
  if (url === "/api/update" && data.patch?.modelAlias !== undefined) snapshotRevision++;
  const changed = new Set();
  for (const a of snapshot.accounts) {
    const prior = view && byId(a.id);
    if (!sameAccount(a, prior)) {
      changed.add(a.id);
      continue;
    }
    if (a.mode === "local") {
      // Editing the server or model advances the revision and resets checkedAt.
      // Only compare probe timestamps within the same endpoint revision.
      if (a.loginRevision < prior.loginRevision) a.modelAlias = prior.modelAlias;
      if (
        a.loginRevision < prior.loginRevision ||
        (a.loginRevision === prior.loginRevision && (a.checkedAt ?? 0) < (prior.checkedAt ?? 0))
      )
        for (const field of ["loginRevision", "baseUrl", "model", "effort", "status", "checkedAt", "cooling"])
          a[field] = prior[field];
      continue;
    }
    if (a.mode === "key") {
      if (isPrivateKey(prior) && a.loginRevision < prior.loginRevision)
        for (const field of ["loginRevision", "hasPrivateKey", "status", "checkedAt"])
          a[field] = prior[field];
      continue;
    }
    // A slower snapshot must not resurrect an already finished sign-in.
    if (lastAuthChange.get(a.id) > revision || a.loginRevision < prior.loginRevision) {
      for (const field of ["auth", "loginRevision", "authFallback", "status", "checkedAt", "limits"])
        a[field] = prior[field];
    } else if (a.loginRevision !== prior.loginRevision) {
      clearIdentity(a.id);
      changed.add(a.id);
      if (!a.authFallback && a.id !== identityId && url !== "/api/probe" && manualSteps.delete(a.id)) {
        if (managedId === a.id) showAuth({ state: "idle" });
      }
    }
  }
  const remaining = new Map(snapshot.accounts.map((a) => [a.id, a]));
  for (const a of view?.accounts ?? []) {
    const next = remaining.get(a.id);
    if (sameAccount(a, next)) continue;
    snapshotRevision++;
    // Changing storage in place keeps the account and unsaved route drafts.
    // Only this dialog's own confirmed conversion may keep its form open.
    const converted =
      a.registration && sameRegistration(a, next) && a.keyStorage === "env" && isPrivateKey(next);
    if (converted && url === "/api/private-key/convert" && data.id === a.id) continue;
    clearIdentity(a.id);
    clearTimeout(authJobs.get(a.id)?.timer);
    authJobs.delete(a.id);
    lastAuthChange.delete(a.id);
    manualSteps.delete(a.id);
    if (managedId === a.id) {
      // Invalidate in-flight dialog work before the asynchronous close event.
      dialogVersion++;
      managedId = undefined;
      $("replacementKey").value = "";
      $("manager").close();
    }
    if (converted) continue;
    for (const [key, draft] of routeDrafts) {
      if (draft?.includes(a.id))
        routeDrafts.set(
          key,
          draft.filter((id) => id !== a.id),
        );
    }
  }
  view = snapshot;
  if (url === "/api/probe" || url === "/api/accounts") identityId = data.id;
  if (identityId) clearIdentity(identityId);
  for (const a of view.accounts) {
    if (!a.auth || authJobs.has(a.id)) continue;
    // Resume an operation initiated by another tab or before a reload.
    runAuth(a.id, a.auth, "status");
  }
  render();
  $("main").hidden = false;
  $("navigation").hidden = $("reload").hidden = false;
  $("startup").hidden = true;
  for (const a of view.accounts) {
    if (a.mode === "key" || a.mode === "local" || pendingAction(a)) continue;
    if (changed.has(a.id) || (identityId ? a.id === identityId : url === "/api/summary"))
      refreshIdentity(a.id);
  }
}
const identities = new Map();
const lookups = new Map();
const byId = (id) => view.accounts.find((a) => a.id === id);
const callId = (a) => a.callId ?? a.id;
const accountTarget = (a) => ({ id: a.id, expectedRegistration: a.registration });
function clearIdentity(id) {
  clearTimeout(lookups.get(id)?.timer);
  lookups.delete(id);
  identities.delete(id);
}
function updateNames(id) {
  // Preserve focus, number inputs and unsaved route order while CLIs respond.
  for (const el of document.querySelectorAll(".accountName")) {
    if (el.dataset.id === id) showName(el, byId(id));
  }
}
const retryDelays = [1000, 2500, 5000];
async function refreshIdentity(id, attempt = 0) {
  clearTimeout(lookups.get(id)?.timer);
  const lookup = { attempt };
  lookups.set(id, lookup);
  const result = await api("/api/identity", accountTarget(byId(id))).catch((error) => {
    if (error.status === 409 && lookups.get(id) === lookup) notice(error.message);
    return null;
  });
  if (lookups.get(id) !== lookup || pendingAction(byId(id))) return;
  if (!result || result.busy) {
    identities.delete(id);
    if (result?.busy && attempt < retryDelays.length) {
      lookup.timer = setTimeout(() => {
        if (lookups.get(id) !== lookup) return;
        if (document.hidden) lookup.deferred = true;
        else refreshIdentity(id, attempt + 1);
      }, retryDelays[attempt]);
    } else lookup.failed = true;
  } else {
    lookups.delete(id);
    identities.set(id, result.identity || null);
  }
  updateNames(id);
  return !!result && !result.busy;
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  for (const [id, lookup] of lookups) {
    if (lookup.deferred) refreshIdentity(id, lookup.attempt + 1);
  }
  flushNotices();
});
function showName(el, a) {
  const name =
    a.mode === "local"
      ? a.model
      : a.mode === "key"
        ? isPrivateKey(a)
          ? null
          : a.keyRef
        : identities.get(a.id);
  el.replaceChildren();
  if (a.alias) el.append(node("b", a.alias, "alias"));
  if (name && name !== a.alias) el.append(node(a.alias ? "span" : "b", name, "loginName"));
  if (a.mode !== "key" && a.mode !== "local" && !name && !a.alias && !pendingAction(a)) {
    if (lookups.get(a.id)?.failed)
      el.append(node("span", "계정 정보를 불러오지 못했습니다. 새로고침하세요."));
    else if (!identities.has(a.id)) el.append(node("span", "계정 정보 확인 중…"));
    else if (!["unchecked", "login-required"].includes(a.status))
      el.append(node("span", "로그인 정보 없음 · 표시 이름 설정 가능"));
  }
}
function accountInfo(a, grouped = false) {
  const info = node("div", undefined, "identity accountInfo");
  const name = node("div", undefined, "accountName");
  name.dataset.id = a.id;
  showName(name, a);
  const meta = node("div", undefined, "accountMeta");
  const connection =
    a.mode === "local"
      ? a.baseUrl
      : a.mode === "key"
        ? isPrivateKey(a)
          ? "API 키 · 직접 저장"
          : "API 키 · 환경 변수"
        : modes[a.mode];
  const mode = grouped ? connection : providers[a.provider] + " · " + connection;
  const reference = node("span", "호출 ID ", "callRef");
  reference.append(node("strong", callId(a)));
  if (a.mode === "local" && a.modelAlias) meta.append(node("span", "모델 호출명 " + a.modelAlias));
  meta.append(reference, node("span", mode));
  if (a.mode === "local") meta.append(node("span", "추론 강도 " + (a.effort || "서버 기본값")));
  info.append(name, meta);
  return info;
}
function options(select, entries) {
  select.replaceChildren(...entries.map(([k, v]) => new Option(v, k)));
}
function render() {
  const totals = view.stats.reduce(
    (t, a) => [t[0] + a.calls - a.skipped, t[1] + a.succeeded, t[2] + a.skipped],
    [0, 0, 0],
  );
  const active = node("span", "활성 계정 ");
  active.append(node("strong", view.accounts.filter((a) => a.enabled).length + " / " + view.accounts.length));
  const stats = node("span", "최근 24시간", "usage");
  ["실행", "성공", "건너뜀"].forEach((label, i) => {
    const item = node("span", label + " ");
    item.append(node("strong", totals[i]));
    stats.append(item);
  });
  $("stats").replaceChildren(active, stats);
  renderGroups();
  renderLocalModels();
  $("recent").replaceChildren(
    ...view.recent.map((e) => {
      const row = node("div", undefined, "row activity");
      const a = byId(e.accountId);
      const who = node("div", undefined, "identity");
      if (a?.alias) who.append(node("strong", a.alias));
      who.append(node("span", "호출 ID " + (a ? callId(a) : e.accountId)));
      row.append(
        node("span", new Date(e.at).toLocaleString("ko-KR")),
        who,
        node("span", purposeName(a?.provider, e.purpose)),
        node("b", states[e.status] || e.status, "badge " + e.status),
        node("span", e.elapsed + " ms"),
      );
      return row;
    }),
  );
  if (!view.recent.length) $("recent").append(node("p", "첫 호출이 완료되면 여기에 기록됩니다.", "empty"));
  loadOrder();
}
function renderLocalModels() {
  const focused = document.activeElement?.id;
  const rows = view.accounts
    .filter((a) => a.mode === "local")
    .map((a) => {
      const row = node("div", undefined, "localModelRow");
      const info = accountInfo(a, true);
      const edit = button("편집", () => openManager(a.id));
      edit.id = "editModel-" + a.id;
      edit.setAttribute("aria-label", callId(a) + " 로컬 모델 편집");
      edit.setAttribute("aria-haspopup", "dialog");
      row.append(info, a.enabled ? statusBadge(a) : node("span", "꺼짐", "badge"), edit);
      return row;
    });
  if (!rows.length)
    rows.push(node("p", "등록된 로컬 모델이 없습니다. 서버 주소와 모델 ID로 추가하세요.", "tip note"));
  $("localModels").replaceChildren(...rows);
  restoreFocus(focused);
}
const collapsed = new Set();
const providerSymbols = {
  codex: "M5 6l6 6-6 6m8 0h6",
  claude: "M12 2v20M2 12h20M7 3.34l10 17.32M3.34 7l17.32 10M3.34 17L20.66 7M7 20.66L17 3.34",
  antigravity: "M2 18c5 0 5-13 10-13s5 13 10 13M9 16l3-4 3 4",
  grok: "M20.5 3.5l-10 10M15 4a8.5 8.5 0 1 0 5 5M3 21l4-4",
  muse: "M4 6v12M9 4l12 8-12 8z",
  local: "M4 4h16q1 0 1 1v10q0 1-1 1H4q-1 0-1-1V5q0-1 1-1M12 16v4M8 20h8",
};
function providerIcon(provider) {
  const ns = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(ns, "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", providerSymbols[provider]);
  icon.append(path);
  return icon;
}
function updateFolds() {
  const groups = $("rows").querySelectorAll(".providerGroup");
  let anyOpen = false;
  for (const group of groups) {
    const open = !collapsed.has(group.dataset.provider);
    group.querySelector(".groupAccounts").hidden = !open;
    group.querySelector(".groupTitle").setAttribute("aria-expanded", String(open));
    if (open) anyOpen = true;
  }
  $("foldAll").hidden = groups.length < 2;
  $("foldAll").textContent = anyOpen ? "모두 접기" : "모두 펼치기";
  $("foldAll").onclick = () => {
    for (const group of groups) {
      if (anyOpen) collapsed.add(group.dataset.provider);
      else collapsed.delete(group.dataset.provider);
    }
    updateFolds();
  };
}
function renderGroups() {
  for (const chip of $("filters").children) {
    chip.setAttribute("aria-pressed", String(chip.dataset.filter === filter));
  }
  const groups = [];
  for (const [provider, name] of Object.entries(providers)) {
    if (filter !== "all" && filter !== provider) continue;
    const accounts = view.accounts.filter((a) => a.provider === provider);
    if (!accounts.length) continue;
    const group = node("section", undefined, "providerGroup");
    group.dataset.provider = provider;
    const head = node("div", undefined, "groupHead");
    const heading = node("h2");
    const title = node("button", name, "groupTitle");
    title.type = "button";
    title.id = "group-" + provider;
    group.setAttribute("aria-labelledby", title.id);
    title.onclick = () => {
      if (!collapsed.delete(provider)) collapsed.add(provider);
      updateFolds();
    };
    heading.append(title);
    const local = provider === "local";
    const configure = button(
      local ? "호출 순서" : "모델 · CLI",
      () => {
        if (!local) return openTab("settings", provider);
        $("service").value = provider;
        setPurpose();
        openTab("routes");
      },
      "ghost configure",
    );
    configure.setAttribute("aria-label", name + (local ? " 호출 순서" : " 모델 및 CLI 설정"));
    head.append(providerIcon(provider), heading, node("span", accounts.length, "count"), configure);
    const list = node("div", undefined, "groupAccounts");
    list.id = "accounts-" + provider;
    title.setAttribute("aria-controls", list.id);
    list.append(...accounts.map(account));
    group.append(head, list);
    groups.push(group);
  }
  const focused = document.activeElement?.id;
  $("rows").replaceChildren(...groups);
  if (!groups.length)
    $("rows").append(node("p", "등록된 계정이 없습니다. 계정 추가를 눌러 연결해 보세요.", "empty"));
  updateFolds();
  restoreFocus(focused);
}
for (const [key, name] of Object.entries({ all: "전체", ...providers })) {
  const chip = node("button", name, "chip");
  chip.dataset.filter = key;
  chip.onclick = () => {
    filter = key;
    collapsed.delete(key);
    renderGroups();
  };
  $("filters").append(chip);
}
function account(a) {
  const row = node("div", undefined, "row account" + (a.enabled ? "" : " off"));
  const id = accountInfo(a, true);
  const status = node("div", undefined, "identity accountStatus");
  const pending = pendingAction(a);
  status.append(statusBadge(a));
  if (!pending) {
    const time = node("span", "검사 전");
    if (a.checkedAt) {
      const at = new Date(a.checkedAt);
      time.textContent = at.toLocaleString("ko-KR", {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
      time.title = at.toLocaleString("ko-KR");
    }
    status.append(time);
  }
  if (a.provider === "codex" && a.mode !== "key") {
    const text = pending
      ? ""
      : [a.limits?.primary, a.limits?.secondary]
          .filter(Boolean)
          .map((w) => (w.minutes ? Math.round(w.minutes / 60) + "h " : "") + w.usedPercent + "%")
          .join(" · ");
    const limits = button(
      text ? "사용 " + text : "사용 한도 조회",
      async () => {
        limits.textContent = "한도 확인 중";
        try {
          await request("/api/limits", accountTarget(a));
        } finally {
          limits.textContent = text ? "사용 " + text : "사용 한도 조회";
        }
      },
      "limit",
    );
    limits.disabled = !!pending;
    limits.id = "limits-" + a.id;
    limits.title = pending
      ? "인증이 끝나면 조회할 수 있습니다."
      : a.limits
        ? "조회 시각 " + new Date(a.limits.checkedAt).toLocaleString("ko-KR")
        : "Codex에서 최신 한도를 읽습니다.";
    id.querySelector(".accountMeta").append(limits);
  }
  if (a.cooling) status.append(node("span", "재시도 대기 중"));
  const num = node("input");
  num.id = "priority-" + a.id;
  num.type = "number";
  num.min = "0";
  num.max = "9999";
  num.value = a.priority;
  num.setAttribute("aria-label", callId(a) + " 우선순위");
  num.onchange = async () => {
    try {
      if (!num.value || !num.checkValidity()) throw Error("0에서 9999 사이의 숫자를 입력하세요.");
      await request("/api/update", {
        ...accountTarget(a),
        patch: { priority: Number(num.value) },
      });
    } catch (e) {
      num.value = a.priority;
      notice(e.message);
    }
  };
  const rank = node("label", "우선순위", "priority");
  rank.append(num);
  const probeLabel = a.mode === "local" ? "모델 확인" : "상태 확인";
  const check = button(probeLabel, async () => {
    check.textContent = "확인 중";
    try {
      await request("/api/probe", accountTarget(a));
    } finally {
      check.textContent = probeLabel;
    }
  });
  check.disabled = !!pending;
  if (a.mode === "local")
    check.title = "서버 모델 목록에서 등록한 ID를 찾습니다. 대화 요청은 보내지 않습니다.";
  check.id = "probe-" + a.id;
  const actions = node("div", undefined, "actions");
  const manage = button(manageLabel(a), () => openManager(a.id), "small manage");
  manage.id = "manage-" + a.id;
  manage.dataset.id = a.id;
  manage.setAttribute("aria-haspopup", "dialog");
  actions.append(check, manage);
  const toggle = button(
    a.enabled ? "사용 중" : "꺼짐",
    () => request("/api/update", { ...accountTarget(a), patch: { enabled: !a.enabled } }),
    "switch",
  );
  toggle.id = "enabled-" + a.id;
  toggle.setAttribute("aria-pressed", String(a.enabled));
  toggle.setAttribute("aria-label", callId(a) + " 활성화");
  toggle.title =
    a.mode === "local"
      ? "허브 호출만 켜거나 끕니다. 모델 서버는 계속 실행됩니다."
      : "허브 호출만 켜거나 끕니다. 로그인 상태는 유지됩니다.";
  const controls = node("div", undefined, "accountControls");
  controls.append(rank, actions);
  row.append(id, status, controls, toggle);
  return row;
}
const authLabels = { login: "로그인", relogin: "재로그인", logout: "로그아웃" };
const authJobs = new Map();
const lastAuthChange = new Map();
const manualSteps = new Map();
const backgroundNotices = [];
let managedId,
  dialogVersion = 0,
  authRevision = 0;
const pendingAction = (a) => authJobs.get(a.id)?.action || a.auth;
function flushNotices() {
  if (document.hidden || document.querySelector("dialog[open]") || !backgroundNotices.length) return;
  notice(backgroundNotices.splice(0).join(" · "));
}
$("dialog").addEventListener("close", () => {
  $("newKey").value = "";
  flushNotices();
});
window.addEventListener("pagehide", () => {
  $("newKey").value = $("replacementKey").value = "";
});
function manageLabel(a) {
  if (a.mode === "local") return "모델 관리";
  if (authJobs.get(a.id)?.paused) return "인증 확인 필요";
  const action = pendingAction(a);
  if (action) return authLabels[action] + " 진행 중";
  if (manualSteps.has(a.id) || a.authFallback) return "터미널 안내";
  return a.mode !== "key" &&
    (a.status === "login-required" || (a.mode === "profile" && a.status === "unchecked"))
    ? "로그인 · 관리"
    : "계정 관리";
}
function statusBadge(a) {
  if (a.mode === "local" && a.status === "ready") return node("b", "모델 확인됨", "badge ready");
  if (a.mode === "local" && /^local-http-\d{3}$/.test(a.status))
    return node("b", "서버 응답 HTTP " + a.status.slice(-3), "badge probe-error");
  if (pendingAction(a)) return node("b", authJobs.get(a.id)?.paused ? "확인 필요" : "인증 중", "badge");
  if (isPrivateKey(a) && !a.hasPrivateKey) return node("b", "키 없음", "badge key-missing");
  return node("b", states[a.status] || a.status, "badge " + a.status);
}
function syncAccount(id) {
  const a = byId(id);
  const row = $("manage-" + id)?.closest(".account");
  if (row) {
    const focused = document.activeElement?.id;
    row.replaceWith(account(a));
    restoreFocus(focused);
  }
  if (managedId === id) showManagedAccount(a);
  updateNames(id);
}
function showManagedAccount(a) {
  $("managedAccount").replaceChildren(accountInfo(a), statusBadge(a));
  const signedIn = ["ready", "file-present", "api-login", "plugin-missing", "quota-exhausted"].includes(
    a.status,
  );
  $("login").classList.toggle("small", signedIn);
  $("relogin").classList.toggle("small", !signedIn);
}
let originalNames;
function fillNames(a) {
  originalNames = {
    expectedAlias: a.alias || "",
    expectedCallId: callId(a),
    expectedRegistration: a.registration,
  };
  $("alias").value = originalNames.expectedAlias;
  $("callId").value = originalNames.expectedCallId;
}
// Allow setup while the server is offline. The router checks the chosen ID
// against /models before chat. Ignore responses from a previous URL or dialog.
function localFields(host) {
  host.append($("localFields").content.cloneNode(true));
  const url = host.querySelector('[name="baseUrl"]');
  const model = host.querySelector('[name="model"]');
  const modelAlias = host.querySelector('[name="modelAlias"]');
  const fetchList = host.querySelector("button");
  const list = host.querySelector("select:not([name])");
  const effort = host.querySelector('[name="effort"]');
  const hint = host.querySelector(".effortHint");
  const message = host.querySelector("p");
  let generation = 0;
  let details = [];
  // Different servers can expose the same ID with different capabilities.
  // Keep unsaved choices only for this form and this exact endpoint/model.
  const effortByModel = new Map();
  // An alias identifies a model, even if its server address changes.
  const aliasByModel = new Map();
  modelAlias.oninput = () => aliasByModel.set(model.value.trim(), modelAlias.value);
  function bindPendingAlias() {
    // A user may enter the alias before typing an ID or discovering models.
    const id = model.value.trim();
    if (id && aliasByModel.delete("")) aliasByModel.set(id, modelAlias.value);
  }
  function syncModel() {
    modelAlias.value = aliasByModel.get(model.value.trim()) ?? aliasByModel.get("") ?? "";
    syncEffort();
  }
  function effortKey() {
    const base = url.value.trim().replace(/\/$/, "");
    return JSON.stringify([URL.canParse(base) ? new URL(base).href : base, model.value.trim()]);
  }
  function syncEffort() {
    const id = model.value.trim();
    const value = effortByModel.get(effortKey()) || "";
    const info = details.find((item) => item.id === id);
    const levels = info?.efforts?.length
      ? info.efforts
      : ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    const fallback = info?.defaultEffort ? "서버 기본값 (" + info.defaultEffort + ")" : "서버 기본값";
    const choices = [["", fallback], ...levels.map((level) => [level, level])];
    const unlisted = value && !levels.includes(value);
    if (unlisted) choices.push([value, value + " (확인 필요)"]);
    options(effort, choices);
    effort.value = value;
    hint.textContent = unlisted
      ? "선택한 강도가 목록에 없습니다. 서버가 지원하는 값인지 확인하세요."
      : info?.efforts?.length
        ? "서버 기본값을 선택하면 요청에 추론 강도를 지정하지 않습니다."
        : "지원하는 강도를 알 수 없으면 서버 기본값을 사용하세요.";
  }
  function resetList() {
    generation++;
    list.hidden = true;
    list.replaceChildren();
    model.hidden = false;
    fetchList.disabled = false;
    message.textContent = "";
    message.classList.remove("error");
  }
  url.oninput = () => {
    resetList();
    details = [];
    syncEffort();
  };
  model.oninput = syncModel;
  model.onchange = bindPendingAlias;
  effort.onchange = () => {
    effortByModel.set(effortKey(), effort.value);
    syncEffort();
  };
  list.onchange = () => {
    message.textContent = "모델 " + (list.options.length - 1) + "개를 찾았습니다.";
    model.hidden = !!list.value;
    if (list.value) model.value = list.value;
    else {
      model.focus();
      model.select();
    }
    syncModel();
    bindPendingAlias();
  };
  async function loadModels(interactive) {
    if (!url.reportValidity()) return;
    resetList();
    const current = generation;
    if (interactive) {
      fetchList.disabled = true;
      message.textContent = "서버에서 모델을 찾고 있습니다.";
    }
    try {
      const { models, modelDetails } = await api("/api/local/models", {
        baseUrl: url.value.trim(),
      });
      if (current !== generation) return;
      details = modelDetails ?? [];
      syncEffort();
      if (!interactive) return;
      if (!models.length) {
        message.textContent = "모델 목록이 비어 있습니다. 대화하려면 서버에 해당 모델을 먼저 불러오세요.";
        return;
      }
      const previous = model.value.trim();
      const loadState = new Map(details.map(({ id, loaded }) => [id, loaded]));
      const loaded = models.filter((id) => loadState.get(id) === true);
      const entries = models.map((id) => {
        const state = loadState.get(id);
        return [id, id + (state === true ? " (로드됨)" : state === false ? " (미로드)" : "")];
      });
      options(list, [...entries, ["", "모델 선택 또는 직접 입력…"]]);
      list.hidden = false;
      // A server's catalog can include models that aren't in memory.
      const suggested = host === $("newLocal") && loaded.length === 1 ? loaded[0] : "";
      list.value = previous ? (models.includes(previous) ? previous : "") : suggested;
      list.onchange();
      if (previous && !list.value)
        message.textContent = "입력한 ID가 목록에 없습니다. 대화하려면 서버에 표시되는 모델을 선택하세요.";
    } catch (error) {
      if (current !== generation || !interactive) return;
      message.classList.add("error");
      message.textContent =
        (error.status === 400 && error.message) ||
        "모델 목록을 불러오지 못했습니다. ID를 직접 저장할 수 있지만 대화하려면 서버 목록에 모델이 있어야 합니다.";
    } finally {
      if (current === generation) fetchList.disabled = false;
    }
  }
  fetchList.onclick = () => loadModels(true);
  return (account, opening = false) => {
    resetList();
    if (opening || account?.baseUrl !== url.value.trim().replace(/\/$/, "")) details = [];
    host.hidden = url.disabled = model.disabled = modelAlias.disabled = effort.disabled = !account;
    url.value = account?.baseUrl || "";
    model.value = account?.model || "";
    aliasByModel.clear();
    if (account?.modelAlias) aliasByModel.set(model.value, account.modelAlias);
    effortByModel.clear();
    if (account?.effort) effortByModel.set(effortKey(), account.effort);
    syncModel();
    // Refresh model capabilities without changing the saved ID or the probe status.
    if (opening && account) loadModels(false);
  };
}
const setNewLocal = localFields($("newLocal"));
const setEditLocal = localFields($("editLocal"));
function openManager(id) {
  managedId = id;
  dialogVersion++;
  clearSteps();
  disableAuthActions(false);
  $("alias").disabled = $("callId").disabled = $("saveAlias").disabled = $("checkLogin").disabled = false;
  const a = byId(id);
  showManagedAccount(a);
  fillNames(a);
  $("removeError").textContent = "";
  $("replacementKey").value = "";
  $("saveKey").disabled = $("deleteKey").disabled = false;
  $("keyMessage").textContent = $("keyError").textContent = "";
  $("aliasMessage").textContent = "";
  const local = a.mode === "local";
  $("managerTitle").textContent = local ? "로컬 모델 관리" : "계정 관리";
  $("signIn").hidden = local;
  $("localForm").hidden = !local;
  setEditLocal(local ? a : null, true);
  if (local) {
    $("aliasHint").textContent = "관리 화면에만 표시됩니다. 비우면 모델 ID로 구분합니다.";
    $("localMessage").textContent = "";
    $("saveLocal").disabled = $("removeAccount").disabled = false;
    $("manager").showModal();
    return;
  }
  $("aliasHint").textContent =
    a.mode === "key"
      ? "관리 화면에만 표시됩니다. 이름에 API 키를 입력하지 마세요."
      : "관리 화면에만 표시됩니다. 비우면 로그인 정보로 구분합니다.";
  $("signInTitle").textContent = a.mode === "key" ? "API 키 연결" : "로그인 관리";
  $("convertKey").disabled = false;
  $("convertKey").hidden = a.mode !== "key" || a.keyStorage !== "env";
  showConversion(false);
  $("privateKeyForm").hidden = $("replacementKey").disabled = !isPrivateKey(a);
  $("scope").textContent = {
    system:
      "허브가 실행되는 컴퓨터의 기본 CLI와 로그인을 공유합니다. 허브 호출만 중단하려면 목록에서 ‘사용 중’을 끄세요.",
    profile: "이 전용 프로필의 로그인만 변경합니다. 허브 호출만 중단하려면 목록에서 ‘사용 중’을 끄세요.",
    key: isPrivateKey(a)
      ? ""
      : "이 허브는 환경 변수 " + a.keyRef + "에서 키를 읽습니다. 변수 값을 바꾼 경우 허브를 다시 시작하세요.",
  }[a.mode];
  shownKeyRevision = a.loginRevision;
  if (isPrivateKey(a)) showPrivateKey(a);
  const action = pendingAction(a);
  const job = authJobs.get(id);
  showAuth(action ? { state: "pending", action } : manualSteps.get(id) || { state: "idle" });
  $("manager").showModal();
  if (action && (!job || job.paused || job.timer)) runAuth(id, action, "status", true);
  if (!action && a.authFallback && !manualSteps.has(id)) restoreManual(id, dialogVersion);
}
async function restoreManual(id, version) {
  const result = await api("/api/auth/status", accountTarget(byId(id))).catch(() => null);
  if (version !== dialogVersion || pendingAction(byId(id)) || !byId(id).authFallback) return;
  if (!result) $("authError").textContent = "터미널 안내를 불러오지 못했습니다. 다시 열어 확인하세요.";
  else if (result.state === "pending") runAuth(id, result.action, "status");
  else if (result.state === "error" && result.command && !(result.loginRevision < byId(id).loginRevision)) {
    const { state, message, command, action } = result;
    manualSteps.set(id, { state, message, command, action });
    showAuth(manualSteps.get(id));
  }
}
$("closeManager").onclick = () => $("manager").close();
$("manager").onclose = () => {
  if ($("manager").open) return;
  $("replacementKey").value = "";
  // Saving an alias can replace the original opener while the dialog is open.
  const fromSettings = !$("settings").hidden && !$("localPanel").hidden;
  $((fromSettings ? "editModel-" : "manage-") + managedId)?.focus();
  managedId = undefined;
  dialogVersion++;
  clearSteps();
  flushNotices();
};
$("aliasForm").onsubmit = async (event) => {
  event.preventDefault();
  const id = managedId;
  const version = dialogVersion;
  $("alias").disabled = $("callId").disabled = $("saveAlias").disabled = true;
  try {
    await request("/api/names", {
      id,
      alias: $("alias").value.trim(),
      callId: $("callId").value,
      ...originalNames,
    });
    if (version !== dialogVersion) return;
    showManagedAccount(byId(id));
    fillNames(byId(id));
    $("aliasMessage").classList.remove("nameError");
    $("aliasMessage").textContent = "저장했습니다.";
  } catch (error) {
    if (version === dialogVersion) {
      $("aliasMessage").classList.add("nameError");
      $("aliasMessage").textContent = error.message;
    }
  } finally {
    if (version === dialogVersion)
      $("alias").disabled = $("callId").disabled = $("saveAlias").disabled = false;
  }
};
$("alias").oninput = $("callId").oninput = () => ($("aliasMessage").textContent = "");
$("localForm").oninput = () => ($("localMessage").textContent = "");
$("localForm").onsubmit = async (event) => {
  event.preventDefault();
  const id = managedId;
  if (byId(id)?.mode !== "local" || $("saveLocal").disabled || $("removeAccount").disabled) return;
  const version = dialogVersion;
  const patch = Object.fromEntries(new FormData(event.target));
  patch.modelAlias = patch.modelAlias.trim();
  if (!patch.effort) patch.effort = null;
  $("saveLocal").disabled = $("removeAccount").disabled = true;
  $("localMessage").textContent = "";
  try {
    await request("/api/update", { ...accountTarget(byId(id)), patch });
    if (version !== dialogVersion) return;
    const account = byId(id);
    showManagedAccount(account);
    setEditLocal(account);
    $("localMessage").classList.remove("error");
    $("localMessage").textContent = "저장했습니다. 계정 목록에서 모델을 확인하세요.";
  } catch (error) {
    if (version === dialogVersion) {
      $("localMessage").classList.add("error");
      $("localMessage").textContent = error.message;
    }
  } finally {
    if (version === dialogVersion) $("saveLocal").disabled = $("removeAccount").disabled = false;
  }
};
// Secret inputs deliberately have no name. Only these write-only endpoints
// receive their values, and only while fetch serializes the JSON request.
function writeKey(action, data, input) {
  try {
    if (input) {
      data.key = input.value.trim();
      if (!/^[!-~]{1,8192}$/.test(data.key))
        throw Object.assign(
          Error("공백 없이 영문, 숫자, 기호로 된 API 키를 입력하세요. 최대 8,192자입니다."),
          { status: 400 },
        );
    }
    return request("/api/private-key/" + action, data);
  } finally {
    delete data.key;
    if (input) input.value = "";
  }
}
function writeError(error) {
  return [400, 409].includes(error.status) && error.message
    ? error.message
    : "처리 결과를 확인하지 못했습니다. 다시 시도하기 전에 새로고침해 주세요.";
}
let shownKeyRevision;
function showConversion(open) {
  $("convertKey").setAttribute("aria-expanded", String(open));
  $("convertKey").textContent = open ? "전환 취소" : "직접 저장으로 전환";
  $("convertHint").hidden = !open;
  $("replacementKey").setAttribute("aria-describedby", open ? "scope convertHint" : "scope");
}
$("convertKey").onclick = () => {
  if (byId(managedId)?.keyStorage !== "env") return;
  const open = $("privateKeyForm").hidden;
  showConversion(open);
  $("replacementKey").value = "";
  $("keyError").textContent = $("keyMessage").textContent = "";
  $("privateKeyForm").hidden = $("replacementKey").disabled = !open;
  $("deleteKey").hidden = true;
  $("saveKey").textContent = "저장하고 전환";
  if (open) $("replacementKey").focus();
};
function showPrivateKey(a) {
  $("convertKey").hidden = true;
  showConversion(false);
  shownKeyRevision = a.loginRevision;
  $("scope").textContent = a.hasPrivateKey
    ? "이 허브의 전용 폴더에 저장된 키입니다. 키를 교체하면 다음 호출부터 새 키를 사용합니다."
    : "저장된 키가 없습니다. 이 계정으로 호출하려면 새 키를 저장하세요.";
  $("saveKey").textContent = a.hasPrivateKey ? "키 교체" : "키 저장";
  $("deleteKey").hidden = !a.hasPrivateKey;
}
const managerTarget = (a) =>
  [providers[a.provider], a.alias, "호출 ID " + callId(a)].filter(Boolean).join(" · ");
async function changeKey(remove) {
  const a = byId(managedId);
  const convert = a.mode === "key" && a.keyStorage === "env" && !remove;
  if ((!convert && !isPrivateKey(a)) || $("saveKey").disabled || $("privateKeyForm").hidden) return;
  const input = $("replacementKey");
  const action = convert
    ? "이 계정을 직접 저장 방식으로 전환"
    : remove
      ? "저장된 키를 삭제"
      : a.hasPrivateKey
        ? "새 키로 교체"
        : "새 키를 저장";
  const detail = convert
    ? "새 키를 이 허브에 저장합니다. 호출 ID와 순서는 그대로 유지됩니다. 기존 환경 변수와 다른 계정에는 영향을 주지 않습니다."
    : remove
      ? "이 허브에서 키만 지웁니다. 계정과 호출 순서는 유지되며 공급자의 키는 폐기되지 않습니다."
      : "이 허브에 저장합니다. 저장한 키는 화면에서 다시 볼 수 없습니다.";
  $("keyMessage").textContent = $("keyError").textContent = "";
  if (!window.confirm(managerTarget(a) + "\n" + action + "하시겠어요?\n\n" + detail)) {
    input.value = "";
    return;
  }
  const version = dialogVersion;
  const data = {
    id: a.id,
    confirm: true,
    expectedRevision: shownKeyRevision,
    expectedRegistration: a.registration,
  };
  if (remove) input.value = "";
  $("convertKey").disabled = true;
  $("saveKey").disabled = $("deleteKey").disabled = input.disabled = $("removeAccount").disabled = true;
  $("keyMessage").textContent = remove ? "키 삭제 중…" : "키 저장 중…";
  try {
    await writeKey(convert ? "convert" : remove ? "delete" : "replace", data, remove ? null : input);
    if (version !== dialogVersion) return;
    const updated = byId(a.id);
    showManagedAccount(updated);
    showPrivateKey(updated);
    $("keyMessage").textContent = convert
      ? "직접 저장으로 전환했습니다. 기존 환경 변수는 유지됩니다."
      : remove
        ? "저장된 키를 삭제했습니다."
        : "새 키를 저장했습니다.";
  } catch (error) {
    if (version === dialogVersion) {
      $("keyMessage").textContent = "";
      $("keyError").textContent = writeError(error);
    }
  } finally {
    if (version === dialogVersion)
      $("convertKey").disabled =
        $("saveKey").disabled =
        $("deleteKey").disabled =
        input.disabled =
        $("removeAccount").disabled =
          false;
  }
}
$("privateKeyForm").onsubmit = (event) => {
  event.preventDefault();
  return changeKey(false);
};
$("deleteKey").onclick = () => changeKey(true);
$("removeAccount").onclick = async () => {
  const a = byId(managedId);
  if (pendingAction(a)) return;
  const scope = {
    local: "허브에서 연결 설정만 삭제합니다. 서버와 모델 파일은 유지됩니다.",
    system: "허브 등록만 삭제합니다. 기본 CLI의 로그인은 유지됩니다.",
    profile:
      "이 허브의 전용 프로필 폴더와 로그인 정보를 영구 삭제합니다. 공급자 로그아웃은 실행하지 않습니다.",
    key: isPrivateKey(a)
      ? "이 허브에 저장한 API 키도 삭제합니다. 공급자의 키는 폐기되지 않습니다."
      : "허브 등록만 삭제합니다. 환경 변수와 공급자의 키는 유지됩니다.",
  }[a.mode];
  if (
    !window.confirm(
      managerTarget(a) + "\n계정을 삭제하시겠어요?\n\n" + scope + "\n모든 호출 순서에서 이 계정이 빠집니다.",
    )
  )
    return;
  const version = dialogVersion;
  $("replacementKey").value = "";
  $("removeError").textContent = "";
  $("removeAccount").disabled = $("saveKey").disabled = $("deleteKey").disabled = true;
  try {
    const { warning } = await api("/api/remove", {
      id: a.id,
      confirm: true,
      expectedCallId: callId(a),
      expectedRegistration: a.registration,
    });
    snapshotRevision++;
    if (version === dialogVersion) $("manager").close();
    try {
      await request();
      notice(warning || "계정을 삭제했습니다.");
    } catch {
      notice((warning || "계정은 삭제했습니다.") + " 목록을 새로고침해 주세요.");
    }
  } catch (error) {
    if (version === dialogVersion) $("removeError").textContent = writeError(error);
  } finally {
    if (version === dialogVersion)
      $("removeAccount").disabled = $("saveKey").disabled = $("deleteKey").disabled = false;
  }
};
function clearSteps() {
  $("authSteps").hidden = $("authUrl").hidden = $("deviceStep").hidden = $("commandStep").hidden = true;
  $("authUrl").removeAttribute("href");
  $("authCode").textContent = $("authCommand").textContent = $("copyMessage").textContent = "";
}
function showAuth({ state, action, message, url, code, command }) {
  const pending = state === "pending";
  const job = authJobs.get(managedId);
  $("removeAccount").disabled = pending;
  $("authActions").hidden = byId(managedId).mode === "key" || pending;
  $("cancelAuth").hidden = !pending;
  $("cancelAuth").disabled = !!(pending && !job?.paused && (job?.waiting || job?.cancelling));
  $("cancelAuth").textContent = job?.paused ? "인증 상태 다시 확인" : "인증 취소";
  $("authTimeout").hidden = !pending || job?.paused;
  $("authError").textContent = state === "error" ? message || "인증을 완료하지 못했습니다." : "";
  $("authMessage").textContent =
    state === "error"
      ? ""
      : message ||
        (pending
          ? authLabels[action] + " 진행 중입니다."
          : state === "done"
            ? authLabels[action] + "을 완료했습니다."
            : "");
  const link = URL.canParse(url) ? new URL(url) : null;
  const safe = link?.protocol === "https:" && !link.username && !link.password;
  $("authUrl").hidden = !safe;
  if (safe) $("authUrl").href = link.href;
  else $("authUrl").removeAttribute("href");
  $("deviceStep").hidden = !code;
  $("commandStep").hidden = !command;
  $("authSteps").hidden = !safe && !code && !command;
  if ($("authCode").textContent !== (code || "") || $("authCommand").textContent !== (command || ""))
    $("copyMessage").textContent = "";
  if ($("authCode").textContent !== (code || "")) $("authCode").textContent = code || "";
  if ($("authCommand").textContent !== (command || "")) $("authCommand").textContent = command || "";
  $("commandHint").textContent =
    view.platform === "win32"
      ? "이 허브가 실행 중인 컴퓨터의 PowerShell에서 아래 명령을 실행하세요."
      : "허브를 실행 중인 서버의 터미널에서 아래 명령을 실행하세요. 원격 서버라면 먼저 SSH로 접속하세요.";
  $("checkLogin").textContent = action === "logout" ? "로그아웃 완료 확인" : "로그인 완료 확인";
}
for (const [buttonId, source] of [
  ["copyCode", "authCode"],
  ["copyCommand", "authCommand"],
]) {
  $(buttonId).onclick = async () => {
    const version = dialogVersion,
      text = $(source).textContent;
    try {
      await navigator.clipboard.writeText(text);
      if (version === dialogVersion && $(source).textContent === text)
        $("copyMessage").textContent = "복사했습니다.";
    } catch {
      if (version === dialogVersion && $(source).textContent === text)
        $("copyMessage").textContent = "자동 복사를 사용할 수 없습니다. 텍스트를 직접 선택해 복사하세요.";
    }
  };
}
function disableAuthActions(disabled) {
  for (const b of $("authActions").querySelectorAll("button")) b.disabled = disabled;
}
for (const [action, label] of Object.entries(authLabels)) {
  $(action === "logout" ? "providerLogout" : action).onclick = async () => {
    const id = managedId,
      version = dialogVersion;
    if (pendingAction(byId(id)) || byId(id).mode === "key") return;
    // The CLI may have switched people since the last dashboard refresh.
    disableAuthActions(true);
    $("authMessage").textContent = "현재 계정 정보를 확인하고 있습니다.";
    const fresh = await refreshIdentity(id);
    if (version !== dialogVersion || !$("manager").open) return;
    disableAuthActions(false);
    const a = byId(id);
    if (pendingAction(a)) return;
    $("authMessage").textContent = "";
    if (!fresh) {
      $("authError").textContent = "현재 계정을 확인하지 못했습니다. 잠시 후 다시 시도하세요.";
      return;
    }
    $("authError").textContent = "";
    const target = [a.alias, identities.get(a.id), "호출 ID " + callId(a)].filter(Boolean).join(" · ");
    const scope =
      a.mode === "system"
        ? "기본 CLI와 이 로그인을 사용하는 다른 프로그램에도 영향을 줍니다."
        : "이 전용 프로필의 로그인에만 영향을 줍니다.";
    const warning = action === "login" ? "" : "\n현재 로그인 정보와 저장된 API 키가 삭제될 수 있습니다.";
    const signOut =
      action === "relogin" ? "\n먼저 로그아웃합니다. 중간에 취소해도 기존 로그인은 복원되지 않습니다." : "";
    if (window.confirm(target + "\n" + label + "하시겠어요?\n\n" + scope + warning + signOut))
      runAuth(a.id, action, "start");
  };
}
$("cancelAuth").onclick = () => {
  const job = authJobs.get(managedId);
  if (job) runAuth(managedId, job.action, job.paused ? "status" : "cancel", true);
};
// Each poll supersedes the previous request. Never keep a device challenge in
// the job or a closed dialog, and never automatically replay a login or logout.
async function runAuth(id, action, op, resume = false) {
  const previous = authJobs.get(id);
  clearTimeout(previous?.timer);
  const job = {
    action,
    waiting: op !== "status",
    cancelling: op === "cancel" || previous?.cancelling,
    uncertain: previous?.uncertain,
    failures: resume ? 0 : previous?.failures || 0,
  };
  authJobs.set(id, job);
  if (!previous) {
    lastAuthChange.set(id, ++authRevision);
    clearIdentity(id);
    manualSteps.delete(id);
  }
  if (!previous || previous.paused) syncAccount(id);
  if (managedId === id && (op !== "status" || resume || !previous)) {
    showAuth({
      state: "pending",
      action,
      message: job.cancelling
        ? "취소 중입니다."
        : op === "status"
          ? "인증 상태를 확인하고 있습니다."
          : "인증을 준비하고 있습니다.",
    });
  }
  let result;
  try {
    const target = accountTarget(byId(id));
    result =
      op === "start"
        ? await api("/api/auth", { ...target, action, confirm: true })
        : await api("/api/auth/" + op, target);
  } catch (error) {
    if (authJobs.get(id) !== job) return;
    if (error.status === 409) {
      // A replaced registration has no job left to poll. Refresh even if a
      // preceding network failure left the original login outcome uncertain.
      authJobs.delete(id);
      lastAuthChange.set(id, ++authRevision);
      manualSteps.delete(id);
      clearIdentity(id);
      Object.assign(byId(id), { auth: null, authFallback: false });
      syncAccount(id);
      if (managedId === id) showAuth({ state: "error", action, message: error.message });
      try {
        await request("/api/summary", undefined, id);
      } catch {
        // The registration conflict still needs to be visible after a failed refresh.
      }
      notice(error.message);
      return;
    }
    if (op !== "start" || !error.status || error.status >= 500) {
      // A failed poll is not evidence of a failed login. Keep the account
      // locked until we have a result, with a bounded, user-restartable retry.
      job.waiting = false;
      if (op === "start") job.uncertain = true;
      if (op === "cancel") job.cancelling = false;
      job.paused = job.failures >= retryDelays.length;
      const message = job.paused
        ? "인증 상태를 확인하지 못했습니다. 서버 연결을 확인하고 다시 시도하세요."
        : op === "cancel"
          ? "취소 요청을 확인하지 못했습니다. 인증 상태를 다시 확인합니다."
          : "인증 상태를 다시 확인하고 있습니다.";
      if (managedId === id) showAuth({ state: "pending", action, message });
      if (job.paused) syncAccount(id);
      else job.timer = setTimeout(() => runAuth(id, action, "status"), retryDelays[job.failures++]);
      return;
    }
    result = { state: "error", action, message: error.message };
  }
  if (authJobs.get(id) !== job) return;
  job.waiting = false;
  if (result.state === "pending") {
    job.failures = 0;
    job.uncertain = false;
    if (result.action && result.action !== action) {
      job.action = result.action;
      job.cancelling = false;
      syncAccount(id);
    }
    if (managedId === id)
      showAuth(
        job.cancelling
          ? {
              state: "pending",
              action,
              message: "인증 작업을 취소하고 있습니다.",
            }
          : result,
      );
    job.timer = setTimeout(() => runAuth(id, job.action, "status"), 1500);
    return;
  }
  authJobs.delete(id);
  lastAuthChange.set(id, ++authRevision);
  const a = byId(id);
  Object.assign(a, {
    auth: null,
    status: "unchecked",
    checkedAt: null,
    limits: null,
  });
  if (
    job.uncertain ||
    result.loginRevision < a.loginRevision ||
    (result.state === "idle" && !result.command) ||
    (result.action && result.action !== action)
  ) {
    result = {
      state: "error",
      action,
      message: "인증 결과를 확인할 수 없습니다. 현재 계정 상태를 확인하세요.",
    };
  }
  if (result.command) {
    const { state, message, command } = result;
    manualSteps.set(id, { state, action, message, command });
  }
  syncAccount(id);
  if (managedId === id && $("manager").open) showAuth(result);
  else {
    const message =
      result.message || (result.state === "done" ? authLabels[action] + " 완료" : "인증 결과를 확인하세요.");
    backgroundNotices.push(
      callId(byId(id)) + " · " + message + (result.command ? " ‘터미널 안내’를 확인하세요." : ""),
    );
    flushNotices();
  }
  try {
    await request("/api/summary", undefined, id);
    if (managedId === id) showManagedAccount(byId(id));
  } catch (error) {
    if (managedId === id && !authJobs.has(id))
      $("authError").textContent = "최신 계정 상태를 불러오지 못했습니다. 새로고침하세요.";
    else notice(error.message);
  }
}
$("checkLogin").onclick = async () => {
  const id = managedId;
  const version = dialogVersion;
  const manual = manualSteps.get(id);
  if (!manual || pendingAction(byId(id))) return;
  $("checkLogin").disabled = true;
  try {
    await request("/api/probe", accountTarget(byId(id)));
    if (manualSteps.get(id) !== manual || pendingAction(byId(id))) return;
    const a = byId(id);
    const verified =
      manual.action === "logout"
        ? a.status === "login-required"
        : ["ready", "file-present", "plugin-missing", "quota-exhausted"].includes(a.status);
    if (verified) {
      manualSteps.delete(id);
      syncAccount(id);
      if (managedId === id) clearSteps();
    }
    if (version !== dialogVersion) return;
    showManagedAccount(a);
    $("authMessage").textContent = "현재 상태 · " + (states[a.status] || a.status);
    $("authError").textContent = "";
  } catch (error) {
    if (version === dialogVersion && manualSteps.get(id) === manual)
      $("authError").textContent = error.message;
  } finally {
    if (version === dialogVersion) $("checkLogin").disabled = false;
  }
};
function purposeName(provider, purpose) {
  if (provider === "antigravity" && purpose === "image") return "Nano Banana · 이미지 생성·편집";
  return purposes[purpose] || purpose;
}
function setPurpose() {
  const provider = $("service").value;
  options(
    $("purpose"),
    per[provider].map((k) => [k, purposeName(provider, k)]),
  );
  loadOrder();
}
// A null draft restores automatic selection. An empty array explicitly excludes every account.
function selectedRoute() {
  if (routeDrafts.has(currentRoute())) return routeDrafts.get(currentRoute());
  return view?.routes.find((r) => r.provider === $("service").value && r.purpose === $("purpose").value)
    ?.order;
}
function loadOrder() {
  cancelOrderDrag?.();
  const p = $("service").value,
    t = $("purpose").value;
  const agyImage = p === "antigravity" && t === "image";
  const list = (view?.accounts || []).filter(
    (a) =>
      a.provider === p &&
      ((!agyImage && !["analysis", "audio", "sound"].includes(t)) || ["profile", "system"].includes(a.mode)),
  );
  const group = view?.defaultBilling?.[p]?.[t];
  const manual = selectedRoute();
  const defaults = list.filter(
    (a) => a.enabled && (a.mode === "local" || group === (a.mode === "key" ? "api" : "login")),
  );
  order = manual ? [...manual] : defaults.map((a) => a.id);
  const remaining = list.filter((a) => !order.includes(a.id));
  $("order").replaceChildren(...order.map((id, i) => orderRow(byId(id), i)));
  $("available").replaceChildren(...remaining.map((a) => orderRow(a, -1)));
  $("excluded").hidden = !remaining.length;
  const dirty = routeDrafts.has(currentRoute());
  const excludedAll = manual?.length === 0;
  $("orderMode").textContent =
    (excludedAll ? "모두 제외" : manual ? "직접 지정" : "기본 순서") + (dirty ? " · 저장 전" : "");
  $("resetOrder").disabled = !manual;
  $("save").disabled =
    savingRoutes.has(currentRoute()) || (manual && order.length > 128) || (!list.length && !dirty);
  $("save").textContent = dirty ? (excludedAll ? "모두 제외하고 저장" : "변경한 순서 저장") : "순서 저장";
  $("orderNotice").textContent = "";
  if (!order.length) {
    const text = manual
      ? dirty
        ? "저장하면 이 기능에서 계정을 자동으로 선택하지 않습니다."
        : "이 기능에서 모든 계정을 제외했습니다. 계정을 추가하거나 기본 순서로 복원하세요."
      : !list.length
        ? "이 기능에 등록된 계정이 없습니다."
        : "기본 순서에 사용 가능한 계정이 없습니다.";
    $("order").append(node("p", text, "empty"));
  }
  const groups = new Set(order.map((id) => byId(id).mode === "key"));
  const billing = $("billing");
  billing.classList.toggle("paid", groups.has(true));
  if (manual && order.length > 128) billing.textContent = "직접 지정할 수 있는 계정은 최대 128개입니다.";
  else if (p === "local") billing.textContent = $("localRouting").textContent.trim();
  else if (t === "sound")
    billing.textContent =
      "공식 Sound 플러그인이 연결된 Codex 로그인만 사용합니다. 생성 요청을 보낸 뒤에는 다른 계정으로 다시 생성하지 않습니다.";
  else if (t === "audio") billing.textContent = "오디오 분석은 선택한 서비스의 로그인 계정만 사용합니다.";
  else if (t === "analysis") billing.textContent = "영상 분석은 Codex 로그인 계정만 사용합니다.";
  else if (agyImage)
    billing.textContent =
      "Gemini 또는 Nano Banana를 지정한 요청에만 이 순서를 적용합니다. agy 로그인 계정만 사용합니다.";
  else if (groups.size > 1)
    billing.textContent =
      "로그인 계정과 API 키를 함께 사용합니다. API 키로 전환하면 별도 요금이 발생할 수 있습니다.";
  else if (groups.has(true)) billing.textContent = "API 키만 사용합니다. 별도 요금이 발생할 수 있습니다.";
  else if (!manual && group === "login" && !order.length)
    billing.textContent = "로그인 계정이 모두 꺼져 있습니다. API 키로 자동 전환하지 않습니다.";
  else if (order.length)
    billing.textContent = manual
      ? "목록에 있는 로그인 계정만 사용합니다."
      : "우선순위 숫자가 낮은 로그인 계정부터 사용합니다.";
  else billing.textContent = "";
}
function editOrder(next, message, focusId) {
  routeDrafts.set(currentRoute(), next);
  loadOrder();
  $("orderNotice").textContent = message;
  if (focusId) $(focusId)?.focus();
}
function moveAccount(from, to, focusId) {
  if (from === to) return;
  const next = [...order];
  const [id] = next.splice(from, 1);
  next.splice(to, 0, id);
  editOrder(next, callId(byId(id)) + " 계정을 " + (to + 1) + "번째로 옮겼습니다.", focusId);
}
function orderRow(a, index) {
  const included = index >= 0;
  const row = node("div", undefined, "orderRow");
  row.dataset.id = a.id;
  row.setAttribute("role", "listitem");
  if (included) {
    const handle = node("span", undefined, "dragHandle");
    handle.setAttribute("aria-hidden", "true");
    handle.title = "드래그해서 이동";
    if (order.length > 1) handle.onpointerdown = (event) => startOrderDrag(event, index);
    else handle.classList.add("inactive");
    row.append(handle, node("b", index + 1, "rank"));
  }
  row.append(accountInfo(a));
  const controls = node("div", undefined, "orderActions");
  if (!a.enabled) controls.append(node("span", "꺼짐", "badge"));
  if (included) {
    for (const [delta, icon, label] of [
      [-1, "↑", "위로"],
      [1, "↓", "아래로"],
    ]) {
      const to = index + delta;
      const b = button(icon, () => {
        const direction = to + delta < 0 || to + delta >= order.length ? -delta : delta;
        moveAccount(index, to, "move" + direction + "-" + a.id);
      });
      b.id = "move" + delta + "-" + a.id;
      b.disabled = to < 0 || to >= order.length;
      b.setAttribute("aria-label", callId(a) + " " + label);
      b.title = label + " 이동";
      controls.append(b);
    }
  }
  const select = button(
    included ? "제외" : "추가",
    () => {
      const next = included ? order.filter((id) => id !== a.id) : [...order, a.id];
      const nextId = included ? (next[Math.min(index, next.length - 1)] ?? a.id) : a.id;
      editOrder(
        next,
        callId(a) + (included ? " 계정을 제외했습니다." : " 계정을 추가했습니다."),
        "select-" + nextId,
      );
    },
    included ? "small exclude" : "small",
  );
  select.id = "select-" + a.id;
  select.title = callId(a) + (included ? " 계정을 이 기능에서만 제외" : " 계정을 맨 아래에 추가");
  controls.append(select);
  row.append(controls);
  return row;
}
function startOrderDrag(event, from) {
  if (!event.isPrimary || event.button !== 0) return;
  cancelOrderDrag?.();
  const handle = event.currentTarget;
  const list = $("order");
  const rows = [...list.children];
  const original = order;
  const pointer = event.pointerId;
  handle.setPointerCapture(pointer);
  rows[from].classList.add("dragging");
  let to = from,
    marker,
    scrollFrame;
  function scrollAtEdge(e) {
    const step = e.clientY < 48 ? -12 : e.clientY > innerHeight - 48 ? 12 : 0;
    if (!step || (step < 0 ? to === 0 : to === rows.length - 1)) return;
    scrollFrame = requestAnimationFrame(() => {
      const previous = scrollY;
      window.scrollBy(0, step);
      if (scrollY !== previous) update(e);
    });
  }
  function update(e) {
    if (e.pointerId !== pointer) return;
    cancelAnimationFrame(scrollFrame);
    marker?.classList.remove("dropBefore", "dropAfter");
    to = from;
    for (const [i, row] of rows.entries()) {
      const rect = row.getBoundingClientRect();
      const middle = rect.top + rect.height / 2;
      if (i < from && e.clientY <= middle) {
        to = i;
        break;
      }
      if (i > from && e.clientY >= middle) to = i;
    }
    marker = rows[to];
    if (to !== from) marker.classList.add(to < from ? "dropBefore" : "dropAfter");
    if (e.type === "pointermove") scrollAtEdge(e);
  }
  function finish(e) {
    if (e.pointerId !== undefined && e.pointerId !== pointer) return;
    if (e.type === "keydown" && e.key !== "Escape") return;
    if (e.type === "pointerup") update(e);
    cancelAnimationFrame(scrollFrame);
    cancelOrderDrag = undefined;
    marker?.classList.remove("dropBefore", "dropAfter");
    rows[from].classList.remove("dragging");
    handle.onpointermove = handle.onpointerup = handle.onpointercancel = handle.onlostpointercapture = null;
    document.removeEventListener("keydown", finish);
    window.removeEventListener("blur", finish);
    if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
    if (e.type === "pointerup" && original === order) moveAccount(from, to);
  }
  handle.onpointermove = update;
  cancelOrderDrag = () => finish({ type: "cancel" });
  window.addEventListener("blur", finish);
  handle.onpointerup = handle.onpointercancel = handle.onlostpointercapture = finish;
  document.addEventListener("keydown", finish);
}
$("resetOrder").onclick = () => editOrder(null, "저장하면 기본 우선순위를 따릅니다.");
$("service").onchange = setPurpose;
$("purpose").onchange = loadOrder;
$("save").onclick = async () => {
  const routeKey = currentRoute(),
    draft = routeDrafts.get(routeKey),
    manual = selectedRoute();
  if (savingRoutes.has(routeKey)) return;
  savingRoutes.add(routeKey);
  try {
    $("save").disabled = true;
    await request("/api/routes", {
      provider: $("service").value,
      purpose: $("purpose").value,
      expectedRouteRevision: view.routeRevisions?.[$("service").value],
      order: manual ?? [],
      ...(manual?.length === 0 ? { excludeAll: true } : {}),
    });
    if (routeDrafts.get(routeKey) === draft) routeDrafts.delete(routeKey);
    notice("호출 순서를 저장했습니다.");
  } catch (e) {
    notice(e.message);
  } finally {
    savingRoutes.delete(routeKey);
    loadOrder();
  }
};
function mode() {
  const local = $("provider").value === "local";
  $("mode").disabled = local;
  $("mode").querySelector('[value="local"]').hidden = !local;
  if (local) $("mode").value = "local";
  else if ($("mode").value === "local") $("mode").value = "profile";
  setNewLocal(local ? {} : null);
  $("mode").querySelector('[value="key"]').disabled = $("provider").value === "antigravity";
  if ($("provider").value === "antigravity" && $("mode").value === "key") $("mode").value = "profile";
  const m = $("mode").value;
  const direct = m === "key" && $("keyStorage").value === "private";
  const env = m === "key" && !direct;
  $("keyOptions").hidden = m !== "key";
  $("ref").hidden = $("create").elements.keyRef.disabled = !env;
  $("create").elements.keyRef.required = env;
  $("privateEntry").hidden = $("newKey").disabled = !direct;
  $("newKey").required = direct;
  $("newKey").value = "";
  $("formError").textContent = "";
  $("register").textContent = direct ? "키 저장 및 계정 등록" : "계정 등록";
  $("hint").textContent = {
    local: "허브와 같은 기기의 서버에 연결합니다. SSH로 접속했다면 localhost는 원격 서버를 가리킵니다.",
    profile: "등록 후 계정 목록에서 로그인하세요. 기존 기본 CLI 로그인과 별개로 관리합니다.",
    system: "이 운영체제 사용자의 기본 로그인 경로를 참조합니다. 서비스마다 하나만 등록할 수 있습니다.",
    key: "이 계정으로 호출하면 별도 API 요금이 발생할 수 있습니다. 등록 후 호출 순서를 확인하세요.",
  }[m];
}
function suggestId() {
  const input = $("create").elements.namedItem("id");
  if (!input.value || input.value === input.dataset.suggestion) {
    input.value = input.dataset.suggestion = view?.suggestedIds?.[$("provider").value] ?? "";
  }
}
$("mode").onchange = $("keyStorage").onchange = mode;
$("provider").onchange = () => {
  mode();
  suggestId();
};
function openAdd(provider) {
  $("create").reset();
  if (provider !== "all") $("provider").value = provider;
  suggestId();
  $("formError").textContent = "";
  mode();
  $("dialog").showModal();
}
$("add").onclick = () => openAdd(filter);
$("addLocal").onclick = () => openAdd("local");
$("cancel").onclick = () => $("dialog").close();
$("create").onsubmit = async (e) => {
  e.preventDefault();
  if ($("register").disabled) return;
  const data = Object.fromEntries(new FormData(e.target));
  if (data.provider === "local") {
    data.mode = "local";
    data.modelAlias = data.modelAlias.trim();
    if (!data.modelAlias) delete data.modelAlias;
    if (!data.effort) delete data.effort;
  }
  data.priority = Number(data.priority);
  const direct = data.mode === "key" && $("keyStorage").value === "private";
  $("formError").textContent = "";
  $("register").disabled = true;
  try {
    if (direct) await writeKey("add", data, $("newKey"));
    else await request("/api/accounts", data);
    filter = "all";
    collapsed.delete(data.provider);
    renderGroups();
    $("dialog").close();
    if (data.mode !== "local" || $("settings").hidden || $("localPanel").hidden) openTab("accounts");
    notice(
      data.mode === "profile"
        ? "계정을 등록했습니다. 목록에서 ‘로그인 · 관리’를 누르세요."
        : "계정을 등록했습니다.",
    );
  } catch (err) {
    $("formError").textContent = direct ? writeError(err) : err.message;
  } finally {
    $("register").disabled = false;
  }
};
const settings = createSettings({
  providers,
  api,
  notice,
  node,
  providerIcon,
});
function openTab(tab, provider) {
  document.querySelectorAll("[data-tab]").forEach((x) => {
    const active = x.dataset.tab === tab;
    x.classList.toggle("active", active);
    x.setAttribute("aria-pressed", String(active));
    $(x.dataset.tab).hidden = !active;
  });
  if (tab === "settings") {
    settings.show(provider);
    if (provider) $("settings").scrollIntoView({ block: "nearest" });
  }
}
document.querySelectorAll("[data-tab]").forEach((b) => (b.onclick = () => openTab(b.dataset.tab)));
async function connect() {
  $("retry").hidden = true;
  $("connection").textContent = "계정 목록을 불러오는 중입니다.";
  try {
    await request();
  } catch {
    $("connection").textContent = "계정 목록을 불러오지 못했습니다. 로컬 서버가 실행 중인지 확인하세요.";
    $("retry").hidden = false;
  }
}
$("retry").onclick = connect;
$("reload").onclick = () => {
  if (!$("settings").hidden) settings.reload();
  request().catch((e) => notice(e.message));
};
for (const id of ["provider", "service"]) options($(id), Object.entries(providers));
setPurpose();
connect();
