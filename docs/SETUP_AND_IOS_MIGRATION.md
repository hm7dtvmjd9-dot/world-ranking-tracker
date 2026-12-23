# Setup-Guide: Supabase, 2-Wege-Notion, Apple Shortcuts & Migration zur Nativen iOS-App

## 1. Einmaliges Supabase-Setup (5 Minuten, 0 €/Monat Free Tier)
1. Kostenloses Projekt auf [supabase.com](https://supabase.com) anlegen (Region: **Frankfurt `eu-central-1`**).
2. **Schema anlegen:** Im Supabase Dashboard unter **SQL Editor → New Query** den Inhalt von `supabase/migrations/001_initial_schema.sql` einfügen und auf **Run** klicken.
3. **Single-User Account anlegen:** Unter **Authentication → Users → Add User** deine eigene E-Mail + Passwort anlegen und die erzeugte **User UID** kopieren.
4. **Alle Altdaten (444 Tage MacroFactor + Whoop + Supplements + Saisonphasen + 527 Meeting-Triage) importieren:**
   - Datei `supabase/seed/002_luka_historical_seed.sql` öffnen, in Zeile 13 `v_uid` durch deine User UID ersetzen und im SQL Editor ausführen (idempotent!).
5. **Secrets für die Edge Functions setzen** (Supabase Dashboard → Project Settings → Edge Functions → Secrets):
   - `GEMINI_API_KEY` (aus Google AI Studio)
   - `USDA_FDC_API_KEY` (kostenlos unter `fdc.nal.usda.gov/api-key-signup`)
   - `NOTION_TOKEN` (Notion → Settings → Connections → Develop or manage integrations → neue Internal Integration → deine Trainings-Datenbank dafür freigeben!)
   - `NOTION_TRAINING_DB_ID` (die 32-stellige ID aus deiner Notion-Datenbank-URL)
   - `HEALTH_WEBHOOK_SECRET` (ein eigenes langes Zufallspasswort)
   - `OWNER_USER_ID` (deine Supabase User UID)
6. **Edge Functions deployen** (sobald Supabase CLI verfügbar ist, z. B. `brew install supabase/tap/supabase`):
   ```bash
   supabase login
   supabase link --project-ref <DEINE_PROJECT_REF>
   supabase functions deploy analyze-meal barcode-lookup health-webhook sync-notion weekly-checkin
   ```
7. **Im Dashboard verbinden:** `nutrition.html` → Tab **Sync** → Project URL, Anon Key & Login eingeben → fertig!

---

## 2. Übergang Apple Health (iOS Kurzbefehle — heute schon nutzbar!)
In der Apple **Kurzbefehle**-App eine tägliche Automation (z. B. **09:00 Uhr morgens**) anlegen:
1. **Health-Beispiele suchen:** Körpergewicht, Körperfett, Schritte (gestern), Schlafanalyse, Ruhepuls, HRV, Aktivitätsenergie, Ruheenergie.
2. **Inhalte von URL abrufen** (`POST`):
   - URL: `https://<PROJEKT>.supabase.co/functions/v1/health-webhook`
   - Header: `x-health-webhook-secret: <DEIN_SECRET>` und `Content-Type: application/json`
   - JSON-Body mit den ausgelesenen Health-Werten → landet direkt in `biometrics_daily` und aktualisiert dein EWMA-Trendgewicht & TDEE automatisch!

---

## 3. Langfristige Migration zur nativen iOS-App (2-Wege Apple HealthKit)

Weil **UI**, **Domain-Logik (`packages/nutrition-core/`)** und **Datenbank/API (`Supabase`)** sauber getrennt sind, läuft der Wechsel zu einer nativen iOS-App ohne Neuschreiben in 2 klaren Schritten:

### Stufe A: Capacitor + Natives Swift HealthKit-Plugin (schnellster Weg, 1 Codebase)
`capacitor.config.json` liegt bereits fertig konfiguriert im Repo! Sobald du einen Apple Developer Account (99 €/Jahr) & Xcode nutzt:
1. `npm init -y && npm install @capacitor/core @capacitor/cli @capacitor/ios`
2. `npx cap add ios && npx cap sync ios` → erzeugt das echte Xcode-Projekt (`ios/App/App.xcworkspace`).
3. In Xcode **Signing & Capabilities → + Capability → HealthKit** aktivieren (Lesen & Schreiben).
4. Das schlanke Swift-Plugin `AthleticsHealthKitPlugin.swift` (implementiert genau die 2 Methoden `readDailySummary` & `writeNutritionSample`, die `packages/nutrition-core/health-bridge.js` bereits erwartet!) in Xcode einhängen.
5. Per **TestFlight** auf dein iPhone & iPad ausrollen → **echtes 2-Wege-Apple-HealthKit** (inkl. automatischem Schreiben von Kalorien, Makros, Wasser & Mikronährstoffen mit Duplikat-Schutz per UUID!).

### Stufe B (Optional später): Nativer SwiftUI / Apple-Watch-Client
Da sämtliche Daten, Auth, TDEE-Historie, Food-Cache und Edge Functions (Gemini Vision, USDA/OFF, Notion-Sync) in **Supabase** leben, kann jederzeit eine reine **SwiftUI-App** (mit offiziellem `supabase-swift` SDK, Apple-Watch-Quick-Log & `HKObserverQuery` Hintergrund-Sync) an **dieselbe Datenbank & API** andocken — null Backend-Migration nötig!
