'use strict';
/*
 * RONAQ Chat API — single Vercel serverless function.
 * vercel.json rewrites /api/chat/:path* -> /api/chat.js?path=:path*
 * (the handler also parses the raw pathname, so it works either way).
 *
 * Auth: Authorization: Bearer <HMAC token>. Errors: { error } + HTTP status.
 * Messages are stored on the server (Postgres). This is NOT end-to-end
 * encrypted and the API never claims otherwise.
 */
const crypto = require('crypto');
const L = require('./_lib');

const SIGNAL_TYPES = new Set(['offer', 'answer', 'ice', 'end', 'reject', 'busy', 'ringing']);

/* ---------------- plumbing ---------------- */

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    if (!req.body.trim()) return {};
    try { return JSON.parse(req.body); } catch (_) { throw L.httpError(400, 'JSON ghalat hai.'); }
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 3 * 1024 * 1024) throw L.httpError(413, 'Request bohat bari hai.');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch (_) { throw L.httpError(400, 'JSON ghalat hai.'); }
}

function routeOf(req) {
  const url = new URL(req.url || '/', 'http://localhost');
  let path = '';
  const qp = url.searchParams.get('path');
  if (qp) path = qp;
  else path = url.pathname.replace(/^\/api\/chat\/?/, '').replace(/^\/api\/chat\.js\/?/, '');
  const segments = path.split('/').filter(Boolean).map((s) => {
    try { return decodeURIComponent(s); } catch (_) { return s; }
  });
  return { segments, query: url.searchParams };
}

async function requireUser(req) {
  const header = String((req.headers && req.headers.authorization) || '');
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const payload = L.verifyToken(token);
  if (!payload) throw L.httpError(401, 'Login karein.');
  const r = await L.q('SELECT * FROM chat_users WHERE id=$1', [payload.sub]);
  const user = r.rows[0];
  if (!user || !user.verified) throw L.httpError(401, 'Login karein.');
  if (user.disabled) throw L.httpError(403, 'Ye account band hai. Admin se rabta karein.');
  // QR-login tokens carry a linked-device id: a revoked (or deleted) device
  // rejects the token. Normal login tokens have no device id and are
  // unaffected, exactly as before.
  user._deviceId = payload.dev ? String(payload.dev) : null;
  if (user._deviceId) {
    const dev = (await L.q(
      'SELECT id, revoked, last_seen FROM chat_devices WHERE id=$1 AND user_id=$2',
      [user._deviceId, user.id])).rows[0];
    if (!dev || dev.revoked) {
      throw L.httpError(401, 'Ye device band kar diya gaya hai. Dobara login karein.');
    }
    if (!dev.last_seen || Date.now() - new Date(dev.last_seen).getTime() > 30 * 1000) {
      await L.q('UPDATE chat_devices SET last_seen=now() WHERE id=$1', [dev.id]).catch(() => {});
    }
  }
  // Presence heartbeat (throttled): online = seen within 90 seconds.
  if (!user.last_seen || Date.now() - new Date(user.last_seen).getTime() > 30 * 1000) {
    await L.q('UPDATE chat_users SET last_seen=now() WHERE id=$1', [user.id]).catch(() => {});
    user.last_seen = new Date();
  }
  return user;
}
function requireAdmin(user) {
  if (!L.isAdminEmail(user.email)) throw L.httpError(403, 'Sirf admin ke liye hai.');
}

/* ---------------- verification codes ---------------- */

/**
 * Issue a fresh expiring one-time code for an email and email it.
 * Old unused codes are invalidated. DB-enforced: 60s cooldown, max 6/hour.
 * opts.soft: instead of throwing on cooldown/limit, report { recent:true }
 * (used by signup, where a code may already be on its way).
 */
async function issueCode(email, opts) {
  const soft = !!(opts && opts.soft);
  const recent = await L.q(
    `SELECT created_at FROM chat_codes WHERE email=$1 ORDER BY created_at DESC LIMIT 1`, [email]);
  if (recent.rows[0] && Date.now() - new Date(recent.rows[0].created_at).getTime() < 60 * 1000) {
    if (soft) return { recent: true, queued: false, sent: false };
    throw L.httpError(429, 'Code abhi bheja hai. 1 minute baad dobara try karein.');
  }
  const count = await L.q(
    `SELECT COUNT(*)::int AS n FROM chat_codes WHERE email=$1 AND created_at > now() - interval '1 hour'`,
    [email]);
  if (count.rows[0].n >= 6) {
    if (soft) return { recent: true, queued: false, sent: false };
    throw L.httpError(429, 'Bohat zyada codes. 1 ghante baad try karein.');
  }
  const code = L.newCode();
  await L.q('UPDATE chat_codes SET used_at=now() WHERE email=$1 AND used_at IS NULL', [email]);
  await L.q(
    `INSERT INTO chat_codes (id, email, code_hash, expires_at)
     VALUES ($1,$2,$3, now() + interval '15 minutes')`,
    [crypto.randomUUID(), email, L.codeHash(email, code)]);
  const result = await L.sendCodeEmail(email, code);
  return { sent: !!result.sent, queued: !!result.queued, providerError: !!result.providerError };
}
function codeDeliveryFields(r) {
  return { emailSent: !!r.sent, emailQueued: !!r.queued };
}

/* ---------------- auth routes ---------------- */

async function signup(req, body) {
  // Product rule: account creation only in the installed mobile app.
  // The client sends this header only in standalone mobile mode.
  // NOTE: a web header can be spoofed; this enforces the product rule
  // for normal users, it is not absolute proof of a phone.
  const client = String((req.headers && (req.headers['x-ronaq-client'] || req.headers['X-Ronaq-Client'])) || '');
  if (client !== 'mobile-app') {
    throw L.httpError(403, 'Account sirf mobile app mein banta hai. Phone par app install karke account banayein, phir computer par QR scan karke login karein.');
  }
  L.rateLimit('signup:' + L.clientIp(req), 10, 3600 * 1000);
  const name = L.cleanName(body.name);
  const phone = L.cleanPhone(body.phone);
  const email = L.cleanEmail(body.email);
  const password = L.cleanPassword(body.password);

  const byEmail = (await L.q('SELECT * FROM chat_users WHERE email=$1', [email])).rows[0];
  const byPhone = (await L.q('SELECT * FROM chat_users WHERE phone=$1', [phone])).rows[0];
  if (byEmail && byEmail.verified) throw L.httpError(409, 'Ye email pehle se registered hai. Login karein.');
  if (byPhone && (!byEmail || byPhone.id !== byEmail.id)) {
    throw L.httpError(409, 'Ye mobile number pehle se registered hai.');
  }
  if (byEmail && byEmail.disabled) throw L.httpError(403, 'Ye account band hai. Admin se rabta karein.');

  const hash = await L.hashPassword(password);
  if (byEmail) {
    // Unverified account re-signing up: refresh details, send a fresh code.
    await L.q(
      'UPDATE chat_users SET name=$1, phone=$2, password_hash=$3, updated_at=now() WHERE id=$4',
      [name, phone, hash, byEmail.id]);
  } else {
    await L.q(
      `INSERT INTO chat_users (id, name, phone, email, password_hash)
       VALUES ($1,$2,$3,$4,$5)`,
      [crypto.randomUUID(), name, phone, email, hash]);
  }
  const delivery = await issueCode(email, { soft: true });
  return { status: 200, body: Object.assign({ ok: true, pending: true }, codeDeliveryFields(delivery)) };
}

