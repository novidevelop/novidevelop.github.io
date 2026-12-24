---
layout: post
title: "Scan Your Own Site Before the Scanners Do: A Node.js Check for Exposed .env and AI Agent Config Files"
date: 2026-12-24 09:00:00 +0700
permalink: /web-scraping/scan-own-site-exposed-env-agent-config-nodejs/
categories: [Web Scraping, Developer Guides, Node.js]
tags: [Security, Secrets, AI Crawlers, Node.js, MCP, Apify]
author: Novi Develop
description: "Scanners posing as GPTBot and ClaudeBot now request .claude/.credentials.json, .codex/auth.json and .cursor/mcp.json. A dependency-free Node.js script that probes your own site for the same paths, handles soft 404s the way the scanners do, and checks build output before deploy."
---

If you build scrapers, you probably have an Apify token, a proxy password or an LLM key in a `.env` file, and maybe an MCP config for your coding agent with the same token inside. On 18 November 2026, Tin published seven weeks of logs showing scanners that ask websites for exactly those files. One of them, which they call Gecko, requests `/.claude/settings.json`, `/.cursor/mcp.json`, `/.codex/auth.json` and `/.claude/.credentials.json`, the file where Claude Code keeps its login on Linux. Another, Octopus, sends about 300 secret paths in ten seconds while rotating through 32 AI crawler user agents.

These files reach a website more often than you'd think: a static build that copies the whole project into `dist/`, a container serving the wrong folder, a docs site deployed from the repo root. The fix is to check before the scanners do. This post builds a small Node.js script for that, with no dependencies beyond Node 18.

## The paths to test

This list comes from the paths Tin observed, trimmed to the ones that matter for a scraping or agent project:

```js
// secret-paths.js
export const SECRET_PATHS = [
  '/.env', '/.env.local', '/.env.production', '/.env.development',
  '/.git/config', '/.git/HEAD',
  '/.aws/credentials',
  '/.claude/settings.json', '/.claude/settings.local.json', '/.claude/.credentials.json',
  '/.codex/auth.json', '/.gemini/settings.json',
  '/.cursor/mcp.json', '/.continue/config.json', '/mcp.json', '/.mcp.json',
  '/.dev.vars', '/.npmrc',
  '/.huggingface/token', '/.config/llm/keys.json',
  '/storage/key_value_stores/default/INPUT.json',
];
```

The last entry isn't from the report. It's the local input file the Apify CLI reads during `apify run`, and if you deploy an actor's folder as a static site by mistake, that's where test credentials end up.

## Handling soft 404s the way the scanners do

Many hosts return `200` with the home page or an app shell for any unknown path. Single-page apps do this by design. If you only check status codes, every path will look exposed.

Octopus solves this with two random paths before its scan, so it learns what "not found" looks like. We'll do the same: fetch two random paths, keep a fingerprint of each response, and only report a secret path if its response differs from those.

```js
// check-site.js
import { createHash, randomBytes } from 'node:crypto';
import { SECRET_PATHS } from './secret-paths.js';

const fingerprint = (status, body) =>
  `${status}:${createHash('sha256').update(body).digest('hex').slice(0, 16)}`;

async function fetchPath(baseUrl, path) {
  const response = await fetch(new URL(path, baseUrl), { redirect: 'manual' });
  const body = await response.text();
  return { status: response.status, body, print: fingerprint(response.status, body) };
}

async function notFoundPrints(baseUrl) {
  const probes = [0, 1].map(() => `/${randomBytes(10).toString('hex')}`);
  const results = await Promise.all(probes.map((path) => fetchPath(baseUrl, path)));
  return new Set(results.map((result) => result.print));
}

function looksLikeSecret(body) {
  return /(^|\n)\s*[A-Z_]{3,}\s*=|"(apiKey|token|accessToken|refreshToken)"\s*:|\[core\]|aws_access_key_id/i.test(body);
}

export async function checkSite(baseUrl) {
  const baseline = await notFoundPrints(baseUrl);
  const findings = [];
  for (const path of SECRET_PATHS) {
    const result = await fetchPath(baseUrl, path);
    if (result.status >= 300 || baseline.has(result.print)) continue;
    findings.push({ path, status: result.status, secretLike: looksLikeSecret(result.body), bytes: result.body.length });
  }
  return findings;
}

const target = process.argv[2];
const findings = await checkSite(target);
console.table(findings);
process.exitCode = findings.some((finding) => finding.secretLike) ? 1 : 0;
```

Run it against your own domains only:

```bash
node check-site.js https://docs.example.com/
```

An empty table means every path returned an error or the same page as a random path. A row with `secretLike: true` is an incident: delete the file from the deployment, then rotate every key in it. Tin cites a test where canary keys were used on AWS Bedrock within seconds of being exposed, so assume a leaked key is already in someone's hands.

The fingerprint check has one blind spot. If a host returns different HTML for every request (a CSRF token or timestamp in the shell), the hashes won't match and you'll get false positives. In that case, compare `bytes` against the random probes, or strip the changing part before hashing.

## Check the build output before it ships

Probing the live site catches mistakes after the fact. A check in CI catches them before:

```js
// check-build.js
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.name.startsWith('.') && entry.name !== '.well-known') yield path;
    if (entry.isDirectory()) yield* walk(path);
  }
}

const offenders = [];
for (const dir of process.argv.slice(2)) {
  for await (const path of walk(dir)) offenders.push(path);
}
if (offenders.length) {
  console.error('Dotfiles in build output:\n' + offenders.join('\n'));
  process.exit(1);
}
```

Add it after your build step: `node check-build.js dist public out`. It fails the pipeline if any dotfile other than `.well-known` would be published.

## Keep agent configs from getting there at all

Three habits cover most of the risk:

1. Add `.env*`, `.claude/settings.local.json`, `.claude/.credentials.json`, `.codex/` and `.cursor/mcp.json` to `.gitignore` in every project, including small scraper repos.
2. Pass the Apify token to MCP servers as an environment variable rather than writing it into the JSON config. The Apify MCP server reads `APIFY_TOKEN` from its environment.
3. Never put a dev server on a public address. Octopus carries 22 paths aimed at exposed Vite dev servers alone, such as `/@fs/var/task/.env`.

## Don't block by crawler name

The instinct after reading the report is to block GPTBot and ClaudeBot. That blocks the real crawlers and leaves the scanners alone, because they pick names at random from a list of 32, and 29 of those are already in the popular ai.robots.txt list. If you want a server rule, block the paths instead. For nginx:

```nginx
location ~ /\.(?!well-known/) { return 404; }
```

## Fewer secrets to leak

The less your scraping code holds, the less it can leak. When the scraping itself runs on Apify, your side keeps one token, and the proxies, browser sessions and retries stay on the platform. That's how we run TikTok and X collection with [Ultimate TikTok Scraper](https://apify.com/novi/tiktok-scraper-ultimate?fpr=7hce1m) and [X.com Twitter API Scraper](https://apify.com/xtdata/twitter-x-scraper?fpr=7hce1m). New [Apify](https://apify.com/?fpr=7hce1m) accounts include monthly free credit.

## References

1. [Tin: Octopus, Gecko and Tortoise, the scanners hunting your AI keys (18 November 2026)](https://tin.computer/blog/fake-ai-crawler-secrets-scanners)
2. [Hacker News discussion](https://news.ycombinator.com/item?id=50550461)
3. [Apify MCP server documentation](https://docs.apify.com/mcp)
