import type { Ats, JobDraft, Target, TargetInput } from "./types";
import { parseCsv } from "./csv";
import { fetchJson, fetchText, SourceError } from "./http";
import { jitteredMs, sleep } from "./jitter";
import { isCandidateTitle } from "./classify";

export type RemoteJob = {
  externalId: string;
  title: string;
  url: string;
  location: string | null;
  postedAt: string | null;
  company?: string;
};

type GreenhouseJob = {
  id?: number;
  title?: string;
  absolute_url?: string;
  updated_at?: string;
  first_published?: string;
  company_name?: string;
  location?: { name?: string };
};

export async function fetchGreenhouse(token: string): Promise<RemoteJob[]> {
  const data = await fetchJson<{ jobs?: GreenhouseJob[] }>(
    `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(token)}/jobs`,
  );
  return (data.jobs ?? []).flatMap((job) => {
    if (!job.absolute_url || !job.title) return [];
    return [
      {
        externalId: String(job.id ?? job.absolute_url),
        title: job.title,
        url: job.absolute_url,
        location: job.location?.name ?? null,
        postedAt: job.first_published ?? job.updated_at ?? null,
        company: job.company_name,
      },
    ];
  });
}

type LeverJob = {
  id?: string;
  text?: string;
  hostedUrl?: string;
  createdAt?: number;
  categories?: { location?: string };
};

export async function fetchLever(token: string): Promise<RemoteJob[]> {
  const data = await fetchJson<LeverJob[]>(
    `https://api.lever.co/v0/postings/${encodeURIComponent(token)}?mode=json`,
  );
  if (!Array.isArray(data)) return [];
  return data.flatMap((job) => {
    if (!job.hostedUrl || !job.text) return [];
    return [
      {
        externalId: job.id ?? job.hostedUrl,
        title: job.text,
        url: job.hostedUrl,
        location: job.categories?.location ?? null,
        postedAt: job.createdAt ? new Date(job.createdAt).toISOString() : null,
      },
    ];
  });
}

type WorkdayPosting = {
  title?: string;
  externalPath?: string;
  locationsText?: string;
  postedOn?: string;
  bulletFields?: string[];
};

// postedOn is relative text: "Posted Today", "Posted Yesterday", "Posted 3 Days Ago", "Posted 30+ Days Ago".
function olderThanYesterday(postedOn: string | undefined): boolean {
  return /\d+\+? Days? Ago/i.test(postedOn ?? "");
}

