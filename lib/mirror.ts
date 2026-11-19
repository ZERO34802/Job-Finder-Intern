import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

// With STORE=mirror the poller works on a local SQLite file that GitHub Actions keeps
// between runs, and Supabase only holds what the dashboard shows. Polling straight
// against Supabase read every board and thousands of jobs per run, which used up the
// free plan's monthly egress in days and grew with every board added. Here a run reads
// only what the dashboard may have changed (board on/off, applications, hand-added jobs)
// and writes back only the rows it changed; writes barely count toward egress.
//
// A marker written to Supabase after each push tells whether the local file is the one
// that push came from. A missing or older file (a lost or stale cache) is rebuilt from
// Supabase, so it can never mistake stored jobs for new ones and alert them again.

type Row = Record<string, unknown>;

// Tables mirrored both ways, with their keys. Applications are owned by the dashboard
// and only read; poll runs are only appended.
const MIRRORED = { targets: "id", jobs: "id", classifications: "cache_key", locations: "cache_key" } as const;
type Mirrored = keyof typeof MIRRORED;

const TIMESTAMPS: Record<string, string[]> = {
  targets: ["last_polled_at", "last_ok_at", "created_at"],
  jobs: ["first_seen_at", "last_seen_at", "alerted_at"],
  classifications: ["created_at"],
  locations: ["created_at"],
  applications: ["updated_at"],
};

const PAGE = 1000;

function fail(error: { message: string } | null, what: string): void {
  if (error) throw new Error(`${what}: ${error.message}`);
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function client(): SupabaseClient {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required when STORE=mirror");
  return createClient(url, key, { auth: { persistSession: false } });
}

function columns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((col) => col.name);
}

function setup(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_hashes (tbl TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (tbl, key));
    CREATE TABLE IF NOT EXISTS sync_meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
  `);
}

const hashRow = (row: Row) => createHash("sha1").update(JSON.stringify(row)).digest("base64");

// Supabase writes timestamps as "...+00:00" and the local store as "...Z"; the local
// store compares them as text, so pulled ones are rewritten in its format.
function toLocal(table: string, row: Row): Row {
  const out = { ...row };
  for (const col of TIMESTAMPS[table] ?? []) {
    if (typeof out[col] === "string") out[col] = new Date(out[col] as string).toISOString();
  }
  if (table === "jobs") out.source_urls = JSON.stringify(out.source_urls ?? []);
  return out;
}

function toRemote(table: string, row: Row): Row {
  if (table !== "jobs") return row;
  let sources: unknown = [];
  try {
    sources = JSON.parse(String(row.source_urls));
  } catch {
    // stored as given; an unreadable list becomes empty
  }
  return { ...row, source_urls: Array.isArray(sources) ? sources : [] };
}

function readMeta(db: DatabaseSync, name: string): string | null {
  const row = db.prepare("SELECT value FROM sync_meta WHERE name = ?").get(name) as { value: string } | undefined;
  return row?.value ?? null;
}

function writeMeta(db: DatabaseSync, name: string, value: string): void {
  db.prepare("INSERT INTO sync_meta (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").run(name, value);
}

async function remoteMarker(remote: SupabaseClient): Promise<string> {
  const { data, error } = await remote.from("sync_state").select("value").eq("id", 1).maybeSingle();
  fail(error, "reading sync_state (run the new lines at the end of schema.sql)");
  return (data?.value as string | undefined) ?? "";
}

// Pages continue after the last key read rather than skipping rows: skipping gets slower
// the deeper it goes and hit Supabase's statement timeout on the jobs table. A page that
// still fails (a busy moment) is retried a few times.
async function fetchAll(remote: SupabaseClient, table: string, select: string, orderBy: string, filter?: (q: any) => any): Promise<Row[]> {
  const rows: Row[] = [];
  let after: string | null = null;
  for (;;) {
    let data: Row[] = [];
    for (let attempt = 1; ; attempt++) {
      let query = remote.from(table).select(select);
      if (filter) query = filter(query);
      if (after !== null) query = query.gt(orderBy, after);
      const result = await query.order(orderBy).limit(PAGE);
      if (!result.error) {
        data = (result.data ?? []) as unknown as Row[];
        break;
      }
      if (attempt === 3) fail(result.error, `reading ${table}`);
      await new Promise((resolve) => setTimeout(resolve, 5000 * attempt));
    }
    rows.push(...data);
    if (data.length < PAGE) break;
    after = String(data[data.length - 1][orderBy]);
  }
  return rows;
}

async function fetchByKeys(remote: SupabaseClient, table: string, select: string, key: string, keys: string[]): Promise<Row[]> {
  const rows: Row[] = [];
  for (const chunk of chunks(keys, 100)) {
    const { data, error } = await remote.from(table).select(select).in(key, chunk);
    fail(error, `reading ${table}`);
    rows.push(...((data ?? []) as unknown as Row[]));
  }
  return rows;
}

// Rows as stored locally, keyed, with a hash of each.
function localRows(db: DatabaseSync, table: Mirrored): Map<string, { row: Row; hash: string }> {
  const key = MIRRORED[table];
  const out = new Map<string, { row: Row; hash: string }>();
  for (const row of db.prepare(`SELECT * FROM ${table}`).all() as Row[]) {
    const plain = { ...row };
    out.set(String(plain[key]), { row: plain, hash: hashRow(plain) });
  }
  return out;
}

function storedHashes(db: DatabaseSync, table: Mirrored): Map<string, string> {
  const rows = db.prepare("SELECT key, hash FROM sync_hashes WHERE tbl = ?").all(table) as Array<{ key: string; hash: string }>;
  return new Map(rows.map((row) => [row.key, row.hash]));
}

function markSynced(db: DatabaseSync, table: Mirrored, keys: string[]): void {
  const key = MIRRORED[table];
  const read = db.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`);
  const write = db.prepare("INSERT INTO sync_hashes (tbl, key, hash) VALUES (?, ?, ?) ON CONFLICT(tbl, key) DO UPDATE SET hash = excluded.hash");
  const drop = db.prepare("DELETE FROM sync_hashes WHERE tbl = ? AND key = ?");
  for (const id of keys) {
    const row = read.get(id) as Row | undefined;
    if (row) write.run(table, id, hashRow({ ...row }));
    else drop.run(table, id);
  }
}

