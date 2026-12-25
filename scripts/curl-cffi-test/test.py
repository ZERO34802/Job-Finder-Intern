"""One-off diagnostic, not part of the poller: from a GitHub runner, send each Workday board the
poller's jobs request through curl_cffi (impersonating Chrome) two ways, 2 requests each: cold
(straight to the API, as before) and warm (open the board's page first in a fresh session, keep its
cookies, then call the API as the page would). Order alternates per board. Results: job summary."""
import json, os, random, time
from pathlib import Path
from curl_cffi import requests as cffi

boards = json.loads((Path(__file__).parent / "boards.json").read_text())
BODY = json.dumps({"appliedFacets": {}, "limit": 20, "offset": 0, "searchText": "intern"})
HEADERS = {"accept": "application/json", "content-type": "application/json"}
TRIES = 2

# curl_cffi sends Chrome's own user agent; ours would give the impersonation away.
cold_session = cffi.Session(impersonate="chrome")
def cold(url, board):
    r = cold_session.post(url, data=BODY, headers=HEADERS, timeout=25)
    return str(r.status_code), r.text

warm_sessions = {}
warm_pages = {}
def warm(url, board):
    s = warm_sessions.get(board["host"])
    if s is None:
        s = warm_sessions[board["host"]] = cffi.Session(impersonate="chrome")
        page = s.get(f"https://{board['host']}/{board['site']}", timeout=25)
        warm_pages[board["host"]] = str(page.status_code)
    origin = f"https://{board['host']}"
    headers = {**HEADERS, "origin": origin, "referer": f"{origin}/{board['site']}"}
    csrf = s.cookies.get("CALYPSO_CSRF_TOKEN")
    if csrf:
        headers["x-calypso-csrf-token"] = csrf
    r = s.post(url, data=BODY, headers=headers, timeout=25)
    return str(r.status_code), r.text

CLIENTS = {"cold": cold, "warm": warm}
rows = []
for i, b in enumerate(boards):
    url = f"https://{b['host']}/wday/cxs/{b['host'].split('.')[0]}/{b['site']}/jobs"
    row = {"company": b["company"], "cluster": b["host"].split(".")[1]}
    order = list(CLIENTS) if i % 2 == 0 else list(CLIENTS)[::-1]
    for name in order:
        codes = []
        for _ in range(TRIES):
            time.sleep(1.5 + random.random() * 1.5)
            try:
                code, body = CLIENTS[name](url, b)
                codes.append("ok" if code == "200" and body.lstrip().startswith("{") else code)
            except Exception as e:
                codes.append("err:" + type(e).__name__)
        row[name] = codes
    row["page"] = warm_pages.get(b["host"])
    rows.append(row)
    print(json.dumps(row), flush=True)

def count(name, how):
    return sum(1 for r in rows if how(c == "ok" for c in r[name]))
summary = {"boards": len(rows)}
for name in CLIENTS:
    summary[f"{name}_requests_ok"] = sum(c == "ok" for r in rows for c in r[name])
    summary[f"{name}_boards_all_ok"] = count(name, all)
summary["requests_each"] = len(rows) * TRIES
summary["warm_ok_cold_not"] = sum(1 for r in rows if all(c == "ok" for c in r["warm"]) and not all(c == "ok" for c in r["cold"]))
summary["cold_ok_warm_not"] = sum(1 for r in rows if all(c == "ok" for c in r["cold"]) and not all(c == "ok" for c in r["warm"]))
summary["warm_page_200"] = sum(1 for r in rows if r["page"] == "200")
print(f"::notice title=curl_cffi summary::{json.dumps(summary)}")
# One notice per first-request outcome pattern is too many; this shows whether failures cluster on the 2nd try.
second_only = {n: sum(1 for r in rows if r[n][0] == "ok" and r[n][1] != "ok") for n in CLIENTS}
print(f"::notice title=curl_cffi first-ok-second-refused::{json.dumps(second_only)}")

# The job summary shows on the run page without signing in.
lines = ["## curl_cffi cold vs warm on Workday boards", "", "```", json.dumps(summary, indent=1), "```", "",
         "| Company | Cluster | cold | warm page | warm |", "|---|---|---|---|---|"]
lines += [f"| {r['company']} | {r['cluster']} | {' '.join(r['cold'])} | {r['page']} | {' '.join(r['warm'])} |" for r in rows]
with open(os.environ.get("GITHUB_STEP_SUMMARY", "/dev/stdout"), "a") as f:
    f.write("\n".join(lines) + "\n")