export async function fetchWorkday(host: string, tenant: string, site: string): Promise<RemoteJob[]> {
  // Workday search is the slow source, so it asks only for intern terms, 3 pages each.
  // Term results are ranked by relevance, so a new posting can sit beyond page 3; a blank
  // search is ranked newest first, so it is read too, until it reaches older postings.
  const queries = ["", "intern", "internship", "co-op"];
  const seen = new Map<string, RemoteJob>();
  for (const searchText of queries) {
    for (let offset = 0; offset < 60; offset += 20) {
      let data: { jobPostings?: WorkdayPosting[] };
      try {
        data = await fetchJson(`https://${host}/wday/cxs/${encodeURIComponent(tenant)}/${encodeURIComponent(site)}/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ appliedFacets: {}, limit: 20, offset, searchText }),
        });
      } catch (err) {
        // Cloudflare challenges some requests at random; keep the pages already read and
        // stop asking. A board refused at once still counts as a failure.
        if (err instanceof SourceError && err.status === 429 && seen.size > 0) return [...seen.values()];
        throw err;
      }
      const postings = data.jobPostings ?? [];
      for (const job of postings) {
        if (!job.title || !job.externalPath) continue;
        const path = job.externalPath.startsWith("/") ? job.externalPath : `/${job.externalPath}`;
        const url = `https://${host}/${site}${path}`;
        if (!seen.has(job.externalPath)) {
          seen.set(job.externalPath, {
            externalId: job.bulletFields?.[0] ?? job.externalPath,
            title: job.title,
            url,
            location: job.locationsText ?? null,
            postedAt: job.postedOn ?? null,
          });
        }
      }
      if (postings.length < 20) break;
      if (!searchText && olderThanYesterday(postings.at(-1)?.postedOn)) break;
    }
  }
  return [...seen.values()];
}

type AshbyJob = {
  id?: string;
  title?: string;
  jobUrl?: string;
  location?: string;
  secondaryLocations?: Array<{ location?: string }>;
  publishedAt?: string;
  isListed?: boolean;
};

export async function fetchAshby(name: string): Promise<RemoteJob[]> {
  const data = await fetchJson<{ jobs?: AshbyJob[] }>(
    `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(name)}`,
  );
  return (data.jobs ?? []).flatMap((job) => {
    if (!job.jobUrl || !job.title || job.isListed === false) return [];
    const places = [job.location, ...(job.secondaryLocations ?? []).map((item) => item.location)].filter(Boolean);
    return [
      {
        externalId: job.id ?? job.jobUrl,
        title: job.title,
        url: job.jobUrl,
        location: places.length ? places.join("; ") : null,
        postedAt: job.publishedAt ?? null,
      },
    ];
  });
}

type SmartRecruitersPosting = {
  id?: string;
  name?: string;
  releasedDate?: string;
  location?: { fullLocation?: string; city?: string; country?: string };
};

export async function fetchSmartRecruiters(company: string): Promise<RemoteJob[]> {
  // Full boards run to thousands of postings, so only intern searches are read.
  const jobs: RemoteJob[] = [];
  for (let offset = 0; offset < 300; offset += 100) {
    const data = await fetchJson<{ content?: SmartRecruitersPosting[] }>(
      `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(company)}/postings?q=intern&limit=100&offset=${offset}`,
    );
    const page = data.content ?? [];
    for (const job of page) {
      if (!job.id || !job.name) continue;
      const loc = job.location;
      jobs.push({
        externalId: job.id,
        title: job.name,
        url: `https://jobs.smartrecruiters.com/${encodeURIComponent(company)}/${job.id}`,
        location: loc?.fullLocation?.replace(/,\s*,/g, ",") || [loc?.city, loc?.country].filter(Boolean).join(", ") || null,
        postedAt: job.releasedDate ?? null,
      });
    }
    if (page.length < 100) break;
  }
  return jobs;
}

type EightfoldPosition = {
  id?: number;
  name?: string;
  location?: string;
  locations?: string[];
  t_create?: number;
  postedTs?: number;
  canonicalPositionUrl?: string;
  positionUrl?: string;
};

function eightfoldJob(host: string, job: EightfoldPosition): RemoteJob | null {
  if (!job.id || !job.name) return null;
  const path = job.positionUrl ?? `/careers/job/${job.id}`;
  const created = job.t_create ?? job.postedTs;
  return {
    externalId: String(job.id),
    title: job.name,
    url: job.canonicalPositionUrl ?? `https://${host}${path}`,
    location: job.locations?.length ? job.locations.join("; ") : job.location ?? null,
    postedAt: created ? new Date(created * 1000).toISOString() : null,
  };
}

// Eightfold sites (Netflix, Qualcomm, ...) serve an older jobs API, or a newer "PCSX"
// one that needs the company's domain and pages 10 results at a time. PCSX answers 429
// to more than a few pages a minute, so it is asked for US postings, newest first, and
// paging stops at postings older than a month.
const EIGHTFOLD_PAGE_DAYS = 30;
export async function fetchEightfold(host: string): Promise<RemoteJob[]> {
  const base = `https://${host}/api`;
  try {
    const older = await fetchJson<{ positions?: EightfoldPosition[] }>(`${base}/apply/v2/jobs?query=intern&start=0&num=100`);
    if (Array.isArray(older.positions)) return older.positions.flatMap((job) => eightfoldJob(host, job) ?? []);
  } catch (err) {
    // Sites on the newer API answer the older one with 401/403 "Not authorized for PCSX".
    if (!(err instanceof SourceError && (err.status === 401 || err.status === 403))) throw err;
  }
  const labels = host.split(".");
  const domain = host.endsWith(".eightfold.ai") ? `${labels[0]}.com` : labels.slice(-2).join(".");
  const cutoff = Date.now() / 1000 - EIGHTFOLD_PAGE_DAYS * 24 * 60 * 60;
  const jobs: RemoteJob[] = [];
  for (let start = 0; start < 400; start += 10) {
    const page = await fetchJson<{ data?: { positions?: EightfoldPosition[]; count?: number } }>(
      `${base}/pcsx/search?domain=${encodeURIComponent(domain)}&query=intern&location=United%20States&sort_by=timestamp&start=${start}`,
    );
    const positions = page.data?.positions ?? [];
    jobs.push(...positions.flatMap((job) => eightfoldJob(host, job) ?? []));
    const last = positions.at(-1);
    if (positions.length < 10 || start + 10 >= (page.data?.count ?? 0) || (last?.t_create ?? last?.postedTs ?? 0) < cutoff) break;
    await sleep(jitteredMs(4000, 0.2));
  }
  return jobs;
}

type OracleRequisition = {
  Id?: string;
  Title?: string;
  PrimaryLocation?: string;
  PostedDate?: string;
  secondaryLocations?: Array<{ Name?: string }>;
};

// Oracle Recruiting Cloud: one public REST API shared by every company on it.
export async function fetchOracle(host: string, site: string): Promise<RemoteJob[]> {
  const jobs: RemoteJob[] = [];
  for (let offset = 0; offset < 500; offset += 100) {
    const finder = `findReqs;siteNumber=${site},keyword=intern,limit=100,offset=${offset}`;
    const data = await fetchJson<{ items?: Array<{ TotalJobsCount?: number; requisitionList?: OracleRequisition[] }> }>(
      `https://${host}/hcmRestApi/resources/latest/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList.secondaryLocations&finder=${encodeURIComponent(finder)}`,
    );
    const page = data.items?.[0];
    const list = page?.requisitionList ?? [];
    for (const job of list) {
      if (!job.Id || !job.Title) continue;
      const places = [job.PrimaryLocation, ...(job.secondaryLocations ?? []).map((item) => item.Name)].filter(Boolean);
      jobs.push({
        externalId: job.Id,
        title: job.Title,
        url: `https://${host}/hcmUI/CandidateExperience/en/sites/${site}/job/${job.Id}`,
        location: places.length ? [...new Set(places)].join("; ") : null,
        postedAt: job.PostedDate ?? null,
      });
    }
    if (list.length < 100 || offset + 100 >= (page?.TotalJobsCount ?? 0)) break;
  }
  return jobs;
}

type AmazonJob = { id_icims?: string; title?: string; normalized_location?: string; posted_date?: string; job_path?: string };

export async function fetchAmazon(): Promise<RemoteJob[]> {
  const jobs: RemoteJob[] = [];
  for (let offset = 0; offset < 500; offset += 100) {
    const data = await fetchJson<{ hits?: number; jobs?: AmazonJob[] }>(
      `https://www.amazon.jobs/en/search.json?base_query=intern&country=USA&result_limit=100&offset=${offset}`,
    );
    const page = data.jobs ?? [];
    for (const job of page) {
      if (!job.title || !job.job_path) continue;
      const posted = job.posted_date ? Date.parse(job.posted_date) : NaN;
      jobs.push({
        externalId: job.id_icims ?? job.job_path,
        title: job.title,
        url: `https://www.amazon.jobs${job.job_path}`,
        location: job.normalized_location ?? null,
        postedAt: Number.isFinite(posted) ? new Date(posted).toISOString() : null,
      });
    }
    if (page.length < 100 || offset + 100 >= (data.hits ?? 0)) break;
  }
  return jobs;
}

type WorkableJob = {
  id?: string;
  title?: string;
  url?: string;
  created?: string;
  locations?: string[];
  company?: { title?: string };
};

// Workable's public job search covers every company on Workable, so it is one source rather
// than a board per company. It ranks by relevance, not date, so every page is read.
// Pages are read slowly; if Workable starts refusing, the pages already read are kept.
export async function fetchWorkable(): Promise<RemoteJob[]> {
  const jobs = new Map<string, RemoteJob>();
  for (const query of ["intern", "internship", "co-op"]) {
    let token: string | undefined;
    for (let page = 0; page < 60; page++) {
      const params = new URLSearchParams({ query, location: "United States" });
      if (token) params.set("pageToken", token);
      let data: { jobs?: WorkableJob[]; nextPageToken?: string | null };
      try {
        data = await fetchJson(`https://jobs.workable.com/api/v1/jobs?${params}`);
      } catch (err) {
        const refused = err instanceof SourceError && (err.status === 429 || err.status === 503 || err.status === undefined);
        if (refused && jobs.size > 0) return [...jobs.values()];
        throw err;
      }
      for (const job of data.jobs ?? []) {
        if (!job.id || !job.title || !job.url) continue;
        jobs.set(job.id, {
          externalId: job.id,
          title: job.title,
          url: job.url,
          location: job.locations?.length ? job.locations.join("; ") : null,
          postedAt: job.created ?? null,
          company: job.company?.title,
        });
      }
      token = data.nextPageToken ?? undefined;
      if (!token || !data.jobs?.length) break;
      await sleep(jitteredMs(3000, 0.2));
    }
  }
  return [...jobs.values()];
}

type RipplingJob = { uuid?: string; name?: string; url?: string; workLocation?: { label?: string } };

// Rippling's board pages and their API sit behind a Cloudflare bot check since Dec 2026;
// the API Rippling offers for showing a board on a company's own site does not, and
// lists the whole board in one response with the same job links. It has no posting
// dates, so these jobs are dated by when they are first seen.
export async function fetchRippling(slug: string): Promise<RemoteJob[]> {
  const data = await fetchJson<RipplingJob[]>(`https://api.rippling.com/platform/api/ats/v1/board/${encodeURIComponent(slug)}/jobs`);
  return (Array.isArray(data) ? data : []).flatMap((job) =>
    job.uuid && job.name && job.url
      ? [{ externalId: job.uuid, title: job.name.trim(), url: job.url, location: job.workLocation?.label?.trim() || null, postedAt: null }]
      : [],
  );
}

type BreezyJob = {
  id?: string;
  name?: string;
  url?: string;
  published_date?: string;
  location?: { name?: string; city?: string; state?: { name?: string }; country?: { name?: string } };
};

export async function fetchBreezy(slug: string): Promise<RemoteJob[]> {
  const data = await fetchJson<BreezyJob[]>(`https://${encodeURIComponent(slug)}.breezy.hr/json`);
  return (Array.isArray(data) ? data : []).flatMap((job): RemoteJob[] => {
    if (!job.id || !job.name || !job.url) return [];
    const place = job.location;
    const location = place?.name || [place?.city, place?.state?.name, place?.country?.name].filter(Boolean).join(", ") || null;
    return [{ externalId: job.id, title: job.name, url: job.url, location, postedAt: job.published_date ?? null }];
  });
}

type TikTokPlace = { en_name?: string; parent?: TikTokPlace | null };
type TikTokJob = { id?: string; title?: string; city_info?: TikTokPlace | null };

// TikTok's careers site API; the website-path header is what its own page sends.
export async function fetchTikTok(): Promise<RemoteJob[]> {
  const jobs: RemoteJob[] = [];
  for (let offset = 0; offset < 4000; offset += 100) {
    const data = await fetchJson<{ data?: { count?: number; job_post_list?: TikTokJob[] } }>(
      "https://api.lifeattiktok.com/api/v1/public/supplier/search/job/posts",
      {
        method: "POST",
        headers: { "content-type": "application/json", "website-path": "tiktok" },
        body: JSON.stringify({ keyword: "intern", limit: 100, offset }),
      },
    );
    const page = data.data?.job_post_list ?? [];
    for (const job of page) {
      if (!job.id || !job.title) continue;
      const places: string[] = [];
      for (let place = job.city_info; place && places.length < 4; place = place.parent) {
        if (place.en_name) places.push(place.en_name);
      }
      jobs.push({
        externalId: job.id,
        title: job.title,
        url: `https://lifeattiktok.com/search/${job.id}`,
        location: places.length ? places.join(", ") : null,
        postedAt: null,
      });
    }
    if (page.length < 100 || offset + 100 >= (data.data?.count ?? 0)) break;
    await sleep(jitteredMs(500, 0.3));
  }
  return jobs;
}

type YcJob = { id?: number; title?: string; url?: string; location?: string | null; type?: string; createdAt?: string };

const AGE_UNIT_MS: Record<string, number> = { minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000, month: 2_592_000_000, year: 31_536_000_000 };

// YC shows a posting's age as text ("about 1 hour", "3 days", "7 months"); this turns it into
// an ISO date, rounded the same way YC rounds it.
export function ycPostedAt(age: string | undefined, now = Date.now()): string | null {
  const match = age?.match(/(an?|\d+)\s+(minute|hour|day|week|month|year)s?/i);
  if (!match) return /less than a minute/i.test(age ?? "") ? new Date(now).toISOString() : null;
  const count = /^an?$/i.test(match[1]) ? 1 : Number(match[1]);
  return new Date(now - count * AGE_UNIT_MS[match[2].toLowerCase()]).toISOString();
}

// A YC company's public jobs page carries its postings as JSON in the data-page attribute.
// YC marks internships by type, so an internship titled just "Software Engineer" gets
// " Intern" added, because the rest of the pipeline judges internships by title.
export function parseYcJobsPage(html: string, now = Date.now()): RemoteJob[] {
  const raw = html.match(/data-page="([^"]+)"/)?.[1];
  if (!raw) throw new Error("yc jobs page has no data-page");
  const decoded = raw
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
  const postings = (JSON.parse(decoded) as { props?: { jobPostings?: YcJob[] } }).props?.jobPostings ?? [];
  return postings.flatMap((job): RemoteJob[] => {
    if (!job.id || !job.title || !job.url) return [];
    const intern = job.type === "Internship" && !/\b(intern|internship|co-?op)\b/i.test(job.title);
    return [{
      externalId: String(job.id),
      title: intern ? `${job.title.trim()} Intern` : job.title.trim(),
      url: new URL(job.url, "https://www.ycombinator.com").toString(),
      location: job.location || null,
      postedAt: ycPostedAt(job.createdAt, now),
    }];
  });
}

