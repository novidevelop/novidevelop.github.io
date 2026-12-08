---
layout: post
title: "Which Anti-Bot Is Blocking Your Scraper? Identify the Vendor From One HTTP Response in Node.js"
date: 2026-12-08 10:00:00 +0700
permalink: /web-scraping/identify-anti-bot-vendor-nodejs-scraper/
categories: [Web Scraping, Developer Guides, Node.js]
tags: [Anti-Bot, Cloudflare, DataDome, AWS WAF, Kasada, Akamai, PerimeterX, Node.js, Apify]
author: Novi Develop
description: "A dependency-free Node.js script that reads status codes, headers, cookies and challenge markup to tell Cloudflare, DataDome, AWS WAF, Kasada, Akamai, PerimeterX, Imperva and F5 apart, tested on 16 real sites."
---

A 403 tells you that you were blocked. It does not tell you who blocked you, and the fix depends on who. A Cloudflare 403 on a plain HTTP client usually goes away once your TLS fingerprint looks like a browser. A DataDome 403 often won't, because DataDome scores device fingerprints and behavior with a model trained for that specific customer [1]. An AWS WAF response may not even be an error code: its silent challenge comes back as HTTP 202.

[Web Scraping FYI's overview of anti-bot protections](https://webscraping.fyi/overview/anti-bot-protections/) [1] lists nine vendors and how each one detects automation. I turned the identification side of that page into a small Node.js script and ran it against 16 public sites. This post walks through the script, the results, and what each result means for the next version of your scraper.

## What each vendor leaves in the response

Anti-bot products have to keep state in the client, so they set cookies and inject scripts with recognizable names. Some also add response headers. Here are the markers I used. The vendor names and the cookie names marked [1] come from the overview page; the AWS markers come from the AWS WAF Developer Guide [2][3]; the rest are what the sites returned in my own test.

| Vendor | Headers | Cookies | Markup |
|---|---|---|---|
| AWS WAF | `x-amzn-waf-action` [2] | `aws-waf-token` [3] | `challenge.js` |
| Cloudflare | `cf-ray`, `cf-mitigated` | `__cf_bm`, `cf_clearance` | `challenges.cloudflare.com`, Turnstile |
| DataDome | `x-datadome`, `x-dd-b` | `datadome` | `captcha-delivery.com` |
| Akamai Bot Manager | | `_abck` [1], `bm_sz`, `ak_bmsc` | |
| PerimeterX / HUMAN | | `_px*` [1] (`_px3`, `_pxhd`, `_pxvid`) | `px-captcha` |
| Kasada | `x-kpsdk-*` | | `ips.js` |
| Imperva / Incapsula | `x-iinfo` | `incap_ses_*` [1], `visid_incap_*`, `reese84` [1] | `_Incapsula_Resource` |
| F5 BIG-IP ASM / Shape | | `TS01…` [1], `f5_cspm` [1] | |
| Arkose Labs | | | `arkoselabs.com`, FunCaptcha |

Vendors rename these from time to time, so keep the list in one place where you can update it.

## The detector script

It needs Node.js 20 or newer for `Headers.getSetCookie()` and has no dependencies. I ran it on Node v24.16.0.

```js
// detect-antibot.mjs
// Usage: node detect-antibot.mjs https://example.com [more urls...]
import { fileURLToPath } from 'node:url';

const SIGNATURES = [
  { vendor: 'AWS WAF', headers: [/^x-amzn-waf-action$/],
    cookies: [/^aws-waf-token$/], body: [/challenge\.js/, /awswaf/i] },
  { vendor: 'Cloudflare', headers: [/^cf-ray$/, /^cf-mitigated$/],
    cookies: [/^__cf_bm$/, /^cf_clearance$/],
    body: [/challenges\.cloudflare\.com/, /cf-turnstile/] },
  { vendor: 'DataDome', headers: [/^x-datadome/, /^x-dd-b$/],
    cookies: [/^datadome$/], body: [/captcha-delivery\.com/] },
  { vendor: 'Akamai Bot Manager', headers: [],
    cookies: [/^_abck$/, /^bm_sz$/, /^ak_bmsc$/], body: [] },
  { vendor: 'PerimeterX / HUMAN', headers: [],
    cookies: [/^_px(3|hd|vid|de)?$/], body: [/px-captcha/, /perimeterx\.net/] },
  { vendor: 'Kasada', headers: [/^x-kpsdk-/], cookies: [], body: [/ips\.js/] },
  { vendor: 'Imperva / Incapsula', headers: [/^x-iinfo$/],
    cookies: [/^incap_ses_/, /^visid_incap_/, /^reese84$/],
    body: [/_Incapsula_Resource/] },
  { vendor: 'F5 (BIG-IP ASM / Shape)', headers: [],
    cookies: [/^TS01[0-9a-f]+$/i, /^f5_cspm$/], body: [] },
  { vendor: 'Arkose Labs', headers: [], cookies: [],
    body: [/arkoselabs\.com/, /funcaptcha/i] },
];

const BROWSER_HEADERS = {
  'user-agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
  accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
  'accept-language': 'en-US,en;q=0.9',
};

function cookieNames(response) {
  return response.headers.getSetCookie().map((line) => line.split('=')[0].trim());
}

function matchVendor(signature, { headerNames, cookies, body }) {
  const hits = [
    ...headerNames.filter((h) => signature.headers.some((re) => re.test(h)))
      .map((h) => `header ${h}`),
    ...cookies.filter((c) => signature.cookies.some((re) => re.test(c)))
      .map((c) => `cookie ${c}`),
    ...signature.body.filter((re) => re.test(body)).map((re) => `body ${re.source}`),
  ];
  return hits.length ? { vendor: signature.vendor, hits } : null;
}

function looksBlocked(status, headers, body) {
  if ([403, 405, 429].includes(status)) return true;
  if (status === 202) {
    return headers.has('x-amzn-waf-action') || /challenge\.js/.test(body);
  }
  return headers.get('cf-mitigated') === 'challenge';
}

export async function detectAntiBot(url) {
  const response = await fetch(url, {
    headers: BROWSER_HEADERS,
    redirect: 'follow',
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.text()).slice(0, 200_000);
  const evidence = {
    headerNames: [...response.headers.keys()],
    cookies: cookieNames(response),
    body,
  };
  return {
    url,
    status: response.status,
    blocked: looksBlocked(response.status, response.headers, body),
    vendors: SIGNATURES.map((s) => matchVendor(s, evidence)).filter(Boolean),
  };
}

const isCli = process.argv[1] === fileURLToPath(import.meta.url);
for (const url of isCli ? process.argv.slice(2) : []) {
  try {
    console.log(JSON.stringify(await detectAntiBot(url), null, 2));
  } catch (error) {
    console.error(`${url}: ${error.message}`);
  }
}
```

`blocked` and `vendors` are separate fields on purpose. A vendor cookie on a 200 page only tells you the product is installed. It may be watching you without having decided anything yet.

Quote the URLs when you run it. zsh treats `?` as a glob, and `node detect-antibot.mjs https://www.indeed.com/jobs?q=python` fails with `no matches found` before Node even starts.

```bash
node detect-antibot.mjs 'https://www.etsy.com/search?q=mug' 'https://www.imdb.com/'
```

## Results from 16 sites

One request per URL, Node's built-in `fetch` with the Chrome headers above, from a single consumer IP on December 2, 2026. Your results will differ by IP, region and time of day.

| URL | Status | Blocked | Signals found |
|---|---|---|---|
| `indeed.com/jobs?q=python` | 403 | yes | Cloudflare: `cf-mitigated`, `cf-ray`, `__cf_bm` |
| `stockx.com` | 403 | yes | Cloudflare: `cf-ray` |
| `etsy.com/search?q=mug` | 403 | yes | DataDome: `x-datadome`, `x-datadome-cid`, `x-dd-b`, `datadome`, `captcha-delivery.com` |
| `tripadvisor.com` | 403 | yes | DataDome: same five markers |
| `realtor.com` | 429 | yes | Kasada: `x-kpsdk-ct`, `x-kpsdk-r`, `ips.js` |
| `wayfair.com` | 429 | yes | Cloudflare `cf-ray` plus PerimeterX `_pxhd`, `px-captcha` |
| `imdb.com` | 202 | yes | AWS WAF: `x-amzn-waf-action`, `challenge.js` |
| `booking.com` | 202 | yes | AWS WAF: `challenge.js` in the body, no `x-amzn-waf-action` header |
| `walmart.com/search?q=tv` | 200 | no | `ak_bmsc`, `_pxhd`, `perimeterx.net`, two `TS01…` cookies |
| `amazon.com/s?k=keyboard` | 200 | no | `ak_bmsc` |
| `bestbuy.com` | 200 | no | `bm_sz` |
| `zillow.com`, `craigslist.org`, `ticketmaster.com`, `footlocker.com` | 200 | no | nothing on the first response |

A few rows surprised me.

The Booking.com challenge came back as a 202 with the AWS challenge page in the body, but without the `x-amzn-waf-action` header that AWS documents for challenge responses [2]. The request had first gone through a 301 to a localized page. My first version of `looksBlocked` only trusted the header and marked this response as a success. If your client treats any 2xx as success, you will store a challenge page as if it were data. Check the body too.

Wayfair returned Cloudflare and PerimeterX markers on the same response. `cf-ray` alone only shows that Cloudflare sits in front as a CDN. The `px-captcha` block page shows which product made the 429 decision. Stacked vendors are common on retail sites, and the Walmart response carried Akamai, PerimeterX and F5-style cookies all at once.

Zillow, Craigslist and Foot Locker are listed under PerimeterX or DataDome on the overview page [1], but they served my first request with nothing visible. One request is not much traffic. Many of these products set their cookies from JavaScript or only step in after a pattern builds up, so a clean first response is not proof the site is unprotected.

## What to do with each result

The overview page ends with a table that maps protection type to tooling [1]. Here it is next to the vendors, with AWS details from the AWS docs:

| Detected | Start with | Notes |
|---|---|---|
| Nothing, 200 | `fetch`, `got`, Python `httpx` | Keep a check that the body has the data you expect |
| Cloudflare, `cf-mitigated: challenge` | TLS-impersonating client (`curl-cffi`, `primp`), then a real browser | The overview page says standard HTTP libraries "will not work" on protected Cloudflare pages [1] |
| AWS WAF 202 / 405 | Real browser session | 202 is the silent JS challenge and 405 is CAPTCHA [2]. The `aws-waf-token` cookie it issues expires after the configured immunity time, 300 s by default [4] |
| Imperva 403 | Browser | Imperva collects "180+ encrypted values" client-side [1] |
| Kasada 429 | Browser | Kasada uses proof-of-work challenges [1] |
| PerimeterX "Press & Hold", DataDome slider, Arkose | Stop and rethink | These are behavioral or CAPTCHA layers. A faster client won't help |
| Akamai, F5 Shape on sensitive flows | Managed API or prebuilt actor | The overview page says a scraping API is "almost always the right approach" for F5 [1] |

For AWS WAF in particular, slow down before you reach for heavier tools. Targeted Bot Control challenges a client that sends five or more requests in five minutes without a valid token, and it labels a token that shows up from more than two IPs in five minutes [5]. A scraper that solves the challenge once and then sprays that cookie across a rotating proxy pool trips the token-reuse rules. Give each token one IP and one session.

Here is a retry wrapper that uses the detector to decide instead of retrying blindly:

```js
import { detectAntiBot } from './detect-antibot.mjs';

const RETRYABLE = new Set(['AWS WAF', 'Cloudflare']);

export async function fetchOrExplain(url, attempts = 3) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = await detectAntiBot(url);
    if (!result.blocked) return result;

    const vendor = result.vendors[0]?.vendor ?? 'unknown';
    if (!RETRYABLE.has(vendor)) {
      throw new Error(`${url}: blocked by ${vendor} (HTTP ${result.status}); needs a browser or a different approach`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2 ** attempt * 5_000));
  }
  throw new Error(`${url}: still challenged after ${attempts} attempts`);
}
```

A blind retry loop against DataDome or Kasada burns IP reputation and teaches their models a little more about your traffic. Failing fast with the vendor's name in the error is cheaper. It also tells whoever reads the log which tool to reach for next.

## Where the overview page needs a pinch of salt

The page gives each vendor a bypass success rate between 94% and 98%. All of them link to pages run by one commercial scraping API, so they are vendor claims and not independent benchmarks [1]. The "easiest to hardest" ranking puts AWS WAF first and F5 Shape last, which fits what I saw, but the page has no date and some rows don't match the difficulty labels in the vendor sections. Use it as a map and measure your own targets.

## Skipping the arms race for social data

If what you need is TikTok, X or YouTube data, you can skip running browsers against these protections yourself. The actors below return JSON you can pull with `apify-client`:

```js
import { ApifyClient } from 'apify-client';

const client = new ApifyClient({ token: process.env.APIFY_TOKEN });
const run = await client.actor('novi/tiktok-scraper-ultimate').call({
  keywords: ['web scraping'],
  maxItems: 20,
});
const { items } = await client.dataset(run.defaultDatasetId).listItems();
console.log(items.length, items[0]?.desc);
```

[Ultimate TikTok Scraper](https://apify.com/novi/tiktok-scraper-ultimate?fpr=7hce1m) covers profiles, hashtags, keywords, comments and transcripts. [X.com Twitter API Scraper](https://apify.com/xtdata/twitter-x-scraper?fpr=7hce1m) handles search queries, profiles and reply threads without X API keys, and [YouTube Transcript API](https://apify.com/novi/youtube-transcript-api?fpr=7hce1m) returns timestamped subtitles. New [Apify](https://apify.com/?fpr=7hce1m) accounts get monthly free credit, which is enough to compare against what your own browser fleet costs.

## References

1. [Web Scraping FYI: Anti-Bot Protections overview](https://webscraping.fyi/overview/anti-bot-protections/)
2. [AWS WAF Developer Guide: CAPTCHA and Challenge action behavior](https://docs.aws.amazon.com/waf/latest/developerguide/waf-captcha-and-challenge-actions.html)
3. [AWS WAF Developer Guide: Token characteristics](https://docs.aws.amazon.com/waf/latest/developerguide/waf-tokens-details.html)
4. [AWS WAF Developer Guide: Setting timestamp expirations and token immunity times](https://docs.aws.amazon.com/waf/latest/developerguide/waf-tokens-immunity-times.html)
5. [AWS WAF Developer Guide: Bot Control rule group](https://docs.aws.amazon.com/waf/latest/developerguide/aws-managed-rule-groups-bot.html)
