import { t, statusText, locale, initLanguage } from "./i18n.js?v=20261222";
import { loadPersonalResult, savePersonalResult } from "./visitor-storage.js?v=20261222";
initLanguage();
import {
  STAGE_PRESETS,
  STAGE_PRESETS_BY_KEY,
  histogram,
  danHistogram,
  sorted,
  sourceNumber,
  duration,
  flagUrl,
  danBadge,
  styleMeta,
  patternLabels,
  filterTableMaps,
  buildLadderTiers,
  parseOsrHeader,
} from "./core.js?v=20261222";

const $ = (id) => document.getElementById(id);
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const num = (value, digits = 0) =>
  Number.isFinite(value)
    ? value.toLocaleString("en-US", {
        maximumFractionDigits: digits,
        minimumFractionDigits: digits,
      })
    : "--";
const icon = (name) => `<i data-lucide="${name}"></i>`;
const icons = () => window.lucide?.createIcons();
const safeUrl = (value) => {
  try {
    const u = new URL(value);
    return u.protocol === "https:" &&
      (["a.ppy.sh", "assets.ppy.sh"].includes(u.hostname) ||
        (u.hostname === "osu.ppy.sh" &&
          /^\/assets\/images\/flags\/[a-f0-9-]+\.svg$/.test(u.pathname)))
      ? `/api/image?url=${encodeURIComponent(u.href)}`
      : "";
  } catch {
    return "";
  }
};

const state = {
  keys: 7,
  token: null,
  result: null,
  resultsByKey: { 7: null, 4: null },
  rangesByKey: {
    7: { rank: [1, 100], pp: [4000, 6000] },
    4: { rank: [1, 100], pp: [5000, 7500] },
  },
  view: "players",
  job: null,
  jobKeys: 7,
  tables: new Map(),
  selected: new Set(),
  charts: new Map(),
  bins: new Map(),
  details: new Map(),
  metric: "pp_max",
  range: { rank: [1, 100], pp: [4000, 6000] },
  polling: false,
  downloadPolling: false,
  progressJob: null,
  mapLayout: "ladder",
  closedTiers: new Set(),
  filters: {
    style: "all",
    pattern: "all",
    speed: "all",
    regularDan: "",
    lnDan: "",
    hideOutliers: true,
    hidePlayed: false,
    search: "",
  },
  account: null,
  accountLoading: false,
  accountReqSeq: 0,
  localReplays: [],
  accountScoreTab: "active",
  syncStatus: null,
};

function activePresets() {
  return (
    (typeof STAGE_PRESETS_BY_KEY !== "undefined" &&
      STAGE_PRESETS_BY_KEY[state.keys]) ||
    STAGE_PRESETS
  );
}

function playedLookupMap() {
  const map = new Map();
  const tableKeys = state.result
    ? state.result.query?.keys === 4
      ? 4
      : 7
    : state.keys;
  const accKeys = state.account?.key_count === 4 ? 4 : 7;
  if (!state.account || accKeys !== tableKeys) return map;
  for (const item of state.account?.played_7k || []) {
    map.set(`${item.beatmap_id}:${item.mod}`, item);
  }
  return map;
}

let toastTimer;
function toast(message) {
  $("toast").textContent = t(message);
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 6000);
}

async function api(url, body) {
  const response = await fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers:
      body === undefined
        ? {}
        : { "Content-Type": "application/json", "X-App-Token": state.token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(
      response.ok ? "Invalid server response." : `HTTP ${response.status} (请求超时或网关繁忙，请重试)`,
    );
  }
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function errorMessage(error) {
  return error.message === "Failed to fetch"
    ? t("The local server is not reachable. Reopen Start Helper to reconnect.")
    : t(error.message);
}

function mode() {
  return document.querySelector("input[name=mode]:checked").value;
}

function rangeFill() {
  const current = mode(),
    [low, high] = current === "rank" ? [1, 10000] : [0, 40000],
    a = Number($("slider-min").value),
    b = Number($("slider-max").value);
  $("range-fill").style.left = `${(100 * (a - low)) / (high - low)}%`;
  $("range-fill").style.width = `${(100 * (b - a)) / (high - low)}%`;
  $("slider-min").style.zIndex = a >= high - 1 ? "4" : "2";
  $("slider-max").style.zIndex = "3";
}

function changeMode() {
  const current = mode(),
    rank = current === "rank",
    [low, high] = rank ? [1, 10000] : [0, 40000];
  const [a, b] = state.range[current];
  for (const name of ["range-min", "range-max", "slider-min", "slider-max"]) {
    $(name).min = low;
    $(name).max = high;
    $(name).step = name.startsWith("slider") || rank ? 1 : 0.01;
  }
  for (const name of ["range-min", "slider-min"]) $(name).value = a;
  for (const name of ["range-max", "slider-max"]) $(name).value = b;
  $("range-label").textContent = rank
    ? t("World rank range")
    : t(`${state.keys}K performance range`);
  $("range-caption").textContent = rank ? "#1 - #10,000" : "0 - 40,000 pp";
  $("limit-min").textContent = num(low);
  $("limit-max").textContent = num(high);
  $("slider-min").setAttribute(
    "aria-label",
    rank ? t("Minimum world rank") : t(`Minimum ${state.keys}K pp`),
  );
  $("slider-max").setAttribute(
    "aria-label",
    rank ? t("Maximum world rank") : t(`Maximum ${state.keys}K pp`),
  );
  $("form-error").hidden = true;
  rangeFill();
  syncPresetHighlight();
}

function updateKeyModeLabels(k) {
  document.title = `mania ${k}k pp helper`;
  if (document.body) document.body.dataset.keys = String(k);
  if ($("brand-key")) $("brand-key").textContent = `${k}k`;
  if ($("footer-brand")) $("footer-brand").textContent = `mania ${k}k pp helper`;
  if ($("footer-osu-link"))
    $("footer-osu-link").href = `https://osu.ppy.sh/rankings/mania/global/performance?variant=${k}k`;
  if ($("context-mode-text"))
    $("context-mode-text").textContent = t(`osu!mania ${k}K · 0 pp to Top`);
  if ($("stat-rank-sub"))
    $("stat-rank-sub").textContent = t(`${k}K leaderboard`);
  if ($("stat-pp-label"))
    $("stat-pp-label").textContent = t(`${k}K performance`);
  if ($("pp-empty-sub"))
    $("pp-empty-sub").textContent = t(`Global ${k}K`);
  if ($("pp-chart"))
    $("pp-chart").setAttribute("aria-label", t(`${k}K player pp histogram`));
  if ($("maps-view-heading"))
    $("maps-view-heading").textContent = t(`${k}K Progression lookup table`);
  if ($("lookup-heading"))
    $("lookup-heading").textContent = `${k}K · ${t("0.25★ Difficulty ladder")}`;
  if ($("filter-unplayed-label"))
    $("filter-unplayed-label").textContent = t(
      `Hide maps already in my ${k}K records`,
    );
  if (!state.result) {
    if ($("pp-subtitle")) $("pp-subtitle").textContent = `${k}K pp`;
    if ($("map-subtitle")) {
      $("map-subtitle").textContent = t(
        `${k}K beatmaps by star gradient, Rice/LN ratio and achieved pp`,
      );
    }
  }
  document.querySelectorAll("[data-key-mode]").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.keyMode) === k);
  });
}

function clearDisplayedResultForKey(k, loadingHint = false) {
  state.result = null;
  state.selected.clear();
  state.tables.clear();
  state.closedTiers.clear();
  for (const id of ["stat-players", "stat-rank", "stat-pp", "stat-maps"]) {
    if ($(id)) $(id).textContent = "--";
  }
  if ($("players-count")) $("players-count").textContent = "";
  if ($("maps-count")) $("maps-count").textContent = "";
  if ($("result-time"))
    $("result-time").textContent = loadingHint
      ? `正在切换并生成 ${k}K 难易度表…`
      : t("No search yet");
  if ($("ladder-host"))
    $("ladder-host").innerHTML = `<div class="empty-table">${loadingHint ? `正在生成 ${k}K 0.25★ 阶梯难易度表…` : esc(t("No beatmaps to rank"))}</div>`;
  if ($("frequency-table"))
    $("frequency-table").innerHTML = `<div class="empty-table">${esc(t("No beatmaps to rank"))}</div>`;
}

async function setKeyMode(
  newKeys,
  { reloadAccount = true, autoSwitchTable = false } = {},
) {
  const prevK = state.keys;
  const k = Number(newKeys) === 4 ? 4 : 7;
  if (state.rangesByKey[prevK]) {
    state.rangesByKey[prevK] = {
      rank: [...state.range.rank],
      pp: [...state.range.pp],
    };
  }
  state.keys = k;
  state.range = {
    rank: [...state.rangesByKey[k].rank],
    pp: [...state.rangesByKey[k].pp],
  };
  try {
    localStorage.setItem("7khelper-key-mode", String(k));
  } catch {}
  updateKeyModeLabels(k);
  renderPresets();
  changeMode();
  if (state.syncStatus) renderSyncStatus(state.syncStatus);

  if (reloadAccount && state.account && $("account-input")?.value.trim()) {
    void runAccountAnalysis({ refresh: false, switchTab: false });
  }

  if (!autoSwitchTable) return;

  // If a search job for the previous key mode was running, abort it immediately
  if (state.job && state.jobKeys !== k) {
    const oldJob = state.job;
    state.job = null;
    $("progress-section").hidden = true;
    $("search-button").disabled = false;
    if (state.token) void api("/api/cancel", { id: oldJob }).catch(() => {});
  }

  // 1. Check in-memory / IndexedDB / server session cache for this key mode
  let targetResult = state.resultsByKey[k];
  if (!targetResult && state.token) {
    targetResult = await api(`/api/results/latest?keys=${k}`).catch(() => null);
  }
  if (!targetResult) {
    const stored = await loadPersonalResult(k);
    if (stored && (stored.query?.keys || 7) === k) targetResult = stored;
  }

  if (targetResult && (targetResult.query?.keys || 7) === k) {
    state.resultsByKey[k] = targetResult;
    state.result = targetResult;
    const q = targetResult.query;
    state.range[q.mode] = [q.min, q.max];
    state.rangesByKey[k][q.mode] = [q.min, q.max];
    const radio = document.querySelector(`input[name=mode][value=${q.mode}]`);
    if (radio) radio.checked = true;
    changeMode();
    renderResult();
    return;
  }

  // 2. Otherwise clear old key's table immediately and auto-start a search for the new key mode!
  clearDisplayedResultForKey(k, true);
  if (state.token) {
    let targetMode = mode();
    let [min, max] = state.range[targetMode];
    const acctPp =
      k === 4
        ? Number(state.account?.pp_4k || (state.account?.key_count === 4 ? state.account?.pp : 0))
        : Number(state.account?.pp_7k || (state.account?.key_count === 7 ? state.account?.pp : 0));
    if (acctPp >= 500) {
      const matchedPreset = activePresets().find(
        (p) => p.mode === "pp" && acctPp >= p.min && acctPp <= p.max,
      );
      if (matchedPreset) {
        targetMode = "pp";
        min = matchedPreset.min;
        max = matchedPreset.max;
        state.range.pp = [min, max];
        state.rangesByKey[k].pp = [min, max];
        const radio = document.querySelector("input[name=mode][value=pp]");
        if (radio) radio.checked = true;
        changeMode();
      }
    }
    await triggerSearch(targetMode, min, max, false);
  }
}

document.addEventListener("click", (event) => {
  const btn = event.target.closest("[data-key-mode]");
  if (!btn) return;
  const next = Number(btn.dataset.keyMode) === 4 ? 4 : 7;
  if (next !== state.keys) {
    void setKeyMode(next, { reloadAccount: true, autoSwitchTable: true });
  } else if (!state.result && state.token && !state.job) {
    const curMode = mode();
    const [min, max] = state.range[curMode];
    void triggerSearch(curMode, min, max, false);
  }
});

