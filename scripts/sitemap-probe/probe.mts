// One-off test, not part of the poller: can blocked Workday boards be read through the
// sitemap their robots.txt lists? Reads robots.txt, then a listed sitemap only if robots.txt
// allows it. One request every ~4s, no retries; stops after 10 refusals in a row.
// Results are printed as run notices, because run logs need admin rights to read.
import { readFileSync } from "node:fs";
import { createClient } from "@supabase/supabase-js";
import { isCandidateTitle } from "../../lib/classify";

type Board = { id: string; company: string; host: string; site: string };
const boards: Board[] = JSON.parse(readFileSync(new URL("./boards.json", import.meta.url), "utf8"));
const UA = "intern-finder/0.1 (personal internship search)";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let refusedInARow = 0;
let stopped = false;

async function get(url: string) {
  await sleep(3200 + Math.random() * 1600);
  try {
    const res = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(25_000), redirect: "follow" });
    const body = await res.text();
    const challenged = res.headers.get("cf-mitigated") === "challenge" || res.status === 403 || res.status === 429;
    refusedInARow = challenged ? refusedInARow + 1 : 0;
    if (refusedInARow >= 10) stopped = true;
    return { status: res.status, challenged, body };
  } catch (err) {
    return { status: 0, challenged: false, body: "", error: String(err) };
  }
}

// robots.txt rules for "User-agent: *".
function robots(text: string) {
  const sitemaps: string[] = [];
  const disallow: string[] = [];
  let star = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const [key, value] = [m[1].toLowerCase(), m[2].trim()];
    if (key === "sitemap") sitemaps.push(value);
    else if (key === "user-agent") star = value === "*";
    else if (key === "disallow" && star && value) disallow.push(value);
  }
  return { sitemaps, disallow };
}
const blocked = (path: string, disallow: string[]) => disallow.some((rule) => path.toLowerCase().startsWith(rule.toLowerCase()));

const slugTitle = (loc: string) => decodeURIComponent(loc.split("/").pop() ?? "").replace(/_[A-Z]*-?\d[\w-]*$/, "").replace(/-+/g, " ").trim();
const reqId = (loc: string) => loc.match(/_([A-Z]*-?\d[\w-]*)$/)?.[1] ?? null;

const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
const results: Record<string, unknown>[] = [];
const now = Date.now();

for (const board of boards) {
  if (stopped) break;
  const cluster = board.host.split(".")[1];
  const r: Record<string, unknown> = { company: board.company, cluster };
  results.push(r);
  const rb = await get(`https://${board.host}/robots.txt`);
  r.robots = rb.challenged ? "challenged" : rb.status;
  if (rb.status !== 200) continue;
  const rules = robots(rb.body);
  r.siteDisallowed = blocked(`/${board.site}/`, rules.disallow);
  const listed = rules.sitemaps.filter((s) => s.toLowerCase().includes(`/${board.site.toLowerCase()}/`));
  r.sitemapsListed = rules.sitemaps.length;
  if (listed.length === 0) { r.sitemap = "none listed for this site"; continue; }
  const url = listed[0];
  if (blocked(new URL(url).pathname, rules.disallow)) { r.sitemap = "disallowed by robots.txt"; continue; }
  const sm = await get(url);
  r.sitemap = sm.challenged ? "challenged" : sm.status;
  if (sm.status !== 200) continue;
  const entries = [...sm.body.matchAll(/<url>([\s\S]*?)<\/url>/g)].map((m) => ({
    loc: m[1].match(/<loc>(.*?)<\/loc>/)?.[1]?.trim() ?? "",
    lastmod: m[1].match(/<lastmod>(.*?)<\/lastmod>/)?.[1]?.trim() ?? null,
  }));
  const jobs = entries.filter((e) => e.loc.includes("/job/"));
  r.index = /<sitemapindex/.test(sm.body);
  r.jobs = jobs.length;
  r.withLastmod = jobs.filter((e) => e.lastmod).length;
  r.lastmod7d = jobs.filter((e) => e.lastmod && now - Date.parse(e.lastmod) < 7 * 864e5).length;
  r.newestLastmod = jobs.map((e) => e.lastmod).filter(Boolean).sort().pop() ?? null;
  const interns = jobs.filter((e) => isCandidateTitle(slugTitle(e.loc)));
  r.internLinks = interns.length;
  // Compare with what the poller already stored for this board (read-only).
  const { data } = await db.from("jobs").select("canonical_url,external_id,title").eq("target_id", board.id).limit(2000);
  const stored = data ?? [];
  const storedIds = new Set(stored.map((j) => j.external_id));
  const storedPaths = new Set(stored.map((j) => j.canonical_url?.split("/job/")[1]).filter(Boolean));
  const known = (e: { loc: string }) => storedIds.has(reqId(e.loc)) || storedPaths.has(e.loc.split("/job/")[1]);
  const storedInterns = stored.filter((j) => isCandidateTitle(j.title));
  const locs = new Set(jobs.map((e) => e.loc.split("/job/")[1]));
  const ids = new Set(jobs.map((e) => reqId(e.loc)));
  r.storedInterns = storedInterns.length;
  r.storedInternsInSitemap = storedInterns.filter((j) => ids.has(j.external_id) || locs.has(j.canonical_url?.split("/job/")[1])).length;
  r.storedInternsSpottedByLink = storedInterns.filter((j) => {
    const e = jobs.find((x) => reqId(x.loc) === j.external_id || x.loc.split("/job/")[1] === j.canonical_url?.split("/job/")[1]);
    return e && isCandidateTitle(slugTitle(e.loc));
  }).length;
  const fresh = interns.filter((e) => !known(e));
  r.newInternLinks = fresh.length;
  r.newExamples = fresh.slice(0, 3).map((e) => `${slugTitle(e.loc)} (${e.lastmod?.slice(0, 10) ?? "no date"})`);
}

const out = JSON.stringify({ stopped, refusedInARow, results });
console.log(out);
// Notices hold a few KB each; split the results over several.
const chunks: string[] = [];
let cur = "";
for (const r of results) { const s = JSON.stringify(r); if (cur.length + s.length > 7000) { chunks.push(cur); cur = ""; } cur += (cur ? "\n" : "") + s; }
if (cur) chunks.push(cur);
console.log(`::notice title=Sitemap probe summary::${JSON.stringify({ stopped, boards: results.length, chunks: chunks.length })}`);
chunks.slice(0, 9).forEach((c, i) => console.log(`::notice title=Sitemap probe ${i + 1}::${c.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`));
