import rosu from "rosu-pp-js";
import { SPEEDS, classifyStyle, classifyPatterns, quantile } from "./domain.mjs";

export const ENGINE = "rosu-pp-js 4.0.1";
export const calculationKey = (entry, targetKeys = entry?.key_count || 7) =>
  `calc:${ENGINE}:native${targetKeys === 4 ? 4 : 7}:v3:stable:${entry.beatmap_id}:${entry.checksum}:${entry.mod}`;

export function analyzeHitObjects(bytes, rate = 1, keyCount = 7) {
  const text = Buffer.isBuffer(bytes) ? bytes.toString("utf8") : String(bytes || "");
  const marker = text.indexOf("[HitObjects]");
  if (marker === -1) return null;
  const lines = text.slice(marker + 12).split(/\r?\n/);
  const notes = [];
  let lnDurationSum = 0;
  let lnCount = 0;
  let outerCount = 0;
  let centerCount = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("//")) continue;
    if (line.startsWith("[")) break;
    const parts = line.split(",");
    if (parts.length < 5) continue;
    const x = Number(parts[0]);
    const time = Number(parts[2]);
    const type = Number(parts[3]);
    if (!Number.isFinite(x) || !Number.isFinite(time) || !Number.isFinite(type))
      continue;
    const col = Math.min(
      keyCount - 1,
      Math.max(0, Math.floor((x * keyCount) / 512)),
    );
    const t = time / rate;
    let endT = t;
    if ((type & 128) !== 0 && parts[5]) {
      const rawEnd = Number(parts[5].split(":")[0]);
      if (Number.isFinite(rawEnd) && rawEnd > time) {
        endT = rawEnd / rate;
        lnCount++;
        lnDurationSum += endT - t;
      }
    }
    if (col === 0 || col === keyCount - 1) outerCount++;
    if (keyCount === 7 && col === 3) centerCount++;
    notes.push({ t, col, endT });
  }

  if (!notes.length) return null;
  notes.sort((a, b) => a.t - b.t || a.col - b.col);

  const total = notes.length;
  let activeMs = 0;
  for (let i = 1; i < total; i++) {
    const dt = notes[i].t - notes[i - 1].t;
    if (dt > 0 && dt <= 5000) activeMs += dt;
  }
  const activeSec = Math.max(1, activeMs / 1000);
  const nps = total / activeSec;

  // Chord & Jack detection
  let chordNotes = 0;
  let heavyChordNotes = 0;
  let jackNotes = 0;
  const lastColTime = new Array(keyCount).fill(-Infinity);

  let idx = 0;
  while (idx < total) {
    let endIdx = idx + 1;
    while (endIdx < total && notes[endIdx].t - notes[idx].t <= 3) endIdx++;
    const chordSize = endIdx - idx;
    if (chordSize >= 2) chordNotes += chordSize;
    if (chordSize >= 3) heavyChordNotes += chordSize;
    for (let k = idx; k < endIdx; k++) {
      const { col, t } = notes[k];
      const dtCol = t - lastColTime[col];
      if (dtCol > 16 && dtCol <= 135) jackNotes++;
      lastColTime[col] = t;
    }
    idx = endIdx;
  }

  // 2-second rolling window peak NPS (95th percentile of active windows)
  const windowNps = [];
  let left = 0;
  const startT = notes[0].t;
  const finalT = notes[total - 1].t;
  for (let winEnd = startT + 2000; winEnd <= finalT + 500; winEnd += 500) {
    while (left < total && notes[left].t < winEnd - 2000) left++;
    let right = left;
    while (right < total && notes[right].t <= winEnd) right++;
    const count = right - left;
    if (count > 0) windowNps.push(count / 2);
  }
  windowNps.sort((a, b) => a - b);
  const peakNps = windowNps.length
    ? quantile(windowNps, 0.95)
    : nps;

  const avgLnMs = lnCount > 0 ? lnDurationSum / lnCount : 0;
  return {
    nps: Number(nps.toFixed(2)),
    peak_nps: Number(peakNps.toFixed(2)),
    avg_ln_ms: Math.round(avgLnMs),
    chord_ratio: Number((chordNotes / total).toFixed(3)),
    heavy_chord_ratio: Number((heavyChordNotes / total).toFixed(3)),
    jack_ratio: Number((jackNotes / total).toFixed(3)),
    outer_ratio: Number((outerCount / total).toFixed(3)),
    center_ratio: Number((centerCount / total).toFixed(3)),
  };
}

export function calculate(bytes, mod, targetKeys = 7) {
  let map, perf, attrs, diff;
  const k = targetKeys === 4 ? 4 : 7;
  try {
    map = new rosu.Beatmap(bytes);
    if (map.mode !== rosu.GameMode.Mania || Math.round(map.cs) !== k) {
      const error = new Error(
        `Excluded: the original .osu file is not native ${k}K mania.`,
      );
      error.code = k === 4 ? "NOT_NATIVE_4K" : "NOT_NATIVE_7K";
      throw error;
    }
    if (map.isSuspicious())
      throw new Error(
        "The beatmap exceeds the calculation engine safety limits.",
      );
    const noteCount = Number(map.nObjects) || 0;
    const lnCount = Number(map.nHolds) || 0;
    const riceCount = Number(map.nCircles) || Math.max(0, noteCount - lnCount);
    const lnRatio = noteCount > 0 ? lnCount / noteCount : 0;
    const od = Number.isFinite(map.od) ? Number(map.od) : null;
    const hp = Number.isFinite(map.hp) ? Number(map.hp) : null;
    const rate = SPEEDS[mod].rate;

    perf = new rosu.Performance({
      mods: SPEEDS[mod].mods,
      lazer: false,
      accuracy: 100,
      misses: 0,
    });
    attrs = perf.calculate(map);
    diff = attrs.difficulty;
    if (!Number.isFinite(attrs.pp) || !Number.isFinite(diff.stars))
      throw new Error("The calculation returned invalid attributes.");

    const hitStats = analyzeHitObjects(bytes, rate, k) || {};
    const ppMax = attrs.pp;
    const metrics = {
      stars: diff.stars,
      pp_max: ppMax,
      pp_98: ppMax * 0.825,
      pp_96: ppMax * 0.71,
      rate,
      note_count: noteCount,
      ln_count: lnCount,
      rice_count: riceCount,
      ln_ratio: lnRatio,
      style: classifyStyle(lnRatio),
      od,
      hp,
      ...hitStats,
    };
    metrics.patterns = classifyPatterns(metrics);
    return metrics;
  } finally {
    diff?.free();
    attrs?.free();
    perf?.free();
    map?.free();
  }
}

export async function calculateEntry(entry, sources, signal, targetKeys = entry?.key_count || 7) {
  const k = targetKeys === 4 ? 4 : 7;
  const key = calculationKey(entry, k);
  return sources.cached(key, Infinity, async () => {
    const encoded = await sources.cached(
      `osu-v1:${entry.beatmap_id}:${entry.checksum}`,
      entry.checksum ? Infinity : 86400000,
      async () => {
        const bytes = sources.downloadBeatmap
          ? await sources.downloadBeatmap(entry, signal)
          : await sources.request(
              `https://osu.ppy.sh/osu/${entry.beatmap_id}`,
              { signal, type: "bytes" },
            );
        if (!bytes.subarray(0, 100).toString().includes("osu file format"))
          throw new Error(
            "The beatmap download returned an invalid .osu file.",
          );
        return bytes.toString("base64");
      },
    );
    return calculate(Buffer.from(encoded, "base64"), entry.mod, k);
  });
}
