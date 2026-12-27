import { DurableObject } from 'cloudflare:workers';
import { transition, retention } from './bill.mjs';
import page from './checkout.html';
import script from './checkout.txt';

const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
};
const json = (data, status = 200) => Response.json(data, { status, headers });
const fail = (status, error) => json({ error }, status);

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method === 'GET' && ['/', '/checkout.js'].includes(path)) {
      const html = path === '/';
      return new Response(html ? page : script, { headers: { ...headers,
        'Content-Type': html ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8' } });
    }
    if (request.method !== 'POST' || !['/pair','/publish','/sync','/close','/view','/report'].includes(path))
      return fail(404, 'Unavailable');
    if (!['/view','/report'].includes(path)) {
      if (!/^[a-f0-9]{64}$/.test(env.SPLITPAY_KEY || '') ||
          request.headers.get('X-Merchant-Key') !== env.SPLITPAY_KEY) return fail(403, 'Check your private setup key');
      if (path === '/pair') return json({ protocol: 'splitpay-1' });
    }
    if (request.headers.get('Content-Type') !== 'application/json' ||
        !(Number(request.headers.get('Content-Length')) > 0 && Number(request.headers.get('Content-Length')) <= 8192))
      return fail(400, 'Invalid request');
    const input = await request.json().catch(() => null);
    if (!/^[a-f0-9]{48}$/.test(input?.token) || typeof input.token !== 'string') return fail(400, 'Invalid link');
    const stub = env.BILLS.get(env.BILLS.idFromName(input.token));
    const result = await stub.applyAction(path.slice(1), input);
    return json(result.data, result.status);
  },
};

export class Bill extends DurableObject {
  async applyAction(action, input) {
    const store = this.ctx.storage;
    return store.transaction(async tx => {
      const bill = await tx.get('bill');
      const { status, data, save } = transition(bill, action, input, Date.now());
      if (save) {
        await tx.put('bill', save);
        if (!bill) await tx.setAlarm(save.created + retention);
      }
      return { status, data };
    });
  }
  async alarm() { await this.ctx.storage.deleteAll(); }
}
