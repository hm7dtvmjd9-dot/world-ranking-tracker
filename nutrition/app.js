/**
 * Athletics Intelligence • Nutrition, Micronutrients, Supplements, Adaptive TDEE & Coach UI
 * Cleanly separated from Domain Logic (`packages/nutrition-core/`) and Backend (`SupabaseAdapter`).
 * Works immediately offline/local with Luka's calibrated 444-day MacroFactor + Whoop bootstrap,
 * and seamlessly upgrades to live Supabase + Gemini Vision + 2-Way Notion + Apple HealthKit!
 */

import {
  MACRO_CATALOG,
  NUTRIENT_CATALOG,
  estimateAdaptiveTdeeSeries,
  scaleFoodToGrams,
  aggregateDayNutrition,
  computeDailyTargets,
  buildWeeklyCheckinProposal,
  HealthBridge,
  SupabaseAdapter,
} from "../packages/nutrition-core/index.js?v=10.7.0";

const LOCAL_STATE_KEY = "luka_nutrition_local_v1";
const THEME_KEY = "luka_nutrition_theme_v1";

const sb = new SupabaseAdapter();
const healthBridge = new HealthBridge({ apiClient: sb });

let bootstrap = null;
let tdeeSeries = [];
let cloudWeightsByDate = {};
let weightRangeDays = 90; // 30 | 90 | 180 | 365 | 'all'
let weightPanOffsetDays = 0; // 0 = ends at latest date; >0 shifts earlier
let timelineCompactMode = false; // false = show MacroFactor hourly 06-23 ruler
let weightChartInst = null;
let tdeeChartInst = null;
let activeMicroCategory = "all";
let pendingReview = null;
let pendingPhotoBase64 = null;
let pendingPhotoMime = "image/jpeg";

function currentHHMM() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function getMealTimeStr(item) {
  if (item?.logged_time && /^\d{1,2}:\d{2}/.test(item.logged_time)) {
    const [h, m] = item.logged_time.split(":");
    return `${String(Number(h)).padStart(2, "0")}:${String(Number(m)).padStart(2, "0")}`;
  }
  if (item?.logged_at) {
    const d = new Date(item.logged_at);
    if (!Number.isNaN(d.getTime())) {
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    }
  }
  const slotDefaults = { breakfast: "08:00", pre_workout: "10:30", lunch: "13:00", post_workout: "16:30", dinner: "19:30", snack: "15:00" };
  return slotDefaults[item?.meal_slot] || "12:00";
}

async function pullFullWeightHistoryFromCloud() {
  if (!sb.isConnected()) return;
  try {
    const rows = await sb.rest("biometrics_daily?scale_weight_kg=not.is.null&select=log_date,scale_weight_kg&order=log_date.asc&limit=3000");
    if (!Array.isArray(rows) || !rows.length) return;
    const map = {};
    rows.forEach((r) => {
      if (r.log_date && r.scale_weight_kg != null) map[r.log_date] = Number(r.scale_weight_kg);
    });
    cloudWeightsByDate = map;
    renderAll();
  } catch (err) {
    console.warn("Weight history cloud pull skipped:", err.message);
  }
}

function getLocalTodayIso() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function shiftIsoDate(iso, deltaDays) {
  const d = new Date(iso + "T12:00:00");
  d.setDate(d.getDate() + deltaDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

let userManuallySelectedDate = false;
let lastKnownTodayIso = getLocalTodayIso();

// Local interactive state (persisted in localStorage, synced to Supabase when connected)
function loadLocalState() {
  const today = getLocalTodayIso();
  const defaults = {
    selectedDate: today,
    activePhaseIdx: 2, // Hallen-Vorbereitung & ZUL-Peak
    loadTier: "high_jump_sprint",
    trackingStatusByDate: {},
    waterByDate: {},
    checklistByDate: {},
    mealsByDate: {},
    suppsByDate: {},
    suppTimesByDate: {},
    recentFoodHistory: [],
    customWeightsByDate: {},
    customFoods: [],
    customSupplements: [],
    acceptedTargets: null,
  };
  try {
    const saved = JSON.parse(localStorage.getItem(LOCAL_STATE_KEY) || "{}");
    // ALWAYS open on TODAY on fresh launch — never leave stale yesterday date from localStorage!
    return { ...defaults, ...saved, selectedDate: today };
  } catch {
    return defaults;
  }
}

let state = loadLocalState();
const CLOUD_SYNC_KEY = "__sync_nutrition_v1__";
const AUTO_NOTION_KEY = "luka_auto_notion_nutrition_v1";
let cloudPushTimer = null;
let notionAutoPushTimer = null;

function isAutoNotionSyncEnabled() {
  const v = localStorage.getItem(AUTO_NOTION_KEY);
  return v === null ? true : v === "1";
}

function buildTodayNutritionPayloadForNotion(dt = state.selectedDate) {
  const meals = state.mealsByDate[dt] || [];
  const takenMap = state.suppsByDate[dt] || {};
  const supps = [...(state.customSupplements || []), ...(bootstrap?.supplement_stack || [])]
    .filter((s) => s.active !== false && Boolean(takenMap[s.name]))
    .map((s) => s.name);
  const agg = aggregateDayNutrition(meals, []);
  return {
    kcal: Math.round(agg.macros.kcal || 0),
    protein_g: Math.round(agg.macros.protein_g || 0),
    carbs_g: Math.round(agg.macros.carbs_g || 0),
    fat_g: Math.round(agg.macros.fat_g || 0),
    supplements: supps,
  };
}

function scheduleAutoNotionNutritionPush(dt = state.selectedDate) {
  if (!sb.isConnected() || !isAutoNotionSyncEnabled()) return;
  clearTimeout(notionAutoPushTimer);
  const livePill = document.getElementById("nutrLiveNotionPill");
  if (livePill) {
    livePill.style.display = "inline-flex";
    livePill.className = "pill-tag";
    livePill.textContent = "Notion sync...";
  }
  notionAutoPushTimer = setTimeout(async () => {
    try {
      const payload = buildTodayNutritionPayloadForNotion(dt);
      if (payload.kcal <= 0 && payload.supplements.length === 0) {
        if (livePill) livePill.style.display = "none";
        return;
      }
      const res = await sb.invokeFunction("sync-notion", {
        mode: "push_nutrition",
        auto_nutrition_sync: true,
        confirm_write: true,
        log_date: dt,
        nutrition_totals: payload,
      });
      const st = document.getElementById("notionSyncStatus");
      if (res?.pushed > 0) {
        if (st) st.textContent = `✓ Auto-Sync → Notion (${dt}): ${payload.kcal} kcal · ${payload.protein_g}g P · ${payload.carbs_g}g C · ${payload.fat_g}g F · ${payload.supplements.length} Supps`;
        if (livePill) {
          livePill.className = "pill-tag ok";
          livePill.textContent = `Notion ✓ (${dt.slice(8)}.${dt.slice(5, 7)}.)`;
        }
      } else if (res?.missing_page_dates?.length) {
        if (st) st.textContent = `ℹ️ Noch keine Notion-Zeile für ${dt} vorhanden — sobald der Tag in Notion existiert, wird automatisch synchronisiert.`;
        if (livePill) {
          livePill.className = "pill-tag warn";
          livePill.textContent = `Kein Notion-Tag ${dt.slice(8)}.${dt.slice(5, 7)}.`;
        }
      } else if (res?.patch_errors?.length) {
        if (st) st.textContent = `⚠️ Notion-Sync Fehler: ${res.patch_errors[0]}`;
        if (livePill) {
          livePill.className = "pill-tag danger";
          livePill.textContent = "Notion Fehler";
        }
      } else {
        if (livePill) {
          livePill.className = "pill-tag ok";
          livePill.textContent = "Notion aktuell ✓";
        }
      }
    } catch (err) {
      console.warn("Auto Notion nutrition push skipped:", err.message);
      if (livePill) {
        livePill.className = "pill-tag warn";
        livePill.textContent = "Notion Sync offen";
      }
    }
  }, 900);
}

function saveLocalState({ skipCloud = false, syncNotion = false } = {}) {
  state.updated_at = new Date().toISOString();
  localStorage.setItem(LOCAL_STATE_KEY, JSON.stringify(state));
  if (!skipCloud && sb.isConnected()) {
    clearTimeout(cloudPushTimer);
    cloudPushTimer = setTimeout(() => pushNutritionToCloud(), 1100);
    if (syncNotion) scheduleAutoNotionNutritionPush(state.selectedDate);
  }
}

async function pushNutritionToCloud() {
  if (!sb.isConnected()) return false;
  try {
    const nowIso = state.updated_at || new Date().toISOString();
    await sb.rest("video_biomechanics_records?on_conflict=user_id,jump_key", {
      method: "POST",
      prefer: "resolution=merge-duplicates,return=minimal",
      body: {
        user_id: sb.session.user.id,
        jump_key: CLOUD_SYNC_KEY,
        competition: "app_cloud_sync",
        payload: { updated_at: nowIso, data: state },
        updated_at: nowIso,
      },
    });
    return true;
  } catch (err) {
    console.warn("Nutrition cloud push skipped:", err.message);
    return false;
  }
}

async function pullNutritionFromCloud(force = false) {
  sb.session = sb.loadSession();
  if (!sb.isConnected()) return false;
  try {
    const rows = await sb.rest(
      `video_biomechanics_records?jump_key=eq.${encodeURIComponent(CLOUD_SYNC_KEY)}&select=payload,updated_at&limit=1`
    );
    if (!Array.isArray(rows) || !rows.length) {
      // First-time cloud seed from current device if local has any logged data
      const hasData =
        Object.keys(state.mealsByDate || {}).length > 0 ||
        Object.keys(state.suppsByDate || {}).length > 0 ||
        (state.customFoods || []).length > 0 ||
        (state.customSupplements || []).length > 0;
      if (hasData) await pushNutritionToCloud();
      return false;
    }
    const remote = rows[0].payload;
    const remoteTs = remote?.updated_at || rows[0].updated_at || "";
    const localTs = state.updated_at || "";
    if (remote?.data && (force || !localTs || remoteTs > localTs)) {
      const keepDate = userManuallySelectedDate ? state.selectedDate : getLocalTodayIso();
      state = { ...loadLocalState(), ...remote.data, selectedDate: keepDate, updated_at: remoteTs };
      localStorage.setItem(LOCAL_STATE_KEY, JSON.stringify(state));
      if (bootstrap) {
        const phaseSel = document.getElementById("seasonPhaseSelect");
        if (phaseSel) phaseSel.value = String(state.activePhaseIdx ?? 2);
        const loadSel = document.getElementById("loadTierSelect");
        if (loadSel && state.loadTier) loadSel.value = state.loadTier;
        renderAll();
      }
      return true;
    }
    return false;
  } catch (err) {
    console.warn("Nutrition cloud pull skipped:", err.message);
    return false;
  }
}

function broadcastNutritionSummary(agg, targets, pt, phase) {
  const supps = getTodaySupplements();
  const takenCount = supps.filter((s) => s.taken).length;
  const summary = {
    date: state.selectedDate,
    kcal: Math.round(agg.macros.kcal),
    targetKcal: Math.round(targets.targetKcal),
    proteinG: Math.round(agg.macros.protein_g),
    targetProteinG: Math.round(targets.proteinG),
    carbsG: Math.round(agg.macros.carbs_g),
    targetCarbsG: Math.round(targets.carbsG),
    fatG: Math.round(agg.macros.fat_g),
    targetFatG: Math.round(targets.fatG),
    waterMl: state.waterByDate[state.selectedDate] || 0,
    targetWaterMl: targets.waterMl || 3000,
    tdeeKcal: Math.round(pt.tdee_estimated_kcal || 2504),
    trendWeightKg: Number((pt.trend_weight_kg || 83.6).toFixed(2)),
    suppsTaken: takenCount,
    suppsTotal: supps.length,
    mealsCount: getTodayMeals().length,
    phaseName: phase?.name || "Hallen-Vorbereitung",
    updatedAt: new Date().toISOString(),
  };
  try {
    localStorage.setItem("luka_nutrition_summary_v1", JSON.stringify(summary));
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: "NUTRITION_SUMMARY", summary }, "*");
    }
  } catch (_) {}
}

function showToast(msg) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove("show"), 2800);
}

// ---------- THEME PRESETS (Olympic Glass Dark | Olympic Glass Light) ----------
function applyTheme(theme) {
  const valid = (theme === "olympic-light" || theme === "calm" || theme === "light") ? "olympic-light" : "olympic-dark";
  document.documentElement.setAttribute("data-theme", valid);
  localStorage.setItem(THEME_KEY, valid);
  document.querySelectorAll(".theme-pill").forEach((b) => {
    b.classList.toggle("active", b.dataset.setTheme === valid);
  });
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute("content", valid === "olympic-light" ? "#F5F3EF" : "#080D14");
  }
  if (tdeeSeries.length) renderCharts();
}

// ---------- SCREEN NAVIGATION ----------
function switchScreen(screenId) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.toggle("active", s.id === `screen-${screenId}`));
  document.querySelectorAll(".rail-btn[data-screen], .embed-sub-btn[data-screen]").forEach((b) =>
    b.classList.toggle("active", b.dataset.screen === screenId)
  );
  if (screenId === "tdee") setTimeout(renderCharts, 30);
}

// ---------- COMPUTE LIVE TIMELINE + TDEE ----------
function recomputeTdee() {
  const combined = [...(bootstrap.timeline || [])];
  // Merge cloud Apple Health / historical weights + local weights + logged days on top of timeline
  const byDate = new Map(combined.map((r) => [r.date, { ...r }]));
  for (const [dt, wKg] of Object.entries(cloudWeightsByDate || {})) {
    const existing = byDate.get(dt) || { date: dt, kcal: null, tracking_status: "partial_exclude_tdee" };
    if (existing.scale_weight_kg == null) existing.scale_weight_kg = wKg;
    byDate.set(dt, existing);
  }
  const today = state.selectedDate;
  if (!byDate.has(today)) {
    const agg = getTodayAggregation();
    byDate.set(today, {
      date: today,
      kcal: agg.macros.kcal > 0 ? agg.macros.kcal : null,
      tracking_status: state.trackingStatusByDate[today] || (agg.macros.kcal > 0 ? "complete" : "partial_exclude_tdee"),
      scale_weight_kg: state.customWeightsByDate[today]?.weight ?? cloudWeightsByDate[today] ?? null,
    });
  }
  for (const [dt, wObj] of Object.entries(state.customWeightsByDate || {})) {
    const existing = byDate.get(dt) || { date: dt, kcal: null, tracking_status: "partial_exclude_tdee" };
    existing.scale_weight_kg = wObj.weight;
    byDate.set(dt, existing);
  }
  const sorted = Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
  tdeeSeries = estimateAdaptiveTdeeSeries(sorted, {
    windowDays: 21,
    priorTdee: bootstrap.athlete.prior_tdee_kcal || 2504,
  });
}

function getActivePhase() {
  const phases = bootstrap?.season_phases || [];
  return phases[state.activePhaseIdx] || phases[0];
}

function getLatestTdeePoint() {
  return tdeeSeries[tdeeSeries.length - 1] || { tdee_estimated_kcal: 2504, trend_weight_kg: 83.6, scale_weight_kg: 83.6, confidence_level: "high" };
}

function getAllFoods() {
  return [...(state.customFoods || []), ...(bootstrap?.starter_foods || [])];
}

function getTodayMeals() {
  return state.mealsByDate[state.selectedDate] || [];
}

function getTodaySupplements() {
  const takenMap = state.suppsByDate[state.selectedDate] || {};
  const allSupps = [...(state.customSupplements || []), ...(bootstrap?.supplement_stack || [])].filter(
    (s) => s.active !== false
  );
  return allSupps.map((s) => ({
    ...s,
    taken: Boolean(takenMap[s.name]),
    dose_multiplier: 1,
  }));
}

