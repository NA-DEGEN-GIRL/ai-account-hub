const $ = (id) => document.getElementById(id);
const labels = {
  chat: "대화",
  analysis: "영상 분석",
  audio: "오디오 분석",
  image: "이미지 · 로그인",
  imageApi: "이미지 · API 키",
  video: "영상 생성",
  search: "X 검색",
};
const time = (ms) => new Date(ms).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
const custom = "@manual";
function action(text, onClick, className = "small") {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = text;
  button.onclick = onClick;
  button.className = className;
  return button;
}
function select(label, id) {
  const el = document.createElement("select");
  el.setAttribute("aria-label", label);
  el.id = id;
  return el;
}
function options(el, entries, value) {
  el.replaceChildren(...entries.map(([id, text]) => new Option(text ?? id, id)));
  el.value = value;
}

export function createSettings({ providers, api, notice, node, providerIcon }) {
  let current = "codex",
    opened = false;
  const cliServices = Object.keys(providers).filter((provider) => provider !== "local");
  const versions = new Map(),
    drafts = new Map(),
    loading = new Set();
  const rows = new Map();
  for (const provider of Object.keys(providers)) {
    const row = action("", () => show(provider), "serviceChoice");
    row.dataset.provider = provider;
    row.setAttribute("aria-label", providers[provider]);
    const version = node("span", provider === "local" ? "OpenAI 호환" : "확인 중");
    const name = node("div");
    const dot = node("i");
    dot.hidden = true;
    dot.setAttribute("aria-label", "새 버전 있음");
    name.append(node("strong", providers[provider]), version);
    row.append(providerIcon(provider), name, dot);
    rows.set(provider, { row, version, dot });
    $("serviceList").append(row);
  }

  function versionView(provider) {
    const { state, info, pending, error, message, previous } = versions.get(provider) || {};
    const { version, dot } = rows.get(provider);
    const busy = pending || state === "updating";
    const newer = info?.updateAvailable === true;
    version.textContent =
      state === "updating"
        ? "업데이트 중…"
        : info?.installed || (error || info || state === "failed" ? "확인 불가" : "확인 중…");
    dot.hidden = !newer || busy;
    if (provider !== current) return;
    const panel = $("cliPanel");
    const head = node("div", undefined, "split");
    const name = node("h2", providers[provider] + " CLI");
    const check = action(pending === "check" ? "확인 중…" : "업데이트 확인", () =>
      versionRequest(provider, "check", { latest: true }),
    );
    check.id = "checkVersion";
    check.disabled = Boolean(busy);
    head.append(name, check);
    const line = node("div", undefined, "versionLine");
    function number(label, value) {
      const block = node("div");
      block.append(node("span", label), node("strong", value || "—"));
      line.append(block);
    }
    number("설치 버전", info?.installed);
    number("최신 버전", info?.latest);
    if (state === "updating") line.append(node("span", "업데이트 중…", "badge"));
    else if (newer && info.canUpdate) {
      const update = action(
        "업데이트",
        () => {
          if (
            confirm(
              providers[provider] +
                " CLI를 " +
                info.installed +
                "에서 최신 버전(" +
                info.latest +
                " 확인됨)으로 업데이트할까요?\n이 컴퓨터의 모든 계정에 적용됩니다. 다른 창에서 사용 중인 CLI는 먼저 닫아 주세요.",
            )
          )
            versionRequest(provider, "update", { expectedVersion: info.installed, confirm: true });
        },
        "install",
      );
      update.id = "updateCli";
      update.disabled = Boolean(pending);
      line.append(update);
    } else if (info?.updateAvailable === false)
      line.append(
        node("span", info.installed === info.latest ? "최신 버전 사용 중" : "업데이트 없음", "badge"),
      );
    const details = [info?.method, info?.checkedAt && time(info.checkedAt) + " 확인"]
      .filter(Boolean)
      .join(" · ");
    const status =
      state === "updating"
        ? "창을 닫아도 업데이트가 계속됩니다."
        : info?.outcome === "updated"
          ? previous + " → " + info.installed + " 업데이트 완료. 기존 CLI 창은 다시 열어 주세요."
          : message || info?.message;
    panel.replaceChildren(head, line);
    if (details) panel.append(node("p", details, "tip"));
    const warning = error || state === "failed" || info?.outcome === "manual";
    if (error || status) panel.append(node("p", error || status, "tip " + (warning ? "error" : "result")));
    if (info?.manualCommand) panel.append(node("code", info.manualCommand));
  }

  async function versionRequest(provider, type, data = {}) {
    const prior = versions.get(provider) || {};
    if (prior.pending || (prior.state === "updating" && type !== "status")) return;
    versions.set(provider, { ...prior, pending: type, error: null });
    if (type !== "status") versionView(provider);
    try {
      const state = await api("/api/cli/" + type, { provider, ...data });
      versions.set(provider, state);
      if (type === "status" && state.state === "idle") return versionRequest(provider, "check");
      if (state.state === "updating") setTimeout(() => versionRequest(provider, "status"), 1500);
    } catch (e) {
      if (type === "status" || (type === "update" && !e.status)) {
        versions.set(provider, {
          state: "updating",
          info: prior.info,
          error: "서버에 다시 연결해 업데이트 상태를 확인하고 있습니다.",
        });
        setTimeout(() => versionRequest(provider, "status"), 4000);
      } else versions.set(provider, { info: prior.info, error: e.message || "버전을 다시 확인하세요." });
    }
    versionView(provider);
  }
  async function allVersions(latest) {
    const button = $("allVersions");
    if (button.disabled) return;
    button.disabled = true;
    const queue = [...cliServices];
    async function next() {
      while (queue.length) await versionRequest(queue.shift(), "check", { latest });
    }
    try {
      await Promise.all([next(), next()]);
    } finally {
      button.disabled = false;
    }
  }
  $("allVersions").onclick = () => allVersions(true);

  function featureRow(draft, feature, changed) {
    const { provider, catalog, values } = draft;
    const { purpose, inherited, efforts } = feature;
    const agyImage = provider === "antigravity" && purpose === "image";
    const label = agyImage ? "Nano Banana" : labels[purpose];
    const row = node("div", undefined, "featureRow");
    row.dataset.purpose = purpose;
    const choice = (values[purpose] ??= {});
    const field = node("div", undefined, "modelSelect");
    const model = select(label + " 모델", "model-" + purpose);
    const effort = select(label + " 추론 강도", "effort-" + purpose);
    const manual = node("input");
    manual.placeholder = "모델 ID 입력";
    manual.setAttribute("aria-label", label + " 모델 ID");
    manual.maxLength = 128;
    manual.spellcheck = false;
    const ids =
      purpose === "imageApi" || agyImage
        ? catalog.imageModels
        : ["analysis", "audio"].includes(purpose)
          ? [inherited.model]
          : catalog.models.map((m) => m.id);
    const items = [["", "기본값 · " + (inherited.model || "CLI 설정")], ...ids.map((id) => [id])];
    if (!["analysis", "audio"].includes(purpose)) items.push([custom, "직접 입력…"]);
    const isManual = choice.model !== undefined && !ids.includes(choice.model);
    options(model, items, isManual ? custom : choice.model || "");
    manual.hidden = !isManual;
    manual.value = isManual ? choice.model : "";
    field.append(model, manual);
    row.append(node("strong", label), field);
    if (!efforts.length) row.append(node("span", "해당 없음", "noEffort"));
    else row.append(effort);

    // Antigravity exposes an exact model ID per effort. Keep both controls
    // synchronized without constructing unlisted IDs.
    function siblings() {
      if (provider !== "antigravity" || !choice.model || !manual.hidden) return [];
      const match = catalog.models.find((m) => m.id === choice.model);
      if (match?.efforts?.length !== 1 || !match.id.endsWith("-" + match.efforts[0])) return [];
      const family = match.id.slice(0, -match.efforts[0].length);
      return catalog.models.filter((m) => m.efforts?.length === 1 && m.id === family + m.efforts[0]);
    }
    function suffix(id) {
      if (provider !== "antigravity") return;
      return /-(none|low|medium|high|xhigh|max)$/i.exec(id)?.[1].toLowerCase();
    }
    function syncEffort(reset) {
      if (!efforts.length) return;
      const selected = choice.model || inherited.model;
      const family = siblings();
      const implied = suffix(selected);
      const supported = family.length
        ? family.map((m) => m.efforts[0])
        : implied
          ? [implied]
          : agyImage && selected === inherited.model
            ? catalog.imageEfforts
            : catalog.models.find((m) => m.id === selected)?.efforts;
      const valid = efforts.filter((e) => !supported || supported.includes(e));
      if (reset && choice.effort && !valid.includes(choice.effort)) delete choice.effort;
      const fixed = suffix(choice.model);
      if (fixed && reset) choice.effort = fixed;
      const opts = valid.map((e) => [e]);
      const fallback = implied || inherited.effort;
      const conflict = !fixed && fallback && !valid.includes(fallback);
      if (!fixed)
        opts.unshift(["", conflict ? "강도 선택 필요" : fallback ? "기본값 · " + fallback : "기본값"]);
      if (choice.effort && !valid.includes(choice.effort))
        opts.push([choice.effort, choice.effort + " (확인 필요)"]);
      options(effort, opts, choice.effort || fixed || "");
      if (conflict) effort.options[0].disabled = true;
      effort.setCustomValidity(
        conflict && !effort.value ? "기본 추론 강도가 이 모델과 맞지 않습니다. 다른 강도를 선택하세요." : "",
      );
    }
    syncEffort(false);
    model.onchange = () => {
      if (suffix(choice.model)) delete choice.effort;
      manual.hidden = model.value !== custom;
      if (!manual.hidden) {
        choice.model = manual.value.trim();
        manual.focus();
      } else if (model.value) choice.model = model.value;
      else delete choice.model;
      syncEffort(true);
      changed();
    };
    manual.oninput = () => {
      if (suffix(choice.model)) delete choice.effort;
      choice.model = manual.value.trim();
      syncEffort(true);
      changed();
    };
    effort.onchange = () => {
      effort.setCustomValidity("");
      const variant = siblings().find((m) => m.efforts[0] === effort.value);
      if (variant) model.value = choice.model = variant.id;
      if (effort.value) choice.effort = effort.value;
      else delete choice.effort;
      changed();
    };
    return row;
  }

  function editor(provider) {
    if (provider !== current) return;
    const panel = $("modelPanel"),
      draft = drafts.get(provider);
    if (!draft) {
      panel.replaceChildren(
        node("p", loading.has(provider) ? "설정을 불러오는 중…" : "설정을 불러오지 못했습니다."),
      );
      if (!loading.has(provider)) panel.append(action("다시 시도", () => load(provider)));
      return;
    }
    const { catalog, features } = draft;
    const head = node("div", undefined, "split");
    const refresh = action(draft.refreshing ? "갱신 중…" : "모델 목록 갱신", async () => {
      draft.refreshing = true;
      editor(provider);
      try {
        draft.catalog = await api("/api/settings/models", { provider });
      } catch (e) {
        notice(e.message);
      } finally {
        draft.refreshing = false;
        editor(provider);
      }
    });
    refresh.id = "refreshModels";
    refresh.disabled = draft.refreshing || draft.saving;
    head.append(node("h2", "기능별 기본값"), refresh);
    const help = node(
      "p",
      "새 요청에서 생략한 항목에 적용됩니다. 실행 중인 대화의 설정은 유지됩니다.",
      "tip",
    );
    const table = node("div", undefined, "modelTable");
    const header = node("div", undefined, "featureRow columns");
    header.append(node("span", "기능"), node("span", "모델"), node("span", "추론 강도 (effort)"));
    table.append(header);
    const footer = node("div", undefined, "split modelFooter");
    const save = action(draft.saving ? "저장 중…" : "기본값 저장", () => saveDraft(draft), "saveDefaults");
    save.id = "saveDefaults";
    const dirty = node("span", "", "draftStatus");
    const message = node("p", draft.error || "", "tip error");
    message.setAttribute("role", "alert");
    function changed() {
      draft.dirty = true;
      message.textContent = draft.error = "";
      updateStatus();
    }
    function updateStatus() {
      dirty.textContent = draft.dirty ? "저장 전" : "";
      save.disabled = draft.saving || draft.refreshing || draft.stale || !draft.dirty;
    }
    for (const feature of features) table.append(featureRow(draft, feature, changed));
    updateStatus();
    const reset = action(
      "기본 설정으로 복원",
      () => {
        draft.values = {};
        changed();
        editor(provider);
      },
      "ghost",
    );
    reset.disabled = draft.saving;
    footer.append(reset, dirty, save);
    panel.replaceChildren(head, help, table);
    if (provider === "codex")
      panel.append(
        node(
          "p",
          "영상 분석은 Codex 로그인 계정으로만 실행합니다. 이미지 API 모델을 고정해도 계정 호출 순서는 유지됩니다.",
          "tip note",
        ),
      );
    if (provider === "antigravity")
      panel.append(
        node(
          "p",
          "기본 이미지 서비스는 OpenAI입니다. Gemini 또는 Nano Banana를 지정할 때만 이 설정을 사용합니다. 여기서는 요청을 전달할 Gemini 모델과 추론 강도를 고릅니다. 이미지 모델 버전은 agy가 선택합니다.",
          "tip note",
        ),
      );
    if (features.some((f) => f.purpose === "video"))
      panel.append(
        node("p", "영상 생성은 프롬프트를 전달하는 CLI의 모델과 추론 강도를 지정합니다.", "tip note"),
      );
    const sources = [
      "모델 목록 · " + catalog.source,
      catalog.imageSource && "이미지 · " + catalog.imageSource,
      catalog.checkedAt && time(catalog.checkedAt),
    ].filter(Boolean);
    panel.append(node("p", sources.join("   /   "), "tip listSource"));
    if (catalog.message) panel.append(node("p", catalog.message, "tip"));
    if (draft.saving) table.querySelectorAll("input,select").forEach((el) => (el.disabled = true));
    panel.append(message);
    if (draft.stale) panel.append(action("최신 설정 다시 불러오기", () => load(provider, true)));
    panel.append(footer);
  }

  async function saveDraft(draft) {
    const invalid = $("modelPanel").querySelector("select:invalid");
    if (invalid) return invalid.reportValidity();
    const { provider, values, revision } = draft;
    if (Object.values(values).some((v) => v.model === ""))
      return notice("직접 입력할 모델 ID를 적어 주세요.");
    draft.saving = true;
    editor(provider);
    try {
      const result = await api("/api/settings/save", {
        provider,
        defaults: values,
        expectedRevision: revision,
      });
      Object.assign(draft, result, { values: structuredClone(result.defaults), dirty: false, error: "" });
      notice(providers[provider] + " 기본값을 저장했습니다.");
    } catch (e) {
      draft.error = e.message;
      draft.stale = e.status === 409;
    } finally {
      draft.saving = false;
      editor(provider);
    }
  }
  async function load(provider, force = false) {
    const draft = drafts.get(provider);
    if (loading.has(provider) || draft?.saving || draft?.refreshing || (draft?.dirty && !force)) return;
    loading.add(provider);
    drafts.delete(provider);
    editor(provider);
    try {
      const result = await api("/api/settings", { provider });
      drafts.set(provider, { ...result, values: structuredClone(result.defaults) });
    } catch (e) {
      notice(e.message);
    } finally {
      loading.delete(provider);
      editor(provider);
    }
  }
  function show(provider = current) {
    current = provider;
    for (const [p, { row }] of rows) row.setAttribute("aria-pressed", String(p === provider));
    const local = provider === "local";
    $("localPanel").hidden = !local;
    $("cliPanel").hidden = $("modelPanel").hidden = local;
    if (local) return;
    versionView(provider);
    editor(provider);
    load(provider);
    if (!opened) {
      opened = true;
      allVersions(false);
    }
  }
  function reload() {
    if (current === "local") return;
    load(current);
    allVersions(false);
  }
  return { show, reload };
}
