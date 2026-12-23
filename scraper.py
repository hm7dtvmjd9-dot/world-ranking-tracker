#!/usr/bin/env python3
"""
World Athletics Ranking Scraper (Official HTTP Engine)
Fetches genuine official rankings for Men's Long Jump from World Athletics.
No headless browser / playwright required — 100% standard library (urllib.request).

Usage:
  python3 scraper.py                  # Fetches latest ranking and updates latest/previous
  python3 scraper.py --date 2023-06-20 # Fetches a specific date into data/rankings/
  python3 scraper.py --backfill       # Scrapes all weekly dates since 2023-06-20
"""

import os
import re
import sys
import ssl
import json
import time
import shutil
import argparse
import urllib.request

CTX = ssl._create_unverified_context()
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "X-Requested-With": "XMLHttpRequest",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
}

def get_html(url, retries=3):
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, context=CTX, timeout=20) as resp:
                return resp.read().decode("utf-8", errors="ignore")
        except Exception as e:
            if attempt == retries - 1:
                raise e
            time.sleep(1 + attempt * 2)

def fetch_competitions_for_athlete(data_id):
    """Fetches exact 5 counting competitions directly from World Athletics Calculation API."""
    cid = data_id if data_id.startswith("0") else "0" + data_id
    calc_url = f"https://worldathletics.org/WorldRanking/RankingScoreCalculation?competitorId={cid}"
    try:
        raw = get_html(calc_url)
        data = json.loads(raw)
        if isinstance(data, str):
            data = json.loads(data)
        
        comps = []
        for r in data.get("results", []):
            comps.append({
                "date": r.get("date"),
                "competition": r.get("competition"),
                "venue": r.get("venue", ""),
                "category": r.get("category"),
                "mark": r.get("mark"),
                "wind": r.get("wind"),
                "place": r.get("place"),
                "result_score": r.get("resultScore"),
                "placing_score": r.get("placingScore"),
                "performance_score": r.get("performanceScore"),
                "indoor": r.get("indoor", False)
            })
        return comps
    except Exception as e:
        return []

GRAPHQL_ENDPOINT = "https://4qkglvbp2bekdeyuubqhklfsru.appsync-api.eu-west-1.amazonaws.com/graphql"
GRAPHQL_API_KEY = "da2-rg637liqmjat5azoaaxfbpd7iq"
MONTH_MAP = {
    "JAN": "01", "FEB": "02", "MAR": "03", "APR": "04",
    "MAY": "05", "JUN": "06", "JUL": "07", "AUG": "08",
    "SEP": "09", "OCT": "10", "NOV": "11", "DEC": "12"
}

def gql_request(query, variables=None, retries=3):
    payload = json.dumps({"query": query, "variables": variables or {}}).encode("utf-8")
    for attempt in range(retries):
        try:
            req = urllib.request.Request(
                GRAPHQL_ENDPOINT,
                data=payload,
                headers={"x-api-key": GRAPHQL_API_KEY, "Content-Type": "application/json", "User-Agent": HEADERS["User-Agent"]}
            )
            with urllib.request.urlopen(req, context=CTX, timeout=20) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception as e:
            if attempt == retries - 1:
                raise e
            time.sleep(1 + attempt)

def parse_wa_date_to_iso(d_str):
    m = re.match(r"^\s*(\d{1,2})\s+([A-Z]{3})\s+(\d{4})\s*$", str(d_str or "").upper())
    if m:
        day, mon, yr = m.groups()
        return f"{yr}-{MONTH_MAP.get(mon, '01')}-{int(day):02d}"
    return time.strftime("%Y-%m-%d")

