import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import fs from "node:fs";
import path from "node:path";
import {
  compactScore,
  detailedManiaScore,
  createAggregation,
  addPlayerScores,
  finishAggregation,
  classifyStyle,
  trackerFields,
  summary,
} from "./domain.mjs";
import { calculateEntry } from "./calculator.mjs";

async function pool(items, concurrency, fn) {
  if (!items.length) return;
  let idx = 0;
  const n = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (idx < items.length) {
        const i = idx++;
        await fn(items[i], i);
      }
    }),
  );
}

// Strict mathematical lower bound on total mode PP produced by `scores` alone
export function lowerBoundModePp(scores) {
  if (!scores.length) return 0;
  const pps = scores
    .map((s) => Number(s.pp ?? s.achieved_pp) || 0)
    .filter((v) => v > 0)
    .sort((a, b) => b - a);
  let weighted = 0;
  for (let i = 0; i < Math.min(100, pps.length); i++) {
    weighted += pps[i] * Math.pow(0.95, i);
  }
  const minBonus = 416.6667 * (1 - Math.pow(0.995, pps.length));
  return weighted + minBonus;
}

// Complete ISO-3166-1 alpha-2 + osu! special region code ('XX') so no territory is ever omitted
const ALL_REGION_CODES = [
  "US","CN","KR","JP","PH","ID","RU","VN","TH","CA","BR","MY","TW","HK","DE","FR","GB","PL","AU","MX",
  "CL","AR","SG","ES","IT","TR","UA","NL","SE","FI","NO","DK","PE","CO","VE","NZ","RO","CZ","HU","AT",
  "CH","BE","PT","GR","IL","IN","PK","BD","KZ","BY","LT","LV","EE","SK","SI","HR","RS","BG","IE","ZA",
  "EG","SA","AE","QA","KW","MA","DZ","TN","MO","MN","KH","LA","MM","NP","LK","BN","UY","PY","BO","EC",
  "CR","PA","DO","PR","GT","SV","HN","NI","CU","JM","TT","IS","LU","MT","CY","GE","AM","AZ","UZ","KG",
  "TJ","TM","MD","AL","MK","BA","ME","XK","AD","MC","LI","SM","VA","FO","GL","IM","JE","GG","GI","BM",
  "KY","VG","VI","AW","CW","SX","BQ","GP","MQ","GF","RE","YT","NC","PF","WF","PM","BL","MF","TF","AQ",
  "AF","IQ","IR","SY","JO","LB","YE","OM","BH","PS","NG","KE","GH","ET","TZ","UG","CM","CI","SN","ZW",
  "ZM","MZ","AO","NA","BW","MU","SC","MG","RW","SD","LY","ML","BF","NE","TD","SO","DJ","ER","KM","CV",
  "ST","GW","GN","SL","LR","TG","BJ","GA","CG","CD","CF","GQ","SS","BI","MW","LS","SZ","GM","MR","EH",
  "FJ","PG","SB","VU","WS","TO","KI","FM","MH","PW","NR","TV","CK","NU","TK","AS","GU","MP","UM","IO",
  "SH","FK","GS","PN","TC","MS","AI","AG","DM","GD","KN","LC","VC","BB","BS","BZ","GY","SR","HT","XX",
];

export function isQualifiedActiveMania(p, nowMs = Date.now()) {
  const pp = Number(p.pp) || 0;
  if (pp < 80) return false;
  if (p.is_active === false || p.is_active === 0) return false;
  if (p.last_visit) {
    const visited = Date.parse(p.last_visit);
    if (Number.isFinite(visited) && nowMs - visited > 90 * 86400 * 1000) {
      return false;
    }
  }
  const playCount = Number(p.play_count) || 0;
  if (playCount < 40) return false;
  const grades = (Number(p.ss) || 0) + (Number(p.s) || 0) + (Number(p.a) || 0);
  const minGrades = pp >= 2000 ? 20 : 12;
  return grades >= minGrades;
}

export const isQualifiedActive7k = isQualifiedActiveMania;