function getTodayAggregation() {
  const meals = getTodayMeals();
  const supps = getTodaySupplements().filter((s) => s.taken);
  return aggregateDayNutrition(meals, supps);
}

function getTodayTargets() {
  const pt = getLatestTdeePoint();
  return computeDailyTargets({
    tdeeKcal: state.acceptedTargets?.tdeeKcal || pt.tdee_estimated_kcal || 2504,
    trendWeightKg: pt.trend_weight_kg || 83.6,
    seasonPhase: getActivePhase(),
    loadTier: state.loadTier,
    proteinGPerKg: bootstrap.athlete.default_protein_g_per_kg || 2.1,
    minFatGPerKg: bootstrap.athlete.min_fat_g_per_kg || 0.8,
  });
}

function renderDateBar() {
  const dt = state.selectedDate;
  const today = getLocalTodayIso();
  const yesterday = shiftIsoDate(today, -1);
  const pill = document.getElementById("nutrDateDisplayPill");
  const inp = document.getElementById("nutrDateInput");
  const todayBtn = document.getElementById("nutrTodayBtn");
  const dObj = new Date(dt + "T12:00:00");
  const fmt = dObj.toLocaleDateString("de-DE", { weekday: "short", day: "2-digit", month: "2-digit", year: "numeric" });
  if (pill) {
    const prefix = dt === today ? "📅 Heute · " : (dt === yesterday ? "📅 Gestern · " : "📅 ");
    pill.textContent = prefix + fmt;
    pill.className = dt === today ? "pill-tag accent" : "pill-tag warn";
  }
  if (inp && inp.value !== dt) inp.value = dt;
  if (todayBtn) todayBtn.style.display = dt === today ? "none" : "inline-flex";
}

function setSelectedDate(newIso, isManual = true) {
  if (!newIso || !/^\d{4}-\d{2}-\d{2}$/.test(newIso)) return;
  state.selectedDate = newIso;
  userManuallySelectedDate = isManual && newIso !== getLocalTodayIso();
  saveLocalState({ skipCloud: true });
  renderAll();
}

// ---------- RENDER: SCREEN 1 (TODAY) ----------
function renderToday() {
  renderDateBar();
  const dt = state.selectedDate;
  const targets = getTodayTargets();
  const agg = getTodayAggregation();
  const pt = getLatestTdeePoint();
  const phase = getActivePhase();

  document.getElementById("todayDateLabel").textContent =
    new Date(dt + "T12:00:00").toLocaleDateString("de-DE", { weekday: "long", day: "2-digit", month: "long", year: "numeric" }).toUpperCase();

  const remKcal = Math.max(0, Math.round(targets.targetKcal - agg.macros.kcal));
  document.getElementById("todayHeadline").innerHTML =
    `${phase.name}. <span class="accent-part">Ziel heute ${targets.targetKcal} kcal (${remKcal} kcal offen).</span>`;

  document.getElementById("todayFacts").innerHTML = `
    <span>Adaptiver TDEE <strong>${pt.tdee_estimated_kcal} kcal</strong></span><span class="sep">/</span>
    <span>Trend-Gewicht <strong>${(pt.trend_weight_kg || 83.6).toFixed(2)} kg</strong> (Korridor 79–82 kg)</span><span class="sep">/</span>
    <span>Protein-Ziel <strong>${targets.proteinG} g</strong> (2,1 g/kg)</span>
  `;

  // Tracking status badge
  const tStatus = state.trackingStatusByDate[dt] || "complete";
  const badge = document.getElementById("todayTrackingBadge");
  const toggleBtn = document.getElementById("toggleIncompleteDayBtn");
  if (tStatus === "partial_exclude_tdee") {
    badge.className = "pill-tag warn";
    badge.textContent = "Unvollständig (aus TDEE exkludiert)";
    toggleBtn.textContent = "Wieder als vollständig werten";
  } else {
    badge.className = "pill-tag ok";
    badge.textContent = "Vollständig (TDEE aktiv)";
    toggleBtn.textContent = "Tag als unvollständig markieren";
  }

  // Macro Rings
  const rings = [
    { label: "Kalorien", val: Math.round(agg.macros.kcal), target: targets.targetKcal, unit: "kcal", color: "var(--accent)" },
    { label: "Protein", val: Math.round(agg.macros.protein_g), target: targets.proteinG, unit: "g", color: "var(--c-protein)" },
    { label: "Carbs", val: Math.round(agg.macros.carbs_g), target: targets.carbsG, unit: "g", color: "var(--c-carbs)" },
    { label: "Fett", val: Math.round(agg.macros.fat_g), target: targets.fatG, unit: "g", color: "var(--c-fat)" },
  ];
  const r = 30;
  const circ = 2 * Math.PI * r;
  document.getElementById("macroRingsContainer").innerHTML = rings
    .map((m) => {
      const pct = Math.min(1, m.target > 0 ? m.val / m.target : 0);
      const offset = circ * (1 - pct);
      return `
      <div class="ring-box">
        <svg class="ring-svg" viewBox="0 0 76 76">
          <circle class="ring-bg" cx="38" cy="38" r="${r}" />
          <circle class="ring-fg" cx="38" cy="38" r="${r}" stroke="${m.color}"
            stroke-dasharray="${circ.toFixed(1)}" stroke-dashoffset="${offset.toFixed(1)}" />
        </svg>
        <div style="font-size:15px;font-weight:700;margin-top:-2px">${m.val} <span style="font-size:11px;color:var(--text-muted)">/ ${m.target} ${m.unit}</span></div>
        <div style="font-size:11.5px;color:var(--text-secondary)">${m.label}</div>
      </div>`;
    })
    .join("");

  document.getElementById("waterMlVal").textContent = `${state.waterByDate[dt] || 0} ml`;
  document.getElementById("todayFiberSummary").textContent = `Ballaststoffe: ${agg.macros.fiber_g} g / ${targets.fiberG} g`;
  broadcastNutritionSummary(agg, targets, pt, phase);

  // Periodization box
  const pBox = document.getElementById("periodizationDetailBox");
  pBox.innerHTML = `
    <strong>${targets.loadTierLabel}:</strong> Kalorienziel <strong>${targets.targetKcal} kcal</strong>
    (TDEE ${pt.tdee_estimated_kcal} ${targets.dailyRateOffset >= 0 ? "+" : ""}${targets.dailyRateOffset} Ziel-Rate · Last-Shift integriert).<br/>
    Makros: <strong style="color:var(--c-protein)">${targets.proteinG} g P</strong> ·
    <strong style="color:var(--c-carbs)">${targets.carbsG} g C</strong> ·
    <strong style="color:var(--c-fat)">${targets.fatG} g F</strong> ·
    Wasser-Ziel <strong style="color:var(--c-water)">${(targets.waterMl / 1000).toFixed(1)} L</strong>.<br/>
    <span style="color:var(--text-muted)">${phase.notes || ""}</span>
  `;
  document.getElementById("deficitGuardNote").textContent = targets.deficitBlocked
    ? "Defizit-Sperre aktiv (Wettkampf/Tapering)"
    : `Zielrate: ${phase.target_rate_kg_per_week} kg/Woche`;

  // MacroFactor-Style Hourly Timeline (06:00 – 23:00 with Meals + Supplement Timestamps!)
  const meals = getTodayMeals();
  const takenSupps = getTodaySupplements().filter((s) => s.taken);
  const suppTimesMap = state.suppTimesByDate?.[dt] || {};
  const defaultSlotTime = { morning: "08:00", pre_workout: "15:00", post_workout: "18:00", evening: "21:00" };
  const getSuppTimeStr = (s) => {
    const raw = suppTimesMap[s.name];
    if (typeof raw === "string" && /^\d{2}:\d{2}/.test(raw)) return raw.slice(0, 5);
    return defaultSlotTime[s.timing_slot] || "08:00";
  };

  document.getElementById("mealCountPill").textContent = `${meals.length} Essen · ${takenSupps.length} Supps`;
  document.getElementById("todayUndeclaredNote").textContent =
    `${agg.macros.undeclared_macro_items} Produkte ohne Mikronährstoff-Angabe`;
  const mList = document.getElementById("todayMealsList");
  const byHour = new Map();
  meals.forEach((it, idx) => {
    const tStr = getMealTimeStr(it);
    const hr = Math.max(0, Math.min(23, Number(tStr.split(":")[0]) || 12));
    if (!byHour.has(hr)) byHour.set(hr, []);
    byHour.get(hr).push({ kind: "meal", it, idx, tStr });
  });
  takenSupps.forEach((s) => {
    const tStr = getSuppTimeStr(s);
    const hr = Math.max(0, Math.min(23, Number(tStr.split(":")[0]) || 8));
    if (!byHour.has(hr)) byHour.set(hr, []);
    byHour.get(hr).push({ kind: "supp", supp: s, tStr });
  });

  const hoursToShow = [];
  for (let h = 6; h <= 23; h++) {
    if (!timelineCompactMode || byHour.has(h) || h === 8 || h === 13 || h === 19) hoursToShow.push(h);
  }
  // Also include any logged meals before 06:00
  for (const h of Array.from(byHour.keys()).sort((a, b) => a - b)) {
    if (h < 6) hoursToShow.unshift(h);
  }

  mList.innerHTML = hoursToShow
    .map((h) => {
      const hh = `${String(h).padStart(2, "0")}:00`;
      const bucket = byHour.get(h) || [];
      if (!bucket.length) {
        return `
        <div class="mf-hour-row">
          <span class="mf-hour-label">${hh}</span>
          <span class="mf-hour-rail"><span class="mf-hour-dot"></span></span>
          <div class="mf-hour-empty" data-log-hour="${hh}" title="Mahlzeit um ${hh} loggen">
            <span class="mf-hour-add-hint">+ um ${hh} loggen</span>
          </div>
        </div>`;
      }
      const hourKcal = Math.round(
        bucket.reduce((s, b) => s + (b.kind === "meal" ? (Number(b.it.kcal) || 0) : (Number(b.supp?.nutrients_per_dose?.kcal) || 0)), 0)
      );
      return `
      <div class="mf-hour-row has-meals">
        <span class="mf-hour-label">${hh}<div style="font-size:9px;color:var(--text-muted);font-weight:600">${hourKcal > 0 ? `${hourKcal} kcal` : "💊 Supp"}</div></span>
        <span class="mf-hour-rail"><span class="mf-hour-dot"></span></span>
        <div class="mf-hour-items">
          ${bucket
            .map((entry) => {
              if (entry.kind === "supp") {
                const s = entry.supp;
                const n = s.nutrients_per_dose || {};
                const highlights = Object.entries(n)
                  .slice(0, 3)
                  .map(([k, v]) => `${k.replace(/_mg|_mcg|_g/g, "").replace("vit_", "Vit ").toUpperCase()} ${v}`)
                  .join(" · ");
                return `
            <div class="mf-meal-chip" data-supp-tl-name="${s.name.replace(/"/g, "&quot;")}" style="border-left-color:#9B8CFF;background:rgba(155,140,255,0.10)" title="Tippen oder gedrückt halten um Supplement-Uhrzeit zu ändern">
              <div style="min-width:0;flex:1">
                <div style="font-size:12.5px;font-weight:600"><span style="color:#c4b5fd;font-size:11px;margin-right:5px">💊 ${entry.tStr}</span>${s.name} <span style="color:var(--text-muted);font-weight:500">(${s.default_dose_amount} ${s.default_dose_unit})</span></div>
                <div class="meal-meta">${highlights || s.brand || "Supplement"}</div>
              </div>
              <div class="mf-meal-actions">
                <button class="btn-pill sm" data-edit-supp-time="${s.name.replace(/"/g, "&quot;")}" aria-label="Uhrzeit ändern" style="height:26px;padding:0 8px">🕒</button>
                <button class="btn-pill sm" data-del-supp-tl="${s.name.replace(/"/g, "&quot;")}" aria-label="Abwählen" style="height:26px;padding:0 8px">✕</button>
              </div>
            </div>`;
              }
              const { it, idx, tStr } = entry;
              const qtyTxt = it.unit && it.unit !== "g" && it.unit_amount
                ? `${it.unit_amount} ${it.unit} · ${it.grams} g`
                : `${it.grams} g`;
              return `
            <div class="mf-meal-chip" data-meal-idx="${idx}" data-meal-hour="${h}" title="Gedrückt halten oder ⋯ tippen zum Bearbeiten &amp; Kopieren">
              <div style="min-width:0;flex:1">
                <div style="font-size:12.5px;font-weight:600"><span style="color:var(--accent);font-size:11px;margin-right:5px">${tStr}</span>${it.item_name} <span style="color:var(--text-muted);font-weight:500">(${qtyTxt})</span></div>
                <div class="meal-meta">${Math.round(it.kcal)} kcal · P ${it.protein_g}g · C ${it.carbs_g}g · F ${it.fat_g}g ${it.micro_source === "undeclared" ? '· <span style="color:var(--c-warn)">Mikros n.d.</span>' : ""}</div>
              </div>
              <div class="mf-meal-actions">
                <button class="btn-pill sm" data-edit-meal="${idx}" aria-label="Bearbeiten oder kopieren" style="height:26px;padding:0 8px">⋯</button>
                <button class="btn-pill sm" data-del-meal="${idx}" aria-label="Entfernen" style="height:26px;padding:0 8px">✕</button>
              </div>
            </div>`;
            })
            .join("")}
        </div>
      </div>`;
    })
    .join("");

  mList.querySelectorAll("[data-edit-supp-time]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const sName = btn.dataset.editSuppTime;
      const curT = state.suppTimesByDate?.[dt]?.[sName] || "08:00";
      const nextT = prompt(`Einnahme-Uhrzeit für „${sName}“ (HH:MM):`, curT);
      if (nextT && /^\d{1,2}:\d{2}$/.test(nextT.trim())) {
        const [hh, mm] = nextT.trim().split(":");
        const norm = `${String(Math.min(23, Math.max(0, Number(hh)))).padStart(2, "0")}:${String(Math.min(59, Math.max(0, Number(mm)))).padStart(2, "0")}`;
        state.suppTimesByDate = state.suppTimesByDate || {};
        state.suppTimesByDate[dt] = state.suppTimesByDate[dt] || {};
        state.suppTimesByDate[dt][sName] = norm;
        saveLocalState({ syncNotion: false });
        renderAll();
        showToast(`${sName} auf ${norm} Uhr verschoben.`);
      }
    });
  });
  mList.querySelectorAll("[data-del-supp-tl]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const sName = btn.dataset.delSuppTl;
      state.suppsByDate[dt] = state.suppsByDate[dt] || {};
      state.suppsByDate[dt][sName] = false;
      saveLocalState({ syncNotion: true });
      renderAll();
    });
  });

  mList.querySelectorAll("[data-del-meal]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const list = getTodayMeals();
      list.splice(Number(btn.dataset.delMeal), 1);
      state.mealsByDate[dt] = list;
      saveLocalState({ syncNotion: true });
      renderAll();
    });
  });
  mList.querySelectorAll("[data-edit-meal]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openMealEditModal(Number(btn.dataset.editMeal));
    });
  });
  // MacroFactor-Style Long-Press (420ms hold without scrolling) on any meal or supplement chip
  mList.querySelectorAll(".mf-meal-chip[data-meal-idx]").forEach((chip) => {
    let lpTimer = null;
    let startX = 0;
    let startY = 0;
    const cancelLp = () => {
      if (lpTimer) {
        clearTimeout(lpTimer);
        lpTimer = null;
      }
      chip.classList.remove("pressing");
    };
    chip.addEventListener("pointerdown", (ev) => {
      if (ev.target.closest("button")) return;
      startX = ev.clientX;
      startY = ev.clientY;
      chip.classList.add("pressing");
      lpTimer = setTimeout(() => {
        lpTimer = null;
        chip.classList.remove("pressing");
        openMealEditModal(Number(chip.dataset.mealIdx));
      }, 420);
    });
    chip.addEventListener("pointermove", (ev) => {
      if (!lpTimer) return;
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 10) cancelLp();
    });
    chip.addEventListener("pointerup", cancelLp);
    chip.addEventListener("pointercancel", cancelLp);
    chip.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      cancelLp();
      openMealEditModal(Number(chip.dataset.mealIdx));
    });
  });
  mList.querySelectorAll("[data-log-hour]").forEach((el) => {
    el.addEventListener("click", () => {
      const tInp = document.getElementById("mealTimeInput");
      if (tInp) tInp.value = el.dataset.logHour;
      switchScreen("log");
    });
  });
}

