const $ = (id) => document.getElementById(id);
const providers = {
  codex: "Codex",
  claude: "Claude",
  antigravity: "Antigravity",
  grok: "Grok",
  muse: "Muse Code",
};
const purposes = {
  chat: "대화",
  image: "이미지 생성·편집",
  analysis: "영상 분석",
  video: "영상 생성",
  search: "X 검색",
};
const per = {
  codex: ["chat", "analysis", "image"],
  claude: ["chat"],
  antigravity: ["chat"],
  grok: ["chat", "search", "video"],
  muse: ["chat", "video"],
};
const modes = { profile: "전용 프로필", key: "API 키", system: "기본 CLI" };
const states = {
  ready: "로그인 확인",
  "key-present": "키 설정됨",
  "file-present": "인증 파일 있음",
  "login-required": "로그인 필요",
  "key-missing": "키 누락",
  "cli-missing": "CLI 미설치",
  unchecked: "미확인",
  "probe-error": "확인 실패",
  "api-login": "API 키로 별도 등록 필요",
  "plugin-missing": "영상 플러그인 필요",
  "quota-exhausted": "사용 한도 도달",
  ok: "성공",
  error: "오류",
  skipped: "건너뜀",
};
const routeDrafts = new Map();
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
function button(label, action, cl = "small") {
  const b = node("button", label, cl);
  b.type = "button";
  b.onclick = async () => {
    b.disabled = true;
    try {
      await action();
    } catch (e) {
      notice(e.message);
    } finally {
      b.disabled = false;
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
  });
  const json = await r.json();
  if (!r.ok) throw Error(json.error);
  return json;
}
async function request(url = "/api/summary", data, identityId) {
  view = await api(url, data);
  if (url === "/api/probe" || url === "/api/accounts") identityId = data.id;
  // A completed login or probe may have changed the person behind the same ID.
  if (identityId) identities.delete(identityId);
  render();
  $("main").hidden = false;
  $("startup").hidden = true;
  for (const a of view.accounts) {
    if (a.mode === "key") continue;
    if (identityId ? a.id === identityId : url === "/api/summary") refreshIdentity(a.id);
  }
}
const identities = new Map();
const lookups = new Map();
const byId = (id) => view.accounts.find((a) => a.id === id);
async function refreshIdentity(id) {
  const lookup = api("/api/identity", { id });
  lookups.set(id, lookup);
  const result = await lookup.catch(() => null);
  if (lookups.get(id) !== lookup) return;
  lookups.delete(id);
  identities.set(id, result?.identity || null);
  // Preserve focus, number inputs and unsaved route order while CLIs respond.
  for (const el of document.querySelectorAll(".accountName")) {
    if (el.dataset.id === id) showName(el, byId(id));
  }
}
function showName(el, a) {
  const name = a.mode === "key" ? a.keyRef : identities.get(a.id);
  el.replaceChildren();
  if (name) el.append(node("b", name));
  if (a.alias && name !== a.alias) el.append(node("b", a.alias, name ? "alias" : ""));
  if (!name && !a.alias) {
    if (!identities.has(a.id)) el.append(node("span", "계정 정보 확인 중…"));
    else if (!["unchecked", "login-required"].includes(a.status))
      el.append(node("span", "사용자 정보 없음 · 별칭 설정 가능"));
  }
}
function accountInfo(a) {
  const info = node("div", undefined, "identity accountInfo");
  const name = node("div", undefined, "accountName");
  name.dataset.id = a.id;
  showName(name, a);
  const meta = node("div", undefined, "accountMeta");
  meta.append(node("strong", a.id), node("span", providers[a.provider] + " · " + modes[a.mode]));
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
  $("stats").replaceChildren(
    ...[
      ["활성 계정", view.accounts.filter((a) => a.enabled).length + " / " + view.accounts.length],
      ["실행", totals[0]],
      ["성공", totals[1]],
      ["건너뜀", totals[2]],
    ].map(([name, n]) => {
      const c = node("article");
      c.append(node("span", name), node("strong", n));
      return c;
    }),
  );
  $("filters").replaceChildren(
    ...Object.entries({ all: "전체", ...providers }).map(([k, v]) =>
      button(
        v,
        () => {
          filter = k;
          render();
        },
        filter === k ? "chip chosen" : "chip",
      ),
    ),
  );
  const rows = view.accounts.filter((a) => filter === "all" || a.provider === filter);
  $("rows").replaceChildren(...rows.map(account));
  if (!rows.length)
    $("rows").append(node("p", "등록된 계정이 없습니다. 계정 추가를 눌러 연결해 보세요.", "empty"));
  $("recent").replaceChildren(
    ...view.recent.map((e) => {
      const row = node("div", undefined, "row activity");
      row.append(
        node("span", new Date(e.at).toLocaleString("ko-KR")),
        node("strong", e.accountId),
        node("span", purposes[e.purpose] || e.purpose),
        node("b", states[e.status] || e.status, "badge " + e.status),
        node("span", e.elapsed + " ms"),
      );
      return row;
    }),
  );
  if (!view.recent.length) $("recent").append(node("p", "첫 호출이 완료되면 여기에 기록됩니다.", "empty"));
  loadOrder();
}
function account(a) {
  const row = node("div", undefined, "row account" + (a.enabled ? "" : " off"));
  const mark = node("b", providers[a.provider][0], "mark " + a.provider);
  const id = accountInfo(a);
  const status = node("div", undefined, "identity");
  status.append(
    node("b", states[a.status] || a.status, "badge " + a.status),
    node("span", a.checkedAt ? new Date(a.checkedAt).toLocaleString("ko-KR") : "검사 전"),
  );
  if (a.provider === "codex" && a.mode !== "key") {
    const text = [a.limits?.primary, a.limits?.secondary]
      .filter(Boolean)
      .map((w) => (w.minutes ? Math.round(w.minutes / 60) + "h " : "") + w.usedPercent + "%")
      .join(" · ");
    const limits = button(
      text ? "사용 " + text : "사용 한도 조회",
      async () => {
        limits.textContent = "한도 확인 중";
        try {
          await request("/api/limits", { id: a.id });
        } finally {
          limits.textContent = text ? "사용 " + text : "사용 한도 조회";
        }
      },
      "limit",
    );
    limits.title = a.limits
      ? "조회 시각 " + new Date(a.limits.checkedAt).toLocaleString("ko-KR")
      : "Codex에서 최신 한도를 읽습니다.";
    status.append(limits);
  }
  if (a.cooling) status.append(node("span", "재시도 대기 중"));
  const num = node("input");
  num.type = "number";
  num.min = "0";
  num.max = "9999";
  num.value = a.priority;
  num.setAttribute("aria-label", a.id + " 우선순위");
  num.onchange = async () => {
    try {
      if (!num.value || !num.checkValidity()) throw Error("0에서 9999 사이의 숫자를 입력하세요.");
      await request("/api/update", { id: a.id, patch: { priority: Number(num.value) } });
    } catch (e) {
      num.value = a.priority;
      notice(e.message);
    }
  };
  const rank = node("label", "우선순위", "priority");
  rank.append(num);
  const check = button("상태 확인", async () => {
    check.textContent = "확인 중";
    try {
      await request("/api/probe", { id: a.id });
    } finally {
      check.textContent = "상태 확인";
    }
  });
  const actions = node("div", undefined, "actions");
  const manage = button(manageLabel(a), () => openManager(a.id), "small manage");
  manage.dataset.id = a.id;
  manage.setAttribute("aria-haspopup", "dialog");
  actions.append(check, manage);
  const toggle = button(
    a.enabled ? "사용 중" : "꺼짐",
    () => request("/api/update", { id: a.id, patch: { enabled: !a.enabled } }),
    "switch",
  );
  toggle.setAttribute("aria-pressed", String(a.enabled));
  toggle.setAttribute("aria-label", a.id + " 활성화");
  toggle.title = "허브 호출만 켜거나 끕니다. 로그인 상태는 유지됩니다.";
  row.append(mark, id, status, rank, actions, toggle);
  return row;
}
const authLabels = { login: "로그인", relogin: "재로그인", logout: "로그아웃" };
const authJobs = new Map();
let managedId;
function manageLabel(a) {
  const action = authJobs.get(a.id)?.action || a.auth;
  if (action) return authLabels[action] + " 진행 중";
  return a.mode !== "key" &&
    (a.status === "login-required" || (a.mode === "profile" && a.status === "unchecked"))
    ? "로그인 · 관리"
    : "계정 관리";
}
function showManagedAccount(a) {
  const status = node("b", states[a.status] || a.status, "badge " + a.status);
  $("managedAccount").replaceChildren(accountInfo(a), status);
  const signedIn = ["ready", "file-present", "api-login", "plugin-missing", "quota-exhausted"].includes(
    a.status,
  );
  $("login").classList.toggle("small", signedIn);
  $("relogin").classList.toggle("small", !signedIn);
}
function openManager(id) {
  managedId = id;
  const a = byId(id);
  showManagedAccount(a);
  $("alias").value = a.alias || "";
  $("aliasMessage").textContent = "";
  $("signInTitle").textContent = a.mode === "key" ? "API 키 연결" : "로그인 관리";
  $("scope").textContent = {
    system:
      "허브가 실행되는 컴퓨터의 기본 CLI와 로그인을 공유합니다. 허브 호출만 중단하려면 목록에서 ‘사용 중’을 끄세요.",
    profile: "이 전용 프로필의 로그인만 변경합니다. 허브 호출만 중단하려면 목록에서 ‘사용 중’을 끄세요.",
    key:
      "서버의 환경 변수 " +
      a.keyRef +
      "에서 키를 읽습니다. 키를 변경한 뒤 서비스를 다시 시작하세요. 별칭에는 키 값을 입력하지 마세요.",
  }[a.mode];
  const action = authJobs.get(id)?.action || a.auth;
  showAuth(action ? { state: "pending", action } : { state: "idle" });
  $("manager").showModal();
  if (action && !authJobs.has(id)) runAuth(id, action, "status");
}
$("closeManager").onclick = () => $("manager").close();
$("manager").onclose = () => {
  managedId = undefined;
  clearSteps();
};
$("aliasForm").onsubmit = async (event) => {
  event.preventDefault();
  const id = managedId;
  $("saveAlias").disabled = true;
  try {
    await request("/api/alias", { id, alias: $("alias").value.trim() });
    if (id !== managedId) return;
    showManagedAccount(byId(id));
    $("aliasMessage").textContent = "별칭을 저장했습니다.";
  } catch (error) {
    if (id === managedId) $("aliasMessage").textContent = error.message;
  } finally {
    $("saveAlias").disabled = false;
  }
};
$("alias").oninput = () => ($("aliasMessage").textContent = "");
function clearSteps() {
  $("authSteps").hidden = $("authUrl").hidden = $("deviceStep").hidden = $("commandStep").hidden = true;
  $("authUrl").removeAttribute("href");
  $("authCode").textContent = $("authCommand").textContent = $("copyMessage").textContent = "";
}
function showAuth({ state, action, message, url, code, command }) {
  const pending = state === "pending";
  $("authActions").hidden = byId(managedId).mode === "key" || pending;
  $("cancelAuth").hidden = !pending;
  $("authTimeout").hidden = !pending;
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
    try {
      await navigator.clipboard.writeText($(source).textContent);
      $("copyMessage").textContent = "복사했습니다.";
    } catch {
      $("copyMessage").textContent = "자동 복사를 사용할 수 없습니다. 텍스트를 직접 선택해 복사하세요.";
    }
  };
}
for (const [action, label] of Object.entries(authLabels)) {
  $(action === "logout" ? "providerLogout" : action).onclick = () => {
    const a = byId(managedId);
    const target = [identities.get(a.id), a.alias, a.id].filter(Boolean).join(" · ");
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
  const action = authJobs.get(managedId)?.action || byId(managedId).auth;
  runAuth(managedId, action, "cancel");
};
// Closing the dialog leaves the provider running. Reopening joins its next poll.
async function runAuth(id, action, op) {
  clearTimeout(authJobs.get(id)?.timer);
  const job = { action };
  authJobs.set(id, job);
  if (managedId === id && op !== "status") {
    showAuth({
      state: "pending",
      action,
      message: op === "cancel" ? "취소 중입니다." : "인증을 준비하고 있습니다.",
    });
    $("cancelAuth").disabled = true;
  }
  const rowButton = document.querySelector('.manage[data-id="' + id + '"]');
  if (rowButton) rowButton.textContent = manageLabel(byId(id));
  let result;
  try {
    result =
      op === "start"
        ? await api("/api/auth", { id, action, confirm: true })
        : await api("/api/auth/" + op, { id });
  } catch (error) {
    result = { state: "error", action, message: error.message };
  }
  // A cancel request can overtake an in-flight poll.
  if (authJobs.get(id) !== job) return;
  if (managedId === id) {
    $("cancelAuth").disabled = false;
    showAuth(result);
  }
  if (result.state === "pending") {
    job.timer = setTimeout(() => runAuth(id, action, "status"), 1500);
    return;
  }
  authJobs.delete(id);
  try {
    await request("/api/summary", undefined, id);
    if (managedId === id) showManagedAccount(byId(id));
  } catch (error) {
    if (managedId === id) $("authError").textContent = error.message;
    else notice(error.message);
  }
}
$("checkLogin").onclick = async () => {
  const id = managedId;
  $("checkLogin").disabled = true;
  try {
    await request("/api/probe", { id });
    if (managedId !== id) return;
    const a = byId(id);
    showManagedAccount(a);
    $("authMessage").textContent = "현재 상태 · " + (states[a.status] || a.status);
    $("authError").textContent = "";
  } catch (error) {
    if (managedId === id) $("authError").textContent = error.message;
  } finally {
    $("checkLogin").disabled = false;
  }
};
function setPurpose() {
  options(
    $("purpose"),
    per[$("service").value].map((k) => [k, purposes[k]]),
  );
  loadOrder();
}
function loadOrder() {
  const p = $("service").value,
    t = $("purpose").value;
  order = [
    ...(routeDrafts.get(currentRoute()) ??
      view?.routes.find((r) => r.provider === p && r.purpose === t)?.order ??
      []),
  ];
  renderOrder();
}
function renderOrder() {
  const p = $("service").value,
    t = $("purpose").value;
  const list = (view?.accounts || []).filter(
    (a) => a.provider === p && !(t === "analysis" && a.mode === "key"),
  );
  const choices = [...order, ...list.filter((a) => !order.includes(a.id)).map((a) => a.id)];
  $("save").textContent = routeDrafts.has(currentRoute()) ? "변경한 순서 저장" : "순서 저장";
  const target = $("order");
  target.replaceChildren();
  for (const id of choices) {
    const a = list.find((x) => x.id === id);
    if (!a) continue;
    const i = order.indexOf(id);
    const row = node("div", undefined, "orderRow");
    row.append(node("b", i < 0 ? "–" : String(i + 1), "rank"), accountInfo(a));
    if (!a.enabled) row.append(node("span", "꺼짐", "badge"));
    if (i >= 0) {
      for (const [delta, icon] of [
        [-1, "↑"],
        [1, "↓"],
      ]) {
        const j = i + delta;
        const b = button(icon, () => {
          [order[i], order[j]] = [order[j], order[i]];
          routeDrafts.set(currentRoute(), [...order]);
          renderOrder();
        });
        b.disabled = j < 0 || j >= order.length;
        b.setAttribute("aria-label", id + (delta < 0 ? " 위로" : " 아래로"));
        row.append(b);
      }
    }
    row.append(
      button(i < 0 ? "추가" : "제외", () => {
        if (i < 0) order.push(id);
        else order.splice(i, 1);
        routeDrafts.set(currentRoute(), [...order]);
        renderOrder();
      }),
    );
    target.append(row);
  }
  if (!choices.length) target.append(node("p", "호환되는 계정이 없습니다.", "empty"));
  const mixed = new Set(list.filter((a) => order.includes(a.id)).map((a) => a.mode === "key")).size > 1;
  $("billing").textContent = mixed
    ? "API 키와 로그인 계정을 함께 사용합니다. 폴백 시 별도 과금이 발생할 수 있습니다."
    : order.length
      ? "요청을 제출했는지 불분명하면 자동 재시도를 중단합니다."
      : "기본 우선순위 순으로 같은 과금 방식의 계정만 사용합니다.";
}
$("service").onchange = setPurpose;
$("purpose").onchange = loadOrder;
$("save").onclick = async () => {
  try {
    const routeKey = currentRoute(),
      draft = routeDrafts.get(routeKey);
    await request("/api/routes", {
      provider: $("service").value,
      purpose: $("purpose").value,
      order: [...order],
    });
    if (routeDrafts.get(routeKey) === draft) routeDrafts.delete(routeKey);
    loadOrder();
    notice("호출 순서를 저장했습니다.");
  } catch (e) {
    notice(e.message);
  }
};
function mode() {
  $("mode").querySelector('[value="key"]').disabled = $("provider").value === "antigravity";
  if ($("provider").value === "antigravity" && $("mode").value === "key") $("mode").value = "profile";
  const m = $("mode").value;
  $("ref").hidden = m !== "key";
  $("create").elements.keyRef.required = m === "key";
  $("create").elements.keyRef.disabled = m !== "key";
  $("hint").textContent = {
    profile: "등록 후 계정 목록에서 로그인하세요. 기존 기본 CLI 로그인과 별개로 관리합니다.",
    system: "이 운영체제 사용자의 기본 로그인 경로를 참조합니다. 서비스마다 하나만 등록할 수 있습니다.",
    key: "키 값은 입력하지 마세요. 서버가 환경 변수에서 읽습니다.",
  }[m];
}
$("mode").onchange = $("provider").onchange = mode;
$("add").onclick = () => {
  $("create").reset();
  $("formError").textContent = "";
  mode();
  $("dialog").showModal();
};
$("cancel").onclick = () => $("dialog").close();
$("create").onsubmit = async (e) => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target));
  data.priority = Number(data.priority);
  try {
    filter = "all";
    await request("/api/accounts", data);
    $("dialog").close();
    document.querySelector('[data-tab="accounts"]').click();
    notice(
      data.mode === "profile"
        ? "계정을 등록했습니다. 목록에서 ‘로그인 · 관리’를 누르세요."
        : "계정을 등록했습니다.",
    );
  } catch (err) {
    $("formError").textContent = err.message;
  }
};
document.querySelectorAll("[data-tab]").forEach(
  (b) =>
    (b.onclick = () => {
      document.querySelectorAll("[data-tab]").forEach((x) => {
        x.classList.toggle("active", x === b);
        $(x.dataset.tab).hidden = x !== b;
      });
    }),
);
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
$("reload").onclick = () => request().catch((e) => notice(e.message));
for (const id of ["provider", "service"]) options($(id), Object.entries(providers));
setPurpose();
connect();
