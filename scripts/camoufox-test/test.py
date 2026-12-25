"""One-off diagnostic, not part of the poller: from a GitHub runner, open a few Workday boards that
refuse curl in Camoufox (a stealth Firefox) and record what happens. No clicking and no challenge
solving: load the board's page, wait, then call the board's jobs API from inside the page."""
import json, time, random
from pathlib import Path
from camoufox.sync_api import Camoufox

boards = json.loads((Path(__file__).parent / "boards.json").read_text())
BODY = {"appliedFacets": {}, "limit": 20, "offset": 0, "searchText": "intern"}
JS = """async ([url, body]) => {
  const r = await fetch(url, {method: 'POST', headers: {'content-type': 'application/json', accept: 'application/json'}, body: JSON.stringify(body)});
  const t = await r.text();
  return {status: r.status, cf: r.headers.get('cf-mitigated'), start: t.slice(0, 80), total: (() => { try { return JSON.parse(t).total } catch { return null } })()};
}"""

results = []
with Camoufox(headless="virtual", humanize=True) as browser:
    for b in boards:
        row = {"company": b["company"], "cluster": b["host"].split(".")[1]}
        page = browser.new_page()
        try:
            resp = page.goto(f"https://{b['host']}/{b['site']}", wait_until="domcontentloaded", timeout=45000)
            row["page"] = resp.status if resp else None
            page.wait_for_timeout(8000)  # let any automatic challenge finish on its own
            row["title"] = page.title()[:50]
            row["challenge_still_shown"] = "Just a moment" in page.title() or page.locator("iframe[src*='challenges.cloudflare.com']").count() > 0
            url = f"https://{b['host']}/wday/cxs/{b['host'].split('.')[0]}/{b['site']}/jobs"
            row["api"] = page.evaluate(JS, [url, BODY])
        except Exception as e:
            row["error"] = str(e)[:100]
        page.close()
        results.append(row)
        time.sleep(4 + random.random() * 2)

print(json.dumps(results, indent=1))
for i, r in enumerate(results, 1):
    print(f"::notice title=Camoufox test {i}::{json.dumps(r)}")
