export const STAGE_PRESETS_BY_KEY = {
  7: [
    { id: "p0", mode: "pp", min: 0, max: 2200, label: "0 - 2,200 pp", sub: "7K 零基础开荒" },
    { id: "p1", mode: "pp", min: 2200, max: 4000, label: "2,200 - 4,000 pp", sub: "初级 / LN起步" },
    { id: "p2", mode: "pp", min: 4000, max: 6000, label: "4,000 - 6,000 pp", sub: "中级进阶" },
    { id: "p3", mode: "pp", min: 6000, max: 8500, label: "6,000 - 8,500 pp", sub: "高阶进段" },
    { id: "p4", mode: "pp", min: 8500, max: 12000, label: "8,500 - 12,000 pp", sub: "准皆传" },
    { id: "p5", mode: "pp", min: 12000, max: 18000, label: "12,000 - 18,000 pp", sub: "顶层高玩" },
    { id: "top", mode: "rank", min: 1, max: 100, label: "Top 100", sub: "7K 世界巅峰" },
  ],
  4: [
    { id: "p0", mode: "pp", min: 0, max: 2500, label: "0 - 2,500 pp", sub: "4K 零基础开荒" },
    { id: "p1", mode: "pp", min: 2500, max: 5000, label: "2,500 - 5,000 pp", sub: "初级 / 1-5段" },
    { id: "p2", mode: "pp", min: 5000, max: 7500, label: "5,000 - 7,500 pp", sub: "中级 / 6-8段" },
    { id: "p3", mode: "pp", min: 7500, max: 9500, label: "7,500 - 9,500 pp", sub: "进阶 / 9-10段" },
    { id: "p4", mode: "pp", min: 9500, max: 12000, label: "9,500 - 12,000 pp", sub: "Alpha - Gamma" },
    { id: "p5", mode: "pp", min: 12000, max: 16500, label: "12,000 - 16,500 pp", sub: "Delta - 顶层" },
    { id: "top", mode: "rank", min: 1, max: 100, label: "Top 100", sub: "4K 世界巅峰" },
  ],
};

export const STAGE_PRESETS = STAGE_PRESETS_BY_KEY[7];

export function sourceNumber(value) {
  return Number.isFinite(value)
    ? value.toLocaleString("en-US", { maximumFractionDigits: 20 })
    : "--";
}