function renderPresets() {
  const host = $("preset-buttons");
  if (!host) return;
  const presets = activePresets();
  host.innerHTML = presets
    .map(
      (p) =>
        `<button type="button" class="preset-chip" data-preset="${p.id}"><strong>${esc(p.label)}</strong><span>${esc(p.sub)}</span></button>`,
    )
    .join("");
  host.onclick = (event) => {
    const btn = event.target.closest("[data-preset]");
    if (!btn) return;
    const preset = activePresets().find((x) => x.id === btn.dataset.preset);
    if (!preset) return;
    applySearchRange(preset.mode, preset.min, preset.max, true);
  };
}

function syncPresetHighlight() {
  const host = $("preset-buttons");
  if (!host) return;
  const curMode = mode();
  const min = Number($("range-min").value);
  const max = Number($("range-max").value);
  const presets = activePresets();
  host.querySelectorAll("[data-preset]").forEach((btn) => {
    const p = presets.find((x) => x.id === btn.dataset.preset);
    btn.classList.toggle(
      "active",
      !!p && p.mode === curMode && p.min === min && p.max === max,
    );
  });
}

async function applySearchRange(targetMode, min, max, autoSubmit = false) {
  state.range[targetMode] = [min, max];
  if (state.rangesByKey[state.keys]) {
    state.rangesByKey[state.keys][targetMode] = [min, max];
  }
  const radio = document.querySelector(`input[name=mode][value=${targetMode}]`);
  if (radio) radio.checked = true;
  changeMode();
  selectView("maps");
  if (autoSubmit) {
    await triggerSearch(targetMode, min, max, $("refresh").checked);
  }
}

document
  .querySelectorAll("input[name=mode]")
  .forEach((input) => input.addEventListener("change", changeMode));

for (const side of ["min", "max"]) {
  $(`slider-${side}`).addEventListener("input", () => {
    let value = Number($(`slider-${side}`).value),
      other = Number($(`slider-${side === "min" ? "max" : "min"}`).value);
    value = side === "min" ? Math.min(value, other) : Math.max(value, other);
    $(`slider-${side}`).value = value;
    $(`range-${side}`).value = value;
    state.range[mode()] = [
      Number($("range-min").value),
      Number($("range-max").value),
    ];
    rangeFill();
    syncPresetHighlight();
  });
  $(`range-${side}`).addEventListener("input", () => {
    const input = $(`range-${side}`);
    if (input.value !== "" && input.validity.valid) {
      $(`slider-${side}`).value = input.value;
      state.range[mode()] = [
        Number($("range-min").value),
        Number($("range-max").value),
      ];
      rangeFill();
      syncPresetHighlight();
    }
  });
}

async function triggerSearch(searchMode, min, max, refresh = false) {
  if (min > max) {
    $("form-error").textContent = t(
      "The minimum must be less than or equal to the maximum.",
    );
    $("form-error").hidden = false;
    return;
  }
  $("form-error").hidden = true;
  $("search-button").disabled = true;
  const searchKeys = state.keys;
  try {
    const job = await api("/api/search", {
      keys: searchKeys,
      mode: searchMode,
      min,
      max,
      refresh,
    });
    state.job = job.id;
    state.jobKeys = searchKeys;
    state.resultRevision = null;
    state.selected.clear();
    state.tables.clear();
    state.closedTiers.clear();
    showProgress(job);
    watchJob();
  } catch (error) {
    $("form-error").textContent = errorMessage(error);
    $("form-error").hidden = false;
    $("search-button").disabled = false;
  }
}

$("search-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  await triggerSearch(
    mode(),
    Number($("range-min").value),
    Number($("range-max").value),
    $("refresh").checked,
  );
});

$("cancel-search").addEventListener("click", async () => {
  if (!state.job) return;
  $("cancel-search").disabled = true;
  try {
    await api("/api/cancel", { id: state.job });
  } catch (error) {
    toast(errorMessage(error));
    $("cancel-search").disabled = false;
  }
});

function showProgress(job) {
  state.progressJob = { ...job, received_at: Date.now() };
  $("progress-section").hidden = false;
  $("progress-stage").textContent =
    job.status === "running" ? t("Collecting data") : statusText(job.status);
  $("progress-message").textContent = t(job.message);
  $("progress-percent").textContent = `${Math.floor(job.progress)}%`;
  $("progress-fill").style.width = `${job.progress}%`;
  const steps = ["rankings", "profiles", "tracker", "best", "calculation"];
  document.querySelectorAll("[data-stage]").forEach((el) => {
    const i = steps.indexOf(el.dataset.stage),
      current = steps.indexOf(job.stage);
    const step = job.steps?.[el.dataset.stage];
    el.classList.toggle(
      "active",
      step ? step.status === "running" : i === current,
    );
    el.classList.toggle(
      "done",
      step ? step.status === "complete" : i < current,
    );
    if (step) el.title = `${step.done} / ${step.total ?? "?"}`;
  });
  $("cancel-search").hidden = job.status !== "running";
  if (job.status === "running") $("search-button").disabled = true;
  renderTiming();
}

function renderTiming() {
  const job = state.progressJob;
  if (!job) return;
  const elapsed =
    job.elapsed_ms ?? Date.now() - new Date(job.started_at).getTime();
  const since = job.status === "running" ? Date.now() - job.received_at : 0;
  $("progress-elapsed").textContent = duration(elapsed + since);
  $("progress-remaining").textContent =
    job.status === "complete"
      ? "0s"
      : job.status !== "running"
        ? "--"
        : Number.isFinite(job.estimated_remaining_ms)
          ? `~ ${duration(Math.max(1000, job.estimated_remaining_ms - since))}`
          : t("Estimating...");
  $("progress-remaining").title = t(
    "Approximate full-search time; updated as cache hits, map counts and response times become known.",
  );
  $("progress-cache").textContent = job.metrics
    ? `${num(job.metrics.cache_hits)} ${t("cached")} / ${num(job.metrics.requests)} ${t("requests")}`
    : "";
}
setInterval(renderTiming, 1000);

async function watchJob() {
  if (state.polling) return;
  state.polling = true;
  try {
    while (state.job) {
      const watchedId = state.job;
      const job = await api(`/api/jobs/${watchedId}`);
      if (state.job !== watchedId) continue;
      showProgress(job);
      if (
        job.status === "running" &&
        job.has_result &&
        state.resultRevision !== job.result_revision
      ) {
        const result = await api(`/api/results/latest?keys=${state.jobKeys}`);
        if (result?.id === watchedId && state.job === watchedId) {
          const rk = result.query?.keys === 4 ? 4 : 7;
          state.resultsByKey[rk] = result;
          if (rk === state.keys) {
            state.result = result;
            state.resultRevision = job.result_revision;
            void savePersonalResult(result, rk);
            renderResult(true);
          }
        }
      }
      if (job.status !== "running") {
        $("search-button").disabled = false;
        $("cancel-search").disabled = false;
        if (state.job === watchedId) state.job = null;
        if (job.status === "complete") {
          const finalRes = await api(`/api/results/latest?keys=${state.jobKeys}`);
          if (finalRes) {
            const rk = finalRes.query?.keys === 4 ? 4 : 7;
            state.resultsByKey[rk] = finalRes;
            void savePersonalResult(finalRes, rk);
            if (rk === state.keys) {
              state.result = finalRes;
              renderResult(true);
            }
          }
          $("progress-section").hidden = true;
          toast(job.message);
        } else if (job.status === "error") {
          toast(job.message);
        }
        break;
      }
      await new Promise((r) => setTimeout(r, 1100));
    }
  } catch (error) {
    toast(errorMessage(error));
    $("search-button").disabled = false;
  } finally {
    state.polling = false;
  }
}

function selectView(view) {
  state.view = view;
  document
    .querySelectorAll("[data-view]")
    .forEach((button) =>
      button.setAttribute(
        "aria-selected",
        String(button.dataset.view === view),
      ),
    );
  for (const name of ["players", "dans", "maps", "account"]) {
    const panel = $(`view-${name}`);
    if (panel) panel.hidden = name !== view;
  }
  requestAnimationFrame(() => {
    for (const chart of state.charts.values()) chart.resize();
  });
}

document
  .querySelectorAll("[data-view]")
  .forEach((button) =>
    button.addEventListener("click", () => selectView(button.dataset.view)),
  );

document.querySelector(".tabs").addEventListener("keydown", (event) => {
  if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
  event.preventDefault();
  const views = ["maps", "account", "players", "dans"];
  selectView(
    views[
      (views.indexOf(state.view) +
        (event.key === "ArrowRight" ? 1 : views.length - 1)) %
        views.length
    ],
  );
  $(`tab-${state.view}`).focus();
});

// ========================
// Lookup Table Filter Controls & 0.25★ Ladder
// ========================
function syncFilterUI() {
  document.querySelectorAll("[data-map-layout]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.mapLayout === state.mapLayout);
  });
  document.querySelectorAll("[data-filter-style]").forEach((btn) => {
    btn.classList.toggle(
      "active",
      btn.dataset.filterStyle === state.filters.style,
    );
  });
  document.querySelectorAll("[data-filter-pattern]").forEach((btn) => {
    btn.classList.toggle(
      "active",
      btn.dataset.filterPattern === state.filters.pattern,
    );
  });
  document.querySelectorAll("[data-filter-speed]").forEach((btn) => {
    btn.classList.toggle(
      "active",
      btn.dataset.filterSpeed === state.filters.speed,
    );
  });
  if ($("filter-clean")) $("filter-clean").checked = state.filters.hideOutliers;
  if ($("filter-unplayed")) {
    const tableKeys = state.result
      ? state.result.query?.keys === 4
        ? 4
        : 7
      : state.keys;
    const hasMatchingAccount =
      !!state.account && (state.account.key_count === 4 ? 4 : 7) === tableKeys;
    $("filter-unplayed").disabled = !hasMatchingAccount;
    $("filter-unplayed").checked = hasMatchingAccount && state.filters.hidePlayed;
  }
  if ($("ladder-section"))
    $("ladder-section").hidden = state.mapLayout !== "ladder";
  if ($("frequency-table"))
    $("frequency-table").hidden = state.mapLayout !== "table";
}

function populateDanCohortFilters(players = []) {
  for (const [side, selectId, anyText] of [
    ["regular", "filter-regular-dan", t("Any Regular dan")],
    ["ln", "filter-ln-dan", t("Any LN dan")],
  ]) {
    const sel = $(selectId);
    if (!sel) continue;
    const prev = state.filters[side === "regular" ? "regularDan" : "lnDan"];
    const bins = danHistogram(players, side);
    sel.innerHTML =
      `<option value="">${esc(anyText)}</option>` +
      bins
        .map(
          (b) =>
            `<option value="${esc(b.label)}" ${b.label === prev ? "selected" : ""}>${side === "ln" ? "LN" : t("Regular")} ${esc(b.label)} (${b.rows.length})</option>`,
        )
        .join("");
    if (prev && !bins.some((b) => b.label === prev)) {
      state.filters[side === "regular" ? "regularDan" : "lnDan"] = "";
    }
  }
}

function currentFilteredMaps() {
  if (!state.result) return [];
  return filterTableMaps(
    state.result.maps,
    state.filters,
    state.result.query,
    playedLookupMap(),
    state.result.players,
  );
}

function renderMapViews() {
  if (!state.result) return;
  syncFilterUI();
  const filteredMaps = currentFilteredMaps();
  const totalMaps = state.result.maps.length;
  if ($("filter-summary")) {
    $("filter-summary").textContent = `${num(filteredMaps.length)} / ${num(totalMaps)} ${t("entries")}`;
  }
  createTable("frequency-table", filteredMaps, "maps", { bulk: true });
  renderLadder(filteredMaps);
}

