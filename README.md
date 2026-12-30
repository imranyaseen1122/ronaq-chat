# RONAQ Chat — Backend

Chat-app chat backend: real accounts (email-code signup verification,
email/password **and** QR-code login with linked devices), direct + group messages, photo
messages, 24-hour status, voice-call signaling + call history, contacts by
mobile number, unread/read ticks, online/last-seen, and an admin view.
Built as **one Vercel serverless function** (`api/chat.js`) + shared lib
(`api/_lib.js`, underscore = not a route) + Postgres. Free-tier friendly.

## Files

| File | Purpose |
|---|---|
| `api/chat.js` | All API routes (rewritten from `/api/chat/*`) |
| `api/_lib.js` | DB pool + schema, HMAC tokens, bcrypt passwords, codes, email, validation, rate limits |
| `vercel.json` | Rewrites `/api/chat/:path*` → `/api/chat.js?path=:path*` |
| `package.json` | Dependencies: `pg`, `bcryptjs`, `qrcode` (server-side QR SVG) |
| `.env.example` | Env var names with placeholders (never real values) |

## Deploy steps

1. **Database (free):** create a Postgres database (e.g. Supabase or Neon
   free tier). Copy its connection string. For Supabase, the pooler URL is
   fine — if it is on port 5432 the code switches it to the transaction
   pooler port 6543 automatically. Tables (`chat_*`) are created
   automatically on first request (`CREATE TABLE IF NOT EXISTS`); no
   migration step.
