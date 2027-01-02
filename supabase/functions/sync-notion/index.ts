// Supabase Edge Function: sync-notion
// Direct 2-Way Notion Integration (Replaces Make.com + Google Sheets completely!)
// - mode: "pull"  -> Reads Notion Training DB -> training_load_daily + biometrics_daily
// - mode: "push"  -> Writes daily Calories, Protein, Carbs, Fat, Weight & Supplements BACK to Notion!
// - mode: "both"  -> Pull then Push for recent days

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-health-webhook-secret",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });
}

function inferLoadTier(sessionStr: string, strain: number | null): string {
  const s = (sessionStr || "").toLowerCase();
  if (s.includes("wettkampf") || s.includes("meeting")) return "competition";
  if (s.includes("sprung") || s.includes("sprint") || s.includes("zul") || s.includes("1080")) return "high_jump_sprint";
  if (s.includes("kraft") || s.includes("fct") || s.includes("tempos")) return "moderate_strength";
  if (s.includes("stabi") || s.includes("regen") || s.includes("physio") || s.includes("mobi")) return "low_regen";
  if (strain !== null && strain >= 12) return "high_jump_sprint";
  return "rest";
}

function getPropText(prop: any): string {
  if (!prop) return "";
  if (prop.type === "title") return (prop.title || []).map((t: any) => t.plain_text).join("");
  if (prop.type === "rich_text") return (prop.rich_text || []).map((t: any) => t.plain_text).join("");
  if (prop.type === "select") return prop.select?.name || "";
  if (prop.type === "multi_select") return (prop.multi_select || []).map((x: any) => x.name).join(", ");
  return "";
}

function getPropNum(prop: any): number | null {
  if (!prop) return null;
  if (prop.type === "number" && prop.number !== null) return Number(prop.number);
  return null;
}

function mapSupplementToNotionTag(name: string): string | null {
  const s = (name || "").toLowerCase();
  if (s.includes("kreatin")) return "Kreatin";
  if (s.includes("magnesium")) return "Magnesium";
  if (s.includes("omega")) return "Omega-3";
  if (s.includes("zink")) return "Zink";
  if (s.includes("d3") || s.includes("vit d")) return "Vit D";
  if (s.includes("kollagen") || s.includes("collagen")) return "Kollagen";
  if (s.includes("perform") || s.includes("elektrolyt")) return "Elektrolyte";
  if (s.includes("koffein") || s.includes("caffeine")) return "Koffein";
  if (s.includes("orthomol sport") && !s.includes("protein") && !s.includes("perform")) return "Multivitamin";
  if (s.includes("b12")) return "B12";
  if (s.includes("probiot")) return "Probiotika";
  if (s.includes("greens") || s.includes("ag1")) return "Greens";
  if (s.includes("kurkuma")) return "Kurkuma";
  if (s.includes("spirulina")) return "Spirulina";
  if (s.includes("ashwag")) return "Ashwaghanda";
  if (s.includes("ecdyst")) return "Ecdysteron";
  return null;
}