export async function fetchYc(slug: string): Promise<RemoteJob[]> {
  // YC answers 404 to an "accept: application/json" request, so ask for the HTML page.
  const url = `https://www.ycombinator.com/companies/${encodeURIComponent(slug)}/jobs`;
  return parseYcJobsPage(await fetchText(url, { headers: { accept: "text/html" } }));
}

type Listing = {
  id?: string;
  title?: string;
  company_name?: string;
  url?: string;
  locations?: string[];
  date_posted?: number;
  active?: boolean;
  is_visible?: boolean;
  terms?: string[];
  season?: string;
};

// speedyapply and jobbie publish Markdown tables instead of JSON. Columns are found by header
// name because the tables do not all have the same ones: speedyapply has Position, Posting
// (an <a href>) and Age ("3d"); jobbie has Role (with " · $40/hr" pay), Link (a Markdown link)
// and Posted (a date).
export function parseMarkdownListings(markdown: string, now = Date.now()): Listing[] {
  const text = (cell: string) => cell.replace(/<[^>]+>/g, "").replace(/\*\*/g, "").trim();
  const items: Listing[] = [];
  let columns: string[] = [];
  for (const line of markdown.split("\n")) {
    if (!line.startsWith("|")) {
      columns = [];
      continue;
    }
    const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells[0] === "Company") {
      columns = cells.map((cell) => cell.toLowerCase());
      continue;
    }
    if (columns.length === 0 || cells.every((cell) => /^-*$/.test(cell))) continue;
    const at = (name: string) => cells[columns.indexOf(name)] ?? "";
    const url = at("posting").match(/href="([^"]+)"/)?.[1] ?? at("link").match(/\]\((https?:[^)\s]+)\)/)?.[1];
    const age = Number(at("age").match(/^(\d+)d$/)?.[1]);
    const posted = /^\d{4}-\d{2}-\d{2}$/.test(at("posted")) ? Date.parse(at("posted")) : NaN;
    const company = text(at("company"));
    const title = text(at("position") || at("role")).replace(/\s+·\s+\$.*$/, "");
    if (!url || !company || !title) continue;
    items.push({
      id: url,
      title,
      company_name: company,
      url,
      locations: text(at("location")) ? [text(at("location"))] : [],
      date_posted: Number.isFinite(age)
        ? Math.floor((now - age * 86_400_000) / 1000)
        : Number.isFinite(posted)
          ? Math.floor(posted / 1000)
          : undefined,
      active: true,
    });
  }
  return items;
}

