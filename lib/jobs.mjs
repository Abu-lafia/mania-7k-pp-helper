import { randomUUID } from "node:crypto";
import { WorkQueue } from "./work-queue.mjs";
import {
  validateQuery,
  createAggregation,
  addPlayerScores,
  finishAggregation,
  classifyStyle,
  summary,
} from "./domain.mjs";
import { calculateEntry, calculationKey, ENGINE } from "./calculator.mjs";
import { ppCandidates } from "./rankings.mjs";
import { createSteps, stepProgress, estimateRemaining } from "./progress.mjs";

export async function pool(items, count, callback, signal) {
  let index = 0;
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(count, items.length) }, async () => {
      while (index < items.length) {
        signal?.throwIfAborted();
        const i = index++;
        await callback(items[i], i);
        if (i % 16 === 0) await new Promise(setImmediate);
      }
    }),
  );
  const rejected = results.find((x) => x.status === "rejected");
  if (rejected) throw rejected.reason;
}
async function settle(tasks) {
  const result = await Promise.allSettled(tasks);
  const failure = result.find((r) => r.status === "rejected");
  if (failure) throw failure.reason;
}
export class SearchJobs {
  constructor(sources, cache) {
    this.sources = sources;
    this.cache = cache;
    this.jobs = new Map();
    this.latest = cache.get("last-result-native7-v1");
    this.latestByKey = {
      7: this.latest,
      4: cache.get("last-result-native4-v1"),
    };
  }
  latestFor(keys) {
    if (Number(keys) === 4) return this.latestByKey[4] || null;
    if (Number(keys) === 7) return this.latestByKey[7] || null;
    return this.latest;
  }
  saveLatest(jobResult, isFinal = false) {
    const k = jobResult?.query?.keys === 4 ? 4 : 7;
    this.latest = jobResult;
    this.latestByKey[k] = jobResult;
    if (isFinal) {
      this.cache.set(
        k === 4 ? "last-result-native4-v1" : "last-result-native7-v1",
        jobResult,
      );
    }
  }
  start(input) {
    // Automatically cancel any previous running search in this session instead of blocking key/preset switches!
    for (const old of this.jobs.values()) {
      if (old.status === "running") {
        old.controller.abort();
        old.status = "cancelled";
        old.completed_at = new Date().toISOString();
      }
    }
    const query = validateQuery(input);
    const k = query.keys === 4 ? 4 : 7;
    const keySuffix = k === 4 ? ":4k" : "";
    const resultKey = `search-result-top50-hybrid-v8${keySuffix}:${query.mode}:${query.min}:${query.max}`;
    const cachedResult = query.refresh ? null : this.cache.get(resultKey, 600000);
    const job = {
      id: randomUUID(),
      query,
      status: "running",
      stage: "rankings",
      progress: 0,
      message: `Reading the global ${k}K rankings...`,
      started_at: new Date().toISOString(),
      controller: new AbortController(),
      players: [],
      maps: [],
      issues: [],
      log: [],
      counts: {},
      steps: createSteps(),
      start_requests: this.sources.requests,
      start_hits: this.sources.hits,
    };
    for (const [id, old] of this.jobs)
      if (old.status !== "running") this.jobs.delete(id);
    this.jobs.set(job.id, job);
    job.result_key = resultKey;
    if (cachedResult) {
      job.result = { ...cachedResult, id: job.id };
      this.saveLatest(job.result, true);
      job.status = "complete";
      job.progress = 100;
      job.message = "Search complete (cached result).";
      job.completed_at = new Date().toISOString();
      for (const step of Object.values(job.steps))
        Object.assign(step, { status: "complete", done: 1, total: 1 });
      return this.status(job.id);
    }
    // A previous completed search is useful immediately, even while refreshing it.
    const previous = this.cache.get(resultKey);
    if (previous) {
      job.result = { ...previous, id: job.id, partial: true, phase: "cached" };
      job.result_revision = 1;
      this.saveLatest(job.result, false);
    }
    if (!previous && this.sources.snapshot) {
      const localPlayers = new Map();
      const first = query.mode === "rank" ? Math.ceil(query.min / 50) : 1;
      const last = query.mode === "rank" ? Math.ceil(query.max / 50) : 200;
      const hybPrefix = k === 4 ? "ranking-hybrid4-v1" : "ranking-hybrid7-v1";
      const webPrefix = k === 4 ? "ranking-4k-v1" : "ranking-v1";
      for (let page = first; page <= last; page++) {
        const rows =
          this.cache.get(`${hybPrefix}:${page}`) ||
          this.cache.get(`${webPrefix}:${page}`) ||
          [];
        for (const p of rows) {
          const inRange =
            query.mode === "rank"
              ? p.rank >= query.min && p.rank <= query.max
              : Number.isFinite(p.pp)
                ? p.pp >= query.min && p.pp <= query.max
                : p.rounded_pp > query.min + 1 && p.rounded_pp < query.max - 1;
          if (inRange) localPlayers.set(p.id, p);
        }
      }
      if (!localPlayers.size && query.mode === "pp" && query.min < (k === 4 ? 8900 : 2600)) {
        for (let page = 197; page <= 200; page++) {
          const rows =
            this.cache.get(`${hybPrefix}:${page}`) ||
            this.cache.get(`${webPrefix}:${page}`) ||
            [];
          for (const p of rows) localPlayers.set(p.id, p);
        }
      }
      job.snapshot_players = [...localPlayers.values()]
        .map((p) => this.sources.snapshot.player(p, k))
        .filter(Boolean);
      if (job.snapshot_players.length)
        this.preview(job, createAggregation(), true, "snapshot");
    }
    job.task = this.run(job).catch((error) => {
      job.status = job.controller.signal.aborted ? "cancelled" : "error";
      job.message =
        job.status === "cancelled"
          ? "Search cancelled. Cached data can be reused."
          : error.message;
      job.error = job.status === "error" ? error.message : null;
      job.controller.abort();
      job.completed_at = new Date().toISOString();
    });
    return this.status(job.id);
  }
  status(id) {
    const j = this.jobs.get(id);
    if (!j) return null;
    const {
      controller,
      players,
      maps,
      issues,
      task,
      result_key,
      result,
      start_requests,
      start_hits,
      snapshot_players,
      live_players,
      preview_at,
      ...safe
    } = j;
    const now = j.completed_at
      ? new Date(j.completed_at).getTime()
      : Date.now();
    return {
      ...safe,
      issue_count: issues.length,
      recent_issues: issues.slice(-3),
      has_result: !!result,
      elapsed_ms: Math.max(0, now - new Date(j.started_at).getTime()),
      estimated_remaining_ms: estimateRemaining(j, now),
      metrics: {
        requests: this.sources.requests - start_requests,
        cache_hits: this.sources.hits - start_hits,
      },
    };
  }
  cancel(id) {
    const j = this.jobs.get(id);
    if (j?.status === "running") j.controller.abort();
    return this.status(id);
  }
  step(job, name, total, done, message) {
    const step = job.steps[name];
    if (!step.started_at) step.started_at = Date.now();
    Object.assign(step, {
      total,
      done,
      status: total != null && done >= total ? "complete" : "running",
    });
    if (step.status === "complete" && !step.completed_at)
      step.completed_at = Date.now();
    job.stage = name;
    job.progress = Math.max(
      job.progress,
      Math.min(99, stepProgress(job.steps)),
    );
    if (message) {
      job.message = message;
      job.log.push(message);
      if (job.log.length > 12) job.log.shift();
    }
  }
  issue(job, stage, player, message) {
    job.issues.push({
      stage,
      player_id: player?.id,
      username: player?.username,
      message,
    });
  }
  preview(job, aggregation, force = false, phase = "live") {
    if (!force && Date.now() - (job.preview_at || 0) < 1000) return;
    job.preview_at = Date.now();
    // Retain snapshot coverage until each player's current BP replaces it.
    const pending = (job.snapshot_players || []).filter(
      (p) => !job.live_players?.has(p.id),
    );
    if (pending.length) {
      const mixed = {
        ...aggregation,
        entries: new Map(
          [...aggregation.entries].map(([k, v]) => [
            k,
            {
              ...v,
              player_ids: [...v.player_ids],
              samples: [...(v.samples || [])],
            },
          ]),
        ),
      };
      for (const player of pending) addPlayerScores(mixed, player);
      aggregation = mixed;
      phase = "snapshot";
    }
    const grouped = finishAggregation(aggregation);
    const k = job.query?.keys === 4 ? 4 : 7;
    if (phase === "snapshot")
      for (const map of grouped.maps) {
        const calculated = this.cache.get(calculationKey(map, k));
        if (calculated) {
          Object.assign(map, calculated);
          map.style = classifyStyle(map.ln_ratio);
        }
      }
    const byId = new Map(pending.map((p) => [p.id, p]));
    for (const p of job.players) if (!byId.has(p.id)) byId.set(p.id, p);
    const players = [...byId.values()]
      .sort((a, b) => a.rank - b.rank)
      .map(({ scores, ...p }) => ({ ...p }));
    const maps = grouped.maps.filter((m) => !m.excluded);
    job.result_revision = (job.result_revision || 0) + 1;
    job.result = {
      id: job.id,
      query: job.query,
      started_at: job.started_at,
      completed_at: new Date().toISOString(),
      partial: true,
      phase,
      snapshot_date: phase === "snapshot" ? this.sources.snapshot?.date : null,
      players,
      maps,
      issues: job.issues,
      summary: summary(players, maps),
      coverage: {
        total_scores: players.reduce((n, p) => n + (p.bp_count || 0), 0),
        seven_key_scores: grouped.scoreCount,
        non_seven_key_scores: grouped.non7,
        converted_scores: grouped.converted,
        altered_mod_scores: grouped.altered || 0,
        invalid_scores: grouped.invalid,
      },
      sources: {
        rankings:
          "https://osu.ppy.sh/rankings/mania/global/performance?variant=7k",
        bp:
          phase === "snapshot"
            ? "Official dated snapshot; live data is being refreshed."
            : "Top 50 BP per player; calculations continue in the background.",
        calculator: ENGINE,
        requests: this.sources.requests - job.start_requests,
        cache_hits: this.sources.hits - job.start_hits,
      },
    };
    this.saveLatest(job.result, false);
  }
  async run(job) {
    const { query: q, controller } = job,
      signal = controller.signal,
      src = this.sources;

    // Serve full-server untruncated pool directly from GlobalIndex when ready (unless user requested force refresh)
    if (!q.refresh && src.globalIndex) {
      const indexed = src.globalIndex.queryPool(q);
      if (indexed) {
        for (const name of ["rankings", "profiles", "tracker", "best"])
          this.step(job, name, indexed.players.length, indexed.players.length);

        const missingCalc = indexed.maps.filter((m) => !Number.isFinite(m.pp_max));
        this.step(
          job,
          "calculation",
          indexed.maps.length,
          indexed.maps.length - missingCalc.length,
        );
        if (missingCalc.length) {
          let calcDone = indexed.maps.length - missingCalc.length;
          await pool(
            missingCalc,
            8,
            async (map) => {
              try {
                const res = await calculateEntry(map, src, signal, q.keys === 4 ? 4 : 7);
                Object.assign(map, res);
                if (Number.isFinite(map.ln_ratio))
                  map.style = classifyStyle(map.ln_ratio);
              } catch (err) {
                signal.throwIfAborted();
                map.calculation_error = err.message;
                map.excluded = String(err.code || "").startsWith("NOT_NATIVE_");
              }
              this.step(job, "calculation", indexed.maps.length, ++calcDone);
            },
            signal,
          );
        }
        this.step(job, "calculation", indexed.maps.length, indexed.maps.length);
        const finalMaps = indexed.maps.filter((m) => !m.excluded);
        this.issue(
          job,
          "rankings",
          null,
          `Loaded full active pool from Global ${q.keys === 4 ? 4 : 7}K Index: ${indexed.synced_matched} / ${indexed.total_matched} qualified active players in range (no sampling cap).`,
        );
        job.result = {
          id: job.id,
          query: q,
          started_at: job.started_at,
          completed_at: new Date().toISOString(),
          players: indexed.players,
          maps: finalMaps,
          issues: job.issues,
          summary: summary(indexed.players, finalMaps),
          coverage: indexed.coverage,
          sources: {
            rankings: "Global 7K Index (250 countries/regions active sweep + fingerprint delta sync)",
            tracker: "https://mania-tracker.com/?country=GLOBAL",
            calculator: ENGINE,
            bp: "Full native 7K Best Performances (including dual-key most_played Branch-and-Bound recovery).",
            requests: src.requests - job.start_requests,
            cache_hits: src.hits - job.start_hits,
          },
        };
        this.saveLatest(job.result, true);
        job.result_revision = (job.result_revision || 0) + 1;
        job.status = "complete";
        job.progress = 100;
        job.message = "Search complete.";
        job.completed_at = job.result.completed_at;
        return;
      }
    }

    const wrapFg = src.withForeground ? (fn) => src.withForeground(fn) : (fn) => fn();
    return wrapFg(() => this.runLive(job));
  }
  async runLive(job) {
    const { query: q, controller } = job,
      signal = controller.signal,
      src = this.sources,
      k = q.keys === 4 ? 4 : 7;
    let candidates = [];
    let frontierFallback = false;
    let frontierCeilingPp = q.max;
    if (q.mode === "rank") {
      const first = Math.ceil(q.min / 50),
        last = Math.ceil(q.max / 50);
      const pages = Array.from(
        { length: last - first + 1 },
        (_, i) => first + i,
      );
      let done = 0;
      this.step(job, "rankings", pages.length, 0);
      await pool(
        pages,
        4,
        async (page) => {
          const rows = await src.ranking(page, signal, q.refresh, k);
          candidates.push(
            ...rows.filter((p) => p.rank >= q.min && p.rank <= q.max),
          );
          this.step(
            job,
            "rankings",
            pages.length,
            ++done,
            `Ranking pages: ${done} / ${pages.length}`,
          );
        },
        signal,
      );
      if (candidates.length !== q.max - q.min + 1)
        throw new Error(
          "The requested rank range was not fully returned by osu!. Please refresh and retry.",
        );
    } else {
      this.step(job, "rankings", null, 0);
      const found = await ppCandidates(
        src,
        q,
        signal,
        (read, page, fraction) => {
          this.step(
            job,
            "rankings",
            null,
            read,
            `Locating pp range: ${read} pages checked (page ${page})`,
          );
          job.progress = Math.max(
            job.progress,
            fraction == null ? Math.min(8, read * 0.5) : 8 + 6 * fraction,
          );
        },
      );
      candidates = found.players;
      frontierFallback = !!found.frontier_fallback;
      if (frontierFallback) {
        const maxRounded = Math.max(
          ...candidates.map((p) => p.rounded_pp || 0),
          found.floor_pp || 2600,
        );
        frontierCeilingPp = Math.max(q.max, maxRounded + 250);
        q.frontier_fallback = true;
        q.recommended_single_pp_max = Math.max(
          85,
          Math.round(Math.max(q.max, 450) / 12.5),
        );
      }
      this.step(job, "rankings", found.pages, found.pages);
      if (frontierFallback) {
        this.issue(
          job,
          "rankings",
          null,
          "The public osu! 7K leaderboard ends at rank #10,000. Beginner progression beatmaps for this low-PP range are mined from the frontier #9,751-#10,000 player pool and filtered to entry-level stars/PP.",
        );
      } else if (found.truncated) {
        this.issue(
          job,
          "rankings",
          null,
          "The public leaderboard ends at rank 10,000. The pp range may contain additional players beyond that source limit.",
        );
      }
    }
    const dedupedMap = new Map();
    for (const p of candidates) {
      if (!dedupedMap.has(p.id)) dedupedMap.set(p.id, p);
    }
    if (dedupedMap.size !== candidates.length) {
      const removed = candidates.length - dedupedMap.size;
      candidates = [...dedupedMap.values()];
      this.issue(
        job,
        "rankings",
        null,
        `Deduplicated ${removed} player(s) whose live leaderboard rank shifted during pagination.`,
      );
    }
    candidates.sort((a, b) => a.rank - b.rank);
    if (q.mode === "pp" && candidates.length > 200) {
      const fullCount = candidates.length;
      const sampleSize = 180;
      const sampled = [];
      const picked = new Set();
      for (let i = 0; i < sampleSize; i++) {
        const idx = Math.min(
          fullCount - 1,
          Math.round((i * (fullCount - 1)) / (sampleSize - 1)),
        );
        if (!picked.has(idx)) {
          picked.add(idx);
          sampled.push(candidates[idx]);
        }
      }
      candidates = sampled;
      this.issue(
        job,
        "rankings",
        null,
        `Uniformly sampled ${candidates.length} players across ${fullCount} players in this wide PP bracket for fast progression ladder generation.`,
      );
    }
    await src.resolveProfiles?.(candidates, signal, q.refresh, k);
    const effectiveMaxPp = frontierFallback ? frontierCeilingPp : q.max;
    const effectiveMinPp = frontierFallback ? 0 : q.min;
    const total = candidates.length,
      aggregation = createAggregation(),
      knownMaps = new Set();
    job.live_players = new Set();
    job.snapshot_players = candidates
      .filter(
        (p) =>
          q.mode === "rank" ||
          (Number.isFinite(p.pp) &&
            p.pp >= effectiveMinPp &&
            p.pp <= effectiveMaxPp),
      )
      .map((p) => src.snapshot?.player(p, k))
      .filter(Boolean);
    if (job.snapshot_players.length)
      this.preview(job, aggregation, true, "snapshot");
    const ready = candidates.map(() => Promise.withResolvers());
    // Rank searches can start early; pp searches must await exact membership.
    candidates.forEach((player, i) => {
      if (q.mode === "rank") ready[i].resolve(player);
    });
    let profilesDone = 0,
      trackerDone = 0,
      bestDone = 0;
    const calculations = new Map();
    let calculationDone = 0;
    const calculationQueue = new WorkQueue(64, signal);
    for (const name of ["profiles", "tracker", "best"])
      this.step(job, name, total, 0);

    // Per-player readiness pipelines osu! profiles/BP alongside the independent tracker host.
    const profilesTask = pool(
      candidates,
      6,
      async (player, i) => {
        try {
          if (!Number.isFinite(player.pp))
            Object.assign(
              player,
              await src.profile(player.id, signal, q.refresh, k),
            );
        } catch (error) {
          signal.throwIfAborted();
          this.issue(job, "profile", player, error.message);
        }
        const included =
          q.mode === "rank" ||
          (Number.isFinite(player.pp) &&
            player.pp >= effectiveMinPp &&
            player.pp <= effectiveMaxPp);
        if (included) job.players.push(player);
        ready[i].resolve(included ? player : null);
        this.step(
          job,
          "profiles",
          total,
          ++profilesDone,
          `Exact 7K pp: ${profilesDone} / ${total}`,
        );
      },
      signal,
    ).finally(() => {
      for (const item of ready) item.resolve(null);
    });

    const trackerTask = pool(
      candidates,
      8,
      async (_, i) => {
        const player = await ready[i].promise;
        signal.throwIfAborted();
        if (player) {
          try {
            Object.assign(
              player,
              await src.tracker(player.id, signal, q.refresh, k),
            );
            if (!player.regular || !player.ln)
              this.issue(
                job,
                "tracker",
                player,
                `Missing ${!player.regular && !player.ln ? "regular and LN" : !player.regular ? "regular" : "LN"} dan (${player.tracker_status}).`,
              );
          } catch (error) {
            signal.throwIfAborted();
            this.issue(job, "tracker", player, error.message);
          }
        }
        this.step(
          job,
          "tracker",
          total,
          ++trackerDone,
          `Mania Tracker: ${trackerDone} / ${total}`,
        );
        this.preview(job, aggregation);
      },
      signal,
    );

    const bestTask = pool(
      candidates,
      8,
      async (_, i) => {
        const player = await ready[i].promise;
        signal.throwIfAborted();
        if (player) {
          Object.assign(
            player,
            await src.best(player.id, signal, q.refresh, (count) => {
              job.counts.current_player = player.username;
              job.counts.current_scores = count;
            }, k),
          );
          player.bp_count = player.scores.length;
          player.bp_7k_count = player.scores.filter((s) => s.is7 && !s.altered_mod).length;
          job.live_players.add(player.id);
          addPlayerScores(aggregation, player);
          this.preview(job, aggregation);
          for (const score of player.scores) {
            if (!score.is7 || score.altered_mod) continue;
            const key = calculationKey(score, k);
            if (knownMaps.has(key)) continue;
            knownMaps.add(key);
            const calculation = calculationQueue.add(async () => {
              let result;
              try {
                result = await calculateEntry(score, src, signal, k);
              } catch (error) {
                signal.throwIfAborted();
                result = {
                  calculation_error: error.message,
                  excluded: String(error.code || "").startsWith("NOT_NATIVE_"),
                };
              }
              this.step(
                job,
                "calculation",
                job.maps.length || null,
                ++calculationDone,
              );
              job.counts.calculated_maps = calculationDone;
              const entry = aggregation.entries.get(
                `${score.beatmap_id}:${score.mod}`,
              );
              if (entry) {
                Object.assign(entry, result);
                if (Number.isFinite(entry.ln_ratio))
                  entry.style = classifyStyle(entry.ln_ratio);
              }
              this.preview(job, aggregation);
              return result;
            });
            calculations.set(key, calculation);
            if (!this.cache.has?.(key))
              job.counts.uncached_maps = (job.counts.uncached_maps || 0) + 1;
          }
          delete player.scores;
          if (!player.bp_complete)
            this.issue(job, "best", player, player.bp_error);
        }
        this.step(
          job,
          "best",
          total,
          ++bestDone,
          `Best performances: ${bestDone} / ${total} players`,
        );
      },
      signal,
    );

    let grouped;
    const calculationsTask = (async () => {
      await settle([profilesTask, bestTask]);
      signal.throwIfAborted();
      grouped = finishAggregation(aggregation);
      job.maps = grouped.maps;
      this.preview(job, aggregation, true);
      if (grouped.invalid)
        this.issue(
          job,
          "best",
          null,
          `${grouped.invalid} scores had no beatmap metadata and could not be classified.`,
        );
      if (grouped.altered)
        this.issue(
          job,
          "normalization",
          null,
          `${grouped.altered} scores used difficulty-altering mods (EZ/HR) and were excluded from standard progression buckets.`,
        );
      if (grouped.custom)
        this.issue(
          job,
          "normalization",
          null,
          `${grouped.custom} scores used a custom clock rate. They are grouped into their requested standard HT / NM / DT-NC speed bucket.`,
        );
      this.step(job, "calculation", job.maps.length, calculationDone);
      await pool(
        job.maps,
        8,
        async (map) => {
          const result = await calculations.get(calculationKey(map, k));
          if (result) {
            Object.assign(map, result);
            if (Number.isFinite(map.ln_ratio))
              map.style = classifyStyle(map.ln_ratio);
          }
          if (map.calculation_error)
            this.issue(
              job,
              "calculation",
              null,
              `${map.artist} - ${map.title} [${map.difficulty}] (${map.mod}): ${map.calculation_error}`,
            );
        },
        signal,
      );
      this.step(job, "calculation", job.maps.length, job.maps.length);
      job.maps = job.maps.filter((map) => !map.excluded);
      this.preview(job, aggregation, true);
    })();
    await settle([profilesTask, trackerTask, bestTask, calculationsTask]);
    signal.throwIfAborted();
    job.players.sort((a, b) => a.rank - b.rank);
    const players = job.players;
    job.result = {
      id: job.id,
      query: q,
      started_at: job.started_at,
      completed_at: new Date().toISOString(),
      players,
      maps: job.maps,
      issues: job.issues,
      summary: summary(players, job.maps),
      coverage: {
        total_scores: players.reduce((sum, p) => sum + p.bp_count, 0),
        seven_key_scores: grouped.scoreCount,
        non_seven_key_scores: grouped.non7,
        converted_scores: grouped.converted,
        altered_mod_scores: grouped.altered || 0,
        invalid_scores: grouped.invalid,
      },
      sources: {
        rankings:
          "https://osu.ppy.sh/rankings/mania/global/performance?variant=7k",
        tracker: "https://mania-tracker.com/?country=GLOBAL",
        calculator: ENGINE,
        downloads:
          "Official .osu files and Sayo ZIP range requests in parallel; beatmap ID and checksum verified; up to 8 official and 32 mirror downloads, with cooldown and fallback.",
        calculation:
          "100% SS ceiling + realistic 98%/96% benchmarks & exact LN% classification via rosu-pp-js 4.0.1; HT (0.75x), NM (1x), DT/NC (1.5x).",
        bp: "Top 50 osu!mania best performances per player, including stable and lazer scores. Only native 7K maps; standard-mode converts and EZ/HR altered scores are excluded.",
        requests: src.requests - job.start_requests,
        cache_hits: src.hits - job.start_hits,
      },
    };
    this.saveLatest(job.result, true);
    if (
      players.every((p) => p.bp_complete) &&
      !job.issues.some((i) => ["profile", "calculation"].includes(i.stage))
    )
      this.cache.set(job.result_key, job.result);
    job.result_revision = (job.result_revision || 0) + 1;
    job.status = "complete";
    job.progress = 100;
    job.message = job.issues.length
      ? "Complete with source notes."
      : "Search complete.";
    job.completed_at = job.result.completed_at;
  }
}
