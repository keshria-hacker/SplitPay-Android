#!/usr/bin/env node
/* SplitPay Gateway — entry point.
 *
 *   SPLITPAY_ADMIN_TOKEN=... SPLITPAY_DB_FILE=data/gateway.sqlite npm start
 *
 * Then, once:
 *   curl -X POST http://localhost:8080/api/v1/merchants \
 *        -H 'X-Admin-Token: ...' -H 'Content-Type: application/json' \
 *        -d '{"name":"Sharma Traders"}'
 */

import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { createGatewayApp } from './app.js';
import { openDatabase } from './db.js';
import { startWebhookDispatcher } from './webhooks.js';
import { sweepSessions } from './sessions.js';

const port = Number(process.env.PORT || process.env.SPLITPAY_PORT || 8080);
const host = process.env.HOST || '0.0.0.0';
const dbFile = process.env.SPLITPAY_DB_FILE || 'data/splitpay_gateway.sqlite';
const adminToken = process.env.SPLITPAY_ADMIN_TOKEN || '';
const webhookIntervalMs = Number(process.env.SPLITPAY_WEBHOOK_INTERVAL_MS || 5000);
const sessionSweepMs = Number(process.env.SPLITPAY_SESSION_SWEEP_MS || 5000);

function lanUrls(port) {
  const urls = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) urls.push(`http://${iface.address}:${port}`);
    }
  }
  return [...new Set(urls)];
}

const db = openDatabase(dbFile);
const app = createGatewayApp({
  db,
  adminToken,
  rateLimit: Number(process.env.SPLITPAY_RATE_LIMIT || 240),
});

const server = createServer(app);
const stopWebhooks = startWebhookDispatcher(db, { intervalMs: webhookIntervalMs });

// Session timers are cheap to settle and must not depend on a client asking:
// sweep even when nobody is polling, so a freed receiving account does not sit
// idle behind an expired ACTIVE session.
const sessionTimer = setInterval(() => {
  try {
    sweepSessions(db);
  } catch (err) {
    console.error('[splitpay-gateway] session sweep failed:', err.message);
  }
}, sessionSweepMs);
sessionTimer.unref();

server.listen(port, host, () => {
  const local = `http://localhost:${port}`;
  console.log(`[splitpay-gateway] listening on ${host}:${port} (this device: ${local})`);
  console.log(`[splitpay-gateway] database: ${dbFile}`);
  if (adminToken) {
    console.log(`[splitpay-gateway] admin console: ${local}/admin`);
    if (host === '0.0.0.0' || host === '::') {
      for (const url of lanUrls(port)) {
        console.log(`[splitpay-gateway] same Wi-Fi: ${url}/admin  ·  payer pages: ${url}/o/<token>`);
      }
    }
    if (adminToken.length < 16 || /replace-with/i.test(adminToken)) {
      console.warn('[splitpay-gateway] SPLITPAY_ADMIN_TOKEN looks weak or is still the template placeholder — replace it before exposing this server.');
    }
  } else {
    console.warn('[splitpay-gateway] SPLITPAY_ADMIN_TOKEN is unset — merchant enrollment is OPEN and the admin console is disabled.');
  }
});

function shutdown(signal) {
  console.log(`[splitpay-gateway] ${signal} received, shutting down`);
  stopWebhooks();
  clearInterval(sessionTimer);
  server.close(() => {
    try { db.close(); } catch { /* already closed */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
