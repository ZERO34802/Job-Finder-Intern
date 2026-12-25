"""One-off diagnostic, not part of the poller: from a GitHub runner, send each Workday board the
poller's jobs request through plain curl and through curl_cffi (impersonating Chrome), 2 requests
each, and count what gets JSON back. The order alternates per board. Results go to the job summary."""
import json, os, random, subprocess, time
from pathlib import Path
from curl_cffi import requests as cffi

boards = json.loads((Path(__file__).parent / "boards.json").read_text())
UA = "intern-finder/0.1 (personal internship search)"
BODY = json.dumps({"appliedFacets": {}, "limit": 20, "offset": 0, "searchText": "intern"})
HEADERS = {"accept": "application/json", "content-type": "application/json"}
TRIES = 2

def plain_curl(url):
    out = subprocess.run(["curl", "-s", "-X", "POST", "-A", UA, "-H", "accept: application/json", "-H", "content-type: application/json",
                          "--data", BODY, "--max-time", "25", "-w", "\n%{http_code}", url], capture_output=True, text=True).stdout
    body, _, code = out.rpartition("\n")
    return code, body

session = cffi.Session(impersonate="chrome")
def curl_cffi(url):
    # curl_cffi sends Chrome's own user agent; ours would give the impersonation away.
    r = session.post(url, data=BODY, headers=HEADERS, timeout=25)
    return str(r.status_code), r.text

CLIENTS = {"curl": plain_curl, "curl_cffi": curl_cffi}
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
                code, body = CLIENTS[name](url)
                codes.append("ok" if code == "200" and body.lstrip().startswith("{") else code)
            except Exception as e:
                codes.append("err:" + type(e).__name__)
        row[name] = codes
    rows.append(row)
    print(json.dumps(row), flush=True)

def count(name, how):
    return sum(1 for r in rows if how(c == "ok" for c in r[name]))
summary = {"boards": len(rows)}
for name in CLIENTS:
    summary[f"{name}_requests_ok"] = sum(c == "ok" for r in rows for c in r[name])
    summary[f"{name}_boards_all_ok"] = count(name, all)
summary["requests_each"] = len(rows) * TRIES
summary["cffi_ok_curl_not"] = sum(1 for r in rows if all(c == "ok" for c in r["curl_cffi"]) and not all(c == "ok" for c in r["curl"]))
summary["curl_ok_cffi_not"] = sum(1 for r in rows if all(c == "ok" for c in r["curl"]) and not all(c == "ok" for c in r["curl_cffi"]))
print(f"::notice title=curl_cffi summary::{json.dumps(summary)}")

# The job summary shows on the run page without signing in.
lines = ["## curl vs curl_cffi on Workday boards", "", "```", json.dumps(summary, indent=1), "```", "",
         "| Company | Cluster | curl | curl_cffi |", "|---|---|---|---|"]
lines += [f"| {r['company']} | {r['cluster']} | {' '.join(r['curl'])} | {' '.join(r['curl_cffi'])} |" for r in rows]
with open(os.environ.get("GITHUB_STEP_SUMMARY", "/dev/stdout"), "a") as f:
    f.write("\n".join(lines) + "\n")