const EDIT_UNIT_GRAMS_FALLBACK = {
  g: 1,
  ml: 1,
  TL: 5,
  EL: 15,
  Scheibe: 45,
  Stück: 60,
  Cup: 240,
  Handvoll: 30,
  Portion: 150,
};

function rescaleMealItem(origItem, newGrams, newUnit, newUnitAmount, gramsPerUnit) {
  const oldGrams = Math.max(1, Number(origItem.grams) || 100);
  const safeGrams = Math.max(1, Math.round(Number(newGrams) || oldGrams));
  const factor = safeGrams / oldGrams;
  const r1 = (v) => (v == null || !Number.isFinite(Number(v)) ? v : Math.round(Number(v) * factor * 10) / 10);
  const r3 = (v) => (v == null || !Number.isFinite(Number(v)) ? v : Math.round(Number(v) * factor * 1000) / 1000);
  const nextSnap = {};
  if (origItem.micronutrients_snapshot && typeof origItem.micronutrients_snapshot === "object") {
    for (const [k, v] of Object.entries(origItem.micronutrients_snapshot)) {
      nextSnap[k] = v == null || !Number.isFinite(Number(v)) ? v : Math.round(Number(v) * factor * 100) / 100;
    }
  }
  return {
    ...origItem,
    grams: safeGrams,
    unit: newUnit || "g",
    unit_amount: Number(newUnitAmount) || safeGrams,
    grams_per_unit: Number(gramsPerUnit) || 1,
    kcal: Math.round((Number(origItem.kcal) || 0) * factor * 10) / 10,
    protein_g: r1(origItem.protein_g),
    carbs_g: r1(origItem.carbs_g),
    fat_g: r1(origItem.fat_g),
    fiber_g: r1(origItem.fiber_g),
    sugar_g: r1(origItem.sugar_g),
    sat_fat_g: r1(origItem.sat_fat_g),
    unsat_fat_g: r1(origItem.unsat_fat_g),
    omega3_g: r3(origItem.omega3_g),
    micronutrients_snapshot: nextSnap,
  };
}

let activeMealEditCtx = null;

function openMealEditModal(idx) {
  const srcDate = state.selectedDate;
  const list = state.mealsByDate[srcDate] || [];
  const item = list[idx];
  if (!item) return;

  const modal = document.getElementById("mealEditModal");
  if (!modal) return;
  const origUnit = item.unit || "g";
  const origAmount = Number(item.unit_amount) > 0 ? Number(item.unit_amount) : Number(item.grams) || 100;
  const origGpu = Number(item.grams_per_unit) > 0
    ? Number(item.grams_per_unit)
    : (origUnit === "g" ? 1 : Math.max(1, (Number(item.grams) || 100) / origAmount));

  activeMealEditCtx = { srcDate, idx, origItem: JSON.parse(JSON.stringify(item)), origUnit, origGpu };

  document.getElementById("mealEditTitle").textContent = item.item_name || "Eintrag bearbeiten";
  const amtEl = document.getElementById("mealEditAmount");
  const unitEl = document.getElementById("mealEditUnit");
  const dateEl = document.getElementById("mealEditDate");
  const timeEl = document.getElementById("mealEditTime");
  const slotEl = document.getElementById("mealEditSlot");

  amtEl.value = String(origAmount);
  unitEl.value = Object.prototype.hasOwnProperty.call(EDIT_UNIT_GRAMS_FALLBACK, origUnit) ? origUnit : "g";
  dateEl.value = srcDate;
  timeEl.value = getMealTimeStr(item);
  slotEl.value = item.meal_slot || "lunch";

  const todayIso = getLocalTodayIso();
  const copyBtn = document.getElementById("mealEditCopyTodayBtn");
  const copyHourBtn = document.getElementById("mealEditCopyHourBtn");
  if (copyBtn) copyBtn.textContent = srcDate === todayIso ? "📋 Duplizieren" : "📋 Auf heute kopieren";
  const srcHour = Math.max(0, Math.min(23, Number(getMealTimeStr(item).split(":")[0]) || 12));
  const hourCount = list.filter((x) => (Number(getMealTimeStr(x).split(":")[0]) || 12) === srcHour).length;
  if (copyHourBtn) {
    copyHourBtn.textContent = srcDate === todayIso
      ? `🍳 Alle ${hourCount} (${String(srcHour).padStart(2, "0")}h) dupl.`
      : `🍳 Alle ${hourCount} (${String(srcHour).padStart(2, "0")}h) → Heute`;
  }

  updateMealEditPreview();
  modal.style.display = "flex";
}

function getMealEditComputedItem() {
  if (!activeMealEditCtx) return null;
  const amt = Math.max(0.1, Number(document.getElementById("mealEditAmount").value) || 1);
  const unit = document.getElementById("mealEditUnit").value || "g";
  const gpu = unit === activeMealEditCtx.origUnit
    ? activeMealEditCtx.origGpu
    : (EDIT_UNIT_GRAMS_FALLBACK[unit] || 1);
  const newGrams = Math.max(1, Math.round(amt * gpu));
  const scaled = rescaleMealItem(activeMealEditCtx.origItem, newGrams, unit, amt, gpu);
  scaled.logged_time = document.getElementById("mealEditTime").value || getMealTimeStr(activeMealEditCtx.origItem);
  scaled.meal_slot = document.getElementById("mealEditSlot").value || activeMealEditCtx.origItem.meal_slot || "lunch";
  return scaled;
}

function updateMealEditPreview() {
  const scaled = getMealEditComputedItem();
  const box = document.getElementById("mealEditLiveMacros");
  if (!scaled || !box) return;
  box.innerHTML = `<strong>${scaled.grams} g</strong> · <strong>${Math.round(scaled.kcal)} kcal</strong> · P ${scaled.protein_g} g · C ${scaled.carbs_g} g · F ${scaled.fat_g} g`;
}

function closeMealEditModal() {
  const modal = document.getElementById("mealEditModal");
  if (modal) modal.style.display = "none";
  activeMealEditCtx = null;
}

function bindMealEditModalEvents() {
  const modal = document.getElementById("mealEditModal");
  if (!modal || modal.dataset.bound === "1") return;
  modal.dataset.bound = "1";

  document.getElementById("closeMealEditBtn")?.addEventListener("click", closeMealEditModal);
  modal.addEventListener("click", (ev) => {
    if (ev.target === modal) closeMealEditModal();
  });
  document.getElementById("mealEditAmount")?.addEventListener("input", updateMealEditPreview);
  document.getElementById("mealEditUnit")?.addEventListener("change", () => {
    const u = document.getElementById("mealEditUnit").value;
    const amtEl = document.getElementById("mealEditAmount");
    if (activeMealEditCtx) {
      const gpu = u === activeMealEditCtx.origUnit ? activeMealEditCtx.origGpu : (EDIT_UNIT_GRAMS_FALLBACK[u] || 1);
      const approxAmt = u === "g" || u === "ml"
        ? Math.round(activeMealEditCtx.origItem.grams || 100)
        : Math.max(0.5, Math.round(((activeMealEditCtx.origItem.grams || 100) / gpu) * 2) / 2);
      amtEl.value = String(approxAmt);
    }
    updateMealEditPreview();
  });

  document.getElementById("mealEditSaveBtn")?.addEventListener("click", () => {
    if (!activeMealEditCtx) return;
    const updated = getMealEditComputedItem();
    const targetDate = document.getElementById("mealEditDate").value || activeMealEditCtx.srcDate;
    const { srcDate, idx } = activeMealEditCtx;

    if (targetDate === srcDate) {
      state.mealsByDate[srcDate][idx] = updated;
    } else {
      state.mealsByDate[srcDate].splice(idx, 1);
      if (!state.mealsByDate[targetDate]) state.mealsByDate[targetDate] = [];
      state.mealsByDate[targetDate].push(updated);
      scheduleAutoNotionNutritionPush(srcDate);
      state.selectedDate = targetDate;
    }
    closeMealEditModal();
    saveLocalState({ syncNotion: true });
    renderAll();
    showToast(targetDate === srcDate ? "Eintrag aktualisiert." : `Eintrag auf ${targetDate} verschoben.`);
  });

  document.getElementById("mealEditCopyTodayBtn")?.addEventListener("click", () => {
    if (!activeMealEditCtx) return;
    const copy = getMealEditComputedItem();
    const todayIso = getLocalTodayIso();
    if (!state.mealsByDate[todayIso]) state.mealsByDate[todayIso] = [];
    state.mealsByDate[todayIso].push(copy);
    state.selectedDate = todayIso;
    closeMealEditModal();
    saveLocalState({ syncNotion: true });
    renderAll();
    showToast(`„${copy.item_name}“ auf heute (${todayIso}) kopiert.`);
  });

  document.getElementById("mealEditCopyHourBtn")?.addEventListener("click", () => {
    if (!activeMealEditCtx) return;
    const { srcDate, origItem } = activeMealEditCtx;
    const srcHour = Math.max(0, Math.min(23, Number(getMealTimeStr(origItem).split(":")[0]) || 12));
    const srcList = state.mealsByDate[srcDate] || [];
    const matching = srcList.filter((x) => (Number(getMealTimeStr(x).split(":")[0]) || 12) === srcHour);
    const todayIso = getLocalTodayIso();
    if (!state.mealsByDate[todayIso]) state.mealsByDate[todayIso] = [];
    matching.forEach((m) => {
      state.mealsByDate[todayIso].push(JSON.parse(JSON.stringify(m)));
    });
    state.selectedDate = todayIso;
    closeMealEditModal();
    saveLocalState({ syncNotion: true });
    renderAll();
    showToast(`${matching.length} Einträge (${String(srcHour).padStart(2, "0")}:00) auf heute kopiert.`);
  });

  document.getElementById("mealEditDeleteBtn")?.addEventListener("click", () => {
    if (!activeMealEditCtx) return;
    const { srcDate, idx } = activeMealEditCtx;
    state.mealsByDate[srcDate].splice(idx, 1);
    closeMealEditModal();
    saveLocalState({ syncNotion: true });
    renderAll();
    showToast("Eintrag entfernt.");
  });
}

function renderBodyMap() {
  const bm = bootstrap?.strength_body_map_28d || {};
  const heatColor = (sets) => {
    if (sets >= 22) return "#FF4D5E";
    if (sets >= 15) return "#FF9F43";
    if (sets >= 8) return "#FFD166";
    return "#475569";
  };

  document.getElementById("bodyMapSvg").innerHTML = `
    <!-- Stylized Athletic Silhouette (Front + Back combined zones) -->
    <circle cx="90" cy="22" r="14" fill="rgba(255,255,255,0.12)" stroke="rgba(255,255,255,0.28)" />
    <!-- Upper Back / Shoulders -->
    <rect x="56" y="42" width="68" height="26" rx="11" fill="${heatColor(bm.upper_back?.hard_sets || 0)}" opacity="0.88" />
    <!-- Core / Trunk -->
    <rect x="66" y="70" width="48" height="40" rx="10" fill="${heatColor(bm.core?.hard_sets || 0)}" opacity="0.90" />
    <!-- Glutes / Hips -->
    <rect x="60" y="112" width="60" height="24" rx="10" fill="${heatColor(bm.glutes?.hard_sets || 0)}" opacity="0.95" />
    <!-- Quads & Hamstrings (Left & Right Thighs) -->
    <rect x="60" y="139" width="25" height="44" rx="10" fill="${heatColor(bm.quads?.hard_sets || 0)}" opacity="0.92" />
    <rect x="95" y="139" width="25" height="44" rx="10" fill="${heatColor(bm.hamstrings?.hard_sets || 0)}" opacity="0.92" />
    <!-- Calves & Tibialis -->
    <rect x="63" y="186" width="20" height="36" rx="8" fill="${heatColor(bm.calves?.hard_sets || 0)}" opacity="0.90" />
    <rect x="97" y="186" width="20" height="36" rx="8" fill="${heatColor(bm.tibialis?.hard_sets || 0)}" opacity="0.85" />
  `;

  const topMuscles = ["glutes", "quads", "core", "hamstrings", "calves", "tibialis"];
  document.getElementById("bodyMapLegend").innerHTML = topMuscles
    .filter((k) => bm[k])
    .map((k) => {
      const m = bm[k];
      return `<div style="display:flex;align-items:center;justify-content:space-between;gap:6px">
        <span style="display:flex;align-items:center;gap:5px"><span style="width:8px;height:8px;border-radius:50%;background:${heatColor(m.hard_sets)}"></span>${k.charAt(0).toUpperCase() + k.slice(1)}</span>
        <strong>${m.hard_sets} Sätze</strong>
      </div>`;
    })
    .join("");
}

// ---------- HOUSEHOLD UNITS (g, ml, TL, EL, Scheibe, Stück, Cup, Handvoll, Portion) ----------
const HOUSEHOLD_UNITS = [
  { id: "g", label: "g" },
  { id: "ml", label: "ml" },
  { id: "TL", label: "TL" },
  { id: "EL", label: "EL" },
  { id: "Scheibe", label: "Scheibe" },
  { id: "Stück", label: "Stück" },
  { id: "Cup", label: "Cup" },
  { id: "Handvoll", label: "Handvoll" },
  { id: "Portion", label: "Portion" },
];

function estimateGramsPerUnit(foodName = "", unit = "g", food = null, aiUnit = null, aiGramsPerUnit = null) {
  if (unit === "g") return 1;
  if (aiUnit && unit === aiUnit && Number(aiGramsPerUnit) > 0) return Number(aiGramsPerUnit);
  const n = `${foodName || ""} ${food?.name || ""}`.toLowerCase();
  const defServ = Number(food?.serving_default_g) > 0 ? Number(food.serving_default_g) : 100;

  if (unit === "ml") {
    if (/öl|oil/.test(n)) return 0.92;
    if (/honig|sirup|agave/.test(n)) return 1.4;
    if (/milch|skyr|joghurt|kefir|buttermilch|sahne/.test(n)) return 1.03;
    return 1.0;
  }
  if (unit === "TL") {
    if (/öl|oil/.test(n)) return 4.5;
    if (/honig|marmelade|konfitüre|nussmus|erdnuss|mandelmus|nutella|sirup/.test(n)) return 7;
    if (/frischkäse|quark|skyr|joghurt|mark|mus|hummus|butter|margarine|pesto|senf|ketchup|soße|sauce/.test(n)) return 8;
    if (/hafer|mehl|pulver|whey|protein|zucker|kakao|zimt|chiasamen|leinsamen/.test(n)) return 4;
    return 5;
  }
  if (unit === "EL") {
    if (/öl|oil/.test(n)) return 10;
    if (/butter|margarine/.test(n)) return 12;
    if (/frischkäse|hüttenkäse|cottage|quark|skyr|joghurt|apfelmark|apfelmus|mark|hummus|soße|sauce|passata|pesto/.test(n)) return 25;
    if (/honig|marmelade|konfitüre|nussmus|erdnuss|mandelmus|nutella/.test(n)) return 20;
    if (/hafer|flocken|müsli|mehl|pulver|whey|protein|samen|kerne|zucker|reis/.test(n)) return 10;
    return 15;
  }
  if (unit === "Scheibe") {
    if (/vollkornbrot|roggenbrot|pumpernickel/.test(n)) return 55;
    if (/brot|toast|ciabatta|baguette/.test(n)) return 50;
    if (/käse|gouda|emmentaler|cheddar|mozzarella|schinken|wurst|salami|putenbrust|lachs/.test(n)) return 25;
    return 35;
  }
  if (unit === "Stück") {
    if (/banane/.test(n)) return 120;
    if (/apfel|birne|orange|pfirsich/.test(n)) return 150;
    if (/\bei\b|eier|hühnerei/.test(n)) return 60;
    if (/brötchen|semmel|brezel|croissant/.test(n)) return 65;
    if (/spekulatius|keks|cookie|praline|dattel/.test(n)) return 10;
    if (/riegel|bar/.test(n)) return 50;
    if (/kartoffel/.test(n)) return 100;
    return defServ;
  }
  if (unit === "Cup") {
    if (/hafer|flocken|müsli|granola/.test(n)) return 90;
    if (/reis|nudel|pasta|quinoa|couscous/.test(n)) return 160;
    if (/beeren|obst|salat|spinat|gemüse/.test(n)) return 150;
    return 240;
  }
  if (unit === "Handvoll") {
    if (/nuss|nüsse|mandel|walnuss|cashew|beeren|rosinen|chips|snack/.test(n)) return 30;
    return 35;
  }
  if (unit === "Portion") return defServ;
  return 1;
}

