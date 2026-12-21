import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GlobalIndex, isQualifiedActiveMania } from "./lib/global-index.mjs";
import { calculate } from "./lib/calculator.mjs";
import { SearchJobs } from "./lib/jobs.mjs";

function makeOsuMania(keys = 7, count = 160) {
  const lines = [
    "osu file format v14",
    "[General]",
    "Mode: 3",
    "[Metadata]",
    `Title:Test ${keys}K`,
    "Artist:Tester",
    "Creator:Mapper",
    `Version:${keys}K Stage`,
    "[Difficulty]",
    "HPDrainRate:8",
    `CircleSize:${keys}`,
    "OverallDifficulty:8",
    "ApproachRate:5",
    "[TimingPoints]",
    "0,350,4,2,0,100,1,0",
    "[HitObjects]",
  ];
  for (let i = 0; i < count; i++) {
    const col = i % keys;
    const x = Math.floor(((col + 0.5) * 512) / keys);
    const t = 1000 + i * 100;
    if (i % 4 === 0) {
      lines.push(`${x},192,${t},128,0,${t + 300}:0:0:0:0:`);
    } else {
      lines.push(`${x},192,${t},1,0,0:0:0:0:`);
    }
  }
  return Buffer.from(lines.join("\n"), "utf8");
}

// 1. Native 4K & 7K WASM rosu-pp-js + HitObject calculation symmetry
const osu4k = makeOsuMania(4, 180);
const osu7k = makeOsuMania(7, 180);
const calc4 = calculate(osu4k, "NM", 4);
const calc7 = calculate(osu7k, "DT", 7);
assert.ok(calc4.stars > 1 && calc4.pp_max > 10 && calc4.ln_ratio > 0.2);
assert.ok(calc7.stars > 1 && calc7.pp_max > 10 && calc7.rate === 1.5);
assert.throws(() => calculate(osu4k, "NM", 7), /not native 7K/);
assert.throws(() => calculate(osu7k, "NM", 4), /not native 4K/);

// 2. Qualification filter: rejects 3-play tourists, 5-play smurfs, >90d inactive, <80pp
const recentIso = new Date(Date.now() - 5 * 86400 * 1000).toISOString();
const staleIso = new Date(Date.now() - 120 * 86400 * 1000).toISOString();
assert.equal(
  isQualifiedActiveMania({ pp: 3200, is_active: true, last_visit: recentIso, play_count: 180, ss: 2, s: 25, a: 10 }),
  true,
);
// 5-play 3000pp smurf rejected!
assert.equal(
  isQualifiedActiveMania({ pp: 3000, is_active: true, last_visit: recentIso, play_count: 45, ss: 1, s: 4, a: 0 }),
  false,
);
// 120-day inactive rejected!
assert.equal(
  isQualifiedActiveMania({ pp: 4500, is_active: true, last_visit: staleIso, play_count: 400, ss: 5, s: 50, a: 30 }),
  false,
);
// Privacy-hidden last_visit (null) with is_active=true is accepted!
assert.equal(
  isQualifiedActiveMania({ pp: 950, is_active: true, last_visit: null, play_count: 85, ss: 0, s: 10, a: 6 }),
  true,
);

