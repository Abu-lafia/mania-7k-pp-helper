import assert from "node:assert/strict";
import fs from "node:fs";
import { JSDOM } from "jsdom";
import {
  validateQuery,
  compactScore,
  aggregateScores,
  summary,
} from "./lib/domain.mjs";
import { calculate } from "./lib/calculator.mjs";
import { ppCandidates } from "./lib/rankings.mjs";
import { analyzePlayerAccount } from "./lib/account-analyzer.mjs";
import * as core from "./public/core.js";

// 1. Query bounds: 0 pp -> 40,000 pp and Rank #1 -> #10,000
assert.deepEqual(validateQuery({ mode: "pp", min: 0, max: 2200 }), {
  mode: "pp",
  min: 0,
  max: 2200,
  refresh: false,
});
assert.deepEqual(validateQuery({ mode: "rank", min: 1, max: 10000 }), {
  mode: "rank",
  min: 1,
  max: 10000,
  refresh: false,
});

// 2. Frontier fallback for sub-leaderboard (<2600 pp) beginner queries
{
  const fakeSources = {
    ranking: async (page) =>
      Array.from({ length: 50 }, (_, i) => ({
        id: (page - 1) * 50 + i + 1,
        rank: (page - 1) * 50 + i + 1,
        username: `P_${page}_${i}`,
        rounded_pp: 15000 - page * 62, // page 200 -> ~2600 pp
      })),
  };
  const found = await ppCandidates(fakeSources, {
    mode: "pp",
    min: 0,
    max: 1800,
    refresh: false,
  });
  assert.equal(found.frontier_fallback, true);
  assert.equal(found.players.length, 200); // pages 197..200
  assert.equal(found.players[0].rank, 9801);
}

// 3. WASM rosu-pp-js + .osu HitObject pattern forensics (Rice vs Heavy LN)
function makeOsu7k({ lnEvery = 0, lnDur = 420, count = 80 } = {}) {
  const lines = [
    "osu file format v14",
    "[General]",
    "Mode: 3",
    "[Metadata]",
    "Title:Test 7K",
    "Artist:Tester",
    "Creator:Mapper",
    "Version:7K Stage",
    "[Difficulty]",
    "HPDrainRate:8",
    "CircleSize:7",
    "OverallDifficulty:8",
    "ApproachRate:5",
    "[TimingPoints]",
    "0,400,4,2,0,100,1,0",
    "[HitObjects]",
  ];
  for (let i = 0; i < count; i++) {
    const col = i % 7;
    const x = Math.floor(((col + 0.5) * 512) / 7);
    const t = 1000 + i * 110;
    if (lnEvery > 0 && i % lnEvery === 0) {
      lines.push(`${x},192,${t},128,0,${t + lnDur}:0:0:0:0:`);
    } else {
      lines.push(`${x},192,${t},1,0,0:0:0:0:`);
    }
    // Add chord every 3rd note
    if (i % 3 === 0) {
      const col2 = (col + 3) % 7;
      const x2 = Math.floor(((col2 + 0.5) * 512) / 7);
      lines.push(`${x2},192,${t},1,0,0:0:0:0:`);
    }
  }
  return Buffer.from(lines.join("\n"), "utf8");
}

const riceBytes = makeOsu7k({ lnEvery: 0, count: 420 });
const lnBytes = makeOsu7k({ lnEvery: 2, lnDur: 480, count: 420 });

const riceCalc = calculate(riceBytes, "NM");
const lnCalc = calculate(lnBytes, "NM");
assert.equal(riceCalc.style, "rice");
assert.equal(riceCalc.ln_ratio, 0);
assert.ok(riceCalc.nps > 5 && riceCalc.peak_nps >= riceCalc.nps * 0.8);
assert.ok(riceCalc.pp_98 < riceCalc.pp_max && riceCalc.pp_96 < riceCalc.pp_98);
assert.ok(lnCalc.ln_ratio > 0.3);
assert.ok(lnCalc.avg_ln_ms >= 450);

