// Supabase Edge Function: sync-notion
// Direct 2-Way Notion Integration (Replaces Make.com + Google Sheets completely!)
// - mode: "pull"  -> Reads Notion Training DB -> training_load_daily + biometrics_daily
// - mode: "push"  -> Writes daily Calories, Protein, Carbs, Fat, Weight & Supplements BACK to Notion!
// - mode: "both"  -> Pull then Push for recent days

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders, jsonResponse } from "../_shared/cors.ts";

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
  if (s.includes("elektrolyt")) return "Elektrolyte";
  if (s.includes("koffein") || s.includes("caffeine")) return "Koffein";
  if (s.includes("orthomol sport") && !s.includes("protein")) return "Multivitamin";
  if (s.includes("b12")) return "B12";
  if (s.includes("probiot")) return "Probiotika";
  if (s.includes("greens") || s.includes("ag1")) return "Greens";
  if (s.includes("kurkuma")) return "Kurkuma";
  if (s.includes("spirulina")) return "Spirulina";
  if (s.includes("ashwag")) return "Ashwaghanda";
  if (s.includes("ecdyst")) return "Ecdysteron";
  return null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const notionToken = Deno.env.get("NOTION_TOKEN");
    const notionDbId = Deno.env.get("NOTION_TRAINING_DB_ID");
    if (!notionToken || !notionDbId) {
      return jsonResponse({ error: "NOTION_TOKEN or NOTION_TRAINING_DB_ID missing in Supabase secrets" }, 400);
    }

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: req.headers.get("Authorization")! } } }
    );
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

    const body = await req.json().catch(() => ({}));
    const mode = body.mode || "both"; // 'pull' | 'push' | 'both'
    const daysBack = Number(body.days_back || 14);
    const sinceDate = new Date(Date.now() - daysBack * 86400_000).toISOString().slice(0, 10);

    const notionHeaders = {
      "Authorization": `Bearer ${notionToken}`,
      "Notion-Version": "2022-06-28",
      "Content-Type": "application/json",
    };

    const pageIdByDate: Record<string, string> = {};
    let pulledCount = 0;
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
    }

    // 2. PUSH FROM SUPABASE -> NOTION (Calories, Protein, Carbs, Fat, Weight & Supplements!)
    if (mode === "push" || mode === "both") {
      const targetDates = body.log_date ? [String(body.log_date).slice(0, 10)] : Object.keys(pageIdByDate).slice(0, 7);

      for (const dt of targetDates) {
        let pageId = pageIdByDate[dt];
        if (!pageId) {
          const { data: tl } = await supabase
            .from("training_load_daily")
            .select("notion_page_id")
            .eq("user_id", user.id)
            .eq("log_date", dt)
            .maybeSingle();
          pageId = tl?.notion_page_id;
        }
        if (!pageId) continue;

        const [{ data: macros }, { data: bio }, { data: supps }] = await Promise.all([
          supabase.from("v_daily_macro_totals").select("*").eq("user_id", user.id).eq("log_date", dt).maybeSingle(),
          supabase.from("biometrics_daily").select("scale_weight_kg, body_fat_pct").eq("user_id", user.id).eq("log_date", dt).maybeSingle(),
          supabase
            .from("supplement_logs")
            .select("supplement_definitions(name)")
            .eq("user_id", user.id)
            .eq("log_date", dt)
            .eq("taken", true),
        ]);

        const patchProps: Record<string, unknown> = {};
        if (macros && macros.total_kcal > 0) {
          patchProps["Calories"] = { number: Math.round(macros.total_kcal) };
          patchProps["Protein"] = { number: Math.round(macros.total_protein_g) };
          patchProps["Carbs"] = { number: Math.round(macros.total_carbs_g) };
          patchProps["Fat"] = { number: Math.round(macros.total_fat_g) };
        }
        if (bio?.scale_weight_kg) {
          patchProps["Körpergewicht"] = { number: Number(bio.scale_weight_kg) };
        }
        if (bio?.body_fat_pct) {
          patchProps["Körperfett"] = { number: Number(bio.body_fat_pct) };
        }
        if (supps && supps.length > 0) {
          const mappedTags = Array.from(
            new Set(supps.map((s: any) => mapSupplementToNotionTag(s.supplement_definitions?.name)).filter(Boolean))
          );
          if (mappedTags.length > 0) {
            patchProps["Supplements"] = { multi_select: mappedTags.map((name) => ({ name })) };
          }
        }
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
        }
      }
    }

    return jsonResponse({ ok: true, mode, pulled: pulledCount, pushed: pushedCount });
  } catch (err) {
    return jsonResponse({ error: String(err) }, 500);
  }
});