function buildUnitOptionsHtml(selectedUnit = "g") {
  return HOUSEHOLD_UNITS.map(
    (u) => `<option value="${u.id}" ${u.id === selectedUnit ? "selected" : ""}>${u.label}</option>`
  ).join("");
}

function defaultAmountForUnit(unit, fallbackGrams = 100) {
  if (unit === "g" || unit === "ml") return Math.max(1, Math.round(fallbackGrams));
  return 1;
}

// ---------- RENDER: SCREEN 2 (FOOD LOGGING) ----------
function renderFavorites(filter = "") {
  const q = filter.trim().toLowerCase();
  const foods = getAllFoods().filter((f) => !q || f.name.toLowerCase().includes(q) || (f.brand || "").toLowerCase().includes(q));
  document.getElementById("favCountPill").textContent = `${foods.length} Lebensmittel`;
  document.getElementById("favoritesList").innerHTML = foods
    .map(
      (f, idx) => `
    <div class="meal-row" style="flex-wrap:wrap">
      <div style="flex:1;min-width:170px">
        <div style="font-size:13px;font-weight:600">${f.name}
          <span class="pill-tag" style="margin-left:4px;font-size:10px;padding:2px 7px">${f.source === "open_food_facts" ? "DE-Supermarkt ✓" : (f.micro_completeness === "full" ? "USDA Mikros ✓" : "EU-Etikett (Mikros n.d.)")}</span>
        </div>
        <div class="meal-meta">${f.serving_label || `${f.serving_default_g} g`} · ${Math.round((f.kcal_per_100g * f.serving_default_g) / 100)} kcal · P ${((f.protein_g * f.serving_default_g) / 100).toFixed(1)}g · C ${((f.carbs_g * f.serving_default_g) / 100).toFixed(1)}g</div>
      </div>
      <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
        <input type="number" min="0.25" step="any" value="${Math.round(f.serving_default_g || 100)}" data-fav-amt="${idx}" class="input-field" style="width:66px;padding:5px 7px;text-align:right" />
        <select data-fav-unit="${idx}" class="select-field" style="width:auto;padding:5px 7px;font-size:12px">${buildUnitOptionsHtml("g")}</select>
        <button class="btn-pill sm primary" data-quick-add-food="${idx}">+ Loggen</button>
      </div>
    </div>`
    )
    .join("");

  document.querySelectorAll("[data-fav-unit]").forEach((sel) => {
    sel.addEventListener("change", () => {
      const idx = Number(sel.dataset.favUnit);
      const amtEl = document.querySelector(`[data-fav-amt="${idx}"]`);
      if (amtEl) amtEl.value = String(defaultAmountForUnit(sel.value, foods[idx]?.serving_default_g || 100));
    });
  });

  document.querySelectorAll("[data-quick-add-food]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset.quickAddFood);
      const food = foods[idx];
      const amt = Math.max(0.1, Number(document.querySelector(`[data-fav-amt="${idx}"]`)?.value) || 1);
      const unit = document.querySelector(`[data-fav-unit="${idx}"]`)?.value || "g";
      const grams = Math.max(1, Math.round(amt * estimateGramsPerUnit(food.name, unit, food)));
      logFoodItem(food, grams, 1.0, unit !== "g" ? `${amt} ${unit}` : null);
    });
  });
}

function rememberLoggedFoodBrand(food) {
  if (!food || !food.name || food.kcal_per_100g == null) return;
  state.recentFoodHistory = Array.isArray(state.recentFoodHistory) ? state.recentFoodHistory : [];
  const key = `${String(food.name).toLowerCase().trim()}|${String(food.brand || "").toLowerCase().trim()}`;
  const existing = state.recentFoodHistory.find(
    (f) => `${String(f.name).toLowerCase().trim()}|${String(f.brand || "").toLowerCase().trim()}` === key
  );
  if (existing) {
    existing.use_count = (Number(existing.use_count) || 1) + 1;
    existing.last_used_at = new Date().toISOString();
  } else {
    state.recentFoodHistory.unshift({
      source: food.source || "recent_history",
      external_id: food.external_id || null,
      name: food.name,
      brand: food.brand || "",
      serving_default_g: food.serving_default_g || 100,
      serving_label: food.serving_label || "100 g",
      kcal_per_100g: food.kcal_per_100g,
      protein_g: food.protein_g,
      carbs_g: food.carbs_g,
      fiber_g: food.fiber_g ?? null,
      sugar_g: food.sugar_g ?? null,
      fat_g: food.fat_g,
      sat_fat_g: food.sat_fat_g ?? null,
      unsat_fat_g: food.unsat_fat_g ?? null,
      omega3_g: food.omega3_g ?? null,
      micronutrients_per_100g: food.micronutrients_per_100g || {},
      micro_completeness: food.micro_completeness || "partial",
      use_count: 1,
      last_used_at: new Date().toISOString(),
    });
  }
  state.recentFoodHistory.sort((a, b) => (b.use_count || 1) - (a.use_count || 1));
  if (state.recentFoodHistory.length > 60) state.recentFoodHistory = state.recentFoodHistory.slice(0, 60);
}

function logFoodItem(food, grams, confidence = 1.0, portionText = null) {
  rememberLoggedFoodBrand(food);
  const scaled = scaleFoodToGrams(food, grams);
  const dt = state.selectedDate;
  const timeVal = document.getElementById("mealTimeInput")?.value || currentHHMM();
  const entry = {
    id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
    logged_at: new Date().toISOString(),
    logged_time: timeVal,
    meal_slot: document.getElementById("mealSlotSelect")?.value || "lunch",
    item_name: portionText ? `${food.name} (${portionText})` : food.name,
    grams: Number(grams),
    confidence_score: confidence,
    micro_source: food.micro_completeness === "macros_only" ? "undeclared" : "direct",
    ...scaled,
  };
  state.mealsByDate[dt] = state.mealsByDate[dt] || [];
  state.mealsByDate[dt].push(entry);
  saveLocalState({ syncNotion: true });
  // Fire-and-forget Apple HealthKit write when running inside native Capacitor
  healthBridge.writeMealToAppleHealth(entry).catch(() => {});
  showToast(`${food.name} um ${timeVal} (${portionText ? `${portionText} ≈ ` : ""}${grams} g · ${Math.round(entry.kcal)} kcal) geloggt`);
  renderAll();
}

function renderReviewPanel() {
  const box = document.getElementById("reviewItemsContainer");
  const fqBox = document.getElementById("reviewFollowups");
  const actRow = document.getElementById("reviewActionsRow");
  const statusPill = document.getElementById("reviewStatusPill");

  if (!pendingReview || !pendingReview.items.length) {
    statusPill.textContent = "Bereit";
    fqBox.innerHTML = "";
    actRow.style.display = "none";
    document.getElementById("reviewTotalsLabel").textContent = "—";
    box.innerHTML = `<div style="font-size:13px;color:var(--text-muted);padding:12px 0">Lade ein Foto hoch oder nutze eine Textnotiz — hier erscheinen die erkannten Zutaten mit Grammzahlen &amp; Haushaltsmaßen (EL, TL, Scheibe, ml, Cup) zum 1-Klick-Bestätigen.</div>`;
    return;
  }

  statusPill.className = "pill-tag ok";
  statusPill.textContent = `${pendingReview.items.length} Komponenten erkannt`;
  actRow.style.display = "flex";

  // Calorie-trap follow-up questions (oil, butter, sauces)
  fqBox.innerHTML = (pendingReview.followup_questions || [])
    .map(
      (q, i) => `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;border-radius:12px;background:rgba(251,191,36,0.12);border:1px solid rgba(251,191,36,0.35);font-size:12px">
      <span><strong>Rückfrage:</strong> ${q.question}</span>
      <button class="btn-pill sm" data-add-trap="${i}">+ ${q.suggested_item.name_de} (${q.suggested_item.unit && q.suggested_item.unit !== "g" ? `${q.suggested_item.unit_amount || 1} ${q.suggested_item.unit} ≈ ` : ""}${q.suggested_item.estimated_grams} g)</button>
    </div>`
    )
    .join("");

  fqBox.querySelectorAll("[data-add-trap]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const trap = pendingReview.followup_questions[Number(btn.dataset.addTrap)];
      const oilFood = getAllFoods().find((f) => f.name.toLowerCase().includes("olivenöl")) || {
        name: trap.suggested_item.name_de,
        kcal_per_100g: 884,
        protein_g: 0,
        carbs_g: 0,
        fat_g: 100,
        micro_completeness: "full",
        micronutrients_per_100g: { vit_e_mg: 14.3, vit_k_mcg: 60.2 },
      };
      pendingReview.items.push({
        name_de: oilFood.name,
        unit: trap.suggested_item.unit || "EL",
        unit_amount: trap.suggested_item.unit_amount || 1,
        grams_per_unit: trap.suggested_item.grams_per_unit || trap.suggested_item.estimated_grams || 10,
        estimated_grams: trap.suggested_item.estimated_grams || 10,
        confidence: 0.95,
        matched_food: oilFood,
        match_source: "user_cache",
        alternatives: [],
      });
      pendingReview.followup_questions.splice(Number(btn.dataset.addTrap), 1);
      renderReviewPanel();
    });
  });

  let totKcal = 0, totP = 0;
  box.innerHTML = pendingReview.items
    .map((it, i) => {
      const f = it.matched_food;
      if (!it.unit) it.unit = "g";
      if (!it.unit_amount) it.unit_amount = it.estimated_grams || 100;
      const gPerU = estimateGramsPerUnit(it.name_de, it.unit, f, it.ai_unit || it.unit, it.ai_grams_per_unit || it.grams_per_unit);
      it.estimated_grams = Math.max(1, Math.round(Number(it.unit_amount) * gPerU));
      const sc = f ? scaleFoodToGrams(f, it.estimated_grams) : { kcal: 0, protein_g: 0, carbs_g: 0, fat_g: 0 };
      totKcal += sc.kcal;
      totP += sc.protein_g;

      const srcBadge = !f
        ? `<span class="pill-tag warn" style="font-size:10px;padding:2px 6px;margin-left:4px">Kein DB-Treffer</span>`
        : it.match_source === "open_food_facts_dach" || f.source === "open_food_facts"
          ? `<span class="pill-tag ok" style="font-size:10px;padding:2px 6px;margin-left:4px">DE-Supermarkt ✓</span>`
          : it.match_source === "user_cache"
            ? `<span class="pill-tag accent" style="font-size:10px;padding:2px 6px;margin-left:4px">Favorit ✓</span>`
            : `<span class="pill-tag" style="font-size:10px;padding:2px 6px;margin-left:4px">USDA Naturprodukt ✓</span>`;

      const alts = Array.isArray(it.alternatives) ? it.alternatives : [];
      const altPicker = f && alts.length > 0
        ? `<select data-rev-alt="${i}" class="select-field" style="margin-top:5px;padding:4px 8px;font-size:11px;max-width:290px">
            <option value="-1">✓ ${f.name} (${f.brand || "DE"} · ${Math.round(f.kcal_per_100g)} kcal/100g)</option>
            ${alts.map((a, ai) => `<option value="${ai}">Wechseln: ${a.name} (${a.brand || "DE"} · ${Math.round(a.kcal_per_100g)} kcal/100g)</option>`).join("")}
           </select>`
        : "";

      return `
      <div class="meal-row" style="flex-wrap:wrap;gap:8px">
        <div style="flex:1;min-width:190px">
          <div style="font-size:13px;font-weight:600">${f ? f.name : it.name_de} ${srcBadge}</div>
          <div class="meal-meta">${f
            ? `${f.brand ? `${f.brand} · ` : ""}${Math.round(sc.kcal)} kcal · P ${sc.protein_g}g · C ${sc.carbs_g}g · F ${sc.fat_g}g ${it.unit !== "g" ? `· <strong>≈ ${it.estimated_grams} g</strong>` : ""}`
            : `<button class="btn-pill sm" data-rev-search="${i}" style="margin-top:4px;height:26px;font-size:11px">🔍 In DE-Produktsuche suchen</button>`}</div>
          ${altPicker}
        </div>
        <div style="display:flex;align-items:center;gap:5px">
          <input type="number" min="0.25" step="any" value="${it.unit_amount}" data-rev-amt="${i}" class="input-field" style="width:68px;padding:6px 8px;text-align:right" />
          <select data-rev-unit="${i}" class="select-field" style="width:auto;padding:6px 7px;font-size:12px">${buildUnitOptionsHtml(it.unit)}</select>
          <button class="btn-pill sm" data-rev-search="${i}" title="Anderes Produkt suchen" style="padding:0 8px">🔍</button>
          <button class="btn-pill sm" data-rev-del="${i}">✕</button>
        </div>
      </div>`;
    })
    .join("");

  document.getElementById("reviewTotalsLabel").textContent = `Gesamt: ${Math.round(totKcal)} kcal · ${totP.toFixed(1)} g Protein`;

  box.querySelectorAll("[data-rev-amt]").forEach((inp) => {
    inp.addEventListener("change", () => {
      const it = pendingReview.items[Number(inp.dataset.revAmt)];
      it.unit_amount = Math.max(0.1, Number(inp.value) || 0.5);
      const gPerU = estimateGramsPerUnit(it.name_de, it.unit, it.matched_food, it.ai_unit, it.ai_grams_per_unit);
      it.estimated_grams = Math.max(1, Math.round(it.unit_amount * gPerU));
      renderReviewPanel();
    });
  });
  box.querySelectorAll("[data-rev-unit]").forEach((sel) => {
    sel.addEventListener("change", () => {
      const it = pendingReview.items[Number(sel.dataset.revUnit)];
      if (!it.ai_unit) {
        it.ai_unit = it.unit;
        it.ai_grams_per_unit = it.grams_per_unit;
      }
      const prevGrams = it.estimated_grams || 100;
      it.unit = sel.value;
      const gPerU = estimateGramsPerUnit(it.name_de, it.unit, it.matched_food, it.ai_unit, it.ai_grams_per_unit);
      it.unit_amount = it.unit === "g" || it.unit === "ml"
        ? Math.max(1, Math.round(prevGrams / gPerU))
        : Math.max(0.5, Math.round((prevGrams / gPerU) * 2) / 2);
      it.estimated_grams = Math.max(1, Math.round(it.unit_amount * gPerU));
      renderReviewPanel();
    });
  });
  box.querySelectorAll("[data-rev-alt]").forEach((sel) => {
    sel.addEventListener("change", () => {
      const idx = Number(sel.dataset.revAlt);
      const altIdx = Number(sel.value);
      if (altIdx < 0) return;
      const it = pendingReview.items[idx];
      const prevFood = it.matched_food;
      it.matched_food = it.alternatives[altIdx];
      it.alternatives[altIdx] = prevFood;
      renderReviewPanel();
    });
  });
  box.querySelectorAll("[data-rev-del]").forEach((btn) => {
    btn.addEventListener("click", () => {
      pendingReview.items.splice(Number(btn.dataset.revDel), 1);
      renderReviewPanel();
    });
  });
  box.querySelectorAll("[data-rev-search]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const it = pendingReview.items[Number(btn.dataset.revSearch)];
      if (!it) return;
      document.querySelector('.food-mode-btn[data-fmode="search"]')?.click();
      const inp = document.getElementById("universalProductInput");
      if (inp) {
        inp.value = it.name_de || it.usda_query_en || "";
        document.getElementById("universalSearchBtn")?.click();
      }
    });
  });
}

