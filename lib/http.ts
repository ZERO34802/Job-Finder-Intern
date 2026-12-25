import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline";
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

// Boards that curl is refused on (403/429/503) are read through Camoufox, a stealth Firefox run by
// lib/browser_fetch.py. From GitHub runners, Dec 25: curl read 28 of 60 refused-or-not boards,
// Camoufox 58 of 60, ~9s each. One browser serves the whole run; it starts on first need.
// Where Camoufox isn't installed (local runs) the refusal stands, as before.
export const browserStats = { used: 0, ok: 0 };
type Pending = { resolve: (r: { status: number; text: string }) => void; reject: (e: Error) => void };
let browser: { child: ChildProcessByStdio<Writable, Readable, null>; pending: Map<number, Pending>; ready: Promise<void> } | null = null;
let browserBroken = false;
let nextId = 1;
let browserQueue: Promise<unknown> = Promise.resolve();

function startBrowser() {
  const child = spawn("python3", [join(process.cwd(), "lib", "browser_fetch.py")], { stdio: ["pipe", "pipe", "inherit"] });
  const pending = new Map<number, Pending>();
  const fail = (e: Error) => {
    browserBroken = true;
    for (const p of pending.values()) p.reject(e);
    pending.clear();
  };
  let onReady: () => void;
  const ready = new Promise<void>((resolve, reject) => {
    onReady = resolve;
    child.on("error", (e) => (fail(new SourceError(`browser fallback unavailable: ${e.message}`)), reject(e)));
    child.on("exit", () => (fail(new SourceError("browser fallback exited")), reject(new Error("exited"))));
  });
  ready.catch(() => {});
  createInterface({ input: child.stdout }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.ready) return onReady();
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new SourceError(`browser fallback failed: ${msg.error}`));
    else p.resolve({ status: msg.status, text: msg.text });
  });
  return { child, pending, ready };
}

async function viaBrowser(url: string, method: string, headers: Headers, body: string | undefined): Promise<{ status: number; text: string }> {
  const b = (browser ??= startBrowser());
  await Promise.race([b.ready, sleep(120_000).then(() => Promise.reject(new SourceError("browser fallback did not start")))]);
  const id = nextId++;
  const reply = new Promise<{ status: number; text: string }>((resolve, reject) => b.pending.set(id, { resolve, reject }));
  b.child.stdin.write(JSON.stringify({ id, url, method, headers: Object.fromEntries(headers), body }) + "\n");
  return reply;
}

export function closeBrowser(): void {
  browser?.child.kill();
  browser = null;
}

async function send(url: string, init: RequestInit | undefined, headers: Headers): Promise<{ status: number; text: string }> {
  if (viaCurl(url)) {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : undefined;
    const res = await curl(url, method, headers, body);
    // Cloudflare's refusals show up as 429/503 (Dec 25 run: ~420 retried, ~60 recovered) and sometimes 403.
    if (![403, 429, 503].includes(res.status) || browserBroken) return res;
    // Requests go through the browser one at a time.
    const run = browserQueue.then(async () => {
      browserStats.used++;
      try {
        const viaB = await viaBrowser(url, method, headers, body);
        if (viaB.status >= 200 && viaB.status <= 299) browserStats.ok++;
        return viaB;
      } catch (err) {
        console.error(`browser fallback: ${err instanceof Error ? err.message : err}`);
        browserBroken = true;
        return res;
      }
    });
    browserQueue = run.catch(() => {});
    return run;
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
