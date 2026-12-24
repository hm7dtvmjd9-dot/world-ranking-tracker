/**
 * Universal Cross-Device Cloud Sync (Mac ↔ iPhone ↔ iPad) via Supabase
 * - Uses Luka's single Supabase Auth session (`luka_supabase_session_v1`) shared across ALL tabs & iframes
 * - Automatic JWT refresh via refresh_token
 * - Stores synced state cleanly in RLS-protected `video_biomechanics_records` using namespaced `__sync_*` keys
 *   (strictly `auth.uid() = user_id`, zero destructive migrations, instant cross-device sync!)
 */
(function (global) {
  const CFG_KEY = "luka_supabase_cfg_v1";
  const SESSION_KEY = "luka_supabase_session_v1";
  const DEFAULT_URL = "https://hinsawolwnmomeuvydkw.supabase.co";
  const DEFAULT_ANON = "sb_publishable_rGwcJE-d1qsRA6QTxHeSng_HYLAkXOz";

  const pushTimers = {};

  function getConfig() {
    try {
      const saved = JSON.parse(localStorage.getItem(CFG_KEY) || "null");
      if (saved && saved.url && saved.anonKey) return saved;
    } catch (_) {}
    return { url: DEFAULT_URL, anonKey: DEFAULT_ANON };
  }

  function getSession() {
    try {
      return JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
    } catch (_) {
      return null;
    }
  }

  function saveSession(session) {
    if (session && session.expires_in && !session.expires_at) {
      session.expires_at = Math.floor(Date.now() / 1000) + Number(session.expires_in);
    }
    if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    else localStorage.removeItem(SESSION_KEY);
  }

  function isSignedIn() {
    const s = getSession();
    return Boolean(s && s.access_token && s.user && s.user.id);
  }

  function getEmail() {
    return getSession()?.user?.email || "";
  }

  async function ensureFreshSession() {
    const s = getSession();
    if (!s || !s.access_token) return false;
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = Number(s.expires_at || 0);
    if (exp && nowSec < exp - 120) return true;
    if (!s.refresh_token) return true;
    try {
      const cfg = getConfig();
      const res = await fetch(`${cfg.url}/auth/v1/token?grant_type=refresh_token`, {
        method: "POST",
        headers: { apikey: cfg.anonKey, "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: s.refresh_token }),
      });
      if (!res.ok) {
        saveSession(null);
        return false;
      }
      const refreshed = await res.json();
      saveSession(refreshed);
      return true;
    } catch (_) {
      return false;
    }
  }

  async function signIn(email, password) {
    const cfg = getConfig();
    const res = await fetch(`${cfg.url}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { apikey: cfg.anonKey, "Content-Type": "application/json" },
      body: JSON.stringify({ email: email.trim(), password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error_description || data.msg || "Login fehlgeschlagen");
    saveSession(data);
    return data;
  }

  function signOut() {
    saveSession(null);
  }

  async function pull(syncKey) {
    const ok = await ensureFreshSession();
    if (!ok) return null;
    const cfg = getConfig();
    const s = getSession();
    if (!s?.user?.id) return null;
    try {
      const url = `${cfg.url}/rest/v1/video_biomechanics_records?jump_key=eq.${encodeURIComponent(syncKey)}&select=payload,updated_at&limit=1`;
      const res = await fetch(url, {
        headers: {
          apikey: cfg.anonKey,
          Authorization: `Bearer ${s.access_token}`,
          "Content-Type": "application/json",
        },
        cache: "no-store",
      });
      if (!res.ok) return null;
      const rows = await res.json();
      if (!Array.isArray(rows) || !rows.length) return null;
      return {
        payload: rows[0].payload,
        updated_at: rows[0].updated_at || rows[0].payload?.updated_at || "",
      };
    } catch (_) {
      return null;
    }
  }

  async function pushNow(syncKey, data) {
    const ok = await ensureFreshSession();
    if (!ok) return false;
    const cfg = getConfig();
    const s = getSession();
    if (!s?.user?.id) return false;
    const nowIso = new Date().toISOString();
    try {
      const res = await fetch(`${cfg.url}/rest/v1/video_biomechanics_records?on_conflict=user_id,jump_key`, {
        method: "POST",
        headers: {
          apikey: cfg.anonKey,
          Authorization: `Bearer ${s.access_token}`,
          "Content-Type": "application/json",
          Prefer: "resolution=merge-duplicates,return=minimal",
        },
        body: JSON.stringify({
          user_id: s.user.id,
          jump_key: syncKey,
          competition: "app_cloud_sync",
          payload: { updated_at: nowIso, data },
          updated_at: nowIso,
        }),
      });
      return res.ok;
    } catch (_) {
      return false;
    }
  }

  function pushDebounced(syncKey, data, delayMs = 1100) {
    if (!isSignedIn()) return;
    clearTimeout(pushTimers[syncKey]);
    pushTimers[syncKey] = setTimeout(() => {
      pushNow(syncKey, data).catch(() => {});
    }, delayMs);
  }

  global.CloudSync = {
    getConfig,
    getSession,
    saveSession,
    isSignedIn,
    getEmail,
    ensureFreshSession,
    signIn,
    signOut,
    pull,
    pushNow,
    pushDebounced,
  };
})(window);
