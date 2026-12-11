---
layout: post
title: "Zero Items Is Not an Answer: An Empty-Result Classifier for Node.js Scrapers"
date: 2026-12-11 10:00:00 +0700
permalink: /web-scraping/empty-result-classifier-nodejs-scraper/
categories: [Web Scraping, Developer Guides, Node.js]
tags: [Data Quality, Retries, Cheerio, Node.js, Apify, Testing]
author: Novi Develop
description: "An HTTP 200 with a complete page and zero items can mean empty, blocked, or behind an interstitial. A small Node.js classifier that tells them apart, retries only the fake empties, and keeps an honest empty at one request."
---

On Apify's blog last week, Oleg Naryzhnykh described a release gate where his Reddit actor scored 100% success across 50 runs. Thirteen of those runs returned an empty dataset. When he replayed the empty scenarios, ten came back full on both replays, and two more turned out to be profiles hidden behind Reddit's "over 18?" screen. Only one of the thirteen was really empty. After the fix, the same 50 scenarios returned 2,545 items instead of 1,354.

The pages behind those empties were not broken. They came back as HTTP 200, with a closing `</html>` tag, and with no post nodes in them. His actor already rejected truncated bodies, so nothing caught them.

I wanted the same protection in our Node.js scrapers, written so it works for more than one site. This post walks through the module I ended up with: a per-site config, a classifier with three outcomes plus a catch-all, and two tests that keep it honest.

## The four states a "0" can hide

Before writing code, list what an empty result can mean for the site you scrape. For most targets I've seen, it comes down to four cases:

| State | What the page looks like | What to do |
|---|---|---|
| Data | At least one item node | Parse and save |
| Declared empty | No items, but the site's own "nothing here" marker | Success with 0 items, no retry |
| Interstitial | Age gate, consent wall, region notice, login prompt | Don't record as a result; handle or fail |
| Impostor | No items, no marker, no known interstitial | Treat as a transient error and retry from a new session |

The key move in the original article is the second row. Most sites print something when a page is really empty: Reddit's old interface renders `<p id="noresults">` with "there doesn't seem to be anything here", and its search pages use `.search-result-group footer .info`. If you require that marker before accepting zero items, "maybe we got blocked" becomes a check you can run on the HTML.

## A config per target

Each site gets a small description of its page types. Selectors here are for old.reddit.com, taken from the article. Swap in your own target's.

```js
// targets/reddit.js
export const redditTarget = {
  items: {
    listing: '.thing.link',
    comments: '.thing.link', // the post itself renders even with zero comments
    search: '.search-result-link',
    user: '.thing',
  },
  emptyMarkers: ['#noresults', '.search-result-group footer .info'],
  interstitials: [
    { name: 'age-gate', test: ($) => /over\s*18\?/i.test($('title').first().text()) },
  ],
};
```

The comments entry is worth copying as an idea. A thread with no comments is normal, so counting comments can't tell you anything. The post at the top of the page always renders, which makes it the right thing to count.

## The classifier

```js
// classifyPage.js
import * as cheerio from 'cheerio';

export class NotARealResultError extends Error {
  constructor(state, detail) {
    super(`${state}: ${detail}`);
    this.state = state;
  }
}

export function classifyPage(html, target, pageType, ref) {
  const $ = cheerio.load(html);
  const itemSelector = target.items[pageType];
  if ($(itemSelector).length > 0) return 'data';

  const gate = target.interstitials.find(({ test }) => test($));
  if (gate) throw new NotARealResultError('interstitial', `${gate.name} on ${pageType}:${ref}`);

  const declaredEmpty = target.emptyMarkers.some((selector) => $(selector).length > 0);
  if (declaredEmpty) return 'empty';

  throw new NotARealResultError('impostor', `no items and no empty marker on ${pageType}:${ref}`);
}
```

Call it on the raw HTML, before any of your own filters run. If the user asked for posts from the last 24 hours and the page had 25 older posts, your filter will drop all of them, and that is a correct zero. The classifier has to see the 25 posts, otherwise it will retry a page that was fine.

