/**
 * SMS text: GSM-7 transliteration and part counting (3GPP TS 23.038).
 *
 * Avisa sends SMS in the GSM-7 basic set only, without accents: every handset shows it,
 * and a single character outside GSM-7 would switch the whole message to UCS-2, where a
 * part holds 70 characters instead of 160. toGsm7() turns any text into that set
 * (ã -> a, ç -> c, « » -> ", € -> EUR ...); smsParts() counts the parts a text takes.
 *
 * Both the template path (TemplateService, T1.5) and the raw-text path of
 * POST /notifications (T1.3) go through toGsm7().
 */

/** One part: 160 septets; concatenated, 153 each (the rest is the UDH header). */
export const GSM7_SINGLE = 160;
export const GSM7_PER_PART = 153;
export const UCS2_SINGLE = 70;
export const UCS2_PER_PART = 67;

/** The GSM-7 basic character set (one septet each). */
const BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?' +
  '¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
/** The extension table: two septets each (an escape, then the character). */
const EXTENSION = '\f^{}\\[~]|€';

const BASIC_SET = new Set(BASIC);
const EXTENSION_SET = new Set(EXTENSION);

/**
 * What toGsm7() keeps as it is: letters without accents, digits, space, line feed and
 * the basic set's punctuation. The basic set's accented letters (é, à, Ç ...) and Greek
 * capitals are left out on purpose: Avisa's SMS have no accents at all.
 */
const KEPT = new Set(
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 \n' +
    '!"#%&\'()*+,-./:;<=>?@_$£¥§¡¿',
);

/** Characters with a replacement of their own; the rest lose their accents (NFD). */
const REPLACEMENTS: Record<string, string> = {
  // Quotation marks
  '«': '"',
  '»': '"',
  '“': '"',
  '”': '"',
  '„': '"',
  '‟': '"',
  '″': '"',
  '‘': "'",
  '’': "'",
  '‚': "'",
  '‛': "'",
  '′': "'",
  '`': "'",
  '´': "'",
  // Dashes, ellipsis, bullets
  '‐': '-',
  '‑': '-',
  '‒': '-',
  '–': '-',
  '—': '-',
  '―': '-',
  '−': '-',
  '…': '...',
  '•': '-',
  '·': '.',
  // Spaces (no-break, narrow, thin ...) and tabs
  '\t': ' ',
  '\u00a0': ' ',
  '\u2007': ' ',
  '\u2009': ' ',
  '\u200a': ' ',
  '\u202f': ' ',
  '\u3000': ' ',
  // Ordinals and degrees: nº 5 -> no 5, 1ª -> 1a
  º: 'o',
  ª: 'a',
  '°': 'o',
  // The extension table costs two septets and some handsets show it badly.
  '€': 'EUR',
  '[': '(',
  ']': ')',
  '{': '(',
  '}': ')',
  '\\': '/',
  '|': '/',
  '~': '-',
  '^': "'",
  // Letters that do not decompose
  ß: 'ss',
  æ: 'ae',
  Æ: 'AE',
  œ: 'oe',
  Œ: 'OE',
  ø: 'o',
  Ø: 'O',
  ł: 'l',
  Ł: 'L',
  đ: 'd',
  Đ: 'D',
  ð: 'd',
  Ð: 'D',
  þ: 'th',
  Þ: 'Th',
  ı: 'i',
};

/** Shown in place of a character with no GSM-7 equivalent (an emoji, a CJK letter ...). */
export const UNKNOWN_CHARACTER = '?';

/** Zero-width and invisible characters: dropped. */
const INVISIBLE = /[\u200b-\u200d\u2060\ufeff\u00ad]/gu;

function transliterate(char: string): string {
  if (KEPT.has(char)) return char;
  const replacement = REPLACEMENTS[char];
  if (replacement !== undefined) return replacement;
  // ã -> a + combining tilde -> a. A letter whose base is kept is the letter, unaccented.
  const base = char.normalize('NFD').replace(/\p{M}/gu, '');
  if (base !== char && base !== '' && Array.from(base).every((c) => KEPT.has(c))) return base;
  if (/\p{M}/u.test(char)) return ''; // a stray combining mark
  return UNKNOWN_CHARACTER;
}

/**
 * The text in the GSM-7 basic set, without accents. Line breaks become \n, other control
 * characters are dropped, and anything without an equivalent becomes "?".
 */
export function toGsm7(text: string): string {
  const cleaned = text
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(INVISIBLE, '')
    // Control characters (except \n and \t, which transliterate() handles) carry nothing.
    .replace(/[\p{Cc}]/gu, (char) => (char === '\n' || char === '\t' ? char : ''));
  let out = '';
  for (const char of cleaned) out += transliterate(char);
  return out;
}

export type SmsEncoding = 'gsm7' | 'ucs2';

export interface SmsSize {
  encoding: SmsEncoding;
  /** Septets (GSM-7) or UTF-16 code units (UCS-2). */
  units: number;
  parts: number;
}

function gsm7Septets(char: string): number | null {
  if (BASIC_SET.has(char)) return 1;
  if (EXTENSION_SET.has(char)) return 2;
  return null;
}

/**
 * How big a text is as an SMS: its encoding, its size and its number of parts. Works on
 * any text: GSM-7 when every character is in the basic set or the extension table (an
 * extension character costs two septets and is never split across parts), UCS-2
 * otherwise (70 code units in one part, 67 per part when concatenated, a surrogate pair
 * never split).
 */
export function smsSize(text: string): SmsSize {
  const chars = Array.from(text); // by code point: a surrogate pair is one character
  const septets = chars.map(gsm7Septets);
  if (septets.every((n): n is number => n !== null)) {
    return { encoding: 'gsm7', ...pack(septets, GSM7_SINGLE, GSM7_PER_PART) };
  }
  return {
    encoding: 'ucs2',
    ...pack(
      chars.map((char) => char.length),
      UCS2_SINGLE,
      UCS2_PER_PART,
    ),
  };
}

/** The GSM-7 characters (septets) that fit in this many parts: 160, then 153 each. */
export function gsm7Capacity(parts: number): number {
  return parts <= 1 ? GSM7_SINGLE : parts * GSM7_PER_PART;
}

/** The number of parts a text takes as an SMS (see smsSize). An empty text is one part. */
export function smsParts(text: string): number {
  return smsSize(text).parts;
}

function pack(
  sizes: readonly number[],
  single: number,
  perPart: number,
): { units: number; parts: number } {
  const units = sizes.reduce((sum, size) => sum + size, 0);
  if (units <= single) return { units, parts: 1 };
  // Concatenated: fill each part, never splitting one character's units between two.
  let parts = 1;
  let used = 0;
  for (const size of sizes) {
    if (used + size > perPart) {
      parts += 1;
      used = 0;
    }
    used += size;
  }
  return { units, parts };
}
