"""Fallback for Workday boards that Cloudflare refuses over plain HTTP (see lib/http.ts).

Keeps one Camoufox browser open and answers JSON lines on stdin with JSON lines on stdout:
  in:  {"id": 1, "url": "...", "method": "POST", "headers": {...}, "body": "..."}
  out: {"id": 1, "status": 200, "text": "..."}   (or {"id": 1, "error": "..."})
It opens the board's own page first (once per board), then sends the request from inside that
page, as the site's own scripts do. No clicking, no challenge solving."""
import json, sys
from urllib.parse import urlparse
from camoufox.sync_api import Camoufox

JS = """async ([url, method, headers, body]) => {
  const r = await fetch(url, {method, headers, body: body ?? undefined});
  return {status: r.status, text: await r.text()};
}"""

pages = {}  # "host/site" -> page

def page_for(browser, url):
    u = urlparse(url)
    parts = u.path.split("/")  # /wday/cxs/<tenant>/<site>/...
    site = parts[4] if len(parts) > 4 else ""
    key = f"{u.netloc}/{site}"
    if key not in pages:
        page = browser.new_page()
        page.goto(f"https://{u.netloc}/{site}", wait_until="domcontentloaded", timeout=45000)
        page.wait_for_timeout(5000)  # lets an automatic challenge finish on its own
        pages[key] = page
    return pages[key]

with Camoufox(headless="virtual", humanize=True) as browser:
    print(json.dumps({"ready": True}), flush=True)
    for line in sys.stdin:
        req = json.loads(line)
        try:
            page = page_for(browser, req["url"])
            headers = {k: v for k, v in req.get("headers", {}).items() if k.lower() in ("content-type", "accept")}
            out = page.evaluate(JS, [req["url"], req.get("method", "GET"), headers, req.get("body")])
            print(json.dumps({"id": req["id"], **out}), flush=True)
        except Exception as e:
            print(json.dumps({"id": req["id"], "error": str(e)[:200]}), flush=True)
