// One immutable plan per random link. Reports and merchant status only advance.
export const lifetime = 30 * 60_000;
export const retention = 24 * 60 * 60_000;

export function transition(bill, action, input, now) {
  const fail = (status, error) => ({ status, data: { error } });
  if (bill && now >= bill.created + retention) return fail(410, 'Link expired');
  // A close is idempotent. Keep only the reported indices so the phone
  // can recover if the final response is lost. A retry cannot reopen it.
  if (action === 'close' && bill) return {
    status: 200, data: { closed: true, reports: bill.reports },
    save: { created: bill.created, closed: true, reports: bill.reports },
  };
  if (bill?.closed) return fail(404, 'Request unavailable');
  if (action === 'publish') {
    const { parts, name } = input;
    if (typeof name !== 'string' || name.length > 50 || /[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(name) ||
        !Array.isArray(parts) || !parts.length || parts.length > 20 ||
        parts.some(p => !p || !Number.isInteger(p.amount) || p.amount < 1 || p.amount > 1999 ||
          typeof p.vpa !== 'string' || p.vpa.length > 100 || !/^[a-zA-Z0-9._+-]+@[a-zA-Z0-9]+$/.test(p.vpa)) ||
        parts.reduce((sum, p) => sum + p.amount, 0) > 10000) return fail(400, 'Invalid payment plan');
    const plan = parts.map(({ amount, vpa }) => ({ amount, vpa }));
    if (bill && (bill.name !== name || JSON.stringify(plan) !== JSON.stringify(bill.parts)))
      return fail(409, 'Order changed');
    bill ??= { name, parts: plan, created: now, reports: [], blocked: [] };
  }
  if (!bill) return fail(404, 'Request unavailable');
  const expires = bill.created + lifetime;
  if (action === 'sync' || action === 'publish') {
    if (!Array.isArray(input.blocked) || input.blocked.length > bill.parts.length ||
        input.blocked.some(i => !Number.isInteger(i) || !bill.parts[i])) return fail(400, 'Invalid part');
    const blocked = [...new Set([...bill.blocked, ...input.blocked])];
    const write = action === 'publish' || blocked.length !== bill.blocked.length;
    return { status: 200, data: { expires, reports: bill.reports, expired: now >= expires },
      save: write ? { ...bill, blocked } : null };
  }
  if (now >= expires) return fail(410, 'Link expired');
  const { index } = input;
  if (action === 'report') {
    if (!Number.isInteger(index) || !bill.parts[index]) return fail(400, 'Invalid part');
    if (!bill.blocked.includes(index) && !bill.reports.includes(index)) {
      bill = { ...bill, reports: [...bill.reports, index] };
      return { ...transition(bill, 'view', {}, now), save: bill };
    }
  }
  return { status: 200, data: { name: bill.name, expires, parts: bill.parts.map((p, i) =>
    ({ ...p, reported: bill.blocked.includes(i) || bill.reports.includes(i) })) } };
}
