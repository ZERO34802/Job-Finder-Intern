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

export async function fetchText(url: string, init?: RequestInit, attempt = 0): Promise<string> {
  const headers = new Headers(init?.headers);
  if (!headers.has("accept")) headers.set("accept", "application/json");
  headers.set("user-agent", "intern-finder/0.1 (personal internship search)");
  const res = await fetch(url, {
    ...init,
    headers,
    signal: AbortSignal.timeout(25_000),
  });
  if ((res.status === 429 || res.status === 503) && attempt < 1) {
    const stat = retryStat(url);
    stat.retried++;
    await sleep(jitteredMs(8_000, 0.35));
    const text = await fetchText(url, init, attempt + 1);
    stat.recovered++;
    return text;
  }
  const text = await res.text();
  if (!res.ok) throw new SourceError(`${res.status} for ${url}`, res.status);
  return text;
}

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const text = await fetchText(url, init);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new SourceError(`invalid JSON from ${url}`);
  }
}