async function verify(req, body) {
  const email = L.cleanEmail(body.email);
  L.rateLimit('verify:' + L.clientIp(req) + ':' + email, 20, 15 * 60 * 1000);
  const code = String(body.code || '').trim();
  if (!/^\d{6}$/.test(code)) throw L.httpError(400, '6-digit code likhein.');
  const user = (await L.q('SELECT * FROM chat_users WHERE email=$1', [email])).rows[0];
  const generic = () => L.httpError(400, 'Code ghalat hai ya expire ho gaya. Naya code mangwayein.');
  if (!user) throw generic();
  if (user.disabled) throw L.httpError(403, 'Ye account band hai. Admin se rabta karein.');
  const row = (await L.q(
    `SELECT * FROM chat_codes WHERE email=$1 AND used_at IS NULL
     ORDER BY created_at DESC LIMIT 1`, [email])).rows[0];
  if (!row || new Date(row.expires_at).getTime() < Date.now() || row.attempts >= 5) throw generic();
  const expected = Buffer.from(row.code_hash);
  const given = Buffer.from(L.codeHash(email, code));
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    await L.q('UPDATE chat_codes SET attempts=attempts+1 WHERE id=$1', [row.id]);
    throw generic();
  }
  await L.q('UPDATE chat_codes SET used_at=now() WHERE id=$1', [row.id]);
  const updated = (await L.q(
    'UPDATE chat_users SET verified=true, last_seen=now(), updated_at=now() WHERE id=$1 RETURNING *',
    [user.id])).rows[0];
  return { status: 200, body: { ok: true, token: L.signToken(updated.id), user: L.publicUser(updated) } };
}

async function resend(req, body) {
  L.rateLimit('resend:' + L.clientIp(req), 10, 3600 * 1000);
  const email = L.cleanEmail(body.email);
  const user = (await L.q('SELECT * FROM chat_users WHERE email=$1', [email])).rows[0];
  // Generic answer for unknown / already-verified emails (no account probing).
  if (!user || user.verified || user.disabled) {
    return { status: 200, body: { ok: true, pending: true, emailSent: false, emailQueued: false } };
  }
  const delivery = await issueCode(email, { soft: false });
  return { status: 200, body: Object.assign({ ok: true, pending: true }, codeDeliveryFields(delivery)) };
}

async function login(req, body) {
  const email = L.cleanEmail(body.email);
  L.rateLimit('login:' + L.clientIp(req) + ':' + email, 10, 10 * 60 * 1000);
  L.rateLimit('login-ip:' + L.clientIp(req), 40, 10 * 60 * 1000);
  const user = (await L.q('SELECT * FROM chat_users WHERE email=$1', [email])).rows[0];
  const ok = user ? await L.checkPassword(String(body.password || ''), user.password_hash) : false;
  if (!user || !ok) throw L.httpError(401, 'Email ya password ghalat hai.');
  if (!user.verified) {
    throw L.httpError(403, 'Pehle email par aaya code daal kar account verify karein.', { pending: true });
  }
  if (user.disabled) throw L.httpError(403, 'Ye account band hai. Admin se rabta karein.');
  await L.q('UPDATE chat_users SET last_seen=now() WHERE id=$1', [user.id]).catch(() => {});
  return { status: 200, body: { ok: true, token: L.signToken(user.id), user: L.publicUser(user) } };
}

/* ---------------- QR login (linked-device style) ----------------
 * Flow: the logged-out device (e.g. computer) calls qr/start, shows the QR
 * and polls with its private pollSecret. The already-logged-in phone scans
 * the QR (which carries only qrId + approveCode, never the pollSecret) and
 * calls qr/approve with its Bearer token. The next poll returns the login
 * token exactly once (atomic consume), then the session is 'consumed'.
 * Sessions are one-time and expire after 2 minutes. Secrets are stored
 * only as SHA-256 hashes and are never logged. Email codes remain the
 * signup verification; QR is only for logging in an existing account.
 */
const QR_TTL_MS = 2 * 60 * 1000;

