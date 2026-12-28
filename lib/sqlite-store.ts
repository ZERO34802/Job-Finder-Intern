import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalJobUrl, dedupeKey, manualJobId, postingKey, postingSystem, roleKey, titleCacheKey } from "./canonicalize";
import type {
  Application,
  ApplicationInput,
  ApplicationStatus,
  Ats,
  Classification,
  Degree,
  Job,
  JobEvaluation,
  JobDraft,
  JobFilter,
  JobSource,
  LocationVerdict,
  ManualJobInput,
  PollRun,
  Referral,
  RoleFamily,
  Season,
  Seniority,
  SourceUrl,
  Stats,
  Store,
  Target,
  TargetInput,
} from "./types";
import { APPLICATION_STATUSES, REFERRALS } from "./types";
import { normalizeTarget } from "./targets";

type TargetRow = {
  id: string;
  company: string;
  ats: Ats;
  board_token: string | null;
  workday_host: string | null;
  workday_tenant: string | null;
  workday_site: string | null;
  enabled: number;
  interval_minutes: number;
  last_polled_at: string | null;
  last_status: string | null;
  last_error: string | null;
  last_ok_at: string | null;
  created_at: string;
};

type JobRow = {
  id: string;
  canonical_url: string;
  title: string;
  company: string;
  location: string | null;
  ats: JobSource;
  target_id: string | null;
  external_id: string | null;
  posted_at: string | null;
  first_seen_at: string;
  last_seen_at: string;
  source_urls: string;
  title_key: string;
  is_intern: number | null;
  role_family: string | null;
  seniority: string | null;
  score: number | null;
  classify_reason: string | null;
  classify_model: string | null;
  season: string | null;
  degree: string | null;
  us: number | null;
  match: number | null;
  alerted_at: string | null;
};

