"""One-off diagnostic, not part of the poller: from a GitHub runner, open a few Workday boards that
refuse curl in Camoufox (a stealth Firefox) and record what happens. No clicking and no challenge
solving: load the board's page, wait, then call the board's jobs API from inside the page."""
import json, time, random, subprocess
from pathlib import Path
from camoufox.sync_api import Camoufox

boards = json.loads((Path(__file__).parent / "boards.json").read_text())
BODY = {"appliedFacets": {}, "limit": 20, "offset": 0, "searchText": "intern"}
JS = """async ([url, body]) => {
  const r = await fetch(url, {method: 'POST', headers: {'content-type': 'application/json', accept: 'application/json'}, body: JSON.stringify(body)});
  const t = await r.text();
  return {status: r.status, cf: r.headers.get('cf-mitigated'), start: t.slice(0, 80), total: (() => { try { return JSON.parse(t).total } catch { return null } })()};
}"""

UA = "intern-finder/0.1 (personal internship search)"

def curl(url):
    t = time.time()
    try:
        out = subprocess.run(["curl", "-s", "-X", "POST", "-A", UA, "-H", "accept: application/json", "-H", "content-type: application/json",
                              "--data", json.dumps(BODY), "--max-time", "25", "-w", "\n%{http_code}", url], capture_output=True, text=True).stdout
        body, _, code = out.rpartition("\n")
        ok = code == "200" and body.lstrip().startswith("{")
        return {"status": code, "json": ok, "secs": round(time.time() - t, 1)}
    except Exception as e:
        return {"error": str(e)[:60]}

results = []
with Camoufox(headless="virtual", humanize=True) as browser:
    for b in boards:
        row = {"company": b["company"], "cluster": b["host"].split(".")[1]}
        url = f"https://{b['host']}/wday/cxs/{b['host'].split('.')[0]}/{b['site']}/jobs"
        row["curl"] = curl(url)
        time.sleep(3)
        page = browser.new_page()
        t0 = time.time()
        try:
            resp = page.goto(f"https://{b['host']}/{b['site']}", wait_until="domcontentloaded", timeout=45000)
            row["page"] = resp.status if resp else None
            page.wait_for_timeout(8000)  # let any automatic challenge finish on its own
            row["title"] = page.title()[:50]
            row["challenge_still_shown"] = "Just a moment" in page.title() or page.locator("iframe[src*='challenges.cloudflare.com']").count() > 0
            row["api"] = page.evaluate(JS, [url, BODY])
        except Exception as e:
            row["error"] = str(e)[:100]
        row["camoufox_secs"] = round(time.time() - t0, 1)
        row["camoufox_ok"] = row.get("api", {}).get("status") == 200 and row["api"].get("total") is not None
        page.close()
        results.append(row)
        time.sleep(4 + random.random() * 2)

curl_ok = sum(1 for r in results if r["curl"].get("json"))
cam_ok = sum(1 for r in results if r["camoufox_ok"])
rescued = sum(1 for r in results if r["camoufox_ok"] and not r["curl"].get("json"))
lost = sum(1 for r in results if r["curl"].get("json") and not r["camoufox_ok"])
avg = round(sum(r["camoufox_secs"] for r in results) / len(results), 1)
summary = {"boards": len(results), "curl_ok": curl_ok, "camoufox_ok": cam_ok, "rescued_by_camoufox": rescued, "curl_ok_but_camoufox_failed": lost, "avg_camoufox_secs": avg}
print(json.dumps(results, indent=1))
print(f"::notice title=Camoufox summary::{json.dumps(summary)}")
for i, r in enumerate(results, 1):
    print(f"::notice title=Camoufox test {i}::{json.dumps(r)}")
