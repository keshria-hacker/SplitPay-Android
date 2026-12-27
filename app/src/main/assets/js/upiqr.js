/* ═══════════════════════════════════════════════════════════════════
   SplitPay — upiqr.js   (load after validator.js, before storage.js)
   Build + parse UPI QR payloads, including the multi-account
   "SplitPay merchant QR".

   ── The multi-account QR format ─────────────────────────────────────
   A SplitPay merchant QR is an ordinary UPI deep link with ONE extra
   query parameter:

     upi://pay?pa=<primary>&pn=<name>&cu=INR&spx=<acct2>~<acct3>~…

     pa   the merchant's FIRST (primary) UPI ID. Because this is a
          perfectly normal UPI link, any other UPI app that scans the
          code still works — it simply pays the primary account.
     spx  the remaining UPI IDs, separated by "~" (an RFC 3986
          unreserved character, so it needs no escaping and can never
          appear inside a UPI ID). Each ID is percent-encoded, which
          only matters for "+" (→ %2B): UPI IDs may contain "+", and
          form-style decoding would otherwise turn it into a space.

   SplitPay reads pa + spx → the full account list (max 12), then
   spreads the split parts across those accounts.

   ── Connected-mode order QR ──────────────────────────────────────
   A merchant order created by a SplitPay Gateway carries one more
   tweaked parameter:

     …&spl=<32 hex order token>

   Ordinary UPI apps ignore `spl` and pay `pa`. SplitPay reads the token
   and asks the gateway for the merchant's fixed part plan. The token is
   opaque and only grants access to that one order.

   ── Hosted-on-phone order QR ─────────────────────────────────────
   An order hosted inside the merchant's own app has no server to ask,
   so the plan travels in the QR itself:

     …&spq=<base64url JSON>

     {v:1, i:"LO-…", t:<ms>, a:<total paise>, n:"note",
      p:[[<part paise>, <account index>], …]}

   The plan is validated on read (whole-rupee parts, sum = total,
   account indexes in range). It is merchant-supplied data, exactly like
   any UPI QR — it moves no money by itself. `pa`/`spx` still make this a
   normal UPI link for every other app.

   No DOM access in this file, so it can be unit-tested in Node.
   ═══════════════════════════════════════════════════════════════════ */

