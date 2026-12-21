export const SPEEDS = {
  HT: { mods: 256, rate: 0.75 },
  NM: { mods: 0, rate: 1 },
  DT: { mods: 64, rate: 1.5 },
};

export function queryKeys(input) {
  return Number(input?.keys) === 4 ? 4 : 7;
}

export function validateQuery(input) {
  const { mode, min, max } = input || {};
  if (input?.keys !== undefined && ![4, 7].includes(Number(input.keys)))
    throw new Error("Choose 4K or 7K key mode.");
  if (!["rank", "pp"].includes(mode))
    throw new Error("Choose world rank or performance.");
  if (
    typeof min !== "number" ||
    typeof max !== "number" ||
    !Number.isFinite(min) ||
    !Number.isFinite(max)
  )
    throw new Error("Enter two valid numbers.");
  const [low, high] = mode === "rank" ? [1, 10000] : [0, 40000];
  if (
    min < low ||
    max > high ||
    min > max ||
    (mode === "rank" && (!Number.isInteger(min) || !Number.isInteger(max)))
  )
    throw new Error(`Enter an inclusive range between ${low} and ${high}.`);
  const out = { mode, min, max, refresh: input.refresh === true };
  if (Number(input?.keys) === 4) out.keys = 4;
  return out;
}

export function modNames(mods) {
  if (typeof mods === "number")
    return [
      [1, "NF"],
      [2, "EZ"],
      [8, "HD"],
      [16, "HR"],
      [256, "HT"],
      [64, "DT"],
      [512, "NC"],
      [1024, "FL"],
      [1048576, "FI"],
      [1073741824, "MR"],
      [65536, "4K"],
      [131072, "5K"],
      [262144, "6K"],
      [524288, "7K"],
      [32768, "9K"],
      [16777216, "8K"],
      [67108864, "3K"],
      [134217728, "2K"],
      [268435456, "1K"],
    ]
      .filter(([bit]) => (mods & bit) !== 0)
      .map(([, name]) => name);
  return (mods || [])
    .map((m) => (typeof m === "string" ? m : m?.acronym))
    .filter(Boolean);
}

export function speedGroup(mods) {
  const names = modNames(mods);
  if (names.includes("DT") || names.includes("NC")) return "DT";
  return names.includes("HT") || names.includes("DC") ? "HT" : "NM";
}

export function classifyStyle(lnRatio) {
  if (!Number.isFinite(lnRatio)) return "unknown";
  if (lnRatio < 0.1) return "rice";
  if (lnRatio < 0.4) return "hybrid";
  return "ln";
}

