import { execFile } from "node:child_process";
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

function curl(url: string, method: string, headers: Headers, body: string | undefined): Promise<{ status: number; text: string }> {
  const args = ["-sS", "-X", method, "--max-time", "25", "-w", "\n%{http_code}"];
  headers.forEach((value, key) => args.push("-H", `${key}: ${value}`));
  if (body !== undefined) args.push("--data-binary", body);
  args.push(url);
  return new Promise((resolve, reject) => {
    execFile("curl", args, { maxBuffer: 20 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(new SourceError(`curl failed for ${url}: ${String(err.message).split("\n")[0]}`));
      else resolve(parseCurlOutput(stdout));
    });
  });
}

async function send(url: string, init: RequestInit | undefined, headers: Headers): Promise<{ status: number; text: string }> {
  if (viaCurl(url)) return curl(url, init?.method ?? "GET", headers, typeof init?.body === "string" ? init.body : undefined);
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
