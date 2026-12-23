/**
 * HealthBridge Abstraction:
 * - Web / PWA mode: Reads Apple Health biometrics synced via iOS Shortcuts -> Supabase /health-webhook
 * - Native iOS Capacitor mode (Phase 4): Full 2-Way Apple HealthKit (Read + Write via Swift Plugin)
 */

export class HealthBridge {
  constructor({ apiClient = null } = {}) {
    this.apiClient = apiClient;
    this.isNativeCapacitor =
      typeof window !== "undefined" &&
      Boolean(window.Capacitor?.isNativePlatform?.());
  }

  getModeLabel() {
    if (this.isNativeCapacitor && window.Capacitor?.Plugins?.AthleticsHealthKit) {
      return "Apple HealthKit (Native 2-Wege)";
    }
    return "Apple Shortcuts Webhook (Web-Brücke)";
  }

  /**
   * Reads latest biometrics (weight, body fat, active/basal kcal, steps, sleep, RHR, HRV).
   */
  async syncFromAppleHealth(days = 14) {
    if (this.isNativeCapacitor && window.Capacitor?.Plugins?.AthleticsHealthKit) {
      const nativeData = await window.Capacitor.Plugins.AthleticsHealthKit.readDailySummary({ days });
      if (this.apiClient?.isConnected()) {
        for (const row of nativeData.rows || []) {
          await this.apiClient.upsertBiometrics(row);
        }
      }
      return { mode: "native_healthkit", count: (nativeData.rows || []).length, rows: nativeData.rows || [] };
    }
    // Web mode: biometrics arrive automatically via iOS Shortcuts -> /health-webhook
    return { mode: "web_shortcuts_webhook", count: 0, message: "Daten werden über deinen iOS-Kurzbefehl empfangen." };
  }

  /**
   * Writes logged meal nutrition (calories, macros, water, key micronutrients) to Apple HealthKit.
   * Uses deterministic UUIDs so repeated syncs never create duplicates.
   */
  async writeMealToAppleHealth(mealRecord) {
    if (this.isNativeCapacitor && window.Capacitor?.Plugins?.AthleticsHealthKit) {
      return await window.Capacitor.Plugins.AthleticsHealthKit.writeNutritionSample({
        externalUuid: mealRecord.id,
        loggedAt: mealRecord.logged_at,
        kcal: mealRecord.kcal,
        proteinG: mealRecord.protein_g,
        carbsG: mealRecord.carbs_g,
        fatG: mealRecord.fat_g,
        fiberG: mealRecord.fiber_g,
        waterMl: mealRecord.water_ml || 0,
        micronutrients: mealRecord.micronutrients || {},
      });
    }
    return { skipped: true, reason: "Schreiben in Apple Health erfordert die native iOS-App (Phase 4)." };
  }
}
