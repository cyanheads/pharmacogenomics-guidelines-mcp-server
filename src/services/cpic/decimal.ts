/**
 * @fileoverview Exact decimal comparison for CPIC activity scores.
 * @module services/cpic/decimal
 */

/** Return a canonical decimal without rounding, or null for a non-decimal label. */
export function decimal(value: string): string | null {
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) return null;
  const negative = value.startsWith('-');
  const unsigned = value.replace(/^[+-]/, '');
  const [whole = '', fraction = ''] = unsigned.split('.');
  const integer = whole.replace(/^0+/, '') || '0';
  // A suffix regex retries from every zero when the last digit is nonzero.
  let end = fraction.length;
  while (end > 0 && fraction[end - 1] === '0') end--;
  const tail = fraction.slice(0, end);
  const magnitude = tail ? `${integer}.${tail}` : integer;
  return negative && magnitude !== '0' ? `-${magnitude}` : magnitude;
}