Interstitials are checked before the empty marker on purpose. In the Reddit case an age-gated profile had neither posts nor the marker, so the order doesn't change the result there, but on other sites a consent wall can sit on top of a page that also contains an "empty" message in its template. Naming the interstitial first gives you a clearer log line.

## One retry path, with the client's retries off

The thrown error goes into the same retry loop you already use for network failures: back off, rotate to a fresh proxy session, try again. The article points out a trap here. Many HTTP clients retry on their own. got-scraping, for example, has two built-in retries, and they fire immediately from the same address, skipping your pacing and your session rotation. Turn those off so every retry goes through one place:

```js
import { gotScraping } from 'got-scraping';

export async function fetchPage(url, session) {
  const response = await gotScraping({
    url,
    proxyUrl: session.proxyUrl,
    retry: { limit: 0 }, // our loop owns retries
  });
  return response.body;
}

export async function scrapeWithClassification({ url, target, pageType, ref, sessions, maxRetries = 3 }) {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const session = sessions.next();
    const html = await fetchPage(url, session);
    try {
      return { state: classifyPage(html, target, pageType, ref), html };
    } catch (error) {
      if (!(error instanceof NotARealResultError) || attempt === maxRetries) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2 ** attempt * 3000));
    }
  }
}
```

With three retries, a persistent impostor costs four requests and then fails the task loudly. A declared empty costs one request and succeeds. That asymmetry is the whole point, and it is easy to lose in a later refactor, so pin it down in tests.

## Two tests that protect the economics

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('impostor page fails after four requests', async () => {
  const fake = fakeSessions([impostorHtml]);
  await assert.rejects(
    scrapeWithClassification({ url: 'x', target: redditTarget, pageType: 'listing', ref: 'r/programming', sessions: fake }),
    /impostor/,
  );
  assert.equal(fake.requests, 4);
});

test('declared empty page costs one request', async () => {
  const fake = fakeSessions([emptyProfileHtml]);
  const result = await scrapeWithClassification({ url: 'x', target: redditTarget, pageType: 'user', ref: 'u/someone', sessions: fake });
  assert.equal(result.state, 'empty');
  assert.equal(fake.requests, 1);
});
```

`fakeSessions` is a stub that serves canned HTML and counts calls (mock `fetchPage` with `node:test`'s `mock.module` or inject it). Save `impostorHtml` and `emptyProfileHtml` as fixtures from real pages. If the site ever renames its empty marker, the second test breaks in CI instead of your users' runs turning into failed tasks.

## Fail the run when nothing came back

On Apify, a run that ends with every task failed should end as FAILED, so monitoring notices. A quiet SUCCEEDED with zero items wakes nobody, and an AI agent calling your actor over MCP takes that status at face value.

```js
if (stats.items === 0 && stats.failed > 0 && stats.empty === 0) {
  await Actor.fail(`All ${stats.failed} tasks failed classification; no data returned`);
}
```

After this change, the original author's gate moved from 13 empty runs (one real) to exactly one empty run, the one profile that really had no posts. Success rate was 100% both times, which is why he now tracks a second number: empty runs compared with scenarios that are known to be empty.

## The trade-off

The classifier depends on markup you don't control. If the empty marker changes, honest empties will look like impostors and fail after four requests. I accept that, for the same reason the article does: a wrong failure gets noticed within hours, while a wrong success can sit in production for months.

If you'd rather not maintain this kind of logic for social platforms, our actors return JSON from TikTok, X and YouTube, and you can check their run status and item counts the same way. Start with [Ultimate TikTok Scraper](https://apify.com/novi/tiktok-scraper-ultimate?fpr=7hce1m) or [X.com Twitter API Scraper](https://apify.com/xtdata/twitter-x-scraper?fpr=7hce1m). New [Apify](https://apify.com/?fpr=7hce1m) accounts get monthly free credit.

## References

1. [Oleg Naryzhnykh, "The empty dataset that lied", Apify Blog (30 November 2026)](https://blog.apify.com/empty-dataset-no-data-vs-blocked/)
2. [got-scraping on npm](https://www.npmjs.com/package/got-scraping)
3. [Node.js test runner](https://nodejs.org/api/test.html)