// ---------- RENDER: SUPPLEMENTS (ON HEUTE) & EXPANDABLE MACROS + MICROS BREAKDOWN ----------
function renderMicrosAndSupps() {
  const dt = state.selectedDate;
  const supps = getTodaySupplements();
  const agg = getTodayAggregation();
  const targets = getTodayTargets();

  const takenCount = supps.filter((s) => s.taken).length;
  const suppSumEl = document.getElementById("suppTakenSummary");
  if (suppSumEl) suppSumEl.textContent = `${takenCount} / ${supps.length} genommen`;
  const todaySuppsPill = document.getElementById("todaySuppsCountPill");
  if (todaySuppsPill) todaySuppsPill.textContent = `${takenCount} / ${supps.length}`;

  const slotLabel = { morning: "Morgens", pre_workout: "Pre-Workout", post_workout: "Post-Workout", evening: "Abends" };
  const suppListEl = document.getElementById("supplementStackList");
  if (suppListEl) {
    suppListEl.innerHTML = supps
      .map(
        (s) => `
      <div class="check-item ${s.taken ? "checked" : ""}" data-supp-name="${s.name}">
        <div style="min-width:0">
          <div style="font-size:12.5px;font-weight:600">${s.name} <span class="pill-tag" style="font-size:9.5px;padding:1px 6px;margin-left:3px">${slotLabel[s.timing_slot] || s.timing_slot}</span></div>
          <div style="font-size:11px;color:var(--text-muted)">${s.default_dose_amount} ${s.default_dose_unit}</div>
        </div>
        <span class="check-box">${s.taken ? "✓" : ""}</span>
      </div>`
      )
      .join("");

    suppListEl.querySelectorAll("[data-supp-name]").forEach((el) => {
      el.addEventListener("click", () => {
        const name = el.dataset.suppName;
        state.suppsByDate[dt] = state.suppsByDate[dt] || {};
        const nextVal = !state.suppsByDate[dt][name];
        state.suppsByDate[dt][name] = nextVal;
        if (nextVal) {
          state.suppTimesByDate = state.suppTimesByDate || {};
          state.suppTimesByDate[dt] = state.suppTimesByDate[dt] || {};
          state.suppTimesByDate[dt][name] = currentHHMM();
        }
        saveLocalState({ syncNotion: true });
        renderAll();
      });
    });
  }

  // Alerts
  const alertPill = document.getElementById("microAlertsPill");
  const alertBox = document.getElementById("microAlertsBox");
  if (agg.alerts.length > 0) {
    alertPill.className = "pill-tag danger";
    alertPill.textContent = `${agg.alerts.length} Upper-Limit Warnung(en)`;
    alertBox.innerHTML = agg.alerts
      .map(
        (a) => `<div style="padding:9px 12px;border-radius:12px;background:rgba(255,92,122,0.14);border:1px solid rgba(255,92,122,0.4);font-size:12px;color:var(--text-primary)"><strong>Upper-Limit Hinweis:</strong> ${a.message}</div>`
      )
      .join("");
  } else {
    alertPill.className = "pill-tag ok";
    alertPill.textContent = "Alle Upper Limits sicher";
    alertBox.innerHTML = "";
  }

  // Helper to render expandable source rows inside each Macro / Micro
  const renderSourcesListHtml = (sources, unit) => {
    if (!sources || !sources.length) {
      return `<div style="font-size:11.5px;color:var(--text-muted);padding:4px 0">Heute noch keine Einträge mit diesem Nährstoff geloggt.</div>`;
    }
    return `
      <div style="display:flex;flex-direction:column;gap:4px;margin-top:6px;padding-top:6px;border-top:1px solid var(--border-subtle)">
        ${sources
          .map(
            (src) => `
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px">
            <span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
              <span style="color:${src.kind === "supplement" ? "var(--c-sleep)" : "var(--c-sprint)"};margin-right:5px">●</span>
              ${src.name}
              <span style="color:var(--text-muted);font-size:10.5px">${src.grams ? ` (${src.grams} g)` : (src.dose ? ` (${src.dose})` : "")}</span>
            </span>
            <strong style="flex-shrink:0;color:${src.kind === "supplement" ? "var(--c-sleep)" : "var(--text-primary)"}">+${src.amount} ${unit}</strong>
          </div>`
          )
          .join("")}
      </div>`;
  };

  // Build Macro rows (expandable with exact source breakdown!)
  const macroTargetMap = {
    kcal: targets.targetKcal,
    protein_g: targets.proteinG,
    carbs_g: targets.carbsG,
    fiber_g: targets.fiberG || 30,
    sugar_g: 80,
    fat_g: targets.fatG,
    sat_fat_g: Math.round((targets.fatG || 70) * 0.35),
    unsat_fat_g: Math.round((targets.fatG || 70) * 0.65),
    omega3_g: 2.0,
  };

  const rowsHtml = [];
  if (activeMicroCategory === "all" || activeMicroCategory === "macro") {
    const macroHeader = activeMicroCategory === "all"
      ? `<div style="font-size:11px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:var(--accent);padding:4px 2px">Makronährstoffe (Tippen = Quellen)</div>`
      : "";
    if (macroHeader) rowsHtml.push(macroHeader);

    for (const def of MACRO_CATALOG) {
      const total = Number(agg.macros[def.key] || 0);
      const tgt = macroTargetMap[def.key] || 0;
      const pct = tgt > 0 ? Math.min(100, Math.round((total / tgt) * 100)) : 0;
      const sources = (agg.macroSources && agg.macroSources[def.key]) || [];
      rowsHtml.push(`
        <details class="micro-row" style="cursor:pointer">
          <summary style="list-style:none">
            <div class="micro-row-top">
              <strong>${def.name} <span style="font-size:10.5px;color:var(--text-muted);font-weight:500">(${sources.length} Quelle${sources.length === 1 ? "" : "n"} ▾)</span></strong>
              <span style="font-weight:700;color:var(--text-primary)">
                ${total} ${def.unit}
                ${tgt > 0 ? `<span style="color:var(--text-muted);font-weight:500">/ ${tgt} ${def.unit} (${pct}%)</span>` : ""}
              </span>
            </div>
            <div class="bar-track">
              <div class="bar-fill-food" style="width:${pct}%"></div>
            </div>
          </summary>
          ${renderSourcesListHtml(sources, def.unit)}
        </details>
      `);
    }
  }

  // Build Micronutrient rows (expandable with Food vs. Supplement source breakdown!)
  const microList = NUTRIENT_CATALOG.filter((n) => {
    if (activeMicroCategory === "all") return true;
    if (activeMicroCategory === "macro") return false;
    if (activeMicroCategory === "ergogenic") return n.category === "ergogenic" || n.category === "fatty_acid";
    return n.category === activeMicroCategory;
  });

  if (microList.length > 0 && activeMicroCategory === "all") {
    rowsHtml.push(`<div style="font-size:11px;font-weight:800;letter-spacing:0.06em;text-transform:uppercase;color:var(--c-sleep);padding:10px 2px 4px 2px">Mikronährstoffe, Elektrolyte &amp; Ergogenics (Tippen = Quellen)</div>`);
  }

  for (const def of microList) {
    const m = agg.micros[def.key];
    const maxBar = m.target > 0 ? m.target : (m.upperLimit || 100);
    const foodPct = Math.min(100, (m.fromFood / maxBar) * 100);
    const suppPct = Math.min(100 - foodPct, (m.fromSupplements / maxBar) * 100);
    const isOverUl = m.status === "upper_limit";
    const srcCount = (m.sources || []).length;

    rowsHtml.push(`
      <details class="micro-row" style="cursor:pointer">
        <summary style="list-style:none">
          <div class="micro-row-top">
            <strong>${m.name} <span style="font-size:10.5px;color:var(--text-muted);font-weight:500">(${srcCount} Quelle${srcCount === 1 ? "" : "n"} ▾)</span></strong>
            <span style="font-weight:700;color:${isOverUl ? "var(--c-danger)" : "var(--text-primary)"}">
              ${m.total} ${m.unit}
              <span style="color:var(--text-muted);font-weight:500">${m.target > 0 ? `/ ${m.target} ${m.unit} (${m.pctTarget}%)` : (m.upperLimit ? `UL ${m.upperLimit} ${m.unit}` : "")}</span>
            </span>
          </div>
          <div class="bar-track">
            ${isOverUl
              ? `<div class="bar-fill-danger" style="width:100%"></div>`
              : `<div class="bar-fill-food" style="width:${foodPct.toFixed(1)}%"></div><div class="bar-fill-supp" style="width:${suppPct.toFixed(1)}%"></div>`
            }
          </div>
          <div class="micro-sub">
            <span>Nahrung: <strong>${m.fromFood} ${m.unit}</strong> · Supplements: <strong style="color:var(--c-sleep)">${m.fromSupplements} ${m.unit}</strong></span>
            <span>${m.undeclaredCount > 0 ? `⚠ ${m.undeclaredCount} Produkt(e) ohne Angabe` : (m.upperLimit ? `UL: ${m.upperLimit} ${m.unit}` : "")}</span>
          </div>
        </summary>
        ${renderSourcesListHtml(m.sources, m.unit)}
      </details>
    `);
  }

  document.getElementById("microMatrixContainer").innerHTML = rowsHtml.join("");
}

// ---------- RENDER: SCREEN 4 (TDEE & CHARTS) ----------
function renderTdeeScreen() {
  const pt = getLatestTdeePoint();
  const val = bootstrap.validation || {};

  document.getElementById("tdeeCurrentVal").innerHTML = `${pt.tdee_estimated_kcal}<span class="unit">kcal</span>`;
  document.getElementById("tdeeConfPill").textContent = `Konfidenz: ${(pt.confidence_level || "high").toUpperCase()}`;
  document.getElementById("trendWeightVal").innerHTML = `${(pt.trend_weight_kg || 83.6).toFixed(2)}<span class="unit">kg</span>`;
  document.getElementById("scaleWeightSub").textContent = pt.scale_weight_kg
    ? `Letzte Waage: ${pt.scale_weight_kg.toFixed(2)} kg · Δ zum Korridor (82 kg): ${(pt.trend_weight_kg - 82).toFixed(2)} kg`
    : "Kein Wiegewert heute";

  document.getElementById("tdeeFacts").innerHTML = `
    <span>Validierung 444d MacroFactor: <strong>Trend-Gewicht MAE ${val.trend_weight_mae_kg} kg</strong></span><span class="sep">/</span>
    <span>60d TDEE MAE <strong>${val.tdee_mae_last_60d_kcal} kcal</strong></span><span class="sep">/</span>
    <span>Fenster: <strong>21 Tage rollend</strong></span>
  `;
  document.getElementById("tdeeMaePill").textContent = `60d MAE ${val.tdee_mae_last_60d_kcal || 130} kcal`;
  document.getElementById("mfValidationBadge").textContent =
    `Kalibriert vs. 444d MacroFactor (Engine ${val.latest_engine_tdee} vs. MF ${val.latest_mf_expenditure} kcal)`;

  renderCharts();
}

