// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { decodeBody } from './charset.ts';

const latin1 = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'));
const utf8 = (s: string) => new TextEncoder().encode(s);

describe('decodeBody', () => {
  it('uses the HTTP charset', () => {
    expect(decodeBody(latin1('<p>Café</p>'), 'text/html; charset=ISO-8859-1')).toBe('<p>Café</p>');
    expect(decodeBody(latin1('Café'), 'text/html; Charset="iso-8859-1"')).toBe('Café');
  });

  it('uses the XML declaration when HTTP names no charset', () => {
    const xml = '<?xml version="1.0" encoding=\'ISO-8859-1\'?><t>Müller</t>';
    expect(decodeBody(latin1(xml), 'application/rss+xml')).toBe(xml);
  });

  it('uses an HTML meta charset, in either form', () => {
    for (const meta of [
      '<meta charset="windows-1252">',
      '<meta http-equiv="Content-Type" content="text/html; charset=windows-1252">',
    ]) {
      expect(decodeBody(latin1(`${meta}<p>señor</p>`), 'text/html')).toBe(`${meta}<p>señor</p>`);
    }
  });

  it('decodes UTF-16 by its byte-order mark', () => {
    const le = new Uint8Array([0xff, 0xfe, ...Buffer.from('<t>é</t>', 'utf16le')]);
    expect(decodeBody(le, null)).toBe('<t>é</t>');
  });

  it('keeps valid UTF-8 as UTF-8 even when mislabeled', () => {
    expect(decodeBody(utf8('Café — ok'), 'text/xml; charset=ISO-8859-1')).toBe('Café — ok');
  });

  it('falls back to lossy UTF-8 for an unknown or missing charset', () => {
    expect(decodeBody(latin1('Café'), 'text/html; charset=nonsense')).toBe('Caf\ufffd');
    expect(decodeBody(latin1('Café'), null)).toBe('Caf\ufffd');
  });
});