export function quantile(sortedValues, q) {
  if (!sortedValues.length) return null;
  if (sortedValues.length === 1) return sortedValues[0];
  const pos = (sortedValues.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return lo === hi
    ? sortedValues[lo]
    : sortedValues[lo] + (sortedValues[hi] - sortedValues[lo]) * (pos - lo);
}

export function summarizeSamples(samples = []) {
  const pps = samples
    .map((s) => s.pp)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const accs = samples
    .map((s) => s.acc)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const bps = samples
    .map((s) => s.bp)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const cleanCount = samples.filter(
    (s) =>
      (s.acc == null || s.acc >= 93) &&
      (s.bp == null || s.bp <= 42) &&
      !s.nf_low,
  ).length;
  const ppMedian = quantile(pps, 0.5);
  const accMedian = quantile(accs, 0.5);
  const bpMedian = quantile(bps, 0.5);
  const qualityNoise =
    (accMedian != null && accMedian < 92.5) ||
    (bpMedian != null && bpMedian > 43 && samples.length <= 2);
  return {
    pp_median: ppMedian,
    pp_p25: quantile(pps, 0.25),
    pp_p75: quantile(pps, 0.75),
    acc_median: accMedian,
    bp_rank_median: bpMedian,
    clean_frequency: cleanCount,
    quality_noise: qualityNoise,
  };
}

export function realisticPpAtAcc(ppMax, acc) {
  if (!Number.isFinite(ppMax) || !Number.isFinite(acc)) return null;
  // Calibrated to osu!mania stable/lazer PP accuracy curve (100% -> 1.00, 98% -> 0.825, 96% -> 0.710, 94% -> 0.595, 90% -> 0.37)
  const clamped = Math.max(80, Math.min(100, acc));
  let factor;
  if (clamped >= 98) {
    factor = 0.825 + ((clamped - 98) / 2) * (1 - 0.825);
  } else if (clamped >= 94) {
    factor = 0.595 + ((clamped - 94) / 4) * (0.825 - 0.595);
  } else {
    factor = Math.max(0.12, 0.365 + ((clamped - 90) / 4) * (0.595 - 0.365));
  }
  return ppMax * factor;
}

export function classifyPatterns(metrics = {}) {
  const tags = [];
  const ln = metrics.ln_ratio;
  if (Number.isFinite(ln)) {
    if (ln < 0.1) tags.push("rice");
    else if (ln < 0.25) tags.push("light_ln");
    else if (ln < 0.4) tags.push("hybrid");
    else if (ln < 0.7) tags.push("ln");
    else tags.push("full_ln");
    if (ln >= 0.12 && Number.isFinite(metrics.avg_ln_ms)) {
      if (metrics.avg_ln_ms < 240) tags.push("short_ln");
      else if (metrics.avg_ln_ms > 550) tags.push("long_ln");
    }
  }
  if (Number.isFinite(metrics.jack_ratio) && metrics.jack_ratio >= 0.085)
    tags.push("jack");
  if (
    Number.isFinite(metrics.heavy_chord_ratio) &&
    metrics.heavy_chord_ratio >= 0.3
  )
    tags.push("chord");
  if (
    Number.isFinite(metrics.chord_ratio) &&
    metrics.chord_ratio < 0.4 &&
    (metrics.jack_ratio ?? 0) < 0.08 &&
    (metrics.nps ?? 0) >= 6.5
  )
    tags.push("stream");
  return tags;
}

export function detailedManiaScore(score, sourceTag = "best", bpIndex = null, targetKeys = 7) {
  const b = score?.beatmap;
  const s = score?.beatmapset;
  if (!b || !s) return null;
  const modeInt = Number(b.mode_int ?? (b.mode === "mania" ? 3 : -1));
  if (modeInt !== 3 || b.convert === true) return null;
  const names = modNames(score.mods);
  const keyMod = names.find((x) => /^[1-9]K$/.test(x));
  const keyCount = keyMod ? Number(keyMod[0]) : Math.round(Number(b.cs) || 0);
  const isTarget =
    keyCount === targetKeys &&
    Math.round(Number(b.cs) || 0) === targetKeys &&
    (!keyMod || keyMod === `${targetKeys}K`);
  const is7 = keyCount === 7 && Number(b.cs) === 7 && (!keyMod || keyMod === "7K");
  const alteredMod = names.includes("EZ") || names.includes("HR");
  const st = score.statistics || {};
  const perfect = Number(st.perfect ?? score.count_geki ?? 0) || 0;
  const great = Number(st.great ?? score.count_300 ?? 0) || 0;
  const good = Number(st.good ?? score.count_katu ?? 0) || 0;
  const ok = Number(st.ok ?? score.count_100 ?? 0) || 0;
  const meh = Number(st.meh ?? score.count_50 ?? 0) || 0;
  const miss = Number(st.miss ?? score.count_miss ?? 0) || 0;
  const totalHits = perfect + great + good + ok + meh + miss;
  const rawAcc = Number(score.accuracy);
  const acc =
    score.accuracy != null && Number.isFinite(rawAcc) && rawAcc > 0
      ? rawAcc <= 1.0001
        ? rawAcc * 100
        : rawAcc
      : totalHits > 0
        ? ((300 * (perfect + great) + 200 * good + 100 * ok + 50 * meh) /
            (300 * totalHits)) *
          100
        : null;
  const achievedPp =
    score.pp != null && Number.isFinite(Number(score.pp))
      ? Number(score.pp)
      : null;
  const circles = Number(b.count_circles);
  const sliders = Number(b.count_sliders);
  const hasCounts =
    Number.isFinite(circles) &&
    Number.isFinite(sliders) &&
    circles + sliders > 0;
  const noteCount = hasCounts ? circles + sliders : null;
  const lnRatio = hasCounts ? sliders / noteCount : null;
  const isLazer = score.build_id != null || (score.legacy_score_id == null && Array.isArray(score.mods) && typeof score.mods[0] === "object");
  const client = isLazer
    ? names.includes("CL")
      ? "lazer_cl"
      : "lazer_v2"
    : "stable";
  const custom = (score.mods || []).find?.(
    (m) =>
      typeof m === "object" &&
      ["DT", "NC", "HT", "DC"].includes(m.acronym) &&
      m.settings?.speed_change,
  );
  return {
    score_id: score.id || `${sourceTag}:${b.id}:${score.ended_at || score.created_at || bpIndex || 0}`,
    source: sourceTag,
    bp_rank: Number.isInteger(bpIndex) ? bpIndex + 1 : null,
    key_count: keyCount,
    is_target: isTarget,
    is7,
    altered_mod: alteredMod,
    mod: speedGroup(score.mods),
    mods: names,
    clock_rate: custom?.settings?.speed_change || SPEEDS[speedGroup(score.mods)].rate,
    client,
    passed: score.passed !== false,
    rank_grade: score.rank || null,
    pp: achievedPp,
    weight_percent: Number.isFinite(Number(score.weight?.percentage))
      ? Number(score.weight.percentage)
      : null,
    acc,
    max_combo: Number(score.max_combo) || 0,
    total_score: Number(score.total_score ?? score.legacy_total_score) || 0,
    ended_at: score.ended_at || score.created_at || null,
    judgements: totalHits > 0 ? { perfect, great, good, ok, meh, miss, total: totalHits } : null,
    pa_ratio: perfect + great > 0 ? (great > 0 ? perfect / great : perfect) : null,
    good_leak_rate: totalHits > 0 ? ((good + ok + meh) / totalHits) * 100 : null,
    miss_rate: totalHits > 0 ? (miss / totalHits) * 100 : null,
    beatmap_id: b.id,
    beatmapset_id: s.id,
    checksum: b.checksum || "",
    artist: s.artist,
    title: s.title,
    creator: s.creator,
    difficulty: b.version,
    status: b.status || s.status || "unknown",
    bpm: Number(b.bpm) || 0,
    length: Number(b.total_length) || 0,
    od: Number.isFinite(Number(b.accuracy)) ? Number(b.accuracy) : null,
    base_stars: Number.isFinite(Number(b.difficulty_rating))
      ? Number(b.difficulty_rating)
      : null,
    note_count: noteCount,
    ln_count: hasCounts ? sliders : null,
    ln_ratio: lnRatio,
    style: classifyStyle(lnRatio),
    cover:
      s.covers?.list ||
      `https://assets.ppy.sh/beatmaps/${s.id}/covers/list.jpg`,
    osu_url: `https://osu.ppy.sh/beatmapsets/${s.id}#mania/${b.id}`,
    download_sayo: `https://dl.sayobot.cn/beatmaps/download/novideo/${s.id}`,
    download_osu: `https://osu.ppy.sh/beatmapsets/${s.id}/download?noVideo=1`,
  };
}

export function compactScore(score, bpIndex = null, targetKeys = 7) {
  const b = score.beatmap,
    s = score.beatmapset;
  if (!b || !s) return { score_id: score.id, invalid: true };
  if (b.convert === true)
    return { score_id: score.id, is7: false, converted: true };
  const names = modNames(score.mods);
  const key = names.find((x) => /^[1-9]K$/.test(x));
  const is7 =
    Number(b.mode_int ?? (b.mode === "mania" ? 3 : -1)) === 3 &&
    Math.round(Number(b.cs)) === targetKeys &&
    (!key || key === `${targetKeys}K`);
  if (!is7) return { score_id: score.id, is7: false };
  const alteredMod = names.includes("EZ") || names.includes("HR");
  const custom = (score.mods || []).find?.(
    (m) =>
      typeof m === "object" &&
      ["DT", "NC", "HT", "DC"].includes(m.acronym) &&
      m.settings?.speed_change &&
      Math.abs(m.settings.speed_change - SPEEDS[speedGroup([m])].rate) > 0.001,
  );
  const circles = Number(b.count_circles);
  const sliders = Number(b.count_sliders);
  const hasCounts =
    Number.isFinite(circles) &&
    Number.isFinite(sliders) &&
    circles + sliders > 0;
  const noteCount = hasCounts ? circles + sliders : null;
  const lnCount = hasCounts ? sliders : null;
  const lnRatio = hasCounts ? sliders / noteCount : null;
  const rawAcc = Number(score.accuracy);
  const scoreAcc =
    score.accuracy != null && Number.isFinite(rawAcc) && rawAcc > 0
      ? rawAcc <= 1.0001
        ? rawAcc * 100
        : rawAcc
      : null;
  const achievedPp =
    score.pp != null && Number.isFinite(Number(score.pp))
      ? Number(score.pp)
      : null;
  return {
    score_id: score.id,
    key_count: targetKeys,
    is7,
    altered_mod: alteredMod,
    nf_low: names.includes("NF") && scoreAcc != null && scoreAcc < 92,
    mod: speedGroup(score.mods),
    custom_speed: !!custom,
    beatmap_id: b.id,
    beatmapset_id: s.id,
    checksum: b.checksum || "",
    artist: s.artist,
    title: s.title,
    creator: s.creator,
    difficulty: b.version,
    bpm: b.bpm,
    length: b.total_length,
    od: Number.isFinite(Number(b.accuracy)) ? Number(b.accuracy) : null,
    base_stars: Number.isFinite(Number(b.difficulty_rating))
      ? Number(b.difficulty_rating)
      : null,
    note_count: noteCount,
    ln_count: lnCount,
    ln_ratio: lnRatio,
    style: classifyStyle(lnRatio),
    status: b.status,
    nsfw: s.nsfw === true,
    cover:
      s.covers?.list ||
      `https://assets.ppy.sh/beatmaps/${s.id}/covers/list.jpg`,
    achieved_pp: achievedPp,
    score_acc: scoreAcc,
    bp_rank: Number.isInteger(bpIndex) ? bpIndex + 1 : null,
    updated_at: b.last_updated,
  };
}

export function createAggregation() {
  return {
    entries: new Map(),
    scoreCount: 0,
    non7: 0,
    converted: 0,
    invalid: 0,
    custom: 0,
    altered: 0,
  };
}

export function addPlayerScores(aggregation, player) {
  const { entries } = aggregation;
  const seen = new Set();
  const list = player.scores || [];
  for (let idx = 0; idx < list.length; idx++) {
    const score = list[idx];
    if (score.invalid) {
      aggregation.invalid++;
      continue;
    }
    if (score.converted) {
      aggregation.converted++;
      continue;
    }
    if (!score.is7) {
      aggregation.non7++;
      continue;
    }
    if (score.altered_mod) {
      aggregation.altered++;
      continue;
    }
    aggregation.scoreCount++;
    if (score.custom_speed) aggregation.custom++;
    const key = `${score.beatmap_id}:${score.mod}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!entries.has(key)) {
      const {
        score_id,
        is7,
        altered_mod,
        nf_low,
        custom_speed,
        achieved_pp,
        score_acc,
        bp_rank,
        ...map
      } = score;
      entries.set(key, {
        ...map,
        key,
        frequency: 0,
        clean_frequency: 0,
        player_ids: [],
        samples: [],
        stars: null,
        pp_max: null,
        pp_98: null,
        pp_96: null,
        pp_median: null,
        acc_median: null,
        bp_rank_median: null,
        quality_noise: false,
        osu_url: `https://osu.ppy.sh/beatmapsets/${score.beatmapset_id}#mania/${score.beatmap_id}`,
        download_osu: `https://osu.ppy.sh/beatmapsets/${score.beatmapset_id}/download?noVideo=1`,
        download_sayo: `https://dl.sayobot.cn/beatmaps/download/novideo/${score.beatmapset_id}`,
      });
    }
    const entry = entries.get(key);
    if (entry.ln_ratio == null && Number.isFinite(score.ln_ratio)) {
      entry.ln_ratio = score.ln_ratio;
      entry.ln_count = score.ln_count;
      entry.note_count = score.note_count;
      entry.style = classifyStyle(score.ln_ratio);
    }
    if (entry.od == null && Number.isFinite(score.od)) entry.od = score.od;
    entry.frequency++;
    entry.player_ids.push(player.id);
    entry.samples.push({
      id: player.id,
      pp: Number.isFinite(score.achieved_pp) ? score.achieved_pp : null,
      acc: Number.isFinite(score.score_acc) ? score.score_acc : null,
      bp: Number.isFinite(score.bp_rank) ? score.bp_rank : idx + 1,
      nf_low: !!score.nf_low,
    });
  }
}