// 4. EZ/HR filtering, sample quantiles, Dan-cohort filtering & 0.25-star monotonic ladder
{
  const makeApiScore = (id, bid, mods, pp, acc, circles, sliders) => ({
    id,
    mods,
    pp,
    accuracy: acc,
    beatmap: {
      id: bid,
      mode_int: 3,
      cs: 7,
      convert: false,
      version: `Diff ${bid}`,
      bpm: 150,
      total_length: 120,
      count_circles: circles,
      count_sliders: sliders,
      status: "ranked",
    },
    beatmapset: {
      id: 1000 + bid,
      artist: "BMS Artist",
      title: `Song ${bid}`,
      creator: "ChartMaker",
    },
  });

  const p1 = {
    id: 101,
    rank: 1,
    username: "RicePlayer",
    pp: 5100,
    regular: { label: "3+", group: "3dan", rating: 3.15 },
    ln: { label: "1", group: "1dan", rating: 1.0 },
    scores: [
      compactScore(makeApiScore(1, 10, [], 220, 0.972, 950, 20), 0), // Rice
      compactScore(makeApiScore(2, 11, ["EZ"], 190, 0.96, 800, 0), 1), // EZ excluded
      compactScore(makeApiScore(3, 12, [], 240, 0.89, 1200, 0), 45), // Mash outlier
    ],
  };
  const p2 = {
    id: 102,
    rank: 2,
    username: "LnPlayer",
    pp: 5150,
    regular: { label: "2", group: "2dan", rating: 2.0 },
    ln: { label: "3", group: "3dan", rating: 3.0 },
    scores: [
      compactScore(makeApiScore(4, 10, [], 210, 0.964, 950, 20), 2), // Rice
      compactScore(makeApiScore(5, 20, [], 230, 0.968, 400, 600), 1), // LN 60%
    ],
  };

  const agg = aggregateScores([p1, p2]);
  assert.equal(agg.altered, 1); // EZ excluded
  assert.equal(agg.maps.length, 3); // map 10, map 12 (mash), map 20 (LN)
  for (const m of agg.maps) {
    m.stars = m.beatmap_id === 10 ? 3.55 : m.beatmap_id === 20 ? 3.82 : 5.4;
    m.pp_max = 300;
  }

  // Outlier filter hides map 12 (<92.5% median acc) AND over-ranked 9★ smurf plays on low-PP queries
  const smurfMap = {
    ...agg.maps[0],
    key: "99:NM",
    beatmap_id: 99,
    stars: 9.3,
    pp_median: 647,
    pp_max: 880,
    quality_noise: false,
  };
  const cleanAll = core.filterTableMaps(
    [...agg.maps, smurfMap],
    { hideOutliers: true },
    { mode: "pp", min: 2400, max: 3500 },
    null,
    [p1, p2],
  );
  assert.deepEqual(
    cleanAll.map((m) => m.beatmap_id).sort((a, b) => a - b),
    [10, 20],
  );

  // Rice style filter keeps only map 10
  const riceOnly = core.filterTableMaps(
    agg.maps,
    { style: "rice", hideOutliers: true },
    {},
    null,
    [p1, p2],
  );
  assert.deepEqual(riceOnly.map((m) => m.beatmap_id), [10]);

  // LN Dan cohort filter ("3dan") dynamically recomputes map 10 frequency from 2 -> 1 (p2 only, 210 pp)
  const ln3Cohort = core.filterTableMaps(
    agg.maps,
    { lnDan: "3dan", hideOutliers: true },
    {},
    null,
    [p1, p2],
  );
  const m10InCohort = ln3Cohort.find((m) => m.beatmap_id === 10);
  assert.equal(m10InCohort.frequency, 1);
  assert.equal(m10InCohort.pp_median, 210);

  // 0.25-star ladder tiers are strictly ascending
  const tiers = core.buildLadderTiers(cleanAll, 0.25);
  assert.equal(tiers.length, 2);
  assert.equal(tiers[0].min, 3.5);
  assert.equal(tiers[1].min, 3.75);
}

