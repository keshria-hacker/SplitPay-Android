/* SplitPay Gateway — credentials, tokens and signatures. */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** VPA rule shared with the Android app (validator.js / Validator.upi). */
export const UPI_RE = /^[a-zA-Z0-9.\-_+]+@[a-zA-Z0-9]+$/;

export function isUpiId(value) {
  const v = String(value ?? '').trim();
  return v.length > 0 && v.length <= 100 && UPI_RE.test(v);
}

/** A 32-hex-character opaque value used for order tokens and keys. */
export function randomToken(bytes = 16) {
  return randomBytes(bytes).toString('hex');
}

export function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

/**
 * Merchant API keys are shown once and stored only as a SHA-256 digest.
 * Format: `spk_<merchantId>_<32 hex>` so lookup never scans every row.
 */
export function createApiKey(merchantId) {
  return `spk_${merchantId}_${randomToken(16)}`;
}

export function merchantIdFromKey(apiKey) {
  const match = /^spk_([a-f0-9]{12})_[a-f0-9]{32}$/.exec(String(apiKey || '').trim());
  return match ? match[1] : null;
}

/** Constant-time comparison of two hex/ascii strings. */
export function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''), 'utf8');
  const right = Buffer.from(String(b ?? ''), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** `sha256=<hex>` over the raw request bytes, exactly as documented to merchants. */
export function signWebhook(secret, rawBody, timestamp) {
  const mac = createHmac('sha256', secret);
  mac.update(rawBody);
  if (timestamp != null) {
    // V2 binds the timestamp into the signature so a captured body cannot
    // be replayed with a fresh timestamp.
    mac.update('.');
    mac.update(String(timestamp));
  }
  return 'sha256=' + mac.digest('hex');
}

export function verifyWebhook(secret, rawBody, signature, timestamp) {
  return safeEqual(signature, signWebhook(secret, rawBody, timestamp));
}
