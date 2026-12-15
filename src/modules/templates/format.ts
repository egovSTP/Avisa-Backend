/**
 * Formatting for São Tomé and Príncipe, as notifications show values to people:
 * dates 14/12/2026, numbers 1 500,5 and money 1 500,00 STN.
 *
 * The thousands separator is a plain space, not the no-break space Intl uses: it must
 * survive GSM-7 (which has no no-break space) and read the same in every channel. Intl's
 * pt-PT also leaves four-digit numbers ungrouped (1500), which is not what STN amounts
 * look like on GovPay receipts.
 */

/** São Tomé and Príncipe's time zone (UTC all year since 2019). */
export const STP_TIME_ZONE = 'Africa/Sao_Tome';

export const CURRENCY = 'STN';

const stpDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: STP_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** 2026-12-14 -> "14/12/2026". */
function dayMonthYear(year: string, month: string, day: string): string {
  return `${day}/${month}/${year}`;
}

/**
 * A date as dd/mm/yyyy. A calendar date (2026-12-14) is shown as it is; an instant (a
 * Date, or an ISO 8601 date-time with its offset) as the date it is in São Tomé.
 */
export function formatDate(value: Date | string): string {
  if (typeof value === 'string') {
    const calendar = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (calendar !== null) {
      const [, year = '', month = '', day = ''] = calendar;
      return dayMonthYear(year, month, day);
    }
    return formatDate(new Date(value));
  }
  if (Number.isNaN(value.getTime())) throw new RangeError('invalid date');
  const parts = Object.fromEntries(stpDate.formatToParts(value).map((p) => [p.type, p.value]));
  return dayMonthYear(parts.year ?? '', parts.month ?? '', parts.day ?? '');
}

/** 1500 -> "1 500"; "-1234567" -> "-1 234 567". Digits only, an optional minus. */
function groupThousands(integer: string): string {
  const negative = integer.startsWith('-');
  const digits = negative ? integer.slice(1) : integer;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return negative ? `-${grouped}` : grouped;
}

/** A decimal written with a dot ("1500.5", "-3"), as a number's or a value's text. */
const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/;

/**
 * A number with spaces between thousands and a decimal comma: 1500.5 -> "1 500,5".
 * Shows the decimals the number has, no more. Throws for NaN, infinities and numbers
 * JavaScript writes with an exponent (beyond about 1e21 or below 1e-6).
 */
export function formatNumber(value: number): string {
  const match = Number.isFinite(value) ? DECIMAL.exec(String(value)) : null;
  // Never the value in the message: it is a variable, i.e. message content.
  if (match === null) throw new RangeError('cannot format this number');
  const [, sign = '', integer = '', fraction] = match;
  const whole = groupThousands(`${sign}${integer}`);
  return fraction === undefined ? whole : `${whole},${fraction}`;
}

/**
 * An amount in dobras, always with two decimals: 1500 or "1500.5" -> "1 500,50 STN".
 * Takes a number or a decimal string with at most two decimals, and works on its digits,
 * so no floating-point rounding creeps in. Throws for anything else.
 */
export function formatMoney(amount: number | string): string {
  const text = typeof amount === 'number' && Number.isFinite(amount) ? String(amount) : amount;
  const match = typeof text === 'string' ? DECIMAL.exec(text.trim()) : null;
  const [, sign = '', integer = '', fraction = ''] = match ?? [];
  if (match === null || fraction.length > 2) {
    throw new RangeError('not an amount with at most two decimals');
  }
  const cents = fraction.padEnd(2, '0');
  // "-0.00" reads oddly: zero has no sign.
  const negative = sign === '-' && /[1-9]/.test(integer + cents);
  const units = groupThousands(String(BigInt(integer)));
  return `${negative ? '-' : ''}${units},${cents} ${CURRENCY}`;
}
