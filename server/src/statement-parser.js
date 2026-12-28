/* SplitPay Gateway — bank statement import (WS-4).
 *
 * A real merchant statement is a CSV/TSV export, not "amount UTR" lines.
 * This module turns one into the entries reconcileOrder() already knows:
 *
 *   parseStatement(text) -> { entries, warnings, skipped }
 *
 * entries   [{ amountPaise, utr, line }]
 * warnings  [{ line, message }]  — a row that could not be read
 * skipped   count of debit rows (negative / parentheses / "-"), never matched
 *
 * Rules:
 *   • the header is found by alias, so HDFC/ICICI/SBI-style exports work
 *   • quoted fields may contain commas, tabs and newlines
 *   • ₹, INR, thousands separators and (1,234.50) are understood
 *   • a debit is skipped, never reconciled
 *   • an unreadable row is reported in warnings — never dropped in silence
 */

import { rupeesToPaise, ValidationError } from './money.js';

/** Largest statement the API accepts, matching the documented 256 KB. */
export const MAX_CSV_BYTES = 256 * 1024;

/**
 * One statement is one import, so the file limit — not the app's 200-line
 * paste box — is the real bound. 1000 credits is far above a month of
 * merchant UPI collections and still keeps a single request small.
 */
export const MAX_STATEMENT_ROWS = 1000;

const AMOUNT_ALIASES = [
  'amount', 'credit', 'cr', 'deposit', 'credit amount', 'cr amount',
  'amount credit', 'credit inr', 'credit (inr)',
];
const UTR_ALIASES = [
  'utr', 'utr no', 'utr number', 'ref', 'ref no', 'reference', 'reference no',
  'rrn', 'transaction id', 'txn id', 'transaction reference', 'cheque ref no',
];
const NARRATION_ALIASES = ['narration', 'description', 'particulars', 'remarks', 'details'];

/** Header text → comparable form: lowercase words, single spaces. */
function normalizeHeader(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** First column whose header equals an alias, then one that contains it as a word. */
function findColumn(headers, aliases) {
  for (const alias of aliases) {
    const exact = headers.indexOf(alias);
    if (exact >= 0) return exact;
  }
  // Word matching, not substring: "description" must not answer to the
  // "cr" alias, and "deposit amount" must still answer to "amount".
  for (const alias of aliases) {
    const re = new RegExp(`(^|\\s)${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`);
    const partial = headers.findIndex(h => h && re.test(h));
    if (partial >= 0) return partial;
  }
  return -1;
}

/** Tab if the header line uses more tabs than commas, otherwise comma. */
function detectDelimiter(text) {
  const head = String(text).slice(0, 4000);
  const tabs = (head.match(/\t/g) || []).length;
  const commas = (head.match(/,/g) || []).length;
  return tabs > commas ? '\t' : ',';
}

/**
 * Split the file into records, honouring quoted fields (which may contain
 * the delimiter, newlines and "" escapes). Each record keeps its line number
 * so a warning can point at the row the merchant sees in their bank app.
 */
function splitRecords(text, delimiter) {
  const records = [];
  let cells = [];
  let field = '';
  let quoted = false;
  let line = 1;

  const endField = () => { cells.push(field); field = ''; };
  const endRecord = () => { endField(); records.push({ line, cells }); cells = []; };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else {
        if (ch === '\n') line++;
        field += ch;
      }
      continue;
    }

    if (ch === '"') { quoted = true; continue; }
    if (ch === delimiter) { endField(); continue; }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRecord();
      line++;
      continue;
    }
    field += ch;
  }

  if (field !== '' || cells.length) endRecord();
  return records;
}

/**
 * Read one amount cell.
 * @returns {{paise:number}|{skip:true}|{invalid:true}}
 */
function parseAmountCell(raw) {
  let value = String(raw ?? '').trim();
  if (!value) return { skip: true };

  // Some exports append the direction instead of using a column:
  // "1,666.00 Cr" is a credit, "1,000.00 Dr" is a debit.
  const direction = /\s*(cr|dr)\.?$/i.exec(value);
  if (direction) {
    if (direction[1].toLowerCase() === 'dr') return { skip: true };
    value = value.slice(0, direction.index).trim();
  }

  let negative = false;
  if (/^\(.*\)$/.test(value)) { negative = true; value = value.slice(1, -1); }

  value = value
    .replace(/₹/g, '')
    .replace(/\bINR\b/gi, '')
    .replace(/\bRs\.?/gi, '')
    .replace(/[\s,\u00a0]/g, '');

  if (!value || value === '-') return { skip: true };
  if (value.startsWith('-')) { negative = true; value = value.slice(1); }
  if (value.startsWith('+')) value = value.slice(1);

  if (!/^\d{1,7}(\.\d{1,2})?$/.test(value)) return { invalid: true };
  if (negative) return { skip: true };
  return { paise: rupeesToPaise(value) };
}

/** Cell text without ₹/INR/Rs, used only to recognise a partial amount. */
function bareNumber(value) {
  return String(value ?? '').trim()
    .replace(/₹/g, '')
    .replace(/\bINR\b/gi, '')
    .replace(/\bRs\.?/gi, '')
    .replace(/[\s\u00a0]/g, '');
}

/**
 * Unquoted thousands separators (`₹1,234.50`) split into two CSV cells, which
 * is how most Indian bank exports are actually written. When a row has more
 * cells than the header, put an amount back together — but only when the two
 * halves really look like one number, so an unquoted narration keeps its commas.
 */