function cleanDeviceName(v) {
  const name = String(v || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  return name || 'Linked device';
}

async function qrStart(req, body) {
  L.rateLimit('qr-start:' + L.clientIp(req), 20, 10 * 60 * 1000);
  const qrId = crypto.randomUUID();
  const pollSecret = crypto.randomBytes(32).toString('base64url');
  const approveCode = crypto.randomBytes(12).toString('base64url');
  const expiresAt = new Date(Date.now() + QR_TTL_MS);
  await L.q(
    `INSERT INTO chat_qr_sessions
       (id, poll_secret_hash, approve_code_hash, status, device_name, expires_at)
     VALUES ($1,$2,$3,'pending',$4,$5)`,
    [qrId, L.secretHash(pollSecret), L.secretHash(approveCode),
     body && body.deviceName ? cleanDeviceName(body.deviceName) : null,
     expiresAt.toISOString()]);
  // Opportunistic cleanup of long-dead sessions (best-effort).
  await L.q(
    "DELETE FROM chat_qr_sessions WHERE expires_at < now() - interval '1 day'"
  ).catch(() => {});
  const qrText = JSON.stringify({ app: 'RONAQ Chat', qrId, approveCode });
  let qrSvg = null;
  try {
    // Lazy require: if the qrcode package is missing/fails, the frontend
    // falls back to showing qrText / the manual approve code.
    const QRCode = require('qrcode');
    qrSvg = await QRCode.toString(qrText, { type: 'svg', margin: 1, width: 320 });
  } catch (_) {
    qrSvg = null;
  }
  return {
    status: 200,
    body: { ok: true, qrId, pollSecret, qrText, qrSvg, expiresAt: expiresAt.toISOString() },
  };
}

async function qrPoll(req, query) {
  const qrId = String(query.get('qrId') || '');
  const pollSecret = String(query.get('pollSecret') || '');
  if (!qrId || !pollSecret) throw L.httpError(400, 'QR maloomat mukammal nahi.');
  // Polling every ~2s for the 2-minute life is ~60 calls; allow headroom.
  L.rateLimit('qr-poll:' + L.clientIp(req) + ':' + qrId, 180, 5 * 60 * 1000);
  const row = (await L.q('SELECT * FROM chat_qr_sessions WHERE id=$1', [qrId])).rows[0];
  if (!row) return { status: 200, body: { status: 'expired' } };
  if (!L.secretMatches(pollSecret, row.poll_secret_hash)) {
    throw L.httpError(401, 'QR maloomat ghalat hai.');
  }
  if (row.status === 'consumed') return { status: 200, body: { status: 'consumed' } };
  if (row.status === 'revoked') return { status: 200, body: { status: 'revoked' } };
  if (row.status === 'expired' || new Date(row.expires_at).getTime() <= Date.now()) {
    if (row.status !== 'expired') {
      await L.q(
        "UPDATE chat_qr_sessions SET status='expired' WHERE id=$1 AND status IN ('pending','approved')",
        [qrId]).catch(() => {});
    }
    return { status: 200, body: { status: 'expired' } };
  }
  if (row.status === 'pending') {
    return { status: 200, body: { status: 'pending', expiresAt: L.iso(row.expires_at) } };
  }
  // status === 'approved': consume atomically so the token is issued once.
  const consumed = (await L.q(
    `UPDATE chat_qr_sessions SET status='consumed', consumed_at=now()
     WHERE id=$1 AND status='approved' AND expires_at > now() RETURNING *`,
    [qrId])).rows[0];
  if (!consumed) return { status: 200, body: { status: 'consumed' } };
  const user = (await L.q('SELECT * FROM chat_users WHERE id=$1', [consumed.user_id])).rows[0];
  if (!user || !user.verified || user.disabled) {
    return { status: 200, body: { status: 'revoked' } };
  }
  if (consumed.device_id) {
    const dev = (await L.q(
      'SELECT revoked FROM chat_devices WHERE id=$1 AND user_id=$2',
      [consumed.device_id, user.id])).rows[0];
    if (!dev || dev.revoked) return { status: 200, body: { status: 'revoked' } };
    await L.q('UPDATE chat_devices SET last_seen=now() WHERE id=$1', [consumed.device_id])
      .catch(() => {});
  }
  await L.q('UPDATE chat_users SET last_seen=now() WHERE id=$1', [user.id]).catch(() => {});
  return {
    status: 200,
    body: {
      ok: true, status: 'approved',
      token: L.signToken(user.id, consumed.device_id || null),
      user: L.publicUser(user),
      deviceId: consumed.device_id || null,
    },
  };
}

async function qrApprove(req, me, body) {
  L.rateLimit('qr-approve:' + me.id, 20, 10 * 60 * 1000);
  L.rateLimit('qr-approve-ip:' + L.clientIp(req), 40, 10 * 60 * 1000);
  const qrId = String(body.qrId || '');
  const approveCode = String(body.approveCode || '');
  const deviceName = cleanDeviceName(body.deviceName);
  const generic = () => L.httpError(400, 'QR code ghalat hai ya expire ho gaya. Naya QR banwayein.');
  if (!qrId || !approveCode) throw generic();
  const row = (await L.q('SELECT * FROM chat_qr_sessions WHERE id=$1', [qrId])).rows[0];
  if (!row || row.status !== 'pending'
      || new Date(row.expires_at).getTime() <= Date.now()
      || !L.secretMatches(approveCode, row.approve_code_hash)) {
    throw generic();
  }
  // Create the linked device first, then flip the session atomically, so a
  // poll can never consume an approved session before its device is linked.
  const deviceId = crypto.randomUUID();
  await L.q(
    'INSERT INTO chat_devices (id, user_id, name, last_seen) VALUES ($1,$2,$3,now())',
    [deviceId, me.id, deviceName]);
  const approved = (await L.q(
    `UPDATE chat_qr_sessions
     SET status='approved', user_id=$1, device_name=$2, device_id=$3, approved_at=now()
     WHERE id=$4 AND status='pending' AND expires_at > now() RETURNING id`,
    [me.id, deviceName, deviceId, qrId])).rows[0];
  if (!approved) {
    await L.q('DELETE FROM chat_devices WHERE id=$1', [deviceId]).catch(() => {});
    throw generic();
  }
  return { status: 200, body: { ok: true, deviceId, device: { id: deviceId, name: deviceName } } };
}

/* ---- Link with phone number (8-character code, linked-device style) ----
 * Computer/browser: user types their mobile number, screen shows an
 * 8-character code (XXXX-XXXX). In the mobile app: Linked devices >
 * Link with phone number, type the code to approve. One-time, 3-minute
 * expiry, session revocable from Linked Devices like QR sessions. */
const LINK_TTL_MS = 3 * 60 * 1000;
function makeLinkCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  const bytes = crypto.randomBytes(8);
  for (let i = 0; i < 8; i += 1) out += alphabet[bytes[i] % alphabet.length];
  return out.slice(0, 4) + '-' + out.slice(4);
}
async function linkStart(req, body) {
  L.rateLimit('link-start:' + L.clientIp(req), 10, 10 * 60 * 1000);
  const phone = L.cleanPhone(body && body.phone);
  if (!phone) throw L.httpError(400, 'Mobile number sahi likhein.');
  const user = (await L.q(
    'SELECT id FROM chat_users WHERE phone=$1 AND verified=true AND disabled=false',
    [phone])).rows[0];
  if (!user) throw L.httpError(404, 'Is number par RONAQ Chat account nahi mila. Pehle mobile app mein account banayein.');
  const linkId = crypto.randomUUID();
  const pollSecret = crypto.randomBytes(32).toString('base64url');
  const code = makeLinkCode();
  const expiresAt = new Date(Date.now() + LINK_TTL_MS);
  await L.q(
    `INSERT INTO chat_qr_sessions
       (id, poll_secret_hash, approve_code_hash, status, device_name, phone, expires_at)
     VALUES ($1,$2,$3,'pending',$4,$5,$6)`,
    [linkId, L.secretHash(pollSecret), L.secretHash(code.replace('-', '')),
     body && body.deviceName ? cleanDeviceName(body.deviceName) : null,
     phone, expiresAt.toISOString()]);
  return { status: 200, body: { ok: true, linkId, pollSecret, code, expiresAt: expiresAt.toISOString() } };
}
async function linkApprove(req, me, body) {
  L.rateLimit('link-approve:' + me.id, 20, 10 * 60 * 1000);
  const code = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const generic = () => L.httpError(400, 'Code ghalat hai ya expire ho gaya. Computer par naya code banwayein.');
  if (code.length !== 8) throw generic();
  const rows = (await L.q(
    `SELECT * FROM chat_qr_sessions
     WHERE phone=$1 AND status='pending' AND expires_at > now()
     ORDER BY created_at DESC LIMIT 5`, [me.phone])).rows;
  const row = rows.find((r) => L.secretMatches(code, r.approve_code_hash));
  if (!row) throw generic();
  const deviceName = cleanDeviceName(body.deviceName || row.device_name);
  const deviceId = crypto.randomUUID();
  await L.q(
    'INSERT INTO chat_devices (id, user_id, name, last_seen) VALUES ($1,$2,$3,now())',
    [deviceId, me.id, deviceName]);
  const approved = (await L.q(
    `UPDATE chat_qr_sessions
     SET status='approved', user_id=$1, device_name=$2, device_id=$3, approved_at=now()
     WHERE id=$4 AND status='pending' AND expires_at > now() RETURNING id`,
    [me.id, deviceName, deviceId, row.id])).rows[0];
  if (!approved) {
    await L.q('DELETE FROM chat_devices WHERE id=$1', [deviceId]).catch(() => {});
    throw generic();
  }
  return { status: 200, body: { ok: true, deviceId, device: { id: deviceId, name: deviceName } } };
}