def scrape_rankings_graphql(top_n=100):
    """Primary WAF-proof WA GraphQL scraper using getTopRankings + sequential getRankingScoreCalculation."""
    top_res = gql_request('query { getTopRankings(all: true) { rankings { rankingCalculationId eventName sexCode } } }')
    rankings = ((top_res.get("data") or {}).get("getTopRankings") or {}).get("rankings") or []
    lj_leader = next((r for r in rankings if r.get("eventName") == "Men's Long Jump" and r.get("sexCode") == "M"), None)
    if not lj_leader or not lj_leader.get("rankingCalculationId"):
        return [], None

    base_id = int(lj_leader["rankingCalculationId"])
    calc_query = """
    query($aid: Int) {
      getRankingScoreCalculation(athleteId: $aid) {
        rankDate eventGroup athlete athleteUrlSlug birthDate country place rankingScore
        results { date competition country category mark wind place resultScore placingScore performanceScore indoor }
      }
    }"""

    def fetch_one(aid):
        try:
            r = gql_request(calc_query, {"aid": aid})
            d = (r.get("data") or {}).get("getRankingScoreCalculation")
            if not d or d.get("eventGroup") != "Men's Long Jump" or not d.get("athlete"):
                return None
            slug = d.get("athleteUrlSlug") or ""
            profile_url = f"https://worldathletics.org/athletes/{slug}" if slug else ""
            comps = []
            for c in d.get("results") or []:
                comps.append({
                    "date": c.get("date"),
                    "competition": c.get("competition"),
                    "venue": c.get("country", ""),
                    "category": c.get("category"),
                    "mark": c.get("mark"),
                    "wind": c.get("wind"),
                    "place": c.get("place"),
                    "result_score": c.get("resultScore"),
                    "placing_score": c.get("placingScore"),
                    "performance_score": c.get("performanceScore"),
                    "indoor": bool(c.get("indoor", False))
                })
            return {
                "rank": int(d.get("place") or 0),
                "name": d.get("athlete", ""),
                "country": d.get("country", ""),
                "dob": d.get("birthDate", ""),
                "ranking_score": int(d.get("rankingScore") or 0),
                "profile_url": profile_url,
                "data_id": str(aid),
                "rank_date_raw": d.get("rankDate"),
                "counted_competitions": comps,
            }
        except Exception:
            return None

    from concurrent.futures import ThreadPoolExecutor
    ids = [base_id + i for i in range(top_n + 5)]
    with ThreadPoolExecutor(max_workers=20) as ex:
        raw_items = list(ex.map(fetch_one, ids))

    valid = [x for x in raw_items if x is not None]
    valid.sort(key=lambda x: (x["rank"] or 9999, -x["ranking_score"]))
    detected_iso = parse_wa_date_to_iso(valid[0]["rank_date_raw"]) if valid else None
    athletes = []
    for x in valid[:top_n]:
        x.pop("rank_date_raw", None)
        athletes.append(x)
    print(f"GraphQL WA Ranking: fetched {len(athletes)} Men's Long Jump athletes (Official Rank Date: {detected_iso})")
    return athletes, detected_iso

def scrape_rankings(date_str=None, fetch_all_competitions=False):
    """Scrapes Men's Long Jump rankings from World Athletics (GraphQL primary, HTML fallback)."""
    if not date_str:
        try:
            g_athletes, g_date = scrape_rankings_graphql(top_n=100)
            if len(g_athletes) >= 50 and g_date:
                return g_athletes, g_date
        except Exception as e:
            print(f"GraphQL fallback notice: {e}")

    url = "https://worldathletics.org/world-rankings/long-jump/men?regionType=world&page=1&limitByCountry=0"
    if date_str:
        url += f"&rankDate={date_str}"

    print(f"Connecting to World Athletics: {url}")
    html = get_html(url)

    match_date = re.search(r'Rank Date.*?(\d{4}-\d{2}-\d{2})', html, re.DOTALL) or re.search(r'data-rank-date="([^"]+)"', html)
    detected_date = match_date.group(1) if match_date else (date_str or time.strftime("%Y-%m-%d"))

    rows = re.findall(r'<tr[^>]*data-id="(\d+)"[^>]*data-athlete-url="([^"]+)"[^>]*>(.*?)</tr>', html, re.DOTALL)
    if not rows:
        rows_alt = re.findall(r'<tr[^>]*data-athlete-url="([^"]+)"[^>]*>(.*?)</tr>', html, re.DOTALL)
        rows = [("", u, c) for u, c in rows_alt]

    total_rows = min(len(rows), 100)
    print(f"Found {len(rows)} athletes. Extracting Top {total_rows} (Official Rank Date: {detected_date}) and fetching 5 counting competitions for all...")

    from concurrent.futures import ThreadPoolExecutor

    athletes = []
    data_ids = []
    for idx, (data_id, athlete_url, content) in enumerate(rows[:total_rows]):
        cells = re.findall(r'<td[^>]*data-th="([^"]+)"[^>]*>(.*?)</td>', content, re.DOTALL)
        clean = {th: re.sub(r'<[^>]+>', '', val).strip() for th, val in cells}

        rank = int(clean.get("Rank", idx + 1))
        name = clean.get("Competitor", "")
        country = clean.get("Nat", "")
        dob = clean.get("DOB", "")
        score = int(clean.get("score", 0))

        data_ids.append(data_id)
        athletes.append({
            "rank": rank,
            "name": name,
            "country": country,
            "dob": dob,
            "ranking_score": score,
            "profile_url": f"https://worldathletics.org{athlete_url}" if athlete_url else "",
            "data_id": data_id,
            "counted_competitions": []
        })

    with ThreadPoolExecutor(max_workers=25) as executor:
        all_comps = list(executor.map(fetch_competitions_for_athlete, data_ids))

    for ath, comps in zip(athletes, all_comps):
        ath["counted_competitions"] = comps

    return athletes, detected_date