// Inserts or overwrites pulled rows; a row that clashes with a different local row on
// another unique column (a job's URL) is skipped. Returns the keys written.
function writeLocal(db: DatabaseSync, table: string, key: string, rows: Row[]): string[] {
  if (rows.length === 0) return [];
  const cols = columns(db, table);
  const stmt = db.prepare(
    `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
     ON CONFLICT(${key}) DO UPDATE SET ${cols.filter((col) => col !== key).map((col) => `${col} = excluded.${col}`).join(", ")}`,
  );
  const written: string[] = [];
  for (const raw of rows) {
    const row = toLocal(table, raw);
    try {
      stmt.run(...cols.map((col) => (row[col] ?? null) as string | number | null));
      written.push(String(row[key]));
    } catch {
      // see above
    }
  }
  return written;
}

async function replaceApplications(db: DatabaseSync, remote: SupabaseClient): Promise<number> {
  const cols = columns(db, "applications");
  const rows = await fetchAll(remote, "applications", cols.join(", "), "job_id");
  db.exec("DELETE FROM applications");
  const known = db.prepare("SELECT 1 FROM jobs WHERE id = ?");
  return writeLocal(db, "applications", "job_id", rows.filter((row) => known.get(row.job_id as string))).length;
}

async function rebuild(db: DatabaseSync, remote: SupabaseClient, marker: string): Promise<string> {
  db.exec("BEGIN");
  try {
    db.exec("DELETE FROM applications; DELETE FROM poll_runs; DELETE FROM sync_hashes;");
    const counts: string[] = [];
    for (const table of Object.keys(MIRRORED) as Mirrored[]) {
      db.exec(`DELETE FROM ${table}`);
      const key = MIRRORED[table];
      const rows = await fetchAll(remote, table, columns(db, table).join(", "), key);
      markSynced(db, table, writeLocal(db, table, key, rows));
      counts.push(`${rows.length} ${table}`);
    }
    counts.push(`${await replaceApplications(db, remote)} applications`);
    writeMeta(db, "marker", marker);
    db.exec("COMMIT");
    return `rebuilt from Supabase: ${counts.join(", ")}`;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

// What the dashboard may have changed since the last run.
async function pullChanges(db: DatabaseSync, remote: SupabaseClient): Promise<string> {
  const notes: string[] = [];

  // Boards: added, removed, or switched on/off on the dashboard (or by weekly discovery).
  const boards = await fetchAll(remote, "targets", "id, enabled", "id");
  const remoteEnabled = new Map(boards.map((row) => [row.id as string, row.enabled as number]));
  const local = localRows(db, "targets");
  const stored = storedHashes(db, "targets");
  const missing = [...remoteEnabled.keys()].filter((id) => !local.has(id) && !stored.has(id));
  const added = writeLocal(db, "targets", "id", await fetchByKeys(remote, "targets", columns(db, "targets").join(", "), "id", missing));
  markSynced(db, "targets", added);
  // A board this run has not changed takes the dashboard's on/off setting.
  const switched = [...local].filter(([id, { row, hash }]) => remoteEnabled.has(id) && remoteEnabled.get(id) !== row.enabled && stored.get(id) === hash);
  const setEnabled = db.prepare("UPDATE targets SET enabled = ? WHERE id = ?");
  for (const [id] of switched) setEnabled.run(remoteEnabled.get(id)!, id);
  markSynced(db, "targets", switched.map(([id]) => id));
  // Boards pushed before and gone from Supabase were deleted on the dashboard.
  const removed = [...stored.keys()].filter((id) => !remoteEnabled.has(id));
  const dropTarget = db.prepare("DELETE FROM targets WHERE id = ?");
  for (const id of removed) dropTarget.run(id);
  markSynced(db, "targets", removed);
  notes.push(`${added.length} new boards, ${switched.length} switched, ${removed.length} removed`);

  // Jobs added on the dashboard (imported applications) and jobs that have applications.
  const manual = await fetchAll(remote, "jobs", "id", "id", (q) => q.eq("ats", "manual"));
  const tracked = await fetchAll(remote, "applications", "job_id", "job_id");
  const haveJob = db.prepare("SELECT 1 FROM jobs WHERE id = ?");
  const wanted = [...new Set([...manual.map((row) => row.id as string), ...tracked.map((row) => row.job_id as string)])].filter((id) => !haveJob.get(id));
  const jobs = writeLocal(db, "jobs", "id", await fetchByKeys(remote, "jobs", columns(db, "jobs").join(", "), "id", wanted));
  markSynced(db, "jobs", jobs);
  notes.push(`${jobs.length} jobs from the dashboard`);

  notes.push(`${await replaceApplications(db, remote)} applications`);
  return notes.join(", ");
}

export async function pullFromSupabase(file: string): Promise<string> {
  const db = new DatabaseSync(file);
  try {
    setup(db);
    const remote = client();
    const marker = await remoteMarker(remote);
    // A file that was never built, or whose last push is not the newest one in Supabase.
    // (Before the first push both markers are empty, so a run cut off before pushing
    // keeps its work instead of rebuilding again.)
    if (readMeta(db, "marker") !== marker) return await rebuild(db, remote, marker);
    return await pullChanges(db, remote);
  } finally {
    db.close();
  }
}

export async function pushToSupabase(file: string): Promise<string> {
  const db = new DatabaseSync(file);
  try {
    setup(db);
    const remote = client();
    const notes: string[] = [];
    let failed = 0;

    for (const table of Object.keys(MIRRORED) as Mirrored[]) {
      const key = MIRRORED[table];
      const current = localRows(db, table);
      const stored = storedHashes(db, table);

      // Deleting a job in Supabase also deletes its application, so a job that gained
      // one on the dashboard during this run is kept there (and pulled back next run).
      let gone = [...stored.keys()].filter((id) => !current.has(id));
      if (table === "jobs" && gone.length > 0) {
        const tracked = new Set((await fetchAll(remote, "applications", "job_id", "job_id")).map((row) => row.job_id as string));
        gone = gone.filter((id) => !tracked.has(id));
      }
      for (const chunk of chunks(gone, 100)) {
        const { error } = await remote.from(table).delete().in(key, chunk);
        fail(error, `deleting from ${table}`);
        markSynced(db, table, chunk);
      }

      const changed = [...current].filter(([id, { hash }]) => stored.get(id) !== hash).map(([id, { row }]) => ({ id, row: toRemote(table, row) }));
      for (const chunk of chunks(changed, 250)) {
        const { error } = await remote.from(table).upsert(chunk.map((item) => item.row), { onConflict: key });
        if (!error) {
          markSynced(db, table, chunk.map((item) => item.id));
          continue;
        }
        // One bad row must not hold back the rest; it is retried next run.
        for (const item of chunk) {
          const single = await remote.from(table).upsert(item.row, { onConflict: key });
          if (single.error) {
            failed++;
            if (failed <= 5) console.error(`sync: ${table} ${item.id}: ${single.error.message}`);
          } else {
            markSynced(db, table, [item.id]);
          }
        }
      }
      notes.push(`${table} ${changed.length} changed, ${gone.length} deleted`);
    }

    const runs = db.prepare("SELECT * FROM poll_runs ORDER BY id").all() as Row[];
    for (const chunk of chunks(runs, 500)) {
      const { error } = await remote.from("poll_runs").insert(chunk.map(({ id: _id, ...run }) => run));
      fail(error, "writing poll_runs");
      db.prepare(`DELETE FROM poll_runs WHERE id IN (${chunk.map(() => "?").join(", ")})`).run(...chunk.map((run) => run.id as number));
    }
    const retentionDays = Number(process.env.POLL_RUN_RETENTION_DAYS) || 7;
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    fail((await remote.from("poll_runs").delete().lt("started_at", cutoff)).error, "pruning poll_runs");
    notes.push(`${runs.length} run records`);

    // Supabase first: if the local write were lost, the next run sees a mismatch and rebuilds.
    const marker = randomUUID();
    fail((await remote.from("sync_state").upsert({ id: 1, value: marker })).error, "writing sync_state");
    writeMeta(db, "marker", marker);
    if (failed > 0) notes.push(`${failed} rows failed and will be retried`);
    return `pushed to Supabase: ${notes.join(", ")}`;
  } finally {
    db.close();
  }
}