export function finishAggregation(aggregation) {
  const { entries, scoreCount, non7, converted, invalid, custom, altered } =
    aggregation;
  const maps = [...entries.values()].map((entry) => {
    Object.assign(entry, summarizeSamples(entry.samples));
    entry.style = classifyStyle(entry.ln_ratio);
    return entry;
  });
  maps.sort(
    (a, b) =>
      b.frequency - a.frequency ||
      a.beatmap_id - b.beatmap_id ||
      a.mod.localeCompare(b.mod),
  );
  return {
    maps,
    scoreCount,
    non7,
    converted,
    invalid,
    custom,
    altered,
  };
}

export function aggregateScores(players) {
  const aggregation = createAggregation();
  for (const player of players) addPlayerScores(aggregation, player);
  return finishAggregation(aggregation);
}

export function wholeDan(label) {
  if (typeof label !== "string" || !label.trim() || label === "-") return null;
  const base = label
    .trim()
    .toLowerCase()
    .replace(/[+-]+$/, "")
    .replace(/\s*dan$/, "")
    .trim();
  return /^\d+$/.test(base) ? `${Number(base)}dan` : base;
}

export function trackerFields(data, targetKeys = 7) {
  const mode =
    data?.modes?.find((m) => m.keyCount === targetKeys) ||
    data?.keymodes?.[String(targetKeys)] ||
    data?.keymodes?.[targetKeys];
  const field = (side) => {
    const dan = mode?.dan?.[side];
    const rating = Number.isFinite(dan?.rawDan)
      ? dan.rawDan
      : Number.isFinite(dan?.value)
        ? dan.value
        : null;
    return dan && typeof dan.label === "string" && rating !== null
      ? { label: dan.label, rating, group: wholeDan(dan.label) }
      : null;
  };
  return {
    regular: field("rc"),
    ln: field("ln"),
    tracker_updated_at: data?.computedAt || null,
    tracker_status: data?.status || "unavailable",
  };
}