function renderCharts() {
  if (!window.Chart || !tdeeSeries.length) return;
  const totalLen = tdeeSeries.length;
  const winSize = weightRangeDays === "all" ? totalLen : Math.min(totalLen, Number(weightRangeDays) || 90);
  const maxOffset = Math.max(0, totalLen - winSize);
  weightPanOffsetDays = Math.max(0, Math.min(maxOffset, weightPanOffsetDays));
  const endIdx = totalLen - weightPanOffsetDays;
  const startIdx = Math.max(0, endIdx - winSize);
  const weightSlice = tdeeSeries.slice(startIdx, endIdx);
  const wLabels = weightSlice.map((r) => (winSize > 180 ? r.date.slice(2, 7) : r.date.slice(5)));

  const winLbl = document.getElementById("weightWindowLabel");
  if (winLbl && weightSlice.length) {
    const fD = weightSlice[0].date;
    const lD = weightSlice[weightSlice.length - 1].date;
    winLbl.textContent = `${fD.slice(8)}.${fD.slice(5, 7)}.${fD.slice(2, 4)} – ${lD.slice(8)}.${lD.slice(5, 7)}.${lD.slice(2, 4)}`;
  }
  const cntSpan = document.getElementById("weightHistoryCountSpan");
  if (cntSpan) cntSpan.textContent = `${weightSlice.filter((r) => r.scale_weight_kg != null).length} Waage-Werte im Fenster (${totalLen}d Historie)`;

  const slice = tdeeSeries.slice(-90);
  const labels = slice.map((r) => r.date.slice(5));
  const isLight = document.documentElement.getAttribute("data-theme") === "olympic-light";
  const gridCol = isLight ? "rgba(0,0,0,0.07)" : "rgba(255,255,255,0.08)";
  const tickCol = isLight ? "#5C5B57" : "#94A3B8";

  const wCanvas = document.getElementById("weightChart");
  if (wCanvas) {
    if (weightChartInst) weightChartInst.destroy();
    weightChartInst = new Chart(wCanvas, {
      type: "line",
      data: {
        labels: wLabels,
        datasets: [
          {
            label: "EWMA Trend-Gewicht (kg)",
            data: weightSlice.map((r) => r.trend_weight_kg),
            borderColor: "#2DD4BF",
            borderWidth: 2.5,
            pointRadius: 0,
            tension: 0.3,
          },
          {
            label: "Waage (kg)",
            data: weightSlice.map((r) => r.scale_weight_kg),
            borderColor: "rgba(148,163,184,0.45)",
            backgroundColor: "rgba(148,163,184,0.65)",
            showLine: false,
            pointRadius: winSize > 200 ? 1.5 : 3,
          },
          {
            label: "Korridor-Obergrenze (82,0 kg)",
            data: weightSlice.map(() => 82.0),
            borderColor: "rgba(62,224,143,0.55)",
            borderDash: [6, 5],
            borderWidth: 1.5,
            pointRadius: 0,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: { legend: { labels: { color: tickCol, boxWidth: 12, font: { family: "Manrope", size: 11 } } } },
        scales: {
          x: { ticks: { color: tickCol, maxTicksLimit: 8 }, grid: { color: gridCol } },
          y: { ticks: { color: tickCol }, grid: { color: gridCol } },
        },
      },
    });
  }

  const tCanvas = document.getElementById("tdeeChart");
  if (tCanvas) {
    if (tdeeChartInst) tdeeChartInst.destroy();
    const mfByDate = new Map((bootstrap.timeline || []).map((r) => [r.date, r.mf_expenditure_kcal]));
    tdeeChartInst = new Chart(tCanvas, {
      type: "line",
      data: {
        labels,
        datasets: [
          {
            label: "Adaptive TDEE Engine (kcal)",
            data: slice.map((r) => r.tdee_estimated_kcal),
            borderColor: "#6B93FF",
            borderWidth: 2.5,
            pointRadius: 0,
            tension: 0.25,
          },
          {
            label: "MacroFactor Referenz (kcal)",
            data: slice.map((r) => mfByDate.get(r.date) ?? null),
            borderColor: "#FF9F43",
            borderDash: [5, 4],
            borderWidth: 2,
            pointRadius: 0,
            tension: 0.25,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: "index", intersect: false },
        plugins: { legend: { labels: { color: tickCol, boxWidth: 12, font: { family: "Manrope", size: 11 } } } },
        scales: {
          x: { ticks: { color: tickCol, maxTicksLimit: 8 }, grid: { color: gridCol } },
          y: { ticks: { color: tickCol }, grid: { color: gridCol } },
        },
      },
    });
  }
}

// ---------- RENDER: SCREEN 5 (WEEKLY CHECK-IN & GEMINI COACH) ----------
function renderCoachScreen() {
  const phase = getActivePhase();
  const proposal = buildWeeklyCheckinProposal({
    tdeeSeries,
    seasonPhase: phase,
    profile: bootstrap.athlete,
  });

  if (proposal) {
    document.getElementById("weeklyCheckinBox").innerHTML = `
      <div class="meal-row">
        <span>Adaptiver 7d Ø TDEE</span>
        <strong>${proposal.avg_tdee_kcal} kcal <span style="color:var(--text-muted)">(${proposal.delta_tdee_7d_kcal >= 0 ? "+" : ""}${proposal.delta_tdee_7d_kcal} kcal vs. Vorwoche)</span></strong>
      </div>
      <div class="meal-row">
        <span>Trend-Gewicht (7d)</span>
        <strong>${proposal.trend_weight_start_kg ?? "—"} → ${proposal.trend_weight_end_kg ?? "—"} kg</strong>
      </div>
      <div class="meal-row">
        <span>Empfohlene Basis-Ziele (${phase.name})</span>
        <strong>${proposal.recommended_kcal} kcal · <span style="color:var(--c-protein)">${proposal.recommended_protein_g}g P</span> · <span style="color:var(--c-carbs)">${proposal.recommended_carbs_g}g C</span> · <span style="color:var(--c-fat)">${proposal.recommended_fat_g}g F</span></strong>
      </div>
    `;

    // Local data-grounded coach summary (upgraded live via Gemini Edge Function when Supabase is connected!)
    const reportBox = document.getElementById("geminiCoachReportBox");
    if (!reportBox.dataset.liveGemini) {
      reportBox.innerHTML = `
        <p style="margin-bottom:8px"><strong>Daten-Diagnose (${phase.name}):</strong> Dein geschätzter TDEE liegt bei <strong>${proposal.avg_tdee_kcal} kcal</strong> bei einem Trend-Gewicht von <strong>${proposal.trend_weight_end_kg} kg</strong> (Korridor-Ziel: 79–82 kg).</p>
        <ul style="padding-left:18px;display:flex;flex-direction:column;gap:6px">
          <li><strong>Protein-Hebel:</strong> Im November lagst du bei Ø 138 g/Tag (1,65 g/kg). Mit dem neuen Wochenziel von <strong>${proposal.recommended_protein_g} g/Tag (2,1 g/kg)</strong> schützt du Schnellkraft &amp; FCT-Power beim sanften Cut.</li>
          <li><strong>Fett vs. Carbs:</strong> Halte Fett nahe am Minimum (<strong>${proposal.recommended_fat_g} g</strong>) und schiebe die freien Kalorien gezielt als Carbs an deine <strong>Sprung-/ZUL-Tage</strong> (~${proposal.recommended_carbs_g + 45} g).</li>
          <li><strong>Zink-Check (Upper Limit):</strong> Mit Zink Bisglycinat (25 mg) + Orthomol Sport (5 mg) + Nahrung landest du nahe am 40 mg UL — Zink-Kapsel an vollen Orthomol-Tagen ggf. nur jeden 2. Tag nehmen.</li>
          <li><strong>Saison-Regel:</strong> Ab <strong>10.01.2027 (Hallensaison FFM / Luxemburg / Gorzów)</strong> sperrt die Engine automatisch jedes Defizit auf Erhalt/Performance!</li>
        </ul>
      `;
    }
  }

  // Season Phases Timeline
  document.getElementById("seasonPhasesTimeline").innerHTML = (bootstrap.season_phases || [])
    .map(
      (p, idx) => `
    <div style="padding:12px 14px;border-radius:16px;background:var(--border-subtle);border:1px solid ${idx === state.activePhaseIdx ? "var(--accent)" : "var(--border-card)"}">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:4px">
        <strong style="font-size:13px">${p.name}</strong>
        <span class="pill-tag ${p.allow_deficit ? "accent" : "ok"}" style="font-size:10px">${p.allow_deficit ? "Cut erlaubt" : "Defizit gesperrt"}</span>
      </div>
      <div style="font-size:11.5px;color:var(--text-muted);margin-bottom:4px">${p.start_date} → ${p.end_date} · ${p.target_rate_kg_per_week} kg/Wo</div>
      <div style="font-size:11.5px;color:var(--text-secondary)">${p.notes}</div>
    </div>`
    )
    .join("");
}

// ---------- RENDER: SCREEN 6 (SYNC & SETUP) ----------
function renderSyncScreen() {
  const ds = bootstrap.data_sources || {};
  const isConn = sb.isConnected();

  const connPill = document.getElementById("connectionPill");
  const authPill = document.getElementById("sbAuthPill");
  if (isConn) {
    connPill.className = "pill-tag ok";
    connPill.textContent = "Supabase Live verbunden";
    authPill.className = "pill-tag ok";
    authPill.textContent = `Verbunden (${sb.session?.user?.email || "Single-User"})`;
  } else {
    connPill.className = "pill-tag warn";
    connPill.textContent = "Lokal + Historie (Supabase bereit)";
    authPill.className = "pill-tag warn";
    authPill.textContent = sb.isConfigured() ? "Konfiguriert · Login ausstehend" : "Noch nicht verbunden";
  }

  document.getElementById("healthBridgeModePill").textContent = healthBridge.getModeLabel();
  document.getElementById("sbUrlInput").value = sb.config.url || "";
  document.getElementById("sbAnonInput").value = sb.config.anonKey || "";

  // Show inline quick-login banner inside Food-Log if not yet signed in on this device
  const authBanner = document.getElementById("inlineAuthBanner");
  if (authBanner) authBanner.style.display = isConn ? "none" : "block";

  const rows = [
    { name: "MacroFactor Historie", status: `${ds.macrofactor_days} Tage (${ds.macrofactor_range?.[0]} – ${ds.macrofactor_range?.[1]})`, ok: true },
    { name: "Whoop HRV / Recovery / Sleep", status: `${ds.whoop_days} Tage (${ds.whoop_range?.[0]} – ${ds.whoop_range?.[1]})`, ok: true },
    { name: "Trainings-Logs (Sheet / Notion)", status: `${ds.sheet_days} Einträge bis ${ds.sheet_range?.[1]}`, ok: true },
    { name: "Meeting-Kalender Triage", status: `${ds.meeting_triage_count} Status-Einträge im Seed enthalten`, ok: true },
    { name: "Supabase Live DB & Edge Functions", status: isConn ? "Aktiv & synchronisiert" : "Seed SQL fertig — 1× einrichten", ok: isConn },
    { name: "Apple Health Bridge", status: healthBridge.getModeLabel(), ok: true },
  ];
  document.getElementById("dataSourcesList").innerHTML = rows
    .map(
      (r) => `
    <div class="meal-row">
      <span style="font-size:13px;font-weight:600"><span class="source-dot ${r.ok ? "" : "warn"}" style="margin-right:8px"></span>${r.name}</span>
      <span style="font-size:12px;color:var(--text-secondary)">${r.status}</span>
    </div>`
    )
    .join("");
}

function renderAll() {
  recomputeTdee();
  renderToday();
  renderFavorites(document.getElementById("foodSearchInput")?.value || "");
  renderReviewPanel();
  renderMicrosAndSupps();
  renderTdeeScreen();
  renderCoachScreen();
  renderSyncScreen();
}

// ---------- EVENT WIRING ----------
function wireEvents() {
  // Navigation
  document.querySelectorAll(".rail-btn[data-screen], .embed-sub-btn[data-screen]").forEach((b) => {
    b.addEventListener("click", () => switchScreen(b.dataset.screen));
  });
  document.getElementById("quickGoLogBtn").addEventListener("click", () => switchScreen("log"));

  // Default meal time picker to current HH:MM
  const mealTimeEl = document.getElementById("mealTimeInput");
  if (mealTimeEl && !mealTimeEl.value) mealTimeEl.value = currentHHMM();

  // Timeline compact vs full 06-23 toggle
  const tlBtn = document.getElementById("toggleTimelineCompactBtn");
  if (tlBtn) {
    tlBtn.addEventListener("click", () => {
      timelineCompactMode = !timelineCompactMode;
      tlBtn.textContent = timelineCompactMode ? "Alle Stunden (06–23)" : "Kompakt";
      renderToday();
    });
  }

  // Persistent Date Picker Bar (Prev / Calendar / Next / Today)
  document.getElementById("nutrPrevDayBtn")?.addEventListener("click", () => {
    setSelectedDate(shiftIsoDate(state.selectedDate, -1), true);
  });
  document.getElementById("nutrNextDayBtn")?.addEventListener("click", () => {
    setSelectedDate(shiftIsoDate(state.selectedDate, 1), true);
  });
  document.getElementById("nutrTodayBtn")?.addEventListener("click", () => {
    setSelectedDate(getLocalTodayIso(), false);
  });
  document.getElementById("nutrDateInput")?.addEventListener("change", (e) => {
    if (e.target.value) setSelectedDate(e.target.value, true);
  });

  // Auto-advance to new local Today when PWA wakes up the next morning!
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      const nowToday = getLocalTodayIso();
      if (nowToday !== lastKnownTodayIso) {
        lastKnownTodayIso = nowToday;
        if (!userManuallySelectedDate) {
          state.selectedDate = nowToday;
          renderAll();
        }
      }
      pullNutritionFromCloud(false);
    }
  });

  // Weight Graph Time-Range Presets (30 T, 3 M, 6 M, 1 J, Alle) + Pan Left/Right
  document.querySelectorAll("[data-wrange]").forEach((btn) => {
    btn.addEventListener("click", () => {
      weightRangeDays = btn.dataset.wrange === "all" ? "all" : Number(btn.dataset.wrange);
      weightPanOffsetDays = 0;
      document.querySelectorAll("[data-wrange]").forEach((b) => b.classList.toggle("active", b === btn));
      renderCharts();
    });
  });
  document.getElementById("weightPanPrevBtn")?.addEventListener("click", () => {
    const step = weightRangeDays === "all" ? 90 : Math.max(14, Math.round(Number(weightRangeDays) * 0.5));
    weightPanOffsetDays += step;
    renderCharts();
  });
  document.getElementById("weightPanNextBtn")?.addEventListener("click", () => {
    const step = weightRangeDays === "all" ? 90 : Math.max(14, Math.round(Number(weightRangeDays) * 0.5));
    weightPanOffsetDays = Math.max(0, weightPanOffsetDays - step);
    renderCharts();
  });

  // Sync theme, screen jumps, and cross-device auth/cloud sync when embedded inside unified index.html
  window.addEventListener("message", async (e) => {
    if (!e.data) return;
    if (e.data.type === "SET_THEME" && e.data.theme) {
      applyTheme(e.data.theme);
    } else if (e.data.type === "SWITCH_SCREEN" && e.data.screen) {
      switchScreen(e.data.screen);
    } else if (e.data.type === "AUTH_CHANGED" || e.data.type === "FORCE_CLOUD_SYNC") {
      sb.session = sb.loadSession();
      await pullNutritionFromCloud(e.data.type === "FORCE_CLOUD_SYNC");
      renderSyncScreen();
    }
  });
  // (visibilitychange auto-advance + cloud pull handled above)

  // Themes
  document.querySelectorAll(".theme-pill").forEach((b) => {
    b.addEventListener("click", () => applyTheme(b.dataset.setTheme));
  });

  // Water quick add
  document.querySelectorAll("[data-add-water]").forEach((b) => {
    b.addEventListener("click", () => {
      const dt = state.selectedDate;
      state.waterByDate[dt] = (state.waterByDate[dt] || 0) + Number(b.dataset.addWater);
      saveLocalState();
      renderToday();
      showToast(`+${b.dataset.addWater} ml Wasser`);
    });
  });

  // Incomplete day toggle
  document.getElementById("toggleIncompleteDayBtn").addEventListener("click", () => {
    const dt = state.selectedDate;
    state.trackingStatusByDate[dt] =
      state.trackingStatusByDate[dt] === "partial_exclude_tdee" ? "complete" : "partial_exclude_tdee";
    saveLocalState();
    renderAll();
    showToast(
      state.trackingStatusByDate[dt] === "partial_exclude_tdee"
        ? "Tag aus TDEE-Berechnung ausgeschlossen (compliance-neutral)"
        : "Tag wieder als vollständig markiert"
    );
  });

  // Season phase & Load tier selectors
  document.getElementById("seasonPhaseSelect").addEventListener("change", (e) => {
    state.activePhaseIdx = Number(e.target.value);
    saveLocalState();
    renderAll();
  });
  document.getElementById("loadTierSelect").addEventListener("change", (e) => {
    state.loadTier = e.target.value;
    saveLocalState();
    renderAll();
  });

  // Food-Log Unified Mode Tabs (AI Photo/Text | Live Product Search/Barcode | Favorites/Custom)
  document.querySelectorAll(".food-mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = btn.dataset.fmode;
      document.querySelectorAll(".food-mode-btn").forEach((b) => b.classList.toggle("primary", b === btn));
      document.getElementById("foodModeAi").style.display = m === "ai" ? "flex" : "none";
      document.getElementById("foodModeSearch").style.display = m === "search" ? "flex" : "none";
      document.getElementById("foodModeFavs").style.display = m === "favs" ? "flex" : "none";
    });
  });

  // Inline Quick Login (URL & Publishable Key are pre-configured — user only enters Email + Password once!)
  document.getElementById("inlineLoginBtn").addEventListener("click", async () => {
    const email = document.getElementById("inlineEmailInput").value.trim();
    const pass = document.getElementById("inlinePassInput").value;
    if (!email || !pass) return showToast("Bitte E-Mail und Passwort eingeben.");
    try {
      await sb.signInWithPassword(email, pass);
      await pullNutritionFromCloud(false);
      renderSyncScreen();
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: "AUTH_CHANGED" }, "*");
      }
      showToast("Angemeldet! Foto-KI & Cloud-Sync über alle Geräte sind aktiv.");
    } catch (err) {
      showToast("Login fehlgeschlagen: " + err.message);
    }
  });

  // Food search inside Favorites
  document.getElementById("foodSearchInput").addEventListener("input", (e) => renderFavorites(e.target.value));

  // Custom Food quick creator
  document.getElementById("toggleCustomFoodFormBtn").addEventListener("click", () => {
    const f = document.getElementById("customFoodForm");
    f.style.display = f.style.display === "none" ? "flex" : "none";
  });
  document.getElementById("saveCustomFoodBtn").addEventListener("click", () => {
    const name = document.getElementById("cfName").value.trim();
    const kcal = Number(document.getElementById("cfKcal").value);
    if (!name || !Number.isFinite(kcal)) return showToast("Bitte Name und kcal/100g angeben.");
    const food = {
      source: "custom",
      external_id: "custom_" + Date.now(),
      name,
      brand: "Eigenes Produkt",
      serving_default_g: Number(document.getElementById("cfServing").value) || 100,
      serving_label: `${Number(document.getElementById("cfServing").value) || 100} g`,
      kcal_per_100g: kcal,
      protein_g: Number(document.getElementById("cfProt").value) || 0,
      carbs_g: Number(document.getElementById("cfCarbs").value) || 0,
      fat_g: Number(document.getElementById("cfFat").value) || 0,
      fiber_g: null, sugar_g: null, sat_fat_g: null, unsat_fat_g: null, omega3_g: null,
      micro_completeness: "macros_only",
      micronutrients_per_100g: {},
      is_favorite: true,
    };
    state.customFoods.unshift(food);
    saveLocalState();
    document.getElementById("customFoodForm").style.display = "none";
    document.getElementById("cfName").value = "";
    renderFavorites();
    showToast(`${name} gespeichert — jetzt in deinen Favoriten!`);
  });

  // Client-side image compression for iPhone/Desktop photos (max 1280px JPEG ~120KB -> fast & reliable!)
  function compressPhotoFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Foto konnte nicht gelesen werden."));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => resolve({ dataUrl: String(reader.result), mime: file.type || "image/jpeg" });
        img.onload = () => {
          const maxDim = 1024;
          let w = img.width, h = img.height;
          if (w > maxDim || h > maxDim) {
            const scale = maxDim / Math.max(w, h);
            w = Math.round(w * scale);
            h = Math.round(h * scale);
          }
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          canvas.getContext("2d").drawImage(img, 0, 0, w, h);
          const dataUrl = canvas.toDataURL("image/jpeg", 0.78);
          resolve({ dataUrl, mime: "image/jpeg" });
        };
        img.src = String(reader.result);
      };
      reader.readAsDataURL(file);
    });
  }

  // Photo input preview + compressed base64
  document.getElementById("mealPhotoInput").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const { dataUrl, mime } = await compressPhotoFile(file);
      pendingPhotoBase64 = dataUrl;
      pendingPhotoMime = mime;
      document.getElementById("mealPhotoPreview").src = dataUrl;
      document.getElementById("mealPhotoPreviewWrap").style.display = "block";
    } catch (err) {
      showToast(err.message);
    }
  });

  document.getElementById("removePhotoBtn").addEventListener("click", () => {
    pendingPhotoBase64 = null;
    document.getElementById("mealPhotoInput").value = "";
    document.getElementById("mealPhotoPreviewWrap").style.display = "none";
  });

  // REAL Gemini Helium Meal Analysis (NO fake chicken/broccoli demo fallback ever!)
  document.getElementById("analyzeMealBtn").addEventListener("click", async () => {
    const note = document.getElementById("mealNoteInput").value.trim();
    const statusEl = document.getElementById("analyzeStatusText");
    if (!pendingPhotoBase64 && !note) {
      showToast("Bitte zuerst ein Foto aufnehmen oder eine Mahlzeit als Text eingeben.");
      return;
    }
    if (!sb.isConnected()) {
      document.getElementById("inlineAuthBanner").style.display = "block";
      statusEl.textContent = "Bitte oben kurz mit E-Mail & Passwort einloggen.";
      showToast("Für die Gemini Foto-/Text-Analyse bitte kurz oben einloggen.");
      return;
    }

    const btn = document.getElementById("analyzeMealBtn");
    btn.disabled = true;
    statusEl.textContent = "Analysiere mit Gemini Helium + USDA / Open Food Facts...";
    try {
      const result = await sb.invokeFunction("analyze-meal", {
        image_base64: pendingPhotoBase64,
        mime_type: pendingPhotoMime,
        user_note: note,
        recent_foods: (state.recentFoodHistory || []).slice(0, 30),
      });
      pendingReview = result;
      renderReviewPanel();
      statusEl.textContent = `✓ ${result.items?.length || 0} Zutat(en) erkannt (${result.model || "gemini-helium"}).`;
      showToast("Echte Analyse fertig — bitte kurz prüfen & loggen!");
    } catch (err) {
      statusEl.textContent = `Fehler: ${err.message}`;
      showToast("Analyse-Fehler: " + err.message);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById("clearReviewBtn").addEventListener("click", () => {
    pendingReview = null;
    renderReviewPanel();
  });

  document.getElementById("confirmReviewBtn").addEventListener("click", () => {
    if (!pendingReview?.items?.length) return;
    let logged = 0;
    for (const it of pendingReview.items) {
      if (it.matched_food) {
        const portionTxt = it.unit && it.unit !== "g" ? `${it.unit_amount} ${it.unit}` : null;
        logFoodItem(it.matched_food, it.estimated_grams, it.confidence, portionTxt);
        logged++;
      }
    }
    if (logged === 0) {
      showToast("Keine zugeordneten Nährwerte gefunden — bitte über Produktsuche ergänzen.");
      return;
    }
    pendingReview = null;
    pendingPhotoBase64 = null;
    document.getElementById("mealPhotoInput").value = "";
    document.getElementById("mealPhotoPreviewWrap").style.display = "none";
    document.getElementById("mealNoteInput").value = "";
    renderReviewPanel();
    switchScreen("today");
  });

  // UNIVERSAL LIVE PRODUCT & BARCODE SEARCH (Works immediately on DE/EU Open Food Facts + Favorites + USDA!)
  function mapOffProductToFood(p) {
    const n = p.nutriments || {};
    const ean = String(p.code || "");
    return {
      source: "open_food_facts",
      external_id: ean,
      name: p.product_name_de || p.product_name || `Produkt ${ean}`,
      brand: p.brands || "Open Food Facts DE",
      serving_default_g: Number(p.serving_quantity) || 100,
      serving_label: p.serving_size || "100 g",
      kcal_per_100g: Number(n["energy-kcal_100g"]) || 0,
      protein_g: Number(n["proteins_100g"]) || 0,
      carbs_g: Number(n["carbohydrates_100g"]) || 0,
      fiber_g: n["fiber_100g"] != null ? Number(n["fiber_100g"]) : null,
      sugar_g: n["sugars_100g"] != null ? Number(n["sugars_100g"]) : null,
      fat_g: Number(n["fat_100g"]) || 0,
      sat_fat_g: n["saturated-fat_100g"] != null ? Number(n["saturated-fat_100g"]) : null,
      unsat_fat_g: null,
      omega3_g: n["omega-3-fat_100g"] != null ? Number(n["omega-3-fat_100g"]) : null,
      micro_completeness: "macros_only",
      micronutrients_per_100g: {
        sodium_mg: n["salt_100g"] != null ? Number(n["salt_100g"]) * 400 : null,
        calcium_mg: n["calcium_100g"] != null ? Number(n["calcium_100g"]) * 1000 : null,
        iron_mg: n["iron_100g"] != null ? Number(n["iron_100g"]) * 1000 : null,
        magnesium_mg: n["magnesium_100g"] != null ? Number(n["magnesium_100g"]) * 1000 : null,
        vit_c_mg: n["vitamin-c_100g"] != null ? Number(n["vitamin-c_100g"]) * 1000 : null,
        vit_d_mcg: n["vitamin-d_100g"] != null ? Number(n["vitamin-d_100g"]) * 1e6 : null,
      },
    };
  }

  async function runUniversalProductSearch() {
    const q = document.getElementById("universalProductInput").value.trim();
    const st = document.getElementById("universalSearchStatus");
    const box = document.getElementById("universalSearchResults");
    if (!q) return showToast("Bitte Produktname oder Barcode eingeben.");

    st.textContent = `Gemini analysiert "${q}" & sucht zuerst im deutschen Markt (Open Food Facts DACH)...`;
    box.innerHTML = "";
    const results = [];
    const seenKeys = new Set();
    let aiIntent = null;
    const addUnique = (food, tag) => {
      if (!food || !food.name) return;
      const k = `${(food.external_id || "").toLowerCase()}|${food.name.toLowerCase()}`;
      if (seenKeys.has(k)) return;
      seenKeys.add(k);
      results.push({ food, tag });
    };

    // 0. Personal Brand & Recent History Memory FIRST (REWE / Globus / dm / Rossmann products Luka actually used!)
    const recentHits = (state.recentFoodHistory || []).filter(
      (f) => f.name.toLowerCase().includes(q.toLowerCase()) || (f.brand || "").toLowerCase().includes(q.toLowerCase()) || f.external_id === q
    );
    recentHits.forEach((f) => addUnique(f, `⭐ Zuletzt genutzt (${f.use_count || 1}×)`));

    // 1. Local favorites & cached foods match
    const localHits = getAllFoods().filter(
      (f) => f.name.toLowerCase().includes(q.toLowerCase()) || (f.brand || "").toLowerCase().includes(q.toLowerCase()) || f.external_id === q
    );
    localHits.forEach((f) => addUnique(f, "Favorit / Cache"));

    try {
      const isBarcode = /^[0-9]{8,14}$/.test(q);
      if (isBarcode) {
        let foundViaServer = false;
        if (sb.isConnected()) {
          const sbRes = await sb.invokeFunction("analyze-meal", {}, { method: "GET", query: `barcode=${encodeURIComponent(q)}` }).catch(() => null);
          if (sbRes?.product) {
            addUnique(sbRes.product, "Open Food Facts Barcode ✓");
            foundViaServer = true;
          }
        }
        if (!foundViaServer) {
          const r = await fetch(`https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(q)}.json`);
          const j = await r.json();
          if (j.status === 1 && j.product) {
            addUnique(mapOffProductToFood(j.product), "Open Food Facts Barcode ✓");
          }
        }
      } else {
        // 2. Server-side Gemini-First + Open Food Facts DACH + clean USDA fallback!
        if (sb.isConnected()) {
          const sbData = await sb.invokeFunction("analyze-meal", {}, { method: "GET", query: `search=${encodeURIComponent(q)}` }).catch(() => null);
          aiIntent = sbData?.ai_intent || null;
          const serverItems = sbData?.results || sbData?.foods || [];
          for (const item of serverItems) {
            const tag = item.source === "open_food_facts"
              ? "DE-Supermarkt ✓"
              : (item.micro_completeness === "full" ? "USDA Naturprodukt ✓" : "USDA Fallback");
            addUnique(item, tag);
          }
        } else {
          const offData = await fetch(
            `https://search.openfoodfacts.org/search?q=${encodeURIComponent(q + ' countries:("en:germany" OR "en:austria" OR "en:switzerland")')}&page_size=10&langs=de&sort_by=-unique_scans_n`
          ).then((r) => r.json()).catch(() => ({ hits: [] }));
          for (const p of offData?.hits || []) {
            if (p.product_name) {
              addUnique(mapOffProductToFood(p), "DE-Supermarkt ✓");
            }
          }
        }
      }
    } catch (err) {
      st.textContent = `Such-Hinweis: ${err.message}`;
    }

    if (!results.length) {
      st.innerHTML = `Keine direkten Treffer für <strong>„${q}“</strong>. Tipp: Nutze links <strong>Foto &amp; Freitext (KI)</strong> oder lege es unter <strong>Favoriten &amp; Eigenes</strong> an.`;
      return;
    }

    const defUnit = aiIntent?.suggested_unit && HOUSEHOLD_UNITS.some((u) => u.id === aiIntent.suggested_unit)
      ? aiIntent.suggested_unit
      : "g";
    const aiLabel = aiIntent?.name_de
      ? `KI-Analyse: <strong>${aiIntent.name_de}</strong> (${aiIntent.is_unprocessed_whole_food ? "Naturprodukt" : "DE-Supermarkt-Priorität"}) · `
      : "";
    st.innerHTML = `${aiLabel}${results.length} Treffer — Menge &amp; Einheit (g, ml, TL, EL, Scheibe, Cup) wählen und loggen:`;

    box.innerHTML = results
      .slice(0, 14)
      .map((r, i) => {
        const initAmt = defUnit !== "g"
          ? (Number(aiIntent?.suggested_amount) || 1)
          : Math.round(r.food.serving_default_g || 100);
        const initGrams = Math.max(
          1,
          Math.round(initAmt * estimateGramsPerUnit(r.food.name, defUnit, r.food, aiIntent?.suggested_unit, aiIntent?.grams_per_unit))
        );
        return `
      <div class="meal-row" style="flex-wrap:wrap">
        <div style="flex:1;min-width:180px">
          <div style="font-size:13px;font-weight:600">${r.food.name}
            <span class="pill-tag ${r.tag.includes("DE-Supermarkt") ? "ok" : ""}" style="font-size:10px;padding:2px 7px;margin-left:4px">${r.tag}</span>
          </div>
          <div class="meal-meta">${r.food.brand || ""} · ${Math.round(r.food.kcal_per_100g)} kcal/100g · P ${r.food.protein_g}g · C ${r.food.carbs_g}g · F ${r.food.fat_g}g <span data-srch-eq="${i}" style="color:var(--accent);font-weight:600">${defUnit !== "g" ? `· ≈ ${initGrams} g` : ""}</span></div>
        </div>
        <div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap">
          <input type="number" min="0.25" step="any" value="${initAmt}" data-srch-amt="${i}" class="input-field" style="width:66px;padding:6px 7px;text-align:right" />
          <select data-srch-unit="${i}" class="select-field" style="width:auto;padding:6px 7px;font-size:12px">${buildUnitOptionsHtml(defUnit)}</select>
          <button class="btn-pill sm primary" data-srch-log="${i}">+ Loggen</button>
          <button class="btn-pill sm" data-srch-fav="${i}" title="Als Favorit speichern">★</button>
        </div>
      </div>`;
      })
      .join("");

    const updateSearchEq = (idx) => {
      const amt = Math.max(0.1, Number(box.querySelector(`[data-srch-amt="${idx}"]`)?.value) || 1);
      const unit = box.querySelector(`[data-srch-unit="${idx}"]`)?.value || "g";
      const g = Math.max(1, Math.round(amt * estimateGramsPerUnit(results[idx].food.name, unit, results[idx].food, aiIntent?.suggested_unit, aiIntent?.grams_per_unit)));
      const eqEl = box.querySelector(`[data-srch-eq="${idx}"]`);
      if (eqEl) eqEl.textContent = unit !== "g" ? `· ≈ ${g} g` : "";
      return { amt, unit, grams: g };
    };

    box.querySelectorAll("[data-srch-unit]").forEach((sel) => {
      sel.addEventListener("change", () => {
        const idx = Number(sel.dataset.srchUnit);
        const amtEl = box.querySelector(`[data-srch-amt="${idx}"]`);
        if (amtEl) amtEl.value = String(defaultAmountForUnit(sel.value, results[idx].food.serving_default_g || 100));
        updateSearchEq(idx);
      });
    });
    box.querySelectorAll("[data-srch-amt]").forEach((inp) => {
      inp.addEventListener("input", () => updateSearchEq(Number(inp.dataset.srchAmt)));
    });
    box.querySelectorAll("[data-srch-log]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.srchLog);
        const { amt, unit, grams } = updateSearchEq(idx);
        logFoodItem(results[idx].food, grams, 1.0, unit !== "g" ? `${amt} ${unit}` : null);
      });
    });
    box.querySelectorAll("[data-srch-fav]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.dataset.srchFav);
        const f = results[idx].food;
        if (!state.customFoods.some((x) => x.name === f.name)) {
          state.customFoods.unshift({ ...f, is_favorite: true });
          saveLocalState();
          renderFavorites();
        }
        showToast(`★ ${f.name} in Favoriten gespeichert!`);
      });
    });
  }

  document.getElementById("universalSearchBtn").addEventListener("click", runUniversalProductSearch);
  document.getElementById("universalProductInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") runUniversalProductSearch();
  });

  // LIVE CAMERA BARCODE SCANNER (EAN-13 / EAN-8 / UPC — tuned for iOS Safari 1D barcode autofocus!)
  let html5QrScanner = null;
  async function stopBarcodeScanner() {
    const wrap = document.getElementById("barcodeScannerWrap");
    if (html5QrScanner) {
      try {
        await html5QrScanner.stop();
        html5QrScanner.clear();
      } catch (_) {}
      html5QrScanner = null;
    }
    if (wrap) wrap.style.display = "none";
  }

  async function onBarcodeDetected(rawCode) {
    const cleanCode = String(rawCode || "").replace(/[^0-9A-Za-z]/g, "").trim();
    if (!cleanCode) return;
    await stopBarcodeScanner();
    document.getElementById("universalProductInput").value = cleanCode;
    showToast(`Barcode erkannt: ${cleanCode}`);
    runUniversalProductSearch();
  }

  document.getElementById("scanBarcodeBtn")?.addEventListener("click", async () => {
    const wrap = document.getElementById("barcodeScannerWrap");
    if (html5QrScanner) {
      await stopBarcodeScanner();
      return;
    }
    if (!window.Html5Qrcode) {
      showToast("Barcode-Scanner lädt noch — bitte 2 Sek. warten oder EAN eintippen.");
      return;
    }
    wrap.style.display = "block";
    const st = document.getElementById("universalSearchStatus");
    st.textContent = "Kamera startet (HD-Autofokus) — Barcode waagerecht ins Feld halten...";
    try {
      const F = window.Html5QrcodeSupportedFormats;
      const formats = F
        ? [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.CODE_128, F.CODE_39, F.ITF]
        : undefined;
      // CRITICAL: formatsToSupport & experimentalFeatures MUST be passed in the constructor!
      html5QrScanner = new window.Html5Qrcode("barcodeReader", {
        formatsToSupport: formats,
        experimentalFeatures: { useBarCodeDetectorIfSupported: true },
        verbose: false,
      });
      await html5QrScanner.start(
        { facingMode: "environment" },
        {
          fps: 15,
          aspectRatio: 1.777,
          disableFlip: false,
          qrbox: (vw, vh) => ({
            width: Math.max(200, Math.floor(vw * 0.88)),
            height: Math.max(100, Math.floor(Math.min(vh * 0.48, 170))),
          }),
          videoConstraints: {
            facingMode: { ideal: "environment" },
            width: { ideal: 1920 },
            height: { ideal: 1080 },
            focusMode: "continuous",
          },
        },
        (decodedText) => onBarcodeDetected(decodedText),
        () => {}
      );
    } catch (err) {
      await stopBarcodeScanner();
      st.textContent = `Kamera-Hinweis: ${err?.message || err}. Bitte Kamera-Zugriff in Safari erlauben oder EAN direkt eintippen.`;
      showToast("Kamera konnte nicht gestartet werden.");
    }
  });

  // Manual high-res single-frame capture & decode button ("⚡ Jetzt lesen") if autofocus took a moment
  document.getElementById("snapBarcodeFrameBtn")?.addEventListener("click", async () => {
    const vid = document.querySelector("#barcodeReader video");
    const st = document.getElementById("universalSearchStatus");
    if (!vid || !vid.videoWidth) return showToast("Kamera ist noch nicht bereit.");
    st.textContent = "Scanne aktuelles HD-Kamerabild...";
    try {
      const canvas = document.createElement("canvas");
      canvas.width = vid.videoWidth;
      canvas.height = vid.videoHeight;
      canvas.getContext("2d").drawImage(vid, 0, 0, canvas.width, canvas.height);

      // 1. Try native BarcodeDetector on full HD frame if supported
      if ("BarcodeDetector" in window) {
        try {
          const det = new window.BarcodeDetector({ formats: ["ean_13", "ean_8", "upc_a", "upc_e", "code_128"] });
          const found = await det.detect(canvas);
          if (found && found[0]?.rawValue) {
            return onBarcodeDetected(found[0].rawValue);
          }
        } catch (_) {}
      }

      // 2. Try html5-qrcode scanFile on full HD snapshot
      const blob = await new Promise((res) => canvas.toBlob(res, "image/jpeg", 0.92));
      if (blob && window.Html5Qrcode) {
        const file = new File([blob], "barcode.jpg", { type: "image/jpeg" });
        const F = window.Html5QrcodeSupportedFormats;
        const tempId = "barcodeReader";
        await stopBarcodeScanner();
        const reader = new window.Html5Qrcode(tempId, {
          formatsToSupport: F ? [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.CODE_128] : undefined,
          experimentalFeatures: { useBarCodeDetectorIfSupported: true },
          verbose: false,
        });
        try {
          const decoded = await reader.scanFile(file, false);
          if (decoded) return onBarcodeDetected(decoded);
        } catch (_) {
          st.textContent = "Barcode war im Bild noch nicht scharf genug — näher/heller halten oder EAN eintippen.";
          showToast("Kein Barcode im Bild erkannt — bitte etwas schärfer/heller halten.");
        } finally {
          try { reader.clear(); } catch (_) {}
        }
      }
    } catch (err) {
      st.textContent = `Scan-Hinweis: ${err.message}`;
    }
  });

  document.getElementById("stopBarcodeBtn")?.addEventListener("click", stopBarcodeScanner);

  // Add custom supplement directly in Mikros & Supplements tab
  document.getElementById("toggleNewSuppBtn").addEventListener("click", () => {
    const f = document.getElementById("newSuppForm");
    f.style.display = f.style.display === "none" ? "flex" : "none";
  });
  document.getElementById("saveNewSuppBtn").addEventListener("click", () => {
    const name = document.getElementById("nsName").value.trim();
    const val = Number(document.getElementById("nsNutrientVal").value);
    const key = document.getElementById("nsNutrientKey").value;
    if (!name) return showToast("Bitte Namen für das Supplement eingeben.");
    const newSupp = {
      name,
      brand: "Custom",
      default_dose_amount: 1,
      default_dose_unit: document.getElementById("nsDose").value.trim() || "Portion",
      timing_slot: document.getElementById("nsTiming").value,
      active: true,
      nutrients_per_dose: Number.isFinite(val) && val > 0 ? { [key]: val } : {},
      notes: "Eigenes Supplement",
    };
    state.customSupplements.unshift(newSupp);
    saveLocalState();
    document.getElementById("newSuppForm").style.display = "none";
    document.getElementById("nsName").value = "";
    renderAll();
    showToast(`${name} zum Supplement-Stack hinzugefügt!`);
  });

  // Check all base supplements
  document.getElementById("checkAllSuppsBtn").addEventListener("click", () => {
    const dt = state.selectedDate;
    state.suppsByDate[dt] = state.suppsByDate[dt] || {};
    for (const s of bootstrap.supplement_stack || []) {
      if (!s.name.toLowerCase().includes("koffein")) {
        state.suppsByDate[dt][s.name] = true;
      }
    }
    saveLocalState({ syncNotion: true });
    renderAll();
    showToast("Basis-Supplement-Stack abgehakt & automatisch mit Notion gesynct!");
  });

  // Micro category filters
  document.querySelectorAll(".micro-filter-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeMicroCategory = btn.dataset.mcat;
      document.querySelectorAll(".micro-filter-btn").forEach((b) => b.classList.toggle("primary", b === btn));
      renderMicrosAndSupps();
    });
  });

  // Quick Weight Save
  document.getElementById("saveWeightBtn").addEventListener("click", async () => {
    const w = Number(document.getElementById("quickWeightInput").value);
    const bf = document.getElementById("quickBfInput").value ? Number(document.getElementById("quickBfInput").value) : null;
    if (!w || w < 50 || w > 140) return showToast("Bitte realistisches Gewicht in kg eingeben.");
    const dt = state.selectedDate;
    state.customWeightsByDate[dt] = { weight: w, bf };
    saveLocalState();
    if (sb.isConnected()) {
      await sb.upsertBiometrics({ log_date: dt, scale_weight_kg: w, body_fat_pct: bf }).catch(() => {});
    }
    renderAll();
    showToast(`Gewicht ${w.toFixed(2)} kg gespeichert · EWMA & TDEE aktualisiert!`);
  });

  // Weekly Check-in Accept & Gemini Coach
  document.getElementById("acceptCheckinBtn").addEventListener("click", () => {
    const pt = getLatestTdeePoint();
    state.acceptedTargets = { tdeeKcal: pt.tdee_estimated_kcal, acceptedAt: new Date().toISOString() };
    saveLocalState();
    document.getElementById("checkinStatusPill").className = "pill-tag ok";
    document.getElementById("checkinStatusPill").textContent = "Übernommen ✓";
    renderAll();
    showToast("Neue Wochenziele übernommen!");
  });

  document.getElementById("runGeminiCoachBtn").addEventListener("click", async () => {
    if (!sb.isConnected()) {
      showToast("Lokales Coaching-Briefing ist aktiv — für Live-Gemini bitte Supabase in Tab 'Sync' verbinden.");
      return;
    }
    showToast("Frage Gemini Coach an...");
    try {
      const proposal = buildWeeklyCheckinProposal({ tdeeSeries, seasonPhase: getActivePhase(), profile: bootstrap.athlete });
      const res = await sb.invokeFunction("weekly-checkin", {
        checkin: proposal,
        season_phase: getActivePhase(),
        athlete: bootstrap.athlete,
      });
      const r = res.report || {};
      const box = document.getElementById("geminiCoachReportBox");
      box.dataset.liveGemini = "1";
      box.innerHTML = `
        <p style="margin-bottom:8px"><strong>${r.headline || "Gemini Coaching-Briefing"}</strong></p>
        <p style="margin-bottom:8px">${r.energy_verdict || ""}</p>
        <ul style="padding-left:18px;display:flex;flex-direction:column;gap:5px">
          ${(r.action_items || []).map((a) => `<li>${a}</li>`).join("")}
        </ul>
        ${r.fueling_tip_next_key_session ? `<p style="margin-top:8px;color:var(--c-sprint)"><strong>Key-Session-Tipp:</strong> ${r.fueling_tip_next_key_session}</p>` : ""}
      `;
      showToast("Gemini Coach Briefing aktualisiert!");
    } catch (err) {
      showToast("Coach Fehler: " + err.message);
    }
  });

  // Supabase Save & Login
  document.getElementById("sbSaveLoginBtn").addEventListener("click", async () => {
    const url = document.getElementById("sbUrlInput").value.trim();
    const anonKey = document.getElementById("sbAnonInput").value.trim();
    const email = document.getElementById("sbEmailInput").value.trim();
    const pass = document.getElementById("sbPassInput").value;
    sb.saveConfig({ url, anonKey });
    if (email && pass) {
      try {
        await sb.signInWithPassword(email, pass);
        await pullNutritionFromCloud(false);
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: "AUTH_CHANGED" }, "*");
        }
        showToast("Erfolgreich bei Supabase angemeldet & synchronisiert!");
      } catch (err) {
        showToast("Login Fehler: " + err.message);
      }
    } else {
      showToast("Supabase-Konfiguration gespeichert.");
    }
    renderSyncScreen();
  });

  document.getElementById("sbLogoutBtn").addEventListener("click", () => {
    sb.signOut();
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: "AUTH_CHANGED" }, "*");
    }
    renderSyncScreen();
    showToast("Abgemeldet.");
  });

  // 2-Way Notion Sync Toggle & Buttons (Auto-Sync fills Calories/Macros/Supplements safely!)
  const autoNotionChk = document.getElementById("autoNotionSyncChk");
  if (autoNotionChk) {
    autoNotionChk.checked = isAutoNotionSyncEnabled();
    autoNotionChk.addEventListener("change", () => {
      localStorage.setItem(AUTO_NOTION_KEY, autoNotionChk.checked ? "1" : "0");
      showToast(autoNotionChk.checked ? "Auto-Sync → Notion aktiviert" : "Auto-Sync → Notion pausiert");
      if (autoNotionChk.checked) scheduleAutoNotionNutritionPush(state.selectedDate);
    });
  }

  const triggerNotion = async (mode) => {
    const st = document.getElementById("notionSyncStatus");
    if (!sb.isConnected()) {
      st.textContent = "Bitte zuerst Supabase verbinden (Edge Function /sync-notion).";
      return showToast("Supabase zuerst verbinden.");
    }
    st.textContent = `Starte Notion Sync (${mode})...`;
    try {
      const reqBody = {
        mode: mode === "push" ? "push_nutrition" : mode,
        confirm_write: mode === "push",
        auto_nutrition_sync: mode === "push",
        log_date: state.selectedDate,
        ...(mode === "push" ? { nutrition_totals: buildTodayNutritionPayloadForNotion(state.selectedDate) } : {}),
      };
      const res = await sb.invokeFunction("sync-notion", reqBody);
      if (mode === "push" && res?.missing_page_dates?.length) {
        st.textContent = `ℹ️ Keine Notion-Zeile für ${state.selectedDate} gefunden — erst Tag in Notion anlegen, dann wird automatisch befüllt.`;
      } else {
        st.textContent = `✓ Erfolgreich: ${res.pulled || 0} Trainingstage & ${res.pulled_strength_sets || 0} Kraftsätze geholt · ${res.pushed || 0} Tag(e) in Notion aktualisiert.`;
      }
      showToast("Notion Sync abgeschlossen!");
    } catch (err) {
      st.textContent = `Fehler: ${err.message}`;
    }
  };
  document.getElementById("notionPullBtn").addEventListener("click", () => triggerNotion("pull"));
  document.getElementById("notionPushBtn").addEventListener("click", () => triggerNotion("push"));

  // Read-only verification of all Secrets & external APIs (Gemini Helium, USDA, Notion DB 1+2)
  document.getElementById("checkSecretsBtn").addEventListener("click", async () => {
    const st = document.getElementById("notionSyncStatus");
    if (!sb.isConnected()) {
      st.textContent = "Bitte zuerst Supabase verbinden & anmelden.";
      return showToast("Supabase zuerst verbinden.");
    }
    st.textContent = "Prüfe alle Secrets & APIs (100 % nur lesend)...";
    try {
      const [apiCheck, notionCheck] = await Promise.all([
        sb.invokeFunction("analyze-meal", {}, { method: "GET", query: "check=1" }),
        sb.invokeFunction("sync-notion", { mode: "check" }),
      ]);
      const s = apiCheck.secrets || {};
      st.innerHTML =
        `✓ <strong>${apiCheck.model}</strong>: ${s.GEMINI_API_KEY?.reachable ? "Live OK" : (s.GEMINI_API_KEY?.set ? "Key gesetzt, Fehler" : "Fehlt")} · ` +
        `<strong>USDA</strong>: ${s.USDA_FDC_API_KEY?.reachable ? "Live OK" : (s.USDA_FDC_API_KEY?.set ? "Key gesetzt, Fehler" : "Fehlt")} · ` +
        `<strong>Notion Training</strong>: ${notionCheck.trainingstagebuch_readable ? "Lesbar ✓" : "Keine Freigabe"} · ` +
        `<strong>Notion Kraft</strong>: ${notionCheck.krafttraining_readable ? "Lesbar ✓" : "Keine Freigabe"} · ` +
        `<strong>Webhook Secret</strong>: ${s.HEALTH_WEBHOOK_SECRET?.set ? "OK ✓" : "Fehlt"}`;
      showToast("Secret- & API-Check abgeschlossen!");
    } catch (err) {
      st.textContent = `Check Fehler: ${err.message}`;
    }
  });
}