async function listDevices(me) {
  const rows = (await L.q(
    `SELECT id, name, created_at, last_seen, revoked FROM chat_devices
     WHERE user_id=$1 AND revoked=false ORDER BY created_at DESC LIMIT 50`,
    [me.id])).rows;
  return {
    status: 200,
    body: {
      devices: rows.map((r) => ({
        id: r.id, name: r.name,
        createdAt: L.iso(r.created_at), lastSeen: L.iso(r.last_seen),
        current: !!me._deviceId && r.id === me._deviceId,
      })),
    },
  };
}

async function revokeDevice(me, body) {
  const deviceId = String(body.deviceId || '');
  if (!deviceId) throw L.httpError(400, 'Device chunein.');
  const row = (await L.q(
    'UPDATE chat_devices SET revoked=true WHERE id=$1 AND user_id=$2 RETURNING id',
    [deviceId, me.id])).rows[0];
  if (!row) throw L.httpError(404, 'Device nahi mila.');
  // Any approved-but-not-yet-polled QR session for this device dies too.
  await L.q(
    "UPDATE chat_qr_sessions SET status='revoked' WHERE device_id=$1 AND status='approved'",
    [deviceId]).catch(() => {});
  return { status: 200, body: { ok: true } };
}

/* ---------------- people & contacts ---------------- */

async function listUsers(me, query) {
  const search = String(query.get('search') || '').trim().slice(0, 80);
  let rows;
  if (search.length >= 2) {
    const like = '%' + search.replace(/[%_\\]/g, '\\$&') + '%';
    const digits = search.replace(/[^\d+]/g, '');
    rows = (await L.q(
      `SELECT u.id, u.name, u.phone, u.about, u.photo, u.last_seen,
              (c.contact_id IS NOT NULL) AS saved
       FROM chat_users u
       LEFT JOIN chat_contacts c ON c.owner_id=$1 AND c.contact_id=u.id
       WHERE u.id<>$1 AND u.verified=true AND u.disabled=false
         AND (u.name ILIKE $2 OR ($3<>'' AND u.phone LIKE '%' || $3 || '%'))
       ORDER BY saved DESC, u.name ASC LIMIT 50`,
      [me.id, like, digits])).rows;
  } else {
    // No search: people I saved.
    rows = (await L.q(
      `SELECT u.id, u.name, u.phone, u.about, u.photo, u.last_seen, true AS saved
       FROM chat_contacts c JOIN chat_users u ON u.id=c.contact_id
       WHERE c.owner_id=$1 AND u.verified=true AND u.disabled=false
       ORDER BY u.name ASC LIMIT 200`, [me.id])).rows;
  }
  return {
    status: 200,
    body: {
      users: rows.map((r) => ({
        id: r.id, name: r.name, phone: r.phone, about: r.about || '',
        photo: r.photo || null, online: L.isOnline(r.last_seen),
        lastSeen: L.iso(r.last_seen), saved: !!r.saved,
      })),
    },
  };
}

async function saveContact(me, body) {
  const userId = String(body.userId || '');
  if (!userId || userId === me.id) throw L.httpError(400, 'Sahi user chunein.');
  const target = (await L.q(
    'SELECT id FROM chat_users WHERE id=$1 AND verified=true AND disabled=false', [userId])).rows[0];
  if (!target) throw L.httpError(404, 'User nahi mila.');
  await L.q(
    'INSERT INTO chat_contacts (owner_id, contact_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
    [me.id, userId]);
  return { status: 200, body: { ok: true } };
}

async function deleteContact(me, userId) {
  await L.q('DELETE FROM chat_contacts WHERE owner_id=$1 AND contact_id=$2', [me.id, userId]);
  return { status: 200, body: { ok: true } };
}

/* ---------------- conversations & messages ---------------- */

async function listConversations(me) {
  const rows = (await L.q(
    `SELECT c.id, c.type, c.title, c.photo, c.updated_at,
            (SELECT COUNT(*)::int FROM chat_members mm WHERE mm.conversation_id=c.id) AS member_count,
            ou.id AS other_id, ou.name AS other_name, ou.photo AS other_photo,
            ou.phone AS other_phone, ou.last_seen AS other_last_seen,
            lm.body AS last_body, lm.image AS last_image,
            lm.created_at AS last_at, lm.sender_id AS last_sender_id,
            (SELECT COUNT(*)::int FROM chat_messages um
             WHERE um.conversation_id=c.id AND um.sender_id<>$1
               AND (m.last_read_at IS NULL OR um.created_at > m.last_read_at)) AS unread
     FROM chat_members m
     JOIN chat_conversations c ON c.id=m.conversation_id
     LEFT JOIN chat_members om
       ON om.conversation_id=c.id AND om.user_id<>$1 AND c.type='direct'
     LEFT JOIN chat_users ou ON ou.id=om.user_id
     LEFT JOIN LATERAL (
       SELECT body, image, created_at, sender_id FROM chat_messages
       WHERE conversation_id=c.id ORDER BY created_at DESC LIMIT 1
     ) lm ON true
     WHERE m.user_id=$1
     ORDER BY COALESCE(lm.created_at, c.updated_at) DESC LIMIT 200`, [me.id])).rows;
  return {
    status: 200,
    body: {
      conversations: rows.map((r) => ({
        id: r.id,
        type: r.type,
        title: r.type === 'group' ? (r.title || 'Group') : (r.other_name || 'User'),
        photo: r.type === 'group' ? (r.photo || null) : (r.other_photo || null),
        lastMessage: r.last_body ? String(r.last_body).slice(0, 120)
          : (r.last_image ? '📷 Photo' : ''),
        lastSenderId: r.last_sender_id || null,
        lastAt: L.iso(r.last_at || r.updated_at),
        unread: r.unread || 0,
        otherId: r.type === 'direct' ? (r.other_id || null) : null,
        otherPhone: r.type === 'direct' ? (r.other_phone || null) : null,
        online: r.type === 'direct' ? L.isOnline(r.other_last_seen) : false,
        lastSeen: r.type === 'direct' ? L.iso(r.other_last_seen) : null,
        memberCount: r.member_count || 0,
      })),
    },
  };
}

