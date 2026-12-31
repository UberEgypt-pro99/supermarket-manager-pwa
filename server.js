'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const PORT = process.env.PORT || 10000;
const DATABASE_URL = process.env.DATABASE_URL || '';
const CODE_RE = /^(SM-\d{3}|TEST-\d{3})$/;
const ROOT = __dirname;
let sql = null;
const memory = new Map();
for (let i = 1; i <= 50; i++) {
  const code = 'SM-' + String(i).padStart(3, '0');
  memory.set(code, { code, owner_name: '', owner_phone: '', device_id: null, activated_at: null });
}
memory.set('TEST-001', { code: 'TEST-001', owner_name: '', owner_phone: '', device_id: null, activated_at: null });
memory.set('TEST-002', { code: 'TEST-002', owner_name: '', owner_phone: '', device_id: null, activated_at: null });

function cleanCode(v) {
  const c = String(v || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 32);
  return CODE_RE.test(c) ? c : '';
}
function cleanText(v, max) {
  return String(v || '').trim().slice(0, max || 120);
}
function publicRow(row, deviceId) {
  if (!row) return null;
  const activated = !!row.device_id;
  const same = activated && deviceId && row.device_id === deviceId;
  return {
    code: row.code,
    activated,
    sameDevice: !!same,
    otherDevice: activated && !same,
    ownerName: same ? (row.owner_name || '') : '',
    ownerPhone: same ? (row.owner_phone || '') : '',
    activatedAt: row.activated_at || null
  };
}
async function initDb() {
  if (!DATABASE_URL) {
    console.log('WARNING: DATABASE_URL not set, using in-memory license store (activations reset on restart)');
    return;
  }
  const { neon } = require('@neondatabase/serverless');
  sql = neon(DATABASE_URL);
  await sql`CREATE TABLE IF NOT EXISTS licenses (code TEXT PRIMARY KEY, owner_name TEXT NOT NULL DEFAULT '', owner_phone TEXT NOT NULL DEFAULT '', device_id TEXT, activated_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
  await sql`INSERT INTO licenses(code) SELECT 'SM-' || lpad(g::text, 3, '0') FROM generate_series(1,50) AS g ON CONFLICT (code) DO NOTHING`;
  await sql`INSERT INTO licenses(code) VALUES ('TEST-001'), ('TEST-002') ON CONFLICT (code) DO NOTHING`;
  console.log('License database ready');
}
async function getLicense(code) {
  if (sql) {
    const rows = await sql`SELECT code, owner_name, owner_phone, device_id, activated_at FROM licenses WHERE code = ${code}`;
    return rows[0] || null;
  }
  return memory.get(code) || null;
}
async function claimLicense(code, ownerName, ownerPhone, deviceId) {
  if (sql) {
    const claimed = await sql`UPDATE licenses SET owner_name = ${ownerName}, owner_phone = ${ownerPhone}, device_id = ${deviceId}, activated_at = now(), updated_at = now() WHERE code = ${code} AND device_id IS NULL RETURNING code, owner_name, owner_phone, device_id, activated_at`;
    if (claimed[0]) return { status: 'claimed', row: claimed[0] };
    const row = await getLicense(code);
    if (!row) return { status: 'invalid', row: null };
    if (row.device_id === deviceId) return { status: 'same', row };
    return { status: 'blocked', row };
  }
  const row = memory.get(code);
  if (!row) return { status: 'invalid', row: null };
  if (!row.device_id) {
    row.owner_name = ownerName; row.owner_phone = ownerPhone; row.device_id = deviceId; row.activated_at = new Date().toISOString();
    return { status: 'claimed', row };
  }
  if (row.device_id === deviceId) return { status: 'same', row };
  return { status: 'blocked', row };
}
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 100000) req.destroy(); });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8', '.css': 'text/css; charset=utf-8' };
function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const allowed = ['index.html', 'manifest.webmanifest', 'sw.js', 'icon-192.png', 'icon-512.png'];
  if (!allowed.includes(rel)) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not found'); return; }
  const file = path.join(ROOT, rel);
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const type = MIME[path.extname(rel)] || 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': rel === 'index.html' ? 'no-cache' : 'public, max-age=3600' };
    if (rel === 'sw.js') headers['Cache-Control'] = 'no-cache';
    res.writeHead(200, headers);
    res.end(buf);
  });
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    if (req.method === 'OPTIONS') { sendJson(res, 204, {}); return; }
    if (pathname === '/healthz' || pathname === '/health') {
      sendJson(res, 200, { ok: true, mode: DATABASE_URL ? 'postgres' : 'memory', time: new Date().toISOString() });
      return;
    }
    if (pathname === '/api/status' && req.method === 'GET') {
      const code = cleanCode(url.searchParams.get('code'));
      const deviceId = cleanText(url.searchParams.get('device'), 128);
      if (!code) { sendJson(res, 400, { ok: false, error: 'invalid_code' }); return; }
      const row = await getLicense(code);
      if (!row) { sendJson(res, 404, { ok: false, error: 'invalid_code' }); return; }
      sendJson(res, 200, Object.assign({ ok: true }, publicRow(row, deviceId)));
      return;
    }
    if (pathname === '/api/activate' && req.method === 'POST') {
      const body = await readBody(req).catch(() => null);
      if (!body) { sendJson(res, 400, { ok: false, error: 'bad_json' }); return; }
      const code = cleanCode(body.code);
      const ownerName = cleanText(body.ownerName, 120);
      const ownerPhone = cleanText(body.ownerPhone, 40);
      const deviceId = cleanText(body.deviceId, 128);
      if (!code || !ownerName || !deviceId) { sendJson(res, 400, { ok: false, error: 'missing_fields' }); return; }
      const r = await claimLicense(code, ownerName, ownerPhone, deviceId);
      if (r.status === 'invalid') { sendJson(res, 404, { ok: false, error: 'invalid_code' }); return; }
      if (r.status === 'blocked') {
        sendJson(res, 403, { ok: false, error: 'already_used', message: 'النسخة دي اتفعّلت خلاص على جهاز تاني. كل نسخة لشخص واحد بس على جهاز واحد.' });
        return;
      }
      sendJson(res, 200, Object.assign({ ok: true, claimed: r.status === 'claimed' }, publicRow(r.row, deviceId)));
      return;
    }
    if (pathname.startsWith('/api/')) { sendJson(res, 404, { ok: false, error: 'not_found' }); return; }
    if (req.method === 'GET' || req.method === 'HEAD') { serveStatic(req, res, pathname); return; }
    res.writeHead(405); res.end('Method not allowed');
  } catch (e) {
    console.error(e);
    sendJson(res, 500, { ok: false, error: 'server_error' });
  }
});
initDb().then(() => {
  server.listen(PORT, () => console.log('Listening on ' + PORT + ' mode=' + (DATABASE_URL ? 'postgres' : 'memory')));
}).catch((e) => {
  console.error('DB init failed', e);
  process.exit(1);
});
