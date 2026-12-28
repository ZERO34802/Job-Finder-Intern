import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { crawlBoards, directoryBoards, hnBoards, ycBoards } from "../lib/discover";
import { retryStats, workdayClient } from "../lib/http";
import { envFloat, envInt, jitteredMs, sleep } from "../lib/jitter";
import { pullFromSupabase, pushToSupabase } from "../lib/mirror";
import { pollTargets } from "../lib/poll";
import { seedStarter } from "../lib/seed";
import { sqlitePath } from "../lib/sqlite-store";
import { getStore } from "../lib/store";

function loadEnv(): void {
  const file = path.join(process.cwd(), ".env");
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

async function discover(): Promise<void> {
  const store = getStore();
  const fromDirectory = await directoryBoards();
  console.log(`zshah101 directory: ${fromDirectory.length} boards, ${await store.addTargets(fromDirectory)} new boards`);
  const fromYc = await ycBoards();
  console.log(`y combinator: ${fromYc.length} hiring companies, ${await store.addTargets(fromYc)} new boards`);
  const fromHn = await hnBoards();
  console.log(`hacker news: ${fromHn.length} board links, ${await store.addTargets(fromHn)} new boards`);
  const crawl = await crawlBoards();
  console.log(`common crawl: ${crawl.boards.length} board links, ${await store.addTargets(crawl.boards)} new boards`);
  if (crawl.skipped.length > 0) console.log(`common crawl skipped (timeouts): ${crawl.skipped.join(", ")}`);
}

async function main(): Promise<void> {
  loadEnv();
  if (process.argv.includes("--discover")) {
    await discover();
    return;
  }
  if (process.argv.includes("--seed")) {
    const added = await seedStarter(getStore());
    console.log(`seeded ${added} new boards`);
    if (!process.argv.includes("--loop") && !arg("--target") && !process.argv.includes("--force")) return;
  }

  const once = async () => {
    const summary = await pollTargets({
      targetId: arg("--target"),
      force: process.argv.includes("--force") || Boolean(arg("--target")),
    });
    console.log(
      `polled ${summary.targets} boards, saw ${summary.jobsSeen}, intern titles ${summary.candidates}, new ${summary.jobsNew}, new boards ${summary.discovered}, classified ${summary.classified}, alerted ${summary.alerted}`,
    );
    for (const error of summary.errors) console.error(`${error.targetId}: ${error.error}`);
    // A notice shows on the run page, and anyone can read it through the API.
    if (process.env.GITHUB_ACTIONS && retryStats.size > 0) console.log(`::notice title=Retries::${JSON.stringify(Object.fromEntries(retryStats))}`);
    if (process.env.GITHUB_ACTIONS) console.log(`::notice title=Workday client::${workdayClient}`);
    if (process.env.GITHUB_ACTIONS) console.log(`::notice title=Workday failures::${JSON.stringify(summary.workday)}`);
    if (process.env.GITHUB_ACTIONS && summary.repeats.length > 0) console.log(`::notice title=Repeat alerts held back::${JSON.stringify(summary.repeats)}`);
  };

  // STORE=mirror: poll against the local file (getStore falls back to SQLite), synced
  // with Supabase before and after. See lib/mirror.ts.
  if (process.env.STORE === "mirror") {
    getStore();
    console.log(await pullFromSupabase(sqlitePath()));
    try {
      await once();
    } finally {
      console.log(await pushToSupabase(sqlitePath()));
    }
    return;
  }

  if (process.argv.includes("--loop")) {
    for (;;) {
      await once();
      const wait = jitteredMs(envInt("POLL_INTERVAL_MINUTES", 360) * 60_000, envFloat("POLL_JITTER_RATIO", 0.2));
      console.log(`sleeping ${Math.round(wait / 1000)}s`);
      await sleep(wait);
    }
  }
  await once();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
