// One-off diagnostic, not part of the poller: from a GitHub runner, send each Workday board the
// poller's exact request once through each HTTP client (Node's fetch, node:https, curl), and record
// what comes back. One request every ~5s, no retries. Results are printed as run notices.
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { execFileSync } from "node:child_process";

type Board = { company: string; host: string; site: string };
const boards: Board[] = JSON.parse(readFileSync(new URL("./boards.json", import.meta.url), "utf8"));
const UA = "intern-finder/0.1 (personal internship search)";
const BODY = JSON.stringify({ appliedFacets: {}, limit: 20, offset: 0, searchText: "intern" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Result = { status: number; type: string | null; cf: string | null; server: string | null; retryAfter: string | null; start: string; error?: string };

const headers = { accept: "application/json", "content-type": "application/json", "user-agent": UA };

async function viaFetch(url: string): Promise<Result> {
  const res = await fetch(url, { method: "POST", headers, body: BODY, signal: AbortSignal.timeout(25_000) });
  const text = await res.text();
  return { status: res.status, type: res.headers.get("content-type"), cf: res.headers.get("cf-mitigated"), server: res.headers.get("server"), retryAfter: res.headers.get("retry-after"), start: text.slice(0, 100) };
}

function viaHttps(url: string): Promise<Result> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", headers: { ...headers, "content-length": Buffer.byteLength(BODY) }, timeout: 25_000 }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => {
        const h = (name: string) => (res.headers[name] as string | undefined) ?? null;
        resolve({ status: res.statusCode ?? 0, type: h("content-type"), cf: h("cf-mitigated"), server: h("server"), retryAfter: h("retry-after"), start: text.slice(0, 100) });
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(BODY);
  });
}

function viaCurl(url: string): Result {
  const out = execFileSync("curl", ["-s", "-X", "POST", "-A", UA, "-H", "accept: application/json", "-H", "content-type: application/json", "--data", BODY, "--max-time", "25", "-D", "-", url], { encoding: "utf8" });
  const split = out.indexOf("\r\n\r\n");
  const head = out.slice(0, split).split("\r\n");
  const body = out.slice(split + 4);
  const h = (name: string) => head.find((l) => l.toLowerCase().startsWith(name + ":"))?.slice(name.length + 1).trim() ?? null;
  return { status: Number(head[0].split(" ")[1]), type: h("content-type"), cf: h("cf-mitigated"), server: h("server"), retryAfter: h("retry-after"), start: body.slice(0, 100) };
}

const CLIENTS = (process.env.CLIENTS ?? "fetch,https,curl").split(",") as ("fetch" | "https" | "curl")[];
const results: Record<string, unknown>[] = [];
for (const board of boards) {
  const url = `https://${board.host}/wday/cxs/${board.host.split(".")[0]}/${board.site}/jobs`;
  const row: Record<string, unknown> = { company: board.company, cluster: board.host.split(".")[1] };
  // Alternate which client goes first, so neither always gets the "fresh" request.
  const shift = results.length % CLIENTS.length;
  const order = [...CLIENTS.slice(shift), ...CLIENTS.slice(0, shift)];
  for (const client of order) {
    await sleep(4000 + Math.random() * 2000);
    try {
      const r = client === "fetch" ? await viaFetch(url) : client === "https" ? await viaHttps(url) : viaCurl(url);
      row[client] = `${r.status} ${r.cf === "challenge" ? "challenge" : r.start.trimStart().startsWith("{") ? "JSON" : (r.type ?? "").split(";")[0]} ${r.server ?? ""}`;
    } catch (err) {
      row[client] = { error: String(err).slice(0, 80) };
    }
  }
  results.push(row);
}
console.log(JSON.stringify(results));
// One short notice per board; long notices get cut off.
results.forEach((r, i) => console.log(`::notice title=Workday client test ${i + 1}::${JSON.stringify(r)}`));