// ---------- BOOTSTRAP ----------
async function init() {
  if (new URLSearchParams(window.location.search).get("embed") === "1") {
    document.documentElement.setAttribute("data-embed", "1");
  }
  applyTheme(localStorage.getItem(THEME_KEY) || "olympic-glass");
  try {
    const res = await fetch(`./data/nutrition_bootstrap.json?t=${Date.now()}`);
    bootstrap = await res.json();
  } catch (err) {
    console.error("Bootstrap load failed:", err);
    showToast("Fehler beim Laden von nutrition_bootstrap.json");
    return;
  }

  // Populate Season Phase dropdown
  const phaseSel = document.getElementById("seasonPhaseSelect");
  phaseSel.innerHTML = (bootstrap.season_phases || [])
    .map((p, idx) => `<option value="${idx}" ${idx === state.activePhaseIdx ? "selected" : ""}>${p.name}</option>`)
    .join("");
  document.getElementById("loadTierSelect").value = state.loadTier;

  wireEvents();
  bindMealEditModalEvents();
  const reqScreen = new URLSearchParams(window.location.search).get("screen");
  if (reqScreen) switchScreen(reqScreen);
  renderAll();
  await pullNutritionFromCloud(false);
  await pullFullWeightHistoryFromCloud();
}

init();