function renderLadder(maps) {
  const host = $("ladder-host");
  if (!host) return;
  const tiers = buildLadderTiers(maps, 0.25);
  if (!tiers.length) {
    host.innerHTML = `<div class="empty-table">${esc(t("No beatmaps to rank"))}</div>`;
    updateLadderSelectionBar();
    return;
  }
  const played = playedLookupMap();
  const poolSize = state.result?.summary?.players || 1;

  host.innerHTML = tiers
    .map((tier) => {
      const isOpen = !state.closedTiers.has(tier.key);
      const tierSelectedCount = tier.maps.filter((m) =>
        state.selected.has(m.key),
      ).length;
      const allTierSelected =
        tier.maps.length > 0 && tierSelectedCount === tier.maps.length;
      return `<details class="ladder-tier ${tier.pending ? "tier-pending" : ""}" data-tier-key="${esc(tier.key)}" ${isOpen ? "open" : ""}>
        <summary class="ladder-tier-header">
          <div class="tier-left">
            <span class="tier-star-badge">${esc(tier.label)}</span>
            <span class="tier-count">${num(tier.maps.length)} ${t("entries")}</span>
            ${tier.pp_median != null ? `<span class="tier-meta">实得中位 <strong>${num(tier.pp_median, 0)} pp</strong></span>` : ""}
            ${tier.acc_median != null ? `<span class="tier-meta">均准 <strong>${num(tier.acc_median, 1)}%</strong></span>` : ""}
            ${tier.nps_median != null ? `<span class="tier-meta">密度 <strong>${num(tier.nps_median, 1)} NPS</strong></span>` : ""}
          </div>
          <div class="tier-right">
            <label class="tier-select-all" onclick="event.stopPropagation()">
              <input type="checkbox" class="select-tier" data-tier="${esc(tier.key)}" ${allTierSelected ? "checked" : ""} />
              <span>全选本档</span>
            </label>
          </div>
        </summary>
        <div class="ladder-rows">
          ${tier.maps
            .map((map) => renderLadderRow(map, played.get(`${map.beatmap_id}:${map.mod}`), poolSize))
            .join("")}
        </div>
      </details>`;
    })
    .join("");

  host.querySelectorAll(".ladder-tier").forEach((det) => {
    det.addEventListener("toggle", () => {
      if (det.open) state.closedTiers.delete(det.dataset.tierKey);
      else state.closedTiers.add(det.dataset.tierKey);
    });
  });

  updateLadderSelectionBar();
  icons();
}

function renderStyleAndPatterns(map) {
  const sm = styleMeta(map);
  const pLabels = patternLabels(map);
  const npsChip = Number.isFinite(map.nps)
    ? `<span class="pattern-chip nps-chip" title="平均密度 ${num(map.nps, 1)} NPS / 2秒峰值 ${num(map.peak_nps, 1)} NPS">${num(map.nps, 1)} NPS</span>`
    : "";
  return `<div class="style-cluster">
    <span class="style-badge ${sm.cls}">${esc(sm.label)}${sm.pct != null ? ` ${sm.pct}%` : ""}</span>
    ${pLabels.map((p) => `<span class="pattern-chip">${esc(p.text)}</span>`).join("")}
    ${npsChip}
  </div>`;
}

function renderLadderRow(map, myPlay, poolSize) {
  const rate = { HT: 0.75, NM: 1, DT: 1.5 }[map.mod] || 1;
  const seconds = Math.round((map.length || 0) / rate);
  const ratio = poolSize ? ((map.frequency || 0) / poolSize) * 100 : 0;
  const checked = state.selected.has(map.key);
  const playedBadge = myPlay
    ? `<span class="played-badge" title="你已打过此谱面">✓ 已进库${myPlay.pp ? ` ${num(myPlay.pp, 0)}pp` : ""}${myPlay.acc ? ` · ${num(myPlay.acc, 1)}%` : ""}</span>`
    : "";

  return `<div class="ladder-row ${checked ? "selected-row" : ""} ${myPlay ? "is-played" : ""}">
    <div class="ladder-check">
      <input type="checkbox" class="select-row" data-key="${esc(map.key)}" aria-label="Select ${esc(map.title)}" ${checked ? "checked" : ""} />
    </div>
    <div class="map-cell">
      <img class="map-cover" src="${esc(safeUrl(map.cover))}" alt="" loading="lazy" />
      <div class="map-copy">
        <div class="artist">${esc(map.artist)} ${playedBadge}</div>
        <a href="${esc(map.osu_url)}" target="_blank" rel="noreferrer">${esc(map.title)}</a>
        <div class="difficulty">[${esc(map.difficulty)}] <span class="creator">by ${esc(map.creator)} · ${num(map.bpm * rate, 0)} BPM · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}</span></div>
      </div>
    </div>
    <div class="ladder-style">${renderStyleAndPatterns(map)}</div>
    <div class="ladder-speed">
      <span class="speed-badge speed-${map.mod}">${map.mod === "DT" ? "DT/NC" : map.mod}</span>
      <strong class="star-value">${num(map.stars, 2)}★</strong>
    </div>
    <div class="ladder-pp">
      <div class="achieved-pp">${map.pp_median != null ? `实得 <strong>${num(map.pp_median, 0)}</strong> pp` : map.pp_96 != null ? `96% <strong>${num(map.pp_96, 0)}</strong> pp` : "--"}</div>
      <div class="pp-benchmarks">${map.acc_median != null ? `均准 ${num(map.acc_median, 1)}% · ` : ""}${map.pp_98 != null ? `98% ${num(map.pp_98, 0)}` : ""} / SS ${num(map.pp_max, 0)}</div>
    </div>
    <div class="ladder-freq">
      <span class="freq-number">${num(map.frequency)}人</span>
      <span class="freq-percent">${num(ratio, 1)}%</span>
    </div>
    <div class="download-links">
      <a class="download-link" href="${esc(map.download_osu)}" target="_blank" rel="noreferrer" title="${t("osu! no-video download")}">${icon("download")}osu!</a>
      <a class="download-link" href="${esc(map.download_sayo)}" target="_blank" rel="noreferrer" title="${t("SayoBot no-video download")}">${icon("download")}Sayo</a>
    </div>
  </div>`;
}

function updateLadderSelectionBar() {
  if ($("ladder-selection-count")) {
    $("ladder-selection-count").textContent = `${num(state.selected.size)} ${t("selected")}`;
  }
  if ($("ladder-batch-download")) {
    $("ladder-batch-download").disabled = !state.selected.size;
  }
}

$("table-controls")?.addEventListener("click", (event) => {
  const layoutBtn = event.target.closest("[data-map-layout]");
  if (layoutBtn) {
    state.mapLayout = layoutBtn.dataset.mapLayout;
    renderMapViews();
    return;
  }
  const styleBtn = event.target.closest("[data-filter-style]");
  if (styleBtn) {
    state.filters.style = styleBtn.dataset.filterStyle;
    renderMapViews();
    return;
  }
  const patternBtn = event.target.closest("[data-filter-pattern]");
  if (patternBtn) {
    state.filters.pattern = patternBtn.dataset.filterPattern;
    renderMapViews();
    return;
  }
  const speedBtn = event.target.closest("[data-filter-speed]");
  if (speedBtn) {
    state.filters.speed = speedBtn.dataset.filterSpeed;
    renderMapViews();
  }
});

$("filter-regular-dan")?.addEventListener("change", (e) => {
  state.filters.regularDan = e.target.value;
  renderMapViews();
});
$("filter-ln-dan")?.addEventListener("change", (e) => {
  state.filters.lnDan = e.target.value;
  renderMapViews();
});
$("filter-clean")?.addEventListener("change", (e) => {
  state.filters.hideOutliers = e.target.checked;
  renderMapViews();
});
$("filter-unplayed")?.addEventListener("change", (e) => {
  state.filters.hidePlayed = e.target.checked;
  renderMapViews();
});
$("filter-reset")?.addEventListener("click", () => {
  Object.assign(state.filters, {
    style: "all",
    pattern: "all",
    speed: "all",
    regularDan: "",
    lnDan: "",
    hideOutliers: true,
    hidePlayed: false,
    search: "",
  });
  if ($("ladder-search")) $("ladder-search").value = "";
  if ($("filter-regular-dan")) $("filter-regular-dan").value = "";
  if ($("filter-ln-dan")) $("filter-ln-dan").value = "";
  renderMapViews();
});

$("ladder-search")?.addEventListener("input", (e) => {
  state.filters.search = e.target.value;
  renderLadder(currentFilteredMaps());
});
$("ladder-expand-all")?.addEventListener("click", () => {
  state.closedTiers.clear();
  $("ladder-host")
    ?.querySelectorAll(".ladder-tier")
    .forEach((d) => (d.open = true));
});
$("ladder-collapse-all")?.addEventListener("click", () => {
  $("ladder-host")
    ?.querySelectorAll(".ladder-tier")
    .forEach((d) => {
      state.closedTiers.add(d.dataset.tierKey);
      d.open = false;
    });
});
$("ladder-batch-download")?.addEventListener("click", startDownloads);
$("ladder-host")?.addEventListener("change", (event) => {
  if (event.target.matches(".select-row")) {
    const key = event.target.dataset.key;
    if (event.target.checked) state.selected.add(key);
    else state.selected.delete(key);
    refreshSelections();
  }
  if (event.target.matches(".select-tier")) {
    const tierEl = event.target.closest(".ladder-tier");
    tierEl?.querySelectorAll(".select-row").forEach((cb) => {
      cb.checked = event.target.checked;
      if (event.target.checked) state.selected.add(cb.dataset.key);
      else state.selected.delete(cb.dataset.key);
    });
    refreshSelections();
  }
});

// ========================
// Deep Account Reader & Analyzer UI
// ========================
$("account-advanced-toggle")?.addEventListener("click", () => {
  const adv = $("account-advanced");
  if (adv) adv.hidden = !adv.hidden;
});

$("osr-input")?.addEventListener("change", async (event) => {
  const files = [...(event.target.files || [])].slice(0, 25);
  const parsed = [];
  let nonMania = 0;
  for (const file of files) {
    try {
      const buf = await file.arrayBuffer();
      const header = parseOsrHeader(buf);
      if (header.mode === 3 && header.checksum) {
        parsed.push({ ...header, filename: file.name });
      } else {
        nonMania++;
      }
    } catch {}
  }
  state.localReplays = parsed;
  if ($("osr-status")) {
    $("osr-status").textContent = parsed.length
      ? `已解析 ${parsed.length} 个 Mania .osr 回放${parsed[0]?.player ? ` (${parsed[0].player})` : ""}${nonMania ? ` · 忽略 ${nonMania} 个非 Mania` : ""}`
      : t("No .osr selected");
  }
  if (!$("account-input").value.trim() && parsed[0]?.player) {
    $("account-input").value = parsed[0].player;
  }
});

$("account-clear")?.addEventListener("click", () => {
  state.account = null;
  state.localReplays = [];
  state.filters.hidePlayed = false;
  if ($("account-input")) $("account-input").value = "";
  if ($("osr-input")) $("osr-input").value = "";
  if ($("osr-status")) $("osr-status").textContent = t("No .osr selected");
  if ($("account-clear")) $("account-clear").hidden = true;
  if ($("account-mini")) $("account-mini").hidden = true;
  if ($("account-badge")) $("account-badge").textContent = "";
  try {
    localStorage.removeItem("7khelper-last-user");
  } catch {}
  renderAccountDashboard();
  if (state.result) renderMapViews();
});

async function runAccountAnalysis({
  refresh = false,
  switchTab = true,
  allowAutoKeySwitch = false,
} = {}) {
  const user = $("account-input")?.value.trim() || "";
  const bearerToken = $("account-token")?.value.trim() || "";
  if (!user && !state.localReplays.length) {
    toast(t("Enter an osu! username or user ID."));
    return;
  }
  const reqSeq = ++state.accountReqSeq;
  state.accountLoading = true;
  const btn = $("account-submit");
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `${icon("loader")} ${esc(t("Analyzing..."))}`;
    icons();
  }
  try {
    const fetchForKeys = async (targetKeys) => {
      if (bearerToken || state.localReplays.length) {
        return api("/api/player/analyze", {
          user,
          keys: targetKeys,
          refresh,
          bearer_token: bearerToken,
          local_replays: state.localReplays,
        });
      }
      return api(
        `/api/player/analyze?user=${encodeURIComponent(user)}&keys=${targetKeys}${refresh ? "&refresh=1" : ""}`,
      );
    };

    let data = await fetchForKeys(state.keys);
    if (reqSeq !== state.accountReqSeq) return;

    // If user searched a single-mode player (e.g. Saragi: 4K 21,386pp / 7K 0pp) while on the empty mode, auto-switch!
    const otherK = state.keys === 4 ? 7 : 4;
    const otherPp = Number(otherK === 4 ? data?.pp_4k : data?.pp_7k) || 0;
    if (
      allowAutoKeySwitch &&
      (Number(data?.pp) || 0) === 0 &&
      (data?.deep?.counts?.unique_7k_analyzed || 0) === 0 &&
      otherPp >= 50
    ) {
      await setKeyMode(otherK, { reloadAccount: false, autoSwitchTable: true });
      data = await fetchForKeys(otherK);
      if (reqSeq !== state.accountReqSeq) return;
      toast(
        `检测到 ${data.username} 主修 ${otherK}K (${num(otherPp, 0)} pp)，已自动切换至 ${otherK}K 诊断视角`,
      );
    }
    if (state.account?.id && data?.id && state.account.id !== data.id) {
      state.accountScoreTab = "active";
    }
    state.account = data;
    if (user) {
      try {
        localStorage.setItem("7khelper-last-user", user);
      } catch {}
    }
    if ($("account-clear")) $("account-clear").hidden = false;
    if ($("account-badge"))
      $("account-badge").textContent = data.deep?.counts?.unique_7k_analyzed
        ? String(data.deep.counts.unique_7k_analyzed)
        : "✓";
    renderAccountMini();
    renderAccountDashboard();
    if (state.result) renderMapViews();
    if (switchTab) selectView("account");
  } catch (error) {
    if (reqSeq === state.accountReqSeq) toast(errorMessage(error));
  } finally {
    if (reqSeq === state.accountReqSeq) {
      state.accountLoading = false;
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = `${icon("sparkles")} ${esc(t("Analyze account"))}`;
        icons();
      }
    }
  }
}

