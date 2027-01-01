// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  isNestingAllowed,
  MAX_DEPTH,
  MAX_TOTAL_DEPTH,
  parsePublisherHtml,
} from './parseHtml.ts';
import { extractArticle } from './fulltext.ts';
import { upgradeRedditThumbnails } from './redditImages.ts';

const nested = (tag: string, depth: number, inner = '') =>
  `<${tag}>`.repeat(depth) + inner + `</${tag}>`.repeat(depth);

/** Far past the limits: without them these tests time out. */
const HOSTILE_DEPTH = 300_000;

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('isNestingAllowed', () => {
  it('allows exactly the maximum depth and no more', () => {
    expect(isNestingAllowed(nested('div', MAX_DEPTH))).toBe(true);
    expect(isNestingAllowed(nested('div', MAX_DEPTH + 1))).toBe(false);
  });

  it('allows exactly the maximum total depth and no more', () => {
    // 100 nested elements add up to 5,050, and a lone one adds 1.
    const branches = Math.floor(MAX_TOTAL_DEPTH / 5050);
    const page =
      nested('div', 100).repeat(branches) +
      '<i></i>'.repeat(MAX_TOTAL_DEPTH - branches * 5050);
    expect(isNestingAllowed(page)).toBe(true);
    expect(isNestingAllowed(`${page}<i></i>`)).toBe(false);
  });

  it('counts tags that are never closed', () => {
    expect(isNestingAllowed('<b>'.repeat(MAX_DEPTH + 1))).toBe(false);
  });

  it('does not count void elements or implicitly closed ones as nesting', () => {
    expect(isNestingAllowed('<br><img src="a">'.repeat(5_000))).toBe(true);
    expect(isNestingAllowed(`<ul>${'<li>one'.repeat(5_000)}</ul>`)).toBe(true);
    expect(isNestingAllowed('<p>one'.repeat(5_000))).toBe(true);
  });

  it('does not count tags written inside scripts or comments', () => {
    const tags = '<div>'.repeat(MAX_DEPTH * 2);
    expect(isNestingAllowed(`<script>"${tags}"</script>`)).toBe(true);
    expect(isNestingAllowed(`<!-- ${tags} -->`)).toBe(true);
  });

  // Newer htmlparser2 majors close these by themselves; linkedom's nests them.
  it.each(['a', 'form'])('measures nested <%s> as the document nests it', (tag) => {
    const html = `<html><body>${nested(tag, 50, 'x')}</body></html>`;
    let depth = 0;
    const doc = parsePublisherHtml(html)!;
    for (let el = doc.body.firstElementChild; el; el = el.firstElementChild) depth += 1;
    expect(depth).toBe(50);
    expect(isNestingAllowed(nested(tag, MAX_DEPTH + 1))).toBe(false);
  });
});

it('scans with the version of htmlparser2 that linkedom parses with', () => {
  const lock = JSON.parse(
    readFileSync(fileURLToPath(new URL('../../../package-lock.json', import.meta.url)), 'utf8'),
  ) as { packages: Record<string, { version: string }> };
  // npm nests a copy under linkedom only when it can't share the top-level one.
  expect(lock.packages['node_modules/htmlparser2']).toBeDefined();
  expect(lock.packages['node_modules/linkedom/node_modules/htmlparser2']).toBeUndefined();
});

describe('parsePublisherHtml', () => {
  it('resolves relative links against the base URL', () => {
    const doc = parsePublisherHtml(
      '<html><body><p>Hello</p></body></html>',
      'https://example.com/news/',
    );
    expect(doc!.querySelector('p')!.textContent).toBe('Hello');
    expect(doc!.baseURI).toBe('https://example.com/news/');
  });

  it('returns null and logs when the base URL is invalid, without quoting it', () => {
    expect(parsePublisherHtml('<p>Hello</p>', 'not a url')).toBeNull();
    expect(console.warn).toHaveBeenCalledOnce();
    expect(vi.mocked(console.warn).mock.calls[0].join(' ')).not.toContain('not a url');
  });

  it('refuses hostile nesting and logs it', () => {
    expect(parsePublisherHtml(nested('div', HOSTILE_DEPTH))).toBeNull();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('nested too deeply'));
  });
});

describe('callers, given hostile nesting', () => {
  it('extractArticle finds no article', () => {
    const page = `<html><body><p>${'Some prose. '.repeat(100)}</p>${nested('div', HOSTILE_DEPTH)}</body></html>`;
    expect(extractArticle(page, 'https://example.com/a')).toBeNull();
  });

  it('upgradeRedditThumbnails leaves the body unchanged', () => {
    const body = `<a href="https://i.redd.it/a.jpg">[link]</a>${nested('div', HOSTILE_DEPTH)}`;
    expect(upgradeRedditThumbnails(body)).toBe(body);
  });
});
