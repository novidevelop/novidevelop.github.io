---
layout: post
title: "How Anti-Scraping Fonts Work Under the Hood, and How to Detect Them in Node.js With fontkit"
date: 2026-12-30 09:00:00 +0700
permalink: /web-scraping/detect-shieldfont-sans-ai-fontkit-nodejs/
categories: [Web Scraping, Developer Guides, Node.js]
tags: [Fonts, OpenType, GSUB, fontkit, Data Quality, Node.js]
author: Novi Develop
description: "ShieldFont swaps words through OpenType ligatures and Sans AI remaps every character. We shaped 29 words with ShieldFont's real web font: 12 collapsed into a single glyph, against 0 with Arial. A fontkit script that flags these fonts so your crawler can skip the page."
---

Two fonts made the news this year for hiding text from scrapers. ShieldFont, an AGPL-licensed project from S&A Studio and Playtype, changes about a quarter of the words a page shows compared with the words in its HTML. Sans AI, launched by RMIT University on 2 December 2026, scrambles every character so copied text is nonsense. In both cases, a scraper that reads the DOM collects text that doesn't match what readers see.

I wanted to understand the mechanics well enough to detect them in a crawler, so pages using them can be skipped instead of polluting a dataset. This post explains the two OpenType features involved, shows a measurement on ShieldFont's actual web font, and gives a small Node.js detector built on `fontkit`.

## Two places a font can lie

When a browser renders text, two steps happen inside the font:

1. cmap lookup. Each Unicode code point maps to a glyph ID. Normally `U+0061` ("a") maps to the glyph that draws an "a".
2. Shaping with GSUB. The glyph sequence goes through substitution rules. This is how "f" + "i" becomes a single "fi" ligature glyph, or how Arabic letters pick their joined forms.

Sans AI works at step 1. RMIT says each character is "swapped for a random, hidden code that only your document's unique copy of the font can turn back into the right shape." The HTML holds unusual code points, and the cmap of that document's font maps them to the right letter shapes.

ShieldFont works at step 2. Its GSUB table contains ligature rules that take a whole word, like `d a u g h t e r`, and replace it with one glyph whose outline draws a different word. The project's wiki describes a "fire-then-revert" design: the ligatures fire, then a chained-context pass reverts any substitution that sits next to other letters, so only whole words are swapped. The Register's demo turned "good luck reading this, you useless robot" into "good comfort reading this, you yellow barrier" in the HTML.

## A measurement on the real font

ShieldFont's repository ships its web fonts. I downloaded `optik-a.woff2` (839 KB) and compared it with Arial using `fontkit`, which runs the same shaping a browser does. For each word in a 29-word test sentence, the script compares the shaped glyph sequence with the plain cmap sequence:

```js
import * as fontkit from 'fontkit';

const font = fontkit.openSync(process.argv[2]);
const sample = 'good luck reading this you useless robot the daughter wrote a long letter '
  + 'to her mother about the people in the city and their small houses near the river';

let changed = 0;
const words = sample.split(' ');
for (const word of words) {
  const shaped = font.layout(word).glyphs.map((glyph) => glyph.id).join(',');
  const plain = [...word].map((char) => font.glyphForCodePoint(char.codePointAt(0)).id).join(',');
  if (shaped !== plain) changed += 1;
}
console.log(`${changed}/${words.length} words shaped differently, ${font.numGlyphs} glyphs`);
```

Results:

| Font | File size | Glyphs | Words shaped differently |
|---|---|---|---|
| ShieldFont `optik-a.woff2` | 839 KB | 36,412 | 12 of 29 |
| Arial (macOS) | n/a | 3,381 | 0 of 29 |

Every changed word in ShieldFont collapsed to a single glyph: "luck", "useless", "robot", "daughter", "mother", "river" and six others. The function words ("the", "to", "and") were untouched, which fits the project's design of swapping only content words within the same grammatical pool. Twelve of 29 is about 41%; the project's stated average is around a quarter, and a short sentence full of nouns skews high.

## A detector you can run in a crawler

Glyph count and shaping behaviour are hard to hide, because they are how the trick works. The detector below loads every web font a page declares and checks three signals:

