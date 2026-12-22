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
let generation = 0;
const routeDrafts = new Map();
const currentRoute = () => $("service").value + "/" + $("purpose").value;
let view,
  filter = "all",
  order = [],
  timer;
let token = sessionStorage.getItem("hub") || "";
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
function lock() {
  generation++;
  routeDrafts.clear();
  sessionStorage.removeItem("hub");
  token = "";
  view = null;
  $("main").hidden = $("logout").hidden = true;
  $("gate").hidden = false;
  $("dialog").close();
  for (const id of ["rows", "recent", "stats", "order"]) $(id).replaceChildren();
}
async function request(url = "/api/summary", data) {
  const attempt = generation;
  const r = await fetch(url, {
    method: data ? "POST" : "GET",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: data ? JSON.stringify(data) : undefined,
  });
  const json = await r.json();
  if (generation !== attempt) return;
  if (r.status === 401) lock();
  if (!r.ok) throw Error(json.error);
  view = json;
  sessionStorage.setItem("hub", token);
  $("main").hidden = $("logout").hidden = false;
  $("gate").hidden = true;
  render();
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
  const id = node("div", undefined, "identity");
  id.append(node("strong", a.id), node("span", providers[a.provider] + " · " + modes[a.mode]));
  if (a.mode === "profile") {
    const quoted =
      view.platform === "win32" ? view.home.replaceAll("'", "''") : view.home.replaceAll("'", "'\\''");
    id.append(node("code", "node bin/ai-account-hub.js --home '" + quoted + "' login " + a.id));
  }
  if (a.mode === "key") id.append(node("code", a.keyRef));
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
  const toggle = button(
    a.enabled ? "사용 중" : "꺼짐",
    () => request("/api/update", { id: a.id, patch: { enabled: !a.enabled } }),
    "switch",
  );
  toggle.setAttribute("aria-pressed", String(a.enabled));
  toggle.setAttribute("aria-label", a.id + " 활성화");
  row.append(mark, id, status, rank, check, toggle);
  return row;
}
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
    row.append(
      node("b", i < 0 ? "–" : String(i + 1), "rank"),
      node("strong", id),
      node("span", modes[a.mode] + (!a.enabled ? " · 꺼짐" : "")),
    );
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
      draft = routeDrafts.get(routeKey),
      epoch = generation;
    await request("/api/routes", {
      provider: $("service").value,
      purpose: $("purpose").value,
      order: [...order],
    });
    if (epoch !== generation) return;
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
    profile: "등록 후 표시된 로그인 명령을 터미널에서 실행하세요.",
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
    notice("계정을 등록했습니다.");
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
$("auth").onsubmit = async (e) => {
  e.preventDefault();
  token = $("key").value.trim();
  $("key").value = "";
  try {
    await request();
  } catch (err) {
    notice(err.message);
  }
};
$("logout").onclick = lock;
$("reload").onclick = () => request().catch((e) => notice(e.message));
for (const id of ["provider", "service"]) options($(id), Object.entries(providers));
setPurpose();
if (token) request().catch((e) => notice(e.message));
