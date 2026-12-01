/* SplitPay Gateway — money helpers.
 *
 * Every amount in this service is an INTEGER number of paise. Rupee
 * strings are produced only at the edge (API responses), never parsed
 * back from a float. ₹1.00 = 100 paise.
 */

export const PAISE_PER_RUPEE = 100;

/** The SplitPay rule: no single UPI part may exceed ₹1,999 (MDR-free band). */
export const MAX_PART_PAISE = 1999 * PAISE_PER_RUPEE;

/** Product cap per order, matching the Android app's AMT_MAX (₹10,000). */
export const MAX_TOTAL_PAISE = 10000 * PAISE_PER_RUPEE;

export class ValidationError extends Error {
  constructor(message, code = 'INVALID', statusCode = 400) {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/** Parse a rupee value (integer or up-to-2dp string) into paise. */
export function rupeesToPaise(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) {
      throw new ValidationError('amountRupees must be a positive number', 'INVALID_AMOUNT');
    }
    return Math.round(value * PAISE_PER_RUPEE);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d{1,7}(\.\d{1,2})?$/.test(trimmed)) {
      throw new ValidationError('amountRupees must look like "499" or "499.50"', 'INVALID_AMOUNT');
    }
    const [whole, frac = ''] = trimmed.split('.');
    return Number(whole) * PAISE_PER_RUPEE + Number((frac + '00').slice(0, 2));
  }
  throw new ValidationError('amountRupees is required', 'INVALID_AMOUNT');
}

/** "49980" → "499.80" (always two decimals, no floating point). */
export function paiseToString(paise) {
  const n = Math.trunc(Number(paise) || 0);
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return sign + Math.floor(abs / PAISE_PER_RUPEE) + '.' + String(abs % PAISE_PER_RUPEE).padStart(2, '0');
}

export function assertTotalPaise(paise) {
  if (!Number.isInteger(paise) || paise < 1) {
    throw new ValidationError('Amount must be at least ₹0.01', 'INVALID_AMOUNT');
  }
  if (paise > MAX_TOTAL_PAISE) {
    throw new ValidationError(
      `Amount exceeds the ₹${MAX_TOTAL_PAISE / PAISE_PER_RUPEE} SplitPay limit`,
      'AMOUNT_TOO_LARGE',
    );
  }
  return paise;
}