// zshah101's list is a CSV scraped from company boards, so links go straight to the posting.
// Its season column reads "Summer 2027", "Fall 2026" or "Not stated".
export function parseCsvListings(csv: string): Listing[] {
  const [head = [], ...rows] = parseCsv(csv);
  const col = (row: string[], name: string) => row[head.indexOf(name)]?.trim() ?? "";
  return rows.flatMap((row) => {
    const posted = Date.parse(col(row, "posted_at"));
    const item: Listing = {
      id: col(row, "id") || col(row, "url"),
      title: col(row, "title"),
      company_name: col(row, "company"),
      url: col(row, "url"),
      locations: col(row, "location") ? [col(row, "location")] : [],
      date_posted: Number.isFinite(posted) ? Math.floor(posted / 1000) : undefined,
      active: true,
      season: col(row, "season"),
    };
    return item.title && item.url ? [item] : [];
  });
}

// LinkedIn's public job search, the one its job pages load more results from; no sign-in.
// Internship job type, US, posted in the last 24 hours, newest first, 10 cards a page.
const LINKEDIN_SEARCHES = ["software engineer intern", "machine learning intern", "data science intern", "data engineer intern"];
const LINKEDIN_PAGES = 10;

function cardText(fragment: string | undefined): string {
  return (fragment ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseLinkedinCards(html: string): Listing[] {
  return html.split("<li").slice(1).flatMap((card): Listing[] => {
    const id = card.match(/urn:li:jobPosting:(\d+)/)?.[1];
    const title = cardText(card.match(/base-search-card__title">([\s\S]*?)<\/h3>/)?.[1]);
    const company = cardText(card.match(/base-search-card__subtitle">([\s\S]*?)<\/h4>/)?.[1]);
    const location = cardText(card.match(/job-search-card__location">([\s\S]*?)<\/span>/)?.[1]);
    const posted = Date.parse(card.match(/<time[^>]*datetime="(\d{4}-\d{2}-\d{2})"/)?.[1] ?? "");
    if (!id || !title || !company) return [];
    return [{
      id,
      title,
      company_name: company,
      url: `https://www.linkedin.com/jobs/view/${id}`,
      locations: location ? [location] : [],
      date_posted: Number.isFinite(posted) ? Math.floor(posted / 1000) : undefined,
      active: true,
    }];
  });
}

export async function fetchLinkedin(): Promise<Listing[]> {
  const items = new Map<string, Listing>();
  let refused: unknown = null;
  for (const [i, keywords] of LINKEDIN_SEARCHES.entries()) {
    for (let page = 0; page < LINKEDIN_PAGES; page++) {
      if (i > 0 || page > 0) await sleep(jitteredMs(4000, 0.3));
      const params = new URLSearchParams({
        keywords,
        location: "United States",
        f_JT: "I",
        f_TPR: "r86400",
        sortBy: "DD",
        start: String(page * 10),
      });
      let cards: Listing[];
      try {
        cards = parseLinkedinCards(
          await fetchText(`https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?${params}`, { headers: { accept: "text/html" } }),
        );
      } catch (err) {
        // LinkedIn refuses bursts with 429. The pages read so far are kept and the next
        // search is tried; a run that got nothing at all counts as a failure.
        if (!(err instanceof SourceError && (err.status === 429 || err.status === 503))) throw err;
        refused = err;
        break;
      }
      for (const card of cards) items.set(card.id!, card);
      if (cards.length < 10) break;
    }
  }
  if (items.size === 0 && refused) throw refused;
  return [...items.values()];
}

type RippleMatchJob = {
  id?: string;
  sourceType?: string;
  companyName?: string;
  roleName?: string;
  locations?: string[];
  jobType?: string;
  postedDate?: string;
};

// RippleMatch's public job search (no sign-in). Some companies, such as Reddit, post their
// internships only here. "external" jobs are copies from other job sites, so only
// RippleMatch's own postings are kept. Its job type is trusted over the title, so a title
// without an intern word ("Technology Summer Fintern") gets " Intern" or " Co-op" added.
export function parseRippleMatchJobs(jobs: RippleMatchJob[]): Listing[] {
  return jobs.flatMap((job): Listing[] => {
    if (job.sourceType !== "rm" || !job.id || !job.roleName || !job.companyName) return [];
    const title = job.roleName.trim();
    const posted = Date.parse(`${job.postedDate ?? ""}Z`);
    return [{
      id: job.id,
      title: isCandidateTitle(title) ? title : `${title} ${job.jobType === "Co-op" ? "Co-op" : "Intern"}`,
      company_name: job.companyName.trim(),
      url: `https://app.ripplematch.com/v2/public/job/${job.id}`,
      locations: job.locations ?? [],
      date_posted: Number.isFinite(posted) ? Math.floor(posted / 1000) : undefined,
      active: true,
    }];
  });
}

export async function fetchRippleMatch(): Promise<Listing[]> {
  const items: Listing[] = [];
  for (let page = 1; page <= 20; page++) {
    if (page > 1) await sleep(jitteredMs(1500, 0.3));
    const data = await fetchJson<{ jobs?: RippleMatchJob[]; pagination?: { has_next?: boolean } }>(
      `https://app.ripplematch.com/api/public/jobs/unified?page=${page}&per_page=100&job_type=Internship&job_type=Co-op`,
    );
    items.push(...parseRippleMatchJobs(data.jobs ?? []));
    if (!data.pagination?.has_next) break;
  }
  return items;
}

type JobrightJob = { id?: string; title?: string; company?: string; location?: string; postedDate?: number };

// Jobright's public intern pages (no sign-in) carry their 50 newest US postings in the
// page's __NEXT_DATA__ JSON. Links go to Jobright's page for the job.
export function parseJobrightPage(html: string): Listing[] {
  const raw = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)?.[1];
  if (!raw) throw new Error("jobright page has no __NEXT_DATA__");
  const jobs = (JSON.parse(raw) as { props?: { pageProps?: { initialJobs?: JobrightJob[] } } }).props?.pageProps?.initialJobs ?? [];
  return jobs.flatMap((job): Listing[] => {
    const title = job.title?.replace(/\s+/g, " ").trim();
    if (!job.id || !title || !job.company) return [];
    return [{
      id: job.id,
      title,
      company_name: job.company.trim(),
      url: `https://jobright.ai/jobs/info/${job.id}`,
      locations: job.location ? [job.location] : [],
      date_posted: job.postedDate ? Math.floor(job.postedDate / 1000) : undefined,
      active: true,
    }];
  });
}

export async function fetchJobright(): Promise<Listing[]> {
  const items: Listing[] = [];
  for (const [i, page] of ["swe", "ml_ai"].entries()) {
    if (i > 0) await sleep(jitteredMs(1500, 0.3));
    items.push(...parseJobrightPage(await fetchText(`https://jobright.ai/minisites-jobs/intern/us/${page}`, { headers: { accept: "text/html" } })));
  }
  return items;
}

// Built In's public job search, server-rendered, 25 cards a page. Only jobs updated in the
// last 3 days are asked for; a card gives its age as text ("13 Minutes Ago", "Yesterday",
// "Reposted 6 Days Ago").
const BUILTIN_SEARCHES = ["software engineer intern", "machine learning intern", "data science intern", "data engineer intern"];

export function parseBuiltinCards(html: string, now = Date.now()): Listing[] {
  return html.split('data-id="job-card"').slice(1).flatMap((card): Listing[] => {
    const link = card.match(/<a href="(\/job\/[^"]+\/(\d+))"[^>]*data-id="job-card-title"[^>]*>([\s\S]*?)<\/a>/);
    const company = cardText(card.match(/data-id="company-title"[^>]*>([\s\S]*?)<\/a>/)?.[1]);
    const location = cardText(card.match(/fa-location-dot[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/)?.[1]);
    const age = card.match(/(\d+ (?:minute|hour|day|week|month)s? ago|yesterday)/i)?.[1];
    const posted = age && /yesterday/i.test(age) ? new Date(now - 86_400_000).toISOString() : ycPostedAt(age, now);
    const title = cardText(link?.[3]);
    if (!link || !title || !company) return [];
    return [{
      id: link[2],
      title,
      company_name: company,
      url: `https://builtin.com${link[1]}`,
      locations: location ? [location] : [],
      date_posted: posted ? Math.floor(Date.parse(posted) / 1000) : undefined,
      active: true,
    }];
  });
}

export async function fetchBuiltin(): Promise<Listing[]> {
  const items = new Map<string, Listing>();
  for (const [i, search] of BUILTIN_SEARCHES.entries()) {
    for (let page = 1; page <= 4; page++) {
      if (i > 0 || page > 1) await sleep(jitteredMs(2000, 0.3));
      const params = new URLSearchParams({ search, daysSinceUpdated: "3", page: String(page) });
      const cards = parseBuiltinCards(await fetchText(`https://builtin.com/jobs?${params}`, { headers: { accept: "text/html" } }));
      for (const card of cards) items.set(card.id!, card);
      if (cards.length < 25) break;
    }
  }
  return [...items.values()];
}

type ListFeed = {
  company: string;
  url?: string;
  keep: (item: Listing) => boolean;
  parse?: (body: string) => Listing[];
  // A feed read through several requests rather than one file.
  fetch?: () => Promise<Listing[]>;
  // How often the feed is read; lists default to every run.
  everyMinutes?: number;
};

// Community lists of open internships. SimplifyJobs and vanshb03 publish the same
// listings.json shape; speedyapply's and jobbie's tables are parsed from their READMEs and
// zshah101's from a CSV.
export const LIST_FEEDS: Record<string, ListFeed> = {
  simplify: {
    company: "SimplifyJobs list",
    url: "https://raw.githubusercontent.com/SimplifyJobs/Summer2027-Internships/dev/.github/scripts/listings.json",
    keep: (item) => {
      const terms = item.terms ?? [];
      return terms.length === 0 || terms.some((term) => term === "Summer 2027" || term === "N/A");
    },
  },
  vansh: {
    company: "vanshb03 list",
    url: "https://raw.githubusercontent.com/vanshb03/Summer2027-Internships/dev/.github/scripts/listings.json",
    keep: (item) => !item.season || item.season === "Summer",
  },
  speedyapply: {
    company: "speedyapply list",
    url: "https://raw.githubusercontent.com/speedyapply/2027-SWE-College-Jobs/main/README.md",
    keep: () => true,
    parse: (body) => parseMarkdownListings(body),
  },
  zshah: {
    company: "zshah101 list",
    url: "https://raw.githubusercontent.com/zshah101/Automated-List-Of-Summer-2027-and-Fall-2026-Tech-Internships/main/data/internships.csv",
    keep: (item) => item.season === "Summer 2027" || item.season === "Not stated",
    parse: (body) => parseCsvListings(body),
  },
  jobbie: {
    company: "jobbie list",
    url: "https://raw.githubusercontent.com/jobbie-bot/Summer-2027-Tech-Internships/main/README.md",
    keep: () => true,
    parse: (body) => parseMarkdownListings(body),
  },
  // Its intern pages also carry student researcher and PhD residency roles; titles must say intern.
  jobright: {
    company: "Jobright",
    keep: (item) => isCandidateTitle(item.title ?? ""),
    fetch: fetchJobright,
  },
  builtin: {
    company: "Built In",
    keep: (item) => isCandidateTitle(item.title ?? ""),
    fetch: fetchBuiltin,
  },
  ripplematch: {
    company: "RippleMatch",
    keep: () => true,
    fetch: fetchRippleMatch,
  },
  // Every 40 minutes, so every second 30-minute run (once an hour), even when the last read
  // came late in its run; LinkedIn refuses frequent bursts.
  // Its internship filter lets some full-time roles through, so titles must say intern.
  linkedin: {
    company: "LinkedIn search",
    keep: (item) => isCandidateTitle(item.title ?? ""),
    fetch: fetchLinkedin,
    everyMinutes: 40,
  },
};

export type ListResult = { jobs: RemoteJob[]; boards: TargetInput[] };

// Board links inside a list become targets, which is how new companies are found.
export function boardFromUrl(company: string, raw: string): TargetInput | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  const first = decodeURIComponent(url.pathname.split("/")[1] ?? "");
  if (host === "boards.greenhouse.io" || host === "job-boards.greenhouse.io") {
    const token = first === "embed" ? url.searchParams.get("for") : first;
    return token ? { company, ats: "greenhouse", boardToken: token } : null;
  }
  if (host === "jobs.lever.co" && first) return { company, ats: "lever", boardToken: first };
  if (host === "ats.rippling.com" && first && first !== "api") return { company, ats: "rippling", boardToken: first };
  const breezy = host.match(/^([a-z0-9-]+)\.breezy\.hr$/);
  if (breezy && breezy[1] !== "app" && breezy[1] !== "www") return { company, ats: "breezy", boardToken: breezy[1] };
  if (host === "jobs.ashbyhq.com" && first) return { company, ats: "ashby", boardToken: first };
  if ((host === "jobs.smartrecruiters.com" || host === "careers.smartrecruiters.com") && first) {
    return { company, ats: "smartrecruiters", boardToken: first };
  }
  const oracle = raw.match(/^https:\/\/([^/]+\.oraclecloud\.com)\/hcmUI\/CandidateExperience\/[a-z-]+\/sites\/([^/?#]+)/i);
  if (oracle) return { company, ats: "oracle", workdayHost: oracle[1], workdaySite: oracle[2] };
  // A Greenhouse job on the company's own domain (?gh_jid=) does not name the board; guess
  // it from the company name. Wrong guesses answer 404 on their first poll and switch off.
  if (url.searchParams.has("gh_jid")) {
    const token = company.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]/g, "");
    return token ? { company, ats: "greenhouse", boardToken: token } : null;
  }
  // Eightfold job links look like https://<host>/careers/job/<12-digit id>.
  if (host.endsWith(".eightfold.ai") || /^\/careers\/job\/\d{11,}/.test(url.pathname)) {
    return { company, ats: "eightfold", boardToken: host };
  }
  const wd = host.match(/^([a-z0-9-]+)\.wd\d+\.myworkdayjobs\.com$/);
  if (wd) {
    const parts = url.pathname.split("/").filter(Boolean);
    const site = /^[a-z]{2}-[A-Z]{2}$/.test(parts[0] ?? "") ? parts[1] : parts[0];
    return site ? { company, ats: "workday", workdayHost: host, workdayTenant: wd[1], workdaySite: site } : null;
  }
  return null;
}

export async function fetchList(feed: string): Promise<ListResult> {
  const config = LIST_FEEDS[feed];
  if (!config) throw new Error(`unknown list feed ${feed}`);
  const url = config.url ?? "";
  const items = config.fetch ? await config.fetch() : config.parse ? config.parse(await fetchText(url)) : await fetchJson<Listing[]>(url);
  if (!Array.isArray(items)) throw new Error(`${feed} list is not an array`);
  const jobs: RemoteJob[] = [];
  const boards = new Map<string, TargetInput>();
  for (const item of items) {
    if (!item.url || !item.title || !item.company_name) continue;
    const board = boardFromUrl(item.company_name, item.url);
    if (board) boards.set(`${board.ats}:${board.boardToken ?? board.workdayHost}`.toLowerCase(), board);
    if (!item.active || item.is_visible === false || !config.keep(item)) continue;
    jobs.push({
      externalId: item.id ?? item.url,
      title: item.title,
      url: item.url,
      location: item.locations?.length ? item.locations.join("; ") : null,
      postedAt: item.date_posted ? new Date(item.date_posted * 1000).toISOString() : null,
      company: item.company_name,
    });
  }
  return { jobs, boards: [...boards.values()] };
}

export async function fetchTargetJobs(target: Target): Promise<RemoteJob[]> {
  if (target.ats === "greenhouse") {
    if (!target.boardToken) throw new Error("greenhouse target is missing a board token");
    return fetchGreenhouse(target.boardToken);
  }
  if (target.ats === "lever") {
    if (!target.boardToken) throw new Error("lever target is missing a board token");
    return fetchLever(target.boardToken);
  }
  if (target.ats === "ashby") {
    if (!target.boardToken) throw new Error("ashby target is missing a board token");
    return fetchAshby(target.boardToken);
  }
  if (target.ats === "smartrecruiters") {
    if (!target.boardToken) throw new Error("smartrecruiters target is missing a company id");
    return fetchSmartRecruiters(target.boardToken);
  }
  if (target.ats === "oracle") {
    if (!target.workdayHost || !target.workdaySite) throw new Error("oracle target is missing host or site");
    return fetchOracle(target.workdayHost, target.workdaySite);
  }
  if (target.ats === "amazon") return fetchAmazon();
  if (target.ats === "tiktok") return fetchTikTok();
  if (target.ats === "workable") return fetchWorkable();
  if (target.ats === "rippling") {
    if (!target.boardToken) throw new Error("rippling target is missing a board name");
    return fetchRippling(target.boardToken);
  }
  if (target.ats === "breezy") {
    if (!target.boardToken) throw new Error("breezy target is missing a board name");
    return fetchBreezy(target.boardToken);
  }
  if (target.ats === "yc") {
    if (!target.boardToken) throw new Error("yc target is missing a company slug");
    return fetchYc(target.boardToken);
  }
  if (target.ats === "eightfold") {
    if (!target.boardToken) throw new Error("eightfold target is missing a host");
    return fetchEightfold(target.boardToken);
  }
  if (target.ats === "list") {
    if (!target.boardToken) throw new Error("list target is missing a feed name");
    return (await fetchList(target.boardToken)).jobs;
  }
  if (!target.workdayHost || !target.workdayTenant || !target.workdaySite) {
    throw new Error("workday target is missing host, tenant, or site");
  }
  return fetchWorkday(target.workdayHost, target.workdayTenant, target.workdaySite);
}

export function toDrafts(target: Target, jobs: RemoteJob[]): { drafts: JobDraft[]; skipped: number } {
  const drafts: JobDraft[] = [];
  let skipped = 0;
  for (const job of jobs) {
    try {
      const url = new URL(job.url);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        skipped++;
        continue;
      }
      drafts.push({
        company: job.company?.trim() || target.company,
        title: job.title.trim(),
        location: job.location?.trim() || null,
        url: job.url,
        ats: target.ats as Ats,
        targetId: target.id,
        externalId: job.externalId,
        postedAt: job.postedAt,
      });
    } catch {
      skipped++;
    }
  }
  return { drafts, skipped };
}
