// Property and Technology homepage Worker.
//
// Static files in public/ are served by Cloudflare directly. This script answers /sponsor
// (a redirect to the Origins sponsor page) and /api/latest, which gathers the six "New this week" items from sources that are already
// public and returns them as JSON for the page to fill in:
//
//   newsletter (2)  Origins RSS feed on beehiiv            NEWSLETTER_FEED (links go to NEWSLETTER_URL)
//   podcast         Origins podcast feed on beehiiv        PODCAST_FEED
//   video           YouTube channel feed                   YOUTUBE_CHANNEL_ID
//   job             jobs.json on the jobs site (read-only) JOBS_JSON
//   event           events.json in the job-search repo     EVENTS_JSON
//
// A source that fails or has nothing to show comes back as null and the page hides that slot.
// Addresses live in wrangler.jsonc under "vars". The one secret, JOBSEARCH_TOKEN, is optional: a
// GitHub token with read access to the job-search repo, needed once that repo is private.

const CACHE_SECONDS = 900;      // how long one gathered result is reused
const FETCH_TIMEOUT_MS = 8000;
const TZ = 'America/New_York';
// Where propertyandtechnology.com/sponsor sends people.
const SPONSOR_URL = 'https://origins.propertyandtechnology.com/sponsor';

// ---------- choices you can change ----------
// Featured role: the newest open role at these levels, skipping support titles.
const FEATURED_LEVELS = ['VP', 'C-Suite'];
const FEATURED_SKIP = /\b(assistant|intern|internship|coordinator)\b/i;
// Next event: the soonest upcoming conference from these organizers (the "source" field in events.json).
const EVENT_SOURCES = ['imn', 'nrhc', 'narpm', 'bisnow', 'nmhc', 'zonda-btr', 'uli-manual'];
// --------------------------------------------

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/latest') return latestResponse(env, ctx);
    // Short link for sponsors: propertyandtechnology.com/sponsor opens the Origins sponsor page.
    if (url.pathname === '/sponsor' || url.pathname === '/sponsor/') return Response.redirect(SPONSOR_URL, 302);
    return env.ASSETS.fetch(request);
  }
};

async function latestResponse(env, ctx) {
  const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300' };
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request('https://latest-cache.internal/v3');
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return new Response(await hit.text(), { headers });
  }
  const body = JSON.stringify(await gatherLatest(env));
  if (cache && body.includes('"title"')) {
    const stored = new Response(body, { headers: { 'content-type': 'application/json', 'cache-control': `max-age=${CACHE_SECONDS}` } });
    ctx.waitUntil(cache.put(cacheKey, stored));
  }
  return new Response(body, { headers });
}

export async function gatherLatest(env, now = new Date()) {
  const [newsletter, podcast, video, job, event] = await Promise.all([
    attempt(() => getNewsletter(env)),
    attempt(() => getPodcast(env)),
    attempt(() => getVideo(env)),
    attempt(() => getJob(env)),
    attempt(() => getEvent(env, now))
  ]);
  return { generated_at: now.toISOString(), newsletter: newsletter || [], podcast, video, job, event };
}

async function attempt(fn) {
  try { return await fn(); } catch (err) { console.log('latest: source failed:', err && err.message); return null; }
}

