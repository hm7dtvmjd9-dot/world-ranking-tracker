/**
 * Master Application State & Routing Controller
 */
const App = (() => {
  const state = {
    activeTab: 'daily',
    athletes: [],
    previousAthletesMap: {},
    lukaHistory: null,
    trainingLogs: [],
    trainingInsights: null,
    venuesData: null,
    rankingsArchive: null,
    athletesDatabase: null,
    competitionsDatabase: null,
    calendarData: null,
    topJumpVenues: null,
    dlv1080Bundle: null,

    // Tab 1 filters
    cutoffSpots: 36,
    selectedNation: 'ALL',
    searchQuery: '',
    expandedRowId: null,

    // Tab 3 Period Settings (Default: Hallen-EM 2027 Preset)
    isHallenEmPreset: true,
    periodFieldSize: 18,
    periodMaxPerNation: 3,
    periodScope: 'europe', // 'global' | 'europe'
    periodMode: 'toplist', // 'ranking' | 'toplist'
    periodStartDate: '2026-11-01',
    periodEntryStandard: 8.17,
    periodStandardStartDate: '2026-02-22',
    expandedPeriodRowId: null
  };

  async function init() {
    initTheme();
    setupNavigation();
    setupFilters();
    setupPeriodControls();
    registerServiceWorker();
    checkIosPwa();

    // Support direct deep links like index.html?tab=nutrition or index.html?tab=readiness
    const reqTab = new URLSearchParams(window.location.search).get('tab') || (window.location.hash || '').replace('#', '');
    const validTabs = ['daily', 'readiness', 'nutrition', 'bioclock', 'mental', 'analytics', 'rankings', 'qualification', 'venues', 'trainingplan', 'videobio'];
    state.activeTab = validTabs.includes(reqTab) ? reqTab : 'daily';
    switchTab(state.activeTab);
    updateAccountPill();
    syncPrefsFromCloud();

    // Cross-iframe messaging: Home Overview clicks, Auth changes, Nutrition live summary
    window.addEventListener('message', (e) => {
      if (!e.data) return;
      if (e.data.type === 'NAVIGATE_TAB' && e.data.tab) {
        switchTab(e.data.tab);
        if (e.data.tab === 'nutrition' && e.data.screen) {
          const nf = document.getElementById('nutritionEmbedFrame');
          if (nf && nf.contentWindow) {
            try { nf.contentWindow.postMessage({ type: 'SWITCH_SCREEN', screen: e.data.screen }, '*'); } catch (_) {}
          }
        }
      } else if (e.data.type === 'OPEN_ACCOUNT_MODAL') {
        openAccountModal();
      } else if (e.data.type === 'AUTH_CHANGED') {
        updateAccountPill();
        broadcastToAllFrames({ type: 'AUTH_CHANGED' });
        syncPrefsFromCloud();
        if (window.VenuesModule && VenuesModule.syncTriageFromCloud) VenuesModule.syncTriageFromCloud(false);
      } else if (e.data.type === 'NUTRITION_SUMMARY' && e.data.summary) {
        const df = document.getElementById('dailyEmbedFrame');
        if (df && df.contentWindow) {
          try { df.contentWindow.postMessage({ type: 'NUTRITION_SUMMARY', summary: e.data.summary }, '*'); } catch (_) {}
        }
      }
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && window.CloudSync && CloudSync.isSignedIn()) {
        syncPrefsFromCloud();
        broadcastToAllFrames({ type: 'FORCE_CLOUD_SYNC' });
        if (window.VenuesModule && VenuesModule.syncTriageFromCloud) VenuesModule.syncTriageFromCloud(false);
      }
    });

    // Auto-bootstrap data
    await loadInitialData();
  }

  function broadcastToAllFrames(msg) {
    ['dailyEmbedFrame', 'readinessEmbedFrame', 'nutritionEmbedFrame'].forEach(id => {
      const f = document.getElementById(id);
      if (f && f.contentWindow) {
        try { f.contentWindow.postMessage(msg, '*'); } catch (_) {}
      }
    });
  }

  function updateAccountPill() {
    const btn = document.getElementById('uAccountSyncBtn');
    const lbl = document.getElementById('uAccountSyncLabel');
    const signedIn = window.CloudSync && CloudSync.isSignedIn();
    if (btn) btn.classList.toggle('connected', Boolean(signedIn));
    if (lbl) lbl.textContent = signedIn ? 'Sync aktiv' : 'Login';
  }

  async function syncPrefsFromCloud() {
    if (!window.CloudSync || !CloudSync.isSignedIn()) return;
    try {
      const rec = await CloudSync.pull('__sync_prefs_v1__');
      const remoteTheme = rec?.payload?.data?.theme;
      const remoteTs = rec?.updated_at || '';
      const localTs = localStorage.getItem('luka_prefs_updated_at') || '';
      if (remoteTheme && (!localTs || remoteTs > localTs)) {
        localStorage.setItem('luka_prefs_updated_at', remoteTs);
        applyThemePreset(remoteTheme, { skipCloud: true });
      }
    } catch (_) {}
  }

  function openAccountModal() {
    const modal = document.getElementById('uAccountModal');
    if (!modal) return;
    const signedIn = window.CloudSync && CloudSync.isSignedIn();
    const loginForm = document.getElementById('uAccountLoginForm');
    const loggedInBox = document.getElementById('uAccountLoggedInActions');
    const st = document.getElementById('uAccountStatusText');
    const fb = document.getElementById('uAccountFeedback');
    if (fb) fb.textContent = '';
    if (signedIn) {
      if (loginForm) loginForm.style.display = 'none';
      if (loggedInBox) loggedInBox.style.display = 'flex';
      if (st) st.innerHTML = `Verbunden als <strong>${CloudSync.getEmail()}</strong>. Alle Änderungen (Food-Log, Supplements, Checkliste, Notizen, Meetings & Design) werden automatisch zwischen Laptop & iPhone synchronisiert.`;
    } else {
      if (loginForm) loginForm.style.display = 'flex';
      if (loggedInBox) loggedInBox.style.display = 'none';
      if (st) st.textContent = 'Einmalig mit E-Mail & Passwort anmelden (Supabase URL & Key sind schon vorbelegt). Danach synchronisieren alle Tabs & Geräte automatisch.';
    }
    modal.classList.add('open');
  }

  function closeAccountModal() {
    const modal = document.getElementById('uAccountModal');
    if (modal) modal.classList.remove('open');
  }

  async function submitAccountLogin() {
    const email = (document.getElementById('uModalEmail')?.value || '').trim();
    const pass = document.getElementById('uModalPass')?.value || '';
    const fb = document.getElementById('uAccountFeedback');
    if (!email || !pass) {
      if (fb) fb.textContent = 'Bitte E-Mail und Passwort eingeben.';
      return;
    }
    if (fb) fb.textContent = 'Melde an...';
    try {
      await CloudSync.signIn(email, pass);
      updateAccountPill();
      if (fb) fb.textContent = '✓ Verbunden! Synchronisiere alle Daten...';
      await forceCloudSyncAll();
      openAccountModal();
    } catch (err) {
      if (fb) fb.textContent = 'Fehler: ' + err.message;
    }
  }

  async function forceCloudSyncAll() {
    const fb = document.getElementById('uAccountFeedback');
    if (fb) fb.textContent = 'Synchronisiere mit Supabase...';
    await syncPrefsFromCloud();
    broadcastToAllFrames({ type: 'AUTH_CHANGED' });
    broadcastToAllFrames({ type: 'FORCE_CLOUD_SYNC' });
    if (window.VenuesModule && VenuesModule.syncTriageFromCloud) {
      await VenuesModule.syncTriageFromCloud(true).catch(() => {});
    }
    if (fb) fb.textContent = '✓ Alle Geräte-Daten sind auf dem neuesten Stand!';
  }

  function logoutAccount() {
    if (window.CloudSync) CloudSync.signOut();
    updateAccountPill();
    broadcastToAllFrames({ type: 'AUTH_CHANGED' });
    openAccountModal();
  }

  function initTheme() {
    const savedPreset = localStorage.getItem('luka_nutrition_theme_v1') || localStorage.getItem('theme_preset_v2');
    if (savedPreset === 'olympic-light' || savedPreset === 'calm' || savedPreset === 'light') {
      applyThemePreset('olympic-light');
      return;
    }
    applyThemePreset('olympic-dark');
  }

  function broadcastThemeToFrames(preset) {
    broadcastToAllFrames({ type: 'SET_THEME', theme: preset });
  }

  function applyThemePreset(preset, { skipCloud = false } = {}) {
    const valid = (preset === 'olympic-light' || preset === 'calm' || preset === 'light') ? 'olympic-light' : 'olympic-dark';
    document.documentElement.setAttribute('data-theme', valid);
    localStorage.setItem('luka_nutrition_theme_v1', valid);
    localStorage.setItem('theme_preset_v2', valid);
    if (!skipCloud) {
      localStorage.setItem('luka_prefs_updated_at', new Date().toISOString());
      if (window.CloudSync && CloudSync.isSignedIn()) {
        CloudSync.pushDebounced('__sync_prefs_v1__', { theme: valid }, 600);
      }
    }

    document.querySelectorAll('.u-theme-pill').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-set-theme') === valid);
    });

    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', valid === 'olympic-light' ? '#F5F3EF' : '#080D14');
    }

    applyTheme(valid === 'olympic-light' ? 'light' : 'dark');
    broadcastThemeToFrames(valid);
  }

  function setThemePreset(preset) {
    applyThemePreset(preset);
    renderCurrentTab();
  }

  function applyTheme(theme) {
    const btn = document.getElementById('themeToggleBtn');
    const icon = document.getElementById('themeToggleIcon');
    if (theme === 'light') {
      document.documentElement.classList.add('light-theme');
      document.documentElement.classList.remove('dark');
      if (icon) icon.textContent = '🌙';
      else if (btn) btn.innerHTML = '<span id="themeToggleIcon">🌙</span>';
      if (btn) btn.title = 'Zu Dark Mode wechseln';
      if (window.Chart) {
        Chart.defaults.color = '#334155';
        Chart.defaults.borderColor = 'rgba(148, 163, 184, 0.28)';
      }
    } else {
      document.documentElement.classList.remove('light-theme');
      document.documentElement.classList.add('dark');
      if (icon) icon.textContent = '☀️';
      else if (btn) btn.innerHTML = '<span id="themeToggleIcon">☀️</span>';
      if (btn) btn.title = 'Zu Light Mode wechseln';
      if (window.Chart) {
        Chart.defaults.color = '#94a3b8';
        Chart.defaults.borderColor = 'rgba(51, 65, 85, 0.45)';
      }
    }
    localStorage.setItem('theme_preference', theme);
  }

  function toggleTheme() {
    const cur = document.documentElement.getAttribute('data-theme') || 'olympic-dark';
    setThemePreset(cur === 'olympic-dark' ? 'olympic-light' : 'olympic-dark');
  }

  async function loadInitialData() {
    showSyncBadge('Lade Daten...', 'text-slate-400');

    // 1. Rankings Data
    try {
      const res = await fetch('./data/ranking_latest.json?t=' + Date.now());
      if (res.ok) {
        const rawJson = await res.json();
        const rawList = rawJson.athletes || (Array.isArray(rawJson) ? rawJson : []);
        state.athletes = rawList.map((ath, idx) => {
          const meetings = ath.counted_competitions || ath.countingMeetings || [];
          let sb = 0;
          meetings.forEach(m => {
            const markVal = parseFloat(m.mark);
            if (!isNaN(markVal) && markVal > sb) sb = markVal;
          });

          return {
            id: ath.profile_url || ath.athlete_id || 'ath-' + idx,
            originalRank: parseInt(ath.rank) || idx + 1,
            name: ath.name || '',
            nation: ath.country || ath.nation || '',
            dob: ath.dob || '',
            sb: sb > 0 ? sb : null,
            totalScore: parseInt(ath.ranking_score || ath.total_score || 0),
            countingMeetings: meetings.map(c => {
              let cleanWind = c.wind;
              if (cleanWind !== null && cleanWind !== undefined && cleanWind !== '') {
                const s = String(cleanWind).replace('m/s', '').trim();
                const nw = parseFloat(s);
                if (!isNaN(nw)) {
                  let val = nw;
                  if (Math.abs(nw) >= 10 && !String(cleanWind).includes('m/s')) {
                    val = nw / 10;
                  }
                  if (Math.abs(val) < 0.01) {
                    cleanWind = '0.0 m/s';
                  } else {
                    cleanWind = (val > 0 ? '+' : '') + val.toFixed(1) + ' m/s';
                  }
                }
              }
              return { ...c, wind: cleanWind };
            })
          };
        });
      }
    } catch (e) {
      console.warn('Rankings auto-load fallback', e);
    }

    // 2. Previous Week Data for WoW
    try {
      const resPrev = await fetch('./data/ranking_previous.json?t=' + Date.now());
      if (resPrev.ok) {
        const prevJson = await resPrev.json();
        const prevList = prevJson.athletes || (Array.isArray(prevJson) ? prevJson : []);
        state.previousAthletesMap = {};
        prevList.forEach((a, idx) => {
          const aName = (a.name || '').toLowerCase();
          if (aName) {
            state.previousAthletesMap[aName] = {
              rank: parseInt(a.rank) || (idx + 1),
              score: parseInt(a.ranking_score || a.total_score) || 0
            };
          }
        });
      }
    } catch (e) {}

    // 3. Luka History Data
    try {
      const resHist = await fetch('./data/luka_history.json?t=' + Date.now());
      if (resHist.ok) {
        state.lukaHistory = await resHist.json();
      }
    } catch (e) {}

    // 4. Training Insights & Authentic Logs
    const defaultSheetsUrl = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vTc8yM5su18QpGZUFRo2nU7NBU_2AjJMZPInRnFdhq32akr_LanQmgAEBaIXSCoIENSU0qt0dFTFNhj/pub?output=csv';
    const customSheetsUrl = localStorage.getItem('googleSheetsCsvUrl') || localStorage.getItem('sheets_url_key') || defaultSheetsUrl;
    if (customSheetsUrl) {
      try {
        const bustUrl = customSheetsUrl + (customSheetsUrl.includes('?') ? '&' : '?') + '_t=' + Date.now();
        const resSheet = await fetch(bustUrl);
        if (resSheet.ok) {
          const csvText = await resSheet.text();
          state.trainingLogs = AnalyticsModule.parseCsvTrainingLogs(csvText);
          showSheetsBadge(`Live Sheets (${state.trainingLogs.length})`, 'text-emerald-400');
        }
      } catch (e) {
        console.warn('Google sheets live fetch error', e);
      }
    }

    if (!state.trainingLogs || state.trainingLogs.length === 0) {
      try {
        const resFull = await fetch('./data/training_logs_full.json?t=' + Date.now());
        if (resFull.ok) {
          const fullJson = await resFull.json();
          state.trainingLogs = fullJson.training_logs || [];
          showSheetsBadge(`Lokal (${state.trainingLogs.length})`, 'text-cyan-400');
        }
      } catch (e) {
        console.warn('Fallback to full training logs failed', e);
      }
    }

    if (!state.trainingLogs || state.trainingLogs.length === 0) {
      try {
        const resSample = await fetch('./data/training_sample.json?t=' + Date.now());
        if (resSample.ok) {
          const sampleJson = await resSample.json();
          state.trainingLogs = sampleJson.training_logs || sampleJson.sessions || [];
        }
      } catch (e) {}
    }

    try {
      const resInsights = await fetch('./data/training_insights.json?t=' + Date.now());
      if (resInsights.ok) {
        state.trainingInsights = await resInsights.json();
      }
    } catch (e) {}

    // 5. Venues Database
    try {
      const resVenues = await fetch('./data/venues_database.json?t=' + Date.now());
      if (resVenues.ok) {
        state.venuesData = await resVenues.json();
      }
    } catch (e) {}

    // 6. Rankings Archive (Time-Travel Snapshots)
    try {
      const resArch = await fetch('./data/rankings_archive.json?t=' + Date.now());
      if (resArch.ok) {
        state.rankingsArchive = await resArch.json();
      }
    } catch (e) {
      console.warn('Rankings archive auto-load fallback', e);
    }

    // 7. Athletes Database (Top 100 Head-to-Head & Meeting Records)
    try {
      const resDb = await fetch('./data/athletes_database.json?t=' + Date.now());
      if (resDb.ok) {
        state.athletesDatabase = await resDb.json();
      }
    } catch (e) {
      console.warn('Athletes database auto-load fallback', e);
    }

    // 8. Competitions Database (1,236 International Meetings & Results)
    try {
      const resCdb = await fetch('./data/competitions_database.json?t=' + Date.now());
      if (resCdb.ok) {
        state.competitionsDatabase = await resCdb.json();
      }
    } catch (e) {
      console.warn('Competitions database auto-load fallback', e);
    }

    // 9. Official Calendar 2027 (WIT & WA Tour Grounded)
    try {
      const resCal = await fetch('./data/calendar_2027.json?t=' + Date.now());
      if (resCal.ok) {
        state.calendarData = await resCal.json();
      }
    } catch (e) {
      console.warn('Calendar 2027 auto-load fallback', e);
    }

    // 10. DLV Biomechanics (68 PDFs incl. Simon Ehammer) & 1080 Sprint Bundle (87 runs)
    try {
      const resDlv = await fetch('./data/dlv_1080_bundle.json?t=' + Date.now());
      if (resDlv.ok) {
        state.dlv1080Bundle = await resDlv.json();
      }
    } catch (e) {
      console.warn('DLV & 1080 bundle auto-load fallback', e);
    }

    // 11. Weekly Scraper Briefing
    try {
      const resWb = await fetch('./data/weekly_scraper_briefing.json?t=' + Date.now());
      if (resWb.ok) {
        state.weeklyBriefing = await resWb.json();
      }
    } catch (e) {
      console.warn('Weekly briefing auto-load fallback', e);
    }

    // 11b. Top Jump Venues (10 Gute Sprunganlagen)
    try {
      const resTv = await fetch('./data/top_jump_venues.json?t=' + Date.now());
      if (resTv.ok) {
        state.topJumpVenues = await resTv.json();
      }
    } catch (e) {
      console.warn('Top jump venues auto-load fallback', e);
    }

    // 12. Cross-Device Meeting Triage State Sync
    if (window.VenuesModule && VenuesModule.syncTriageFromCloud) {
      try {
        await VenuesModule.syncTriageFromCloud(false);
      } catch (e) {
        console.warn('Meeting triage cloud sync skipped', e);
      }
    }

    showSyncBadge('Live WA (' + state.athletes.length + ')', 'text-emerald-400');
    updateDataFreshnessCockpit(state);
    renderCurrentTab();
  }

  function updateDataFreshnessCockpit(state) {
    const todayStr = new Date().toISOString().split('T')[0];

    // 1. World Ranking Freshness (Latest official Tuesday snapshot)
    const rankingDot = document.getElementById('rankingFreshnessDot');
    const rankingDate = document.getElementById('rankingFreshnessDate');
    const latestDate = (state.rankingsArchive && state.rankingsArchive.snapshots && state.rankingsArchive.snapshots.length > 0)
      ? state.rankingsArchive.snapshots.filter(s => !s.is_prognosis && !s.isPrognosis && s.date <= todayStr).slice(-1)[0]?.date || '2026-10-13'
      : '2026-10-13';
    
    const parts = latestDate.split('-');
    const formatted = parts.length === 3 ? `${parts[2]}.${parts[1]}.${parts[0]}` : latestDate;
    const waShort = parts.length === 3 ? `${parts[2]}.${parts[1]}.` : '13.10.';

    if (rankingDate && rankingDot) {
      rankingDate.textContent = formatted;
      rankingDot.className = 'w-2 h-2 rounded-full bg-emerald-400';
      rankingDate.className = 'font-bold text-emerald-300';
    }

    // 2. Meeting Kalender Freshness
    const meetingsDot = document.getElementById('meetingsFreshnessDot');
    const meetingsText = document.getElementById('meetingsFreshnessText');
    if (meetingsText && meetingsDot) {
      meetingsDot.className = 'w-2 h-2 rounded-full bg-cyan-400';
      meetingsText.textContent = '15.10 Live (DL & Meisterschaften)';
      meetingsText.className = 'font-bold text-cyan-300';
    }

    // 3. Google Sheets Freshness
    const sheetsDot = document.getElementById('sheetsFreshnessDot');
    const sheetsDate = document.getElementById('sheetsFreshnessDate');
    const logs = state.trainingLogs || [];
    const latestLog = logs.length > 0 ? logs[logs.length - 1] : null;
    const latestLogDate = latestLog ? latestLog.date : '2026-10-14';
    const sParts = latestLogDate.split('-');
    const sFormatted = sParts.length === 3 ? `${sParts[2]}.${sParts[1]}.${sParts[0]}` : latestLogDate;
    const sheetShort = sParts.length === 3 ? `${sParts[2]}.${sParts[1]}.` : '14.10.';

    if (sheetsDate && sheetsDot) {
      sheetsDate.textContent = sFormatted;
      sheetsDot.className = 'w-2 h-2 rounded-full bg-emerald-400 animate-pulse';
      sheetsDate.className = 'font-bold text-emerald-300';
    }

    // 4. Minimalist Header Master Data Box
    const tourIso = (state.weeklyBriefing && state.weeklyBriefing.generated_at) || (state.calendarData && state.calendarData.scraped_at) || '2026-12-28';
    const tParts = String(tourIso).split('-');
    const tourShort = tParts.length === 3 ? `${tParts[2]}.${tParts[1]}.` : '28.12.';
    const masterBox = document.getElementById('masterDataFreshnessBox');
    if (masterBox) {
      masterBox.innerHTML = `
        <span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
        <span class="text-slate-300">WA: <strong class="text-emerald-300">${waShort}</strong></span>
        <span class="text-slate-600">|</span>
        <span class="text-slate-300">Tour: <strong class="text-cyan-300">${tourShort}</strong></span>
        <span class="text-slate-600">|</span>
        <span class="text-slate-300">Sheet: <strong class="text-amber-300">${sheetShort}</strong></span>
      `;
    }
  }

  function showSyncBadge(text, colorClass) {
    const badge = document.getElementById('jsonStatusBadge');
    if (badge) {
      badge.textContent = text;
      badge.className = `font-mono font-bold ${colorClass}`;
    }
  }

  function showSheetsBadge(text, colorClass) {
    const badge = document.getElementById('sheetsStatusBadge');
    if (badge) {
      badge.textContent = text;
      badge.className = `font-mono font-bold ${colorClass}`;
    }
  }

  function toggleMobileDrawer(forceState) {
    const drawer = document.getElementById('uMobileDrawer');
    const backdrop = document.getElementById('uMobileDrawerBackdrop');
    if (!drawer) return;
    const nextOpen = typeof forceState === 'boolean' ? forceState : !drawer.classList.contains('open');
    drawer.classList.toggle('open', nextOpen);
    if (backdrop) backdrop.classList.toggle('open', nextOpen);
  }

  function switchTab(tabId) {
    state.activeTab = tabId;
    toggleMobileDrawer(false);

    // Unified Left Icon Rail + Mobile Bottom Dock + Mobile Slide-Over Drawer
    document.querySelectorAll('.u-rail-btn[data-tab], .u-mob-btn[data-tab], .u-drawer-item[data-tab]').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-tab') === tabId);
    });

    const TAB_LABELS = {
      daily: 'Heute',
      readiness: 'Readiness & Analyse',
      nutrition: 'Nutrition & Coach',
      bioclock: 'Bio-Clock & RISE',
      mental: 'Mental, Metronom & Yoga',
      analytics: 'Trainingsdaten & 1080',
      rankings: 'World Rankings',
      qualification: 'Quali-Hub',
      venues: 'Meetings & Kalender',
      trainingplan: 'Trainingsplan & VBT',
      videobio: 'Video-Bio (GPU)'
    };
    const activePill = document.getElementById('uActiveTabPill');
    if (activePill) activePill.textContent = TAB_LABELS[tabId] || tabId;

    // Toggle content views
    const tabDaily = document.getElementById('tabContentDaily');
    const tabReadiness = document.getElementById('tabContentReadiness');
    const tabNutr = document.getElementById('tabContentNutrition');
    const tabBioclock = document.getElementById('tabContentBioclock');
    const tabMental = document.getElementById('tabContentMental');
    const tabNext = document.getElementById('tabContentNext');
    const tabRank = document.getElementById('tabContentRankings');
    const tabAna = document.getElementById('tabContentAnalytics');
    const tabQual = document.getElementById('tabContentQualification');
    const tabVen = document.getElementById('tabContentVenues');
    const tabPlan = document.getElementById('tabContentPlan');
    const tabVideo = document.getElementById('tabContentVideoBio');

    if (tabDaily) tabDaily.classList.toggle('hidden', tabId !== 'daily');
    if (tabReadiness) tabReadiness.classList.toggle('hidden', tabId !== 'readiness');
    if (tabNutr) tabNutr.classList.toggle('hidden', tabId !== 'nutrition');
    if (tabBioclock) tabBioclock.classList.toggle('hidden', tabId !== 'bioclock');
    if (tabMental) tabMental.classList.toggle('hidden', tabId !== 'mental');
    if (tabNext) tabNext.classList.toggle('hidden', tabId !== 'next');
    if (tabRank) tabRank.classList.toggle('hidden', tabId !== 'rankings');
    if (tabAna) tabAna.classList.toggle('hidden', tabId !== 'analytics');
    if (tabQual) tabQual.classList.toggle('hidden', tabId !== 'qualification');
    if (tabVen) tabVen.classList.toggle('hidden', tabId !== 'venues');
    if (tabPlan) tabPlan.classList.toggle('hidden', tabId !== 'trainingplan');
    if (tabVideo) tabVideo.classList.toggle('hidden', tabId !== 'videobio');

    // Full-bleed padding tweak for embedded views vs padded Tailwind views
    const mainEl = document.getElementById('uMainViewport');
    const wrapEl = document.querySelector('.u-main-wrap');
    const isEmbed = tabId === 'daily' || tabId === 'readiness' || tabId === 'nutrition';
    if (mainEl) {
      mainEl.className = isEmbed
        ? 'flex-1 w-full mx-auto p-0'
        : 'flex-1 max-w-7xl w-full mx-auto px-2.5 sm:px-5 py-4 space-y-4';
    }
    if (wrapEl) {
      wrapEl.classList.toggle('u-embed-mode', isEmbed);
      wrapEl.scrollTop = 0;
    }

    // Re-sync current theme into embedded iframes
    const curPreset = document.documentElement.getAttribute('data-theme') || 'olympic-dark';
    broadcastThemeToFrames(curPreset);

    window.scrollTo({ top: 0, behavior: 'smooth' });
    renderCurrentTab();
  }

  function renderCurrentTab() {
    try {
      if (state.activeTab === 'daily' || state.activeTab === 'readiness' || state.activeTab === 'nutrition') {
        const curPreset = document.documentElement.getAttribute('data-theme') || 'olympic-dark';
        broadcastThemeToFrames(curPreset);
      } else if (state.activeTab === 'bioclock') {
        if (window.MindBioClockModule) MindBioClockModule.renderBioClock(state);
      } else if (state.activeTab === 'mental') {
        if (window.MindBioClockModule) MindBioClockModule.renderMental(state);
      } else if (state.activeTab === 'next') {
        if (window.NextSessionModule) NextSessionModule.renderTab1(state);
      } else if (state.activeTab === 'rankings') {
        if (window.RankingsModule) RankingsModule.render(state);
      } else if (state.activeTab === 'analytics') {
        if (window.AnalyticsModule) AnalyticsModule.render(state);
      } else if (state.activeTab === 'qualification') {
        if (window.QualificationModule) QualificationModule.render(state);
      } else if (state.activeTab === 'venues') {
        if (window.VenuesModule) VenuesModule.render(state);
      } else if (state.activeTab === 'trainingplan') {
        if (window.TrainingPlanModule) TrainingPlanModule.render(state);
      } else if (state.activeTab === 'videobio') {
        if (window.VideoBiomechanicsModule) VideoBiomechanicsModule.render(state);
      }
    } catch (e) {
      console.error(`Error rendering active tab '${state.activeTab}':`, e);
    }
  }

  function setupNavigation() {
    document.querySelectorAll('.u-rail-btn[data-tab], .u-mob-btn[data-tab], .u-drawer-item[data-tab], .tab-btn, .mobile-dock-btn').forEach(btn => {
      btn.onclick = () => {
        const tab = btn.getAttribute('data-tab');
        if (tab) switchTab(tab);
      };
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') toggleMobileDrawer(false);
    });
    document.querySelectorAll('.u-theme-pill[data-set-theme]').forEach(btn => {
      btn.onclick = () => setThemePreset(btn.getAttribute('data-set-theme'));
    });
    ['dailyEmbedFrame', 'readinessEmbedFrame', 'nutritionEmbedFrame'].forEach(id => {
      const f = document.getElementById(id);
      if (f) {
        f.addEventListener('load', () => {
          broadcastThemeToFrames(document.documentElement.getAttribute('data-theme') || 'olympic-dark');
        });
      }
    });

    // Config Drawer Toggle
    const toggleConfigBtn = document.getElementById('toggleConfigBtn');
    const configDrawer = document.getElementById('configDrawer');
    if (toggleConfigBtn && configDrawer) {
      toggleConfigBtn.onclick = () => {
        configDrawer.classList.toggle('hidden');
      };
    }

    // Manual Sync Button
    const syncDataBtn = document.getElementById('syncDataBtn');
    if (syncDataBtn) {
      syncDataBtn.onclick = async () => {
        const spinner = document.getElementById('syncSpinner');
        if (spinner) spinner.classList.add('animate-spin');
        await loadInitialData();
        if (spinner) spinner.classList.remove('animate-spin');
      };
    }

    // Google Sheets Save Input
    const sheetsInput = document.getElementById('inputSheetsUrl');
    if (sheetsInput) {
      sheetsInput.value = localStorage.getItem('sheets_url_key') || '';
      sheetsInput.onchange = (e) => {
        const url = e.target.value.trim();
        if (url) {
          localStorage.setItem('sheets_url_key', url);
        } else {
          localStorage.removeItem('sheets_url_key');
        }
      };
    }

    // Top 100 Competitor Modal Close Handlers
    const closeCompetitorModalBtn = document.getElementById('closeCompetitorModalBtn');
    const competitorModal = document.getElementById('competitorModal');
    if (closeCompetitorModalBtn && competitorModal) {
      closeCompetitorModalBtn.onclick = () => {
        competitorModal.classList.add('hidden');
      };
      competitorModal.onclick = (e) => {
        if (e.target === competitorModal) {
          competitorModal.classList.add('hidden');
        }
      };
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !competitorModal.classList.contains('hidden')) {
          competitorModal.classList.add('hidden');
        }
      });
    }
  }

  function setupFilters() {
    const searchInput = document.getElementById('athleteSearchInput');
    if (searchInput) {
      searchInput.oninput = (e) => {
        state.searchQuery = e.target.value.trim();
        RankingsModule.render(state);
      };
    }

    document.querySelectorAll('.nat-filter-btn').forEach(btn => {
      btn.onclick = () => {
        document.querySelectorAll('.nat-filter-btn').forEach(b => {
          b.className = 'nat-filter-btn px-2 py-0.5 rounded text-[10px] font-bold text-slate-400 border border-slate-800 bg-slate-950 hover:text-white';
        });
        btn.className = 'nat-filter-btn px-2.5 py-0.5 rounded text-[10px] font-bold bg-slate-700 text-white';
        state.selectedNation = btn.getAttribute('data-nation') || 'ALL';
        RankingsModule.render(state);
      };
    });

    const cutoffInput = document.getElementById('customCutoffInput');
    if (cutoffInput) {
      cutoffInput.onchange = (e) => {
        const val = parseInt(e.target.value);
        if (!isNaN(val) && val >= 1 && val <= 100) {
          state.cutoffSpots = val;
          RankingsModule.render(state);
        }
      };
    }
  }

  function setupPeriodControls() {
    const btnHallenEm = document.getElementById('presetHallenEmBtn');
    const btnWm = document.getElementById('presetWm2027Btn');

    if (btnHallenEm) {
      btnHallenEm.onclick = () => {
        state.isHallenEmPreset = true;
        state.periodFieldSize = 18;
        state.periodMaxPerNation = 3;
        state.periodScope = 'europe';
        state.periodMode = 'toplist';
        state.periodStartDate = '2026-11-01';
        state.periodEntryStandard = 8.17;
        state.periodStandardStartDate = '2026-02-22';

        document.getElementById('periodFieldSizeInput').value = 18;
        document.getElementById('periodStartDateInput').value = '2026-11-01';
        document.getElementById('periodInfoRuleBadge').textContent = 'EA Valencia 2027 Modus aktiv (Norm 8.17m ab 22.02.26 + Toplist ab 01.11.26)';
        btnHallenEm.className = 'px-2.5 py-1 rounded text-[10px] font-bold font-mono bg-purple-600 text-white shadow-sm';
        btnWm.className = 'px-2.5 py-1 rounded text-[10px] font-bold font-mono bg-slate-800 text-slate-300 hover:bg-slate-700';
        updatePeriodButtonStates();
        QualificationModule.render(state);
      };
    }

    if (btnWm) {
      btnWm.onclick = () => {
        state.isHallenEmPreset = false;
        state.periodFieldSize = 36;
        state.periodMaxPerNation = 3;
        state.periodScope = 'global';
        state.periodMode = 'ranking';
        state.periodStartDate = '2026-08-23';
        state.periodEntryStandard = 8.25;
        state.periodStandardStartDate = '2026-08-23';

        document.getElementById('periodFieldSizeInput').value = 36;
        document.getElementById('periodStartDateInput').value = '2026-08-23';
        document.getElementById('periodInfoRuleBadge').textContent = 'WA Beijing 2027 Modus aktiv (36 Plätze • Norm 8.25m • Fenster 23.08.26–22.08.27)';
        btnWm.className = 'px-2.5 py-1.5 rounded-lg text-[11px] font-bold font-mono bg-cyan-600 text-white shadow-sm flex items-center gap-1';
        btnHallenEm.className = 'px-2.5 py-1.5 rounded-lg text-[11px] font-bold font-mono bg-slate-800 text-slate-300 hover:bg-slate-700 flex items-center gap-1';
        const btnFisu = document.getElementById('presetFisu2027Btn');
        if (btnFisu) btnFisu.className = 'px-2.5 py-1.5 rounded-lg text-[11px] font-bold font-mono bg-slate-800 text-slate-300 hover:bg-slate-700 flex items-center gap-1';
        updatePeriodButtonStates();
        QualificationModule.render(state);
      };
    }

    // Nat quota
    document.getElementById('periodNatQuota2Btn').onclick = () => {
      state.periodMaxPerNation = 2;
      updatePeriodButtonStates();
      QualificationModule.render(state);
    };
    document.getElementById('periodNatQuota3Btn').onclick = () => {
      state.periodMaxPerNation = 3;
      updatePeriodButtonStates();
      QualificationModule.render(state);
    };

    // Scope
    document.getElementById('periodScopeGlobalBtn').onclick = () => {
      state.periodScope = 'global';
      updatePeriodButtonStates();
      QualificationModule.render(state);
    };
    document.getElementById('periodScopeEuropeBtn').onclick = () => {
      state.periodScope = 'europe';
      updatePeriodButtonStates();
      QualificationModule.render(state);
    };

    // Mode
    document.getElementById('periodModeRankingBtn').onclick = () => {
      state.periodMode = 'ranking';
      updatePeriodButtonStates();
      QualificationModule.render(state);
    };
    document.getElementById('periodModeToplistBtn').onclick = () => {
      state.periodMode = 'toplist';
      updatePeriodButtonStates();
      QualificationModule.render(state);
    };

    document.getElementById('periodFieldSizeInput').onchange = (e) => {
      const val = parseInt(e.target.value);
      if (!isNaN(val) && val >= 1 && val <= 100) {
        state.periodFieldSize = val;
        QualificationModule.render(state);
      }
    };

    document.getElementById('periodStartDateInput').onchange = (e) => {
      state.periodStartDate = e.target.value;
      QualificationModule.render(state);
    };
  }

  function updatePeriodButtonStates() {
    document.getElementById('periodNatQuota2Btn').className = state.periodMaxPerNation === 2 ? 'flex-1 py-1 rounded text-center font-bold bg-cyan-600 text-white' : 'flex-1 py-1 rounded text-center font-bold text-slate-400 hover:text-white';
    document.getElementById('periodNatQuota3Btn').className = state.periodMaxPerNation === 3 ? 'flex-1 py-1 rounded text-center font-bold bg-cyan-600 text-white' : 'flex-1 py-1 rounded text-center font-bold text-slate-400 hover:text-white';

    document.getElementById('periodScopeGlobalBtn').className = state.periodScope === 'global' ? 'flex-1 py-1 rounded text-center font-bold bg-cyan-600 text-white' : 'flex-1 py-1 rounded text-center font-bold text-slate-400 hover:text-white';
    document.getElementById('periodScopeEuropeBtn').className = state.periodScope === 'europe' ? 'flex-1 py-1 rounded text-center font-bold bg-cyan-600 text-white' : 'flex-1 py-1 rounded text-center font-bold text-slate-400 hover:text-white';

    document.getElementById('periodModeRankingBtn').className = state.periodMode === 'ranking' ? 'flex-1 py-1 rounded text-center font-bold bg-cyan-600 text-white' : 'flex-1 py-1 rounded text-center font-bold text-slate-400 hover:text-white';
    document.getElementById('periodModeToplistBtn').className = state.periodMode === 'toplist' ? 'flex-1 py-1 rounded text-center font-bold bg-cyan-600 text-white' : 'flex-1 py-1 rounded text-center font-bold text-slate-400 hover:text-white';

    document.getElementById('periodValueHeaderCol').textContent = state.periodMode === 'ranking' ? 'Ø Score (Zeitraum)' : 'Toplist Weite / SB';
  }

  function openRefreshModal() {
    const modal = document.getElementById('refreshHubModal');
    if (modal) modal.classList.remove('hidden');
  }

  function closeRefreshModal() {
    const modal = document.getElementById('refreshHubModal');
    if (modal) modal.classList.add('hidden');
  }

  async function hardReloadApp() {
    showToast('🚀 Bereinige Cache & lade neueste App-Version...', 'cyan');
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const registrations = await navigator.serviceWorker.getRegistrations();
        for (const reg of registrations) {
          await reg.unregister();
        }
      }
    } catch (e) {
      console.warn('Cache clear error:', e);
    }
    const cleanUrl = window.location.origin + window.location.pathname;
    window.location.href = cleanUrl + '?nocache=' + Date.now();
  }

  async function refreshScraper(type) {
    const statusEl = document.getElementById('refreshHubStatusText');
    const setStatus = (txt) => {
      if (statusEl) statusEl.textContent = txt;
      showToast(txt, 'cyan');
    };

    try {
      if (type === 'rankings' || type === 'all') {
        setStatus('🌍 Lade neueste World Athletics Ranking-Daten...');
        const t = Date.now();
        const resLatest = await fetch('./data/ranking_latest.json?t=' + t);
        if (resLatest.ok) {
          const rawJson = await resLatest.json();
          const rawList = rawJson.athletes || (Array.isArray(rawJson) ? rawJson : []);
          state.athletes = rawList.map((ath, idx) => {
            const meetings = ath.counted_competitions || ath.countingMeetings || [];
            let sb = 0;
            meetings.forEach(m => {
              const markVal = parseFloat(m.mark);
              if (!isNaN(markVal) && markVal > sb) sb = markVal;
            });
            return {
              id: ath.profile_url || ath.athlete_id || 'ath-' + idx,
              originalRank: parseInt(ath.rank) || idx + 1,
              name: ath.name || '',
              nation: ath.country || ath.nation || '',
              dob: ath.dob || '',
              sb: sb > 0 ? sb : null,
              totalScore: parseInt(ath.ranking_score || ath.total_score || 0),
              countingMeetings: meetings
            };
          });
        }
        const resArch = await fetch('./data/rankings_archive.json?t=' + t);
        if (resArch.ok) {
          state.rankingsArchive = await resArch.json();
        }
      }

      if (type === 'meetings' || type === 'all') {
        setStatus('📅 Lade aktualisierten Tour- & Diamond-League Kalender...');
        const t = Date.now();
        const resCal = await fetch('./data/calendar_2027.json?t=' + t);
        if (resCal.ok) {
          state.calendarData = await resCal.json();
        }
        const resVen = await fetch('./data/venues_database.json?t=' + t);
        if (resVen.ok) {
          state.venuesData = await resVen.json();
        }
      }

      if (type === 'sheets' || type === 'all') {
        setStatus('📊 Rufe Google Sheets Trainingsdaten live ab...');
        const defaultSheetsUrl = 'https://docs.google.com/spreadsheets/d/e/2PACX-1vTc8yM5su18QpGZUFRo2nU7NBU_2AjJMZPInRnFdhq32akr_LanQmgAEBaIXSCoIENSU0qt0dFTFNhj/pub?output=csv';
        const customSheetsUrl = localStorage.getItem('googleSheetsCsvUrl') || localStorage.getItem('sheets_url_key') || defaultSheetsUrl;
        let loaded = false;
        try {
          const resSheet = await fetch(customSheetsUrl + (customSheetsUrl.includes('?') ? '&' : '?') + '_t=' + Date.now());
          if (resSheet.ok) {
            const csvText = await resSheet.text();
            state.trainingLogs = AnalyticsModule.parseCsvTrainingLogs(csvText);
            loaded = true;
          }
        } catch (e) {
          console.warn('Sheets live fetch warning:', e);
        }
        if (!loaded) {
          const resFull = await fetch('./data/training_logs_full.json?t=' + Date.now());
          if (resFull.ok) {
            const fullJson = await resFull.json();
            state.trainingLogs = fullJson.training_logs || [];
          }
        }
      }

      updateDataFreshnessCockpit(state);
      renderCurrentTab();
      setStatus('✅ Erfolgreich synchronisiert (' + new Date().toLocaleTimeString('de-DE') + ')');
    } catch (err) {
      console.error('Refresh error:', err);
      setStatus('❌ Fehler beim Aktualisieren: ' + err.message);
    }
  }

  function showToast(msg, color) {
    let toast = document.getElementById('appNotificationToast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'appNotificationToast';
      document.body.appendChild(toast);
    }
    toast.className = 'fixed bottom-16 right-4 z-50 px-4 py-2.5 rounded-xl shadow-2xl font-mono text-xs flex items-center gap-2 transition-all transform duration-300 opacity-100 bg-slate-900 border border-cyan-500 text-cyan-300';
    toast.innerHTML = `<span>⚡</span><span>${msg}</span>`;
    clearTimeout(toast._timeout);
    toast._timeout = setTimeout(() => {
      toast.classList.add('opacity-0');
      toast.classList.remove('opacity-100');
    }, 4000);
  }

  function registerServiceWorker() {
    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
          .then(reg => {
            console.log('[PWA] ServiceWorker registered with scope:', reg.scope);
            reg.update();
            document.addEventListener('visibilitychange', () => {
              if (document.visibilityState === 'visible') reg.update();
            });
            reg.onupdatefound = () => {
              const worker = reg.installing;
              if (worker) {
                worker.onstatechange = () => {
                  if (worker.state === 'installed' && navigator.serviceWorker.controller) {
                    const banner = document.getElementById('pwaUpdateBanner');
                    if (banner) banner.classList.remove('hidden');
                  }
                };
              }
            };
          })
          .catch(err => console.warn('[PWA] ServiceWorker registration failed:', err));
      });
    }
  }

  function checkIosPwa() {
    const isIos = /iphone|ipad|ipod/.test(window.navigator.userAgent.toLowerCase());
    const isStandalone = ('standalone' in window.navigator) && (window.navigator.standalone);

    if (isIos && !isStandalone) {
      // Show gentle iOS Home Screen install reminder banner on first visits
      const hasDismissed = localStorage.getItem('ios_pwa_banner_dismissed');
      if (!hasDismissed) {
        const banner = document.getElementById('iosInstallBanner');
        if (banner) banner.classList.remove('hidden');
      }
    }
  }

  return { 
    init, 
    state, 
    switchTab, 
    toggleMobileDrawer,
    renderCurrentTab, 
    loadInitialData, 
    toggleTheme,
    setThemePreset,
    openAccountModal,
    closeAccountModal,
    submitAccountLogin,
    forceCloudSyncAll,
    logoutAccount,
    openRefreshModal,
    closeRefreshModal,
    hardReloadApp,
    refreshScraper,
    showToast
  };
})();

window.App = App;

document.addEventListener('DOMContentLoaded', () => {
  App.init();
});