function repairAmountCells(cells, amountColumn, expected) {
  const repaired = cells.slice();
  while (repaired.length > expected && amountColumn + 1 < repaired.length) {
    // The left half must already be a partial amount — 1, 1,00 — so an
    // unquoted narration can never be folded into the amount column.
    const left = bareNumber(repaired[amountColumn]);
    if (!/^\d{1,3}(,\d{2,3})*$/.test(left)) break;

    // Use the real amount parser as the oracle: merge only when the joined
    // text (``1`` + ``234.50``, ``1,00`` + ``000.00 Cr``) is a valid amount.
    // A debit is a valid amount too — it must still merge, then be skipped.
    const merged = repaired[amountColumn] + ',' + repaired[amountColumn + 1];
    const probe = parseAmountCell(merged);
    if (probe.invalid) break;

    repaired.splice(amountColumn, 2, merged);
  }
  return repaired;
}

/** A 12-digit UTR, preferring the dedicated column over the narration. */
function findUtr(cells, utrColumn, narrationColumn) {
  if (utrColumn >= 0) {
    const candidate = String(cells[utrColumn] ?? '').trim();
    if (/^\d{12}$/.test(candidate)) return candidate;
    const embedded = /\b(\d{12})\b/.exec(candidate);
    if (embedded) return embedded[1];
  }
  if (narrationColumn >= 0) {
    const embedded = /\b(\d{12})\b/.exec(String(cells[narrationColumn] ?? ''));
    if (embedded) return embedded[1];
  }
  return null;
}

/**
 * Parse a statement export.
 * @param {string} text  CSV or TSV, with a header row
 */
export function parseStatement(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  if (!source.trim()) throw new ValidationError('The statement file is empty', 'EMPTY_STATEMENT');

  const delimiter = detectDelimiter(source);
  const records = splitRecords(source, delimiter);

  // Some exports start with a title or account line; the header is the first
  // record that actually names an amount column.
  let headerIndex = -1;
  let headers = [];
  let directionColumn = -1;
  let amountColumn = -1;
  let utrColumn = -1;
  let narrationColumn = -1;

  for (let i = 0; i < Math.min(records.length, 10); i++) {
    const normalized = records[i].cells.map(normalizeHeader);
    const directions = ['type', 'transaction type', 'dr cr', 'cr dr', 'debit credit', 'credit debit', 'dr cr indicator', 'direction'];
    directionColumn = normalized.findIndex(h => directions.includes(h));
    // Never infer a credit from a debit column or from the direction flag.
    const eligible = normalized.map((h, index) =>
      index === directionColumn || /\b(debit|dr|withdrawals?|balance)\b/.test(h) ? '' : h);
    const dedicated = findColumn(eligible, ['credit', 'deposit', 'cr']);
    const amount = dedicated >= 0 ? dedicated : findColumn(eligible, AMOUNT_ALIASES);
    if (amount < 0) continue;
    headerIndex = i;
    headers = normalized;
    amountColumn = amount;
    utrColumn = findColumn(normalized, UTR_ALIASES);
    narrationColumn = findColumn(normalized, NARRATION_ALIASES);
    break;
  }

  if (headerIndex < 0) {
    throw new ValidationError(
      'No amount column found — the first rows need a header naming amount/credit/deposit',
      'INVALID_STATEMENT',
    );
  }

  const entries = [];
  const warnings = [];
  let skipped = 0;

  for (let i = headerIndex + 1; i < records.length; i++) {
    const { line } = records[i];
    const cells = repairAmountCells(records[i].cells, amountColumn, headers.length);
    if (!cells.some(cell => String(cell).trim() !== '')) continue;

    if (cells.length !== headers.length) {
      warnings.push({ line, message: 'Check the number of columns' });
      continue;
    }
    if (directionColumn >= 0) {
      const flag = normalizeHeader(cells[directionColumn]);
      if (/^(dr|d|debit|withdrawal)$/.test(flag)) { skipped++; continue; }
      if (!/^(cr|c|credit|deposit)$/.test(flag)) {
        warnings.push({ line, message: 'Cannot tell if this is a credit' });
        continue;
      }
    }
    const amount = parseAmountCell(cells[amountColumn]);
    if (amount.skip) { skipped++; continue; }
    if (amount.invalid) {
      warnings.push({ line, message: `“${String(cells[amountColumn] ?? '').trim()}” is not an amount` });
      continue;
    }

    entries.push({
      amountPaise: amount.paise,
      utr: findUtr(cells, utrColumn, narrationColumn),
      line,
    });
  }

  if (!entries.length && !warnings.length) {
    throw new ValidationError('No credit rows found in the statement', 'EMPTY_STATEMENT');
  }
  if (entries.length > MAX_STATEMENT_ROWS) {
    throw new ValidationError(
      `A statement may carry at most ${MAX_STATEMENT_ROWS} credit rows`,
      'TOO_MANY_ENTRIES',
    );
  }

  return { entries, warnings, skipped, headers };
}

/**
 * Reserve known references first, regardless of file order. If two remaining
 * rows could both explain one transfer, the merchant must choose the credit.
 */
export function prioritizeReferences(entries, parts) {
  const known = new Set(parts.filter(p => p.utr).map(p => [p.amountPaise ?? p.amount_paise, p.utr].join('/')));
  const exact = [], other = [];
  const counts = new Map();
  for (const row of entries) {
    if (row.utr && known.has(row.amountPaise + '/' + row.utr)) {
      exact.push(row);
    } else {
      other.push(row);
      counts.set(row.amountPaise, (counts.get(row.amountPaise) || 0) + 1);
    }
  }
  return exact.concat(other.map(row => counts.get(row.amountPaise) > 1 ? { ...row, repeatedAmount: true } : row));
}
