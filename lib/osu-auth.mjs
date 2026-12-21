import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';

export class OsuAuth {
  constructor(credentials, fetcher = fetch) {
    this.credentials = credentials;
    this.fetcher = fetcher;
    this.expires = 0;
    this.cooldownUntil = 0;
    this.tokenFile = credentials?.tokenCacheFile || '';
    this.loadCachedToken();
  }
  loadCachedToken() {
    if (!this.tokenFile) return;
    try {
      const saved = JSON.parse(fs.readFileSync(this.tokenFile, 'utf8'));
      if (saved?.accessToken && Number(saved?.expires) > Date.now() + 120000) {
        this.accessToken = saved.accessToken;
        this.expires = Number(saved.expires);
      }
    } catch {}
  }
  saveCachedToken() {
    if (!this.tokenFile || !this.accessToken) return;
    try {
      fs.writeFileSync(
        this.tokenFile,
        JSON.stringify({ accessToken: this.accessToken, expires: this.expires }) + '\n',
        { mode: 0o600 },
      );
    } catch {}
  }
  async token() {
    if (this.expires > Date.now()) return this.accessToken;
    if (!this.pending) this.pending = this.refresh().finally(() => { this.pending = null; });
    return this.pending;
  }
  async refresh() {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.cooldownUntil > Date.now()) {
        await delay(this.cooldownUntil - Date.now());
      }
      const response = await this.fetcher('https://osu.ppy.sh/oauth/token', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ client_id: this.credentials.clientId, client_secret: this.credentials.clientSecret,
          grant_type: 'client_credentials', scope: 'public' }),
        signal: AbortSignal.timeout(45000),
      });
      if (response.status === 429) {
        await response.body?.cancel().catch(() => {});
        const retryHeader = Number(response.headers.get('retry-after'));
        const waitMs = Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader * 1000 : 65000;
        this.cooldownUntil = Date.now() + waitMs;
        if (attempt < 2) continue;
        throw new Error('osu! OAuth returned HTTP 429.');
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error(`osu! OAuth returned HTTP ${response.status}.`);
      }
      const data = await response.json();
      if (!data.access_token || !Number.isFinite(data.expires_in)) throw new Error('Invalid osu! OAuth response.');
      this.accessToken = data.access_token;
      this.expires = Date.now() + Math.max(0, data.expires_in - 60) * 1000;
      this.cooldownUntil = 0;
      this.saveCachedToken();
      return this.accessToken;
    }
  }
}