async function createDirect(me, body) {
  const userId = String(body.userId || '');
  if (!userId || userId === me.id) throw L.httpError(400, 'Sahi user chunein.');
  const target = (await L.q(
    'SELECT id FROM chat_users WHERE id=$1 AND verified=true AND disabled=false', [userId])).rows[0];
  if (!target) throw L.httpError(404, 'User nahi mila.');
  const key = [me.id, userId].sort().join(':');
  const existing = (await L.q(
    'SELECT id FROM chat_conversations WHERE direct_key=$1', [key])).rows[0];
  if (existing) return { status: 200, body: { ok: true, id: existing.id } };
  const id = crypto.randomUUID();
  const inserted = (await L.q(
    `INSERT INTO chat_conversations (id, type, direct_key, created_by)
     VALUES ($1,'direct',$2,$3) ON CONFLICT (direct_key) DO NOTHING RETURNING id`,
    [id, key, me.id])).rows[0];
  const convId = inserted ? inserted.id
    : (await L.q('SELECT id FROM chat_conversations WHERE direct_key=$1', [key])).rows[0].id;
  await L.q(
    `INSERT INTO chat_members (conversation_id, user_id) VALUES ($1,$2),($1,$3)
     ON CONFLICT DO NOTHING`, [convId, me.id, userId]);
  return { status: 200, body: { ok: true, id: convId } };
}

