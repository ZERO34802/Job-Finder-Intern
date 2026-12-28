import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { canonicalJobUrl, dedupeKey, manualJobId, postingKey, postingSystem, roleKey, titleCacheKey } from "./canonicalize";
import { normalizeTarget } from "./targets";
import type {
  Application,
  ApplicationInput,
  ApplicationStatus,
  Ats,
  Classification,
  Job,
  JobEvaluation,
  JobDraft,
  JobFilter,
  JobSource,
  LocationVerdict,
  ManualJobInput,
  PollRun,
  Referral,
  SourceUrl,
  Stats,
  Store,
  Target,
  TargetInput,
} from "./types";
import { APPLICATION_STATUSES, REFERRALS } from "./types";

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
  source_urls: SourceUrl[] | string;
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
  posting_key: string | null;
  role_key: string | null;
  alerted_at: string | null;
};

const LOOKUP_COLUMNS = "id, canonical_url, ats, target_id, location, posted_at, posting_key, role_key";
type JobLookup = Pick<JobRow, "id" | "canonical_url" | "ats" | "target_id" | "location" | "posted_at" | "posting_key" | "role_key">;

function fail(error: { message: string } | null): void {
  if (error) throw new Error(error.message);
}

function readSources(value: SourceUrl[] | string | null): SourceUrl[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value) as SourceUrl[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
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

function mapTarget(row: Record<string, unknown>): Target {
  return {
    id: row.id as string,
    company: row.company as string,
    ats: row.ats as Ats,
    boardToken: (row.board_token as string | null) ?? null,
    workdayHost: (row.workday_host as string | null) ?? null,
    workdayTenant: (row.workday_tenant as string | null) ?? null,
    workdaySite: (row.workday_site as string | null) ?? null,
    enabled: row.enabled === 1,
    intervalMinutes: row.interval_minutes as number,
    lastPolledAt: (row.last_polled_at as string | null) ?? null,
    lastStatus: (row.last_status as string | null) ?? null,
    lastError: (row.last_error as string | null) ?? null,
    lastOkAt: (row.last_ok_at as string | null) ?? null,
    createdAt: row.created_at as string,
  };
}

// Values for .in() filters travel in the URL, and requests past about 16 KB fail
// ("fetch failed" or 400). Long titles hit that at 200 keys, so lookups are batched
// by encoded length as well as count.
function keyChunks(values: string[], maxChars = 6000, maxItems = 200): string[][] {
  const out: string[][] = [];
  let batch: string[] = [];
  let size = 0;
  for (const value of values) {
    const cost = encodeURIComponent(value).length + 3;
    if (batch.length > 0 && (size + cost > maxChars || batch.length >= maxItems)) {
      out.push(batch);
      batch = [];
      size = 0;
    }
    batch.push(value);
    size += cost;
  }
  if (batch.length > 0) out.push(batch);
  return out;
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function mergeSources(prev: SourceUrl[], next: SourceUrl): SourceUrl[] {
  if (prev.some((item) => item.url === next.url)) return prev;
  return [...prev, next];
}

function safeQuery(q: string): string {
  return q.replace(/[^a-zA-Z0-9 .+#&-]/g, " ").trim();
}

export function createSupabaseStore(): Store {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required when STORE=supabase");
  const db: SupabaseClient = createClient(url, key, { auth: { persistSession: false } });

  async function jobById(id: string): Promise<JobRow | null> {
    const { data, error } = await db.from("jobs").select("*").eq("id", id).maybeSingle();
    fail(error);
    return data as JobRow | null;
  }

  return {
    // Supabase returns at most 1000 rows per request, so targets are read in pages.
    async listTargets() {
      const rows: Record<string, unknown>[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await db.from("targets").select("*").order("id").range(from, from + 999);
        fail(error);
        rows.push(...(data ?? []));
        if (!data || data.length < 1000) break;
      }
      return rows.map(mapTarget).sort((a, b) => a.company.localeCompare(b.company));
    },
    async getTarget(id) {
      const { data, error } = await db.from("targets").select("*").eq("id", id).maybeSingle();
      fail(error);
      return data ? mapTarget(data) : null;
    },
    async upsertTarget(input: TargetInput) {
      const id = normalizeTarget(input).id;
      const existing = await this.getTarget(id);
      const target = normalizeTarget(input, existing);
      const { error } = await db.from("targets").upsert({
        id: target.id,
        company: target.company,
        ats: target.ats,
        board_token: target.boardToken,
        workday_host: target.workdayHost,
        workday_tenant: target.workdayTenant,
        workday_site: target.workdaySite,
        enabled: target.enabled ? 1 : 0,
        interval_minutes: target.intervalMinutes,
        last_polled_at: target.lastPolledAt,
        last_status: target.lastStatus,
        last_error: target.lastError,
        created_at: target.createdAt,
      });
      fail(error);
      const saved = await this.getTarget(target.id);
      if (!saved) throw new Error("target was not saved");
      return saved;
    },
    async setTargetEnabled(id, enabled) {
      const { error, count } = await db.from("targets").update({ enabled: enabled ? 1 : 0 }, { count: "exact" }).eq("id", id);
      fail(error);
      if (!count) throw new Error("unknown target");
    },
    async deleteTarget(id) {
      const { error } = await db.from("targets").delete().eq("id", id);
      fail(error);
    },
    async addTargets(inputs: TargetInput[]) {
      const rows = new Map<string, Record<string, unknown>>();
      for (const input of inputs) {
        let target: Target;
        try {
          target = normalizeTarget(input);
        } catch {
          continue;
        }
        rows.set(target.id, {
          id: target.id,
          company: target.company,
          ats: target.ats,
          board_token: target.boardToken,
          workday_host: target.workdayHost,
          workday_tenant: target.workdayTenant,
          workday_site: target.workdaySite,
          enabled: target.enabled ? 1 : 0,
          interval_minutes: target.intervalMinutes,
          created_at: target.createdAt,
        });
      }
      const existing = new Set<string>();
      for (const chunk of keyChunks([...rows.keys()])) {
        const { data, error } = await db.from("targets").select("id").in("id", chunk);
        fail(error);
        for (const row of data ?? []) existing.add(row.id as string);
      }
      const fresh = [...rows.values()].filter((row) => !existing.has(row.id as string));
      for (const chunk of chunks(fresh, 500)) {
        const { error } = await db.from("targets").upsert(chunk, { onConflict: "id", ignoreDuplicates: true });
        fail(error);
      }
      return fresh.length;
    },
    async touchTarget(id, status, errorMessage, intervalMinutes) {
      const now = new Date().toISOString();
      const { error } = await db
        .from("targets")
        .update({
          last_polled_at: now,
          last_status: status,
          last_error: errorMessage,
          ...(status === "ok" ? { last_ok_at: now } : {}),
          ...(intervalMinutes ? { interval_minutes: intervalMinutes } : {}),
        })
        .eq("id", id);
      fail(error);
    },
    async upsertJobs(jobs: JobDraft[]) {
      const now = new Date().toISOString();
      type Entry = { id: string; canonical: string; posting: string | null; role: string; draft: JobDraft; sources: SourceUrl[]; adopts?: boolean };
      const entries = new Map<string, Entry>();
      const entryByUrl = new Map<string, Entry>();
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
        const same = entries.get(id) ?? entryByUrl.get(canonical);
        if (same) {
          same.sources = mergeSources(same.sources, source);
          continue;
        }
        const entry = { id, canonical, posting: postingKey(canonical), role: roleKey(draft.company, draft.title), draft, sources: [source] };
        entries.set(id, entry);
        entryByUrl.set(canonical, entry);
      }
      if (entries.size === 0) return { insertedIds: [] };

      // Most jobs a poll sees are already stored and unchanged, and every lookup counts
      // against the free tier's egress. So lookups read only the matching columns, each
      // key is asked for only while the job is still unmatched, and source lists are
      // read only for the few rows that may gain a source.
      const lookup = async (column: string, values: string[]) => {
        const rows: JobLookup[] = [];
        for (const chunk of keyChunks([...new Set(values)])) {
          const { data, error } = await db.from("jobs").select(LOOKUP_COLUMNS).in(column, chunk);
          fail(error);
          rows.push(...((data ?? []) as unknown as JobLookup[]));
        }
        return rows;
      };
      const all = [...entries.values()];
      const byId = new Map((await lookup("id", [...entries.keys()])).map((row) => [row.id, row]));
      let open = all.filter((entry) => !byId.has(entry.id));
      const byUrl = new Map((await lookup("canonical_url", open.map((entry) => entry.canonical))).map((row) => [row.canonical_url, row]));
      open = open.filter((entry) => !byUrl.has(entry.canonical));
      const byPosting = new Map<string, JobLookup>();
      for (const row of await lookup("posting_key", open.flatMap((entry) => (entry.posting ? [entry.posting] : [])))) {
        if (row.posting_key) byPosting.set(row.posting_key, row);
      }
      open = open.filter((entry) => !entry.posting || !byPosting.has(entry.posting));
      const byRole = new Map<string, JobLookup[]>();
      for (const row of await lookup("role_key", open.filter((entry) => entry.draft.looseMatch || entry.posting).map((entry) => entry.role))) {
        if (row.role_key) byRole.set(row.role_key, [...(byRole.get(row.role_key) ?? []), row]);
      }
      // Same company and title, anywhere: one job, unless both carry different posting ids
      // from the same system (a big company posts one title many times, once per city or
      // team). Ids from two systems (a list's Workday link, the company's Eightfold site)
      // can't be compared, so those join. A board takes over a list's job for its title
      // once, so the board's other postings of that title stay their own jobs.
      const otherSystem = (row: JobLookup, posting: string | null) =>
        !posting || !row.posting_key || postingSystem(row.posting_key) !== postingSystem(posting);
      const roleMatch = ({ role, posting, draft }: Entry) =>
        draft.looseMatch
          ? byRole.get(role)?.find((row) => otherSystem(row, posting))
          : posting
            ? byRole.get(role)?.find((row) => row.target_id?.startsWith("list:") && otherSystem(row, posting))
            : undefined;

      const inserts: Record<string, unknown>[] = [];
      const matched = new Map<string, { row: JobLookup; entries: Entry[] }>();
      for (const entry of all) {
        const { id, canonical, posting, role, draft, sources } = entry;
        const prev =
          (matched.has(id) ? matched.get(id)!.row : undefined) ??
          byId.get(id) ??
          byUrl.get(canonical) ??
          (posting ? byPosting.get(posting) : undefined) ??
          roleMatch(entry);
        if (prev && !draft.looseMatch && prev.target_id?.startsWith("list:")) {
          entry.adopts = true;
          prev.target_id = draft.targetId;
          if (posting) prev.posting_key = posting;
        }
        if (!prev) {
          inserts.push({
            id,
            canonical_url: canonical,
            title: draft.title.trim(),
            company: draft.company.trim(),
            location: draft.location,
            ats: draft.ats,
            target_id: draft.targetId,
            external_id: draft.externalId,
            posted_at: draft.postedAt,
            first_seen_at: now,
            last_seen_at: now,
            source_urls: sources,
            title_key: titleCacheKey(draft.title),
            alerted_at: draft.quiet ? now : null,
            posting_key: posting,
            role_key: role,
          });
          if (posting) byPosting.set(posting, inserts[inserts.length - 1] as unknown as JobLookup);
          byRole.set(role, [...(byRole.get(role) ?? []), inserts[inserts.length - 1] as unknown as JobLookup]);
          continue;
        }
        const group = matched.get(prev.id) ?? { row: prev, entries: [] };
        group.entries.push(entry);
        matched.set(prev.id, group);
      }

      // A stored board job always lists its own URL as a source, so its source list is
      // read only when a hand-added job is matched or another URL may need adding.
      const insertById = new Map(inserts.map((row) => [row.id as string, row]));
      const needSources = [...matched.values()]
        .filter(({ row, entries: group }) => !insertById.has(row.id) && (row.ats === "manual" || group.some((e) => e.sources.some((s) => s.url !== row.canonical_url))))
        .map(({ row }) => row.id);
      const storedSources = new Map<string, SourceUrl[]>();
      for (const chunk of keyChunks(needSources)) {
        const { data, error } = await db.from("jobs").select("id, source_urls").in("id", chunk);
        fail(error);
        for (const row of (data ?? []) as Pick<JobRow, "id" | "source_urls">[]) storedSources.set(row.id, readSources(row.source_urls));
      }

      const seenOnly: string[] = [];
      const changed: { id: string; fields: Record<string, unknown> }[] = [];
      for (const { row, entries: group } of matched.values()) {
        const insert = insertById.get(row.id);
        const state = { ...row };
        const fields: Record<string, unknown> = {};
        let sources = insert ? (insert.source_urls as SourceUrl[]) : storedSources.get(row.id);
        for (const { draft, posting, role, sources: added, adopts } of group) {
          // A hand-added job takes the board's details the first time a board lists it.
          if (state.ats === "manual") {
            Object.assign(fields, {
              title: draft.title.trim(),
              company: draft.company.trim(),
              title_key: titleCacheKey(draft.title),
              ats: draft.ats,
              target_id: draft.targetId,
              external_id: draft.externalId,
              posted_at: state.posted_at ?? draft.postedAt,
              classify_model: null,
            });
            state.ats = draft.ats;
          }
          // A job first found on a list belongs to the board that lists it too.
          if (adopts) Object.assign(fields, { ats: draft.ats, target_id: draft.targetId, external_id: draft.externalId, ...(posting ? { posting_key: posting } : {}) });
          if (state.location === null && draft.location !== null) state.location = fields.location = draft.location;
          if (state.posting_key === null && posting !== null) state.posting_key = fields.posting_key = posting;
          if (state.role_key === null) state.role_key = fields.role_key = role;
          if (sources) {
            const merged = added.reduce(mergeSources, sources);
            if (merged !== sources) sources = fields.source_urls = merged;
          }
        }
        if (insert) Object.assign(insert, fields);
        else if (Object.keys(fields).length > 0) changed.push({ id: row.id, fields: { ...fields, last_seen_at: now } });
        else seenOnly.push(row.id);
      }

      for (const chunk of chunks(inserts, 500)) {
        const { error } = await db.from("jobs").insert(chunk);
        fail(error);
      }
      // Sorted so concurrent runs lock rows in the same order.
      for (const chunk of keyChunks(seenOnly.sort())) {
        const { error } = await db.from("jobs").update({ last_seen_at: now }).in("id", chunk);
        fail(error);
      }
      for (const { id, fields } of changed) {
        const { error } = await db.from("jobs").update(fields).eq("id", id);
        fail(error);
      }
      return { insertedIds: inserts.map((row) => row.id as string) };
    },
    async listJobs(filter: JobFilter) {
      let query = db.from("jobs").select("*");
      if (filter.matchOnly) query = query.eq("match", 1);
      if (filter.family) query = query.eq("role_family", filter.family);
      const q = safeQuery(filter.q ?? "");
      if (q) query = query.or(`title.ilike.%${q}%,company.ilike.%${q}%`);
      const limit = Math.min(500, Math.max(1, filter.limit ?? 100));
      const sorted =
        filter.order === "newest"
          ? query.order("first_seen_at", { ascending: false })
          : query.order("score", { ascending: false, nullsFirst: false });
      const { data, error } = await sorted.limit(limit);
      fail(error);
      return ((data ?? []) as JobRow[]).map(mapJob);
    },
    async jobsNeedingEvaluation({ limit, upgradeRules }) {
      const { data, error } = await db
        .from("jobs")
        .select("*")
        .or(upgradeRules ? "classify_model.is.null,classify_model.eq.rules" : "classify_model.is.null")
        .order("classify_model", { ascending: true, nullsFirst: true })
        .order("first_seen_at", { ascending: false })
        .limit(limit);
      fail(error);
      return ((data ?? []) as JobRow[]).map(mapJob);
    },
    // Jobs that share a title and US verdict get identical fields, so they are
    // written together with one update per distinct verdict.
    async saveEvaluations(rows: JobEvaluation[]) {
      const groups = new Map<string, { fields: Record<string, unknown>; ids: string[] }>();
      for (const row of rows) {
        const fields = {
          is_intern: row.isIntern ? 1 : 0,
          role_family: row.roleFamily,
          seniority: row.seniority,
          season: row.season,
          degree: row.degree,
          us: row.us === null ? null : row.us ? 1 : 0,
          match: row.match ? 1 : 0,
          score: row.score,
          classify_reason: row.reason,
          classify_model: row.model,
        };
        const key = JSON.stringify(fields);
        const group = groups.get(key) ?? { fields, ids: [] as string[] };
        group.ids.push(row.id);
        groups.set(key, group);
      }
      for (const { fields, ids } of groups.values()) {
        for (const chunk of keyChunks(ids)) {
          const { error } = await db.from("jobs").update(fields).in("id", chunk);
          fail(error);
        }
      }
    },
    async getClassifications(cacheKeys) {
      const found = new Map<string, Classification>();
      for (const chunk of keyChunks(cacheKeys)) {
        const { data, error } = await db.from("classifications").select("*").in("cache_key", chunk);
        fail(error);
        for (const row of data ?? []) {
          found.set(row.cache_key as string, {
            cacheKey: row.cache_key as string,
            title: row.title as string,
            isIntern: row.is_intern === 1,
            roleFamily: row.role_family as Classification["roleFamily"],
            seniority: row.seniority as Classification["seniority"],
            season: (row.season as Classification["season"] | null) ?? "unspecified",
            degree: (row.degree as Classification["degree"] | null) ?? "any",
            score: row.score as number,
            reason: row.reason as string,
            model: row.model as string,
          });
        }
      }
      return found;
    },
    async putClassifications(rows) {
      const now = new Date().toISOString();
      for (const chunk of chunks(rows, 500)) {
        const { error } = await db.from("classifications").upsert(
          chunk.map((row) => ({
            cache_key: row.cacheKey,
            title: row.title,
            is_intern: row.isIntern ? 1 : 0,
            role_family: row.roleFamily,
            seniority: row.seniority,
            season: row.season,
            degree: row.degree,
            score: row.score,
            reason: row.reason,
            model: row.model,
            created_at: now,
          })),
        );
        fail(error);
      }
    },
    async getLocations(cacheKeys) {
      const found = new Map<string, LocationVerdict>();
      for (const chunk of keyChunks(cacheKeys)) {
        const { data, error } = await db.from("locations").select("*").in("cache_key", chunk);
        fail(error);
        for (const row of data ?? []) {
          found.set(row.cache_key as string, {
            cacheKey: row.cache_key as string,
            location: row.location as string,
            us: row.us === null ? null : row.us === 1,
            model: row.model as string,
          });
        }
      }
      return found;
    },
    async putLocations(rows: LocationVerdict[]) {
      const now = new Date().toISOString();
      for (const chunk of chunks(rows, 500)) {
        const { error } = await db.from("locations").upsert(
          chunk.map((row) => ({
            cache_key: row.cacheKey,
            location: row.location,
            us: row.us === null ? null : row.us ? 1 : 0,
            model: row.model,
            created_at: now,
          })),
        );
        fail(error);
      }
    },
    async listUnalertedMatches({ sinceHours, limit }) {
      const since = new Date(Date.now() - sinceHours * 60 * 60 * 1000).toISOString();
      const { data, error } = await db
        .from("jobs")
        .select("*")
        .is("alerted_at", null)
        .gte("first_seen_at", since)
        .eq("match", 1)
        .order("score", { ascending: false })
        .limit(limit);
      fail(error);
      return ((data ?? []) as JobRow[]).map(mapJob);
    },
    async listRecentAlerts(days) {
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
      const rows: { id: string; company: string; title: string; target_id: string | null }[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await db
          .from("jobs")
          .select("id, company, title, target_id")
          .eq("match", 1)
          .gte("alerted_at", since)
          .order("id")
          .range(from, from + 999);
        fail(error);
        rows.push(...(data ?? []));
        if ((data ?? []).length < 1000) break;
      }
      return rows.map((row) => ({ id: row.id, company: row.company, title: row.title, targetId: row.target_id }));
    },
    async markAlerted(ids) {
      if (ids.length === 0) return;
      const { error } = await db.from("jobs").update({ alerted_at: new Date().toISOString() }).in("id", ids);
      fail(error);
    },
    async findJobIds(urls) {
      const byCanonical = new Map<string, string[]>();
      for (const url of urls) {
        try {
          const canonical = canonicalJobUrl(url);
          byCanonical.set(canonical, [...(byCanonical.get(canonical) ?? []), url]);
        } catch {
          // not a URL; nothing to match
        }
      }
      const idByUrl = new Map<string, string>();
      const idByPosting = new Map<string, string>();
      for (const chunk of keyChunks([...byCanonical.keys()])) {
        const { data, error } = await db.from("jobs").select("id, canonical_url").in("canonical_url", chunk);
        fail(error);
        for (const row of (data ?? []) as Array<{ id: string; canonical_url: string }>) idByUrl.set(row.canonical_url, row.id);
      }
      const postings = [...new Set([...byCanonical.keys()].map(postingKey).filter((key): key is string => !!key))];
      for (const chunk of keyChunks(postings)) {
        const { data, error } = await db.from("jobs").select("id, posting_key").in("posting_key", chunk);
        fail(error);
        for (const row of (data ?? []) as Array<{ id: string; posting_key: string }>) {
          if (!idByPosting.has(row.posting_key)) idByPosting.set(row.posting_key, row.id);
        }
      }
      const found = new Map<string, string>();
      for (const [canonical, given] of byCanonical) {
        const posting = postingKey(canonical);
        const id = idByUrl.get(canonical) ?? (posting ? idByPosting.get(posting) : undefined);
        if (id) for (const url of given) found.set(url, id);
      }
      return found;
    },
    async addManualJobs(inputs: ManualJobInput[]) {
      const ids = await this.findJobIds(inputs.map((input) => input.url));
      const now = new Date().toISOString();
      const fresh = new Map<string, Record<string, unknown>>();
      for (const input of inputs) {
        if (ids.has(input.url)) continue;
        const canonical = canonicalJobUrl(input.url);
        const id = manualJobId(canonical);
        ids.set(input.url, id);
        fresh.set(id, {
          id,
          canonical_url: canonical,
          title: input.title.trim(),
          company: input.company.trim(),
          location: null,
          ats: "manual",
          target_id: null,
          external_id: null,
          posted_at: null,
          first_seen_at: now,
          last_seen_at: now,
          source_urls: [],
          title_key: titleCacheKey(input.title),
          alerted_at: now,
          posting_key: postingKey(canonical),
          role_key: roleKey(input.company, input.title),
        });
      }
      for (const chunk of chunks([...fresh.values()], 200)) {
        const { error } = await db.from("jobs").upsert(chunk, { onConflict: "id", ignoreDuplicates: true });
        fail(error);
      }
      return ids;
    },
    async putApplications(rows) {
      const now = new Date().toISOString();
      for (const row of rows) {
        if (!APPLICATION_STATUSES.includes(row.status) || !REFERRALS.includes(row.referral)) throw new Error("invalid application");
      }
      const records = rows.map((row) => ({
        job_id: row.jobId,
        status: row.status,
        referral: row.referral,
        notes: row.notes.slice(0, 2000),
        updated_at: now,
      }));
      for (const chunk of chunks(records, 200)) {
        const { error } = await db.from("applications").upsert(chunk, { onConflict: "job_id" });
        fail(error);
      }
    },
    async listApplications() {
      const { data, error } = await db
        .from("applications")
        .select("job_id, status, referral, notes, updated_at, jobs(title, company, canonical_url, location, posted_at, first_seen_at)")
        .order("updated_at", { ascending: false });
      fail(error);
      type JobPart = {
        title: string;
        company: string;
        canonical_url: string;
        location: string | null;
        posted_at: string | null;
        first_seen_at: string;
      };
      return ((data ?? []) as unknown as Array<{
        job_id: string;
        status: ApplicationStatus;
        referral: Referral;
        notes: string;
        updated_at: string;
        jobs: JobPart | JobPart[] | null;
      }>).flatMap((row) => {
        const job = Array.isArray(row.jobs) ? row.jobs[0] : row.jobs;
        if (!job) return [];
        return [{
          jobId: row.job_id,
          status: row.status,
          referral: row.referral,
          notes: row.notes,
          updatedAt: row.updated_at,
          title: job.title,
          company: job.company,
          canonicalUrl: job.canonical_url,
          location: job.location,
          postedAt: job.posted_at,
          firstSeenAt: job.first_seen_at,
        }];
      });
    },
    async upsertApplication(input: ApplicationInput) {
      const job = await jobById(input.jobId);
      if (!job) throw new Error("unknown job");
      const status = input.status ?? "saved";
      if (!APPLICATION_STATUSES.includes(status)) throw new Error("invalid application status");
      if (input.referral && !REFERRALS.includes(input.referral)) throw new Error("invalid referral");
      const existing = (await this.listApplications()).find((item) => item.jobId === input.jobId);
      const { error } = await db.from("applications").upsert({
        job_id: input.jobId,
        status: input.status ?? existing?.status ?? status,
        referral: input.referral ?? existing?.referral ?? "none",
        notes: input.notes === undefined ? existing?.notes ?? "" : input.notes.slice(0, 2000),
        updated_at: new Date().toISOString(),
      });
      fail(error);
      const saved = (await this.listApplications()).find((item) => item.jobId === input.jobId);
      if (!saved) throw new Error("application was not saved");
      return saved;
    },
    async deleteApplication(jobId) {
      const { error } = await db.from("applications").delete().eq("job_id", jobId);
      fail(error);
    },
    async recordRun(run: PollRun) {
      const { error } = await db.from("poll_runs").insert({
        target_id: run.targetId,
        started_at: run.startedAt,
        finished_at: run.finishedAt,
        jobs_seen: run.jobsSeen,
        jobs_new: run.jobsNew,
        error: run.error,
      });
      fail(error);
    },
    async pruneRuns(olderThanDays) {
      const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString();
      const { error } = await db.from("poll_runs").delete().lt("started_at", cutoff);
      fail(error);
    },
    async pruneJobs(olderThanDays) {
      const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString();
      const tracked = await db.from("applications").select("job_id");
      fail(tracked.error);
      const keep = new Set(((tracked.data ?? []) as Array<{ job_id: string }>).map((row) => row.job_id));
      // Old ids are read first and deleted in batches; one "not in" list of every tracked
      // job would outgrow the URL length limit as applications pile up.
      const old: string[] = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await db.from("jobs").select("id").lt("last_seen_at", cutoff).order("id").range(from, from + 999);
        fail(error);
        old.push(...((data ?? []) as Array<{ id: string }>).map((row) => row.id));
        if ((data ?? []).length < 1000) break;
      }
      let deleted = 0;
      for (const chunk of keyChunks(old.filter((id) => !keep.has(id)))) {
        const { error, count } = await db.from("jobs").delete({ count: "exact" }).in("id", chunk);
        fail(error);
        deleted += count ?? 0;
      }
      return deleted;
    },
    async listMatchSources(since: string) {
      const out: Array<{ firstSeenAt: string; sources: SourceUrl[] }> = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await db
          .from("jobs")
          .select("id, first_seen_at, source_urls")
          .eq("match", 1)
          .gte("first_seen_at", since)
          .order("id")
          .range(from, from + 999);
        fail(error);
        const rows = (data ?? []) as Array<{ first_seen_at: string; source_urls: SourceUrl[] | string }>;
        for (const row of rows) out.push({ firstSeenAt: row.first_seen_at, sources: readSources(row.source_urls) });
        if (rows.length < 1000) break;
      }
      return out;
    },
    async stats(): Promise<Stats> {
      const targets = await db.from("targets").select("*", { count: "exact", head: true });
      const enabled = await db.from("targets").select("*", { count: "exact", head: true }).eq("enabled", 1);
      const jobs = await db.from("jobs").select("*", { count: "exact", head: true });
      const matches = await db.from("jobs").select("*", { count: "exact", head: true }).eq("match", 1);
      const apps = await db.from("applications").select("*", { count: "exact", head: true });
      const runs = await db.from("poll_runs").select("*").order("started_at", { ascending: false }).limit(8);
      fail(targets.error);
      fail(enabled.error);
      fail(jobs.error);
      fail(matches.error);
      fail(apps.error);
      fail(runs.error);
      return {
        targets: targets.count ?? 0,
        targetsEnabled: enabled.count ?? 0,
        jobs: jobs.count ?? 0,
        matches: matches.count ?? 0,
        applications: apps.count ?? 0,
        recentRuns: ((runs.data ?? []) as Array<Record<string, string | number | null>>).map((row) => ({
          targetId: String(row.target_id),
          startedAt: String(row.started_at),
          finishedAt: String(row.finished_at),
          jobsSeen: Number(row.jobs_seen),
          jobsNew: Number(row.jobs_new),
          error: (row.error as string | null) ?? null,
        })),
      };
    },
  };
}

let singleton: Store | null = null;

export function getSupabaseStore(): Store {
  if (!singleton) singleton = createSupabaseStore();
  return singleton;
}