export function duration(milliseconds) {
  if (!Number.isFinite(milliseconds)) return "Estimating...";
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? `${minutes}m ${seconds % 60}s`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function flagUrl(country) {
  const code = String(country || "").toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return null;
  const name = [...code]
    .map((c) => (c.charCodeAt(0) + 127397).toString(16))
    .join("-");
  return `https://osu.ppy.sh/assets/images/flags/${name}.svg`;
}

export function danBadge(label, side = "regular") {
  if (typeof label !== "string") return null;
  const base = label
    .trim()
    .toLowerCase()
    .replace(/[+-]+$/, "")
    .replace(/\s*dan$/, "")
    .trim();
  const suffix = label.trim().match(/[+-]+$/)?.[0] || "";
  const name = base === "kyu" ? "0" : base;
  if (!/^(?:[0-9]|10|gamma|azimuth|zenith|stellium)$/.test(name)) return null;
  return {
    src: `/assets/dans/${side === "ln" ? "ln-" : ""}${name}.svg`,
    suffix,
  };
}

export function histogram(rows, key) {
  const valid = rows.filter((r) => Number.isFinite(r[key]));
  if (!valid.length) return [];
  const values = valid.map((r) => r[key]).sort((a, b) => a - b),
    min = values[0],
    max = values.at(-1);
  if (min === max)
    return [{ min, max, label: String(min), rows: valid, last: true }];
  const quartile = (p) => values[Math.floor((values.length - 1) * p)];
  const fd = (2 * (quartile(0.75) - quartile(0.25))) / Math.cbrt(values.length);
  const count = Math.max(
    4,
    Math.min(
      24,
      Math.ceil((max - min) / (fd || (max - min) / Math.sqrt(values.length))),
    ),
  );
  const raw = (max - min) / count,
    power = 10 ** Math.floor(Math.log10(raw));
  const step =
    [1, 2, 2.5, 5, 10].map((n) => n * power).find((n) => n >= raw) ||
    10 * power;
  const start = Math.floor(min / step) * step;
  const n = Math.max(1, Math.ceil((max - start) / step));
  const bins = Array.from({ length: n }, (_, i) => ({
    min: Number((start + i * step).toPrecision(12)),
    max: Number((start + (i + 1) * step).toPrecision(12)),
    rows: [],
    last: i === n - 1,
  }));
  for (const row of valid)
    bins[
      Math.min(n - 1, Math.max(0, Math.floor((row[key] - start) / step)))
    ].rows.push(row);
  return bins;
}

export function danHistogram(players, side) {
  const groups = new Map();
  for (const p of players)
    if (p[side]?.group) {
      const d = p[side];
      if (!groups.has(d.group))
        groups.set(d.group, { label: d.group, rows: [], order: d.rating });
      groups.get(d.group).rows.push(p);
      groups.get(d.group).order = Math.min(groups.get(d.group).order, d.rating);
    }
  return [...groups.values()].sort((a, b) => a.order - b.order);
}

export function sorted(rows, key, direction = 1) {
  const get = (row, path) => path.split(".").reduce((v, p) => v?.[p], row);
  return [...rows].sort((a, b) => {
    const av = get(a, key),
      bv = get(b, key);
    if (av == null) return bv == null ? 0 : 1;
    if (bv == null) return -1;
    return (
      direction *
      (typeof av === "number" && typeof bv === "number"
        ? av - bv
        : String(av).localeCompare(String(bv), "en", {
            numeric: true,
            sensitivity: "base",
          }))
    );
  });
}

function medianOf(values) {
  if (!values.length) return null;
  const arr = [...values].sort((a, b) => a - b);
  const mid = (arr.length - 1) * 0.5;
  const lo = Math.floor(mid);
  const hi = Math.ceil(mid);
  return lo === hi ? arr[lo] : (arr[lo] + arr[hi]) / 2;
}

export function styleMeta(map) {
  const r = map?.ln_ratio;
  if (!Number.isFinite(r))
    return { code: "unknown", label: "待解析", pct: null, cls: "style-unknown" };
  const pct = Math.round(r * 100);
  if (r < 0.1)
    return { code: "rice", label: "纯米", pct, cls: "style-rice" };
  if (r < 0.25)
    return { code: "light_ln", label: "少面", pct, cls: "style-light" };
  if (r < 0.4)
    return { code: "hybrid", label: "混合", pct, cls: "style-hybrid" };
  if (r < 0.7)
    return { code: "ln", label: "面条", pct, cls: "style-ln" };
  return { code: "full_ln", label: "全LN", pct, cls: "style-fullln" };
}

export function patternLabels(map) {
  const tags = Array.isArray(map?.patterns) ? map.patterns : [];
  const out = [];
  if (tags.includes("stream")) out.push({ id: "stream", text: "乱打" });
  if (tags.includes("chord")) out.push({ id: "chord", text: "厚和弦" });
  if (tags.includes("jack")) out.push({ id: "jack", text: "纵连" });
  if (tags.includes("short_ln")) out.push({ id: "short_ln", text: "短面" });
  if (tags.includes("long_ln")) out.push({ id: "long_ln", text: "长押" });
  return out;
}

export function recomputeForPlayers(map, allowedIds) {
  if (!allowedIds) return map;
  const samples = Array.isArray(map.samples)
    ? map.samples.filter((s) => allowedIds.has(s.id))
    : [];
  const ids = samples.length
    ? samples.map((s) => s.id)
    : Array.isArray(map.player_ids)
      ? map.player_ids.filter((id) => allowedIds.has(id))
      : [];
  const freq = samples.length || ids.length;
  if (!freq) return null;
  if (!samples.length) return { ...map, frequency: freq };
  const pps = samples.map((s) => s.pp).filter(Number.isFinite);
  const accs = samples.map((s) => s.acc).filter(Number.isFinite);
  const bps = samples.map((s) => s.bp).filter(Number.isFinite);
  const cleanCount = samples.filter(
    (s) =>
      (s.acc == null || s.acc >= 93) &&
      (s.bp == null || s.bp <= 42) &&
      !s.nf_low,
  ).length;
  const accMedian = medianOf(accs);
  const bpMedian = medianOf(bps);
  const qualityNoise =
    (accMedian != null && accMedian < 92.5) ||
    (bpMedian != null && bpMedian > 43 && samples.length <= 2);
  return {
    ...map,
    frequency: freq,
    clean_frequency: cleanCount,
    pp_median: medianOf(pps),
    acc_median: accMedian,
    bp_rank_median: bpMedian,
    quality_noise: qualityNoise,
  };
}

export function filterTableMaps(
  maps = [],
  filters = {},
  queryMeta = {},
  playedMap = null,
  players = [],
) {
  const {
    style = "all",
    pattern = "all",
    speed = "all",
    regularDan = "",
    lnDan = "",
    hideOutliers = true,
    hidePlayed = false,
    search = "",
  } = filters;

  let allowedIds = null;
  if ((regularDan || lnDan) && Array.isArray(players) && players.length) {
    allowedIds = new Set(
      players
        .filter(
          (p) =>
            (!regularDan || p.regular?.group === regularDan) &&
            (!lnDan || p.ln?.group === lnDan),
        )
        .map((p) => p.id),
    );
  }

  const q = String(search || "").trim().toLowerCase();
  const singlePpCeiling =
    hideOutliers &&
    queryMeta?.mode === "pp" &&
    Number.isFinite(queryMeta?.max)
      ? Number.isFinite(queryMeta?.recommended_single_pp_max)
        ? queryMeta.recommended_single_pp_max
        : Math.max(
            105,
            Math.round(
              Math.max(queryMeta.max, 500) /
                (queryMeta.max <= 2500 ? 13.5 : 11.5),
            ),
          )
      : null;

  const result = [];
  for (const rawMap of maps) {
    const map = allowedIds ? recomputeForPlayers(rawMap, allowedIds) : rawMap;
    if (!map) continue;
    if (speed !== "all" && map.mod !== speed) continue;

    if (style !== "all" && Number.isFinite(map.ln_ratio)) {
      const r = map.ln_ratio;
      if (style === "rice" && r >= 0.1) continue;
      if (style === "light_ln" && (r < 0.08 || r >= 0.26)) continue;
      if (style === "hybrid" && (r < 0.1 || r >= 0.4)) continue;
      if (style === "ln" && r < 0.4) continue;
      if (style === "full_ln" && r < 0.7) continue;
    } else if (style !== "all" && !Number.isFinite(map.ln_ratio)) {
      continue;
    }

    if (pattern !== "all") {
      const pTags = Array.isArray(map.patterns) ? map.patterns : [];
      if (!pTags.includes(pattern)) continue;
    }

    if (hideOutliers) {
      if (map.quality_noise) continue;
      if (singlePpCeiling != null) {
        const refPp = Number.isFinite(map.pp_median)
          ? map.pp_median
          : Number.isFinite(map.pp_96)
            ? map.pp_96
            : null;
        if (refPp != null && refPp > singlePpCeiling) continue;
      }
    }

    if (hidePlayed && playedMap && playedMap.has(`${map.beatmap_id}:${map.mod}`))
      continue;

    if (q) {
      const hay = [map.title, map.artist, map.creator, map.difficulty, map.mod]
        .map((v) => String(v || "").toLowerCase())
        .join(" ");
      if (!hay.includes(q)) continue;
    }

    result.push(map);
  }
  return result;
}

export function buildLadderTiers(maps = [], stepStars = 0.25) {
  const buckets = new Map();
  const pending = [];
  for (const map of maps) {
    if (!Number.isFinite(map.stars) || map.stars <= 0) {
      pending.push(map);
      continue;
    }
    const idx = Math.floor(map.stars / stepStars);
    if (!buckets.has(idx)) {
      const min = Number((idx * stepStars).toFixed(2));
      const max = Number(((idx + 1) * stepStars).toFixed(2));
      buckets.set(idx, {
        key: `star-${min.toFixed(2)}`,
        index: idx,
        min,
        max,
        label: `★ ${min.toFixed(2)} - ${max.toFixed(2)}`,
        maps: [],
      });
    }
    buckets.get(idx).maps.push(map);
  }

  const tiers = [...buckets.values()].sort((a, b) => a.index - b.index);
  for (const tier of tiers) {
    tier.maps.sort(
      (a, b) =>
        (b.clean_frequency ?? b.frequency ?? 0) -
          (a.clean_frequency ?? a.frequency ?? 0) ||
        (b.frequency ?? 0) - (a.frequency ?? 0) ||
        (b.acc_median ?? 0) - (a.acc_median ?? 0) ||
        (a.stars ?? 0) - (b.stars ?? 0),
    );
    const medPps = tier.maps.map((m) => m.pp_median ?? m.pp_96).filter(Number.isFinite);
    const medAccs = tier.maps.map((m) => m.acc_median).filter(Number.isFinite);
    const npsVals = tier.maps.map((m) => m.nps).filter(Number.isFinite);
    tier.pp_median = medianOf(medPps);
    tier.acc_median = medianOf(medAccs);
    tier.nps_median = medianOf(npsVals);
  }

  if (pending.length) {
    tiers.push({
      key: "star-pending",
      index: 9999,
      min: null,
      max: null,
      label: "计算星级中…",
      pending: true,
      maps: pending,
      pp_median: medianOf(pending.map((m) => m.pp_median).filter(Number.isFinite)),
      acc_median: medianOf(pending.map((m) => m.acc_median).filter(Number.isFinite)),
      nps_median: null,
    });
  }
  return tiers;
}

export function parseOsrHeader(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  );
  let offset = 0;
  const u8 = () => view.getUint8(offset++);
  const u16 = () => {
    const v = view.getUint16(offset, true);
    offset += 2;
    return v;
  };
  const i32 = () => {
    const v = view.getInt32(offset, true);
    offset += 4;
    return v;
  };
  const uleb = () => {
    let result = 0;
    let shift = 0;
    while (offset < bytes.length) {
      const b = u8();
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    return result;
  };
  const str = () => {
    const tag = u8();
    if (tag === 0x00) return "";
    if (tag !== 0x0b) throw new Error("Invalid .osr string header.");
    const len = uleb();
    const slice = bytes.subarray(offset, offset + len);
    offset += len;
    return new TextDecoder("utf-8").decode(slice);
  };

  const mode = u8();
  const version = i32();
  const checksum = str();
  const player = str();
  const replayHash = str();
  const count_300 = u16();
  const count_100 = u16();
  const count_50 = u16();
  const count_geki = u16();
  const count_katu = u16();
  const count_miss = u16();
  const total_score = i32();
  const max_combo = u16();
  const perfect = u8() === 1;
  const mods = i32();

  return {
    mode,
    version,
    is_lazer: version >= 30000000,
    checksum,
    player,
    replay_hash: replayHash,
    count_geki,
    count_300,
    count_katu,
    count_100,
    count_50,
    count_miss,
    total_score,
    max_combo,
    perfect,
    mods,
  };
}
