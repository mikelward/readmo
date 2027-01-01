// Parse publisher HTML into a linkedom document, refusing pages whose tags are
// nested too deeply to process.
//
// The time linkedom, its parser and Readability take grows with the square of
// how deeply a page is nested, or worse, so a small hostile page could otherwise
// use up an Edge Function's CPU allowance. Every parseHTML() call on publisher HTML
// goes through here.
//
// The scan runs before the document is built, because building it is already
// slow. It uses the same major of htmlparser2 as linkedom does: another major
// closes some tags differently, and would measure a different tree from the one
// linkedom builds. parseHtml.test.ts checks that the two versions match.

import { Parser } from 'htmlparser2';
import { parseHTML } from 'linkedom';

/** Deepest element allowed. Ordinary pages stay under about 50. */
export const MAX_DEPTH = 256;

/** Most total nesting allowed: the sum of every element's depth, which is what
 * the processing time follows. A 3 MB Wikipedia article is about a third of it. */
export const MAX_TOTAL_DEPTH = 1_000_000;

/** Whether `html` is nested within both limits. Stops reading at the first
 * element past either, so the cost stays linear. */
export function isNestingAllowed(html: string): boolean {
  let depth = 0;
  let total = 0;
  let allowed = true;
  const parser = new Parser({
    onopentagname() {
      depth += 1;
      total += depth;
      if (allowed && (depth > MAX_DEPTH || total > MAX_TOTAL_DEPTH)) {
        allowed = false;
        parser.pause();
      }
    },
    onclosetag() {
      depth -= 1;
    },
  });
  parser.write(html);
  if (allowed) parser.end();
  return allowed;
}

/**
 * Parse publisher HTML.
 *
 * @param html     The raw HTML.
 * @param baseUrl  The document's URL, for resolving relative links.
 * @returns The document, or `null` when it is nested too deeply or can't be
 *          parsed. Both are logged without the page's content or URL.
 */
export function parsePublisherHtml(html: string, baseUrl?: string): Document | null {
  if (!isNestingAllowed(html)) {
    console.warn(`parseHtml: skipped ${html.length} chars of HTML nested too deeply`);
    return null;
  }
  try {
    const { document } = (
      baseUrl ? parseHTML(html, { location: new URL(baseUrl) }) : parseHTML(html)
    ) as unknown as { document: Document };
    return document;
  } catch (err) {
    // The type only: a message can quote the URL, which may carry a token.
    console.warn(`parseHtml: parse failed: ${err instanceof Error ? err.name : 'unknown'}`);
    return null;
  }
}