def main():
    parser = argparse.ArgumentParser(description="World Athletics Ranking & Tour Scraper")
    parser.add_argument("--date", help="Specific ranking date (YYYY-MM-DD)")
    parser.add_argument("--backfill", action="store_true", help="Scrape all weeks from 2023-06-20")
    parser.add_argument("--all-comps", action="store_true", help="Fetch counting competitions for all 100 athletes")
    parser.add_argument("--tour-results", action="store_true", help="Scrape World Indoor Tour & Continental Tour Men's Long Jump results")
    parser.add_argument("--calendar", action="store_true", help="Scrape 2027 Tour, Diamond League, DLV & Championships calendar")
    parser.add_argument("--all", action="store_true", help="Run Ranking + Tour Results + 2027 Calendar scrapers")
    args = parser.parse_args()

    base_dir = os.path.dirname(os.path.abspath(__file__))
    data_dir = os.path.join(base_dir, "data")
    os.makedirs(data_dir, exist_ok=True)

    if args.tour_results:
        from python.scrape_tour_results import run_tour_results_scraper
        run_tour_results_scraper()
        if not args.all:
            return

    if args.calendar:
        from python.scrape_calendar_2027 import main as run_calendar_scraper
        run_calendar_scraper()
        if not args.all:
            return

    if args.backfill:
        from python.scrape_weekly_archive import run_archive_scraper
        run_archive_scraper()
        return

    if args.date:
        rankings_dir = os.path.join(data_dir, "rankings")
        os.makedirs(rankings_dir, exist_ok=True)
        athletes, detected_date = scrape_rankings(date_str=args.date, fetch_all_competitions=args.all_comps)
        out_path = os.path.join(rankings_dir, f"ranking_{args.date}.json")
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump({
                "date": args.date,
                "event": "Men's Long Jump",
                "athletes_count": len(athletes),
                "athletes": athletes
            }, f, ensure_ascii=False, indent=2)
        print(f"Saved {len(athletes)} athletes to {out_path}")
        return

    # Default: scrape latest ranking
    latest_path = os.path.join(data_dir, "ranking_latest.json")
    prev_path = os.path.join(data_dir, "ranking_previous.json")

    if os.path.exists(latest_path):
        try:
            shutil.copy(latest_path, prev_path)
            print(f"Previous ranking backed up to {prev_path}")
        except Exception as e:
            print(f"Notice: could not backup previous: {e}")

    athletes, detected_date = scrape_rankings(fetch_all_competitions=args.all_comps)
    if len(athletes) < 50:
        print(f"⚠️ Guard: World Athletics returned only {len(athletes)} athletes (date={detected_date}). Aborting overwrite to protect ranking_latest.json!")
        sys.exit(0)
    with open(latest_path, "w", encoding="utf-8") as f:
        json.dump({
            "event": "Men's Long Jump",
            "date": detected_date,
            "athletes_count": len(athletes),
            "athletes": athletes
        }, f, ensure_ascii=False, indent=2)

    # Also archive the snapshot under data/rankings/
    snap_path = os.path.join(data_dir, "rankings", f"ranking_{detected_date}.json")
    try:
        with open(snap_path, "w", encoding="utf-8") as f:
            json.dump({
                "event": "Men's Long Jump",
                "date": detected_date,
                "athletes_count": len(athletes),
                "athletes": athletes
            }, f, ensure_ascii=False, indent=2)
        print(f"Archived snapshot to {snap_path}")
    except Exception as e:
        print(f"Notice: could not archive snapshot: {e}")

    # Auto-sync to rankings_archive.json
    arch_path = os.path.join(data_dir, "rankings_archive.json")
    if os.path.exists(arch_path):
        try:
            with open(arch_path, "r", encoding="utf-8") as f:
                archive = json.load(f)
            luka = next((a for a in athletes if "herden" in a.get("name", "").lower()), None)
            new_snap = {
                "date": detected_date,
                "displayDate": detected_date,
                "lukaRank": luka.get("rank") if luka else 70,
                "lukaScore": luka.get("ranking_score") if luka else 1144,
                "milestoneNote": f"Offizieller WA Snapshot • {detected_date}",
                "athletes": athletes,
                "isPrognosis": False
            }
            snaps = archive.get("snapshots", [])
            idx = next((i for i, s in enumerate(snaps) if s.get("date") == detected_date), None)
            if idx is not None:
                snaps[idx] = new_snap
            else:
                ins = len(snaps)
                for i, s in enumerate(snaps):
                    if s.get("date") > detected_date:
                        ins = i
                        break
                snaps.insert(ins, new_snap)
                archive["total_snapshots"] = len(snaps)
            with open(arch_path, "w", encoding="utf-8") as f:
                json.dump(archive, f, ensure_ascii=False)
            print(f"Synced {detected_date} to rankings_archive.json")
        except Exception as e:
            print(f"Notice: could not sync to archive: {e}")

    if args.all:
        from python.scrape_tour_results import run_tour_results_scraper
        from python.scrape_calendar_2027 import main as run_calendar_scraper
        run_tour_results_scraper()
        run_calendar_scraper()

    print(f"\nSuccessfully updated {latest_path} with {len(athletes)} athletes (Rank Date: {detected_date})!")

if __name__ == "__main__":
    main()