export function trackerFullFields(data) {
  const parseMode = (keyCount) => {
    const m = data?.modes?.find((x) => x.keyCount === keyCount);
    if (!m) return null;
    const parseDanSide = (side) => {
      const d = m.dan?.[side];
      if (!d || typeof d.label !== "string" || !Number.isFinite(d.rawDan))
        return null;
      const skillsets = {};
      for (const [k, v] of Object.entries(d.skillsets || {})) {
        if (v && Number.isFinite(v.rawDan)) {
          skillsets[k] = {
            label: v.label,
            rating: v.rawDan,
            clears: v.clears || 0,
          };
        }
      }
      return {
        label: d.label,
        rating: d.rawDan,
        group: wholeDan(d.label),
        clears: d.clears || 0,
        skillsets,
      };
    };
    return {
      key_count: keyCount,
      analyzed_plays: m.analyzedPlays || 0,
      ratings: m.ratings || {},
      patterns: Array.isArray(m.patterns) ? m.patterns : [],
      percentiles: m.percentiles || {},
      ranks: m.ranks || {},
      regular: parseDanSide("rc"),
      ln: parseDanSide("ln"),
    };
  };
  return {
    ...trackerFields(data),
    total_plays: data?.totalPlays || 0,
    analyzed_plays: data?.analyzedPlays || 0,
    mode_7k: parseMode(7),
    mode_4k: parseMode(4),
  };
}