$("account-form")?.addEventListener("submit", async (event) => {
  event.preventDefault();
  await runAccountAnalysis({
    refresh: false,
    switchTab: true,
    allowAutoKeySwitch: true,
  });
});

async function executePrescription(prescId) {
  const presc = state.account?.deep?.prescriptions?.find(
    (p) => p.id === prescId,
  );
  if (!presc) return;
  const accKey = state.account?.key_count || state.keys;
  if (accKey !== state.keys) {
    await setKeyMode(accKey, { reloadAccount: false, autoSwitchTable: false });
  }
  Object.assign(state.filters, {
    style: presc.filters.style || "all",
    pattern: presc.filters.pattern || "all",
    speed: presc.filters.speed || "all",
    regularDan: "",
    lnDan: "",
    hideOutliers: presc.filters.hideOutliers !== false,
    hidePlayed: !!presc.filters.hidePlayed,
    search: "",
  });
  state.mapLayout = "ladder";
  await applySearchRange(presc.mode, presc.min, presc.max, true);
  if (state.result) renderMapViews();
}

function renderAccountMini() {
  const host = $("account-mini");
  const acc = state.account;
  if (!host || !acc) {
    if (host) host.hidden = true;
    return;
  }
  host.hidden = false;
  const avatar = safeUrl(acc.avatar || `https://a.ppy.sh/${acc.id}`);
  const prescs = acc.deep?.prescriptions || [];
  const accKey = acc.key_count || state.keys;
  const apiLink = acc.username
    ? `/api/player/analyze?user=${encodeURIComponent(acc.id || acc.username)}&keys=${accKey}`
    : "";
  host.innerHTML = `
    <div class="mini-profile">
      ${avatar ? `<img class="avatar" src="${esc(avatar)}" alt="" />` : ""}
      <div>
        <strong>${esc(acc.username)} <span class="api-tag">${accKey}K 视角</span></strong>
        <span class="mini-stats">
          ${accKey}K <b>${num(acc.pp, 0)} pp</b>${acc.profile_rank ? ` (#${num(acc.profile_rank)})` : ""}
          ${accKey === 7 && acc.pp_4k ? ` · 4K ${num(acc.pp_4k, 0)} pp` : ""}
          ${accKey === 4 && acc.pp_7k ? ` · 7K ${num(acc.pp_7k, 0)} pp` : ""}
          ${acc.regular ? ` · 常规 <b>${esc(acc.regular.label)}</b>` : ""}
          ${acc.ln ? ` · LN <b class="mint-text">${esc(acc.ln.label)}</b>` : ""}
          · 已解析 <b>${num(acc.deep?.counts?.unique_7k_analyzed || 0)}</b> 首 ${accKey}K 成绩
        </span>
      </div>
    </div>
    <div class="mini-actions">
      <button type="button" class="secondary compact" data-account-open="report">${icon("scan-search")}深度诊断报告</button>
      ${prescs
        .slice(0, 3)
        .map(
          (p) =>
            `<button type="button" class="secondary compact accent-pill" data-presc="${esc(p.id)}">${esc(p.title)}</button>`,
        )
        .join("")}
      ${apiLink ? `<a class="secondary compact" href="${esc(apiLink)}" target="_blank" rel="noreferrer" title="打开原始 JSON API 接口">${icon("braces")}JSON API</a>` : ""}
    </div>
  `;
  host.onclick = (event) => {
    if (event.target.closest("[data-account-open]")) {
      selectView("account");
      return;
    }
    const pBtn = event.target.closest("[data-presc]");
    if (pBtn) void executePrescription(pBtn.dataset.presc);
  };
  icons();
}

function renderAccountDashboard() {
  const host = $("account-dashboard");
  if (!host) return;
  const acc = state.account;
  if (!acc || !acc.deep) {
    host.innerHTML = `<div class="empty-table account-empty">
      <h3>${esc(t("No account loaded yet"))}</h3>
      <p class="muted small">${esc(t("Enter your osu! username / ID above or import local .osr replays to inspect Top 200 BPs, recent practice runs, buried dual-key records, 320:300 ratio, LN tail leak diagnostics and 1-click progression tables."))}</p>
    </div>`;
    return;
  }

  const d = acc.deep;
  const c = d.counts;
  const sb = d.style_breakdown;
  const accKey = acc.key_count || state.keys;
  const otherKey = accKey === 4 ? 7 : 4;
  const avatar = safeUrl(acc.avatar || `https://a.ppy.sh/${acc.id}`);
  const flag = flagUrl(acc.country);
  const apiUrl = `${location.origin}/api/player/analyze?user=${encodeURIComponent(acc.id || acc.username)}&keys=${accKey}`;

  const styleCard = (title, toneClass, bucket, subNote) => `
    <div class="diag-card ${toneClass}">
      <div class="diag-card-head">
        <h4>${esc(title)}</h4>
        <span class="small muted">${num(bucket.count)} 首样本</span>
      </div>
      <div class="diag-main-num">${bucket.equiv_total_pp ? `~${num(bucket.equiv_total_pp)} pp` : "暂无代表作"}</div>
      <div class="diag-sub">${esc(subNote)}${bucket.top_avg_pp ? ` · Top5 均 ${num(bucket.top_avg_pp)} pp` : ""}</div>
      <div class="diag-metrics">
        <span>中位星级 <strong>${bucket.median_stars != null ? `${num(bucket.median_stars, 2)}★` : "--"}</strong></span>
        <span>中位准度 <strong>${bucket.median_acc != null ? `${num(bucket.median_acc, 2)}%` : "--"}</strong></span>
        <span>彩黄比 320:300 <strong>${bucket.avg_pa_ratio != null ? `${num(bucket.avg_pa_ratio, 2)}:1` : "--"}</strong></span>
        <span>200/100 掉准 <strong>${bucket.avg_good_leak != null ? `${num(bucket.avg_good_leak, 2)}%` : "--"}</strong></span>
      </div>
    </div>`;

  const scoreTabRows =
    state.accountScoreTab === "recent"
      ? d.recent_scores
      : state.accountScoreTab === "most_played"
        ? d.most_played_7k
        : d.active_scores;

  host.innerHTML = `
    <div class="account-hero">
      <div class="hero-profile">
        ${avatar ? `<img class="hero-avatar" src="${esc(avatar)}" alt="" />` : ""}
        <div>
          <div class="hero-name-row">
            <h2><a href="https://osu.ppy.sh/users/${acc.id}/mania" target="_blank" rel="noreferrer">${esc(acc.username)}</a></h2>
            ${flag ? `<img class="country-flag" src="${esc(safeUrl(flag))}" alt="${esc(acc.country)}" />` : ""}
            <span class="api-tag">${accKey}K · ${acc.api_powered ? "API v2 + 分支定界穿透取证" : "公开主页解析"}</span>
          </div>
          <div class="hero-kpis">
            <span>${accKey}K <strong>${num(acc.pp, 2)} pp</strong>${acc.profile_rank ? ` (#${num(acc.profile_rank)})` : ""}</span>
            ${accKey === 7 && acc.pp_4k ? `<span>4K <strong>${num(acc.pp_4k, 2)} pp</strong>${acc.rank_4k ? ` (#${num(acc.rank_4k)})` : ""}</span>` : ""}
            ${accKey === 4 && acc.pp_7k ? `<span>7K <strong>${num(acc.pp_7k, 2)} pp</strong>${acc.rank_7k ? ` (#${num(acc.rank_7k)})` : ""}</span>` : ""}
            ${acc.accuracy != null ? `<span>总准度 <strong>${num(acc.accuracy, 2)}%</strong></span>` : ""}
            ${acc.play_time_hours ? `<span>Mania 时长 <strong>${num(acc.play_time_hours, 1)}h</strong></span>` : ""}
          </div>
          <div class="hero-coverage small muted">
            扫描范围：总 Mania BP 前 ${num(c.total_mania_bps_checked)}（${accKey}K ${num(c.mania_7k_bps)} 首 / ${otherKey}K ${num(c.mania_4k_bps)} 首）
            · 双修穿透追回 ${num(c.recovered_7k_scores)} 首
            · 近期 ${accKey}K 练习 ${num(c.recent_7k_plays)} 把（过关 ${num(c.recent_7k_passed)} / 失败 ${num(c.recent_7k_failed)}）
            ${c.local_replays_analyzed ? ` · 本地 .osr ${num(c.local_replays_analyzed)} 把` : ""}
            · 客户端：Stable ${num(d.client_breakdown.stable)} / Lazer(CL) ${num(d.client_breakdown.lazer_cl)} / Lazer(V2) ${num(d.client_breakdown.lazer_v2)}
          </div>
        </div>
      </div>
      <div class="hero-right">
        <div class="hero-dans">
          <div><span class="small muted">${accKey}K 常规</span>${danCell(acc.regular, "regular")}</div>
          <div><span class="small muted">${accKey}K LN</span>${danCell(acc.ln, "ln")}</div>
        </div>
        <div class="hero-buttons">
          <button type="button" class="secondary compact accent-border" id="acc-toggle-keys">${icon("repeat")}切换 ${otherKey}K 诊断</button>
          <button type="button" class="secondary compact" id="acc-refresh-live">${icon("refresh-cw")}实时重扫</button>
          <button type="button" class="secondary compact" id="acc-copy-api" data-api-url="${esc(apiUrl)}">${icon("link")}复制 API 接口</button>
          <button type="button" class="secondary compact" id="acc-export-json">${icon("download")}导出 JSON</button>
        </div>
      </div>
    </div>

    <section class="account-block">
      <div class="block-head">
        <h3>一键跳转个人专属 0.25★ 阶梯查表</h3>
        <span class="small muted">根据你的纯米/LN 真实单曲水平自动对齐分段与键型过滤</span>
      </div>
      <div class="prescription-grid">
        ${d.prescriptions
          .map(
            (p) => `<button type="button" class="prescription-card" data-presc="${esc(p.id)}">
              <div class="presc-top">
                <strong>${esc(p.title)}</strong>
                <span class="presc-badge">${esc(p.badge)}</span>
              </div>
              <p>${esc(p.description)}</p>
              <span class="presc-cta">立即生成此阶梯表 →</span>
            </button>`,
          )
          .join("")}
      </div>
    </section>

    <section class="account-block">
      <div class="block-head">
        <h3>纯米 vs 混合 vs 面条 实测三维战力拆解</h3>
        <span class="small muted">基于 .osu 精确 LN 占比与单曲 320:300 / 200 判定取证</span>
      </div>
      <div class="diag-grid">
        ${styleCard("纯米战力 (Rice <12% LN)", "tone-rice", sb.rice, "单发乱打 / 和弦 / 纵连")}
        ${styleCard("少面/混合战力 (12%-40% LN)", "tone-hybrid", sb.hybrid, "短按混合 / 切分协调")}
        ${styleCard("面条战力 (LN ≥40%)", "tone-ln", sb.ln, "长押保持 / 面尾释放")}
      </div>
    </section>

    <div class="account-two-col">
      <section class="account-block">
        <div class="block-head">
          <h3>深度诊断与偏科定位</h3>
        </div>
        <div class="findings-list">
          ${d.findings
            .map(
              (f) => `<div class="finding-item finding-${esc(f.tone)}">
                <strong>${esc(f.title)}</strong>
                <p>${esc(f.detail)}</p>
              </div>`,
            )
            .join("")}
        </div>
      </section>

      <section class="account-block">
        <div class="block-head">
          <h3>Mania Tracker ${accKey}K 六维子技术栈</h3>
          <span class="small muted">${(() => {
            const otherTr = accKey === 4 ? acc.tracker_7k : acc.tracker_4k;
            return otherTr?.regular
              ? `对比 ${otherKey}K：常规 ${esc(otherTr.regular.label)}${otherTr.ln ? ` / LN ${esc(otherTr.ln.label)}` : ""}`
              : `${accKey}K 细分段位评估`;
          })()}</span>
        </div>
        ${
          d.skill_items.length
            ? `<div class="skill-bars">
                ${(() => {
                  const maxScale = Math.max(
                    accKey === 4 ? 17 : 13,
                    ...d.skill_items.map((x) => (x.dan?.rating || 0) * 1.05),
                  );
                  return d.skill_items
                    .map((sk) => {
                      const pct = Math.min(100, Math.max(6, (sk.dan.rating / maxScale) * 100));
                      return `<div class="skill-bar-row">
                        <div class="skill-bar-meta">
                          <span>${esc(sk.label)}</span>
                          <strong>${esc(sk.dan.label)} <small class="muted">(${num(sk.dan.rating, 2)})</small></strong>
                        </div>
                        <div class="skill-bar-track"><div class="skill-bar-fill ${sk.id.startsWith("ln") ? "fill-mint" : "fill-pink"}" style="width:${pct}%"></div></div>
                      </div>`;
                    })
                    .join("");
                })()}
              </div>`
            : `<div class="empty-inline muted small">Mania Tracker 暂无该账号的 ${accKey}K 细分技术栈记录（需积累更多 ${accKey}K Ranked 成绩）。</div>`
        }
      </section>
    </div>

    ${
      d.refarm_targets.length
        ? `<section class="account-block">
            <div class="block-head">
              <h3>旧图提准吃分潜力榜（最快涨分 Top ${num(d.refarm_targets.length)}）</h3>
              <span class="small muted">你已经会打的在库 ${accKey}K 谱面：清理少量 Miss / 200 即可直接暴涨单曲 pp</span>
            </div>
            <div class="table-scroll">
              <table class="map-table compact-map-table">
                <thead>
                  <tr>
                    <th>谱面</th>
                    <th>米面</th>
                    <th>倍速 / 星级</th>
                    <th class="numeric">当前成绩</th>
                    <th class="numeric">提准目标</th>
                    <th class="numeric">潜在涨幅</th>
                    <th>下载</th>
                  </tr>
                </thead>
                <tbody>
                  ${d.refarm_targets
                    .map((tItem) => {
                      const sm = styleMeta(tItem);
                      return `<tr>
                        <td><a href="${esc(tItem.osu_url)}" target="_blank" rel="noreferrer"><strong>${esc(tItem.title)}</strong></a> <span class="muted small">[${esc(tItem.difficulty)}]</span></td>
                        <td><span class="style-badge ${sm.cls}">${esc(sm.label)}${sm.pct != null ? ` ${sm.pct}%` : ""}</span></td>
                        <td><span class="speed-badge speed-${tItem.mod}">${tItem.mod}</span> <span class="star-value">${num(tItem.stars, 2)}★</span></td>
                        <td class="numeric">${num(tItem.current_acc, 2)}% · <strong>${num(tItem.current_pp)} pp</strong>${tItem.miss_count ? ` <span class="muted small">(${tItem.miss_count}m)</span>` : ""}</td>
                        <td class="numeric">${num(tItem.target_acc, 1)}% → <strong>${num(tItem.target_pp)} pp</strong></td>
                        <td class="numeric gain-cell">+${num(tItem.gain_pp)} pp</td>
                        <td><a class="download-link" href="${esc(tItem.download_sayo)}" target="_blank" rel="noreferrer">Sayo</a></td>
                      </tr>`;
                    })
                    .join("")}
                </tbody>
              </table>
            </div>
          </section>`
        : ""
    }

    <section class="account-block">
      <div class="block-head">
        <h3>${c.recovered_7k_scores > 0 ? `深度穿透追回 ${accKey}K 成绩与练习档案` : `${accKey}K 成绩档案与近期练习解析`}</h3>
        <div class="pill-row">
          <button type="button" class="pill ${state.accountScoreTab === "active" ? "active" : ""}" data-acc-tab="active">有效 ${accKey}K 代表作 (${num(d.active_scores.length)}${c.unique_7k_analyzed > d.active_scores.length ? ` / 共${num(c.unique_7k_analyzed)}` : ""})</button>
          <button type="button" class="pill ${state.accountScoreTab === "recent" ? "active" : ""}" data-acc-tab="recent">近期练习含失败 (${num(d.recent_scores.length)})</button>
          <button type="button" class="pill ${state.accountScoreTab === "most_played" ? "active" : ""}" data-acc-tab="most_played">历史常打 ${accKey}K 谱面 (${num(d.most_played_7k.length)})</button>
        </div>
      </div>
      ${renderAccountScoreTable(scoreTabRows, state.accountScoreTab, accKey)}
    </section>
  `;

  host.querySelector("#acc-toggle-keys")?.addEventListener("click", () => {
    void setKeyMode(otherKey, { reloadAccount: true, autoSwitchTable: true });
  });
  host.querySelector("#acc-refresh-live")?.addEventListener("click", () => {
    void runAccountAnalysis({ refresh: true, switchTab: false });
  });
  host.querySelector("#acc-copy-api")?.addEventListener("click", async (e) => {
    const url = e.currentTarget.dataset.apiUrl;
    try {
      await navigator.clipboard.writeText(url);
      toast("已复制 JSON API 接口直链到剪贴板");
    } catch {
      window.open(url, "_blank");
    }
  });
  host.querySelector("#acc-export-json")?.addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(state.account, null, 2)], {
      type: "application/json",
    });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${acc.username || "player"}_${accKey}k_deep_analysis.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });
  host.querySelectorAll("[data-presc]").forEach((btn) => {
    btn.addEventListener("click", () =>
      void executePrescription(btn.dataset.presc),
    );
  });
  host.querySelectorAll("[data-acc-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.accountScoreTab = btn.dataset.accTab;
      renderAccountDashboard();
    });
  });
  icons();
}

function renderAccountScoreTable(rows, tab, accKey = state.keys) {
  if (!rows || !rows.length) {
    return `<div class="empty-inline muted small">该分类下暂无 ${accKey}K 记录。</div>`;
  }
  if (tab === "most_played") {
    return `<div class="table-scroll"><table class="map-table compact-map-table">
      <thead><tr><th>常打 ${accKey}K 谱面（含未上架段位/练习包）</th><th>状态</th><th>米面</th><th class="numeric">星级</th><th class="numeric">累计游玩次数</th><th>下载</th></tr></thead>
      <tbody>
        ${rows
          .map((m) => {
            const sm = styleMeta(m);
            return `<tr>
              <td><a href="${esc(m.osu_url)}" target="_blank" rel="noreferrer"><strong>${esc(m.artist)} - ${esc(m.title)}</strong></a> <span class="difficulty">[${esc(m.difficulty)}]</span></td>
              <td><span class="small muted">${esc(m.status)}</span></td>
              <td><span class="style-badge ${sm.cls}">${esc(sm.label)}${sm.pct != null ? ` ${sm.pct}%` : ""}</span></td>
              <td class="numeric star-value">${num(m.stars, 2)}★</td>
              <td class="numeric"><strong>${num(m.play_count)}</strong> 次</td>
              <td><a class="download-link" href="${esc(m.download_sayo)}" target="_blank" rel="noreferrer">Sayo</a></td>
            </tr>`;
          })
          .join("")}
      </tbody>
    </table></div>`;
  }

  const sourceLabel = (s) => {
    if (s.source === "best") return s.bp_rank ? `BP #${s.bp_rank}` : "BP";
    if (s.source === "recovered") return "常打追回";
    if (s.source === "pinned") return "主页置顶";
    if (s.source === "local_osr") return "本地.osr";
    return s.passed ? "近期过关" : "近期FAIL";
  };
  const clientLabel = (c) =>
    ({ stable: "Stable", lazer_cl: "Lazer+CL", lazer_v2: "Lazer V2" })[c] || c;

  return `<div class="table-scroll"><table class="map-table compact-map-table">
    <thead>
      <tr>
        <th>来源</th>
        <th>谱面</th>
        <th>米面 / 键型</th>
        <th>倍速 / 星级</th>
        <th class="numeric">准确率</th>
        <th class="numeric">彩黄比 / 失误</th>
        <th class="numeric">实得 / SS pp</th>
        <th>端</th>
      </tr>
    </thead>
    <tbody>
      ${rows
        .map((s) => {
          const j = s.judgements;
          return `<tr class="${s.passed === false ? "failed-row" : ""}">
            <td><span class="source-pill ${s.passed === false ? "pill-fail" : ""}">${esc(sourceLabel(s))}</span></td>
            <td><a href="${esc(s.osu_url)}" target="_blank" rel="noreferrer"><strong>${esc(s.title)}</strong></a> <div class="small muted">${esc(s.artist)} · [${esc(s.difficulty)}]</div></td>
            <td>${renderStyleAndPatterns(s)}</td>
            <td><span class="speed-badge speed-${s.mod}">${s.mod}</span> <span class="star-value">${num(s.stars ?? s.base_stars, 2)}★</span></td>
            <td class="numeric"><strong>${num(s.acc, 2)}%</strong></td>
            <td class="numeric">${s.pa_ratio != null ? `${num(s.pa_ratio, 2)}:1` : "--"}${j ? `<div class="small muted">200:${j.good} · M:${j.miss}</div>` : ""}</td>
            <td class="numeric"><strong class="pp-value">${s.pp != null ? num(s.pp, 1) : s.estimated_pp != null ? `~${num(s.estimated_pp, 0)}` : "--"}</strong> <span class="muted small">/ ${num(s.pp_max, 0)}</span></td>
            <td><span class="small muted">${esc(clientLabel(s.client))}</span></td>
          </tr>`;
        })
        .join("")}
    </tbody>
  </table></div>`;
}

// ========================
// Main Result Rendering, Charts & Tables
// ========================
function renderResult(preserveSelection = false) {
  const r = state.result;
  if (!r) return;
  if (!preserveSelection) state.selected.clear();
  if (!preserveSelection) state.tables.clear();
  if (!preserveSelection) state.closedTiers.clear();
  if (!preserveSelection) {
    state.details.clear();
    for (const name of ["pp-detail", "dan-detail", "map-detail"])
      $(name).hidden = true;
  }
  const s = r.summary;
  $("stat-players").textContent = num(s.players);
  $("stat-rank").textContent =
    s.rank_min == null
      ? "--"
      : s.rank_min === s.rank_max
        ? `#${num(s.rank_min)}`
        : `#${num(s.rank_min)} - ${num(s.rank_max)}`;
  $("stat-pp").textContent =
    s.pp_min == null
      ? "--"
      : s.pp_min === s.pp_max
        ? sourceNumber(s.pp_min)
        : `${sourceNumber(s.pp_min)} - ${sourceNumber(s.pp_max)}`;
  $("stat-maps").textContent = num(s.maps);
  $("stat-map-note").textContent =
    `${num(s.unique_maps)} ${t("unique maps")} / ${num(s.sets)} ${t("sets")}`;
  $("stat-player-note").textContent = locale.startsWith("zh")
    ? `${num(s.bp_complete)} 人完整 BP 入库`
    : `${num(s.bp_complete)} complete BP collection${s.bp_complete === 1 ? "" : "s"}`;
  $("players-count").textContent = num(s.players);
  $("maps-count").textContent = num(s.maps);
  $("all-players").disabled = !s.players;
  $("dan-players").disabled = !s.players;
  const when = new Date(r.completed_at).toLocaleString(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const rk = r.query?.keys === 4 ? 4 : 7;
  state.resultsByKey[rk] = r;
  updateKeyModeLabels(rk);
  $("result-time").textContent =
    `${rk}K · ${r.query.mode === "rank" ? t("World rank") : `${rk}K pp`} ${sourceNumber(r.query.min)} - ${sourceNumber(r.query.max)} / ${when}` +
    (r.partial
      ? ` / ${r.phase === "snapshot" ? t("Snapshot preview") + " " + r.snapshot_date : t("Quick result")} · ${t("Updating in background")}`
      : "");
  $("notes-open").hidden = !r.issues.length;
  $("notes-open").innerHTML =
    `${icon("circle-alert")} ${num(r.issues.length)} ${t("source notes")}`;
  $("pp-subtitle").textContent =
    `${num(r.players.filter((p) => Number.isFinite(p.pp)).length)} ${t(`players with exact ${rk}K pp`)}`;
  $("map-subtitle").textContent =
    `${num(s.maps)} ${t("entries")} / ${num(r.coverage.total_scores)} ${t("best performances checked")}`;
  $("frequency-subtitle").textContent = locale.startsWith("zh")
    ? `当前分段样本池共 ${num(s.players)} 名 ${rk}K 玩家 · 按 0.25★ 严格递增分档`
    : `Distinct players out of ${num(s.players)} in this pool`;
  r.maps.forEach((map, index) => {
    map.frequency_rank = index + 1;
    const rate = { HT: 0.75, NM: 1, DT: 1.5 }[map.mod];
    map.display_bpm = map.bpm * rate;
    map.display_length = map.length / rate;
  });
  populateDanCohortFilters(r.players);
  renderCharts();
  renderMissing("regular");
  renderMissing("ln");
  createTable("players-table", r.players, "players");
  createTable("dans-table", r.players, "dan");
  $("players-roster-count").textContent = `${num(s.players)} ${t("players")}`;
  $("dans-roster-count").textContent = `${num(s.players)} ${t("players")}`;
  renderMapViews();
  for (const [id, detail] of state.details)
    if (!$(id).hidden) {
      const rows = detail.select(r);
      $(id).querySelector(".detail-header span").textContent =
        `${num(rows.length)} ${t("results")}`;
      createTable(id + "-table", rows, detail.type);
    }
  icons();
}

const rangeLabel = (bin, unit = "pp") =>
  bin.min === bin.max
    ? `${sourceNumber(bin.min)} ${unit}`
    : `${sourceNumber(bin.min)} - ${sourceNumber(bin.max)} ${unit}`;

function drawChart(
  name,
  bins,
  {
    color = "#e9659a",
    unit = "pp",
    axis = "7K pp",
    kind = "players",
    onSelect,
    categorical = false,
  } = {},
) {
  state.charts.get(name)?.destroy();
  state.charts.delete(name);
  state.bins.set(name, bins);
  const empty = $(`${name}-empty`);
  empty.hidden = bins.length > 0;
  $(`${name}-chart`).hidden = !bins.length;
  $(`${name}-bin-controls`).hidden = !bins.length;
  if (!bins.length) return;
  const labels = bins.map((b) => (categorical ? b.label : rangeLabel(b, unit)));
  const select = $(`${name}-bins`);
  select.innerHTML =
    `<option value="">${esc(t("Choose an interval"))}</option>` +
    bins
      .map(
        (b, i) =>
          `<option value="${i}">${esc(labels[i])} (${b.rows.length})</option>`,
      )
      .join("");
  select.onchange = () => {
    if (select.value !== "")
      onSelect(bins[Number(select.value)], labels[Number(select.value)]);
  };
  const chart = new Chart($(`${name}-chart`), {
    type: "bar",
    data: {
      labels,
      datasets: [
        {
          data: bins.map((b) => b.rows.length),
          backgroundColor: color,
          borderRadius: 4,
          borderSkipped: "bottom",
          hoverBackgroundColor: color === "#e9659a" ? "#ffadd0" : "#aff6e2",
          barPercentage: 0.92,
          categoryPercentage: 0.94,
          maxBarThickness: 84,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 250 },
      onHover: (event, points) => {
        event.native.target.style.cursor = points.length
          ? "pointer"
          : "default";
      },
      onClick: (event, elements) => {
        if (!elements.length) return;
        const index = elements[0].index;
        select.value = String(index);
        onSelect(bins[index], labels[index]);
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          backgroundColor: "#171318",
          borderColor: "#67515e",
          borderWidth: 1,
          titleColor: "#fff1f8",
          bodyColor: "#e2cbd7",
          padding: 12,
          displayColors: false,
          callbacks: {
            title: (items) => {
              const b = bins[items[0].dataIndex];
              return categorical
                ? b.label
                : b.min === b.max
                  ? labels[items[0].dataIndex]
                  : `${sourceNumber(b.min)} <= ${unit} ${b.last ? " <=" : " <"} ${sourceNumber(b.max)}`;
            },
            label: (item) =>
              `${num(item.raw)} ${t(kind === "players" ? "Players" : "Beatmap entries")}`,
          },
        },
      },
      scales: {
        x: {
          grid: { display: false },
          border: { color: "#4b3c45" },
          ticks: {
            color: "#b5a6af",
            maxRotation: categorical ? 45 : 0,
            autoSkip: true,
            maxTicksLimit: categorical ? 18 : 10,
            font: { family: "Helper Nunito", size: 11 },
            callback: (value, index) =>
              categorical ? bins[index]?.label : sourceNumber(bins[index]?.min),
          },
          title: {
            display: true,
            text: t(axis),
            color: "#ad9ca7",
            padding: { top: 12 },
            font: { family: "Helper Nunito", size: 12 },
          },
        },
        y: {
          beginAtZero: true,
          grace: "12%",
          grid: { color: "#43373f77" },
          border: { display: false },
          ticks: {
            precision: 0,
            color: "#aa97a2",
            maxTicksLimit: 6,
            font: { family: "Helper Nunito", size: 11 },
          },
          title: {
            display: true,
            text: kind === "players" ? t("Players") : t("Beatmap entries"),
            color: "#ad9ca7",
            font: { family: "Helper Nunito", size: 12 },
          },
        },
      },
    },
  });
  state.charts.set(name, chart);
}

function renderCharts() {
  const r = state.result;
  if (!r) return;
  const rk = r.query?.keys === 4 ? 4 : 7;
  drawChart("pp", histogram(r.players, "pp"), {
    axis: `${rk}K pp`,
    onSelect: (bin, label) =>
      openPlayerDetail(
        "pp-detail",
        bin.rows,
        label,
        false,
        (r) =>
          r.players.filter(
            (p) =>
              Number.isFinite(p.pp) &&
              p.pp >= bin.min &&
              (bin.last ? p.pp <= bin.max : p.pp< bin.max),
          ),
      ),
  });
  for (const side of ["regular", "ln"]) {
    $(`${side}-coverage`).textContent =
      `${num(r.summary[side])} / ${num(r.summary.players)} ${t("players")}`;
    drawChart(side, danHistogram(r.players, side), {
      color: side === "ln" ? "#7cddc3" : "#e9659a",
      categorical: true,
      axis: side === "ln" ? t("LN dan") : t("Regular dan"),
      onSelect: (bin, label) =>
        openPlayerDetail(
          "dan-detail",
          bin.rows,
          `${side === "ln" ? "LN" : t("Regular")} / ${label}`,
          true,
          (r) => r.players.filter((p) => p[side]?.group === bin.label),
        ),
    });
  }
  drawMapsChart();
}

function drawMapsChart() {
  if (!state.result) return;
  const metricKey =
    state.metric === "pp_median" &&
    !state.result.maps.some((m) => Number.isFinite(m.pp_median))
      ? "pp_max"
      : state.metric;
  drawChart("maps", histogram(state.result.maps, metricKey), {
    color: "#7cddc3",
    unit: metricKey === "stars" ? "stars" : "pp",
    axis:
      metricKey === "stars"
        ? t("osu!mania star rating")
        : metricKey === "pp_median"
          ? t("Achieved pp")
          : t("Perfect pp ceiling"),
    kind: "beatmap entries",
    onSelect: (bin, label) => {
      openMapDetail(
        bin.rows,
        label,
        (r) =>
          r.maps.filter(
            (m) =>
              Number.isFinite(m[metricKey]) &&
              m[metricKey] >= bin.min &&
              (bin.last ? m[metricKey] <= bin.max : m[metricKey] < bin.max),
          ),
      );
    },
  });
  const rk = state.result.query?.keys === 4 ? 4 : 7;
  $("maps-chart").setAttribute(
    "aria-label",
    metricKey === "stars"
      ? t(`${rk}K beatmap star rating histogram`)
      : metricKey === "pp_median"
        ? t(`${rk}K beatmap achieved pp histogram`)
        : t(`${rk}K beatmap perfect pp histogram`),
  );
}

document.querySelectorAll("input[name=map-metric]").forEach((el) =>
  el.addEventListener("change", () => {
    state.metric = el.value;
    $("map-detail").hidden = true;
    drawMapsChart();
  }),
);

function renderMissing(side) {
  const players = state.result.players.filter((p) => !p[side]);
  const host = $(`${side}-missing`);
  host.innerHTML = players.length
    ? `<details><summary>${num(players.length)} ${t("players without")} ${side === "ln" ? "LN" : "regular"} ${t("dan data")}</summary><div>${players.map((p) => `<a href="https://osu.ppy.sh/users/${p.id}/mania" target="_blank" rel="noreferrer">${esc(p.username)}</a>`).join("")}</div></details>`
    : "";
}

function detailHeader(title, count) {
  return `<div class="detail-header"><div><h3>${esc(title)}</h3><span>${num(count)} ${t("results")}</span></div><button class="icon-button collapse-detail" title="${t("Collapse list")}" aria-label="${t("Collapse list")}">${icon("chevron-up")}</button></div><div class="detail-table"></div>`;
}

function openPlayerDetail(id, rows, title, dan, select) {
  state.details.set(id, { select, type: dan ? "dan" : "players" });
  const host = $(id);
  host.hidden = false;
  host.innerHTML = detailHeader(title, rows.length);
  host.querySelector(".collapse-detail").onclick = () => (host.hidden = true);
  host.querySelector(".detail-table").id = id + "-table";
  createTable(id + "-table", rows, dan ? "dan" : "players");
  icons();
  host.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function openMapDetail(rows, title, select) {
  state.details.set("map-detail", { select, type: "maps" });
  const host = $("map-detail");
  host.hidden = false;
  host.innerHTML = detailHeader(title, rows.length);
  host.querySelector(".collapse-detail").onclick = () => (host.hidden = true);
  host.querySelector(".detail-table").id = "map-detail-table";
  createTable("map-detail-table", rows, "maps");
  icons();
  host.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function focusRoster(id) {
  const search = $(id).querySelector(".search-input");
  search.focus({ preventScroll: true });
  $(id).scrollIntoView({ behavior: "smooth", block: "start" });
}
$("all-players").onclick = () => focusRoster("players-table");
$("dan-players").onclick = () => focusRoster("dans-table");

function playerColumns(dan) {
  return [
    { key: "rank", name: t("Rank"), numeric: true },
    { key: "username", name: t("Player") },
    { key: "country", name: t("Country") },
    { key: "pp", name: `${state.keys}K pp`, numeric: true },
    { key: "accuracy", name: t("Accuracy"), numeric: true },
    ...(dan
      ? [
          { key: "regular.rating", name: t("Regular dan") },
          { key: "regular.rating", name: t("Regular rating"), numeric: true },
          { key: "ln.rating", name: t("LN dan") },
          { key: "ln.rating", name: t("LN rating"), numeric: true },
        ]
      : [
          { key: "play_count", name: t("Play count"), numeric: true },
          { key: "ranked_score", name: t("Ranked score"), numeric: true },
          { key: "ss", name: "SS", numeric: true },
          { key: "s", name: "S", numeric: true },
          { key: "a", name: "A", numeric: true },
        ]),
  ];
}

const mapColumns = [
  { key: "frequency_rank", name: "#", numeric: true },
  { key: "title", name: t("Beatmap") },
  { key: "ln_ratio", name: t("Style / Pattern") },
  { key: "mod", name: t("Speed") },
  { key: "stars", name: t("Stars"), numeric: true },
  { key: "pp_median", name: t("Cohort pp"), numeric: true },
  { key: "pp_max", name: t("PP ceiling"), numeric: true },
  { key: "frequency", name: t("Players"), numeric: true },
  { key: "display_bpm", name: "BPM", numeric: true },
  { key: "display_length", name: t("Length"), numeric: true },
  { name: t("No-video download") },
];

function createTable(id, rows, type, { bulk = false } = {}) {
  const host = $(id);
  const previous = state.tables.get(id);
  if (previous && host.querySelector(".table-toolbar")) {
    previous.rows = rows;
    renderTable(previous);
    return;
  }
  const table = {
    id,
    rows,
    type,
    bulk,
    query: "",
    page: 1,
    size: 25,
    key: type === "maps" ? "frequency" : "rank",
    direction: type === "maps" ? -1 : 1,
  };
  if (previous)
    for (const key of ["query", "page", "size", "key", "direction"])
      table[key] = previous[key];
  state.tables.set(id, table);
  host.innerHTML = `<div class="table-toolbar"><input type="search" class="search-input" placeholder="${type === "maps" ? t("Filter title, artist or mapper") : type === "dan" ? t("Filter player, country or dan") : t("Filter player, country or pp")}" aria-label="${type === "maps" ? t("Filter beatmaps") : t("Filter players")}"><div class="table-actions">${
    type === "maps"
      ? `<label class="small muted">${t("Sort")} <select class="sort-select" aria-label="${t("Sort beatmaps")}">${[
          { key: "frequency", name: t("Players") },
          { key: "stars", name: t("Stars") },
          { key: "pp_median", name: t("Cohort pp") },
          { key: "pp_max", name: t("PP ceiling") },
          { key: "ln_ratio", name: "LN%" },
          { key: "nps", name: "NPS" },
          { key: "title", name: t("Title") },
          { key: "artist", name: t("Artist") },
          { key: "creator", name: t("Mapper") },
          { key: "difficulty", name: t("Difficulty") },
          { key: "mod", name: t("Speed") },
          { key: "display_bpm", name: "BPM" },
          { key: "display_length", name: t("Length") },
        ]
          .map((c) => `<option value="${c.key}">${c.name}</option>`)
          .join(
            "",
          )}</select></label><button class="icon-button reverse-sort" title="${t("Reverse sort")}" aria-label="${t("Reverse sort")}">${icon("arrow-down-up")}</button>`
      : ""
  }${bulk ? `<span class="selection-count"></span><button class="secondary compact batch-download" disabled>${icon("download")}${t("Download selected")}</button>` : ""}</div></div><div class="table-scroll"></div><div class="pagination"></div>`;
  host.querySelector(".search-input").value = table.query;
  host.querySelector(".search-input").oninput = (event) => {
    table.query = event.target.value.toLowerCase();
    table.page = 1;
    renderTable(table);
  };
  const select = host.querySelector(".sort-select");
  if (select) select.value = table.key;
  if (select)
    select.onchange = () => {
      table.key = select.value;
      table.page = 1;
      renderTable(table);
    };
  const reverse = host.querySelector(".reverse-sort");
  if (reverse)
    reverse.onclick = () => {
      table.direction *= -1;
      renderTable(table);
    };
  host
    .querySelector(".batch-download")
    ?.addEventListener("click", startDownloads);
  host.onclick = (event) => {
    const sort = event.target.closest("[data-sort]");
    if (sort) {
      const key = sort.dataset.sort;
      table.direction = table.key === key ? -table.direction : 1;
      table.key = key;
      table.page = 1;
      if (select && [...select.options].some((o) => o.value === key))
        select.value = key;
      renderTable(table);
    }
    const page = event.target.closest("[data-page]");
    if (page) {
      table.page = Number(page.dataset.page);
      renderTable(table);
    }
  };
  host.onchange = (event) => {
    if (event.target.matches(".page-size")) {
      table.size = Number(event.target.value);
      table.page = 1;
      renderTable(table);
    }
    if (event.target.matches(".select-row")) {
      const key = event.target.dataset.key;
      if (event.target.checked) state.selected.add(key);
      else state.selected.delete(key);
      refreshSelections();
    }
    if (event.target.matches(".select-all")) {
      for (const row of filtered(table))
        if (event.target.checked) state.selected.add(row.key);
        else state.selected.delete(row.key);
      refreshSelections();
    }
  };
  renderTable(table);
}

function filtered(table) {
  const { rows, query, type } = table;
  return query
    ? rows.filter((r) =>
        (type === "maps"
          ? [r.title, r.artist, r.creator, r.difficulty, r.mod]
          : [
              r.username,
              r.country,
              countryName(r),
              String(r.pp ?? ""),
              sourceNumber(r.pp),
              ...(type === "dan"
                ? [r.regular?.label, r.regular?.group, r.ln?.label, r.ln?.group]
                : []),
            ]
        ).some((v) =>
          String(v || "")
            .toLowerCase()
            .includes(query),
        ),
      )
    : rows;
}

function playerRow(p, dan) {
  const avatar = safeUrl(p.avatar || `https://a.ppy.sh/${p.id}`);
  const flag = flagUrl(p.country);
  return `<td class="numeric rank-cell">#${num(p.rank)}</td><td><a class="player-link" href="https://osu.ppy.sh/users/${p.id}/mania" target="_blank" rel="noreferrer"><img class="avatar" src="${esc(avatar)}" alt="" loading="lazy">${esc(p.username)}</a></td><td><span class="country" title="${esc(countryName(p))}">${flag ? `<img class="country-flag" src="${esc(safeUrl(flag))}" alt="${esc(countryName(p))}" loading="lazy">` : ""}${esc(p.country)}</span></td><td class="numeric pp-value">${sourceNumber(p.pp)}</td><td class="numeric">${num(p.accuracy, 2)}%</td>${dan ? `<td class="dan-value">${danCell(p.regular, "regular")}</td><td class="numeric">${num(p.regular?.rating, 2)}</td><td class="ln-value">${danCell(p.ln, "ln")}</td><td class="numeric">${num(p.ln?.rating, 2)}</td>` : `<td class="numeric">${num(p.play_count)}</td><td class="numeric">${num(p.ranked_score)}</td><td class="numeric">${num(p.ss)}</td><td class="numeric">${num(p.s)}</td><td class="numeric">${num(p.a)}</td>`}`;
}

const countries = new Intl.DisplayNames(["en"], { type: "region" });
function countryName(player) {
  if (player.country_name) return player.country_name;
  return /^[A-Z]{2}$/.test(player.country || "")
    ? countries.of(player.country)
    : player.country || "Unknown";
}

const GREEK_DAN_SYMBOLS = {
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  iota: "ι",
  kappa: "κ",
  lambda: "λ",
  omega: "Ω",
  tachyon: "⚡",
  luminal: "✦",
};

function danCell(dan, side) {
  if (!dan) return `<span class="muted small">${esc(t("Not available"))}</span>`;
  const badge = danBadge(dan.label, side);
  const raw = String(dan.label || "").trim();
  const suffix = badge ? badge.suffix : raw.match(/[+-]+$/)?.[0] || "";
  const tone =
    { "--": "low", "-": "mid-low", "+": "mid-high", "++": "high" }[suffix] ||
    "mid";
  if (badge) {
    return `<span class="dan-badge" title="${esc(raw)}"><span class="dan-badge-art"><img src="${badge.src}" alt="${esc(raw)}" loading="lazy">${suffix ? `<b class="dan-suffix ${tone}">${esc(suffix)}</b>` : ""}</span><span class="dan-label">${esc(raw)}</span></span>`;
  }
  const baseClean = raw
    .replace(/[+-]+$/, "")
    .replace(/\s*dan$/i, "")
    .trim();
  const lower = baseClean.toLowerCase();
  const emblem =
    GREEK_DAN_SYMBOLS[lower] ||
    (/^\d+$/.test(lower) ? lower : baseClean.slice(0, 3).toUpperCase());
  const displayLabel = GREEK_DAN_SYMBOLS[lower]
    ? baseClean.charAt(0).toUpperCase() + baseClean.slice(1) + suffix
    : raw;
  return `<span class="dan-badge" title="${esc(raw)}"><span class="dan-badge-art"><span class="dan-badge-emblem ${side === "ln" ? "emblem-ln" : "emblem-rc"}">${esc(emblem)}</span>${suffix ? `<b class="dan-suffix ${tone}">${esc(suffix)}</b>` : ""}</span><span class="dan-label">${esc(displayLabel)}</span></span>`;
}

function mapRow(map, bulk) {
  const ratio = state.result.summary.players
    ? (map.frequency / state.result.summary.players) * 100
    : 0;
  const rate = { HT: 0.75, NM: 1, DT: 1.5 }[map.mod];
  const seconds = Math.round(map.length / rate);
  const myPlay = playedLookupMap().get(`${map.beatmap_id}:${map.mod}`);
  const playedBadge = myPlay
    ? ` <span class="played-badge">✓ ${myPlay.pp ? `${num(myPlay.pp, 0)}pp` : "已进库"}</span>`
    : "";
  return `${bulk ? `<td><input type="checkbox" class="select-row" data-key="${esc(map.key)}" aria-label="Select ${esc(map.title)} ${map.mod}" ${state.selected.has(map.key) ? "checked" : ""}></td>` : ""}<td class="numeric rank-cell">${num(map.frequency_rank)}</td><td><div class="map-cell"><img class="map-cover" src="${esc(safeUrl(map.cover))}" alt="" loading="lazy"><div class="map-copy"><div class="artist">${esc(map.artist)}${playedBadge}</div><a href="${esc(map.osu_url)}" target="_blank" rel="noreferrer">${esc(map.title)}</a><div class="difficulty">${esc(map.difficulty)}</div><div class="creator">${esc(map.creator)} / ${esc(map.status)}</div></div></div></td><td>${renderStyleAndPatterns(map)}</td><td><span class="speed-badge speed-${map.mod}">${map.mod === "DT" ? "DT/NC" : map.mod}</span></td><td class="numeric star-value" title="${esc(map.calculation_error || t("osu!mania stars at this speed"))}">${num(map.stars, 2)}</td><td class="numeric">${map.pp_median != null ? `<strong>${num(map.pp_median, 0)}</strong>` : "--"}${map.acc_median != null ? `<span class="freq-percent">${num(map.acc_median, 1)}%</span>` : ""}</td><td class="numeric pp-value" title="${esc(map.calculation_error || t("100% perfect pp ceiling"))}">${num(map.pp_max, 0)}${map.pp_96 != null ? `<span class="freq-percent">96%: ${num(map.pp_96, 0)}</span>` : ""}</td><td class="numeric"><span class="freq-number">${num(map.frequency)}</span><span class="freq-percent">${num(ratio, 1)}%</span></td><td class="numeric">${num(map.bpm * rate, 0)}</td><td class="numeric">${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}</td><td><div class="download-links"><a class="download-link" href="${esc(map.download_osu)}" target="_blank" rel="noreferrer" title="${t("osu! download without video (sign-in may be required)")}" aria-label="${t("osu! no-video download")}">${icon("download")}osu!</a><a class="download-link" href="${esc(map.download_sayo)}" target="_blank" rel="noreferrer" title="${t("SayoBot download without video")}" aria-label="${t("SayoBot no-video download")}">${icon("download")}Sayo</a></div></td>`;
}

function renderTable(table) {
  const host = $(table.id);
  if (!host) return;
  const rows = sorted(filtered(table), table.key, table.direction),
    pages = Math.max(1, Math.ceil(rows.length / table.size));
  table.page = Math.min(table.page, pages);
  const begin = (table.page - 1) * table.size,
    visible = rows.slice(begin, begin + table.size),
    cols =
      table.type === "maps" ? mapColumns : playerColumns(table.type === "dan");
  const markup = `<table class="${table.type === "maps" ? "map-table" : "player-table"}"><thead><tr>${table.bulk ? '<th><input type="checkbox" class="select-all" aria-label="' + t("Select all filtered beatmaps") + '" title="' + t("Select all filtered beatmaps across all pages") + '"></th>' : ""}${cols.map((c) => `<th class="${c.numeric ? "numeric" : ""}" ${c.key === table.key ? `aria-sort="${table.direction === 1 ? "ascending" : "descending"}"` : ""}>${c.key ? `<button data-sort="${c.key}">${esc(c.name)}${icon(c.key === table.key ? (table.direction === 1 ? "arrow-up" : "arrow-down") : "arrow-up-down")}</button>` : esc(c.name)}</th>`).join("")}</tr></thead><tbody>${visible.length ? visible.map((row) => `<tr class="${table.bulk && state.selected.has(row.key) ? "selected-row" : ""}">${table.type === "maps" ? mapRow(row, table.bulk) : playerRow(row, table.type === "dan")}</tr>`).join("") : `<tr><td colspan="${cols.length + (table.bulk ? 1 : 0)}" class="empty-table">${t("No matching")} ${table.type === "maps" ? "beatmaps" : "players"}</td></tr>`}</tbody></table>`;
  host.querySelector(".table-scroll").innerHTML = markup;
  host.querySelector(".pagination").innerHTML =
    `<span>${rows.length ? num(begin + 1) : 0} - ${num(Math.min(begin + table.size, rows.length))} of ${num(rows.length)}</span><div class="pagination-controls"><select class="page-size" aria-label="${t("Rows per page")}">${[25, 50, 100].map((size) => `<option value="${size}" ${table.size === size ? "selected" : ""}>${size} ${t("rows")}</option>`).join("")}</select><button class="icon-button" data-page="${table.page - 1}" ${table.page <= 1 ? "disabled" : ""} title="${t("Previous page")}" aria-label="${t("Previous page")}">${icon("chevron-left")}</button><span>${num(table.page)} / ${num(pages)}</span><button class="icon-button" data-page="${table.page + 1}" ${table.page >= pages ? "disabled" : ""} title="${t("Next page")}" aria-label="${t("Next page")}">${icon("chevron-right")}</button></div>`;
  if (table.bulk) {
    const master = host.querySelector(".select-all"),
      selected = rows.filter((r) => state.selected.has(r.key)).length;
    master.checked = !!rows.length && selected === rows.length;
    master.indeterminate = selected > 0 && selected < rows.length;
    host.querySelector(".selection-count").textContent =
      `${num(state.selected.size)} ${t("selected")}`;
    host.querySelector(".batch-download").disabled = !state.selected.size;
  }
  icons();
}

function refreshSelections() {
  for (const table of state.tables.values()) if (table.bulk) renderTable(table);
  if (state.result) renderLadder(currentFilteredMaps());
}

function openDialog(id) {
  $(id).showModal();
  icons();
}
$("about-open").onclick = () => openDialog("about-dialog");
$("notes-open").onclick = () => {
  const r = state.result;
  $("notes-body").innerHTML =
    `<p class="small muted">${num(r.summary.calculated_maps)} / ${num(r.summary.maps)} entries calculated. ${num(r.summary.bp_complete)} / ${num(r.summary.players)} BP collections complete.</p>` +
    r.issues
      .map(
        (note) =>
          `<div class="source-note"><div class="note-stage">${esc(statusText(note.stage))}</div>${note.player_id ? `<a href="https://osu.ppy.sh/users/${note.player_id}/mania" target="_blank" rel="noreferrer">${esc(note.username)}</a>` : ""}<p>${esc(t(note.message))}</p></div>`,
      )
      .join("");
  openDialog("notes-dialog");
};
document
  .querySelectorAll("[data-close]")
  .forEach(
    (button) => (button.onclick = () => button.closest("dialog").close()),
  );
document.querySelectorAll("dialog").forEach((dialog) =>
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) {
      const rect = dialog.getBoundingClientRect();
      if (
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      )
        dialog.close();
    }
  }),
);

async function startDownloads() {
  const ids = [
    ...new Set(
      state.result.maps
        .filter((m) => state.selected.has(m.key))
        .map((m) => m.beatmapset_id),
    ),
  ];
  try {
    const queue = await api("/api/downloads", { ids });
    renderDownloads(queue);
    openDialog("downloads-dialog");
    watchDownloads();
  } catch (error) {
    toast(errorMessage(error));
  }
}

$("downloads-open").onclick = async () => {
  try {
    renderDownloads(await api("/api/downloads"));
    openDialog("downloads-dialog");
    watchDownloads();
  } catch (error) {
    toast(errorMessage(error));
  }
};
$("cancel-downloads").onclick = async () => {
  try {
    await api("/api/downloads/cancel", {});
  } catch (error) {
    toast(errorMessage(error));
  }
};

function renderDownloads(queue) {
  if (!queue) {
    $("download-summary").textContent = t("No downloads");
    $("download-items").innerHTML = "";
    $("cancel-downloads").hidden = true;
    return;
  }
  $("download-summary").textContent =
    `${queue.items.filter((i) => i.status === "saved").length} / ${queue.items.length} ${t("saved")} / ${statusText(queue.status)}`;
  $("cancel-downloads").hidden = queue.status !== "running";
  $("download-items").innerHTML = queue.items
    .map(
      (item) =>
        `<div class="download-item"><div><a href="${item.status === "saved" ? `/api/downloads/files/${item.id}` : `https://osu.ppy.sh/beatmapsets/${item.id}`}" target="_blank" rel="noreferrer">${item.id}-novideo.osz</a>${item.error ? `<span class="download-error">${esc(item.error)}</span>` : ""}</div><span class="${item.status}">${statusText(item.status)} ${item.bytes ? " / " + num(item.bytes / 1048576, 1) + " MB" : ""}</span></div>`,
    )
    .join("");
}

async function watchDownloads() {
  if (state.downloadPolling) return;
  state.downloadPolling = true;
  try {
    while (true) {
      const queue = await api("/api/downloads");
      renderDownloads(queue);
      if (!queue || queue.status !== "running") break;
      await new Promise((r) => setTimeout(r, 1200));
    }
  } catch (error) {
    toast(errorMessage(error));
  } finally {
    state.downloadPolling = false;
  }
}

$("shutdown").onclick = async () => {
  if (state.job) {
    toast(t("Cancel the active search before stopping the server."));
    return;
  }
  try {
    await api("/api/shutdown", {});
    document.querySelector("main").innerHTML =
      '<section class="stopped"><h2>' +
      t("Local server stopped") +
      '</h2><p class="muted">' +
      t("Reopen Start Helper to continue.") +
      "</p></section>";
    document
      .querySelectorAll(".header-actions button")
      .forEach((b) => (b.disabled = true));
  } catch (error) {
    toast(errorMessage(error));
  }
};

document.addEventListener(
  "error",
  (event) => {
    if (event.target instanceof HTMLImageElement)
      event.target.style.visibility = "hidden";
  },
  true,
);

function renderSyncStatus(sync) {
  if (!sync) return;
  state.syncStatus = sync;
  const pill = $("sync-pill-text");
  const dot = document.querySelector("#sync-open .sync-dot");
  if (pill) {
    const m = sync.modes?.[state.keys] || sync.modes?.[7];
    if (m && m.qualified_players > 0) {
      pill.textContent = `${state.keys}K 库 ${num(m.bp_synced_players)}/${num(m.qualified_players)}`;
    } else {
      pill.textContent = sync.running ? "索引初始化中…" : t("Global index");
    }
  }
  if (dot) {
    dot.classList.toggle("busy", sync.running && sync.phase !== "standby");
  }
  const body = $("sync-dialog-body");
  if (body && $("sync-dialog")?.open) {
    const modeCard = (k, label) => {
      const m = sync.modes?.[k] || {};
      const pct = m.provisional_percent || 0;
      const exactPct = m.coverage_percent || 0;
      return `<div class="diag-card ${k === 7 ? "tone-ln" : "tone-rice"}">
        <div class="diag-card-head">
          <h4>${label}</h4>
          <span class="small muted">精确覆盖 ${exactPct}% (总就绪 ${pct}%)</span>
        </div>
        <div class="diag-main-num">${num(m.bp_synced_players)} / ${num(m.qualified_players)} <span class="small muted">合格活跃玩家</span></div>
        <div class="skill-bar-track" style="margin:8px 0"><div class="skill-bar-fill ${k === 7 ? "fill-mint" : "fill-pink"}" style="width:${Math.min(100, pct)}%"></div></div>
        <div class="diag-metrics">
          <span>在榜总发现 <strong>${num(m.discovered_players)} 人</strong></span>
          <span>精确 BP 入库 <strong>${num(m.bp_exact_players)} 人</strong></span>
          <span>Ranked/App 谱面 <strong>${num(m.catalog_maps)} 张</strong></span>
          <span>WASM 极限预计算 <strong>${num(m.catalog_calculated)} 张</strong></span>
          <span>双修穿透已追回 <strong>${num(m.dual_key_recovered)} 人</strong></span>
          <span>段位记录就绪 <strong>${num(m.tracker_synced_players)} 人</strong></span>
        </div>
      </div>`;
    };
    body.innerHTML = `
      <div class="sync-banner">
        <div>
          <strong>${esc(sync.phase_label || "待机")}</strong>
          <p class="small muted">${esc(sync.current_detail || "后台单实例合规速率持续增量同步中")}</p>
        </div>
        <span class="api-tag">${sync.running ? "后台运行中" : "未启动"}</span>
      </div>
      <div class="diag-grid" style="margin-top:14px">
        ${modeCard(7, "osu!mania 7K 全服活跃池")}
        ${modeCard(4, "osu!mania 4K 全服活跃池")}
      </div>
      <p class="small muted" style="margin-top:14px;line-height:1.6">
        准入规则：pp ≥ 80 · 90 天内活跃 · 该键位游玩 ≥ 40 把 · A 级以上成绩 ≥ 12（2,000 pp 以上 ≥ 20）。每日通过 250 国家/地区分榜目录指纹（play_count / pp / acc / ranked_score）差量锁定更新玩家，双修被挤占玩家通过全历史 most_played 与 DT 满分上界分支定界 100% 补齐。
      </p>
    `;
  }
}

$("sync-open")?.addEventListener("click", async () => {
  openDialog("sync-dialog");
  try {
    renderSyncStatus(await api("/api/sync/status"));
  } catch (error) {
    toast(errorMessage(error));
  }
});

setInterval(async () => {
  if (!state.token) return;
  if ($("sync-dialog")?.open || (state.syncStatus?.running && state.syncStatus?.phase !== "standby")) {
    try {
      renderSyncStatus(await api("/api/sync/status"));
    } catch {}
  }
}, 8000);

renderPresets();

async function boot() {
  let savedKey = 7;
  try {
    savedKey = Number(localStorage.getItem("7khelper-key-mode")) === 4 ? 4 : 7;
  } catch {}
  await setKeyMode(savedKey, { reloadAccount: false, autoSwitchTable: false });
  selectView("maps");
  icons();
  try {
    const info = await api("/api/info");
    state.token = info.token;
    $("shutdown").hidden = !!info.hosted;
    $("storage-path").textContent = info.root;
    $("download-path").textContent = info.download_directory;
    if (info.global_index) renderSyncStatus(info.global_index);
    await document.fonts.ready;
    Chart.defaults.font.family = "Helper Nunito";
    Chart.defaults.color = "#b5a6af";

    let savedUser = "";
    try {
      savedUser = localStorage.getItem("7khelper-last-user") || "";
    } catch {}
    if (savedUser && $("account-input")) {
      $("account-input").value = savedUser;
      void runAccountAnalysis({ refresh: false, switchTab: false });
    }

    const latestForSaved = info.latest_by_key?.[savedKey]
      ? await api(`/api/results/latest?keys=${savedKey}`)
      : await loadPersonalResult(savedKey);
    if (latestForSaved && (latestForSaved.query?.keys || 7) === savedKey) {
      state.result = latestForSaved;
      state.resultsByKey[savedKey] = latestForSaved;
      const query = state.result.query;
      state.range[query.mode] = [query.min, query.max];
      state.rangesByKey[savedKey][query.mode] = [query.min, query.max];
      document.querySelector(`input[name=mode][value=${query.mode}]`).checked =
        true;
      changeMode();
      renderResult();
    }
    if (info.active_job) {
      state.job = info.active_job;
      watchJob();
    }
  } catch (error) {
    toast(errorMessage(error));
  }
}
boot();
