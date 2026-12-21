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
    this.initSchema();
    this.loadCatalogIntoMemory();
    this.refreshCounters();
    if (autoStart && this.sources?.auth) {
      this.start();
    }
  }

  initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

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
      let calc = null;
      if (row.calc_json) {
        try {
          calc = JSON.parse(row.calc_json);
        } catch {}
      }
      this.catalog.set(row.beatmap_id, { ...row, calc });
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
    this.db.exec("BEGIN");
    try {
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
      this.db.exec("COMMIT");
      this.setMeta("snapshot_catalog_4k7k_seeded", "1");
      this.refreshCounters();
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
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
      this.db.exec("BEGIN");
      try {
        for (const s of sets) {
          for (const b of s.beatmaps || []) {
            const existed = this.catalog.get(Number(b.id));
            const ok = this.putCatalogRow(b, s);
            if (ok && (!existed || existed.checksum !== (b.checksum || ""))) {
              newOrUpdatedInPage++;
            }
          }
        }
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }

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

  async precalculateCatalogBounds(signal, limit = Infinity) {
    // Interleave 7K and 4K uncalculated maps (prioritizing higher base_stars first for faster Branch-and-Bound!)
    const uncalc7 = [...this.catalog.values()]
      .filter((c) => c.key_count === 7 && !c.calc)
      .sort((a, b) => (b.base_stars || 0) - (a.base_stars || 0));
    const uncalc4 = [...this.catalog.values()]
      .filter((c) => c.key_count === 4 && !c.calc)
      .sort((a, b) => (b.base_stars || 0) - (a.base_stars || 0));
    const interleaved = [];
    const maxLen = Math.max(uncalc7.length, uncalc4.length);
    for (let i = 0; i < maxLen && interleaved.length < limit; i++) {
      if (i < uncalc7.length) interleaved.push(uncalc7[i]);
      if (i < uncalc4.length && interleaved.length < limit)
        interleaved.push(uncalc4[i]);
    }
    if (!interleaved.length) return;

    this.state.phase = "catalog_calc";
    this.state.phase_label = "1/4 预计算 4K/7K 谱面 DT/NM 理论极限与键型";
    let done = 0;
    const workers = Array.from(
      { length: Math.min(6, interleaved.length) },
      async () => {
        while (done < interleaved.length) {
          signal?.throwIfAborted();
          await this.yieldToForeground(signal);
          const item = interleaved[done++];
          if (!item) break;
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
              JSON.stringify(calc),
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
            });
          } catch {
            // Keep upper_bound_pp = 99999 so pruning never drops uncalculated maps
          }
          if (done % 25 === 0) {
            this.state.current_detail = `WASM 谱面预计算 ${done} / ${interleaved.length}`;
          }
        }
      },
    );
    await Promise.all(workers);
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
    this.state.phase_label = `2/4 扫描全球 ${keyCount}K 前 10,000 名实时目录指纹`;
    let prevTailPp = Infinity;
    const retried = new Set();

    for (let page = 1; page <= 200; page++) {
      signal?.throwIfAborted();
      const rows = await this.fetchRankingPageApi(keyCount, page, null, signal);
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
          null,
          signal,
        );
        this.db.exec("BEGIN");
        try {
          backRows.forEach((r, idx) =>
            this.upsertRankingStatRow(
              r,
              keyCount,
              "",
              (page - 2) * 50 + idx + 1,
            ),
          );
          this.db.exec("COMMIT");
        } catch (err) {
          this.db.exec("ROLLBACK");
          throw err;
        }
      }

      this.db.exec("BEGIN");
      try {
        rows.forEach((r, idx) =>
          this.upsertRankingStatRow(r, keyCount, "", (page - 1) * 50 + idx + 1),
        );
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }

      prevTailPp = rows.at(-1)?.pp ?? prevTailPp;
      this.state.current_detail = `全球 ${keyCount}K 前1万: 第 ${page}/200 页 (${Math.round(prevTailPp)} pp)`;
      if (rows.length < 50) break;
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
    const last = Number(this.meta(syncKey)) || 0;
    if (Date.now() - last < 20 * 3600 * 1000) return;

    const codes = await this.fetchAllCountryCodes(signal);
    this.state.phase = `countries_${keyCount}k`;
    this.state.phase_label = `2/4 穿透全球 250 地区分榜发现活跃 ${keyCount}K 玩家`;
    this.state.countries_total = codes.length;

    const resumeAfter = this.meta(resumeKey) || "";
    const startIdx = resumeAfter ? Math.max(0, codes.indexOf(resumeAfter)) : 0;

    for (let cIdx = startIdx; cIdx < codes.length; cIdx++) {
      signal?.throwIfAborted();
      const country = codes[cIdx];
      this.state.countries_done = cIdx;
      this.setMeta(resumeKey, country);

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
            this.db.exec("BEGIN");
            try {
              for (const r of backRows)
                if ((r?.pp ?? 0) >= 64)
                  this.upsertRankingStatRow(r, keyCount, country);
              this.db.exec("COMMIT");
            } catch (e) {
              this.db.exec("ROLLBACK");
              throw e;
            }
          }
        }

        this.db.exec("BEGIN");
        try {
          for (const r of rows) {
            if ((r?.pp ?? 0) >= 64)
              this.upsertRankingStatRow(r, keyCount, country);
          }
          this.db.exec("COMMIT");
        } catch (e) {
          this.db.exec("ROLLBACK");
          throw e;
        }

        const tailPp = rows.at(-1)?.pp ?? 0;
        prevTailPp = tailPp;
        this.state.current_detail = `${keyCount}K 地区 ${country} (${cIdx + 1}/${codes.length}) · 第 ${page} 页 (${Math.round(tailPp)} pp)`;
        if (rows.length < 50 || tailPp < 80) break;
      }
      if (cIdx % 8 === 0) this.refreshCounters();
    }

    this.state.countries_done = codes.length;
    this.setMeta(resumeKey, "");
    this.setMeta(syncKey, Date.now());
    this.refreshCounters();
  }

  bootstrapFromLocalCaches() {
    const players = this.db
      .prepare(
        "SELECT id, key_count FROM players_mania WHERE bp_tier = 'none' OR tracker_synced_at = 0",
      )
      .all();
    if (!players.length) return;

    this.state.phase = "bootstrap";
    this.state.phase_label = "3/4 热迁移本地已有缓存与官方万人快照 (4K + 7K)";
    const now = Date.now();
    this.db.exec("BEGIN");
    try {
      for (const { id, key_count: k } of players) {
        // Tracker cache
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

        // Exact v3 BP cache
        const v3Key = k === 4 ? `best-top50-4k-v3:${id}` : `best-top50-v3:${id}`;
        const v3 = this.cache?.get?.(v3Key, Infinity);
        if (v3?.bp_complete && Array.isArray(v3.scores)) {
          this.saveCompactScoresForPlayer(id, k, v3.scores, "exact", 0, 0);
          continue;
        }
        // Provisional v2 cache (7K) or Official Snapshot (4K & 7K!)
        if (k === 7) {
          const v2 = this.cache?.get?.(`best-top50-v2:${id}`, Infinity);
          if (v2?.bp_complete && Array.isArray(v2.scores)) {
            this.saveCompactScoresForPlayer(id, 7, v2.scores, "provisional", 0, 1);
            continue;
          }
        }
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
      this.db.exec("COMMIT");
      this.refreshCounters();
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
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
    for (let offset = 0; offset < 25000; offset += 100) {
      signal?.throwIfAborted();
      if (politeYield) await this.yieldToForeground(signal);
      const page = await getJson(
        `users/${userId}/beatmapsets/most_played?limit=100&offset=${offset}`,
      ).catch(() => []);
      if (!Array.isArray(page) || !page.length) break;
      for (const item of page) {
        const bid = Number(item?.beatmap_id);
        const cat = this.catalog.get(bid);
        if (cat && cat.key_count === k) {
          newPlaycounts[bid] = Number(item.count) || 1;
          playedTargetCatalog.push({ cat, count: Number(item.count) || 1 });
        }
      }
      if (page.length < 100) break;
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
    for (const cat of candidates) {
      if (checked >= maxCandidateChecks) break;
      signal?.throwIfAborted();
      const pp50 = getPp50Floor();
      if (!incremental && pp50 > 0 && (cat.upper_bound_pp ?? 99999) < pp50) {
        break;
      }
      checked++;
      if (politeYield) await this.yieldToForeground(signal);
      const res = await getJson(
        `beatmaps/${cat.beatmap_id}/scores/users/${userId}/all?ruleset=mania`,
      ).catch(() => null);
      const allScores = Array.isArray(res?.scores) ? res.scores : [];
      if (!allScores.length) continue;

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
    }

    return {
      recovered,
      playcounts: newPlaycounts,
      most_played_count: playedTargetCatalog.length,
    };
  }

  recoverDualKey7kScores(userId, existingBest7k = [], opts = {}) {
    return this.recoverDualKeyScores(userId, 7, existingBest7k, opts);
  }

  async syncOnePlayerBp(player, signal) {
    const k = player.key_count;
    await this.yieldToForeground(signal);
    const route = this.sources.chooseBpRoute?.() || "api";
    const baseUrl = `https://osu.ppy.sh/${route === "api" ? "api/v2/" : ""}users/${player.id}/scores/best?mode=mania&limit=100&legacy_only=0`;
    const p1 = await this.sources.request(`${baseUrl}&offset=0`, { signal });
    if (!Array.isArray(p1)) return;
    let rawScores = p1;
    const p1Target = p1
      .map((s, i) => compactScore(s, i, k))
      .filter((s) => s.is7 && !s.altered_mod);

    if (p1.length === 100 && p1Target.length < 50) {
      await this.yieldToForeground(signal);
      const p2 = await this.sources
        .request(`${baseUrl}&offset=100`, { signal })
        .catch(() => []);
      if (Array.isArray(p2) && p2.length) {
        rawScores = [...p1, ...p2];
      }
    }

    // One-Fetch Dual-Extraction: if this user is ALSO in the other key_count table and needs sync, update it for free!
    const otherK = k === 7 ? 4 : 7;
    const otherRow = this.stmts.getPlayer.get(player.id, otherK);
    if (otherRow && otherRow.needs_bp_sync === 1 && otherRow.bp_truncated === 0) {
      const parsedOther = rawScores
        .map((s, idx) => compactScore(s, idx, otherK))
        .filter((s) => s.is7 && !s.altered_mod);
      const otherTrunc = rawScores.length >= 200 && parsedOther.length < 50;
      this.saveCompactScoresForPlayer(
        player.id,
        otherK,
        parsedOther,
        "exact",
        otherTrunc ? 1 : 0,
        otherTrunc ? 1 : 0,
      );
    }

    const parsedTarget = rawScores
      .map((s, idx) => compactScore(s, idx, k))
      .filter((s) => s.is7 && !s.altered_mod);
    const isTruncated = rawScores.length >= 200 && parsedTarget.length < 50;

    if (!isTruncated || player.bp_truncated === 0) {
      if (isTruncated) {
        this.saveCompactScoresForPlayer(player.id, k, parsedTarget, "exact", 1, 1);
      } else {
        this.saveCompactScoresForPlayer(player.id, k, parsedTarget, "exact", 0, 0);
      }
      return;
    }

    // Wave B: Deep Dual-Key recovery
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

  async syncPendingPlayers(signal) {
    this.state.phase = "players_sync";
    this.state.phase_label = "4/4 均衡波次同步全服 4K + 7K 玩家 BP、段位与双修成绩";

    // Stratified 97-wave ordering interleaving 7K and 4K evenly across ALL PP brackets!
    const bpTask = (async () => {
      while (true) {
        signal?.throwIfAborted();
        const batch = this.db
          .prepare(`
            SELECT id, key_count, username, pp, bp_truncated, playcounts_json
            FROM players_mania
            WHERE needs_bp_sync = 1 AND (qualified = 1 OR (global_rank IS NOT NULL AND global_rank <= 10000))
            ORDER BY bp_truncated ASC,
                     (id % 97) ASC,
                     key_count DESC,
                     pp DESC
            LIMIT 40
          `)
          .all();
        if (!batch.length) break;

        for (const p of batch) {
          signal?.throwIfAborted();
          try {
            await this.syncOnePlayerBp(p, signal);
            this.state.current_detail = `同步 ${p.key_count}K BP: ${p.username} (${Math.round(p.pp)} pp)${p.bp_truncated ? " [双修穿透]" : ""}`;
          } catch (err) {
            signal?.throwIfAborted();
            if (err?.status === 404) {
              this.stmts.markPlayerBpSynced.run(
                Date.now(),
                "exact",
                0,
                0,
                null,
                p.id,
                p.key_count,
              );
            }
          }
        }
        this.refreshCounters();
      }
    })();

    const trackerTask = (async () => {
      while (true) {
        signal?.throwIfAborted();
        const batch = this.db
          .prepare(`
            SELECT DISTINCT id
            FROM players_mania
            WHERE needs_tracker_sync = 1 AND (qualified = 1 OR (global_rank IS NOT NULL AND global_rank <= 10000))
            ORDER BY (id % 97) ASC, id ASC
            LIMIT 40
          `)
          .all();
        if (!batch.length) break;

        for (const { id } of batch) {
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
            for (const k of [7, 4]) {
              this.stmts.markPlayerTrackerSynced.run(
                JSON.stringify(trackerFields(raw, k)),
                now,
                id,
                k,
              );
            }
          } catch (err) {
            signal?.throwIfAborted();
            const now = Date.now();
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
          }
          await delay(350, undefined, { signal });
        }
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
        try {
          this.state.last_error = null;
          this.seedCatalogFromSnapshot();
          await this.syncCatalogFromApi(signal);
          await this.sweepGlobalTop10k(7, signal);
          await this.sweepGlobalTop10k(4, signal);
          this.bootstrapFromLocalCaches();
          await this.precalculateCatalogBounds(signal, 500);
          await this.sweepAllCountries(7, signal);
          this.bootstrapFromLocalCaches();
          await this.sweepAllCountries(4, signal);
          this.bootstrapFromLocalCaches();
          // Run catalog WASM bounds calculation alongside player BP sync
          await Promise.all([
            this.precalculateCatalogBounds(signal, Infinity),
            this.syncPendingPlayers(signal),
          ]);

          this.state.phase = "standby";
          this.state.phase_label = "4K + 7K 全服同步就绪 · 定时差量巡检中";
          this.state.current_detail = `7K 活跃池 ${this.state.modes[7].qualified_players} 人 · 4K 活跃池 ${this.state.modes[4].qualified_players} 人`;
          this.state.last_cycle_at = new Date().toISOString();
          this.refreshCounters();
          await delay(30 * 60 * 1000, undefined, { signal });
        } catch (err) {
          if (signal.aborted) break;
          this.state.last_error = err.message;
          await delay(30000, undefined, { signal }).catch(() => {});
        }
      }
    })();
  }

  stop() {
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