```js
// detect-font-tricks.js
import * as fontkit from 'fontkit';

const PROBE_WORDS = ['people', 'mother', 'river', 'letter', 'small', 'house', 'water', 'robot', 'city', 'number'];

export function inspectFont(buffer) {
  const font = fontkit.create(buffer);
  let collapsed = 0;
  for (const word of PROBE_WORDS) {
    const glyphs = font.layout(word).glyphs;
    if (glyphs.length === 1) collapsed += 1;
  }
  const letters = 'abcdefghijklmnopqrstuvwxyz'.split('');
  const missingLatin = letters.filter((char) => font.glyphForCodePoint(char.codePointAt(0)).id === 0).length;
  return { glyphs: font.numGlyphs, collapsed, missingLatin };
}

export function verdict({ glyphs, collapsed, missingLatin }) {
  if (collapsed >= 2) return 'word-substitution';          // ShieldFont-style
  if (missingLatin >= 20) return 'remapped-characters';     // letters live elsewhere, Sans AI-style
  if (glyphs > 20000) return 'suspicious-size';
  return 'normal';
}
```

On ShieldFont's `optik-a.woff2`, 8 of the 10 probe words collapsed to one glyph and the verdict was `word-substitution`. Arial and Georgia collapsed none and came back `normal`.

The second check deserves a note. A font that remaps characters to hidden codes often has no glyph for plain `a` to `z`, because the page never uses them. A normal Latin text font has all 26. I haven't run Sans AI's font (RMIT doesn't publish it as a standalone file; it's generated per document by the Chrome extension), so treat that rule as a reasonable guess you should confirm on real pages.

To use it in a crawler, collect font URLs from the page's CSS and run each one:

```js
import { inspectFont, verdict } from './detect-font-tricks.js';

const FONT_URL = /url\((['"]?)(.+?)\1\)/g;

export async function checkPageFonts(css, baseUrl) {
  const results = [];
  for (const block of css.match(/@font-face\s*{[^}]*}/g) ?? []) {
    for (const [, , src] of block.matchAll(FONT_URL)) {
      const buffer = src.startsWith('data:')
        ? Buffer.from(src.split(',')[1], 'base64')
        : Buffer.from(await (await fetch(new URL(src, baseUrl))).arrayBuffer());
      try {
        const info = inspectFont(buffer);
        results.push({ src: src.slice(0, 60), ...info, verdict: verdict(info) });
      } catch (error) {
        results.push({ src: src.slice(0, 60), error: error.message });
      }
    }
  }
  return results;
}
```

Pass it the text of the page's `<style>` blocks and any linked stylesheets. A WOFF2 file is about 800 KB in ShieldFont's case, so cache results per font URL and run the check only on text-heavy pages.

## What to do when it fires

Skip the page and log it. Both fonts can be defeated: ShieldFont's own white paper says a screenshot run through OCR reads the true text, and a scraper that downloads the font and maps its ligatures back could decode it. RMIT says the same about OCR for Sans AI. Building either of those means working around a clear signal from the author that they don't want their text collected, and I don't think a production crawler should do that. A detector that drops these pages keeps your dataset clean and respects the request.

For the data most of our users collect, this rarely comes up. TikTok captions, X posts and YouTube transcripts come back as structured fields, not rendered text. If that's your use case, [Ultimate TikTok Scraper](https://apify.com/novi/tiktok-scraper-ultimate?fpr=7hce1m), [X.com Twitter API Scraper](https://apify.com/xtdata/twitter-x-scraper?fpr=7hce1m) and [YouTube Transcript API](https://apify.com/novi/youtube-transcript-api?fpr=7hce1m) return JSON, and new [Apify](https://apify.com/?fpr=7hce1m) accounts include monthly free credit.

## References

1. [ShieldFont repository and wiki](https://github.com/isaqueseneda/shieldfont)
2. [The Register: Open source project fools AI scrapers with poisoned font (30 July 2026)](https://www.theregister.com/a/5281303)
3. [RMIT: Sans AI, the machine resistant font](https://www.rmit.edu.au/about/schools-colleges/media-and-communication/industry/sans-ai)
4. [fontkit on npm](https://www.npmjs.com/package/fontkit)
5. [OpenType GSUB table specification](https://learn.microsoft.com/en-us/typography/opentype/spec/gsub)
