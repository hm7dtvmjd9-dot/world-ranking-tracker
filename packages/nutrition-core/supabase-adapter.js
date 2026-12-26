/**
 * Zero-dependency Supabase REST + Auth + Edge Functions Adapter
 * - Pre-configured with Luka's public Project URL & Publishable Key (protected by strict RLS)
 * - Cross-iframe mutex lock on JWT token refresh so sibling iframes never race on single-use refresh tokens!
 * Works identically in Browser ESM, iPhone Safari PWA, and Capacitor iOS.
 */

const CFG_KEY = "luka_supabase_cfg_v1";
const SESSION_KEY = "luka_supabase_session_v1";
const REFRESH_LOCK_KEY = "luka_sb_refresh_lock_v1";

export const DEFAULT_SUPABASE_URL = "https://hinsawolwnmomeuvydkw.supabase.co";
export const DEFAULT_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_rGwcJE-d1qsRA6QTxHeSng_HYLAkXOz";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export class SupabaseAdapter {
  constructor() {
    this.config = this.loadConfig();
    this.session = this.loadSession();
    this._refreshPromise = null;
  }

  loadConfig() {
    try {
      const saved = JSON.parse(localStorage.getItem(CFG_KEY) || "null");
      if (saved && saved.url && saved.anonKey) return saved;
    } catch {}
    return { url: DEFAULT_SUPABASE_URL, anonKey: DEFAULT_SUPABASE_PUBLISHABLE_KEY };
  }

  saveConfig({ url, anonKey }) {
    this.config = {
      url: (url || DEFAULT_SUPABASE_URL).replace(/\/+$/, ""),
      anonKey: (anonKey || DEFAULT_SUPABASE_PUBLISHABLE_KEY).trim(),
    };
    localStorage.setItem(CFG_KEY, JSON.stringify(this.config));
  }

  loadSession() {
    try {
      return JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
    } catch {
      return null;
    }
  }

  saveSession(session) {
    if (session && session.expires_in && !session.expires_at) {
      session.expires_at = Math.floor(Date.now() / 1000) + Number(session.expires_in);
    }
    this.session = session;
    if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    else localStorage.removeItem(SESSION_KEY);
  }

  isConfigured() {
    return Boolean(this.config.url && this.config.anonKey);
  }

  isConnected() {
    this.session = this.loadSession();
    return this.isConfigured() && Boolean(this.session?.access_token);
  }

  getHeaders(extra = {}) {
    this.session = this.loadSession();
    const token = this.session?.access_token || this.config.anonKey;
    return {
      apikey: this.config.anonKey,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...extra,
    };
  }

  async ensureFreshSession(forceRefresh = false) {
    this.session = this.loadSession();
    if (!this.session?.access_token) return false;
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = Number(this.session.expires_at || 0);
    if (!forceRefresh && exp && nowSec < exp - 120) return true;
    if (!this.session.refresh_token) return true;
    if (this._refreshPromise) return this._refreshPromise;

    this._refreshPromise = (async () => {
      try {
        const lockTs = Number(localStorage.getItem(REFRESH_LOCK_KEY) || 0);
        if (lockTs && Date.now() - lockTs < 6000) {
          for (let i = 0; i < 8; i++) {
            await sleep(350);
            const updated = this.loadSession();
            if (updated?.expires_at && Math.floor(Date.now() / 1000) < Number(updated.expires_at) - 120) {
              this.session = updated;
              return true;
            }
          }
        }
        const latest = this.loadSession();
        if (!latest?.refresh_token) return false;
        if (!forceRefresh && latest.expires_at && Math.floor(Date.now() / 1000) < Number(latest.expires_at) - 120) {
          this.session = latest;
          return true;
        }

        localStorage.setItem(REFRESH_LOCK_KEY, String(Date.now()));
        const res = await fetch(`${this.config.url}/auth/v1/token?grant_type=refresh_token`, {
          method: "POST",
          headers: { apikey: this.config.anonKey, "Content-Type": "application/json" },
          body: JSON.stringify({ refresh_token: latest.refresh_token }),
        });
        if (!res.ok) {
          const checkAgain = this.loadSession();
          if (checkAgain && checkAgain.refresh_token !== latest.refresh_token) {
            this.session = checkAgain;
            return true;
          }
          this.saveSession(null);
          return false;
        }
        const refreshed = await res.json();
        this.saveSession(refreshed);
        return true;
      } catch {
        return false;
      } finally {
        localStorage.removeItem(REFRESH_LOCK_KEY);
        this._refreshPromise = null;
      }
    })();

    return this._refreshPromise;
  }

  async signInWithPassword(email, password) {
    if (!this.isConfigured()) throw new Error("Supabase URL & Key fehlen.");
    const res = await fetch(`${this.config.url}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: this.config.anonKey, "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error_description || data.msg || "Login fehlgeschlagen");
    this.saveSession(data);
    return data;
  }

  signOut() {
    this.saveSession(null);
  }

  async rest(path, { method = "GET", body = null, prefer = "" } = {}) {
    await this.ensureFreshSession();
    if (!this.isConnected()) throw new Error("Nicht bei Supabase angemeldet.");
    const headers = this.getHeaders(prefer ? { Prefer: prefer } : {});
    let res = await fetch(`${this.config.url}/rest/v1/${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    if (res.status === 401 && await this.ensureFreshSession(true)) {
      res = await fetch(`${this.config.url}/rest/v1/${path}`, {
        method,
        headers: this.getHeaders(prefer ? { Prefer: prefer } : {}),
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store",
      });
    }
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Supabase REST ${res.status}: ${txt.slice(0, 180)}`);
    }
    if (res.status === 204) return null;
    return await res.json();
  }

  async invokeFunction(fnName, payload = {}, { method = "POST", query = "" } = {}) {
    await this.ensureFreshSession();
    if (!this.isConnected()) throw new Error("Bitte zuerst kurz bei Supabase anmelden.");
    const q = query ? `?${query}` : "";
    let res = await fetch(`${this.config.url}/functions/v1/${fnName}${q}`, {
      method,
      headers: this.getHeaders(),
      body: method === "GET" ? undefined : JSON.stringify(payload),
    });
    if (res.status === 401 && await this.ensureFreshSession(true)) {
      res = await fetch(`${this.config.url}/functions/v1/${fnName}${q}`, {
        method,
        headers: this.getHeaders(),
        body: method === "GET" ? undefined : JSON.stringify(payload),
      });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Edge Function ${fnName} Fehler (${res.status})`);
    return data;
  }

  async upsertBiometrics(row) {
    return this.rest("biometrics_daily?on_conflict=user_id,log_date", {
      method: "POST",
      prefer: "resolution=merge-duplicates,return=representation",
      body: { ...row, user_id: this.session.user.id },
    });
  }
}
