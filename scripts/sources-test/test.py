"""One-off check: which new public sources answer GitHub's runners, and with what.

LinkedIn guest search, Indeed (python-jobspy), Jobright's public intern pages, Built In,
and 6 iCIMS boards. No logins, no proxies. Prints one notice per source and a summary table.
"""
import json, os, re, time, html
import requests

UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36"
S = requests.Session()
S.headers["user-agent"] = UA
results = []


def get(url, **kw):
    t = time.time()
    try:
        r = S.get(url, timeout=30, **kw)
        return r.status_code, r.text, time.time() - t
    except Exception as e:
        return None, str(e)[:200], time.time() - t


def report(source, requests_made, ok, jobs, interns, note, sample):
    results.append(dict(source=source, requests=requests_made, ok=ok, jobs=jobs, interns=interns, note=note, sample=sample[:3]))


INTERN = re.compile(r"\b(intern|internship|co-?op)\b", re.I)

# LinkedIn guest search: internship job type, US, last 24 hours, 10 pages of 10 cards.
statuses, titles = [], []
for start in range(0, 100, 10):
    code, body, _ = get(
        "https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search",
        params={"keywords": "software engineer intern", "location": "United States", "f_TPR": "r86400", "f_JT": "I", "start": start},
    )
    statuses.append(code)
    if code == 200:
        page = [html.unescape(t).strip() for t in re.findall(r'base-search-card__title">\s*(.*?)\s*</h3>', body, re.S)]
        titles += page
        if not page:
            break
    time.sleep(2)
report("linkedin", len(statuses), statuses.count(200), len(titles), sum(bool(INTERN.search(t)) for t in titles),
       f"statuses {statuses}", titles)

# Indeed through python-jobspy.
try:
    from jobspy import scrape_jobs
    df = scrape_jobs(site_name=["indeed"], search_term="software engineer intern", location="United States",
                     results_wanted=60, hours_old=72, country_indeed="USA", verbose=0)
    t = [str(x) for x in df["title"].tolist()] if len(df) else []
    report("indeed (jobspy)", 1, 1, len(t), sum(bool(INTERN.search(x)) for x in t), "", t)
except Exception as e:
    report("indeed (jobspy)", 1, 0, 0, 0, f"error: {str(e)[:200]}", [])

# Same library on LinkedIn, to compare with the direct call.
try:
    df = scrape_jobs(site_name=["linkedin"], search_term='"software engineer" intern', location="United States",
                     results_wanted=50, hours_old=48, verbose=0)
    t = [str(x) for x in df["title"].tolist()] if len(df) else []
    report("linkedin (jobspy)", 1, 1, len(t), sum(bool(INTERN.search(x)) for x in t), "", t)
except Exception as e:
    report("linkedin (jobspy)", 1, 0, 0, 0, f"error: {str(e)[:200]}", [])

# Jobright's public intern pages carry their jobs in __NEXT_DATA__.
for slug in ["swe", "ml_ai"]:
    code, body, _ = get(f"https://jobright.ai/minisites-jobs/intern/us/{slug}")
    t, note = [], f"status {code}"
    m = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', body or "", re.S)
    if code == 200 and m:
        found = re.findall(r'"jobTitle"\s*:\s*"([^"]+)"', m.group(1)) or re.findall(r'"title"\s*:\s*"([^"]+)"', m.group(1))
        t = found
        note += f", next_data {len(m.group(1))//1024} KB"
    report(f"jobright {slug}", 1, int(code == 200), len(t), sum(bool(INTERN.search(x)) for x in t), note, t)

# Built In: server-rendered search pages.
statuses, t = [], []
for page in range(1, 4):
    code, body, _ = get("https://builtin.com/jobs", params={"search": "software engineer intern", "page": page})
    statuses.append(code)
    if code == 200:
        t += [html.unescape(x).strip() for x in re.findall(r'data-id="job-card-title"[^>]*>\s*(.*?)\s*<', body, re.S)]
    time.sleep(2)
report("builtin", len(statuses), statuses.count(200), len(t), sum(bool(INTERN.search(x)) for x in t), f"statuses {statuses}", t)

# iCIMS: each board's public search page, keyword intern, iframe version (plain HTML).
for host in ["careers-gdms.icims.com", "careersus-shure.icims.com", "careers-sig.icims.com",
             "studentopportunities-lutron.icims.com", "us-careers-rivian.icims.com", "careers-sas.icims.com"]:
    code, body, secs = get(f"https://{host}/jobs/search", params={"ss": "1", "searchKeyword": "intern", "in_iframe": "1"})
    links = set(re.findall(r'href="(https://[^"]+/jobs/\d+/[^"/]+/job)', body or ""))
    t = [l.split("/jobs/")[1].split("/")[1].replace("-", " ") for l in links]
    pages = re.findall(r"Page \d+ of (\d+)", body or "")
    report(f"icims {host.split('.')[0]}", 1, int(code == 200), len(t), sum(bool(INTERN.search(x)) for x in t),
           f"status {code}, pages {pages[:1]}, {secs:.1f}s", t)
    time.sleep(1)

# GitHub shows at most 10 notices per step, so the iCIMS boards share one.
for r in [r for r in results if not r["source"].startswith("icims")]:
    print(f"::notice title={r['source']}::{json.dumps(r)[:900]}")
icims = [{k: r[k] for k in ("source", "ok", "jobs", "interns", "note")} for r in results if r["source"].startswith("icims")]
print(f"::notice title=icims::{json.dumps(icims)}")
with open(os.environ.get("GITHUB_STEP_SUMMARY", "/dev/stdout"), "a") as f:
    f.write("| source | requests | ok | jobs | intern titles | note |\n|---|---|---|---|---|---|\n")
    for r in results:
        f.write(f"| {r['source']} | {r['requests']} | {r['ok']} | {r['jobs']} | {r['interns']} | {r['note']} |\n")