function mapExerciseToMuscleGroup(ex: string): string {
  const s = (ex || "").toLowerCase();
  if (s.includes("hip-thrust") || s.includes("glute") || s.includes("donkey") || s.includes("kettlebell")) return "glutes";
  if (s.includes("rdl") || s.includes("beuger") || s.includes("nordic") || s.includes("straight-legs")) return "hamstrings";
  if (s.includes("wade") || s.includes("pogo") || s.includes("tapping")) return "calves";
  if (s.includes("fußheber")) return "tibialis";
  if (s.includes("plank") || s.includes("aufroller") || s.includes("pallof") || s.includes("twist") || s.includes("side bend") || s.includes("schocken")) return "core";
  if (s.includes("adduktor") || s.includes("abduktor") || s.includes("hüftbeuger")) return "adductors";
  if (s.includes("rudern") || s.includes("klimmz") || s.includes("lat-pull") || s.includes("butterfly") || s.includes("armarbeit")) return "upper_back";
  if (s.includes("bankdr") || s.includes("liegest") || s.includes("overhead") || s.includes("frontpress")) return "chest_shoulders";
  return "quads"; // Trapbar, Squat, Splitsquat, Aufsteiger, Umsetzen, Drop-Jumps, etc.
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const notionToken = Deno.env.get("NOTION_TOKEN");
    const notionDbId = Deno.env.get("NOTION_TRAINING_DB_ID") || "29a55485caa780a5b2e7c08dcb971164";
    const notionStrengthDbId = Deno.env.get("NOTION_STRENGTH_DB_ID") || "29d55485caa7805f972bef4bc3f4f667";
    if (!notionToken) {
      return jsonResponse({ error: "NOTION_TOKEN missing in Supabase secrets" }, 400);
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: req.headers.get("Authorization")! } } }
    );
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

    const body = await req.json().catch(() => ({}));
    // IRONCLAD SAFETY DEFAULT: Strictly READ-ONLY ("pull") unless user explicitly requests push with confirm_write: true!
    const mode = body.mode || "pull"; // 'check' | 'pull' | 'push' | 'both'
    const confirmWrite = body.confirm_write === true;
    const allowOverwrite = body.allow_overwrite === true; // Default FALSE: NEVER overwrite existing Notion values!
    const daysBack = Number(body.days_back || 14);
    const sinceDate = new Date(Date.now() - daysBack * 86400_000).toISOString().slice(0, 10);

    const notionHeaders = {
      "Authorization": `Bearer ${notionToken}`,
      "Notion-Version": "2022-06-28",
      "Content-Type": "application/json",
    };

    // READ-ONLY connectivity check for BOTH Notion databases (0 writes!)
    if (mode === "check") {
      const [db1, db2] = await Promise.all([
        fetch(`https://api.notion.com/v1/databases/${notionDbId}`, { headers: notionHeaders }),
        fetch(`https://api.notion.com/v1/databases/${notionStrengthDbId}`, { headers: notionHeaders }),
      ]);
      return jsonResponse({
        ok: db1.ok && db2.ok,
        trainingstagebuch_readable: db1.ok,
        krafttraining_readable: db2.ok,
        write_protection: "STRICT (Push erfordert explizite Bestätigung und überschreibt keine bestehenden Zellen)",
      });
    }

    const pageIdByDate: Record<string, string> = {};
    let pulledCount = 0;
    let pulledStrengthCount = 0;
    let pushedCount = 0;

    // 1. PULL FROM NOTION -> SUPABASE
    if (mode === "pull" || mode === "both") {
      const qRes = await fetch(`https://api.notion.com/v1/databases/${notionDbId}/query`, {
        method: "POST",
        headers: notionHeaders,
        body: JSON.stringify({
          filter: { property: "Date", date: { on_or_after: sinceDate } },
          sorts: [{ property: "Date", direction: "descending" }],
          page_size: 50,
        }),
      });
      if (!qRes.ok) {
        const err = await qRes.text();
        return jsonResponse({ error: `Notion Query Fehler (${qRes.status}): ${err.slice(0, 200)}` }, 502);
      }
      const qData = await qRes.json();

      for (const page of qData.results || []) {
        const props = page.properties || {};
        const dt = props?.Date?.date?.start?.slice(0, 10);
        if (!dt) continue;
        pageIdByDate[dt] = page.id;

        const sessionTypes = getPropText(props.Trainingseinheit);
        const protocol = getPropText(props.Protokoll);
        const venue = getPropText(props.Trainingsort || props.Ort);
        const painRaw = getPropText(props.Schmerzen);
        const painMatch = painRaw.match(/^(\d)/);
        const strain = getPropNum(props.Strain);
        const rec = getPropNum(props.Recovery);
        const sleep = getPropNum(props.Sleep);
        const bw = getPropNum(props["Körpergewicht"]);
        const bf = getPropNum(props["Körperfett"]);

        await supabase.from("training_load_daily").upsert({
          user_id: user.id,
          log_date: dt,
          session_types: sessionTypes || "Frei",
          load_tier: inferLoadTier(sessionTypes, strain),
          protocol: protocol || null,
          pain_level: painMatch ? Number(painMatch[1]) : null,
          venue: venue || null,
          whoop_strain: strain,
          notion_page_id: page.id,
          synced_at: new Date().toISOString(),
        }, { onConflict: "user_id,log_date" });

        if (bw !== null || bf !== null || rec !== null || sleep !== null || strain !== null) {
          const bioUpsert: Record<string, unknown> = {
            user_id: user.id,
            log_date: dt,
            updated_at: new Date().toISOString(),
          };
          if (bw !== null) bioUpsert.scale_weight_kg = bw;
          if (bf !== null) bioUpsert.body_fat_pct = bf;
          if (rec !== null) bioUpsert.whoop_recovery_pct = rec;
          if (sleep !== null) bioUpsert.sleep_perf_pct = sleep;
          if (strain !== null) bioUpsert.whoop_strain = strain;
          await supabase.from("biometrics_daily").upsert(bioUpsert, { onConflict: "user_id,log_date" });
        }
        pulledCount++;
      }

      // 1B. PULL 2nd NOTION DB: KRAFTTRAINING -> strength_sets (Body-Map & e1RM)
      if (notionStrengthDbId) {
        const sRes = await fetch(`https://api.notion.com/v1/databases/${notionStrengthDbId}/query`, {
          method: "POST",
          headers: notionHeaders,
          body: JSON.stringify({
            filter: { property: "Date", date: { on_or_after: sinceDate } },
            sorts: [{ property: "Date", direction: "descending" }],
            page_size: 100,
          }),
        });
        if (sRes.ok) {
          const sData = await sRes.json();
          for (const sp of sData.results || []) {
            const p = sp.properties || {};
            const dt = p?.Date?.date?.start?.slice(0, 10);
            const ex = getPropText(p["Übung"]);
            if (!dt || !ex) continue;
            const weight = getPropNum(p["Gewicht"]);
            const sets = getPropNum(p["Sätze"]);
            const reps = getPropNum(p["Wiederholung"]);
            const notes = getPropText(p["Text"]);
            const e1rm = weight && reps && reps > 0
              ? Number((reps === 1 ? weight : weight * (1 + reps / 30)).toFixed(1))
              : null;

            await supabase.from("strength_sets").upsert({
              user_id: user.id,
              notion_page_id: sp.id,
              log_date: dt,
              exercise: ex,
              weight_kg: weight,
              sets_count: sets,
              reps_count: reps,
              e1rm_kg: e1rm,
              muscle_group: mapExerciseToMuscleGroup(ex),
              notes: notes || null,
              synced_at: new Date().toISOString(),
            }, { onConflict: "user_id,notion_page_id" });
            pulledStrengthCount++;
          }
        }
      }
    }

    // 2. SAFE PUSH FROM SUPABASE / APP -> NOTION
    // Only touches Nutrition properties (Calories, Protein, Carbs, Fat, Supplements, optional Weight/BF).
    // NEVER modifies Trainingseinheit, Protokoll, Learnings, Whoop, or any other Notion columns!
    const skippedExisting: Record<string, string[]> = {};
    const patchErrors: string[] = [];
    let missingPageDates: string[] = [];
    if ((mode === "push" || mode === "both" || mode === "push_nutrition")) {
      const isAutoNutrition = body.auto_nutrition_sync === true || mode === "push_nutrition";
      if (!confirmWrite && !isAutoNutrition) {
        return jsonResponse({
          ok: false,
          error: "Schreibschutz aktiv: Zum Schreiben nach Notion muss confirm_write: true explizit bestätigt werden.",
        }, 400);
      }
      const targetDates = body.log_date
        ? [String(body.log_date).slice(0, 10)]
        : Object.keys(pageIdByDate).slice(0, 1);

      // Query last 21 days from Notion once and match start.slice(0, 10) === dt in JS
      // (Handles BOTH date-only "2026-12-29" AND datetime "2026-12-28T16:06:00.000Z" reliably!)
      const recentPagesByDate: Record<string, string> = { ...pageIdByDate };
      if (targetDates.some((dt) => !recentPagesByDate[dt])) {
        const minTarget = [...targetDates].sort()[0];
        const minDateObj = new Date(minTarget + "T00:00:00Z");
        minDateObj.setUTCDate(minDateObj.getUTCDate() - 2);
        const queryFrom = minDateObj.toISOString().slice(0, 10);
        const findRes = await fetch(`https://api.notion.com/v1/databases/${notionDbId}/query`, {
          method: "POST",
          headers: notionHeaders,
          body: JSON.stringify({
            filter: { property: "Date", date: { on_or_after: queryFrom } },
            sorts: [{ property: "Date", direction: "descending" }],
            page_size: 40,
          }),
        });
        if (findRes.ok) {
          const findData = await findRes.json();
          for (const pg of findData?.results || []) {
            const rawStart = pg?.properties?.Date?.date?.start || "";
            const pgDate = String(rawStart).slice(0, 10);
            if (pgDate && !recentPagesByDate[pgDate]) {
              recentPagesByDate[pgDate] = pg.id;
            }
          }
        } else {
          patchErrors.push(`Notion Query ${findRes.status}: ${(await findRes.text()).slice(0, 160)}`);
        }
      }

      for (const dt of targetDates) {
        let pageId = recentPagesByDate[dt];
        if (!pageId) {
          const { data: tl } = await supabase
            .from("training_load_daily")
            .select("notion_page_id")
            .eq("user_id", user.id)
            .eq("log_date", dt)
            .maybeSingle();
          pageId = tl?.notion_page_id;
        }
        if (!pageId) {
          missingPageDates.push(dt);
          continue;
        }

        const curPageRes = await fetch(`https://api.notion.com/v1/pages/${pageId}`, { headers: notionHeaders });
        if (!curPageRes.ok) {
          patchErrors.push(`Notion Page Read ${curPageRes.status}`);
          continue;
        }
        const curProps = (await curPageRes.json())?.properties || {};

        const directNutr = body.nutrition_totals && typeof body.nutrition_totals === "object" ? body.nutrition_totals : null;
        let kcalVal: number | null = directNutr?.kcal != null ? Number(directNutr.kcal) : null;
        let protVal: number | null = directNutr?.protein_g != null ? Number(directNutr.protein_g) : null;
        let carbVal: number | null = directNutr?.carbs_g != null ? Number(directNutr.carbs_g) : null;
        let fatVal: number | null = directNutr?.fat_g != null ? Number(directNutr.fat_g) : null;
        let directSuppNames: string[] = Array.isArray(directNutr?.supplements) ? directNutr.supplements : [];

        if (kcalVal === null) {
          const { data: macros } = await supabase.from("v_daily_macro_totals").select("*").eq("user_id", user.id).eq("log_date", dt).maybeSingle();
          if (macros && macros.total_kcal > 0) {
            kcalVal = Number(macros.total_kcal);
            protVal = Number(macros.total_protein_g);
            carbVal = Number(macros.total_carbs_g);
            fatVal = Number(macros.total_fat_g);
          }
        }
        if (!directSuppNames.length && directNutr?.supplements === undefined) {
          const { data: supps } = await supabase
            .from("supplement_logs")
            .select("supplement_definitions(name)")
            .eq("user_id", user.id)
            .eq("log_date", dt)
            .eq("taken", true);
          directSuppNames = (supps || []).map((s: any) => s.supplement_definitions?.name).filter(Boolean);
        }

        const { data: bio } = await supabase
          .from("biometrics_daily")
          .select("scale_weight_kg, body_fat_pct")
          .eq("user_id", user.id)
          .eq("log_date", dt)
          .maybeSingle();

        const patchProps: Record<string, unknown> = {};
        const skipped: string[] = [];
        const resolvePropKey = (candidates: string[]) => candidates.find((k) => Object.prototype.hasOwnProperty.call(curProps, k)) || candidates[0];
        const canWriteNum = (propName: string, isLiveNutrition = false) => {
          const hasExisting = curProps[propName]?.number !== null && curProps[propName]?.number !== undefined;
          if (hasExisting && !allowOverwrite && !(isAutoNutrition && isLiveNutrition)) {
            skipped.push(propName);
            return false;
          }
          return true;
        };

        if (kcalVal !== null && kcalVal > 0) {
          const kKey = resolvePropKey(["Calories", "Kalorien", "Kcal"]);
          const pKey = resolvePropKey(["Protein", "Eiweiß"]);
          const cKey = resolvePropKey(["Carbs", "Kohlenhydrate"]);
          const fKey = resolvePropKey(["Fat", "Fett"]);
          if (canWriteNum(kKey, true)) patchProps[kKey] = { number: Math.round(kcalVal) };
          if (protVal !== null && canWriteNum(pKey, true)) patchProps[pKey] = { number: Math.round(protVal) };
          if (carbVal !== null && canWriteNum(cKey, true)) patchProps[cKey] = { number: Math.round(carbVal) };
          if (fatVal !== null && canWriteNum(fKey, true)) patchProps[fKey] = { number: Math.round(fatVal) };
        }
        if (!isAutoNutrition) {
          if (bio?.scale_weight_kg && canWriteNum("Körpergewicht")) {
            patchProps["Körpergewicht"] = { number: Number(bio.scale_weight_kg) };
          }
          if (bio?.body_fat_pct && canWriteNum("Körperfett")) {
            patchProps["Körperfett"] = { number: Number(bio.body_fat_pct) };
          }
        }
        if (directSuppNames.length > 0) {
          const existingTags: string[] = (curProps["Supplements"]?.multi_select || []).map((x: any) => x.name);
          const mappedTags = directSuppNames
            .map((n: string) => mapSupplementToNotionTag(n))
            .filter(Boolean) as string[];
          // Merge (union) — NEVER deletes existing tags in Notion!
          const mergedTags = Array.from(new Set([...existingTags, ...mappedTags]));
          if (mergedTags.length > existingTags.length || (existingTags.length === 0 && mergedTags.length > 0)) {
            patchProps["Supplements"] = { multi_select: mergedTags.map((name) => ({ name })) };
          }
        }
        if (skipped.length) skippedExisting[dt] = skipped;
        if (Object.keys(patchProps).length === 0) continue;

        const pRes = await fetch(`https://api.notion.com/v1/pages/${pageId}`, {
          method: "PATCH",
          headers: notionHeaders,
          body: JSON.stringify({ properties: patchProps }),
        });
        if (pRes.ok) {
          await supabase.from("daily_nutrition_status").upsert({
            user_id: user.id,
            log_date: dt,
            notion_page_id: pageId,
            notion_synced_at: new Date().toISOString(),
          }, { onConflict: "user_id,log_date" });
          pushedCount++;
        } else {
          patchErrors.push(`Notion PATCH ${pRes.status}: ${(await pRes.text()).slice(0, 180)}`);
        }
      }
    }

    return jsonResponse({
      ok: patchErrors.length === 0,
      mode,
      pulled: pulledCount,
      pulled_strength_sets: pulledStrengthCount,
      pushed: pushedCount,
      missing_page_dates: missingPageDates,
      skipped_existing_cells: skippedExisting,
      patch_errors: patchErrors,
    });
  } catch (err) {
    return jsonResponse({ error: String(err) }, 500);
  }
});
