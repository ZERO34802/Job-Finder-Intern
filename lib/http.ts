import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jitteredMs, sleep } from "./jitter";

export class SourceError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "SourceError";
    this.status = status;
  }
}

// How often a refused request is retried, and how often the retry gets through, per
// host (Workday per cluster, e.g. "workday:wd5"). Printed at the end of a run.
export const retryStats = new Map<string, { retried: number; recovered: number }>();

function retryStat(url: string): { retried: number; recovered: number } {
  const host = new URL(url).hostname;
  const key = host.endsWith(".myworkdayjobs.com") ? `workday:${host.split(".")[1]}` : host;
  let stat = retryStats.get(key);
  if (!stat) retryStats.set(key, (stat = { retried: 0, recovered: 0 }));
  return stat;
}

// Since mid-November Workday's Cloudflare answers Node's own HTTP clients with a challenge
// but mostly lets curl through (from GitHub runners, Dec 25: fetch 0/10 boards, node:https
// 0/10, curl 7/10). So Workday requests go through curl: same request, same name.
const viaCurl = (url: string) => /\.myworkday(jobs|site)\.com$/.test(new URL(url).hostname);

// curl prints the body, then a line with the status code (-w).
export function parseCurlOutput(out: string): { status: number; text: string } {
  const cut = out.lastIndexOf("\n");
  return { status: Number(out.slice(cut + 1)), text: out.slice(0, cut) };
}

function curl(url: string, method: string, headers: Headers, body: string | undefined, extra: string[] = [], bin = "curl"): Promise<{ status: number; text: string }> {
  const args = ["-sS", "-X", method, "--max-time", "25", "-w", "\n%{http_code}", ...extra];
  headers.forEach((value, key) => args.push("-H", `${key}: ${value}`));
  if (body !== undefined) args.push("--data-binary", body);
  args.push(url);
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new SourceError(`curl failed for ${url}: ${stderr.trim().split("\n")[0] || `exit ${err.code}`}`));
      else resolve(parseCurlOutput(stdout));
    });
  });
}

// Where curl-impersonate is installed (WORKDAY_CURL, the path of a wrapper such as curl_chrome154;
// not CURL_IMPERSONATE, which curl-impersonate itself reads as a browser name), Workday requests
// look like Chrome's and come "warm": the board's own page is opened once per run and its cookies
// sent with every API call, with the Origin, Referer and CSRF header the page's scripts send.
// From GitHub runners, Dec 25, 70 boards, 2 requests each: plain curl 19/140, impersonated cold
// 74/140 and 110/140 (two runs), impersonated warm 129/140. Without it (local runs) Workday goes
// through plain curl as before.
const impersonate = process.env.WORKDAY_CURL && existsSync(process.env.WORKDAY_CURL) ? process.env.WORKDAY_CURL : null;
export const workdayClient = impersonate ? "curl-impersonate (warm)" : "curl";
const jarDir = impersonate ? mkdtempSync(join(tmpdir(), "intern-finder-jars-")) : "";
const warmed = new Map<string, Promise<string>>();

// Workday puts its CSRF token in a cookie; the page sends it back as a header.
// curl's cookie jar: one cookie per line, tab-separated, name and value last.
export function csrfFromJar(jar: string): string | null {
  for (const line of jar.split("\n")) {
    const cols = line.split("\t");
    if (cols.length >= 7 && cols[5] === "CALYPSO_CSRF_TOKEN") return cols[6].trim();
  }
  return null;
}

function warmUp(host: string, site: string): Promise<string> {
  const key = `${host}/${site}`;
  let jar = warmed.get(key);
  if (!jar) {
    const path = join(jarDir, key.replace(/[^a-zA-Z0-9.-]/g, "_"));
    // A failed page load still leaves a usable (empty) jar; the API call then goes cold.
    jar = curl(`https://${key}`, "GET", new Headers(), undefined, ["-L", "-c", path], impersonate!).then(() => path, () => path);
    warmed.set(key, jar);
  }
  return jar;
}

async function curlWarm(url: string, method: string, headers: Headers, body: string | undefined): Promise<{ status: number; text: string }> {
  const { hostname, pathname } = new URL(url);
  const site = pathname.split("/")[4]; // /wday/cxs/<tenant>/<site>/...
  const sent = new Headers(headers);
  sent.delete("user-agent"); // the wrapper sends Chrome's; ours would give it away
  const extra: string[] = [];
  if (pathname.startsWith("/wday/cxs/") && site) {
    const jar = await warmUp(hostname, site);
    const origin = `https://${hostname}`;
    sent.set("origin", origin);
    sent.set("referer", `${origin}/${site}`);
    const csrf = existsSync(jar) ? csrfFromJar(readFileSync(jar, "utf8")) : null;
    if (csrf) sent.set("x-calypso-csrf-token", csrf);
    extra.push("-b", jar, "-c", jar);
  }
  return curl(url, method, sent, body, extra, impersonate!);
}

async function send(url: string, init: RequestInit | undefined, headers: Headers): Promise<{ status: number; text: string }> {
  if (viaCurl(url)) {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : undefined;
    if (!impersonate) return curl(url, method, headers, body);
    return curlWarm(url, method, headers, body);
  }
  const res = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(25_000) });
  return { status: res.status, text: await res.text() };
}

export async function fetchText(url: string, init?: RequestInit, attempt = 0): Promise<string> {
  const headers = new Headers(init?.headers);
  if (!headers.has("accept")) headers.set("accept", "application/json");
  headers.set("user-agent", "intern-finder/0.1 (personal internship search)");
  const res = await send(url, init, headers);
  if ((res.status === 429 || res.status === 503) && attempt < 1) {
    const stat = retryStat(url);
    stat.retried++;
    await sleep(jitteredMs(8_000, 0.35));
    const text = await fetchText(url, init, attempt + 1);
    stat.recovered++;
    return text;
  }
  if (res.status < 200 || res.status > 299) throw new SourceError(`${res.status} for ${url}`, res.status);
  return res.text;
}

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const text = await fetchText(url, init);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new SourceError(`invalid JSON from ${url}`);
  }
}