function readSources(value: string | null): SourceUrl[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as SourceUrl[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function mapTarget(row: TargetRow): Target {
  return {
    id: row.id,
    company: row.company,
    ats: row.ats,
    boardToken: row.board_token,
    workdayHost: row.workday_host,
    workdayTenant: row.workday_tenant,
    workdaySite: row.workday_site,
    enabled: row.enabled === 1,
    intervalMinutes: row.interval_minutes,
    lastPolledAt: row.last_polled_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
    lastOkAt: row.last_ok_at,
    createdAt: row.created_at,
  };
}

function mapJob(row: JobRow): Job {
  return {
    id: row.id,
    canonicalUrl: row.canonical_url,
    title: row.title,
    company: row.company,
    location: row.location,
    ats: row.ats,
    targetId: row.target_id,
    externalId: row.external_id,
    postedAt: row.posted_at,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    sourceUrls: readSources(row.source_urls),
    titleKey: row.title_key,
    isIntern: row.is_intern === null ? null : row.is_intern === 1,
    roleFamily: row.role_family,
    seniority: row.seniority,
    score: row.score,
    classifyReason: row.classify_reason,
    classifyModel: row.classify_model,
    season: row.season,
    degree: row.degree,
    us: row.us === null ? null : row.us === 1,
    match: row.match === null ? null : row.match === 1,
    alertedAt: row.alerted_at,
  };
}

function mergeSources(prev: SourceUrl[], next: SourceUrl): SourceUrl[] {
  if (prev.some((item) => item.url === next.url)) return prev;
  return [...prev, next];
}

function likePattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

export function sqlitePath(): string {
  return process.env.SQLITE_PATH || path.join(process.cwd(), "data", "intern-finder.db");
}

export function createSqliteStore(file = sqlitePath()): Store {
  if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS targets (
      id TEXT PRIMARY KEY,
      company TEXT NOT NULL,
      ats TEXT NOT NULL,
      board_token TEXT,
      workday_host TEXT,
      workday_tenant TEXT,
      workday_site TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      interval_minutes INTEGER NOT NULL DEFAULT 360,
      last_polled_at TEXT,
      last_status TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      canonical_url TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      company TEXT NOT NULL,
      location TEXT,
      ats TEXT NOT NULL,
      target_id TEXT,
      external_id TEXT,
      posted_at TEXT,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      source_urls TEXT NOT NULL,
      title_key TEXT NOT NULL,
      is_intern INTEGER,
      role_family TEXT,
      seniority TEXT,
      score REAL,
      classify_reason TEXT,
      classify_model TEXT,
      alerted_at TEXT
    );
    CREATE INDEX IF NOT EXISTS jobs_title_key_idx ON jobs (title_key);
    CREATE INDEX IF NOT EXISTS jobs_first_seen_idx ON jobs (first_seen_at);
    CREATE TABLE IF NOT EXISTS classifications (
      cache_key TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      is_intern INTEGER NOT NULL,
      role_family TEXT NOT NULL,
      seniority TEXT NOT NULL,
      score REAL NOT NULL,
      reason TEXT NOT NULL,
      model TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS applications (
      job_id TEXT PRIMARY KEY REFERENCES jobs (id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL,
      referral TEXT NOT NULL DEFAULT 'none'
    );
    CREATE TABLE IF NOT EXISTS poll_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      jobs_seen INTEGER NOT NULL,
      jobs_new INTEGER NOT NULL,
      error TEXT
    );
  `);
  const addColumn = (table: string, column: string, type: string) => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((item) => item.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  };
  addColumn("targets", "last_ok_at", "TEXT");
  addColumn("jobs", "season", "TEXT");
  addColumn("jobs", "degree", "TEXT");
  addColumn("jobs", "us", "INTEGER");
  addColumn("jobs", "match", "INTEGER");
  addColumn("classifications", "season", "TEXT");
  addColumn("classifications", "degree", "TEXT");
  addColumn("jobs", "posting_key", "TEXT");
  addColumn("jobs", "role_key", "TEXT");
  addColumn("applications", "referral", "TEXT NOT NULL DEFAULT 'none'");
  db.exec(`
    CREATE TABLE IF NOT EXISTS locations (
      cache_key TEXT PRIMARY KEY,
      location TEXT NOT NULL,
      us INTEGER,
      model TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS jobs_match_idx ON jobs (match);
    CREATE INDEX IF NOT EXISTS jobs_posting_key_idx ON jobs (posting_key);
    CREATE INDEX IF NOT EXISTS jobs_role_key_idx ON jobs (role_key);
    -- Titles labelled before season and degree existed are labelled again.
    DELETE FROM classifications WHERE season IS NULL;
    UPDATE jobs SET classify_model = NULL WHERE match IS NULL AND classify_model IS NOT NULL;
  `);

  const getTargetStmt = db.prepare("SELECT * FROM targets WHERE id = ?");
  const getJobStmt = db.prepare("SELECT * FROM jobs WHERE id = ?");
  const getJobByUrl = db.prepare("SELECT * FROM jobs WHERE canonical_url = ?");
  const getJobByPosting = db.prepare("SELECT * FROM jobs WHERE posting_key = ? LIMIT 1");
  // Same company and title, anywhere: one job, unless both carry different posting ids
  // from the same system (a big company posts one title many times, once per city or
  // team). Ids from two systems (a list's Workday link, the company's Eightfold site)
  // can't be compared, so those join.
  const getJobByRole = db.prepare(
    "SELECT * FROM jobs WHERE role_key = ? AND (? IS NULL OR posting_key IS NULL OR posting_key NOT LIKE ?) LIMIT 1",
  );
  // A board takes over a list's job for its title, once: the job then carries the
  // board's posting id, so the board's other postings of that title stay their own jobs.
  const getListJobByRole = db.prepare(
    "SELECT * FROM jobs WHERE role_key = ? AND target_id LIKE 'list:%' AND (posting_key IS NULL OR posting_key NOT LIKE ?) LIMIT 1",
  );

  return {
    async listTargets() {
      const rows = db.prepare("SELECT * FROM targets ORDER BY company COLLATE NOCASE").all() as TargetRow[];
      return rows.map(mapTarget);
    },
    async getTarget(id) {
      const row = getTargetStmt.get(id) as TargetRow | undefined;
      return row ? mapTarget(row) : null;
    },
    async upsertTarget(input: TargetInput) {
      const idGuess = normalizeTarget(input).id;
      const existing = (getTargetStmt.get(idGuess) as TargetRow | undefined) ?? null;
      const target = normalizeTarget(input, existing ? mapTarget(existing) : null);
      db.prepare(
        `INSERT INTO targets (
          id, company, ats, board_token, workday_host, workday_tenant, workday_site,
          enabled, interval_minutes, last_polled_at, last_status, last_error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          company = excluded.company,
          ats = excluded.ats,
          board_token = excluded.board_token,
          workday_host = excluded.workday_host,
          workday_tenant = excluded.workday_tenant,
          workday_site = excluded.workday_site,
          enabled = excluded.enabled,
          interval_minutes = excluded.interval_minutes`,
      ).run(
        target.id,
        target.company,
        target.ats,
        target.boardToken,
        target.workdayHost,
        target.workdayTenant,
        target.workdaySite,
        target.enabled ? 1 : 0,
        target.intervalMinutes,
        target.lastPolledAt,
        target.lastStatus,
        target.lastError,
        target.createdAt,
      );
      return mapTarget(getTargetStmt.get(target.id) as TargetRow);
    },
    async setTargetEnabled(id, enabled) {
      const result = db.prepare("UPDATE targets SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id);
      if (result.changes === 0) throw new Error("unknown target");
    },
    async deleteTarget(id) {
      db.prepare("DELETE FROM targets WHERE id = ?").run(id);
    },
    async addTargets(inputs: TargetInput[]) {
      const insert = db.prepare(
        `INSERT OR IGNORE INTO targets (
          id, company, ats, board_token, workday_host, workday_tenant, workday_site,
          enabled, interval_minutes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let added = 0;
      for (const input of inputs) {
        let target: Target;
        try {
          target = normalizeTarget(input);
        } catch {
          continue;
        }
        const result = insert.run(
          target.id,
          target.company,
          target.ats,
          target.boardToken,
          target.workdayHost,
          target.workdayTenant,
          target.workdaySite,
          target.enabled ? 1 : 0,
          target.intervalMinutes,
          target.createdAt,
        );
        added += Number(result.changes);
      }
      return added;
    },
    async touchTarget(id, status, error, intervalMinutes) {
      const now = new Date().toISOString();
      db.prepare(
        `UPDATE targets SET last_polled_at = ?, last_status = ?, last_error = ?,
         last_ok_at = CASE WHEN ? = 'ok' THEN ? ELSE last_ok_at END,
         interval_minutes = COALESCE(?, interval_minutes) WHERE id = ?`,
      ).run(now, status, error, status, now, intervalMinutes ?? null, id);
    },
    async upsertJobs(jobs: JobDraft[]) {
      const insertedIds: string[] = [];
      const now = new Date().toISOString();
      const insert = db.prepare(
        `INSERT INTO jobs (
          id, canonical_url, title, company, location, ats, target_id, external_id, posted_at,
          first_seen_at, last_seen_at, source_urls, title_key, alerted_at, posting_key, role_key
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const adoptBoard = db.prepare(
        `UPDATE jobs SET title = ?, company = ?, title_key = ?, ats = ?, target_id = ?, external_id = ?,
         posted_at = COALESCE(posted_at, ?), classify_model = NULL WHERE id = ?`,
      );
      // A job first found on a list belongs to the board that lists it too.
      const adoptList = db.prepare("UPDATE jobs SET ats = ?, target_id = ?, external_id = ?, posting_key = COALESCE(?, posting_key) WHERE id = ?");
      // last_seen_at only decides when an unlisted job is pruned (after weeks), so it is
      // refreshed at most once a day; otherwise every seen job would be sent to Supabase
      // on every run in STORE=mirror.
      const seenBefore = new Date(Date.parse(now) - 24 * 60 * 60 * 1000).toISOString();
      const update = db.prepare(
        `UPDATE jobs SET last_seen_at = CASE WHEN last_seen_at < ? THEN ? ELSE last_seen_at END, title = ?, location = COALESCE(?, location), source_urls = ?, company = ?,
         posting_key = COALESCE(posting_key, ?), role_key = COALESCE(role_key, ?) WHERE id = ?`,
      );
      // Drafts in this batch with the same key or URL are one job, as in the Supabase store:
      // a list can carry one posting twice under two URLs, and only one of them may match
      // the stored row. Maps each draft's key and URL to the row it was stored as.
      const batchRow = new Map<string, string>();
      for (const draft of jobs) {
        if (!draft.title.trim()) continue;
        let canonical: string;
        try {
          canonical = canonicalJobUrl(draft.url);
        } catch {
          continue;
        }
        const source: SourceUrl = { ats: draft.ats, url: canonical, targetId: draft.targetId, seenAt: now };
        const id = dedupeKey(draft.company, draft.title, draft.location);
        const posting = postingKey(canonical);
        const role = roleKey(draft.company, draft.title);
        const earlier = batchRow.get(id) ?? batchRow.get(canonical);
        const prev =
          (earlier ? (getJobStmt.get(earlier) as JobRow | undefined) : undefined) ??
          (getJobStmt.get(id) as JobRow | undefined) ??
          (getJobByUrl.get(canonical) as JobRow | undefined) ??
          (posting ? (getJobByPosting.get(posting) as JobRow | undefined) : undefined) ??
          (draft.looseMatch
            ? (getJobByRole.get(role, posting, `${postingSystem(posting)}%`) as JobRow | undefined)
            : posting
              ? (getListJobByRole.get(role, `${postingSystem(posting)}%`) as JobRow | undefined)
              : undefined);
        if (!prev) {
          insert.run(
            id,
            canonical,
            draft.title.trim(),
            draft.company.trim(),
            draft.location,
            draft.ats,
            draft.targetId,
            draft.externalId,
            draft.postedAt,
            now,
            now,
            JSON.stringify([source]),
            titleCacheKey(draft.title),
            draft.quiet ? now : null,
            posting,
            role,
          );
          insertedIds.push(id);
          batchRow.set(id, id).set(canonical, id);
        } else {
          batchRow.set(id, prev.id).set(canonical, prev.id);
          const sources = mergeSources(readSources(prev.source_urls), source);
          update.run(seenBefore, now, prev.title, prev.location ?? draft.location, JSON.stringify(sources), prev.company, posting, role, prev.id);
          // A hand-added job takes the board's details the first time a board lists it.
          if (prev.ats === "manual") {
            adoptBoard.run(draft.title.trim(), draft.company.trim(), titleCacheKey(draft.title), draft.ats, draft.targetId, draft.externalId, draft.postedAt, prev.id);
          } else if (!draft.looseMatch && prev.target_id?.startsWith("list:")) {
            adoptList.run(draft.ats, draft.targetId, draft.externalId, posting, prev.id);
          }
        }
      }
      return { insertedIds };
    },
    async listJobs(filter: JobFilter) {
      const where: string[] = [];
      const params: Array<string | number> = [];
      if (filter.matchOnly) where.push("match = 1");
      if (filter.family) {
        where.push("role_family = ?");
        params.push(filter.family);
      }
      if (filter.q?.trim()) {
        where.push("(title LIKE ? ESCAPE '\\' OR company LIKE ? ESCAPE '\\')");
        const pattern = likePattern(filter.q.trim());
        params.push(pattern, pattern);
      }
      const limit = Math.min(500, Math.max(1, filter.limit ?? 100));
      params.push(limit);
      const order = filter.order === "newest" ? "first_seen_at DESC" : "COALESCE(score, 0) DESC, first_seen_at DESC";
      const sql = `SELECT * FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order} LIMIT ?`;
      const rows = db.prepare(sql).all(...params) as JobRow[];
      return rows.map(mapJob);
    },
    async jobsNeedingEvaluation({ limit, upgradeRules }) {
      const rows = db
        .prepare(
          `SELECT * FROM jobs
           WHERE classify_model IS NULL OR (? = 1 AND classify_model = 'rules')
           ORDER BY classify_model IS NOT NULL, first_seen_at DESC
           LIMIT ?`,
        )
        .all(upgradeRules ? 1 : 0, limit) as JobRow[];
      return rows.map(mapJob);
    },
    async saveEvaluations(rows: JobEvaluation[]) {
      const stmt = db.prepare(
        `UPDATE jobs SET is_intern = ?, role_family = ?, seniority = ?, season = ?, degree = ?, us = ?,
         match = ?, score = ?, classify_reason = ?, classify_model = ? WHERE id = ?`,
      );
      for (const row of rows) {
        stmt.run(
          row.isIntern ? 1 : 0,
          row.roleFamily,
          row.seniority,
          row.season,
          row.degree,
          row.us === null ? null : row.us ? 1 : 0,
          row.match ? 1 : 0,
          row.score,
          row.reason,
          row.model,
          row.id,
        );
      }
    },
    async getClassifications(cacheKeys) {
      const found = new Map<string, Classification>();
      for (let i = 0; i < cacheKeys.length; i += 200) {
        const chunk = cacheKeys.slice(i, i + 200);
        const marks = chunk.map(() => "?").join(", ");
        const rows = db.prepare(`SELECT * FROM classifications WHERE cache_key IN (${marks})`).all(...chunk) as Array<{
          cache_key: string;
          title: string;
          is_intern: number;
          role_family: RoleFamily;
          seniority: Seniority;
          season: Season | null;
          degree: Degree | null;
          score: number;
          reason: string;
          model: string;
        }>;
        for (const row of rows) {
          found.set(row.cache_key, {
            cacheKey: row.cache_key,
            title: row.title,
            isIntern: row.is_intern === 1,
            roleFamily: row.role_family,
            seniority: row.seniority,
            season: row.season ?? "unspecified",
            degree: row.degree ?? "any",
            score: row.score,
            reason: row.reason,
            model: row.model,
          });
        }
      }
      return found;
    },
    async putClassifications(rows: Classification[]) {
      const stmt = db.prepare(
        `INSERT INTO classifications (
          cache_key, title, is_intern, role_family, seniority, season, degree, score, reason, model, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          title = excluded.title,
          is_intern = excluded.is_intern,
          role_family = excluded.role_family,
          seniority = excluded.seniority,
          season = excluded.season,
          degree = excluded.degree,
          score = excluded.score,
          reason = excluded.reason,
          model = excluded.model`,
      );
      const now = new Date().toISOString();
      for (const row of rows) {
        stmt.run(
          row.cacheKey,
          row.title,
          row.isIntern ? 1 : 0,
          row.roleFamily,
          row.seniority,
          row.season,
          row.degree,
          row.score,
          row.reason,
          row.model,
          now,
        );
      }
    },
    async getLocations(cacheKeys) {
      const found = new Map<string, LocationVerdict>();
      for (let i = 0; i < cacheKeys.length; i += 200) {
        const chunk = cacheKeys.slice(i, i + 200);
        const marks = chunk.map(() => "?").join(", ");
        const rows = db.prepare(`SELECT * FROM locations WHERE cache_key IN (${marks})`).all(...chunk) as Array<{
          cache_key: string;
          location: string;
          us: number | null;
          model: string;
        }>;
        for (const row of rows) {
          found.set(row.cache_key, {
            cacheKey: row.cache_key,
            location: row.location,
            us: row.us === null ? null : row.us === 1,
            model: row.model,
          });
        }
      }
      return found;
    },
    async putLocations(rows: LocationVerdict[]) {
      const stmt = db.prepare(
        `INSERT INTO locations (cache_key, location, us, model, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET location = excluded.location, us = excluded.us, model = excluded.model`,
      );
      const now = new Date().toISOString();
      for (const row of rows) stmt.run(row.cacheKey, row.location, row.us === null ? null : row.us ? 1 : 0, row.model, now);
    },
    async listUnalertedMatches({ sinceHours, limit }) {
      const since = new Date(Date.now() - sinceHours * 60 * 60 * 1000).toISOString();
      const rows = db
        .prepare(
          `SELECT * FROM jobs
           WHERE alerted_at IS NULL
             AND first_seen_at >= ?
             AND match = 1
           ORDER BY score DESC, first_seen_at DESC
           LIMIT ?`,
        )
        .all(since, limit) as JobRow[];
      return rows.map(mapJob);
    },
    async listRecentAlerts(days) {
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
      const rows = db
        .prepare("SELECT id, company, title, target_id FROM jobs WHERE match = 1 AND alerted_at >= ?")
        .all(since) as { id: string; company: string; title: string; target_id: string | null }[];
      return rows.map((row) => ({ id: row.id, company: row.company, title: row.title, targetId: row.target_id }));
    },
    async markAlerted(ids) {
      if (ids.length === 0) return;
      const now = new Date().toISOString();
      const stmt = db.prepare("UPDATE jobs SET alerted_at = ? WHERE id = ?");
      for (const id of ids) stmt.run(now, id);
    },
    async findJobIds(urls) {
      const found = new Map<string, string>();
      for (const url of urls) {
        let canonical: string;
        try {
          canonical = canonicalJobUrl(url);
        } catch {
          continue;
        }
        const posting = postingKey(canonical);
        const row =
          (getJobByUrl.get(canonical) as JobRow | undefined) ??
          (posting ? (getJobByPosting.get(posting) as JobRow | undefined) : undefined);
        if (row) found.set(url, row.id);
      }
      return found;
    },
    async addManualJobs(inputs: ManualJobInput[]) {
      const ids = await this.findJobIds(inputs.map((input) => input.url));
      const now = new Date().toISOString();
      const insert = db.prepare(
        `INSERT OR IGNORE INTO jobs (
          id, canonical_url, title, company, location, ats, target_id, external_id, posted_at,
          first_seen_at, last_seen_at, source_urls, title_key, alerted_at, posting_key, role_key
        ) VALUES (?, ?, ?, ?, NULL, 'manual', NULL, NULL, NULL, ?, ?, '[]', ?, ?, ?, ?)`,
      );
      for (const input of inputs) {
        if (ids.has(input.url)) continue;
        const canonical = canonicalJobUrl(input.url);
        const id = manualJobId(canonical);
        insert.run(id, canonical, input.title.trim(), input.company.trim(), now, now, titleCacheKey(input.title), now, postingKey(canonical), roleKey(input.company, input.title));
        ids.set(input.url, id);
      }
      return ids;
    },
    async putApplications(rows) {
      const now = new Date().toISOString();
      const upsert = db.prepare(
        `INSERT INTO applications (job_id, status, referral, notes, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
           status = excluded.status, referral = excluded.referral, notes = excluded.notes, updated_at = excluded.updated_at`,
      );
      for (const row of rows) {
        if (!APPLICATION_STATUSES.includes(row.status) || !REFERRALS.includes(row.referral)) throw new Error("invalid application");
        upsert.run(row.jobId, row.status, row.referral, row.notes.slice(0, 2000), now);
      }
    },
    async listApplications() {
      const rows = db
        .prepare(
          `SELECT a.job_id, a.status, a.referral, a.notes, a.updated_at, j.title, j.company, j.canonical_url,
             j.location, j.posted_at, j.first_seen_at
           FROM applications a
           JOIN jobs j ON j.id = a.job_id
           ORDER BY a.updated_at DESC`,
        )
        .all() as Array<{
        job_id: string;
        status: ApplicationStatus;
        referral: Referral;
        notes: string;
        updated_at: string;
        title: string;
        company: string;
        canonical_url: string;
        location: string | null;
        posted_at: string | null;
        first_seen_at: string;
      }>;
      return rows.map((row) => ({
        jobId: row.job_id,
        status: row.status,
        referral: row.referral,
        notes: row.notes,
        updatedAt: row.updated_at,
        title: row.title,
        company: row.company,
        canonicalUrl: row.canonical_url,
        location: row.location,
        postedAt: row.posted_at,
        firstSeenAt: row.first_seen_at,
      }));
    },
    async upsertApplication(input: ApplicationInput) {
      const job = getJobStmt.get(input.jobId) as JobRow | undefined;
      if (!job) throw new Error("unknown job");
      const status = input.status ?? "saved";
      if (!APPLICATION_STATUSES.includes(status)) throw new Error("invalid application status");
      const notes = (input.notes ?? "").slice(0, 2000);
      if (input.referral && !REFERRALS.includes(input.referral)) throw new Error("invalid referral");
      const existing = db.prepare("SELECT notes, status, referral FROM applications WHERE job_id = ?").get(input.jobId) as
        | { notes: string; status: ApplicationStatus; referral: Referral }
        | undefined;
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO applications (job_id, status, referral, notes, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
           status = excluded.status,
           referral = excluded.referral,
           notes = excluded.notes,
           updated_at = excluded.updated_at`,
      ).run(
        input.jobId,
        input.status ?? existing?.status ?? status,
        input.referral ?? existing?.referral ?? "none",
        input.notes === undefined ? existing?.notes ?? "" : notes,
        now,
      );
      const saved = (await this.listApplications()).find((item) => item.jobId === input.jobId);
      if (!saved) throw new Error("application was not saved");
      return saved;
    },
    async deleteApplication(jobId) {
      db.prepare("DELETE FROM applications WHERE job_id = ?").run(jobId);
    },
    async recordRun(run: PollRun) {
      db.prepare(
        `INSERT INTO poll_runs (target_id, started_at, finished_at, jobs_seen, jobs_new, error)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(run.targetId, run.startedAt, run.finishedAt, run.jobsSeen, run.jobsNew, run.error);
    },
    async pruneRuns(olderThanDays) {
      const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString();
      db.prepare("DELETE FROM poll_runs WHERE started_at < ?").run(cutoff);
    },
    async pruneJobs(olderThanDays) {
      const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString();
      const result = db
        .prepare("DELETE FROM jobs WHERE last_seen_at < ? AND id NOT IN (SELECT job_id FROM applications)")
        .run(cutoff);
      return Number(result.changes);
    },
    async listMatchSources(since: string) {
      const rows = db
        .prepare("SELECT first_seen_at, source_urls FROM jobs WHERE match = 1 AND first_seen_at >= ?")
        .all(since) as Array<{ first_seen_at: string; source_urls: string }>;
      return rows.map((row) => ({ firstSeenAt: row.first_seen_at, sources: readSources(row.source_urls) }));
    },
    async stats(): Promise<Stats> {
      const targets = db.prepare("SELECT COUNT(*) AS n, SUM(enabled) AS enabled FROM targets").get() as { n: number; enabled: number | null };
      const jobs = db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number };
      const matches = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE match = 1").get() as { n: number };
      const apps = db.prepare("SELECT COUNT(*) AS n FROM applications").get() as { n: number };
      const recentRuns = db
        .prepare(
          `SELECT target_id, started_at, finished_at, jobs_seen, jobs_new, error
           FROM poll_runs ORDER BY id DESC LIMIT 8`,
        )
        .all() as Array<{
        target_id: string;
        started_at: string;
        finished_at: string;
        jobs_seen: number;
        jobs_new: number;
        error: string | null;
      }>;
      return {
        targets: targets.n,
        targetsEnabled: targets.enabled ?? 0,
        jobs: jobs.n,
        matches: matches.n,
        applications: apps.n,
        recentRuns: recentRuns.map((row) => ({
          targetId: row.target_id,
          startedAt: row.started_at,
          finishedAt: row.finished_at,
          jobsSeen: row.jobs_seen,
          jobsNew: row.jobs_new,
          error: row.error,
        })),
      };
    },
  };
}

let singleton: Store | null = null;

export function getSqliteStore(): Store {
  if (!singleton) singleton = createSqliteStore();
  return singleton;
}
