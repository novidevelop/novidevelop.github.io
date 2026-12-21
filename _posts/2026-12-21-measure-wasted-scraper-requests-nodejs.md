---
layout: post
title: "How Much of Your Scraping Is Wasted? Measure Repeat Requests in Node.js"
date: 2026-12-21 09:00:00 +0700
permalink: /web-scraping/measure-wasted-scraper-requests-nodejs/
categories: [Web Scraping, Developer Guides, Node.js]
tags: [Node.js, Crawlers, Caching, ETag, Scheduling, Cloudflare]
author: Novi Develop
description: "Cloudflare found 32% of crawler requests fetch something the crawler already has. A small Node.js script that measures the same thing in your scraper's log, a scheduler that cuts it, and what the savings cost in freshness."
---

On 16 December, Cloudflare published [a measurement of wasted crawling](https://blog.cloudflare.com/crawler-waste-freshness/). Across its network in the second half of November, 32 of every 100 requests from named crawlers got an answer the crawler already had. Search crawlers wasted about a third of their requests, and AI training crawlers 17%.

Those are large teams with dedicated crawling infrastructure. I'd expect a typical price monitor running from cron to do worse, since it refetches every URL each time whether or not anything changed. If you pay for proxies by the gigabyte, you pay for every one of those repeats.

You can apply Cloudflare's definitions to your own scraper with a log file and about 50 lines of JavaScript. After that comes the fix, which has a cost of its own.

## What counts as wasted

Cloudflare calls a request redundant when an earlier one from the same crawler to the same address got the same answer and nothing had changed. The 32 break down like this:

| Kind | Rule | Share of all requests |
|---|---|---|
| Loop | Same address again within a minute | 14% |
| Unchanged | Same content as last time | 11% |
| Dead | Asked again after 403, 404, 410, 301 or 308 | 6% |
| robots.txt | Fetched again within a day | the rest |

Some repeats are fine and never count: content that changed, a `304 Not Modified`, a temporary redirect, or a retry after a 429 or a server error.

## Log every fetch

You need five fields per request. The fingerprint is a hash of the page's visible text, so a new script tag or ad slot doesn't make a page look different.

```js
// fetchLog.js
import { createHash } from 'node:crypto';
import { appendFile } from 'node:fs/promises';

export function fingerprint(html) {
  const text = html
    .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export async function loggedFetch(url, { logFile = 'fetches.jsonl', ...init } = {}) {
  const at = Date.now();
  const response = await fetch(url, { redirect: 'manual', ...init });
  const body = await response.text();
  const entry = {
    at,
    url,
    status: response.status,
    bytes: Buffer.byteLength(body),
    hash: response.status === 200 ? fingerprint(body) : null,
  };
  await appendFile(logFile, `${JSON.stringify(entry)}\n`);
  return { response, body, hash: entry.hash };
}
```

`redirect: 'manual'` matters here. By default `fetch` follows redirects silently, and you would never see that you're requesting a moved URL every hour. The price is that you have to handle a 301 yourself: read the `location` header and store the new address.

## Classify the repeats

```js
// crawlWaste.js
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const DEAD = new Set([301, 308, 403, 404, 410]);

const isSettled = ({ status }) => status === 200 || DEAD.has(status);
const isFailure = ({ status }) => status === 429 || status >= 500;

export function classifyRepeat(previous, current) {
  const repeated = previous && isSettled(current)
    && previous.status === current.status && previous.hash === current.hash;
  if (!repeated) return 'useful';
  const gap = current.at - previous.at;
  if (new URL(current.url).pathname === '/robots.txt') return gap < DAY ? 'robots' : 'useful';
  if (gap < MINUTE) return 'loop';
  return DEAD.has(current.status) ? 'dead' : 'unchanged';
}

function remember(lastByUrl, entry) {
  if (isSettled(entry)) lastByUrl.set(entry.url, entry);
  if (isFailure(entry)) lastByUrl.delete(entry.url); // the retry that follows is legitimate
}

export function measureWaste(entries) {
  const lastByUrl = new Map();
  const totals = {};
  const wasteByUrl = new Map();
  for (const entry of [...entries].sort((a, b) => a.at - b.at)) {
    const kind = classifyRepeat(lastByUrl.get(entry.url), entry);
    totals[kind] ??= { requests: 0, bytes: 0 };
    totals[kind].requests += 1;
    totals[kind].bytes += entry.bytes;
    if (kind !== 'useful') wasteByUrl.set(entry.url, (wasteByUrl.get(entry.url) ?? 0) + 1);
    remember(lastByUrl, entry);
  }
  const worstUrls = [...wasteByUrl].sort((a, b) => b[1] - a[1]).slice(0, 10);
  return { totals, worstUrls };
}

async function main(file) {
  const lines = (await readFile(file, 'utf8')).split('\n').filter(Boolean);
  const { totals, worstUrls } = measureWaste(lines.map((line) => JSON.parse(line)));
  const bytes = Object.values(totals).reduce((sum, t) => sum + t.bytes, 0);
  const share = (part, whole) => `${((100 * part) / (whole || 1)).toFixed(1)}%`;
  console.table(Object.fromEntries(Object.entries(totals).map(([kind, t]) => [kind, {
    requests: t.requests,
    'share of requests': share(t.requests, lines.length),
    'share of bytes': share(t.bytes, bytes),
  }])));
  console.log('Most repeated:', worstUrls);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main(process.argv[2]);
```

Run it with `node crawlWaste.js fetches.jsonl`. It prints a table with the share of requests and bytes for each kind, then the ten most repeated URLs. Read that list first. In Cloudflare's data, 100 crawler and site pairs out of roughly 714,000 caused 51% of the loop repeats, and your own loops are probably just as concentrated: one paging bug, or one retry wrapper inside another.

My first version had a bug that a test caught. It stored every response as "the last answer", so a 304 replaced the page it had just confirmed and the next full download looked new. The `remember` function now keeps only settled answers. These are two of the four tests:

```js
test('a 304 does not hide the page it confirmed', () => {
  assert.deepEqual(kinds([
    hit(0, '/a', 200, 'v1'), hit(HOUR, '/a', 304), hit(2 * HOUR, '/a', 200, 'v1'),
  ]), { useful: 2, unchanged: 1 });
});

test('a retry after a server error is legitimate even if the page is the same', () => {
  assert.deepEqual(kinds([
    hit(0, '/a', 200, 'v1'), hit(HOUR, '/a', 503), hit(HOUR + 5_000, '/a', 200, 'v1'),
  ]), { useful: 3 });
});
```

`hit` builds a log entry from a time, path, status and hash, and `kinds` returns the request count per kind.

## Can't conditional requests fix this?

Partly. You send back the `ETag` or `Last-Modified` value from last time, and the server replies with an empty 304 if nothing changed. Cloudflare found this works nine times in ten for static files and about one time in ten for web pages. Only 16% of the pages servers sent to crawlers had a `Last-Modified` date, and about 60% of those dates were within five seconds of the request, so they recorded when the page was generated.

I tried it on 40 public pages and 10 static files on 20 December. Each one was fetched, requested again about 75 seconds later with whatever validators it had sent, and fetched in full again after 21 minutes.

| | Pages | Static files |
|---|---|---|
| Returned 200 | 37 of 40 | 10 of 10 |
| Sent an ETag or Last-Modified | 20 of 37 | 10 of 10 |
| Answered 304 when asked | 15 of 20 | 10 of 10 |
| Same text after 21 minutes | 29 of 37 | 10 of 10 |

My pages did much better than Cloudflare's one in ten, and the sample explains why. I picked mostly documentation, project sites and news front pages, and documentation is often static HTML. Don't expect 15 of 20 from online shops.

The other 17 pages sent no validator at all, and 14 of them had the same text 21 minutes later. For those, the only way to save a request is to not send it. Two more pages, on gov.uk and gymshark.com, sent a new ETag although the text was identical, so the conditional request downloaded everything again.

## Decide before you fetch

This planner handles all four kinds. It remembers dead URLs, reads robots.txt once a day, sends validators when it has them, and doubles the wait each time a page comes back unchanged. A change resets the wait to the minimum.

```js
// planFetch.js
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const DEAD_TTL = { 301: 30 * DAY, 308: 30 * DAY, 404: 7 * DAY, 410: 30 * DAY, 403: 6 * HOUR };
const MIN_INTERVAL = HOUR;
const MAX_INTERVAL = DAY;

function nextInterval(known, changed) {
  if (!known?.interval || changed) return MIN_INTERVAL;
  return Math.min(known.interval * 2, MAX_INTERVAL);
}

function waitTime(url, known) {
  if (new URL(url).pathname === '/robots.txt') return DAY;
  return DEAD_TTL[known.status] ?? known.interval;
}

export function planFetch(memory, url, now = Date.now()) {
  const known = memory.get(url);
  if (!known) return { fetch: true, headers: {} };
  if (now - known.at < waitTime(url, known)) return { fetch: false, known };
  const headers = {};
  if (known.etag) headers['if-none-match'] = known.etag;
  if (known.lastModified) headers['if-modified-since'] = known.lastModified;
  return { fetch: true, headers };
}

export function rememberResponse(memory, url, { status, headers }, hash, now = Date.now()) {
  if (status === 429 || status >= 500) return memory.delete(url);
  const known = memory.get(url);
  const changed = status !== 304 && hash !== known?.hash;
  const interval = nextInterval(known, changed);
  if (status === 304) return memory.set(url, { ...known, at: now, interval });
  return memory.set(url, {
    at: now,
    status,
    hash,
    interval,
    etag: headers.get('etag'),
    lastModified: headers.get('last-modified'),
  });
}
```

The wrapper that ties it to the logger:

```js
// politeFetch.js
import { loggedFetch } from './fetchLog.js';
import { planFetch, rememberResponse } from './planFetch.js';

export async function politeFetch(memory, url, init = {}) {
  const plan = planFetch(memory, url);
  if (!plan.fetch) return { skipped: true };
  const { response, body, hash } = await loggedFetch(url, {
    ...init,
    headers: { ...init.headers, ...plan.headers },
  });
  rememberResponse(memory, url, response, hash);
  return { skipped: false, status: response.status, body };
}
```

`memory` is a `Map`. Save it between runs with `JSON.stringify([...memory])`, or keep the same fields in SQLite.

The waiting times are my choices, so adjust them. Pay attention to 403. Cloudflare saw a normal page after a 403 or 404 only about 1% of the time within a week, but those are identified crawlers that sites block on purpose. If your scraper gets a 403 because one proxy IP was flagged, a different session may work right away. In that case treat it as a failure and not as a dead URL.

If your job runs hourly, set `MIN_INTERVAL` a few minutes under an hour. Otherwise a run that starts two seconds early skips everything.

## What it saves and what it costs

I tested the planner on a synthetic week: 50 product pages checked every hour, where 10 change often (a 20% chance per hour), 34 change rarely (1%), and 6 have been removed. A paging bug requests the first list page four times per run. These are the averages over three random seeds:

| | Every URL, every hour | With the planner |
|---|---|---|
| Requests | 9,240 | 1,384 |
| Data downloaded | 956 MB | 159 MB |
| Wasted requests | 93% | 62% |
| Price changes never seen | 0 | 93 of 394 |
| Average delay on slow pages | 0 h | 8 h |

Requests fall by 85%. The planner also misses almost a quarter of the changes, because a fast page changed twice between two visits. When it does catch a change on a slow page, it's 8 hours late on average and 23 at worst.

Whether that's acceptable depends on the job. A weekly report on competitor prices won't notice. An alert for price drops will, so set `MAX_INTERVAL` to two or three hours for those URLs and accept more wasted requests. Cloudflare makes the same point about crawlers that watch a live score: if nothing tells you when the answer changes, all you can do is keep asking.

The remaining 62% looks bad next to Cloudflare's 32%, but the two aren't comparable. My simulation revisits the same 50 pages all week, while a real crawler spends much of its time on pages it has never seen.

## When the source can tell you what's new

The cheapest request is one where the source filters for you. Before scheduling page fetches, check for a sitemap with honest `lastmod` dates, an RSS feed, or an API with a `since` parameter.

Social profiles rarely offer that, which is why our [Twitter (X) User Tweets Scraper](https://apify.com/xtdata/twitter-x-user-tweets-scraper?fpr=7hce1m) has an `onlyNewTweets` option. Give each schedule its own `monitorName`, and later runs return only tweets that earlier runs haven't returned. It runs on [Apify](https://apify.com/?fpr=7hce1m), so the state lives in your account and you don't need the code above for it.

For everything else, log a week of requests before you change anything. The table will show whether you have a loop to fix or a schedule to relax.

## References

1. [Anant Jain and Oscar Chen, "So much crawling goes to waste", Cloudflare Blog (16 December 2026)](https://blog.cloudflare.com/crawler-waste-freshness/)
2. [RFC 9110, section 13: Conditional Requests](https://www.rfc-editor.org/rfc/rfc9110.html#name-conditional-requests)
3. [RFC 9309: Robots Exclusion Protocol](https://www.rfc-editor.org/rfc/rfc9309.html)
4. [Node.js test runner](https://nodejs.org/api/test.html)