2. **Email (free):** create a free [Brevo](https://www.brevo.com) account,
   verify a sender address, and create an API key. (Or use SMTP — see
   `.env.example`; SMTP also needs `npm install nodemailer`.)
3. **Vercel:** import/deploy this folder as its own Vercel project
   (framework preset: "Other"). In **Settings → Environment Variables**
   set everything from `.env.example`:
   - `DATABASE_URL` — Postgres connection string
   - `CHAT_SECRET` — long random string (32+ chars). Changing it logs everyone out.
   - `CHAT_ADMIN_EMAIL` — the email that will be admin (see below)
   - `BREVO_API_KEY` + `CHAT_FROM_EMAIL` — code emails
4. Redeploy after setting env vars, then check
   `GET https://YOUR-PROJECT.vercel.app/api/chat/health`
   → `{ ok:true, databaseConfigured:true, emailConfigured:true }`.
5. Point the frontend at `https://YOUR-PROJECT.vercel.app/api/chat`.
   CORS allows all origins, so the frontend can live on GitHub Pages etc.

## Admin activation

There is no separate admin signup and no hardcoded admin. **Register a
normal account using the exact email set in `CHAT_ADMIN_EMAIL`** and verify
it with the emailed code — that account automatically has `isAdmin:true`.
The admin email is never returned to other users (statuses only carry
`admin:true/false`; the admin user list nulls the admin's own email).

Admin can: list people + conversation **metadata** (member/message counts,
last activity — never private message bodies), disable/enable accounts,
and post a broadcast status that everyone sees for 24 hours.

## How signup verification works

Signup takes name + mobile + email + password. The app system auto-sends a
**separate 6-digit one-time code to that person's email** (15-minute expiry,
max 5 attempts, 60-second resend cooldown, max 6 codes/hour; codes are
stored hashed). `POST /api/chat/verify {email, code}` returns the login
token. If no email provider is configured, the email is stored in
`chat_email_queue` and signup/resend honestly return `emailQueued:true`
instead of pretending it was sent — configure Brevo/SMTP so users can
actually verify. **There is no SMS OTP** (that costs money).

## How QR login works (linked-device style)

Login offers **both** email + password **and** a QR code. The emailed
6-digit code stays the **signup verification** only. QR login is for an
already-verified account, approved from a device that is already logged in:

1. Logged-out device: `POST /api/chat/qr/start` → `{qrId, pollSecret,
   qrText, qrSvg, expiresAt}`. Show `qrSvg` (if `null`, show `qrText` /
   the manual code instead) and keep `pollSecret` private on that device —
   it is **not** inside the QR. `qrText` is a JSON string
   `{"app":"RONAQ Chat","qrId":"...","approveCode":"..."}`.
2. Logged-in phone scans the QR and calls `POST /api/chat/qr/approve
   {qrId, approveCode, deviceName}` with its Bearer token. This creates a
   linked-device row (`chat_devices`).
3. Logged-out device polls `GET /api/chat/qr/poll?qrId=&pollSecret=`:
   `{status:"pending"}`, then **exactly once** `{status:"approved",
   token, user, deviceId}`; afterwards `{status:"consumed"}`. Expired or
   revoked sessions return `{status:"expired"|"revoked"}`.

QR sessions are **one-time and expire after 2 minutes**; `pollSecret` and
`approveCode` are stored only as SHA-256 hashes and never logged. The
token issued on poll carries the linked `deviceId`, so revoking that
device (`POST /api/chat/devices/revoke`) rejects the token on its next
request. Normal email/password tokens carry no device id and are
unaffected. `GET /api/chat/devices` lists linked devices with a
`current:true` flag on the device making the request.

**Never share a photo/screenshot of the QR code, and never scan a QR
someone else sent you.** Scanning a QR logs *your* account in on the
device showing that QR — so a QR sent by a stranger is a trick to get
your account on their device. Only scan a QR you generated yourself, on
a device you control, and revoke any unknown device from the devices
list. The 2-minute, one-time expiry limits the damage window.

## API contract (JSON, `Authorization: Bearer <token>`)

Errors are `{ error }` with an HTTP status. `user` =
`{id,name,phone,email,about,photo,isAdmin}`.

| Method & path | Body / query | Returns |
|---|---|---|
| `POST /api/chat/signup` | `{name,phone,email,password}` | `{ok,pending:true,emailSent,emailQueued}` |
| `POST /api/chat/verify` | `{email,code}` | `{ok,token,user}` |
| `POST /api/chat/resend` | `{email}` | `{ok,pending:true,emailSent,emailQueued}` |
| `POST /api/chat/login` | `{email,password}` | `{ok,token,user}` (403 + `pending:true` if unverified) |
| `POST /api/chat/qr/start` | `{deviceName?}` (no auth) | `{ok,qrId,pollSecret,qrText,qrSvg,expiresAt}` — 2-min, one-time; `qrSvg` may be `null` (show manual code) |
| `GET /api/chat/qr/poll?qrId=&pollSecret=` | no auth | `{status:"pending"}` \| once `{status:"approved",token,user,deviceId}` \| `{status:"expired"\|"revoked"\|"consumed"}` |
| `POST /api/chat/qr/approve` | `{qrId,approveCode,deviceName}` (auth, phone) | `{ok,deviceId,device}` — creates linked device |
| `GET /api/chat/devices` | — | `{devices:[{id,name,createdAt,lastSeen,current}]}` |
| `POST /api/chat/devices/revoke` | `{deviceId}` | `{ok}` — that device's token is rejected from then on |
| `GET /api/chat/me` | — | `{user}` |
| `POST /api/chat/profile` | `{name?,about?,photo?}` | `{ok,user}` |
| `POST /api/chat/password` | `{oldPassword,newPassword}` | `{ok}` |
| `GET /api/chat/users?search=` | name or number; empty = my saved contacts | `{users:[{id,name,phone,about,photo,online,lastSeen,saved}]}` |
| `POST /api/chat/contacts` | `{userId}` | `{ok}` (save number) |
| `DELETE /api/chat/contacts/:userId` | — | `{ok}` |
| `GET /api/chat/conversations` | — | `{conversations:[{id,type,title,photo,lastMessage,lastAt,unread,otherId,online,...}]}` |
| `POST /api/chat/conversations` | `{userId}` | `{ok,id}` (existing direct chat is reused) |
| `GET /api/chat/conversations/:id/messages?limit=&before=` | — | `{messages:[{id,senderId,senderName,body,image,createdAt,readByMe,readByOther}]}` |
| `POST /api/chat/conversations/:id/messages` | `{body?,image?}` | `{ok,id,message}` |
| `POST /api/chat/conversations/:id/read` | — | `{ok}` |
| `POST /api/chat/groups` | `{name,memberIds,photo?}` | `{ok,id}` |
| `GET /api/chat/status` | — | `{statuses:[{id,userId,name,photo,text,image,createdAt,viewers,viewerCount,mine,admin}]}` |
| `POST /api/chat/status` | `{text?,image?}` | `{ok,id,status}` (24h) |
| `POST /api/chat/status/:id/view` | — | `{ok}` |
| `DELETE /api/chat/status/:id` | — | `{ok}` (own status, or admin) |
| `GET /api/chat/calls` | — | `{calls:[{id,callerId,calleeId,otherId,otherName,direction,status,startedAt,endedAt}]}` |
| `POST /api/chat/call/signal` | `{toUserId,type,data}` type ∈ offer/answer/ice/end/reject/busy/ringing | `{ok,signalId,callId}` |
| `GET /api/chat/call/poll` | — | `{signals:[{id,fromUserId,fromName,type,data,createdAt}]}` (signals are deleted after poll) |
| `GET /api/chat/admin/users` | admin only | `{users:[...],conversations:[metadata only]}` |
| `POST /api/chat/admin/disable` | `{userId,disabled}` | `{ok}` |
| `POST /api/chat/admin/broadcast` | `{text,image?}` | `{ok,id}` |
| `GET /api/chat/health` | — | `{ok,databaseConfigured,emailConfigured}` |

Rules enforced server-side:

- **Status privacy:** a status is visible to its owner, to everyone if it
  is the admin's, and otherwise only to people who **saved that person's
  number** (`POST /api/chat/contacts`). Viewers are listed only to the
  status owner.
- Users can only read/post in conversations they are a member of.
- Passwords are bcrypt-hashed; tokens are HMAC-SHA256 signed with
  `CHAT_SECRET` (30-day expiry).
- Photo messages / profile / status images are data URLs stored in
  Postgres with size caps (message/status ≈1 MB, profile/group ≈500 KB).
- QR login sessions are one-time, expire in 2 minutes, and store only
  SHA-256 hashes of the poll secret / approve code (never logged); the
  poll secret is never inside the QR. `qr/start` and `qr/approve` are
  rate-limited per IP (approve also per account).
- Rate limits on signup/login/verify/resend/messages/status/signals
  (in-memory per serverless instance = best-effort; code cooldowns and
  attempt limits are enforced in the database).
- Online = seen in the last 90 seconds (any authenticated request, incl.
  call polling, is a heartbeat); `lastSeen` is returned with users/chats.
- Call rows are recorded on `offer` (ringing), `answer` (ongoing) and
  `end`/`reject`/`busy`; the `callId` is injected into signal `data`.

## Honest limits

- **No SMS OTP** — verification is email-only, and an email provider
  (Brevo free tier or SMTP) must be configured or codes only queue in
  `chat_email_queue` (they expire in 15 minutes, so a stale queue is
  useless — configure the provider).
- **Not end-to-end encrypted.** Messages are stored on the server
  (Postgres) like a normal web chat. Never claim E2E to users. The admin
  API does not expose message bodies, but whoever controls the database
  could read them.
- **Voice calls are WebRTC signaling only.** This backend passes
  offer/answer/ICE between browsers. Without a TURN server (free STUN
  only), calls may fail on some mobile networks/NATs. A free TURN tier
  would need to be added in the frontend config.
- Polling, not websockets: the frontend polls messages/status/signals, so
  delivery is as fast as the poll interval and each poll is a serverless
  invocation (watch free-tier usage if polling very aggressively).
- Images in Postgres (data URLs) keep it free and simple but grow the
  database; fine for small scale, not for thousands of heavy users.
- In-memory rate limits reset when a serverless instance recycles.
- Password change does not revoke already-issued tokens (they expire in
  30 days, or immediately if `CHAT_SECRET` is rotated). Exception:
  QR-login tokens carry a linked-device id, and revoking that device
  (`POST /api/chat/devices/revoke`) rejects its token immediately.

## Account + linked devices rules
- Account creation ONLY in the installed mobile app (standalone PWA on a phone). Desktop/browser shows Install + QR login + Link with phone number, no signup form. Backend signup requires `X-Ronaq-Client: mobile-app` header (sent only in standalone mobile mode). Honest limit: a web header/UA can be spoofed — this is a product rule, not absolute proof of a phone.
- Install option shows on public/download/login pages before login; hidden after login and when already installed (standalone).
- Linked devices, two methods: (1) QR scan from mobile app; (2) Link with phone number — computer shows an 8-character code (XXXX-XXXX, 3-minute expiry, one-time), user types it in mobile app Profile > Linked devices > Link with phone number. Both revocable in Linked Devices.
- Download page: /download.html with Install + Log in buttons, SEO meta, robots.txt + sitemap.xml for Google indexing (indexing takes days, not instant; not on Google Play — developer account is paid, not done).