async function get(url) {
  const res = await fetch(url, { headers: { 'user-agent': 'p-t-homepage' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${res.status} from ${new URL(url).host}`);
  return res;
}

// A file from a GitHub repo. Its raw.githubusercontent.com address only works while the repo is
// public; with a token, the same file is read through GitHub's API, which works when it is private.
// If GitHub refuses the token, the public address is tried.
async function getRepoFile(rawUrl, token) {
  const [, repo, branch, path] = String(rawUrl).match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/([^/]+)\/(.+)$/) || [];
  if (!token || !repo) return get(rawUrl);
  const res = await fetch(`https://api.github.com/repos/${repo}/contents/${path}?ref=${branch}`, {
    headers: { 'user-agent': 'p-t-homepage', accept: 'application/vnd.github.raw+json', authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });
  if (res.ok) return res;
  console.warn(`JOBSEARCH_TOKEN was refused (${res.status}); trying the public address`);
  return get(rawUrl);
}

// ---------- sources ----------

async function getNewsletter(env) {
  const items = parseRssItems(await (await get(env.NEWSLETTER_FEED)).text());
  return items.slice(0, 2).map((it) => ({ title: it.title, url: issueUrl(env, it.link), meta: formatDate(it.date) }));
}

// An issue's page on the Origins site. The feed links to beehiiv's copy (.../p/<slug>); the
// Origins site serves the same issue at <NEWSLETTER_URL>/<slug>. Falls back to the feed's link.
export function issueUrl(env, link) {
  const base = safeUrl(env.NEWSLETTER_URL);
  const slug = (String(link || '').match(/\/p\/([a-z0-9][a-z0-9-]*)\/?(?:[?#].*)?$/i) || [])[1];
  return base && slug ? `${base.replace(/\/+$/, '')}/${slug.toLowerCase()}` : link;
}

async function getPodcast(env) {
  const items = parseRssItems(await (await get(env.PODCAST_FEED)).text());
  if (!items.length) return null;
  const ep = items[0];
  // Open the episode's page on the Origins site (/episodes/<number> finds it); the feed's own
  // link goes to beehiiv's copy. Without a number in the feed, open the episode list.
  const site = safeUrl(env.PODCAST_URL);
  const url = site ? `${site.replace(/\/+$/, '')}/episodes${ep.episode ? `/${ep.episode}` : ''}` : ep.link;
  return { title: ep.title, url, meta: formatDate(ep.date) };
}

async function getVideo(env) {
  const xml = await (await get(`https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(env.YOUTUBE_CHANNEL_ID)}`)).text();
  const entry = (xml.match(/<entry[\s>][\s\S]*?<\/entry>/) || [])[0];
  if (!entry) return null;
  const id = tag(entry, 'yt:videoId');
  const href = (entry.match(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/) || [])[1];
  const title = tag(entry, 'title').replace(/(\s*#[\w-]+)+\s*$/, '');   // drop trailing hashtags (Shorts titles carry them)
  if (!title) return null;
  return { title, url: safeUrl(decode(href || '')) || (id ? `https://www.youtube.com/watch?v=${id}` : null), meta: formatDate(new Date(tag(entry, 'published'))) };
}

async function getJob(env) {
  const data = await (await get(env.JOBS_JSON)).json();
  const role = pickFeaturedRole(data && data.jobs);
  if (!role) return null;
  return { title: `${role.title}, ${role.company}`, url: env.JOBS_URL, meta: clean(role.location) || 'See all open roles' };
}

async function getEvent(env, now) {
  const data = await (await getRepoFile(env.EVENTS_JSON, env.JOBSEARCH_TOKEN)).json();
  const ev = pickNextEvent(data, now);
  if (!ev) return null;
  const place = [clean(ev.city), clean(ev.state)].filter(Boolean).join(', ') || clean(ev.format);
  return { title: clean(ev.title), url: safeUrl(ev.url), meta: [formatDay(ev.start), place].filter(Boolean).join(' · ') };
}

// ---------- picking ----------

export function pickFeaturedRole(jobs) {
  if (!Array.isArray(jobs)) return null;
  const pool = jobs.filter((j) => j && j.status === 'open' && FEATURED_LEVELS.includes(j.level) && j.posted_at && j.title && j.company && !FEATURED_SKIP.test(j.title));
  pool.sort((a, b) => new Date(b.posted_at) - new Date(a.posted_at) || (b.score || 0) - (a.score || 0));
  return pool[0] || null;
}

export function pickNextEvent(events, now = new Date()) {
  const list = Array.isArray(events) ? events : Object.values(events || {});
  const today = now.toLocaleDateString('en-CA', { timeZone: TZ });   // YYYY-MM-DD in Eastern time
  const pool = list.filter((e) => e && e.kind === 'conference' && EVENT_SOURCES.includes(e.source) && (e.status === 'upcoming' || e.status === 'rescheduled')
    && !e.tba && typeof e.start === 'string' && e.start.slice(0, 10) >= today && e.title && safeUrl(e.url));
  const inPerson = (e) => (/in person/i.test(e.format || '') ? 0 : 1);
  pool.sort((a, b) => a.start.localeCompare(b.start) || inPerson(a) - inPerson(b) || a.title.localeCompare(b.title));
  return pool[0] || null;
}

// ---------- feed parsing ----------

export function parseRssItems(xml) {
  const out = [];
  for (const block of xml.match(/<item[\s>][\s\S]*?<\/item>/g) || []) {
    const title = tag(block, 'title');
    if (!title) continue;
    out.push({ title, link: safeUrl(tag(block, 'link')), date: new Date(tag(block, 'pubDate')), episode: parseInt(tag(block, 'itunes:episode'), 10) || null });
  }
  return out;
}

function tag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
  if (!m) return '';
  return clean(decode(m[1].replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1')));
}

function decode(s) {
  return s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function clean(s) {
  return typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '';
}

function safeUrl(u) {
  const s = clean(u);
  return /^https?:\/\//i.test(s) ? s : null;
}

function formatDate(d) {
  return d instanceof Date && !isNaN(d) ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: TZ }) : '';
}

function formatDay(ymd) {                                             // "2026-12-07" with no time-zone shift
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd || '');
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '';
}