// 5. Binary .osr Replay Header Parser
{
  function encodeOsrString(str) {
    if (!str) return Buffer.from([0x00]);
    const body = Buffer.from(str, "utf8");
    const lenBytes = [];
    let len = body.length;
    do {
      let b = len & 0x7f;
      len >>>= 7;
      if (len > 0) b |= 0x80;
      lenBytes.push(b);
    } while (len > 0);
    return Buffer.concat([Buffer.from([0x0b, ...lenBytes]), body]);
  }
  const head = Buffer.alloc(5);
  head.writeUInt8(3, 0); // Mania
  head.writeInt32LE(20251120, 1); // Stable version
  const tail = Buffer.alloc(23);
  let o = 0;
  tail.writeUInt16LE(1200, o); o += 2; // 300
  tail.writeUInt16LE(12, o); o += 2;   // 100
  tail.writeUInt16LE(2, o); o += 2;    // 50
  tail.writeUInt16LE(2100, o); o += 2; // 320 (geki)
  tail.writeUInt16LE(45, o); o += 2;   // 200 (katu)
  tail.writeUInt16LE(5, o); o += 2;    // miss
  tail.writeInt32LE(945123, o); o += 4;
  tail.writeUInt16LE(1840, o); o += 2;
  tail.writeUInt8(0, o); o += 1;
  tail.writeInt32LE(64, o); // DT

  const osrBuf = Buffer.concat([
    head,
    encodeOsrString("0123456789abcdef0123456789abcdef"),
    encodeOsrString("MoramiUwU"),
    encodeOsrString("fedcba9876543210fedcba9876543210"),
    tail,
  ]);
  const parsed = core.parseOsrHeader(
    osrBuf.buffer.slice(osrBuf.byteOffset, osrBuf.byteOffset + osrBuf.byteLength),
  );
  assert.equal(parsed.mode, 3);
  assert.equal(parsed.is_lazer, false);
  assert.equal(parsed.player, "MoramiUwU");
  assert.equal(parsed.checksum, "0123456789abcdef0123456789abcdef");
  assert.equal(parsed.count_geki, 2100);
  assert.equal(parsed.count_300, 1200);
  assert.equal(parsed.count_katu, 45);
  assert.equal(parsed.count_miss, 5);
  assert.equal(parsed.mods, 64);
}