async function createGroup(me, body) {
  const name = String(body.name || '').trim().slice(0, 80);
  if (name.length < 2) throw L.httpError(400, 'Group ka naam likhein.');
  const photo = L.cleanImage(body.photo, L.CAPS.groupPhoto, 'Group photo');
  const rawIds = Array.isArray(body.memberIds) ? body.memberIds : [];
  const memberIds = [...new Set(rawIds.map(String))].filter((id) => id && id !== me.id);
  if (memberIds.length < 1) throw L.httpError(400, 'Kam se kam 1 member chunein.');
  if (memberIds.length > 100) throw L.httpError(400, 'Zyada se zyada 100 members.');
  const placeholders = memberIds.map((_, i) => '$' + (i + 1)).join(',');
  const found = (await L.q(
    'SELECT id FROM chat_users WHERE id IN (' + placeholders + ') AND verified=true AND disabled=false',
    memberIds)).rows;
  if (found.length !== memberIds.length) throw L.httpError(400, 'Kuch members nahi mile.');
  const id = crypto.randomUUID();
  await L.q(
    `INSERT INTO chat_conversations (id, type, title, photo, created_by)
     VALUES ($1,'group',$2,$3,$4)`, [id, name, photo, me.id]);
  const all = [me.id, ...memberIds];
  for (const uid of all) {
    await L.q(
      'INSERT INTO chat_members (conversation_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [id, uid]);
  }
  return { status: 200, body: { ok: true, id } };
}

async function memberRow(me, convId) {
  const row = (await L.q(
    'SELECT * FROM chat_members WHERE conversation_id=$1 AND user_id=$2',
    [convId, me.id])).rows[0];
  if (!row) throw L.httpError(404, 'Conversation nahi mili.');
  return row;
}

async function listMessages(me, convId, query) {
  const mine = await memberRow(me, convId);
  let limit = Number(query.get('limit') || 100);
  if (!Number.isFinite(limit)) limit = 100;
  limit = Math.min(200, Math.max(1, Math.floor(limit)));
  const before = query.get('before');
  const params = [convId];
  let beforeSql = '';
  if (before && !Number.isNaN(Date.parse(before))) {
    params.push(new Date(before).toISOString());
    beforeSql = ' AND msg.created_at < $' + params.length;
  }
  params.push(limit);
  const rows = (await L.q(
    `SELECT msg.id, msg.sender_id, msg.body, msg.image, msg.created_at,
            u.name AS sender_name, u.photo AS sender_photo
     FROM chat_messages msg JOIN chat_users u ON u.id=msg.sender_id
     WHERE msg.conversation_id=$1${beforeSql}
     ORDER BY msg.created_at DESC LIMIT $${params.length}`, params)).rows.reverse();
  const members = (await L.q(
    'SELECT user_id, last_read_at FROM chat_members WHERE conversation_id=$1', [convId])).rows;
  const readAt = {};
  for (const m of members) readAt[m.user_id] = m.last_read_at ? new Date(m.last_read_at).getTime() : 0;
  return {
    status: 200,
    body: {
      messages: rows.map((r) => {
        const t = new Date(r.created_at).getTime();
        const others = members.filter((m) => m.user_id !== r.sender_id);
        return {
          id: r.id,
          senderId: r.sender_id,
          senderName: r.sender_name,
          senderPhoto: r.sender_photo || null,
          body: r.body || '',
          image: r.image || null,
          createdAt: L.iso(r.created_at),
          readByMe: !!(r.sender_id === me.id
            || (mine.last_read_at && new Date(mine.last_read_at).getTime() >= t)),
          // Ticks: every other member has read up to this message.
          readByOther: others.length > 0 && others.every((m) => (readAt[m.user_id] || 0) >= t),
        };
      }),
    },
  };
}

async function sendMessage(me, convId, body) {
  L.rateLimit('msg:' + me.id, 60, 60 * 1000);
  await memberRow(me, convId);
  const text = String(body.body || '').trim().slice(0, 4000);
  const image = L.cleanImage(body.image, L.CAPS.messageImage, 'Photo');
  if (!text && !image) throw L.httpError(400, 'Message ya photo bhejein.');
  const id = crypto.randomUUID();
  const row = (await L.q(
    `INSERT INTO chat_messages (id, conversation_id, sender_id, body, image)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`, [id, convId, me.id, text, image])).rows[0];
  await L.q('UPDATE chat_conversations SET updated_at=now() WHERE id=$1', [convId]);
  await L.q(
    'UPDATE chat_members SET last_read_at=now() WHERE conversation_id=$1 AND user_id=$2',
    [convId, me.id]);
  return {
    status: 200,
    body: {
      ok: true, id,
      message: {
        id, senderId: me.id, senderName: me.name, senderPhoto: me.photo || null,
        body: text, image, createdAt: L.iso(row.created_at),
        readByMe: true, readByOther: false,
      },
    },
  };
}

async function markRead(me, convId) {
  await memberRow(me, convId);
  await L.q(
    'UPDATE chat_members SET last_read_at=now() WHERE conversation_id=$1 AND user_id=$2',
    [convId, me.id]);
  return { status: 200, body: { ok: true } };
}

/* ---------------- status (24h) ----------------
 * Visibility rule: my own status; admin status to everyone; anyone else's
 * status only if *I* saved that person's number (contact row owner=me).
 */
const STATUS_VISIBLE = `(
  s.user_id=$1
  OR ($2<>'' AND lower(u.email)=$2)
  OR EXISTS (SELECT 1 FROM chat_contacts ct
             WHERE ct.owner_id=$1 AND ct.contact_id=s.user_id)
)`;

async function listStatus(me) {
  const rows = (await L.q(
    `SELECT s.id, s.user_id, s.text, s.image, s.created_at, s.expires_at,
            u.name, u.photo, u.phone, u.email AS poster_email,
            COUNT(v.status_id)::int AS viewer_count
     FROM chat_status s JOIN chat_users u ON u.id=s.user_id
     LEFT JOIN chat_status_views v ON v.status_id=s.id
     LEFT JOIN chat_contacts ct ON ct.owner_id=$1 AND ct.contact_id=s.user_id
     WHERE s.expires_at > now() AND u.disabled=false AND (
       s.user_id=$1 OR ($2<>'' AND lower(u.email)=$2) OR ct.contact_id IS NOT NULL)
     GROUP BY s.id, s.user_id, s.text, s.image, s.created_at, s.expires_at, u.name, u.photo, u.phone, u.email
     ORDER BY s.created_at DESC LIMIT 200`, [me.id, L.adminEmail()])).rows;
  // Viewers list only for my own statuses.
  const myIds = rows.filter((r) => r.user_id === me.id).map((r) => r.id);
  const viewersByStatus = {};
  if (myIds.length) {
    const ph = myIds.map((_, i) => '$' + (i + 1)).join(',');
    const views = (await L.q(
      `SELECT v.status_id, v.viewed_at, u.id, u.name, u.phone, u.photo
       FROM chat_status_views v JOIN chat_users u ON u.id=v.viewer_id
       WHERE v.status_id IN (${ph}) ORDER BY v.viewed_at DESC`, myIds)).rows;
    for (const v of views) {
      (viewersByStatus[v.status_id] = viewersByStatus[v.status_id] || []).push({
        id: v.id, name: v.name, phone: v.phone, photo: v.photo || null,
        viewedAt: L.iso(v.viewed_at),
      });
    }
  }
  return {
    status: 200,
    body: {
      statuses: rows.map((r) => ({
        id: r.id, userId: r.user_id, name: r.name, phone: r.phone,
        photo: r.photo || null, text: r.text || '', image: r.image || null,
        createdAt: L.iso(r.created_at), expiresAt: L.iso(r.expires_at),
        viewers: viewersByStatus[r.id] || [],
        viewerCount: r.viewer_count || 0,
        mine: r.user_id === me.id,
        admin: L.isAdminEmail(r.poster_email), // boolean only, never the email
      })),
    },
  };
}

async function postStatus(me, body) {
  L.rateLimit('status:' + me.id, 30, 3600 * 1000);
  const text = String(body.text || '').trim().slice(0, 500);
  const image = L.cleanImage(body.image, L.CAPS.statusImage, 'Status photo');
  if (!text && !image) throw L.httpError(400, 'Status mein text ya photo ho.');
  const id = crypto.randomUUID();
  const row = (await L.q(
    `INSERT INTO chat_status (id, user_id, text, image, expires_at)
     VALUES ($1,$2,$3,$4, now() + interval '24 hours') RETURNING *`,
    [id, me.id, text, image])).rows[0];
  return {
    status: 200,
    body: {
      ok: true, id,
      status: {
        id, userId: me.id, name: me.name, phone: me.phone, photo: me.photo || null,
        text, image, createdAt: L.iso(row.created_at), expiresAt: L.iso(row.expires_at),
        viewers: [], viewerCount: 0, mine: true, admin: L.isAdminEmail(me.email),
      },
    },
  };
}

async function viewStatus(me, statusId) {
  const row = (await L.q(
    `SELECT s.id, s.user_id FROM chat_status s JOIN chat_users u ON u.id=s.user_id
     WHERE s.id=$3 AND s.expires_at > now() AND u.disabled=false AND ${STATUS_VISIBLE}`,
    [me.id, L.adminEmail(), statusId])).rows[0];
  if (!row) throw L.httpError(404, 'Status nahi mila.');
  if (row.user_id !== me.id) {
    await L.q(
      `INSERT INTO chat_status_views (status_id, viewer_id) VALUES ($1,$2)
       ON CONFLICT DO NOTHING`, [statusId, me.id]);
  }
  return { status: 200, body: { ok: true } };
}

async function deleteStatus(me, statusId) {
  const row = (await L.q('SELECT user_id FROM chat_status WHERE id=$1', [statusId])).rows[0];
  if (!row) throw L.httpError(404, 'Status nahi mila.');
  if (row.user_id !== me.id && !L.isAdminEmail(me.email)) {
    throw L.httpError(403, 'Sirf apna status delete kar sakte hain.');
  }
  await L.q('DELETE FROM chat_status WHERE id=$1', [statusId]);
  return { status: 200, body: { ok: true } };
}

/* ---------------- calls & WebRTC signaling ---------------- */

async function listCalls(me) {
  const rows = (await L.q(
    `SELECT c.id, c.caller_id, c.callee_id, c.status, c.started_at, c.ended_at,
            cu.name AS caller_name, cu.photo AS caller_photo,
            eu.name AS callee_name, eu.photo AS callee_photo
     FROM chat_calls c
     JOIN chat_users cu ON cu.id=c.caller_id
     JOIN chat_users eu ON eu.id=c.callee_id
     WHERE c.caller_id=$1 OR c.callee_id=$1
     ORDER BY c.started_at DESC LIMIT 50`, [me.id])).rows;
  return {
    status: 200,
    body: {
      calls: rows.map((r) => {
        const outgoing = r.caller_id === me.id;
        return {
          id: r.id, callerId: r.caller_id, calleeId: r.callee_id,
          otherId: outgoing ? r.callee_id : r.caller_id,
          otherName: outgoing ? r.callee_name : r.caller_name,
          otherPhoto: (outgoing ? r.callee_photo : r.caller_photo) || null,
          direction: outgoing ? 'outgoing' : 'incoming',
          status: r.status,
          startedAt: L.iso(r.started_at), endedAt: L.iso(r.ended_at),
        };
      }),
    },
  };
}

async function findActiveCall(meId, otherId, callId) {
  if (callId) {
    const row = (await L.q(
      `SELECT * FROM chat_calls WHERE id=$1
         AND ((caller_id=$2 AND callee_id=$3) OR (caller_id=$3 AND callee_id=$2))`,
      [String(callId), meId, otherId])).rows[0];
    if (row) return row;
  }
  return (await L.q(
    `SELECT * FROM chat_calls
     WHERE ((caller_id=$1 AND callee_id=$2) OR (caller_id=$2 AND callee_id=$1))
       AND status IN ('ringing','ongoing')
       AND started_at > now() - interval '2 hours'
     ORDER BY started_at DESC LIMIT 1`, [meId, otherId])).rows[0] || null;
}

async function signal(me, body) {
  L.rateLimit('signal:' + me.id, 240, 60 * 1000);
  const toUserId = String(body.toUserId || '');
  const type = String(body.type || '');
  if (!SIGNAL_TYPES.has(type)) throw L.httpError(400, 'Call signal type ghalat hai.');
  if (!toUserId || toUserId === me.id) throw L.httpError(400, 'Sahi user chunein.');
  const target = (await L.q(
    'SELECT id FROM chat_users WHERE id=$1 AND verified=true AND disabled=false', [toUserId])).rows[0];
  if (!target) throw L.httpError(404, 'User nahi mila.');
  let data = (body.data && typeof body.data === 'object') ? body.data : {};
  if (JSON.stringify(data).length > 30000) throw L.httpError(413, 'Call data bohat bara hai.');

  let callId = data.callId ? String(data.callId) : null;
  if (type === 'offer') {
    callId = crypto.randomUUID();
    await L.q(
      `INSERT INTO chat_calls (id, caller_id, callee_id, status)
       VALUES ($1,$2,$3,'ringing')`, [callId, me.id, toUserId]);
    data = Object.assign({}, data, { callId });
  } else if (type === 'answer') {
    const call = await findActiveCall(me.id, toUserId, callId);
    if (call) {
      callId = call.id;
      await L.q("UPDATE chat_calls SET status='ongoing' WHERE id=$1 AND status='ringing'", [call.id]);
      data = Object.assign({}, data, { callId });
    }
  } else if (type === 'end' || type === 'reject' || type === 'busy') {
    const call = await findActiveCall(me.id, toUserId, callId);
    if (call) {
      callId = call.id;
      const status = type === 'reject' ? 'rejected' : type === 'busy' ? 'busy' : 'ended';
      await L.q(
        'UPDATE chat_calls SET status=$1, ended_at=now() WHERE id=$2 AND ended_at IS NULL',
        [status, call.id]);
      data = Object.assign({}, data, { callId });
    }
  }

  const id = crypto.randomUUID();
  await L.q(
    `INSERT INTO chat_signals (id, from_user_id, to_user_id, type, data, expires_at)
     VALUES ($1,$2,$3,$4,$5::jsonb, now() + interval '2 minutes')`,
    [id, me.id, toUserId, type, JSON.stringify(data)]);
  return { status: 200, body: { ok: true, signalId: id, callId } };
}

async function pollSignals(me) {
  const rows = (await L.q(
    `SELECT s.id, s.from_user_id, s.type, s.data, s.created_at,
            u.name AS from_name, u.photo AS from_photo
     FROM chat_signals s JOIN chat_users u ON u.id=s.from_user_id
     WHERE s.to_user_id=$1 AND s.expires_at > now()
     ORDER BY s.created_at ASC LIMIT 50`, [me.id])).rows;
  if (rows.length) {
    await L.q('DELETE FROM chat_signals WHERE id = ANY($1)', [rows.map((r) => r.id)]);
  }
  await L.q(
    'DELETE FROM chat_signals WHERE to_user_id=$1 AND expires_at <= now()', [me.id]
  ).catch(() => {});
  return {
    status: 200,
    body: {
      signals: rows.map((r) => ({
        id: r.id, fromUserId: r.from_user_id, fromName: r.from_name,
        fromPhoto: r.from_photo || null, type: r.type,
        data: r.data || {}, createdAt: L.iso(r.created_at),
      })),
    },
  };
}

/* ---------------- profile ---------------- */

async function updateProfile(me, body) {
  const sets = [];
  const params = [];
  const add = (col, val) => { params.push(val); sets.push(col + '=$' + params.length); };
  if (body.name !== undefined) add('name', L.cleanName(body.name));
  if (body.about !== undefined) add('about', String(body.about || '').trim().slice(0, 200));
  if (body.photo !== undefined) add('photo', L.cleanImage(body.photo, L.CAPS.profilePhoto, 'Profile photo'));
  if (!sets.length) throw L.httpError(400, 'Kuch change nahi bheja.');
  params.push(me.id);
  const row = (await L.q(
    `UPDATE chat_users SET ${sets.join(', ')}, updated_at=now()
     WHERE id=$${params.length} RETURNING *`, params)).rows[0];
  return { status: 200, body: { ok: true, user: L.publicUser(row) } };
}

async function changePassword(me, body) {
  L.rateLimit('pw:' + me.id, 10, 3600 * 1000);
  const ok = await L.checkPassword(String(body.oldPassword || ''), me.password_hash);
  if (!ok) throw L.httpError(401, 'Purana password ghalat hai.');
  const hash = await L.hashPassword(L.cleanPassword(body.newPassword));
  await L.q('UPDATE chat_users SET password_hash=$1, updated_at=now() WHERE id=$2', [hash, me.id]);
  return { status: 200, body: { ok: true } };
}

/* ---------------- admin ----------------
 * Admin sees people + conversation metadata only. Message bodies are
 * never selected here. The admin's own email is nulled out of the list.
 */
async function adminUsers(me) {
  requireAdmin(me);
  const users = (await L.q(
    `SELECT u.id, u.name, u.phone, u.email, u.about, u.photo, u.verified,
            u.disabled, u.last_seen, u.created_at,
            COUNT(m.conversation_id)::int AS conversation_count
     FROM chat_users u LEFT JOIN chat_members m ON m.user_id=u.id
     GROUP BY u.id, u.name, u.phone, u.email, u.about, u.photo, u.verified, u.disabled, u.last_seen, u.created_at ORDER BY u.created_at DESC LIMIT 500`)).rows;
  const conversations = (await L.q(
    `SELECT c.id, c.type, c.title, c.created_at,
            COALESCE(mc.member_count,0)::int AS member_count,
            COALESCE(gc.message_count,0)::int AS message_count,
            gc.last_at
     FROM chat_conversations c
     LEFT JOIN (SELECT conversation_id, COUNT(*) AS member_count FROM chat_members GROUP BY conversation_id) mc ON mc.conversation_id=c.id
     LEFT JOIN (SELECT conversation_id, COUNT(*) AS message_count, MAX(created_at) AS last_at FROM chat_messages GROUP BY conversation_id) gc ON gc.conversation_id=c.id
     ORDER BY c.updated_at DESC LIMIT 200`)).rows;
  return {
    status: 200,
    body: {
      users: users.map((r) => {
        const admin = L.isAdminEmail(r.email);
        return {
          id: r.id, name: r.name, phone: r.phone,
          email: admin ? null : r.email, // never show the admin email
          about: r.about || '', photo: r.photo || null,
          online: L.isOnline(r.last_seen), lastSeen: L.iso(r.last_seen),
          verified: !!r.verified, disabled: !!r.disabled, isAdmin: admin,
          createdAt: L.iso(r.created_at), conversationCount: r.conversation_count || 0,
        };
      }),
      conversations: conversations.map((r) => ({
        id: r.id, type: r.type,
        title: r.type === 'group' ? (r.title || 'Group') : null,
        memberCount: r.member_count || 0, messageCount: r.message_count || 0,
        lastAt: L.iso(r.last_at), createdAt: L.iso(r.created_at),
      })),
    },
  };
}

async function adminDisable(me, body) {
  requireAdmin(me);
  const userId = String(body.userId || '');
  if (!userId) throw L.httpError(400, 'User chunein.');
  if (userId === me.id) throw L.httpError(400, 'Apna account band nahi kar sakte.');
  const row = (await L.q(
    'UPDATE chat_users SET disabled=$1, updated_at=now() WHERE id=$2 RETURNING id',
    [!!body.disabled, userId])).rows[0];
  if (!row) throw L.httpError(404, 'User nahi mila.');
  return { status: 200, body: { ok: true } };
}

async function adminBroadcast(me, body) {
  requireAdmin(me);
  const text = String(body.text || '').trim().slice(0, 500);
  const image = L.cleanImage(body.image, L.CAPS.statusImage, 'Photo');
  if (!text && !image) throw L.httpError(400, 'Broadcast text likhein.');
  const id = crypto.randomUUID();
  // A broadcast is an admin status: visible to everyone for 24 hours.
  await L.q(
    `INSERT INTO chat_status (id, user_id, text, image, expires_at)
     VALUES ($1,$2,$3,$4, now() + interval '24 hours')`, [id, me.id, text, image]);
  return { status: 200, body: { ok: true, id } };
}

/* ---------------- router ---------------- */

module.exports = async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
  try {
    const { segments, query } = routeOf(req);
    const method = req.method || 'GET';
    const [a, b, c] = segments;
    let result;

    if (segments.length === 0 || a === 'health') {
      if (method !== 'GET') throw L.httpError(405, 'Method allowed nahi.');
      result = {
        status: 200,
        body: {
          ok: true, service: 'ronaq-chat',
          databaseConfigured: !!process.env.DATABASE_URL,
          emailConfigured: !!(
            (process.env.BREVO_API_KEY && process.env.CHAT_FROM_EMAIL) ||
            (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS)),
        },
      };
    } else if (a === 'signup' && segments.length === 1) {
      if (method !== 'POST') throw L.httpError(405, 'Method allowed nahi.');
      result = await signup(req, await readBody(req));
    } else if (a === 'verify' && segments.length === 1) {
      if (method !== 'POST') throw L.httpError(405, 'Method allowed nahi.');
      result = await verify(req, await readBody(req));
    } else if (a === 'resend' && segments.length === 1) {
      if (method !== 'POST') throw L.httpError(405, 'Method allowed nahi.');
      result = await resend(req, await readBody(req));
    } else if (a === 'login' && segments.length === 1) {
      if (method !== 'POST') throw L.httpError(405, 'Method allowed nahi.');
      result = await login(req, await readBody(req));
    } else if (a === 'qr' && b === 'start' && segments.length === 2) {
      if (method !== 'POST') throw L.httpError(405, 'Method allowed nahi.');
      result = await qrStart(req, await readBody(req).catch(() => ({})));
    } else if (a === 'qr' && b === 'poll' && segments.length === 2) {
      if (method !== 'GET') throw L.httpError(405, 'Method allowed nahi.');
      result = await qrPoll(req, query);
    } else if (a === 'link' && b === 'start' && segments.length === 2) {
      if (method !== 'POST') throw L.httpError(405, 'Method allowed nahi.');
      result = await linkStart(req, await readBody(req));
    } else if (a === 'link' && b === 'poll' && segments.length === 2) {
      if (method !== 'GET') throw L.httpError(405, 'Method allowed nahi.');
      const q2 = new URLSearchParams(query);
      if (!q2.get('qrId') && q2.get('linkId')) q2.set('qrId', q2.get('linkId'));
      result = await qrPoll(req, q2);
    } else {
      const me = await requireUser(req);
      if (a === 'me' && segments.length === 1 && method === 'GET') {
        result = { status: 200, body: { user: L.publicUser(me) } };
      } else if (a === 'profile' && segments.length === 1 && method === 'POST') {
        result = await updateProfile(me, await readBody(req));
      } else if (a === 'password' && segments.length === 1 && method === 'POST') {
        result = await changePassword(me, await readBody(req));
      } else if (a === 'qr' && b === 'approve' && segments.length === 2 && method === 'POST') {
        result = await qrApprove(req, me, await readBody(req));
      } else if (a === 'link' && b === 'approve' && segments.length === 2 && method === 'POST') {
        result = await linkApprove(req, me, await readBody(req));
      } else if (a === 'devices' && segments.length === 1 && method === 'GET') {
        result = await listDevices(me);
      } else if (a === 'devices' && b === 'revoke' && segments.length === 2 && method === 'POST') {
        result = await revokeDevice(me, await readBody(req));
      } else if (a === 'users' && segments.length === 1 && method === 'GET') {
        result = await listUsers(me, query);
      } else if (a === 'contacts' && segments.length === 1 && method === 'POST') {
        result = await saveContact(me, await readBody(req));
      } else if (a === 'contacts' && segments.length === 2 && method === 'DELETE') {
        result = await deleteContact(me, b);
      } else if (a === 'conversations' && segments.length === 1 && method === 'GET') {
        result = await listConversations(me);
      } else if (a === 'conversations' && segments.length === 1 && method === 'POST') {
        result = await createDirect(me, await readBody(req));
      } else if (a === 'conversations' && segments.length === 3 && c === 'messages' && method === 'GET') {
        result = await listMessages(me, b, query);
      } else if (a === 'conversations' && segments.length === 3 && c === 'messages' && method === 'POST') {
        result = await sendMessage(me, b, await readBody(req));
      } else if (a === 'conversations' && segments.length === 3 && c === 'read' && method === 'POST') {
        await readBody(req).catch(() => ({}));
        result = await markRead(me, b);
      } else if (a === 'groups' && segments.length === 1 && method === 'POST') {
        result = await createGroup(me, await readBody(req));
      } else if (a === 'status' && segments.length === 1 && method === 'GET') {
        result = await listStatus(me);
      } else if (a === 'status' && segments.length === 1 && method === 'POST') {
        result = await postStatus(me, await readBody(req));
      } else if (a === 'status' && segments.length === 3 && c === 'view' && method === 'POST') {
        await readBody(req).catch(() => ({}));
        result = await viewStatus(me, b);
      } else if (a === 'status' && segments.length === 2 && method === 'DELETE') {
        result = await deleteStatus(me, b);
      } else if (a === 'calls' && segments.length === 1 && method === 'GET') {
        result = await listCalls(me);
      } else if (a === 'call' && b === 'signal' && segments.length === 2 && method === 'POST') {
        result = await signal(me, await readBody(req));
      } else if (a === 'call' && b === 'poll' && segments.length === 2 && method === 'GET') {
        result = await pollSignals(me);
      } else if (a === 'admin' && b === 'users' && segments.length === 2 && method === 'GET') {
        result = await adminUsers(me);
      } else if (a === 'admin' && b === 'disable' && segments.length === 2 && method === 'POST') {
        result = await adminDisable(me, await readBody(req));
      } else if (a === 'admin' && b === 'broadcast' && segments.length === 2 && method === 'POST') {
        result = await adminBroadcast(me, await readBody(req));
      } else {
        throw L.httpError(404, 'Route nahi mila.');
      }
    }
    send(res, result.status, result.body);
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    if (status >= 500) console.error('ronaq-chat error:', err && err.stack || err);
    const body = { error: (err && err.expose) ? err.message : 'Server error. Thodi der baad try karein.' };
    if (err && err.pending) body.pending = true;
    send(res, status, body);
  }
};
