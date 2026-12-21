import { setTimeout as delay } from "node:timers/promises";
import { AsyncLocalStorage } from "node:async_hooks";
import { parseRanking, parseProfile } from "./html.mjs";
import { compactScore, trackerFields } from "./domain.mjs";
import { analyzePlayerAccount } from "./account-analyzer.mjs";
import { OsuAuth } from "./osu-auth.mjs";
import { BeatmapDownloads } from "./beatmap-download.mjs";

export class HttpError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}
export class Sources {
  constructor(
    cache,
    {
      fetcher = fetch,
      osuGap = 900,
      osuApiGap = 350,
      trackerGap = 280,
      timeout = 45000,
      oauth,
      maniaTrackerKey,
      maniaTrackerBackupKey,
      localBeatmapDirectory,
    } = {},
  ) {
    this.cache = cache;
    this.hosts = new Map();
    this.fetcher = fetcher;
    this.localBeatmapDirectory = localBeatmapDirectory;
    this.maniaTrackerKey = maniaTrackerKey || oauth?.maniaTrackerKey || "";
    this.maniaTrackerBackupKey = maniaTrackerBackupKey || oauth?.maniaTrackerBackupKey || "";
    this.auth = oauth?.clientId && oauth?.clientSecret ? new OsuAuth(oauth, fetcher) : null;
    this.gaps = { "osu.ppy.sh": osuGap, "api.mania-tracker.com": trackerGap };
    this.gaps["api.mania-tracker.com:public"] = 26000; // Official publicApiKey bucket = 60 users/min (25 users / 26s = 57.7/min, zero 429s)
    this.gaps['osu.ppy.sh:api'] = Math.min(osuApiGap, osuGap);
    this.gaps['osu.ppy.sh:maps'] = 200;
    this.timeout = timeout;
    this.requests = 0;
    this.hits = 0;
    this.foregroundActive = 0;
    this.fgStore = new AsyncLocalStorage();
    this.bpReservations = { api: 0, web: 0 };
    this.bpRequests = { api: 0, web: 0 };
    this.beatmapDownloads = new BeatmapDownloads(this);
  }
  async withForeground(fn) {
    this.foregroundActive++;
    try {
      return await this.fgStore.run(true, fn);
    } finally {
      this.foregroundActive = Math.max(0, this.foregroundActive - 1);
    }
  }
  host(name) {
    if (!this.hosts.has(name))
      this.hosts.set(name, {
        tail: Promise.resolve(),
        fgTail: Promise.resolve(),
        next: 0,
        fgNext: 0,
        blocked: 0,
        base: this.gaps[name] ?? 300,
        gap: this.gaps[name] ?? 300,
      });
    return this.hosts.get(name);
  }
  downloadBeatmap(entry, signal) {
    return this.beatmapDownloads.download(entry, signal);
  }
  async slot(host, signal) {
    const state = this.host(host);
    // Priority fast-lane for interactive foreground requests (jumps ahead of background crawler queue)
    if (this.fgStore.getStore() === true) {
      const previousFg = state.fgTail;
      let releaseFg;
      state.fgTail = new Promise((resolve) => {
        releaseFg = resolve;
      });
      try {
        await previousFg;
        signal?.throwIfAborted();
        const blockRem = state.blocked - Date.now();
        if (blockRem > 6000) {
          throw new HttpError(
            `osu! 官方接口触发短时限流保护，请等待约 ${Math.ceil(blockRem / 1000)} 秒后再试。`,
            429,
          );
        }
        while (Math.max(state.fgNext, state.blocked) > Date.now())
          await delay(
            Math.max(1, Math.max(state.fgNext, state.blocked) - Date.now()),
            undefined,
            { signal },
          );
        const fgGap = Math.min(state.base, 120);
        state.fgNext = Date.now() + fgGap;
        state.next = Math.max(state.next, state.fgNext);
      } finally {
        releaseFg();
      }
      return;
    }

    const previous = state.tail;
    let release;
    state.tail = new Promise((resolve) => {
      release = resolve;
    });
    try {
      await previous;
      signal?.throwIfAborted();
      // Recheck cooldown after waiting: another in-flight request may return 429.
      while (Math.max(state.next, state.blocked) > Date.now())
        await delay(
          Math.max(1, Math.max(state.next, state.blocked) - Date.now()),
          undefined,
          { signal },
        );
      state.next = Date.now() + state.gap;
    } finally {
      release();
    }
  }
  async request(url, { signal, type = "json", headers = {}, partial = false, details = false,
    timeout = this.timeout, attempts = 4 } = {}) {
    const host = new URL(url).hostname;
    const isApi = url.startsWith('https://osu.ppy.sh/api/v2/');
    const isTrackerPublic = url.startsWith('https://api.mania-tracker.com/api/public/v1/');
    const queueHost = isApi
      ? `${host}:api`
      : isTrackerPublic
        ? `${host}:public`
        : url.startsWith('https://osu.ppy.sh/osu/')
          ? `${host}:maps`
          : host;
    for (let attempt = 0; attempt < attempts; attempt++) {
      signal?.throwIfAborted();
      await this.slot(queueHost, signal);
      try {
        const authorization =
          isApi && this.auth
            ? { Authorization: `Bearer ${await this.auth.token()}` }
            : isTrackerPublic && this.maniaTrackerKey
              ? { Authorization: `Bearer ${this.maniaTrackerKey}` }
              : {};
        this.requests++;
        const response = await this.fetcher(url, {
          headers: {
            ...authorization,
            ...(isApi ? { 'x-api-version': '20220705' } : {}),
            "User-Agent": "mania-7k-pp-helper/1.0 (local research tool)",
            Accept: type === "json" ? "application/json" : "*/*",
            ...headers,
          },
          signal: AbortSignal.any([
            ...(signal ? [signal] : []),
            AbortSignal.timeout(timeout),
          ]),
        });
        if (!response.ok) {
          let bodyRetryMs = 0;
          if (response.status === 429 && !response.headers.get("retry-after")) {
            try {
              const errJson = JSON.parse(await response.text());
              bodyRetryMs = Number(errJson?.retryAfterMs) || (Number(errJson?.retry_after) * 1000) || 0;
            } catch {}
          } else {
            await response.body?.cancel();
          }
          if (response.status === 401 && isApi && this.auth && attempt < attempts - 1) {
            this.auth.expires = 0;
            continue;
          }
          if (
            [429, 500, 502, 503, 504].includes(response.status) &&
            attempt < attempts - 1
          ) {
            const retry = response.headers.get("retry-after");
            const retryMs = retry
              ? Number.isFinite(Number(retry))
                ? Number(retry) * 1000
                : Date.parse(retry) - Date.now()
              : bodyRetryMs;
            const pause = Math.min(
              120000,
              Math.max(1500 * 2 ** attempt, (retryMs || 0) + 2000),
            );
            const blockUntil = Date.now() + pause;
            const state = this.host(queueHost);
            state.blocked = Math.max(state.blocked, blockUntil);
            if (response.status === 429) {
              state.gap = Math.min(4000, Math.max(state.gap * 1.5, 700));
              // Cloudflare Error 1015 applies across the entire osu.ppy.sh zone: silence all sibling queues!
              if (host === "osu.ppy.sh") {
                for (const qName of ["osu.ppy.sh", "osu.ppy.sh:api", "osu.ppy.sh:maps"]) {
                  const sib = this.host(qName);
                  sib.blocked = Math.max(sib.blocked, blockUntil);
                }
              }
              if (this.fgStore.getStore() === true && pause > 6000) {
                throw new HttpError(
                  `osu! 官方接口触发短时限流保护，请等待约 ${Math.ceil(pause / 1000)} 秒后再试。`,
                  429,
                );
              }
            }
            await delay(pause, undefined, { signal });
            continue;
          }
          throw new HttpError(
            `${host} returned HTTP ${response.status}.`,
            response.status,
          );
        }
        const state = this.host(queueHost);
        state.gap = Math.max(state.base, state.gap * 0.98);
        if (partial && response.status !== 206) {
          await response.body?.cancel();
          throw new HttpError('Mirror does not support partial downloads.', response.status);
        }
        if (type === "bytes") {
          const bytes = Buffer.from(await response.arrayBuffer());
          return details ? { bytes, url: response.url, range: response.headers.get('content-range') } : bytes;
        }
        if (type === "text") return await response.text();
        const text = await response.text();
        try {
          return JSON.parse(text);
        } catch {
          throw new Error(
            `${host} returned a non-JSON response. Please retry later.`,
          );
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof HttpError || attempt === attempts - 1) throw error;
        await delay(1000 * 2 ** attempt, undefined, { signal });
      }
    }
  }
  cached(key, ttl, loader) {
    const cached = this.cache.get(key, ttl);
    if (cached !== null) {
      this.hits++;
      return Promise.resolve(cached);
    }
    return this.cache.memo(key, ttl, loader);
  }
  ranking(page, signal, refresh, keys = 7) {
    const k = keys === 4 ? 4 : 7;
    const variant = `${k}k`;
    const hybridPrefix = k === 4 ? "ranking-hybrid4-v1" : "ranking-hybrid7-v1";
    const webPrefix = k === 4 ? "ranking-4k-v1" : "ranking-v1";
    if (this.auth) return this.cached(`${hybridPrefix}:${page}`, refresh ? 0 : 3600000, async () => {
      const route = this.chooseBpRoute();
      if (route === 'web') {
        const rows = parseRanking(await this.request(
          `https://osu.ppy.sh/rankings/mania/global/performance?variant=${variant}&page=${page}`,
          {signal,type:'text',timeout:12000,attempts:2}));
        if (rows[0].rank !== (page - 1) * 50 + 1) throw new Error('Invalid public ranking page.');
        return rows;
      }
      const data = await this.request(
        `https://osu.ppy.sh/api/v2/rankings/mania/performance?variant=${variant}&cursor[page]=${page}`, { signal });
      if (!Array.isArray(data.ranking) || !data.ranking.length) throw new Error(`The osu! ${k}K rankings are unavailable.`);
      return data.ranking.map((stats, i) => {
        if (!Number.isFinite(stats.pp) || !stats.user?.id) throw new Error(`Invalid osu! ${k}K ranking statistics.`);
        return { id: stats.user.id, username: stats.user.username,
          rank: (page - 1) * 50 + i + 1, profile_rank: stats.global_rank,
          pp: stats.pp, rounded_pp: stats.pp, avatar: stats.user.avatar_url,
          country: stats.user.country_code, country_name: stats.user.country?.name || '',
          accuracy: stats.hit_accuracy ?? stats.accuracy * 100, play_count: stats.play_count,
          ranked_score: stats.ranked_score, ss: (stats.grade_counts?.ss || 0) + (stats.grade_counts?.ssh || 0),
          s: (stats.grade_counts?.s || 0) + (stats.grade_counts?.sh || 0), a: stats.grade_counts?.a || 0 };
      });
    });
    return this.cached(
      `${webPrefix}:${page}`,
      refresh ? 0 : 3600000,
      async () => {
        const html = await this.request(
          `https://osu.ppy.sh/rankings/mania/global/performance?variant=${variant}&page=${page}`,
          { signal, type: "text" },
        );
        const rows = parseRanking(html);
        if (rows[0].rank !== (page - 1) * 50 + 1)
          throw new Error(
            `Ranking page ${page} did not contain the requested ranks.`,
          );
        return rows;
      },
    );
  }
  profile(id, signal, refresh, keys = 7) {
    const k = keys === 4 ? 4 : 7;
    const prefix = k === 4 ? "profile-4k-v1" : "profile-v1";
    return this.cached(`${prefix}:${id}`, refresh ? 0 : 3600000, async () =>
      parseProfile(
        await this.request(`https://osu.ppy.sh/users/${id}/mania`, {
          signal,
          type: "text",
        }),
        id,
        { keys: k },
      ),
    );
  }
  async resolveProfiles(players, signal, refresh, keys = 7) {
    if (!this.auth) return;
    const variant = `${keys === 4 ? 4 : 7}k`;
    const missing = players.filter(p => !Number.isFinite(p.pp));
    const batches = [];
    for (let i=0;i<missing.length;i+=50) batches.push(missing.slice(i,i+50));
    await Promise.all(batches.map(async batch => {
      const ids = batch.map(p=>p.id).sort((a,b)=>a-b);
      try {
        const users = await this.cached(`users-mania-v1:${ids.join(',')}`, refresh ? 0 : 3600000, async () => {
          const query = new URLSearchParams({include_variant_statistics:'true'});
          for (const id of ids) query.append('ids[]',id);
          const data = await this.request(`https://osu.ppy.sh/api/v2/users?${query}`, {signal,timeout:12000,attempts:2});
          if (!Array.isArray(data.users)) throw new Error('Invalid batch user response.');
          return data.users;
        });
        for (const player of batch) {
          const user=users.find(u=>u.id===player.id);
          const stats=user?.statistics_rulesets?.mania?.variants?.find(v=>v.variant===variant);
          if (Number.isFinite(stats?.pp)) Object.assign(player,{pp:stats.pp,profile_rank:stats.global_rank,avatar:user.avatar_url});
        }
      } catch(error) { signal?.throwIfAborted(); /* Individual profiles remain a fallback. */ }
    }));
  }
  tracker(id, signal, refresh, keys = 7) {
    const k = keys === 4 ? 4 : 7;
    const key = k === 4 ? `tracker-4k-v1:${id}` : `tracker-v1:${id}`;
    return this.cached(key, refresh ? 0 : 21600000, async () => {
      const raw = await this.cached(`tracker-raw-v1:${id}`, refresh ? 0 : 21600000, () =>
        this.request(
          `https://api.mania-tracker.com/api/profiles/${id}/skills`,
          { signal, timeout: 10000, attempts: 2 },
        ),
      );
      return trackerFields(raw, k);
    });
  }
  chooseBpRoute() {
    if (!this.auth) return 'web';
    const available = route => {
      const state = this.host(route === 'api' ? 'osu.ppy.sh:api' : 'osu.ppy.sh');
      return Math.max(Date.now(), state.next, state.blocked, this.bpReservations[route]);
    };
    const api = available('api'), web = available('web');
    const route = api <= web ? 'api' : 'web';
    const state = this.host(route === 'api' ? 'osu.ppy.sh:api' : 'osu.ppy.sh');
    // Reserve before yielding so simultaneous workers choose different capacity.
    this.bpReservations[route] = (route === 'api' ? api : web) + state.gap;
    return route;
  }
  async best(id, signal, refresh, onPage = () => {}, keys = 7) {
    const k = keys === 4 ? 4 : 7;
    const completeKey = k === 4 ? `best-top50-4k-v3:${id}` : `best-top50-v3:${id}`;
    const pagePrefix = k === 4 ? "best-page-top50-4k-v3" : "best-page-top50-v3";
    const cached = refresh ? null : this.cache.get?.(completeKey, 21600000);
    if (cached?.bp_complete) {
      this.hits++;
      onPage(cached.scores.length);
      return cached;
    }
    const all = [],
      seen = new Set();
    let pages = 0;
    try {
      for (let offset = 0; offset < 50; offset += 50) {
        signal?.throwIfAborted();
        const rows = await this.cached(
          `${pagePrefix}:${id}:${offset}`,
          refresh ? 0 : 21600000,
          async () => {
            signal?.throwIfAborted();
            const route = this.chooseBpRoute();
            this.bpRequests[route]++;
            const scores = await this.request(
              `https://osu.ppy.sh/${route === 'api' ? 'api/v2/' : ''}users/${id}/scores/best?mode=mania&limit=50&legacy_only=0&offset=${offset}`,
              { signal },
            );
            if (!Array.isArray(scores))
              throw new Error(
                "The osu! best-performance response is unavailable.",
              );
            return scores.slice(0, 50).map((s, idx) => compactScore(s, offset + idx, k));
          },
        );
        pages++;
        onPage(all.length + rows.length);
        for (const row of rows) {
          if (!row.score_id || seen.has(String(row.score_id)))
            throw new Error(
              "Repeated or invalid BP page; pagination stopped to avoid double counting.",
            );
          seen.add(String(row.score_id));
          all.push(row);
        }
        if (rows.length <= 50) {
          const result = { scores: all, bp_complete: true, bp_pages: pages, bp_limit: 50 };
          this.cache.set?.(completeKey, result);
          return result;
        }
      }
      throw new Error(
        "The source exceeded the requested top 50 best performances.",
      );
    } catch (error) {
      signal?.throwIfAborted();
      return {
        scores: all,
        bp_complete: false,
        bp_pages: pages,
        bp_error: error.message,
      };
    }
  }
  lookupPlayer(rawQuery, signal) {
    return analyzePlayerAccount(this, { user: rawQuery }, signal);
  }
  analyzePlayer(options, signal) {
    return analyzePlayerAccount(this, options, signal);
  }
}