// 6. Deep Account API Analyzer (Top 200 BP + Buried 7K recovery + Recent fails + .osr + Mania Tracker)
{
  const cacheMap = new Map();
  const mockSources = {
    auth: { token: async () => "mock" },
    hits: 0,
    requests: 0,
    cache: {
      get: (k) => cacheMap.get(k) || null,
      set: (k, v) => cacheMap.set(k, v),
    },
    cached: async (k, _ttl, loader) => {
      if (cacheMap.has(k)) return cacheMap.get(k);
      const val = await loader();
      cacheMap.set(k, val);
      return val;
    },
    downloadBeatmap: async (entry) =>
      entry.beatmap_id === 702 ? lnBytes : riceBytes,
    request: async (url) => {
      if (url.includes("/api/v2/users/34591063/mania")) {
        return {
          id: 34591063,
          username: "MoramiUwU",
          country_code: "CN",
          avatar_url: "https://a.ppy.sh/34591063",
          statistics: {
            pp: 8567,
            global_rank: 12235,
            hit_accuracy: 96.4,
            play_count: 4763,
            play_time: 799000,
            variants: [
              { variant: "4k", pp: 8547.61, global_rank: 10992 },
              { variant: "7k", pp: 5100.96, global_rank: 4491, country_rank: 855 },
            ],
          },
        };
      }
      if (url.includes("/scores/best") && url.includes("offset=0")) {
        // 1 4K high-PP play + 1 7K Rice play
        return [
          {
            id: 9001,
            pp: 415,
            accuracy: 0.975,
            mods: [{ acronym: "CL" }],
            statistics: { perfect: 2200, great: 900, good: 20, ok: 2, meh: 0, miss: 3 },
            beatmap: { id: 401, mode_int: 3, cs: 4, convert: false, version: "4K Extra", count_circles: 3000, count_sliders: 125, status: "ranked" },
            beatmapset: { id: 5001, artist: "4K Artist", title: "4K Farm", creator: "Mapper" },
          },
          {
            id: 9002,
            pp: Math.round(riceCalc.pp_max * 0.66),
            accuracy: 0.952,
            legacy_score_id: 12345,
            mods: [],
            statistics: { perfect: 1950, great: 880, good: 25, ok: 4, meh: 1, miss: 8 },
            beatmap: { id: 701, mode_int: 3, cs: 7, convert: false, checksum: "c701", version: "7K Another", bpm: 160, total_length: 130, count_circles: 2800, count_sliders: 40, status: "ranked", difficulty_rating: 5.2 },
            beatmapset: { id: 7001, artist: "BMS Master", title: "Rice Streamer", creator: "Obj" },
          },
        ];
      }
      if (url.includes("/scores/pinned")) return [];
      if (url.includes("/scores/recent")) {
        return [
          {
            id: 9003,
            passed: false,
            accuracy: 0.912,
            build_id: 999,
            mods: [],
            statistics: { perfect: 600, great: 520, good: 95, ok: 18, meh: 6, miss: 28 },
            beatmap: { id: 702, mode_int: 3, cs: 7, convert: false, checksum: "c702", version: "7K LN Course", bpm: 145, total_length: 140, count_circles: 400, count_sliders: 800, status: "graveyard", difficulty_rating: 4.8 },
            beatmapset: { id: 7002, artist: "LN Composer", title: "Noodle Practice", creator: "LNer" },
          },
        ];
      }
      if (url.includes("/beatmapsets/most_played")) {
        return [
          {
            beatmap_id: 703,
            count: 42,
            beatmap: { id: 703, beatmapset_id: 7003, mode: "mania", version: "7K Buried Gem", status: "ranked", difficulty_rating: 4.9 },
            beatmapset: { id: 7003, artist: "Hidden 7K", title: "Buried Behind 4K", creator: "Mapper", status: "ranked" },
          },
        ];
      }
      if (url.includes("/api/v2/beatmaps?")) {
        return {
          beatmaps: [
            { id: 703, beatmapset_id: 7003, mode_int: 3, cs: 7, convert: false, checksum: "c703", version: "7K Buried Gem", status: "ranked", difficulty_rating: 4.9, bpm: 150, total_length: 120, count_circles: 1500, count_sliders: 50 },
          ],
        };
      }
      if (url.includes("/api/v2/beatmaps/703/scores/users/34591063/all")) {
        return {
          scores: [
            {
              id: 9004,
              pp: 198,
              accuracy: 0.952,
              legacy_score_id: 777,
              mods: [],
              statistics: { perfect: 1100, great: 450, good: 22, ok: 5, meh: 0, miss: 9 },
            },
          ],
        };
      }
      if (url.includes("/api/v2/beatmaps/lookup?checksum=")) {
        return {
          id: 702,
          beatmapset_id: 7002,
          mode_int: 3,
          cs: 7,
          convert: false,
          checksum: "c702",
          version: "7K LN Course",
          status: "ranked",
          difficulty_rating: 4.8,
          bpm: 145,
          total_length: 140,
          count_circles: 400,
          count_sliders: 800,
          beatmapset: { id: 7002, artist: "LN Composer", title: "Noodle Practice", creator: "LNer", status: "ranked" },
        };
      }
      if (url.includes("api.mania-tracker.com")) {
        return {
          status: "ready",
          modes: [
            {
              keyCount: 4,
              dan: { rc: { rawDan: 9.6, label: "10--" }, ln: { rawDan: 9.27, label: "9+" } },
            },
            {
              keyCount: 7,
              dan: {
                rc: {
                  rawDan: 3.15,
                  label: "3+",
                  skillsets: {
                    stream: { rawDan: 4.16, label: "4+" },
                    tech: { rawDan: 3.43, label: "3++" },
                    speed: { rawDan: 2.64, label: "3--" },
                    jack: { rawDan: 2.36, label: "2++" },
                  },
                },
                ln: {
                  rawDan: 1.83,
                  label: "2-",
                  skillsets: {
                    lngeneral: { rawDan: 1.76, label: "2-" },
                    lnrelease: { rawDan: 1.89, label: "2-" },
                  },
                },
              },
            },
          ],
        };
      }
      return [];
    },
  };

  const report = await analyzePlayerAccount(mockSources, {
    user: "https://osu.ppy.sh/users/34591063/mania",
    localReplays: [
      {
        checksum: "0123456789abcdef0123456789abcdef",
        count_geki: 620,
        count_300: 540,
        count_katu: 88,
        count_100: 15,
        count_50: 4,
        count_miss: 14,
        mods: 0,
        is_lazer: false,
      },
    ],
  });

  assert.equal(report.id, 34591063);
  assert.equal(report.pp, 5100.96);
  assert.equal(report.pp_4k, 8547.61);
  assert.equal(report.deep.counts.mania_4k_bps, 1);
  assert.equal(report.deep.counts.mania_7k_bps, 1);
  assert.equal(report.deep.counts.recovered_7k_scores, 1); // Buried 7K map 703 recovered!
  assert.equal(report.deep.counts.recent_7k_failed, 1);
  assert.equal(report.deep.counts.local_replays_analyzed, 1);
  assert.equal(report.deep.prescriptions.length, 4);
  assert.ok(report.deep.findings.some((f) => f.title.includes("跨键位") || f.title.includes("纯米强")));
  assert.ok(report.deep.refarm_targets.length >= 1);

  // 7. JSDOM UI check for 0.25★ Ladder & Account Dashboard rendering
  const dom = new JSDOM(
    fs.readFileSync(new URL("./public/index.html", import.meta.url), "utf8"),
    { url: "https://ppy.mizuki.games", runScripts: "outside-only" },
  );
  const w = dom.window;
  Object.assign(w, core, {
    t: (s) => s,
    statusText: (s) => s,
    locale: "zh-CN",
    Chart: class {
      destroy() {}
      resize() {}
    },
    savePersonalResult() {},
    loadPersonalResult: async () => null,
  });
  w.HTMLElement.prototype.scrollIntoView = function () {};
  let appCode = fs.readFileSync(
    new URL("./public/app.js", import.meta.url),
    "utf8",
  );
  appCode = appCode
    .replace(/import[\s\S]*?from\s+['"][^'"]+['"];\s*/g, "")
    .replace("initLanguage();", "")
    .replace(/\nboot\(\);/, "");
  w.eval(
    appCode +
      "\nwindow.testing={state,renderResult,renderAccountDashboard,renderAccountMini};",
  );
  const { state, renderResult, renderAccountDashboard, renderAccountMini } =
    w.testing;

  const sampleMaps = [
    {
      key: "701:NM",
      beatmap_id: 701,
      beatmapset_id: 7001,
      mod: "NM",
      title: "Rice Streamer",
      artist: "BMS Master",
      creator: "Obj",
      difficulty: "7K Another",
      frequency: 12,
      clean_frequency: 11,
      pp_max: 290,
      pp_98: 239,
      pp_96: 206,
      pp_median: 215,
      acc_median: 96.6,
      stars: 4.12,
      ln_ratio: 0.02,
      style: "rice",
      nps: 14.2,
      peak_nps: 18.4,
      patterns: ["rice", "stream"],
      bpm: 160,
      length: 130,
    },
    {
      key: "702:NM",
      beatmap_id: 702,
      beatmapset_id: 7002,
      mod: "NM",
      title: "Noodle Practice",
      artist: "LN Composer",
      creator: "LNer",
      difficulty: "7K LN Course",
      frequency: 9,
      clean_frequency: 8,
      pp_max: 270,
      pp_98: 222,
      pp_96: 191,
      pp_median: 198,
      acc_median: 95.9,
      stars: 3.62,
      ln_ratio: 0.66,
      style: "ln",
      nps: 10.5,
      peak_nps: 13.0,
      patterns: ["ln", "long_ln"],
      bpm: 145,
      length: 140,
    },
  ];
  const samplePlayers = [
    {
      id: 1,
      rank: 1,
      username: "PlayerOne",
      pp: 5000,
      regular: { label: "3", group: "3dan", rating: 3 },
      ln: { label: "2", group: "2dan", rating: 2 },
    },
  ];
  state.account = report;
  renderAccountMini();
  renderAccountDashboard();
  state.result = {
    id: "ladder-fixture",
    query: { mode: "pp", min: 4000, max: 6000 },
    completed_at: new Date().toISOString(),
    players: samplePlayers,
    maps: sampleMaps,
    issues: [],
    summary: summary(samplePlayers, sampleMaps),
    coverage: { total_scores: 50 },
    sources: {},
  };
  renderResult();

  const ladderTiers = w.document.querySelectorAll("#ladder-host .ladder-tier");
  assert.equal(ladderTiers.length, 2); // ★ 3.50 - 3.75 and ★ 4.00 - 4.25
  assert.ok(
    w.document.getElementById("ladder-host").textContent.includes("✓ 已进库"),
  );
  assert.ok(
    w.document
      .getElementById("account-dashboard")
      .textContent.includes("MoramiUwU"),
  );

  // Click Pure Rice filter pill -> only 1 tier remains
  w.document.querySelector('[data-filter-style="rice"]').click();
  assert.equal(
    w.document.querySelectorAll("#ladder-host .ladder-tier").length,
    1,
  );

  // 8. Verify 4K mode account dashboard (e.g. Saragi: 4K 21,386pp, 7K 0pp, Greek Dan eta+ / 16++) has ZERO wrong-key "7K" labels!
  state.keys = 4;
  state.account = {
    ...report,
    key_count: 4,
    username: "saragi",
    pp: 21386,
    pp_4k: 21386,
    pp_7k: 0,
    profile_rank: 3,
    regular: { label: "eta+", rating: 17.25, group: "eta" },
    ln: { label: "16++", rating: 16.85, group: "16dan" },
    tracker_7k: null,
    deep: {
      ...report.deep,
      counts: { ...report.deep.counts, recovered_7k_scores: 0, mania_7k_bps: 200, mania_4k_bps: 0 },
    },
  };
  renderAccountMini();
  renderAccountDashboard();
  const dash4kText = w.document.getElementById("account-dashboard").textContent;
  assert.ok(dash4kText.includes("Mania Tracker 4K 六维子技术栈"));
  assert.ok(dash4kText.includes("4K 成绩档案与近期练习解析"));
  assert.ok(dash4kText.includes("有效 4K 代表作"));
  assert.ok(dash4kText.includes("历史常打 4K 谱面"));
  assert.ok(dash4kText.includes("η")); // Greek Eta emblem crest rendered!
  for (const forbidden of ["深度追回 7K", "有效 7K 代表作", "历史常打 7K", "7K 六维子技术栈", "在库 7K 谱面", "对比 4K："]) {
    assert.ok(!dash4kText.includes(forbidden), `4K dashboard leaked forbidden string: ${forbidden}`);
  }
  // Also verify 4K played_7k does NOT bleed onto a 7K table!
  assert.equal(
    w.document.getElementById("ladder-host").textContent.includes("✓ 已进库"),
    true, // before re-render
  );
  renderResult(); // state.result is 7K while state.account is 4K -> played badges MUST NOT bleed!
  assert.equal(
    w.document.getElementById("ladder-host").textContent.includes("✓ 已进库"),
    false,
  );
  w.close();
}

console.log(
  "0-40000pp frontier fallback, .osu pattern forensics, 0.25-star ladder, .osr parser and deep account API analyzer passed.",
);
