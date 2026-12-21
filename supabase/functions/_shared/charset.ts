// Decode a fetched page or feed to text in the character set it was written in.
// Plain TypeScript, no dependencies: shared by the Edge Functions and vitest.

/** How far into a document to look for an XML declaration or `<meta charset>`
 * (the HTML standard's own 1024-byte prescan). */
const DECLARATION_BYTES = 1024;

/**
 * Decode `bytes`, sent with `contentType`.
 *
 * Valid UTF-8 always wins: servers often stamp a default `charset=ISO-8859-1`
 * on UTF-8 feeds, and text in another 8-bit set is almost never valid UTF-8 by
 * chance. Otherwise: byte-order mark, then HTTP charset, then the document's own
 * declaration. With none of those (or an unknown one), it's UTF-8 with
 * replacement characters.
 */
export function decodeBody(bytes: Uint8Array, contentType: string | null): string {
  const label = bomCharset(bytes);
  if (label) return new TextDecoder(label).decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Not UTF-8, which is what this asks: use what the sender declared.
  }
  for (const declared of [httpCharset(contentType), documentCharset(bytes)]) {
    if (!declared) continue;
    try {
      return new TextDecoder(declared).decode(bytes);
    } catch {
      console.debug('charset: ignoring an unsupported declared charset');
    }
  }
  return new TextDecoder().decode(bytes);
}

function bomCharset(b: Uint8Array): string | null {
  if (b[0] === 0xff && b[1] === 0xfe) return 'utf-16le';
  if (b[0] === 0xfe && b[1] === 0xff) return 'utf-16be';
  return null;
}

function httpCharset(contentType: string | null): string | null {
  return contentType?.match(/;\s*charset\s*=\s*["']?([\w.:-]+)/i)?.[1] ?? null;
}

/** The charset named by `<?xml … encoding="…"?>` or an HTML `<meta>`. */
function documentCharset(bytes: Uint8Array): string | null {
  // Every supported 8-bit charset keeps ASCII, so the declaration reads as Latin-1.
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, DECLARATION_BYTES));
  return (
    head.match(/^\s*<\?xml[^>]*?\sencoding\s*=\s*["']([\w.:-]+)/i)?.[1] ??
    head.match(/<meta[^>]*?\scharset\s*=\s*["']?([\w.:-]+)/i)?.[1] ??
    head.match(/<meta[^>]*?\scontent\s*=\s*["'][^"'>]*?charset=([\w.:-]+)/i)?.[1] ??
    null
  );
}