// 3. GlobalIndex: 4K+7K catalog, fingerprint delta trigger, Lazer index-2 /all score, DT_SS_pp Branch-and-Bound, and SearchJobs full pool
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "global-idx-test-"));
try {
  const mapCalls = [];
  const cacheMap = new Map();
  const mockCache = {
    get: (k) => cacheMap.get(k) || null,
    set: (k, v) => cacheMap.set(k, v),
    has: (k) => cacheMap.has(k),
  };
  const mockSources = {
    auth: { token: async () => "mock" },
    requests: 0,
    hits: 0,
    foregroundActive: 0,
    chooseBpRoute: () => "api",
    cached: async (k, _ttl, loader) => {
      if (cacheMap.has(k)) return cacheMap.get(k);
      const v = await loader();
      cacheMap.set(k, v);
      return v;
    },
    downloadBeatmap: async (entry) => (entry.key_count === 4 ? osu4k : osu7k),
    request: async (url) => {
      if (url.includes("/most_played")) {
        return [
          { beatmap_id: 7001, count: 15 }, // High DT bound -> should be queried
          { beatmap_id: 7002, count: 8 },  // Low DT bound (< pp_50) -> MUST be pruned!
          { beatmap_id: 4001, count: 30 }, // 4K map -> ignored during 7K recovery
        ];
      }
      if (url.includes("/beatmaps/7001/scores/users/999/all")) {
        mapCalls.push(7001);
        // Simulate /all sorted by total_score: index 0 & 1 are lower-PP Stable scores, index 2 is 340pp Lazer score!
        return {
          scores: [
            { id: 1, pp: 190, accuracy: 0.94, legacy_score_id: 11, mods: [] },
            { id: 2, pp: 195, accuracy: 0.945, legacy_score_id: 12, mods: ["HD"] },
            { id: 3, pp: 340, accuracy: 0.978, build_id: 8888, mods: [{ acronym: "DT" }] },
          ],
        };
      }
      if (url.includes("/beatmaps/7002/scores/users/999/all")) {
        mapCalls.push(7002);
        return { scores: [{ id: 4, pp: 90, accuracy: 0.95, mods: [] }] };
      }
      return [];
    },
  };

  const idx = new GlobalIndex(tmpDir, mockSources, mockCache, { autoStart: false });
  mockSources.globalIndex = idx;

  // Populate catalog with both Approved 7K, Ranked 7K, and Ranked 4K
  assert.equal(
    idx.putCatalogRow(
      { id: 7001, beatmapset_id: 701, mode_int: 3, cs: 7, status: "approved", version: "7K Approved", bpm: 180, total_length: 140, count_circles: 900, count_sliders: 100 },
      { id: 701, artist: "Classic", title: "Approved Gem", creator: "OldMapper" },
    ),
    true,
  );
  assert.equal(
    idx.putCatalogRow(
      { id: 7002, beatmapset_id: 702, mode_int: 3, cs: 7, status: "ranked", version: "7K Easy", bpm: 120, total_length: 90, count_circles: 300, count_sliders: 0 },
      { id: 702, artist: "Beginner", title: "Low Ceiling", creator: "EasyMapper" },
    ),
    true,
  );
  assert.equal(
    idx.putCatalogRow(
      { id: 4001, beatmapset_id: 401, mode_int: 3, cs: 4, status: "ranked", version: "4K Extra", bpm: 190, total_length: 130, count_circles: 1100, count_sliders: 200 },
      { id: 401, artist: "4K Artist", title: "4K Banger", creator: "4KMapper" },
    ),
    true,
  );

  // Set DT upper bounds: 7001 has DT_SS = 520 pp, 7002 has DT_SS = 140 pp
  idx.catalog.get(7001).upper_bound_pp = 520;
  idx.catalog.get(7002).upper_bound_pp = 140;

  // Seed 50 existing 7K scores with pp_50 = 200 pp (so 7001 [520 >= 200] is queried, 7002 [140 < 200] is pruned!)
  const existing50 = Array.from({ length: 50 }, (_, i) => ({
    beatmap_id: 8000 + i,
    mod: "NM",
    pp: 300 - i * 2, // 300 down to 202 (50th = 202 pp)
  }));

  const rec = await idx.recoverDualKeyScores(999, 7, existing50);
  assert.deepEqual(mapCalls, [7001]); // 7002 was mathematically pruned by DT_SS_pp < 202!
  assert.equal(rec.recovered.length, 2); // NM best (195pp) + DT Lazer best (340pp at index 2!)
  const dtLazer = rec.recovered.find((s) => s.mod === "DT");
  assert.equal(dtLazer.pp, 340);
  assert.equal(dtLazer.client, "lazer_v2");

  // Incremental playcount diff: if playcounts haven't increased, 0 map calls!
  mapCalls.length = 0;
  await idx.recoverDualKeyScores(999, 7, existing50.slice(0, 10), {
    prevPlaycounts: rec.playcounts,
    existingStoredScores: existing50,
  });
  assert.equal(mapCalls.length, 0);

  // Fingerprint delta detection on players_mania (both 7K and 4K!)
  for (let i = 1; i <= 45; i++) {
    const statRow = {
      pp: 3000 + i * 10,
      hit_accuracy: 96.1234,
      ranked_score: 100000000 + i,
      play_count: 150,
      grade_counts: { ss: 2, s: 25, a: 10 },
      global_rank: 5000 + i,
      is_ranked: true,
      user: { id: 1000 + i, username: `P${i}`, country_code: "CN", is_active: true, last_visit: recentIso },
    };
    assert.equal(idx.upsertRankingStatRow(statRow, 7, "CN"), true);
    idx.saveCompactScoresForPlayer(
      1000 + i,
      7,
      [{ key_count: 7, is7: true, beatmap_id: 7001, mod: "NM", pp: 165, acc: 96.4, bp_rank: 1 }],
      "exact",
      0,
      0,
    );
    // Re-upserting identical stats -> changed = false, needs_bp_sync remains 0!
    assert.equal(idx.upsertRankingStatRow(statRow, 7, "CN"), false);
    assert.equal(idx.stmts.getPlayer.get(1000 + i, 7).needs_bp_sync, 0);

    // Also insert 4K pool
    idx.upsertRankingStatRow({ ...statRow, pp: 6000 + i * 10 }, 4, "CN");
    idx.saveCompactScoresForPlayer(
      1000 + i,
      4,
      [{ key_count: 4, is7: true, beatmap_id: 4001, mod: "NM", pp: 280, acc: 97.1, bp_rank: 1 }],
      "exact",
      0,
      0,
    );
  }

  // Even if rounded pp & accuracy stay identical, +1 play_count MUST trigger needs_bp_sync = 1!
  const p1Before = idx.stmts.getPlayer.get(1001, 7);
  assert.equal(p1Before.needs_bp_sync, 0);
  const changedOnPlayCount = idx.upsertRankingStatRow(
    {
      pp: p1Before.pp,
      hit_accuracy: p1Before.accuracy,
      ranked_score: p1Before.ranked_score,
      play_count: p1Before.play_count + 1,
      grade_counts: { ss: 2, s: 25, a: 10 },
      global_rank: 5001,
      is_ranked: true,
      user: { id: 1001, username: "P1", country_code: "CN", is_active: true, last_visit: recentIso },
    },
    7,
    "CN",
  );
  assert.equal(changedOnPlayCount, true);
  assert.equal(idx.stmts.getPlayer.get(1001, 7).needs_bp_sync, 1);

  // Full untruncated pool served via SearchJobs for BOTH 7K and 4K!
  const jobs = new SearchJobs(mockSources, mockCache);
  const j7 = jobs.start({ mode: "pp", min: 2900, max: 3600 });
  await jobs.jobs.get(j7.id)?.task;
  assert.equal(jobs.latest.players.length, 45);
  assert.equal(jobs.latest.maps[0].beatmap_id, 7001);

  const j4 = jobs.start({ keys: 4, mode: "pp", min: 5900, max: 6600 });
  await jobs.jobs.get(j4.id)?.task;
  assert.equal(jobs.latest.players.length, 45);
  assert.equal(jobs.latest.maps[0].beatmap_id, 4001);

  // 4. Acceleration verification:
  // (a) Concurrent 10-worker human-deduplicated BP sync updates BOTH 7K and 4K in 1 single /scores/best fetch!
  // (b) Official 50-user public batch Mania Tracker endpoint updates all pending users in 1 batch request!
  let bestCallsFor1001 = 0;
  let activeBpWorkers = 0;
  let peakBpWorkers = 0;
  let batchTrackerCalls = 0;

  // Mark 6 dual-listed players (1001..1006) as needing both 7K & 4K BP sync and tracker sync
  for (let uid = 1001; uid <= 1006; uid++) {
    idx.db.prepare("UPDATE players_mania SET needs_bp_sync = 1, bp_truncated = 0, needs_tracker_sync = 1 WHERE id = ?").run(uid);
  }
  mockSources.maniaTrackerKey = "test-public-api-key";
  const origReq = mockSources.request;
  mockSources.request = async (url) => {
    if (url.includes("/scores/best")) {
      if (url.includes("/users/1001/scores/best")) bestCallsFor1001++;
      peakBpWorkers = Math.max(peakBpWorkers, ++activeBpWorkers);
      await new Promise((r) => setTimeout(r, 15));
      activeBpWorkers--;
      return [
        {
          id: 9101,
          pp: 210,
          accuracy: 0.968,
          mods: [],
          beatmap: { id: 7001, beatmapset_id: 701, mode_int: 3, cs: 7, convert: false, status: "approved", version: "7K Approved", bpm: 180, total_length: 140, count_circles: 900, count_sliders: 100 },
          beatmapset: { id: 701, artist: "Classic", title: "Approved Gem", creator: "OldMapper" },
        },
        {
          id: 9102,
          pp: 320,
          accuracy: 0.975,
          mods: ["DT"],
          beatmap: { id: 4001, beatmapset_id: 401, mode_int: 3, cs: 4, convert: false, status: "ranked", version: "4K Extra", bpm: 190, total_length: 130, count_circles: 1100, count_sliders: 200 },
          beatmapset: { id: 401, artist: "4K Artist", title: "4K Banger", creator: "4KMapper" },
        },
      ];
    }
    if (url.includes("/api/public/v1/players/skills")) {
      batchTrackerCalls++;
      const usersParam = new URL(url).searchParams.get("users") || "";
      const ids = usersParam.split(",").filter(Boolean).map(Number);
      return {
        players: ids.map((userId) => ({
          userId,
          computedAt: recentIso,
          status: "ready",
          keymodes: {
            "7": { dan: { rc: { label: "8", value: 8.3 }, ln: { label: "6", value: 6.2 } } },
            "4": { dan: { rc: { label: "Alpha", value: 11.4 }, ln: { label: "10", value: 10.1 } } },
          },
        })),
      };
    }
    return origReq(url);
  };

  // Clear needs_tracker_sync on the other 39 test players so batch size is just 1001..1006
  idx.db.prepare("UPDATE players_mania SET needs_tracker_sync = 0 WHERE id > 1006").run();
  await idx.syncPendingPlayers(new AbortController().signal);

  assert.equal(bestCallsFor1001, 1); // 1 single HTTP request populated BOTH 7K and 4K for user 1001!
  assert.ok(peakBpWorkers >= 4); // Multi-worker concurrency confirmed!
  assert.equal(batchTrackerCalls, 1); // All 6 dual-mode players (12 rows) synced in 1 single batch call!
  assert.equal(idx.stmts.getPlayer.get(1001, 7).needs_bp_sync, 0);
  assert.equal(idx.stmts.getPlayer.get(1001, 4).needs_bp_sync, 0);
  const tr7 = JSON.parse(idx.stmts.getPlayer.get(1001, 7).tracker_json);
  const tr4 = JSON.parse(idx.stmts.getPlayer.get(1001, 4).tracker_json);
  assert.equal(tr7.regular.group, "8dan");
  assert.equal(tr4.regular.label, "Alpha");

  // (c) bootstrapFromLocalCaches NEVER downgrades bp_tier='exact' even if tracker_synced_at=0 & snapshot exists!
  idx.db.prepare("UPDATE players_mania SET tracker_synced_at = 0, updated_at = ? WHERE id = 1001 AND key_count = 7").run(Date.now() + 5000);
  mockSources.snapshot = {
    player: () => ({ scores: [{ key_count: 7, is7: true, beatmap_id: 7002, mod: "NM", pp: 50, acc: 90, bp_rank: 1 }] }),
  };
  await idx.bootstrapFromLocalCaches(new AbortController().signal);
  assert.equal(idx.stmts.getPlayer.get(1001, 7).bp_tier, "exact");
  assert.equal(idx.stmts.getPlayer.get(1001, 7).needs_bp_sync, 0);

  idx.db.close();
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(
  "4K+7K dual catalog, qualification filter, play_count zero-omission delta, Lazer /all array & DT_SS_pp Branch-and-Bound passed.",
);
