/**
 * Pure Domain Logic: Adaptive TDEE & EWMA Trend Weight Engine (MacroFactor Principle)
 * Zero DOM / Browser dependencies — runs identically in Web, Capacitor, Node, and Deno Edge Functions.
 */

export const KCAL_PER_KG_TISSUE = 7700;

/**
 * Mifflin-St Jeor initial prior for cold starts (used only when no historical expenditure exists).
 */
export function computeMifflinPrior({
  weightKg = 83.5,
  heightCm = 192,
  ageYears = 26,
  sex = "male",
  activityFactor = 1.55,
} = {}) {
  const bmr = 10 * weightKg + 6.25 * heightCm - 5 * ageYears + (sex === "male" ? 5 : -161);
  return Math.round(bmr * activityFactor);
}

function daysBetweenIso(d1, d2) {
  const t1 = Date.parse(d1 + "T00:00:00Z");
  const t2 = Date.parse(d2 + "T00:00:00Z");
  return Math.max(0, Math.round((t2 - t1) / 86400000));
}

/**
 * Time-gap-aware Exponentially Weighted Moving Average (EWMA) for Scale Weight.
 * Filters out water, sodium, and glycogen noise while handling missed weigh-in days cleanly.
 *
 * @param {Array<{date: string, scale_weight_kg: number|null}>} rows Sorted ascending by date
 * @param {{ lambda?: number, initialTrendKg?: number|null }} opts
 * @returns {Array<{date: string, scale_weight_kg: number|null, trend_weight_kg: number|null}>}
 */
export function computeEwmaTrendWeights(rows, { lambda = 0.12, initialTrendKg = null } = {}) {
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  let trend = initialTrendKg;
  let lastWeighDate = null;

  return sorted.map((r) => {
    const w = r.scale_weight_kg != null && Number.isFinite(Number(r.scale_weight_kg))
      ? Number(r.scale_weight_kg)
      : null;

    if (w !== null) {
      if (trend === null) {
        trend = w;
      } else {
        const dtDays = lastWeighDate ? Math.max(1, daysBetweenIso(lastWeighDate, r.date)) : 1;
        // Time-adjusted smoothing factor so gaps don't over- or under-weight a fresh reading
        const effLambda = 1 - Math.pow(1 - lambda, Math.min(dtDays, 7));
        // Outlier dampening: cap single-day jump influence at ±1.8 kg around trend
        const clampedW = Math.max(trend - 1.8, Math.min(trend + 1.8, w));
        trend = effLambda * clampedW + (1 - effLambda) * trend;
      }
      lastWeighDate = r.date;
    }

    return {
      ...r,
      scale_weight_kg: w,
      trend_weight_kg: trend !== null ? Number(trend.toFixed(2)) : null,
    };
  });
}

/**
 * Compliance-Neutral Adaptive TDEE Estimator (14–21 day rolling window).
 * - Excludes days marked `partial_exclude_tdee` or without valid calorie intake
 * - Blends smoothly from initial prior into observed energy balance as data accumulates
 * - Dampens single-week noise (winsorizing & gentle rate-of-change smoothing)
 *
 * @param {Array<{
 *   date: string,
 *   kcal: number|null,
 *   tracking_status?: 'complete'|'partial_exclude_tdee'|'fasted',
 *   scale_weight_kg: number|null,
 *   trend_weight_kg?: number|null
 * }>} rawRows
 */
export function estimateAdaptiveTdeeSeries(
  rawRows,
  {
    windowDays = 21,
    priorTdee = 2504,
    minValidDays = 6,
    tdeeEmaAlpha = 0.20,
    maxDailyDriftKcal = 35,
    minPlausibleKcal = 1500,
    maxPlausibleKcal = 5000,
  } = {}
) {
  // 1. Ensure EWMA trend weights are populated
  const withTrend = computeEwmaTrendWeights(rawRows);
  const results = [];
  let smoothedTdee = priorTdee;

  for (let i = 0; i < withTrend.length; i++) {
    const cur = withTrend[i];
    const curDate = cur.date;

    // Collect rolling window [curDate - windowDays + 1 .. curDate]
    const winRows = [];
    for (let j = i; j >= 0; j--) {
      const diff = daysBetweenIso(withTrend[j].date, curDate);
      if (diff >= windowDays) break;
      winRows.push(withTrend[j]);
    }
    winRows.reverse();

    // Complete intake days only (compliance-neutral: partial/unlogged days excluded, never penalized!)
    const validIntakeRows = winRows.filter((r) => {
      const status = r.tracking_status || "complete";
      if (status === "partial_exclude_tdee") return false;
      if (r.kcal == null || !Number.isFinite(Number(r.kcal))) return false;
      return Number(r.kcal) >= 400; // guard against forgotten partial entries
    });

    const trendRows = winRows.filter((r) => r.trend_weight_kg != null);
    let rawTdee = null;
    let deltaTrendKg = null;
    let spanDays = 0;
    let alpha = 0;
    let confidence = "low";

    if (validIntakeRows.length >= minValidDays && trendRows.length >= 2) {
      const firstTrend = trendRows[0];
      const lastTrend = trendRows[trendRows.length - 1];
      spanDays = daysBetweenIso(firstTrend.date, lastTrend.date);

      if (spanDays >= 7) {
        // Winsorized mean intake (trim extreme 10% tails if enough days)
        const intakes = validIntakeRows.map((r) => Number(r.kcal)).sort((a, b) => a - b);
        let avgIntake;
        if (intakes.length >= 10) {
          const trimmed = intakes.slice(1, -1);
          avgIntake = trimmed.reduce((s, v) => s + v, 0) / trimmed.length;
        } else {
          avgIntake = intakes.reduce((s, v) => s + v, 0) / intakes.length;
        }

        deltaTrendKg = Number((lastTrend.trend_weight_kg - firstTrend.trend_weight_kg).toFixed(3));
        const observed = avgIntake - (deltaTrendKg * KCAL_PER_KG_TISSUE) / spanDays;
        rawTdee = Math.max(minPlausibleKcal, Math.min(maxPlausibleKcal, observed));

        // Confidence weight smoothly ramps from 0 -> 1 over 14-21 complete days
        const coverage = Math.min(1, validIntakeRows.length / Math.max(14, windowDays * 0.8));
        alpha = Number(coverage.toFixed(3));
        confidence = validIntakeRows.length >= 14 ? "high" : validIntakeRows.length >= 9 ? "medium" : "low";

        // Smooth blend with bounded daily drift
        const target = alpha * rawTdee + (1 - alpha) * priorTdee;
        const proposed = tdeeEmaAlpha * target + (1 - tdeeEmaAlpha) * smoothedTdee;
        const delta = Math.max(-maxDailyDriftKcal, Math.min(maxDailyDriftKcal, proposed - smoothedTdee));
        smoothedTdee = smoothedTdee + delta;
      }
    }

    results.push({
      date: curDate,
      scale_weight_kg: cur.scale_weight_kg,
      trend_weight_kg: cur.trend_weight_kg,
      kcal: cur.kcal != null ? Number(cur.kcal) : null,
      tracking_status: cur.tracking_status || (cur.kcal != null ? "complete" : "partial_exclude_tdee"),
      tdee_estimated_kcal: Math.round(smoothedTdee),
      tdee_raw_window_kcal: rawTdee != null ? Math.round(rawTdee) : null,
      prior_weight_alpha: alpha,
      valid_days_in_window: validIntakeRows.length,
      window_days: windowDays,
      delta_trend_weight_kg: deltaTrendKg,
      confidence_level: confidence,
    });
  }

  return results;
}