const UpiQr = (() => {

  const EXTRA_PARAM = 'spx';
  const ORDER_PARAM = 'spq';
  const SEP         = '~';
  const MAX_PARTS   = 20;
  const MAX_ENCODED_NAME = 120;  // ≈13 Devanagari letters; stops non-Latin names bloating the QR
  const PRESERVED_PARAMS = ['mc', 'mode', 'purpose', 'orgid', 'url'];

  // ─── helpers ──────────────────────────────────────────────────────

  function _validVpa(v) {
    return typeof v === 'string' && Validator.upi(v).ok;
  }

  /**
   * Trim, validate, de-duplicate (case-insensitive — UPI IDs are not
   * case-sensitive) and cap a list of UPI IDs. First occurrence wins,
   * so order — and therefore "which account is primary" — is preserved.
   */
  function cleanList(list, max = MAX_MERCHANT_UPIS) {
    const seen = new Set();
    const out  = [];
    for (const item of Array.isArray(list) ? list : []) {
      const v = String(item == null ? '' : item).trim();
      const k = v.toLowerCase();
      if (!_validVpa(v) || seen.has(k)) continue;
      seen.add(k);
      out.push(v);
      if (out.length >= max) break;
    }
    return out;
  }

  /** Percent-encode a UPI ID, but leave "@" readable (saves QR density). */
  function _encVpa(v) {
    return encodeURIComponent(v).replace(/%40/g, '@');
  }

  /**
   * Clean a merchant/business name for the `pn` field: collapse
   * whitespace, cap at 50 code points (NPCI limit), and trim until the
   * percent-encoded form is short enough. Lone surrogates (which make
   * encodeURIComponent throw) are dropped.
   */
  function fitName(raw) {
    let cps = Array.from(String(raw == null ? '' : raw)
      .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim());
    cps = cps.filter(ch => { try { encodeURIComponent(ch); return true; } catch { return false; } });
    cps = cps.slice(0, 50);
    while (cps.length && encodeURIComponent(cps.join('')).length > MAX_ENCODED_NAME) cps.pop();
    return cps.join('').trim();
  }

  /** Split a query string into {key: rawValue} — first occurrence wins, keys lower-cased. */
  function _queryMap(qs) {
    const map = Object.create(null);
    for (const pair of String(qs).split('&')) {
      if (!pair) continue;
      const i = pair.indexOf('=');
      const k = (i < 0 ? pair : pair.slice(0, i)).toLowerCase();
      if (k in map) continue;
      map[k] = i < 0 ? '' : pair.slice(i + 1);
    }
    return map;
  }

  /** decodeURIComponent that returns '' instead of throwing on bad %-sequences. */
  function _dec(raw, plusIsSpace) {
    try { return decodeURIComponent(plusIsSpace ? String(raw).replace(/\+/g, ' ') : String(raw)); }
    catch { return ''; }
  }

  // ─── base64url (UTF-8, no padding) ───────────────────────────────

  function _b64url (text) {
    const bytes = new TextEncoder().encode(String(text));
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function _unb64url (raw) {
    const b64 = String(raw).replace(/-/g, '+').replace(/_/g, '/');
    const pad = '='.repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(b64 + pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  /**
   * Validate a plan decoded from `spq`. Returns the order shape the pay
   * flow uses, or null. Every part must be whole rupees, the parts must
   * sum to the stated total, and every account index must exist.
   */
  function _planFromPayload(raw, accounts) {
    let plan;
    try { plan = JSON.parse(_unb64url(raw)); } catch { return null; }
    if (!plan || typeof plan !== 'object' || plan.v !== 1) return null;

    const id = typeof plan.i === 'string' ? plan.i.trim().toUpperCase() : '';
    if (!/^LO-[A-Z0-9]{4,12}$/.test(id)) return null;

    const total = plan.a;
    if (!Number.isInteger(total) || total < 100 || total > 1000000 || total % 100 !== 0) return null;

    const created = plan.t;
    if (!Number.isFinite(created) || created <= 0) return null;

    const note = typeof plan.n === 'string' ? plan.n.slice(0, 100) : '';
    const rows = plan.p;
    if (!Array.isArray(rows) || !rows.length || rows.length > MAX_PARTS) return null;

    let sum = 0;
    const parts = [];
    for (let k = 0; k < rows.length; k++) {
      const row = rows[k];
      if (!Array.isArray(row) || row.length !== 2) return null;
      const amount = row[0];
      const idx = row[1];
      if (!Number.isInteger(amount) || amount < 100 || amount > 199900 || amount % 100 !== 0) return null;
      if (!Number.isInteger(idx) || idx < 0 || idx >= accounts.length) return null;
      sum += amount;
      parts.push({
        partNo: k + 1,
        amountPaise: amount,
        amount: (amount / 100).toFixed(2),
        accountVpa: accounts[idx],
        status: 'PENDING',
        utr: null,
      });
    }
    if (sum !== total) return null;

    return {
      id,
      token: '',
      local: true,
      createdAt: new Date(created).toISOString(),
      amountPaise: total,
      note,
      status: 'CREATED',
      accounts: accounts.slice(),
      primaryAccount: accounts[0],
      parts,
      partsCount: parts.length,
      partsObserved: 0,
      partsReconciled: 0,
      observedPaise: 0,
      reconciledPaise: 0,
      observedAmount: '0.00',
      reconciledAmount: '0.00',
    };
  }

  // ─── build ────────────────────────────────────────────────────────

  /**
   * Build the merchant QR payload.
   * @param {{name?:string, accounts:string[]}} m
   * @returns {string|null}  null when there is no valid account
   */
  function build(m) {
    const list = cleanList(m && m.accounts);
    if (!list.length) return null;

    const q = ['pa=' + _encVpa(list[0])];
    const pn = fitName(m && m.name);
    if (pn) q.push('pn=' + encodeURIComponent(pn));
    q.push('cu=INR');
    if (list.length > 1) q.push(EXTRA_PARAM + '=' + list.slice(1).map(_encVpa).join(SEP));
    return 'upi://pay?' + q.join('&');
  }

  /**
   * Build the QR for an order hosted inside the merchant's app: a normal
   * UPI link plus the whole part plan in `spq`, so a payer's phone needs
   * no server (and no connection) to see the merchant's exact plan.
   * @param {{name?:string, accounts:string[], plan:{id:string, createdAt:number,
   *          amountPaise:number, note?:string, parts:Array<[number, number]>}}} m
   * @returns {string|null}
   */
  function buildOrder (m) {
    const list = cleanList(m && m.accounts);
    const plan = m && m.plan;
    if (!list.length || !plan || !Array.isArray(plan.parts) || !plan.parts.length) return null;

    const payload = _b64url(JSON.stringify({
      v: 1,
      i: String(plan.id || '').toUpperCase(),
      t: Number(plan.createdAt) || Date.now(),
      a: plan.amountPaise,
      n: String(plan.note || '').slice(0, 100),
      p: plan.parts.map(row => [row[0], row[1]]),
    }));

    const q = ['pa=' + _encVpa(list[0])];
    const pn = fitName(m && m.name);
    if (pn) q.push('pn=' + encodeURIComponent(pn));
    q.push('cu=INR');
    if (list.length > 1) q.push(EXTRA_PARAM + '=' + list.slice(1).map(_encVpa).join(SEP));
    q.push(ORDER_PARAM + '=' + payload);
    return 'upi://pay?' + q.join('&');
  }

  // ─── parse ────────────────────────────────────────────────────────

  /**
   * Parse anything a UPI QR / clipboard can contain:
   *   • a SplitPay merchant QR         → accounts.length may be > 1
   *   • a standard upi://pay?… link    → accounts.length === 1
   *   • a bare VPA ("name@bank")       → accounts.length === 1
   *   • free text containing a VPA     → first VPA found
   *
   * @returns {{accounts:string[], pa:string, pn:string, am:string, multi:boolean}|null}
   */
  function parse(data) {
    const t = String(data == null ? '' : data).trim();
    if (!t) return null;

    // 1 — URL-style payload
    if (/^upi:\/\//i.test(t) || /(^|[?&])pa=/i.test(t)) {
      const qi   = t.indexOf('?');
      const qs   = (qi >= 0 ? t.slice(qi + 1) : t).split('#')[0];
      const q    = _queryMap(qs);
      const pa   = q.pa != null ? _dec(q.pa, false).trim() : '';
      const extra = q[EXTRA_PARAM] != null
        ? _dec(q[EXTRA_PARAM], false).split(SEP) : [];
      const accounts = cleanList([pa, ...extra]);
      if (accounts.length) {
        const params = {};
        for (const key of PRESERVED_PARAMS) {
          if (q[key] != null) {
            const value = _dec(q[key], true).trim();
            if (value) params[key] = value.slice(0, 200);
          }
        }
        const splRaw = q.spl != null ? _dec(q.spl, false).trim().toLowerCase() : '';
        const pn = q.pn != null ? _dec(q.pn, true).trim().slice(0, 50) : '';
        // A hosted-order plan is only used if it validates completely.
        const localOrder = q[ORDER_PARAM] != null ? _planFromPayload(q[ORDER_PARAM], accounts) : null;
        if (localOrder) localOrder.merchant = { name: pn };
        return {
          accounts,
          pa: accounts[0],
          pn,
          am: q.am != null ? _dec(q.am, true).trim() : '',
          params,
          multi: accounts.length > 1,
          // A gateway order token is 32 lowercase hex characters. Anything
          // else is treated as absent rather than passed on as a "token".
          orderToken: /^[a-f0-9]{32}$/.test(splRaw) ? splRaw : '',
          localOrder,
        };
      }
    }

    // 2 — bare VPA
    if (_validVpa(t)) return { accounts: [t], pa: t, pn: '', am: '', multi: false };

    // 3 — a VPA buried in free text
    const m = t.match(/[a-zA-Z0-9.\-_+]+@[a-zA-Z0-9]+/);
    if (m && _validVpa(m[0])) return { accounts: [m[0]], pa: m[0], pn: '', am: '', multi: false };

    return null;
  }

  return Object.freeze({ build, buildOrder, parse, cleanList, fitName, EXTRA_PARAM, ORDER_PARAM, SEP });
})();
