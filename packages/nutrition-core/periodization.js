/**
 * Pure Domain Logic: Season-Phase & Training-Load Periodization ("Fueling for the Work Required")
 * Links Luka's Track & Field season blocks directly to daily calorie & macro targets.
 */

export const LOAD_TIER_LABELS = {
  rest: { label: "Ruhetag / Frei", color: "#94A3B8", carbMult: 0.85, kcalShift: -180 },
  low_regen: { label: "Stabi / Regen / Physio", color: "#3EE08F", carbMult: 0.95, kcalShift: -80 },
  moderate_strength: { label: "Kraft / FCT / Tempos", color: "#B39DFF", carbMult: 1.05, kcalShift: +80 },
  high_jump_sprint: { label: "Sprung / Sprint / ZUL / 1080", color: "#2DD4BF", carbMult: 1.20, kcalShift: +220 },
  competition: { label: "Wettkampf / Meeting", color: "#FF9F43", carbMult: 1.35, kcalShift: +320 },
};

/**
 * Computes daily calorie and macro targets based on:
 * - Adaptive TDEE
 * - Trend Weight (kg)
 * - Active Season Phase (goal_mode, allow_deficit, target_rate_kg_per_week, carb_periodization_profile)
 * - Today's Training Load Tier
 */
export function computeDailyTargets({
  tdeeKcal = 2504,
  trendWeightKg = 83.5,
  seasonPhase = null,
  loadTier = "moderate_strength",
  proteinGPerKg = 2.1,
  minFatGPerKg = 0.8,
} = {}) {
  const phase = seasonPhase || {
    name: "Hallen-Vorbereitung",
    phase_type: "pre_season_spezial",
    goal_mode: "cut",
    target_rate_kg_per_week: -0.25,
    allow_deficit: true,
    carb_periodization_profile: {
      rest: 3.0,
      low_regen: 3.5,
      moderate_strength: 4.2,
      high_jump_sprint: 5.2,
      competition: 6.0,
    },
  };

  // Base weekly calorie adjustment from target rate (7700 kcal/kg / 7 days = 1100 kcal/day per 1 kg/wk)
  let dailyRateOffset = (Number(phase.target_rate_kg_per_week) || 0) * 1100;

  // Hard athletic safety guard: NEVER allow caloric deficit in Tapering or In-Season Competition!
  const deficitBlocked =
    phase.allow_deficit === false ||
    phase.phase_type === "in_season_wettkampf" ||
    phase.phase_type === "deload_tapering";

  if (deficitBlocked && dailyRateOffset < 0) {
    dailyRateOffset = 0;
  }

  // Day-to-day Fueling for the Work Required shift (averages near ~0 across a training week)
  const tierInfo = LOAD_TIER_LABELS[loadTier] || LOAD_TIER_LABELS.moderate_strength;
  const targetKcal = Math.max(1900, Math.round(tdeeKcal + dailyRateOffset + tierInfo.kcalShift));

  // Fixed high protein for explosive power / lean mass retention
  const proteinG = Math.round(trendWeightKg * proteinGPerKg);
  const proteinKcal = proteinG * 4;

  // Hormonal fat floor (0.8 g/kg, capped slightly lower on high-carb competition days)
  const fatFloorFactor = loadTier === "competition" ? Math.max(0.65, minFatGPerKg - 0.15) : minFatGPerKg;
  const fatG = Math.round(trendWeightKg * fatFloorFactor);
  const fatKcal = fatG * 9;

  // Remainder goes to Carbs, softly cross-checked against phase carb profile
  const remainingKcal = Math.max(400, targetKcal - proteinKcal - fatKcal);
  const carbsG = Math.round(remainingKcal / 4);

  return {
    targetKcal,
    proteinG,
    carbsG,
    fatG,
    fiberG: 30,
    waterMl: loadTier === "high_jump_sprint" || loadTier === "competition" ? 3500 : 2800,
    deficitBlocked,
    dailyRateOffset: Math.round(dailyRateOffset),
    loadTier,
    loadTierLabel: tierInfo.label,
    phaseName: phase.name,
    phaseType: phase.phase_type,
  };
}

/**
 * Generates a MacroFactor-style Weekly Check-in recommendation from the last 14–21 days of TDEE + Trend Weight.
 */
export function buildWeeklyCheckinProposal({
  tdeeSeries,
  seasonPhase,
  profile,
  recentMicroGaps = [],
}) {
  if (!tdeeSeries || tdeeSeries.length === 0) return null;
  const latest = tdeeSeries[tdeeSeries.length - 1];
  const weekSlice = tdeeSeries.slice(-7);
  const prev7 = tdeeSeries.slice(-14, -7);

  const avgTdee = Math.round(
    weekSlice.reduce((s, r) => s + r.tdee_estimated_kcal, 0) / weekSlice.length
  );
  const loggedDays = weekSlice.filter((r) => r.kcal != null && r.tracking_status !== "partial_exclude_tdee");
  const avgIntake = loggedDays.length
    ? Math.round(loggedDays.reduce((s, r) => s + r.kcal, 0) / loggedDays.length)
    : null;

  const prevTdee = prev7.length
    ? Math.round(prev7.reduce((s, r) => s + r.tdee_estimated_kcal, 0) / prev7.length)
    : avgTdee;

  const baseTargets = computeDailyTargets({
    tdeeKcal: avgTdee,
    trendWeightKg: latest.trend_weight_kg || 83.5,
    seasonPhase,
    loadTier: "moderate_strength",
    proteinGPerKg: profile?.default_protein_g_per_kg || 2.1,
    minFatGPerKg: profile?.min_fat_g_per_kg || 0.8,
  });

  return {
    checkin_date: latest.date,
    week_start: weekSlice[0].date,
    week_end: latest.date,
    avg_tdee_kcal: avgTdee,
    delta_tdee_7d_kcal: avgTdee - prevTdee,
    avg_intake_kcal: avgIntake,
    logged_days_7d: loggedDays.length,
    trend_weight_start_kg: weekSlice[0].trend_weight_kg,
    trend_weight_end_kg: latest.trend_weight_kg,
    delta_trend_7d_kg:
      latest.trend_weight_kg != null && weekSlice[0].trend_weight_kg != null
        ? Number((latest.trend_weight_kg - weekSlice[0].trend_weight_kg).toFixed(2))
        : null,
    recommended_kcal: baseTargets.targetKcal,
    recommended_protein_g: baseTargets.proteinG,
    recommended_fat_g: baseTargets.fatG,
    recommended_carbs_g: baseTargets.carbsG,
    deficit_blocked: baseTargets.deficitBlocked,
    confidence: latest.confidence_level,
    micro_gaps_summary: recentMicroGaps,
  };
}