export class GlobalIndex {
  constructor(dataDir, sources, cache, { autoStart = false } = {}) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, "global-index.sqlite");
    this.db = new DatabaseSync(this.dbPath);
    this.sources = sources;
    this.cache = cache;
    this.catalog = new Map(); // beatmap_id -> entry (key_count = 4 | 7)
    this.running = false;
    this.controller = null;
    this.state = {
      enabled: !!sources?.auth,
      phase: "idle",
      phase_label: "待机",
      started_at: null,
      last_cycle_at: null,
      current_detail: "",
      countries_done: 0,
      countries_total: 0,
      catalog_sets_scanned: 0,
      modes: {
        7: {
          catalog_maps: 0,
          catalog_calculated: 0,
          discovered_players: 0,
          qualified_players: 0,
          bp_synced_players: 0,
          bp_exact_players: 0,
          dual_key_pending: 0,
          dual_key_recovered: 0,
          tracker_synced_players: 0,
        },
        4: {
          catalog_maps: 0,
          catalog_calculated: 0,
          discovered_players: 0,
          qualified_players: 0,
          bp_synced_players: 0,
          bp_exact_players: 0,
          dual_key_pending: 0,
          dual_key_recovered: 0,
          tracker_synced_players: 0,
        },
      },
      last_error: null,
    };
    this._inTx = false;
    this.throughput = {
      bp_per_sec: 0,
      tracker_per_sec: 0,
      calc_per_sec: 0,
    };
    this.initSchema();
    this.loadCatalogIntoMemory();
    this.refreshCounters();
    this.startTimer = null;
    if (autoStart && this.sources?.auth) {
      this.startTimer = setTimeout(() => this.start(), 50);
    }
  }

  inTx(fn) {
    if (this._inTx) return fn();
    this.db.exec("BEGIN");
    this._inTx = true;
    try {
      const res = fn();
      this.db.exec("COMMIT");
      return res;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    } finally {
      this._inTx = false;
    }
  }

  initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -65536;
      PRAGMA mmap_size = 268435456;

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS catalog_mania (
        beatmap_id INTEGER PRIMARY KEY,
        key_count INTEGER NOT NULL,
        beatmapset_id INTEGER NOT NULL,
        checksum TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        artist TEXT NOT NULL,
        title TEXT NOT NULL,
        creator TEXT NOT NULL,
        difficulty TEXT NOT NULL,
        bpm REAL NOT NULL DEFAULT 0,
        length INTEGER NOT NULL DEFAULT 0,
        od REAL,
        base_stars REAL,
        note_count INTEGER,
        ln_count INTEGER,
        ln_ratio REAL,
        nm_stars REAL,
        nm_pp_max REAL,
        dt_stars REAL,
        dt_pp_max REAL,
        ht_stars REAL,
        ht_pp_max REAL,
        upper_bound_pp REAL NOT NULL DEFAULT 99999,
        calc_json TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_catalog_keys ON catalog_mania(key_count);

      CREATE TABLE IF NOT EXISTS players_mania (
        id INTEGER NOT NULL,
        key_count INTEGER NOT NULL,
        username TEXT NOT NULL,
        country TEXT NOT NULL DEFAULT '',
        country_name TEXT NOT NULL DEFAULT '',
        avatar TEXT NOT NULL DEFAULT '',
        global_rank INTEGER,
        country_rank INTEGER,
        pp REAL NOT NULL DEFAULT 0,
        accuracy REAL,
        ranked_score INTEGER NOT NULL DEFAULT 0,
        play_count INTEGER NOT NULL DEFAULT 0,
        ss INTEGER NOT NULL DEFAULT 0,
        s INTEGER NOT NULL DEFAULT 0,
        a INTEGER NOT NULL DEFAULT 0,
        last_visit TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        qualified INTEGER NOT NULL DEFAULT 0,
        bp_synced_at INTEGER NOT NULL DEFAULT 0,
        bp_tier TEXT NOT NULL DEFAULT 'none',
        bp_truncated INTEGER NOT NULL DEFAULT 0,
        needs_bp_sync INTEGER NOT NULL DEFAULT 1,
        tracker_json TEXT,
        tracker_synced_at INTEGER NOT NULL DEFAULT 0,
        needs_tracker_sync INTEGER NOT NULL DEFAULT 1,
        playcounts_json TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (id, key_count)
      );

      CREATE INDEX IF NOT EXISTS idx_players_m_pp ON players_mania(key_count, qualified, pp);
      CREATE INDEX IF NOT EXISTS idx_players_m_rank ON players_mania(key_count, global_rank);
      CREATE INDEX IF NOT EXISTS idx_players_m_sync ON players_mania(needs_bp_sync, bp_truncated, qualified, key_count);
      CREATE INDEX IF NOT EXISTS idx_players_m_tracker ON players_mania(needs_tracker_sync, qualified, id);

      CREATE TABLE IF NOT EXISTS player_scores_mania (
        user_id INTEGER NOT NULL,
        key_count INTEGER NOT NULL,
        beatmap_id INTEGER NOT NULL,
        mod TEXT NOT NULL,
        pp REAL,
        acc REAL,
        bp_rank INTEGER,
        nf_low INTEGER NOT NULL DEFAULT 0,
        client TEXT,
        source TEXT,
        PRIMARY KEY (user_id, key_count, beatmap_id, mod)
      );
      CREATE INDEX IF NOT EXISTS idx_scores_m_map ON player_scores_mania(key_count, beatmap_id, mod);
    `);

    this.stmts = {
      getMeta: this.db.prepare("SELECT value FROM meta WHERE key = ?"),
      setMeta: this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)"),
      upsertCatalog: this.db.prepare(`
        INSERT INTO catalog_mania (
          beatmap_id, key_count, beatmapset_id, checksum, status, artist, title, creator, difficulty,
          bpm, length, od, base_stars, note_count, ln_count, ln_ratio,
          nm_stars, nm_pp_max, dt_stars, dt_pp_max, ht_stars, ht_pp_max, upper_bound_pp, calc_json, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?,
          (SELECT nm_stars FROM catalog_mania WHERE beatmap_id = ?),
          (SELECT nm_pp_max FROM catalog_mania WHERE beatmap_id = ?),
          (SELECT dt_stars FROM catalog_mania WHERE beatmap_id = ?),
          (SELECT dt_pp_max FROM catalog_mania WHERE beatmap_id = ?),
          (SELECT ht_stars FROM catalog_mania WHERE beatmap_id = ?),
          (SELECT ht_pp_max FROM catalog_mania WHERE beatmap_id = ?),
          COALESCE((SELECT upper_bound_pp FROM catalog_mania WHERE beatmap_id = ?), 99999),
          (SELECT calc_json FROM catalog_mania WHERE beatmap_id = ?),
          ?
        )
        ON CONFLICT(beatmap_id) DO UPDATE SET
          key_count = excluded.key_count,
          beatmapset_id = excluded.beatmapset_id,
          checksum = CASE WHEN excluded.checksum != '' THEN excluded.checksum ELSE catalog_mania.checksum END,
          status = excluded.status,
          artist = excluded.artist,
          title = excluded.title,
          creator = excluded.creator,
          difficulty = excluded.difficulty,
          bpm = excluded.bpm,
          length = excluded.length,
          od = COALESCE(excluded.od, catalog_mania.od),
          base_stars = COALESCE(excluded.base_stars, catalog_mania.base_stars),
          note_count = COALESCE(excluded.note_count, catalog_mania.note_count),
          ln_count = COALESCE(excluded.ln_count, catalog_mania.ln_count),
          ln_ratio = COALESCE(excluded.ln_ratio, catalog_mania.ln_ratio),
          updated_at = excluded.updated_at
      `),
      updateCatalogCalc: this.db.prepare(`
        UPDATE catalog_mania
        SET ln_count = COALESCE(?, ln_count),
            note_count = COALESCE(?, note_count),
            ln_ratio = COALESCE(?, ln_ratio),
            od = COALESCE(?, od),
            nm_stars = ?, nm_pp_max = ?,
            dt_stars = ?, dt_pp_max = ?,
            ht_stars = ?, ht_pp_max = ?,
            upper_bound_pp = ?,
            calc_json = ?,
            updated_at = ?
        WHERE beatmap_id = ?
      `),
      getPlayer: this.db.prepare("SELECT * FROM players_mania WHERE id = ? AND key_count = ?"),
      upsertPlayer: this.db.prepare(`
        INSERT INTO players_mania (
          id, key_count, username, country, country_name, avatar, global_rank, country_rank,
          pp, accuracy, ranked_score, play_count, ss, s, a, last_visit, is_active,
          qualified, needs_bp_sync, needs_tracker_sync, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id, key_count) DO UPDATE SET
          username = excluded.username,
          country = CASE WHEN excluded.country != '' THEN excluded.country ELSE players_mania.country END,
          country_name = CASE WHEN excluded.country_name != '' THEN excluded.country_name ELSE players_mania.country_name END,
          avatar = CASE WHEN excluded.avatar != '' THEN excluded.avatar ELSE players_mania.avatar END,
          global_rank = COALESCE(excluded.global_rank, players_mania.global_rank),
          country_rank = COALESCE(excluded.country_rank, players_mania.country_rank),
          pp = excluded.pp,
          accuracy = COALESCE(excluded.accuracy, players_mania.accuracy),
          ranked_score = CASE WHEN excluded.ranked_score > 0 THEN excluded.ranked_score ELSE players_mania.ranked_score END,
          play_count = CASE WHEN excluded.play_count > 0 THEN excluded.play_count ELSE players_mania.play_count END,
          ss = excluded.ss,
          s = excluded.s,
          a = excluded.a,
          last_visit = COALESCE(excluded.last_visit, players_mania.last_visit),
          is_active = excluded.is_active,
          qualified = excluded.qualified,
          needs_bp_sync = CASE WHEN excluded.needs_bp_sync = 1 THEN 1 ELSE players_mania.needs_bp_sync END,
          needs_tracker_sync = CASE WHEN excluded.needs_tracker_sync = 1 THEN 1 ELSE players_mania.needs_tracker_sync END,
          updated_at = excluded.updated_at
      `),
      markPlayerBpSynced: this.db.prepare(`
        UPDATE players_mania
        SET bp_synced_at = ?, bp_tier = ?, bp_truncated = ?, needs_bp_sync = ?, playcounts_json = COALESCE(?, playcounts_json)
        WHERE id = ? AND key_count = ?
      `),
      markPlayerTrackerSynced: this.db.prepare(`
        UPDATE players_mania
        SET tracker_json = ?, tracker_synced_at = ?, needs_tracker_sync = 0
        WHERE id = ? AND key_count = ?
      `),
      deletePlayerScores: this.db.prepare(
        "DELETE FROM player_scores_mania WHERE user_id = ? AND key_count = ?",
      ),
      insertPlayerScore: this.db.prepare(`
        INSERT OR REPLACE INTO player_scores_mania (
          user_id, key_count, beatmap_id, mod, pp, acc, bp_rank, nf_low, client, source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
    };
  }

  meta(key) {
    return this.stmts.getMeta.get(key)?.value ?? null;
  }
  setMeta(key, value) {
    this.stmts.setMeta.run(key, String(value));
  }

  loadCatalogIntoMemory() {
    this.catalog.clear();
    const rows = this.db.prepare("SELECT * FROM catalog_mania").all();
    for (const row of rows) {
      this.catalog.set(row.beatmap_id, { ...row, calc: null });
    }
  }

  refreshCounters() {
    for (const k of [7, 4]) {
      const cCount = this.db
        .prepare(
          "SELECT COUNT(*) AS total, SUM(CASE WHEN calc_json IS NOT NULL THEN 1 ELSE 0 END) AS calc FROM catalog_mania WHERE key_count = ?",
        )
        .get(k);
      const pCount = this.db
        .prepare(`
          SELECT
            COUNT(*) AS discovered,
            SUM(CASE WHEN qualified = 1 THEN 1 ELSE 0 END) AS qualified,
            SUM(CASE WHEN qualified = 1 AND bp_tier != 'none' THEN 1 ELSE 0 END) AS bp_synced,
            SUM(CASE WHEN qualified = 1 AND bp_tier IN ('exact', 'exact_recovered') THEN 1 ELSE 0 END) AS bp_exact,
            SUM(CASE WHEN qualified = 1 AND bp_truncated = 1 AND needs_bp_sync = 1 THEN 1 ELSE 0 END) AS dual_pending,
            SUM(CASE WHEN bp_tier = 'exact_recovered' THEN 1 ELSE 0 END) AS dual_recovered,
            SUM(CASE WHEN qualified = 1 AND tracker_synced_at > 0 THEN 1 ELSE 0 END) AS tracker_synced
          FROM players_mania
          WHERE key_count = ?
        `)
        .get(k);
      const m = this.state.modes[k];
      m.catalog_maps = cCount?.total || 0;
      m.catalog_calculated = cCount?.calc || 0;
      m.discovered_players = pCount?.discovered || 0;
      m.qualified_players = pCount?.qualified || 0;
      m.bp_synced_players = pCount?.bp_synced || 0;
      m.bp_exact_players = pCount?.bp_exact || 0;
      m.dual_key_pending = pCount?.dual_pending || 0;
      m.dual_key_recovered = pCount?.dual_recovered || 0;
      m.tracker_synced_players = pCount?.tracker_synced || 0;
      m.coverage_percent =
        m.qualified_players > 0
          ? Number(((m.bp_exact_players / m.qualified_players) * 100).toFixed(1))
          : 0;
      m.provisional_percent =
        m.qualified_players > 0
          ? Number(((m.bp_synced_players / m.qualified_players) * 100).toFixed(1))
          : 0;
    }
  }

  status() {
    this.refreshCounters();
    return {
      ...this.state,
      throughput: { ...this.throughput },
      running: this.running,
      catalog_synced_at: Number(this.meta("catalog_full_synced_at")) || null,
      countries_7k_synced_at: Number(this.meta("countries_7_synced_at")) || null,
      countries_4k_synced_at: Number(this.meta("countries_4_synced_at")) || null,
    };
  }

  async yieldToForeground(signal) {
    while ((this.sources?.foregroundActive || 0) > 0) {
      signal?.throwIfAborted();
      await delay(400, undefined, { signal });
    }
  }

  putCatalogRow(b, s) {
    const status = String(
      b.status || ({ 1: "ranked", 2: "approved" }[b.approved] || ""),
    ).toLowerCase();
    if (!["ranked", "approved"].includes(status)) return false;
    const modeInt = Number(
      b.mode_int ?? b.playmode ?? (b.mode === "mania" ? 3 : -1),
    );
    const cs = Math.round(Number(b.cs ?? b.diff_size ?? 0));
    if (modeInt !== 3 || b.convert === true || (cs !== 7 && cs !== 4))
      return false;

    const bid = Number(b.id ?? b.beatmap_id);
    const sid = Number(b.beatmapset_id ?? s?.id ?? s?.beatmapset_id);
    if (!bid || !sid) return false;

    const circles = Number(b.count_circles ?? b.count_normal);
    const sliders = Number(b.count_sliders);
    const hasCounts =
      Number.isFinite(circles) &&
      Number.isFinite(sliders) &&
      circles + sliders > 0;
    const noteCount = hasCounts ? circles + sliders : null;
    const lnCount = hasCounts ? sliders : null;
    const lnRatio = hasCounts ? sliders / noteCount : null;
    const now = Date.now();

    this.stmts.upsertCatalog.run(
      bid,
      cs,
      sid,
      b.checksum || "",
      status,
      s?.artist || "Unknown",
      s?.title || `Beatmap #${bid}`,
      s?.creator || "",
      b.version || `${cs}K`,
      Number(b.bpm) || 0,
      Number(b.total_length) || 0,
      Number.isFinite(Number(b.accuracy ?? b.diff_overall))
        ? Number(b.accuracy ?? b.diff_overall)
        : null,
      Number.isFinite(Number(b.difficulty_rating ?? b.difficultyrating))
        ? Number(b.difficulty_rating ?? b.difficultyrating)
        : null,
      noteCount,
      lnCount,
      lnRatio,
      bid,
      bid,
      bid,
      bid,
      bid,
      bid,
      bid,
      bid,
      now,
    );
    const existing = this.catalog.get(bid);
    this.catalog.set(bid, {
      ...(existing || { upper_bound_pp: 99999, calc: null }),
      beatmap_id: bid,
      key_count: cs,
      beatmapset_id: sid,
      checksum: b.checksum || existing?.checksum || "",
      status,
      artist: s?.artist || existing?.artist || "Unknown",
      title: s?.title || existing?.title || `Beatmap #${bid}`,
      creator: s?.creator || existing?.creator || "",
      difficulty: b.version || existing?.difficulty || `${cs}K`,
      bpm: Number(b.bpm) || existing?.bpm || 0,
      length: Number(b.total_length) || existing?.length || 0,
      od: Number.isFinite(Number(b.accuracy ?? b.diff_overall))
        ? Number(b.accuracy ?? b.diff_overall)
        : existing?.od ?? null,
      base_stars: Number.isFinite(
        Number(b.difficulty_rating ?? b.difficultyrating),
      )
        ? Number(b.difficulty_rating ?? b.difficultyrating)
        : existing?.base_stars ?? null,
      note_count: noteCount ?? existing?.note_count ?? null,
      ln_count: lnCount ?? existing?.ln_count ?? null,
      ln_ratio: lnRatio ?? existing?.ln_ratio ?? null,
    });
    return true;
  }

  seedCatalogFromSnapshot() {
    if (this.meta("snapshot_catalog_4k7k_seeded") === "1") return;
    const snap = this.sources?.snapshot;
    if (!snap?.open()) return;
    let added = 0;
    this.inTx(() => {
      for (const row of snap.db.prepare("SELECT data FROM beatmaps").iterate()) {
        const b = JSON.parse(row.data);
        const cs = Math.round(Number(b.diff_size));
        if (
          b.playmode === 3 &&
          (cs === 7 || cs === 4) &&
          (b.approved === 1 || b.approved === 2)
        ) {
          const sRow = snap.set.get(b.beatmapset_id);
          const s = sRow ? JSON.parse(sRow.data) : null;
          if (this.putCatalogRow(b, s)) added++;
        }
      }
    });
    this.setMeta("snapshot_catalog_4k7k_seeded", "1");
    this.refreshCounters();
    return added;
  }

  async syncCatalogFromApi(signal) {
    if (!this.sources?.auth) return;
    const lastFull = Number(this.meta("catalog_full_synced_at")) || 0;
    const incremental = lastFull > 0 && Date.now() - lastFull < 7 * 86400 * 1000;
    const lastIncremental = Number(this.meta("catalog_inc_synced_at")) || 0;
    if (incremental && Date.now() - lastIncremental < 12 * 3600 * 1000) return;

    this.state.phase = "catalog";
    this.state.phase_label = "1/4 同步全服 4K + 7K Ranked/Approved 谱面字典";
    let cursor = incremental ? null : this.meta("catalog_cursor") || null;
    let pages = 0;
    let unchangedStreak = 0;

    while (true) {
      signal?.throwIfAborted();
      await this.yieldToForeground(signal);
      const qs = new URLSearchParams({ m: "3" });
      if (cursor) qs.set("cursor_string", cursor);
      const data = await this.sources.request(
        `https://osu.ppy.sh/api/v2/beatmapsets/search?${qs}`,
        { signal },
      );
      const sets = Array.isArray(data?.beatmapsets) ? data.beatmapsets : [];
      if (!sets.length) break;

      let newOrUpdatedInPage = 0;
      this.inTx(() => {
        for (const s of sets) {
          for (const b of s.beatmaps || []) {
            const existed = this.catalog.get(Number(b.id));
            const ok = this.putCatalogRow(b, s);
            if (ok && (!existed || existed.checksum !== (b.checksum || ""))) {
              newOrUpdatedInPage++;
            }
          }
        }
      });

      pages++;
      this.state.catalog_sets_scanned += sets.length;
      this.state.current_detail = `已扫描 ${this.state.catalog_sets_scanned} 套 Mania 谱面集 · 收录 ${this.catalog.size} 张 4K/7K 图`;
      cursor = data.cursor_string || null;
      if (!incremental && cursor) this.setMeta("catalog_cursor", cursor);

      if (incremental) {
        if (newOrUpdatedInPage === 0) unchangedStreak++;
        else unchangedStreak = 0;
        if (unchangedStreak >= 3) break;
      }
      if (!cursor || sets.length < 50 || pages > 300) break;
    }

    if (!incremental) {
      this.setMeta("catalog_full_synced_at", Date.now());
      this.setMeta("catalog_cursor", "");
    }
    this.setMeta("catalog_inc_synced_at", Date.now());
    this.refreshCounters();
  }

  async precalculateCatalogBounds(signal, limit = Infinity, { quiet = false } = {}) {
    // Cluster by beatmapset_id so SayoBot Range-ZIP directory cache hits 100% across difficulties,
    // while prioritizing higher base_stars first and interleaving 7K sets with 4K sets!
    const sets7 = new Map();
    const sets4 = new Map();
    for (const c of this.catalog.values()) {
      if (c.calc || c.calc_json) continue;
      const target = c.key_count === 7 ? sets7 : sets4;
      let grp = target.get(c.beatmapset_id);
      if (!grp) {
        grp = { maxStars: 0, items: [] };
        target.set(c.beatmapset_id, grp);
      }
      grp.items.push(c);
      if ((c.base_stars || 0) > grp.maxStars) grp.maxStars = c.base_stars || 0;
    }
    const list7 = [...sets7.values()].sort((a, b) => b.maxStars - a.maxStars);
    const list4 = [...sets4.values()].sort((a, b) => b.maxStars - a.maxStars);
    const interleaved = [];
    const maxSets = Math.max(list7.length, list4.length);
    for (let i = 0; i < maxSets && interleaved.length < limit; i++) {
      if (i < list7.length) {
        for (const item of list7[i].items) {
          if (interleaved.length < limit) interleaved.push(item);
        }
      }
      if (i < list4.length) {
        for (const item of list4[i].items) {
          if (interleaved.length < limit) interleaved.push(item);
        }
      }
    }
    if (!interleaved.length) return;

    if (!quiet) {
      this.state.phase = "catalog_calc";
      this.state.phase_label = "1/4 24路并发预计算 4K/7K 谱面 DT/NM 理论极限与键型";
    }
    let done = 0;
    const t0 = Date.now();
    await pool(interleaved, 24, async (item) => {
      signal?.throwIfAborted();
      await this.yieldToForeground(signal);
      const k = item.key_count;
      try {
        const nm = await calculateEntry(
          { ...item, mod: "NM" },
          this.sources,
          signal,
          k,
        );
        const dt = await calculateEntry(
          { ...item, mod: "DT" },
          this.sources,
          signal,
          k,
        );
        const ht = await calculateEntry(
          { ...item, mod: "HT" },
          this.sources,
          signal,
          k,
        );
        const upperBound = Math.max(nm.pp_max || 0, dt.pp_max || 0) * 1.02;
        const calc = { NM: nm, DT: dt, HT: ht };
        const calcJson = JSON.stringify(calc);
        const now = Date.now();
        this.stmts.updateCatalogCalc.run(
          nm.ln_count,
          nm.note_count,
          nm.ln_ratio,
          nm.od,
          nm.stars,
          nm.pp_max,
          dt.stars,
          dt.pp_max,
          ht.stars,
          ht.pp_max,
          upperBound,
          calcJson,
          now,
          item.beatmap_id,
        );
        Object.assign(item, {
          ln_count: nm.ln_count,
          note_count: nm.note_count,
          ln_ratio: nm.ln_ratio,
          od: nm.od,
          nm_stars: nm.stars,
          nm_pp_max: nm.pp_max,
          dt_stars: dt.stars,
          dt_pp_max: dt.pp_max,
          ht_stars: ht.stars,
          ht_pp_max: ht.pp_max,
          upper_bound_pp: upperBound,
          calc,
          calc_json: calcJson,
        });
      } catch {
        // Keep upper_bound_pp = 99999 so pruning never drops uncalculated maps
      }
      done++;
      const elapsedSec = Math.max(0.5, (Date.now() - t0) / 1000);
      this.throughput.calc_per_sec = Number((done / elapsedSec).toFixed(1));
      if (!quiet && done % 40 === 0) {
        this.state.current_detail = `24路 WASM 谱面预计算 ${done} / ${interleaved.length} (${this.throughput.calc_per_sec} 张/秒)`;
      }
    });
    this.refreshCounters();
  }

  upsertRankingStatRow(stats, keyCount, fallbackCountry = "", rankOverride = null) {
    const u = stats?.user;
    if (!u?.id || !Number.isFinite(stats?.pp)) return false;
    const id = Number(u.id);
    const pp = Number(stats.pp);
    const accuracy = Number.isFinite(stats.hit_accuracy)
      ? stats.hit_accuracy
      : Number.isFinite(stats.accuracy)
        ? stats.accuracy <= 1
          ? stats.accuracy * 100
          : stats.accuracy
        : null;
    const rankedScore = Number(stats.ranked_score) || 0;
    const playCount = Number(stats.play_count) || 0;
    const ss = (stats.grade_counts?.ss || 0) + (stats.grade_counts?.ssh || 0);
    const s = (stats.grade_counts?.s || 0) + (stats.grade_counts?.sh || 0);
    const a = stats.grade_counts?.a || 0;
    const globalRank = Number.isFinite(stats.global_rank)
      ? stats.global_rank
      : rankOverride;
    const countryRank = Number.isFinite(stats.country_rank)
      ? stats.country_rank
      : null;
    const isActive = u.is_active !== false && stats.is_ranked !== false ? 1 : 0;
    const lastVisit = u.last_visit || null;

    const qualified = isQualifiedActiveMania({
      pp,
      is_active: isActive === 1,
      last_visit: lastVisit,
      play_count: playCount,
      ss,
      s,
      a,
    })
      ? 1
      : 0;
    const existing = this.stmts.getPlayer.get(id, keyCount);

    let changed = !existing;
    if (existing) {
      if (
        (playCount > 0 && playCount !== existing.play_count) ||
        Math.abs(pp - existing.pp) >= 0.005 ||
        (accuracy != null &&
          existing.accuracy != null &&
          Math.abs(accuracy - existing.accuracy) >= 0.00005) ||
        (rankedScore > 0 && rankedScore !== existing.ranked_score) ||
        ss + s + a !== existing.ss + existing.s + existing.a
      ) {
        changed = true;
      }
    }

    const shouldSync =
      qualified === 1 || (globalRank != null && globalRank <= 10000);
    const needsBp =
      shouldSync &&
      (changed ||
        existing?.bp_tier === "none" ||
        existing?.bp_tier === "provisional")
        ? 1
        : 0;
    const needsTracker =
      shouldSync && (changed || !existing?.tracker_synced_at) ? 1 : 0;

    this.stmts.upsertPlayer.run(
      id,
      keyCount,
      u.username || `User ${id}`,
      u.country_code || fallbackCountry || "",
      u.country?.name || "",
      u.avatar_url || `https://a.ppy.sh/${id}`,
      globalRank,
      countryRank,
      pp,
      accuracy,
      rankedScore,
      playCount,
      ss,
      s,
      a,
      lastVisit,
      isActive,
      qualified,
      needsBp,
      needsTracker,
      Date.now(),
    );
    return changed;
  }

  async fetchRankingPageApi(keyCount, page, country, signal) {
    await this.yieldToForeground(signal);
    const qs = new URLSearchParams({
      variant: `${keyCount}k`,
      "cursor[page]": String(page),
    });
    if (country) qs.set("country", country);
    const data = await this.sources.request(
      `https://osu.ppy.sh/api/v2/rankings/mania/performance?${qs}`,
      { signal },
    );
    return Array.isArray(data?.ranking) ? data.ranking : [];
  }

  async sweepGlobalTop10k(keyCount, signal) {
    if (!this.sources?.auth) return;
    const metaKey = `global_${keyCount}k_top10k_synced_at`;
    const last = Number(this.meta(metaKey)) || 0;
    if (Date.now() - last < 3 * 3600 * 1000) return;

    this.state.phase = `global_${keyCount}k_top10k`;
    this.state.phase_label = `2/4 并发扫描全球 ${keyCount}K 前 10,000 名实时目录指纹`;
    let prevTailPp = Infinity;
    const retried = new Set();

    for (let basePage = 1; basePage <= 200; basePage += 4) {
      signal?.throwIfAborted();
      const pageNums = [0, 1, 2, 3]
        .map((d) => basePage + d)
        .filter((p) => p <= 200);
      const batchPages = await Promise.all(
        pageNums.map(async (p) => ({
          page: p,
          rows: await this.fetchRankingPageApi(keyCount, p, null, signal),
        })),
      );

      let reachedEnd = false;
      for (const { page, rows } of batchPages) {
        if (!rows.length) {
          reachedEnd = true;
          break;
        }
        if (
          page > 1 &&
          rows[0]?.pp > prevTailPp + 0.01 &&
          !retried.has(page - 1)
        ) {
          retried.add(page - 1);
          const backRows = await this.fetchRankingPageApi(
            keyCount,
            page - 1,
            null,
            signal,
          );
          this.inTx(() => {
            backRows.forEach((r, idx) =>
              this.upsertRankingStatRow(
                r,
                keyCount,
                "",
                (page - 2) * 50 + idx + 1,
              ),
            );
          });
        }
        this.inTx(() => {
          rows.forEach((r, idx) =>
            this.upsertRankingStatRow(r, keyCount, "", (page - 1) * 50 + idx + 1),
          );
        });
        prevTailPp = rows.at(-1)?.pp ?? prevTailPp;
        this.state.current_detail = `全球 ${keyCount}K 前1万: 第 ${page}/200 页 (${Math.round(prevTailPp)} pp)`;
        if (rows.length < 50) {
          reachedEnd = true;
          break;
        }
      }
      if (reachedEnd) break;
    }

    this.setMeta(metaKey, Date.now());
    this.refreshCounters();
  }

  async fetchAllCountryCodes(signal) {
    const ordered = [];
    const seen = new Set();
    for (let page = 1; page <= 8; page++) {
      try {
        await this.yieldToForeground(signal);
        const data = await this.sources.request(
          `https://osu.ppy.sh/api/v2/rankings/mania/country?cursor[page]=${page}`,
          { signal },
        );
        const list = Array.isArray(data?.ranking) ? data.ranking : [];
        for (const item of list) {
          const code = String(item.code || "").toUpperCase();
          if (code && !seen.has(code)) {
            seen.add(code);
            ordered.push(code);
          }
        }
        if (list.length < 50) break;
      } catch {
        break;
      }
    }
    if (ordered.length >= 180) {
      if (!seen.has("XX")) ordered.push("XX");
      return ordered;
    }
    for (const code of ALL_REGION_CODES) {
      if (!seen.has(code)) {
        seen.add(code);
        ordered.push(code);
      }
    }
    return ordered;
  }

  async sweepAllCountries(keyCount, signal) {
    if (!this.sources?.auth) return;
    const syncKey = `countries_${keyCount}_synced_at`;
    const resumeKey = `countries_${keyCount}_resume_code`;
    const doneSetKey = `countries_${keyCount}_done_set`;
    const last = Number(this.meta(syncKey)) || 0;
    if (Date.now() - last < 20 * 3600 * 1000) return;

    const codes = await this.fetchAllCountryCodes(signal);
    this.state.phase = `countries_${keyCount}k`;
    this.state.phase_label = `2/4 5路并发穿透全球 ${codes.length} 活跃地区分榜发现 ${keyCount}K 玩家`;
    this.state.countries_total = codes.length;

    let doneSet = new Set();
    try {
      const saved = JSON.parse(this.meta(doneSetKey) || "[]");
      if (Array.isArray(saved)) doneSet = new Set(saved);
    } catch {}
    const legacyResume = this.meta(resumeKey) || "";
    if (legacyResume && !doneSet.size) {
      const idx = codes.indexOf(legacyResume);
      if (idx > 0) {
        for (let i = 0; i < idx; i++) doneSet.add(codes[i]);
      }
    }

    const remaining = codes.filter((c) => !doneSet.has(c));
    this.state.countries_done = doneSet.size;

    await pool(remaining, 5, async (country) => {
      signal?.throwIfAborted();
      let prevTailPp = Infinity;
      const retried = new Set();
      for (let page = 1; page <= 200; page++) {
        signal?.throwIfAborted();
        let rows;
        try {
          rows = await this.fetchRankingPageApi(keyCount, page, country, signal);
        } catch (err) {
          if (err?.status === 404 || err?.status === 422) break;
          throw err;
        }
        if (!rows.length) break;

        if (
          page > 1 &&
          rows[0]?.pp > prevTailPp + 0.01 &&
          !retried.has(page - 1)
        ) {
          retried.add(page - 1);
          const backRows = await this.fetchRankingPageApi(
            keyCount,
            page - 1,
            country,
            signal,
          ).catch(() => []);
          if (backRows.length) {
            this.inTx(() => {
              for (const r of backRows)
                if ((r?.pp ?? 0) >= 64)
                  this.upsertRankingStatRow(r, keyCount, country);
            });
          }
        }

        this.inTx(() => {
          for (const r of rows) {
            if ((r?.pp ?? 0) >= 64)
              this.upsertRankingStatRow(r, keyCount, country);
          }
        });

        const tailPp = rows.at(-1)?.pp ?? 0;
        prevTailPp = tailPp;
        const parallelNote = [
          this.throughput.bp_per_sec > 0 ? `BP ${this.throughput.bp_per_sec}人/秒` : "",
          this.throughput.tracker_per_sec > 0 ? `段位 ${this.throughput.tracker_per_sec}人/秒` : "",
        ].filter(Boolean).join(" · ");
        this.state.current_detail = `${keyCount}K 5路地区扫描: ${country} (${doneSet.size + 1}/${codes.length}) P${page} (${Math.round(tailPp)}pp)${parallelNote ? ` | 并发入库: ${parallelNote}` : ""}`;
        if (rows.length < 50 || tailPp < 80) break;
      }

      doneSet.add(country);
      this.state.countries_done = doneSet.size;
      this.setMeta(doneSetKey, JSON.stringify([...doneSet]));
      if (doneSet.size % 8 === 0) this.refreshCounters();
    });

    this.state.countries_done = codes.length;
    this.setMeta(resumeKey, "");
    this.setMeta(doneSetKey, "[]");
    this.setMeta(syncKey, Date.now());
    this.refreshCounters();
  }

  async bootstrapFromLocalCaches(signal) {
    const since = Number(this.meta("bootstrap_cursor_updated_at")) || 0;
    const players = this.db
      .prepare(`
        SELECT id, key_count, bp_tier, tracker_synced_at, global_rank, updated_at
        FROM players_mania
        WHERE updated_at > ? AND (bp_tier = 'none' OR tracker_synced_at = 0)
        ORDER BY updated_at ASC
      `)
      .all(since);
    if (!players.length) return;

    this.state.phase = "bootstrap";
    this.state.phase_label = "3/4 热迁移本地已有缓存与官方万人快照 (4K + 7K)";
    const now = Date.now();

    for (let offset = 0; offset < players.length; offset += 400) {
      signal?.throwIfAborted();
      const chunk = players.slice(offset, offset + 400);
      let maxUpdated = since;
      this.inTx(() => {
        for (const {
          id,
          key_count: k,
          bp_tier: bpTier,
          tracker_synced_at: trSynced,
          global_rank: gRank,
          updated_at: updAt,
        } of chunk) {
          if (updAt > maxUpdated) maxUpdated = updAt;

          // 1. Tracker cache (only if not yet synced)
          if (!trSynced) {
            const rawTr = this.cache?.get?.(`tracker-raw-v1:${id}`, Infinity);
            if (rawTr) {
              const tf = trackerFields(rawTr, k);
              if (tf.regular || tf.ln) {
                this.stmts.markPlayerTrackerSynced.run(
                  JSON.stringify(tf),
                  now - 86400000,
                  id,
                  k,
                );
              }
            } else if (k === 7) {
              const tr7 = this.cache?.get?.(`tracker-v1:${id}`, Infinity);
              if (tr7 && (tr7.regular || tr7.ln)) {
                this.stmts.markPlayerTrackerSynced.run(
                  JSON.stringify(tr7),
                  now - 86400000,
                  id,
                  7,
                );
              }
            }
          }

          // 2. BP cache / snapshot (ONLY when bp_tier === 'none' — never downgrade exact/provisional!)
          if (bpTier !== "none") continue;

          const v3Key = k === 4 ? `best-top50-4k-v3:${id}` : `best-top50-v3:${id}`;
          const v3 = this.cache?.get?.(v3Key, Infinity);
          if (v3?.bp_complete && Array.isArray(v3.scores)) {
            this.saveCompactScoresForPlayer(id, k, v3.scores, "exact", 0, 0);
            continue;
          }
          if (k === 7) {
            const v2 = this.cache?.get?.(`best-top50-v2:${id}`, Infinity);
            if (v2?.bp_complete && Array.isArray(v2.scores)) {
              this.saveCompactScoresForPlayer(id, 7, v2.scores, "provisional", 0, 1);
              continue;
            }
          }
          if (gRank != null && gRank <= 11000) {
            const snapP = this.sources?.snapshot?.player?.({ id }, k);
            if (snapP?.scores?.some((s) => s.is7)) {
              this.saveCompactScoresForPlayer(
                id,
                k,
                snapP.scores,
                "provisional",
                0,
                1,
              );
            }
          }
        }
        if (maxUpdated > since) {
          this.setMeta("bootstrap_cursor_updated_at", maxUpdated);
        }
      });
      if (offset + 400 < players.length) {
        await delay(0, undefined, { signal });
      }
    }
    this.refreshCounters();
  }

  saveCompactScoresForPlayer(
    userId,
    keyCount,
    scores,
    tier = "exact",
    truncated = 0,
    needsSync = 0,
    playcountsJson = null,
  ) {
    this.inTx(() => {
      this.stmts.deletePlayerScores.run(userId, keyCount);
      const seen = new Set();
      for (let i = 0; i < scores.length; i++) {
        const s = scores[i];
        const matchesKey =
          s?.key_count === keyCount ||
          (s?.key_count == null && keyCount === 7 && s?.is7) ||
          s?.is_target === true ||
          s?.is7 === true;
        if (!matchesKey || s.altered_mod || !s.beatmap_id || !s.mod) continue;
        const key = `${s.beatmap_id}:${s.mod}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const pp = Number.isFinite(s.pp)
          ? s.pp
          : Number.isFinite(s.achieved_pp)
            ? s.achieved_pp
            : null;
        const acc = Number.isFinite(s.acc)
          ? s.acc
          : Number.isFinite(s.score_acc)
            ? s.score_acc
            : null;
        this.stmts.insertPlayerScore.run(
          userId,
          keyCount,
          s.beatmap_id,
          s.mod,
          pp,
          acc,
          s.bp_rank ?? i + 1,
          s.nf_low ? 1 : 0,
          s.client || null,
          s.source || "best",
        );
      }
      this.stmts.markPlayerBpSynced.run(
        Date.now(),
        tier,
        truncated ? 1 : 0,
        needsSync ? 1 : 0,
        playcountsJson,
        userId,
        keyCount,
      );
    });
  }

  /**
   * Symmetric 100% lossless Dual-Key BP Recovery for EITHER 7K (buried under 4K) OR 4K (buried under 7K)!
   */
  async recoverDualKeyScores(
    userId,
    targetKeys = 7,
    existingBestTarget = [],
    {
      signal,
      prevPlaycounts = null,
      existingStoredScores = [],
      requester = null,
      politeYield = false,
      maxCandidateChecks = Infinity,
      maxMostPlayedPages = Infinity,
      candidateConcurrency = 1,
    } = {},
  ) {
    const k = targetKeys === 4 ? 4 : 7;
    const getJson =
      requester ||
      ((pathAndQuery) =>
        this.sources.request(`https://osu.ppy.sh/api/v2/${pathAndQuery}`, {
          signal,
        }));

    if (!this.catalog.size) this.seedCatalogFromSnapshot();

    const playedTargetCatalog = [];
    const newPlaycounts = {};
    const maxOffset = Math.min(25000, maxMostPlayedPages * 100);
    const pageStep = maxMostPlayedPages < Infinity && !politeYield ? 4 : 1;

    for (let baseOffset = 0; baseOffset < maxOffset; baseOffset += 100 * pageStep) {
      signal?.throwIfAborted();
      if (politeYield) await this.yieldToForeground(signal);
      const offsets = [];
      for (let d = 0; d < pageStep && baseOffset + d * 100 < maxOffset; d++) {
        offsets.push(baseOffset + d * 100);
      }
      const pages = await Promise.all(
        offsets.map((off) =>
          getJson(`users/${userId}/beatmapsets/most_played?limit=100&offset=${off}`).catch(
            () => [],
          ),
        ),
      );
      let donePaging = false;
      for (const page of pages) {
        if (!Array.isArray(page) || !page.length) {
          donePaging = true;
          break;
        }
        for (const item of page) {
          const bid = Number(item?.beatmap_id);
          const cat = this.catalog.get(bid);
          if (cat && cat.key_count === k) {
            newPlaycounts[bid] = Number(item.count) || 1;
            playedTargetCatalog.push({ cat, count: Number(item.count) || 1 });
          }
        }
        if (page.length < 100) {
          donePaging = true;
          break;
        }
      }
      if (donePaging) break;
    }

    const bestBeatmapIds = new Set(
      existingBestTarget.map((s) => Number(s.beatmap_id)),
    );
    const incremental =
      prevPlaycounts &&
      typeof prevPlaycounts === "object" &&
      existingStoredScores.length > 0;

    const rankPriority = (cat) =>
      cat.upper_bound_pp < 99000
        ? cat.upper_bound_pp
        : (Number(cat.base_stars) || 4) * 180;

    const candidates = playedTargetCatalog
      .filter(({ cat, count }) => {
        if (bestBeatmapIds.has(cat.beatmap_id)) return false;
        if (incremental) {
          return count > (Number(prevPlaycounts[cat.beatmap_id]) || 0);
        }
        return true;
      })
      .map(({ cat }) => cat)
      .sort((a, b) => rankPriority(b) - rankPriority(a));

    const bestPpByMap = new Map();
    for (const s of [...existingStoredScores, ...existingBestTarget]) {
      const pp = Number(s.pp ?? s.achieved_pp);
      if (Number.isFinite(pp) && pp > (bestPpByMap.get(s.beatmap_id) || 0)) {
        bestPpByMap.set(s.beatmap_id, pp);
      }
    }
    const getPp50Floor = () => {
      if (bestPpByMap.size < 50) return 0;
      const sortedPps = [...bestPpByMap.values()].sort((a, b) => b - a);
      return sortedPps[49] || 0;
    };

    const recovered = [];
    let checked = 0;
    let pruned = false;
    const cappedCandidates =
      Number.isFinite(maxCandidateChecks)
        ? candidates.slice(0, maxCandidateChecks)
        : candidates;

    await pool(
      cappedCandidates,
      Math.max(1, candidateConcurrency),
      async (cat) => {
        if (pruned || checked >= maxCandidateChecks) return;
        signal?.throwIfAborted();
        const pp50 = getPp50Floor();
        if (!incremental && pp50 > 0 && (cat.upper_bound_pp ?? 99999) < pp50) {
          pruned = true;
          return;
        }
        checked++;
        if (politeYield) await this.yieldToForeground(signal);
        const res = await getJson(
          `beatmaps/${cat.beatmap_id}/scores/users/${userId}/all?ruleset=mania`,
        ).catch(() => null);
        const allScores = Array.isArray(res?.scores) ? res.scores : [];
        if (!allScores.length) return;

        const bestPerMod = new Map();
        let mapMaxPp = 0;
        const fakeBeatmap = {
          id: cat.beatmap_id,
          beatmapset_id: cat.beatmapset_id,
          mode_int: 3,
          cs: k,
          convert: false,
          checksum: cat.checksum,
          version: cat.difficulty,
          status: cat.status,
          bpm: cat.bpm,
          total_length: cat.length,
          accuracy: cat.od,
          difficulty_rating: cat.base_stars,
          count_circles:
            cat.note_count != null && cat.ln_count != null
              ? cat.note_count - cat.ln_count
              : null,
          count_sliders: cat.ln_count,
        };
        const fakeSet = {
          id: cat.beatmapset_id,
          artist: cat.artist,
          title: cat.title,
          creator: cat.creator,
          status: cat.status,
        };

        for (const raw of allScores) {
          const hydrated = detailedManiaScore(
            { ...raw, beatmap: fakeBeatmap, beatmapset: fakeSet },
            "recovered",
            null,
            k,
          );
          if (!hydrated?.is_target || hydrated.altered_mod) continue;
          const curBest = bestPerMod.get(hydrated.mod);
          const ppVal = hydrated.pp ?? -1;
          const prevVal = curBest ? (curBest.pp ?? -1) : -2;
          if (
            !curBest ||
            ppVal > prevVal ||
            (ppVal === prevVal && (hydrated.acc ?? 0) > (curBest.acc ?? 0))
          ) {
            bestPerMod.set(hydrated.mod, hydrated);
          }
          if (Number.isFinite(hydrated.pp) && hydrated.pp > mapMaxPp) {
            mapMaxPp = hydrated.pp;
          }
        }

        if (mapMaxPp > (bestPpByMap.get(cat.beatmap_id) || 0)) {
          bestPpByMap.set(cat.beatmap_id, mapMaxPp);
        }
        for (const score of bestPerMod.values()) {
          recovered.push(score);
        }
      },
    );

    return {
      recovered,
      playcounts: newPlaycounts,
      most_played_count: playedTargetCatalog.length,
    };
  }

  recoverDualKey7kScores(userId, existingBest7k = [], opts = {}) {
    return this.recoverDualKeyScores(userId, 7, existingBest7k, opts);
  }

  async syncUserStandardBp(userId, signal, { webOnly = false } = {}) {
    const row7 = this.stmts.getPlayer.get(userId, 7);
    const row4 = this.stmts.getPlayer.get(userId, 4);
    const needs7 = !!(row7 && row7.needs_bp_sync === 1 && row7.bp_truncated === 0);
    const needs4 = !!(row4 && row4.needs_bp_sync === 1 && row4.bp_truncated === 0);
    if (!needs7 && !needs4) return null;

    await this.yieldToForeground(signal);
    const route1 = webOnly ? "web" : (this.sources.chooseBpRoute?.() || "api");
    const url1 = `https://osu.ppy.sh/${route1 === "api" ? "api/v2/" : ""}users/${userId}/scores/best?mode=mania&limit=100&legacy_only=0&offset=0`;
    const p1 = await this.sources.request(url1, { signal });
    if (!Array.isArray(p1)) return null;

    let rawScores = p1;
    const parseFor = (arr, k) =>
      arr.map((s, i) => compactScore(s, i, k)).filter((s) => s.is7 && !s.altered_mod);

    const p1_7 = needs7 ? parseFor(p1, 7) : [];
    const p1_4 = needs4 ? parseFor(p1, 4) : [];

    const wantPage2For = (row, parsed) => {
      if (!row || parsed.length >= 50) return false;
      if (parsed.length >= 15 && row.pp - lowerBoundModePp(parsed) <= 1.5)
        return false;
      return true;
    };

    if (
      p1.length === 100 &&
      ((needs7 && wantPage2For(row7, p1_7)) || (needs4 && wantPage2For(row4, p1_4)))
    ) {
      await this.yieldToForeground(signal);
      const route2 = webOnly ? "web" : (this.sources.chooseBpRoute?.() || "api");
      const url2 = `https://osu.ppy.sh/${route2 === "api" ? "api/v2/" : ""}users/${userId}/scores/best?mode=mania&limit=100&legacy_only=0&offset=100`;
      const p2 = await this.sources.request(url2, { signal }).catch(() => []);
      if (Array.isArray(p2) && p2.length) {
        rawScores = [...p1, ...p2];
      }
    }

    const finalizeKey = (k, row) => {
      const parsed = rawScores === p1 ? (k === 7 ? p1_7 : p1_4) : parseFor(rawScores, k);
      const isTruncated =
        rawScores.length >= 200 &&
        parsed.length < 50 &&
        row.pp - lowerBoundModePp(parsed) > 1.5;
      this.saveCompactScoresForPlayer(
        userId,
        k,
        parsed,
        "exact",
        isTruncated ? 1 : 0,
        isTruncated ? 1 : 0,
      );
    };

    this.inTx(() => {
      if (needs7) finalizeKey(7, row7);
      if (needs4) finalizeKey(4, row4);
    });
    return row7 || row4;
  }

  async syncTruncatedPlayerBp(player, signal) {
    const k = player.key_count;
    await this.yieldToForeground(signal);
    const route = this.sources.chooseBpRoute?.() || "api";
    const baseUrl = `https://osu.ppy.sh/${route === "api" ? "api/v2/" : ""}users/${player.id}/scores/best?mode=mania&limit=100&legacy_only=0`;
    const p1 = await this.sources.request(`${baseUrl}&offset=0`, { signal });
    if (!Array.isArray(p1)) return;
    let rawScores = p1;
    if (p1.length === 100) {
      await this.yieldToForeground(signal);
      const route2 = this.sources.chooseBpRoute?.() || "api";
      const url2 = `https://osu.ppy.sh/${route2 === "api" ? "api/v2/" : ""}users/${player.id}/scores/best?mode=mania&limit=100&legacy_only=0&offset=100`;
      const p2 = await this.sources.request(url2, { signal }).catch(() => []);
      if (Array.isArray(p2) && p2.length) rawScores = [...p1, ...p2];
    }

    const parsedTarget = rawScores
      .map((s, idx) => compactScore(s, idx, k))
      .filter((s) => s.is7 && !s.altered_mod);

    if (parsedTarget.length >= 50 || rawScores.length < 200) {
      this.saveCompactScoresForPlayer(player.id, k, parsedTarget, "exact", 0, 0);
      return;
    }

    let prevPlaycounts = null;
    if (player.playcounts_json) {
      try {
        prevPlaycounts = JSON.parse(player.playcounts_json);
      } catch {}
    }
    const prevStored = this.db
      .prepare(
        "SELECT * FROM player_scores_mania WHERE user_id = ? AND key_count = ?",
      )
      .all(player.id, k);

    const { recovered, playcounts } = await this.recoverDualKeyScores(
      player.id,
      k,
      parsedTarget,
      {
        signal,
        prevPlaycounts,
        existingStoredScores: prevStored,
        politeYield: true,
      },
    );

    const mergedMap = new Map();
    for (const old of prevStored) {
      mergedMap.set(`${old.beatmap_id}:${old.mod}`, {
        key_count: k,
        is7: true,
        beatmap_id: old.beatmap_id,
        mod: old.mod,
        pp: old.pp,
        acc: old.acc,
        bp_rank: old.bp_rank,
        nf_low: !!old.nf_low,
        client: old.client,
        source: old.source,
      });
    }
    for (const s of [...recovered, ...parsedTarget]) {
      const key = `${s.beatmap_id}:${s.mod}`;
      const pp = s.pp ?? s.achieved_pp ?? null;
      const acc = s.acc ?? s.score_acc ?? null;
      const prev = mergedMap.get(key);
      if (!prev || (pp ?? -1) >= (prev.pp ?? -1)) {
        mergedMap.set(key, {
          key_count: k,
          is7: true,
          beatmap_id: s.beatmap_id,
          mod: s.mod,
          pp,
          acc,
          bp_rank: s.bp_rank ?? null,
          nf_low: !!s.nf_low,
          client: s.client || null,
          source: s.source || "best",
        });
      }
    }
    const finalScores = [...mergedMap.values()].sort(
      (a, b) => (b.pp ?? 0) - (a.pp ?? 0),
    );
    finalScores.forEach((s, idx) => {
      if (!s.bp_rank) s.bp_rank = idx + 1;
    });
    this.saveCompactScoresForPlayer(
      player.id,
      k,
      finalScores,
      "exact_recovered",
      0,
      0,
      JSON.stringify(playcounts),
    );
  }

  async syncOnePlayerBp(player, signal) {
    if (player.bp_truncated) {
      return this.syncTruncatedPlayerBp(player, signal);
    }
    return this.syncUserStandardBp(player.id, signal);
  }

  async syncPendingPlayers(
    signal,
    { isDiscovering = () => false, quietPhase = () => false } = {},
  ) {
    if (!quietPhase()) {
      this.state.phase = "players_sync";
      this.state.phase_label = "4/4 双通道10路并发同步全服 4K + 7K 玩家 BP、段位与双修成绩";
    }

    const bpWindow = [];
    const recordBpSpeed = () => {
      const now = Date.now();
      bpWindow.push(now);
      while (bpWindow.length > 1 && now - bpWindow[0] > 20000) bpWindow.shift();
      const spanSec = Math.max(1, (now - bpWindow[0]) / 1000);
      this.throughput.bp_per_sec =
        bpWindow.length > 2 ? Number(((bpWindow.length - 1) / spanSec).toFixed(1)) : 0;
    };

    // Wave A (10 concurrent dual-route workers; 3 Web-only workers while API is sweeping countries!) + Wave B
    const bpTask = (async () => {
      while (true) {
        signal?.throwIfAborted();
        const discoveringNow = isDiscovering();
        if (!discoveringNow && !quietPhase()) {
          this.state.phase = "players_sync";
          this.state.phase_label = "4/4 双通道10路并发同步全服 4K + 7K 玩家 BP、段位与双修成绩";
        }
        const batchLimit = discoveringNow ? 36 : 120;
        const workerCount = discoveringNow ? 3 : 10;
        const userBatch = this.db
          .prepare(`
            SELECT id,
                   MAX(username) AS username,
                   MAX(pp) AS max_pp
            FROM players_mania
            WHERE needs_bp_sync = 1 AND bp_truncated = 0
              AND (qualified = 1 OR (global_rank IS NOT NULL AND global_rank <= 10000))
            GROUP BY id
            ORDER BY (id % 97) ASC,
                     MAX(CASE WHEN key_count = 7 THEN 1 ELSE 0 END) DESC,
                     MAX(pp) DESC
            LIMIT ?
          `)
          .all(batchLimit);

        if (userBatch.length) {
          const remRow = this.db
            .prepare(`
              SELECT COUNT(DISTINCT id) AS rem
              FROM players_mania
              WHERE needs_bp_sync = 1 AND bp_truncated = 0
                AND (qualified = 1 OR (global_rank IS NOT NULL AND global_rank <= 10000))
            `)
            .get();
          let remUsers = remRow?.rem || userBatch.length;

          await pool(userBatch, workerCount, async (u) => {
            signal?.throwIfAborted();
            try {
              await this.syncUserStandardBp(u.id, signal, {
                webOnly: isDiscovering(),
              });
              recordBpSpeed();
              remUsers = Math.max(0, remUsers - 1);
              if (!quietPhase()) {
                const rate = this.throughput.bp_per_sec;
                const trRate = this.throughput.tracker_per_sec;
                const etaText =
                  rate > 0.2
                    ? ` · 约剩 ${((remUsers / rate) / 3600).toFixed(1)}h`
                    : "";
                const trText = trRate > 0 ? ` · 段位 ${trRate} 人/秒` : "";
                this.state.current_detail = `双通道10并发 BP: ${rate || "..."} 人/秒${etaText}${trText} · ${u.username} (${Math.round(u.max_pp)} pp)`;
              }
            } catch (err) {
              signal?.throwIfAborted();
              if (err?.status === 404) {
                this.inTx(() => {
                  for (const k of [7, 4]) {
                    this.stmts.markPlayerBpSynced.run(Date.now(), "exact", 0, 0, null, u.id, k);
                  }
                });
              }
            }
          });
          this.refreshCounters();
          continue;
        }

        if (discoveringNow) {
          await delay(2500, undefined, { signal });
          continue;
        }

        const truncBatch = this.db
          .prepare(`
            SELECT id, key_count, username, pp, bp_truncated, playcounts_json
            FROM players_mania
            WHERE needs_bp_sync = 1 AND bp_truncated = 1
              AND (qualified = 1 OR (global_rank IS NOT NULL AND global_rank <= 10000))
            ORDER BY (id % 97) ASC, key_count DESC, pp DESC
            LIMIT 24
          `)
          .all();
        if (!truncBatch.length) break;

        await pool(truncBatch, 3, async (p) => {
          signal?.throwIfAborted();
          try {
            await this.syncTruncatedPlayerBp(p, signal);
            if (!quietPhase()) {
              this.state.current_detail = `3路并发双修穿透 ${p.key_count}K BP: ${p.username} (${Math.round(p.pp)} pp)`;
            }
          } catch (err) {
            signal?.throwIfAborted();
            if (err?.status === 404) {
              this.stmts.markPlayerBpSynced.run(Date.now(), "exact", 0, 0, null, p.id, p.key_count);
            }
          }
        });
        this.refreshCounters();
      }
    })();

    const trackerTask = (async () => {
      const trWindow = [];
      const recordTrSpeed = (count = 1) => {
        const now = Date.now();
        trWindow.push({ now, count });
        while (trWindow.length > 1 && now - trWindow[0].now > 30000) trWindow.shift();
        const total = trWindow.slice(1).reduce((s, x) => s + x.count, 0);
        const spanSec = Math.max(1, (now - trWindow[0].now) / 1000);
        this.throughput.tracker_per_sec =
          trWindow.length > 1 ? Number((total / spanSec).toFixed(1)) : 0;
      };

      while (true) {
        signal?.throwIfAborted();
        const batch = this.db
          .prepare(`
            SELECT id
            FROM players_mania
            WHERE needs_tracker_sync = 1
              AND (qualified = 1 OR (global_rank IS NOT NULL AND global_rank <= 10000))
            GROUP BY id
            ORDER BY MIN(CASE WHEN global_rank IS NOT NULL AND global_rank <= 10000 THEN 0 ELSE 1 END) ASC,
                     ROUND(MAX(pp) / 250) DESC,
                     (id % 97) ASC
            LIMIT 145
          `)
          .all();
        if (!batch.length) {
          if (isDiscovering()) {
            await delay(2500, undefined, { signal });
            continue;
          }
          break;
        }

        const usePublicBatch = !!this.sources?.maniaTrackerKey;
        const batchSlice = usePublicBatch ? batch.slice(0, 25) : [];
        const restSlice = usePublicBatch ? batch.slice(25) : batch;

        const runPublicBatch = async () => {
          if (!batchSlice.length) return;
          signal?.throwIfAborted();
          await this.yieldToForeground(signal);
          const ids = batchSlice.map((r) => r.id);
          try {
            const res = await this.sources.request(
              `https://api.mania-tracker.com/api/public/v1/players/skills?users=${ids.join(",")}`,
              { signal, timeout: 15000, attempts: 2 },
            );
            const byId = new Map();
            for (const item of res?.players || []) {
              if (item?.userId != null) byId.set(Number(item.userId), item);
            }
            const now = Date.now();
            this.inTx(() => {
              for (const uid of ids) {
                const item = byId.get(Number(uid));
                for (const k of [7, 4]) {
                  const tf = item
                    ? trackerFields(item, k)
                    : { regular: null, ln: null, tracker_status: "unavailable" };
                  this.stmts.markPlayerTrackerSynced.run(JSON.stringify(tf), now, uid, k);
                }
              }
            });
            recordTrSpeed(ids.length);
          } catch (err) {
            signal?.throwIfAborted();
            if (err?.status === 401 || err?.status === 403) {
              if (
                this.sources.maniaTrackerBackupKey &&
                this.sources.maniaTrackerKey !== this.sources.maniaTrackerBackupKey
              ) {
                this.sources.maniaTrackerKey = this.sources.maniaTrackerBackupKey;
                this.sources.maniaTrackerBackupKey = "";
              } else {
                this.sources.maniaTrackerKey = "";
              }
            }
          }
        };

        const runProfilePool = async () => {
          if (!restSlice.length) return;
          await pool(restSlice, 3, async ({ id }) => {
            signal?.throwIfAborted();
            await this.yieldToForeground(signal);
            try {
              const raw = await this.sources.cached(
                `tracker-raw-v1:${id}`,
                21600000,
                () =>
                  this.sources.request(
                    `https://api.mania-tracker.com/api/profiles/${id}/skills`,
                    { signal, timeout: 10000, attempts: 2 },
                  ),
              );
              const now = Date.now();
              this.inTx(() => {
                for (const k of [7, 4]) {
                  this.stmts.markPlayerTrackerSynced.run(
                    JSON.stringify(trackerFields(raw, k)),
                    now,
                    id,
                    k,
                  );
                }
              });
            } catch (err) {
              signal?.throwIfAborted();
              const now = Date.now();
              this.inTx(() => {
                for (const k of [7, 4]) {
                  this.stmts.markPlayerTrackerSynced.run(
                    JSON.stringify({
                      regular: null,
                      ln: null,
                      tracker_status: "unavailable",
                    }),
                    now,
                    id,
                    k,
                  );
                }
              });
            }
            recordTrSpeed(1);
          });
        };

        await Promise.all([runPublicBatch(), runProfilePool()]);
        this.refreshCounters();
      }
    })();

    await Promise.all([bpTask, trackerTask]);
  }

  start() {
    if (this.running || !this.sources?.auth) return;
    this.running = true;
    this.state.started_at = new Date().toISOString();
    this.controller = new AbortController();
    const signal = this.controller.signal;

    this.loopPromise = (async () => {
      while (this.running && !signal.aborted) {
        const cycleCtl = new AbortController();
        const cycleSignal = AbortSignal.any([signal, cycleCtl.signal]);
        let calcBg = null;
        let playersBg = null;
        try {
          this.state.last_error = null;
          this.seedCatalogFromSnapshot();
          await this.syncCatalogFromApi(cycleSignal);
          // Launch 4 orthogonal background pipelines immediately in parallel:
          // 1. SayoBot 24-worker .osu + WASM precalc
          // 2. Mania Tracker dual-bucket sync (public/v1 batch + 3-worker profile skills)
          // 3. Web-only 3-worker BP sync (osu.ppy.sh) -> auto-upgrades to 10-worker API+Web once countries finish!
          // 4. API 5-worker country rankings sweep (osu.ppy.sh:api)
          let discovering = true;
          calcBg = this.precalculateCatalogBounds(cycleSignal, Infinity, { quiet: true });
          playersBg = this.syncPendingPlayers(cycleSignal, {
            isDiscovering: () => discovering,
            quietPhase: () => discovering,
          });
          try {
            await this.sweepGlobalTop10k(7, cycleSignal);
            await this.sweepGlobalTop10k(4, cycleSignal);
            await this.bootstrapFromLocalCaches(cycleSignal);
            await this.sweepAllCountries(7, cycleSignal);
            await this.bootstrapFromLocalCaches(cycleSignal);
            await this.sweepAllCountries(4, cycleSignal);
            await this.bootstrapFromLocalCaches(cycleSignal);
          } finally {
            discovering = false;
          }
          await Promise.all([calcBg, playersBg]);

          this.state.phase = "standby";
          this.state.phase_label = "4K + 7K 全服同步就绪 · 定时差量巡检中";
          this.state.current_detail = `7K 活跃池 ${this.state.modes[7].qualified_players} 人 · 4K 活跃池 ${this.state.modes[4].qualified_players} 人`;
          this.state.last_cycle_at = new Date().toISOString();
          this.refreshCounters();
          await delay(30 * 60 * 1000, undefined, { signal });
        } catch (err) {
          cycleCtl.abort();
          await Promise.allSettled([calcBg, playersBg].filter(Boolean));
          if (signal.aborted) break;
          this.state.last_error = err.message;
          await delay(30000, undefined, { signal }).catch(() => {});
        }
      }
    })();
  }

  stop() {
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
    this.running = false;
    this.controller?.abort();
  }

  queryPool(query) {
    const k = Number(query?.keys) === 4 ? 4 : 7;
    let matchedPlayers;
    let totalInRange = 0;

    if (query.mode === "rank") {
      totalInRange = query.max - query.min + 1;
      matchedPlayers = this.db
        .prepare(`
          SELECT * FROM players_mania
          WHERE key_count = ? AND global_rank >= ? AND global_rank <= ? AND bp_tier != 'none'
          ORDER BY global_rank ASC
        `)
        .all(k, query.min, query.max);
      if (matchedPlayers.length < totalInRange) return null;
    } else {
      const countRow = this.db
        .prepare(`
          SELECT COUNT(*) AS total,
                 SUM(CASE WHEN bp_tier != 'none' THEN 1 ELSE 0 END) AS ready
          FROM players_mania
          WHERE key_count = ? AND qualified = 1 AND pp >= ? AND pp <= ?
        `)
        .get(k, query.min, query.max);
      totalInRange = countRow?.total || 0;
      const readyCount = countRow?.ready || 0;
      if (!readyCount) return null;
      const floorThreshold = k === 4 ? 8800 : 2600;
      const minReadyRatio = query.max < floorThreshold ? 0.25 : 0.65;
      if (readyCount < 40 && readyCount / Math.max(1, totalInRange) < 0.9)
        return null;
      if (
        readyCount / Math.max(1, totalInRange) < minReadyRatio &&
        readyCount < 250
      )
        return null;

      matchedPlayers = this.db
        .prepare(`
          SELECT * FROM players_mania
          WHERE key_count = ? AND qualified = 1 AND pp >= ? AND pp <= ? AND bp_tier != 'none'
          ORDER BY pp DESC, global_rank ASC
        `)
        .all(k, query.min, query.max);
    }

    if (!matchedPlayers.length) return null;

    const scoresByUser = new Map();
    for (let i = 0; i < matchedPlayers.length; i += 500) {
      const chunk = matchedPlayers.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = this.db
        .prepare(
          `SELECT * FROM player_scores_mania WHERE key_count = ? AND user_id IN (${placeholders}) ORDER BY bp_rank ASC`,
        )
        .all(k, ...chunk.map((p) => p.id));
      for (const r of rows) {
        if (!scoresByUser.has(r.user_id)) scoresByUser.set(r.user_id, []);
        scoresByUser.get(r.user_id).push(r);
      }
    }

    const aggregation = createAggregation();
    const outPlayers = [];

    for (let idx = 0; idx < matchedPlayers.length; idx++) {
      const row = matchedPlayers[idx];
      let tracker = { regular: null, ln: null };
      if (row.tracker_json) {
        try {
          tracker = JSON.parse(row.tracker_json);
        } catch {}
      }
      const rawScores = scoresByUser.get(row.id) || [];
      const hydratedScores = [];
      for (const sc of rawScores) {
        const cat = this.catalog.get(sc.beatmap_id);
        if (!cat || cat.key_count !== k) continue;
        hydratedScores.push({
          score_id: `${row.id}:${sc.beatmap_id}:${sc.mod}`,
          key_count: k,
          is7: true,
          altered_mod: false,
          nf_low: sc.nf_low === 1,
          mod: sc.mod,
          beatmap_id: cat.beatmap_id,
          beatmapset_id: cat.beatmapset_id,
          checksum: cat.checksum,
          artist: cat.artist,
          title: cat.title,
          creator: cat.creator,
          difficulty: cat.difficulty,
          bpm: cat.bpm,
          length: cat.length,
          od: cat.od,
          base_stars: cat.base_stars,
          note_count: cat.note_count,
          ln_count: cat.ln_count,
          ln_ratio: cat.ln_ratio,
          style: classifyStyle(cat.ln_ratio),
          status: cat.status,
          cover: `https://assets.ppy.sh/beatmaps/${cat.beatmapset_id}/covers/list.jpg`,
          achieved_pp: sc.pp,
          score_acc: sc.acc,
          bp_rank: sc.bp_rank,
        });
      }

      const playerObj = {
        id: row.id,
        username: row.username,
        country: row.country,
        country_name: row.country_name,
        avatar: row.avatar,
        rank: row.global_rank ?? idx + 1,
        profile_rank: row.global_rank,
        country_rank: row.country_rank,
        pp: row.pp,
        rounded_pp: Math.round(row.pp),
        accuracy: row.accuracy,
        play_count: row.play_count,
        ranked_score: row.ranked_score,
        ss: row.ss,
        s: row.s,
        a: row.a,
        regular: tracker.regular || null,
        ln: tracker.ln || null,
        bp_complete:
          row.bp_tier === "exact" || row.bp_tier === "exact_recovered",
        bp_count: hydratedScores.length,
        bp_7k_count: hydratedScores.length,
        scores: hydratedScores,
      };
      addPlayerScores(aggregation, playerObj);
      const { scores, ...cleanPlayer } = playerObj;
      outPlayers.push(cleanPlayer);
    }

    const grouped = finishAggregation(aggregation);
    for (const map of grouped.maps) {
      map.key_count = k;
      const cat = this.catalog.get(map.beatmap_id);
      if (cat && !cat.calc && cat.calc_json) {
        try {
          cat.calc = JSON.parse(cat.calc_json);
        } catch {}
      }
      const precalc = cat?.calc?.[map.mod];
      if (precalc) {
        Object.assign(map, precalc);
        map.style = classifyStyle(map.ln_ratio);
      }
    }

    return {
      players: outPlayers,
      maps: grouped.maps,
      total_matched: totalInRange,
      synced_matched: matchedPlayers.length,
      coverage: {
        total_scores: outPlayers.reduce((sum, p) => sum + p.bp_count, 0),
        seven_key_scores: grouped.scoreCount,
        non_seven_key_scores: 0,
        converted_scores: 0,
        altered_mod_scores: 0,
        invalid_scores: 0,
      },
    };
  }
}
