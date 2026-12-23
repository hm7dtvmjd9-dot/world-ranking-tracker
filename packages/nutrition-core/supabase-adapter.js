/**
 * Zero-dependency Supabase REST + Auth + Edge Functions Adapter
 * Works in Browser ESM, Capacitor iOS, and modern runtimes without any bundler.
 */

const CFG_KEY = "luka_supabase_cfg_v1";
const SESSION_KEY = "luka_supabase_session_v1";

export class SupabaseAdapter {
  constructor() {
    this.config = this.loadConfig();
    this.session = this.loadSession();
  }

  loadConfig() {
    try {
      return JSON.parse(localStorage.getItem(CFG_KEY) || "null") || { url: "", anonKey: "" };
    } catch {
      return { url: "", anonKey: "" };
    }
  }

  saveConfig({ url, anonKey }) {
    this.config = { url: (url || "").replace(/\/+$/, ""), anonKey: (anonKey || "").trim() };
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
    this.session = session;
    if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    else localStorage.removeItem(SESSION_KEY);
  }

  isConfigured() {
    return Boolean(this.config.url && this.config.anonKey);
  }

  isConnected() {
    return this.isConfigured() && Boolean(this.session?.access_token);
  }

  getHeaders(extra = {}) {
    const token = this.session?.access_token || this.config.anonKey;
    return {
      apikey: this.config.anonKey,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...extra,
    };
  }

  async signInWithPassword(email, password) {
    if (!this.isConfigured()) throw new Error("Supabase URL & Anon Key zuerst in den Einstellungen eintragen.");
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
    if (!this.isConnected()) throw new Error("Nicht bei Supabase angemeldet.");
    const headers = this.getHeaders(prefer ? { Prefer: prefer } : {});
    const res = await fetch(`${this.config.url}/rest/v1/${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`Supabase REST ${res.status}: ${txt.slice(0, 180)}`);
    }
    if (res.status === 204) return null;
    return await res.json();
  }

  async invokeFunction(fnName, payload = {}, { method = "POST", query = "" } = {}) {
    if (!this.isConnected()) throw new Error("Nicht bei Supabase angemeldet.");
    const q = query ? `?${query}` : "";
    const res = await fetch(`${this.config.url}/functions/v1/${fnName}${q}`, {
      method,
      headers: this.getHeaders(),
      body: method === "GET" ? undefined : JSON.stringify(payload),
    });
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
