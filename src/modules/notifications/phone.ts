/**
 * Recipient phone numbers for SMS: São Tomé and Príncipe mobile numbers only, stored in
 * E.164 (+2399912345).
 *
 * The national numbering plan has 7 digits: mobile numbers start with 9, fixed lines
 * with 2. Only mobile numbers can receive an SMS, so fixed lines are refused here rather
 * than failing later at Unitel. Foreign numbers are refused: Unitel's A2P service is for
 * the national network.
 *
 * Accepted input: the 7 national digits, or them with the country code as +239, 00239
 * or 239, with spaces, dots, dashes or parentheses between digits.
 */

export const STP_COUNTRY_CODE = '239';

const SEPARATORS = /[\s.\-()]/g;
const MOBILE = /^9\d{6}$/;

export type PhoneProblem = 'invalid' | 'fixed-line' | 'foreign';

export type PhoneResult = { ok: true; e164: string } | { ok: false; problem: PhoneProblem };

export function normalizeStpPhone(input: string): PhoneResult {
  const compact = input.trim().replace(SEPARATORS, '');
  let national: string;
  if (/^\+\d+$/.test(compact) || /^00\d+$/.test(compact)) {
    const digits = compact.startsWith('+') ? compact.slice(1) : compact.slice(2);
    if (!digits.startsWith(STP_COUNTRY_CODE)) return { ok: false, problem: 'foreign' };
    national = digits.slice(STP_COUNTRY_CODE.length);
  } else if (/^\d{10}$/.test(compact) && compact.startsWith(STP_COUNTRY_CODE)) {
    national = compact.slice(STP_COUNTRY_CODE.length);
  } else if (/^\d+$/.test(compact)) {
    national = compact;
  } else {
    return { ok: false, problem: 'invalid' };
  }

  if (MOBILE.test(national)) return { ok: true, e164: `+${STP_COUNTRY_CODE}${national}` };
  if (/^2\d{6}$/.test(national)) return { ok: false, problem: 'fixed-line' };
  return { ok: false, problem: 'invalid' };
}

/** Shown to the caller, in pt-PT. */
export const PHONE_PROBLEM_MESSAGES: Record<PhoneProblem, string> = {
  invalid:
    'Número de telefone inválido: indique um número móvel de São Tomé e Príncipe (ex.: +239 991 2345).',
  'fixed-line': 'Este número é de uma linha fixa: só números móveis podem receber SMS.',
  foreign: 'Só são aceites números de São Tomé e Príncipe (+239).',
};