export function summary(players, maps) {
  const values = players.map((p) => p.pp).filter(Number.isFinite);
  const ranks = players.map((p) => p.rank).filter(Number.isFinite);
  return {
    players: players.length,
    rank_min: ranks.length ? Math.min(...ranks) : null,
    rank_max: ranks.length ? Math.max(...ranks) : null,
    pp_min: values.length ? Math.min(...values) : null,
    pp_max: values.length ? Math.max(...values) : null,
    maps: maps.length,
    unique_maps: new Set(maps.map((m) => m.beatmap_id)).size,
    sets: new Set(maps.map((m) => m.beatmapset_id)).size,
    calculated_maps: maps.filter((m) => Number.isFinite(m.pp_max)).length,
    rice_maps: maps.filter((m) => m.style === "rice").length,
    hybrid_maps: maps.filter((m) => m.style === "hybrid").length,
    ln_maps: maps.filter((m) => m.style === "ln").length,
    regular: players.filter((p) => p.regular).length,
    ln: players.filter((p) => p.ln).length,
    bp_complete: players.filter((p) => p.bp_complete).length,
  };
}

export function diagnosePlayer7k(profile, scores = []) {
  const valid = scores.filter((s) => s.is7 && !s.altered_mod);
  const rice = valid.filter((s) => s.ln_ratio != null && s.ln_ratio < 0.15);
  const hybrid = valid.filter(
    (s) => s.ln_ratio != null && s.ln_ratio >= 0.15 && s.ln_ratio < 0.4,
  );
  const ln = valid.filter((s) => s.ln_ratio != null && s.ln_ratio >= 0.4);

  const topAvgPp = (arr) => {
    const pps = arr
      .map((s) => s.achieved_pp)
      .filter(Number.isFinite)
      .sort((a, b) => b - a)
      .slice(0, 5);
    return pps.length ? pps.reduce((a, b) => a + b, 0) / pps.length : 0;
  };

  const riceTopPp = topAvgPp(rice.length ? rice : hybrid);
  const lnTopPp = topAvgPp(ln);
  const baseTotalPp = Number.isFinite(profile.pp) ? profile.pp : 0;

  // Map single-play top PP (~ totalPP / 20) back to an equivalent cohort total-PP bracket
  const bracketFromSinglePp = (singlePp, fallbackTotal) => {
    if (singlePp <= 10 && fallbackTotal <= 300) return [0, 2200];
    const equivTotal =
      singlePp > 10 ? Math.round(singlePp * 19.5) : Math.round(fallbackTotal);
    if (equivTotal < 2200) return [0, 2200];
    const span = Math.max(800, Math.round(equivTotal * 0.16));
    const lo = Math.max(0, Math.round((equivTotal - span * 0.45) / 100) * 100);
    const hi = Math.min(40000, Math.max(lo + 900, Math.round((equivTotal + span * 0.75) / 100) * 100));
    return [lo, hi];
  };

  const riceBracket = bracketFromSinglePp(riceTopPp, baseTotalPp);
  const lnBracket =
    ln.length >= 3
      ? bracketFromSinglePp(lnTopPp, baseTotalPp * 0.75)
      : profile.ln?.rating
        ? bracketFromSinglePp(profile.ln.rating * 38, 1800)
        : [0, 2400];

  return {
    total_7k_bps: valid.length,
    rice_count: rice.length,
    hybrid_count: hybrid.length,
    ln_count: ln.length,
    rice_top_pp: Math.round(riceTopPp),
    ln_top_pp: Math.round(lnTopPp),
    rice_bracket: riceBracket,
    ln_bracket: lnBracket,
    ln_deficit: rice.length >= 3 && ln.length < 3,
  };
}
