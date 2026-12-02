// ── FECAMDS BIRTHDAY server ─────────────────────────────────────────────────
// npm install express cookie-parser multer   ← run once (needs Node 18+: built-in fetch/FormData/Blob)
//
// Flow:
//   1. name + WhatsApp number ─► SEND_CODE_URL   → expects { code: "" } or { info: "error text" }
//   2. code from WhatsApp     ─► VERIFY_CODE_URL → expects { month, year, items: [...] } or { info }
//   3. day (in that month only) + dropdown choice + images ─► FINAL_URL (multipart/form-data)
//
// Each visitor's progress is kept server-side, keyed by an httpOnly cookie, so a later
// step's page is never sent until the earlier step has really succeeded.
const express      = require('express');
const cookieParser = require('cookie-parser');
const multer       = require('multer');
const { randomUUID } = require('crypto');
const fs   = require('fs');
const path = require('path');

const app = express();
app.set('trust proxy', true); // behind Easypanel/Traefik: real client IP + https detection
app.use(express.json({ limit: '100kb' }));
app.use(cookieParser());

// ── Config ────────────────────────────────────────────────────────────────────
const SEND_CODE_URL   = process.env.SEND_CODE_URL   || 'https://sb-n8n.rhat7s.easypanel.host/webhook/bdyinfo';
const VERIFY_CODE_URL = process.env.VERIFY_CODE_URL || 'https://sb-n8n.rhat7s.easypanel.host/webhook/bdyinfdo';
const FINAL_URL       = process.env.FINAL_URL       || 'https://sb-n8n.rhat7s.easypanel.host/webhook/bdyinfoooo';

const STORE_FILE        = process.env.STORE_FILE || path.join(__dirname, 'birthday-sessions.json');
const COOKIE_NAME       = 'bday_sid';
const TTL_MS            = 60 * 60 * 1000; // whole flow must finish within 1 hour of the first code
const PIN_LENGTH        = 5;              // must match the length of the code n8n sends
const MAX_PIN_ATTEMPTS  = 3;              // session is reset after this many wrong codes
const MAX_PHONE_CHANGES = 3;              // session is reset after this many "go back" clicks
const MAX_RESEND        = 3;              // "Resend code" taps allowed per number
const RESEND_COOLDOWN_SECONDS = Number(process.env.RESEND_COOLDOWN_SECONDS) || 60; // wait before each resend
const COUNTRY_CODE      = '234';          // fixed +234 shown in front of the number box
const PHONE_LENGTH      = 10;             // digits typed after +234 (no leading 0)
const SUPPORT_URL       = 'https://wa.me/2348138450036'; // "Contact the admin" link shown on every page
const NAME_MAX          = 60;
const POSITION_MAX      = 100;            // optional "position held" answer

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB per image
const MIN_IMAGES      = 1;
const MAX_IMAGES      = 3;
const ALLOWED_EXT     = ['.jpg', '.jpeg', '.png', '.webp'];
const ALLOWED_MIME    = ['image/jpeg', 'image/png', 'image/webp'];
const DROPDOWN_LABEL  = 'Choose an option';

// Abuse guard: every code request makes n8n send a WhatsApp message.
const SENDS_PER_IP_PER_HOUR    = 10;
const SENDS_PER_PHONE_PER_HOUR = 3;

// Brand assets live in ./public (background.png is used for BOTH the page background and the logo).
// To set the blurred page background, add ONE image named background.jpg (or .jpeg/.png/.webp)
// to ./public, or set BACKGROUND_URL to an image link. With neither, a soft white/yellow
// gradient is used instead.
const PUBLIC_DIR     = path.join(__dirname, 'public');
const BACKGROUND_URL = process.env.BACKGROUND_URL || '';
const BG_FILE_NAMES  = ['background.jpg', 'background.jpeg', 'background.png', 'background.webp'];

function backgroundUrl() {
  const safe = u => /^(https?:\/\/|\/)[^\s"'()<>\\]+$/.test(u);
  if (BACKGROUND_URL) return safe(BACKGROUND_URL) ? BACKGROUND_URL : null;
  for (const n of BG_FILE_NAMES) {
    try { return `/assets/${n}?v=${Math.floor(fs.statSync(path.join(PUBLIC_DIR, n)).mtimeMs)}`; } catch (e) { /* not there */ }
  }
  return null;
}

// The logo is taken from ./public/background.png (see sendLogo). This 1x1 transparent PNG is only
// the last-resort fallback so the page never shows a broken image if that file is missing.
const LOGO_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];

// ── Session store (in memory, mirrored to disk with atomic writes) ───────────
let store = {};
try { if (fs.existsSync(STORE_FILE)) store = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')); }
catch (e) { console.error('Could not load session store:', e.message); }

let writeQueue = Promise.resolve();
function persist() {
  const snapshot = JSON.stringify(store);
  writeQueue = writeQueue
    .then(async () => {
      const tmp = STORE_FILE + '.tmp';
      await fs.promises.writeFile(tmp, snapshot, 'utf8');
      await fs.promises.rename(tmp, STORE_FILE); // atomic on Linux
    })
    .catch(err => console.error('persist error:', err.message));
}

function purgeExpired() {
  const now = Date.now();
  let removed = 0;
  for (const sid of Object.keys(store)) if (now > store[sid].expiresAt) { delete store[sid]; removed++; }
  if (removed) { persist(); console.log(`Cleanup: removed ${removed} expired session(s)`); }
}
setInterval(purgeExpired, 5 * 60 * 1000);

function getSession(req) {
  const sid = req.cookies?.[COOKIE_NAME];
  if (!sid || !store[sid]) return null;
  if (Date.now() > store[sid].expiresAt) { delete store[sid]; persist(); return null; }
  return { sid, record: store[sid] };
}

function endSession(res, sid) {
  if (sid && store[sid]) { delete store[sid]; persist(); }
  res.clearCookie(COOKIE_NAME);
}

// ── Rate limiting ─────────────────────────────────────────────────────────────
const hits = new Map();
function overLimit(key, max, windowMs = 60 * 60 * 1000) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (recent.length >= max) { hits.set(key, recent); return true; }
  recent.push(now);
  hits.set(key, recent);
  return false;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, arr] of hits) if (!arr.some(t => now - t < 60 * 60 * 1000)) hits.delete(k);
}, 10 * 60 * 1000);

// ── Helpers ───────────────────────────────────────────────────────────────────
function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));
}

// Safe to drop inside a <script> tag.
function safeJson(obj) {
  return JSON.stringify(obj).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

function isValidPhone(digits) {
  return new RegExp('^[1-9][0-9]{' + (PHONE_LENGTH - 1) + '}$').test(digits);
}

// '2348031234567' → '+234 803 123 4567'
function formatPhone(full) {
  const local = String(full || '').slice(COUNTRY_CODE.length);
  return `+${COUNTRY_CODE} ${local.slice(0, 3)} ${local.slice(3, 6)} ${local.slice(6)}`.trim();
}

// Full name = at least two names separated by a space. Each name is 2+ letters; hyphens,
// apostrophes and dots are allowed inside (Okonjo-Iweala, O'Brien), digits and symbols are not.
const NAME_PART = /^[\p{L}][\p{L}'’.-]*$/u;
const FULL_NAME_ERROR = 'Please enter your full name — at least two names with a space between them, e.g. Ada Okafor.';
function isFullName(name) {
  const parts = name.split(' ');
  return name.length <= NAME_MAX && parts.length >= 2 && parts.every(p => p.length >= 2 && NAME_PART.test(p));
}

// Accepts 2, "2", "02", "February", "feb" → 2
function parseMonth(v) {
  if (v == null) return null;
  const s = String(v).trim().toLowerCase();
  if (/^\d{1,2}$/.test(s)) { const n = Number(s); return n >= 1 && n <= 12 ? n : null; }
  if (s.length < 3) return null;
  const i = MONTH_NAMES.findIndex(m => m.slice(0, 3).toLowerCase() === s.slice(0, 3));
  return i >= 0 ? i + 1 : null;
}

function parseYear(v) {
  const y = parseInt(String(v ?? '').trim(), 10);
  return y >= 1900 && y <= 2200 ? y : null;
}

// Accepts every reasonable shape n8n might send for "months and their years":
//   { month: "February", year: 2028 }                                   (single)
//   { month: ["February","March"], year: [2028, 2028] }                 (parallel lists)
//   { month: {a:"February", b:"March"}, year: {a:2028, b:2028} }        (parallel objects, by key)
//   { month: {February: 2028, March: 2029} }                            (month name → year)
//   { month: [{month:"February", year:2028}, ...] }  or  { months: [...] }  (list of objects)
// One year next to several months applies to all of them. Order is kept; duplicates dropped.
function parseCalendars(d) {
  if (!d || typeof d !== 'object') return [];
  const rawMonth = d.months ?? d.month ?? d.calendar ?? d.calendars;
  const rawYear  = d.years ?? d.year;
  const isObj = v => v !== null && typeof v === 'object';
  const entries = v => Array.isArray(v) ? v.map((x, i) => [String(i), x]) : isObj(v) ? Object.entries(v) : null;
  const pairs = [];
  const push = (m, y) => {
    const month = parseMonth(m), year = parseYear(isObj(y) ? (y.year ?? y.value) : y);
    if (month && year && !pairs.some(p => p.month === month && p.year === year)) pairs.push({ month, year });
  };

  const mEntries = entries(rawMonth);
  if (!mEntries) { push(rawMonth, rawYear); return pairs; }

  const yEntries = entries(rawYear);
  const yByKey   = yEntries ? new Map(yEntries) : null;
  mEntries.forEach(([key, m], i) => {
    if (isObj(m)) { push(m.month ?? m.name ?? m.label, m.year ?? (yEntries ? (yByKey.get(key) ?? yEntries[i]?.[1]) : rawYear)); return; }
    if (!Array.isArray(rawMonth) && /^\D/.test(key) && parseMonth(key) && parseYear(m)) { push(key, m); return; } // { February: 2028 }
    push(m, yEntries ? (yByKey.has(key) ? yByKey.get(key) : yEntries[i]?.[1]) : rawYear);
  });
  return pairs.slice(0, 24);
}

// Older saved sessions stored a single { month, year }.
function calendarsOf(record) {
  return record.calendars || (record.calendar ? [record.calendar] : []);
}

// Leap years are handled automatically: day 0 of the next month is the last day of this one.
function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// Accepts ["A","B"] or [{label|name|value|title: "A"}, ...]
function normalizeItems(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const it of v) {
    const raw = (typeof it === 'string' || typeof it === 'number') ? it : (it && (it.label ?? it.name ?? it.value ?? it.title));
    const s = raw == null ? '' : String(raw).trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out.slice(0, 300);
}

// n8n often wraps a single response object in an array.
function unwrap(data) {
  return Array.isArray(data) ? (data[0] ?? null) : data;
}

function infoText(d) {
  if (!d || d.info == null) return null;
  const s = String(d.info).trim();
  return s || null;
}

// Checks the file's actual bytes, not just its name, so a renamed .exe can't get through.
function sniffImage(buf) {
  if (buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))) return 'image/png';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function safeFileName(original, index, mime) {
  const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }[mime] || '';
  const base = path.basename(String(original || ''), path.extname(String(original || ''))).replace(/[^\w.-]+/g, '_').slice(0, 60);
  return (base || `image_${index + 1}`) + ext;
}

async function callWebhook(url, body, isForm = false) {
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: isForm ? undefined : { 'Content-Type': 'application/json' },
      body: isForm ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(isForm ? 120000 : 20000)
    });
    // Read as text first — n8n can reply with a plain string instead of JSON.
    const raw = await r.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch (e) { /* not JSON */ }
    return { reachable: true, httpOk: r.ok, status: r.status, data: unwrap(data), raw };
  } catch (e) {
    console.error('Webhook call failed:', url, e.message);
    return { reachable: false, httpOk: false, status: 0, data: null, raw: '' };
  }
}

// Asks n8n to send a WhatsApp code. Used by the first send and by "Resend code".
// n8n replies { code: "" } on success or { info: "message" } when it refuses.
async function requestCode(name, phone) {
  const result = await callWebhook(SEND_CODE_URL, { name, phone });
  if (!result.reachable) return { ok: false, status: 502, error: 'Could not reach the verification service. Please try again.' };

  const info = infoText(result.data);
  if (info) return { ok: false, status: 400, error: info };

  const codeSent = result.data && typeof result.data === 'object' && Object.prototype.hasOwnProperty.call(result.data, 'code');
  if (!codeSent) {
    console.error('Unexpected send-code response:', result.status, result.raw.slice(0, 300));
    return { ok: false, status: 502, error: 'Could not send a code right now. Please try again.' };
  }
  return { ok: true };
}

// Guard for every step after the first: valid session + on the expected stage.
function requireStage(stage) {
  return (req, res, next) => {
    const s = getSession(req);
    if (!s) return res.status(410).json({ ok: false, expired: true, error: 'Your session has expired. Please start again.' });
    if (s.record.stage !== stage) return res.status(409).json({ ok: false, stale: true, error: 'This step is not available right now.' });
    req.bday = s;
    next();
  };
}

// ── Upload handling (memory only — images are forwarded, never written to disk) ─
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: MAX_IMAGES, fields: 10, fieldSize: 10 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_EXT.includes(ext) || !ALLOWED_MIME.includes(file.mimetype)) {
      const err = new Error('Bad file type'); err.code = 'BAD_TYPE'; return cb(err);
    }
    cb(null, true);
  }
});

const EXT_LIST = 'JPG, PNG or WebP';
const MAX_MB   = Math.round(MAX_IMAGE_BYTES / (1024 * 1024));

function receiveImages(req, res, next) {
  upload.array('images', MAX_IMAGES)(req, res, err => {
    if (!err) return next();
    let msg = 'Could not read the upload. Please try again.';
    if (err.code === 'LIMIT_FILE_SIZE') msg = `Each image must be ${MAX_MB} MB or smaller.`;
    else if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') msg = `You can upload at most ${MAX_IMAGES} images.`;
    else if (err.code === 'BAD_TYPE') msg = `Only ${EXT_LIST} images are allowed.`;
    res.status(400).json({ ok: false, error: msg });
  });
}

function sendLogo(req, res) {
  // Every logo on the site (page logo, favicon, apple-touch-icon) comes from the one image in ./public:
  // background.png (or .jpg/.jpeg/.webp). No separate logo file is needed.
  res.set('Cache-Control', 'public, max-age=3600');
  for (const n of BG_FILE_NAMES) {
    const file = path.join(PUBLIC_DIR, n);
    if (fs.existsSync(file)) return res.sendFile(file);
  }
  res.type('png').send(LOGO_PNG); // only if no background image has been deployed at all
}
// Browsers ask for /favicon.ico on their own (and some ignore <link> tags), so serve the logo there too.
app.get(['/assets/logo.png', '/favicon.ico', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png'], sendLogo);
app.use('/assets', express.static(PUBLIC_DIR, { maxAge: '1d', index: false, dotfiles: 'ignore' }));

// ── Routes ────────────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const s = getSession(req);
  res.send(s ? renderStage(s.record) : contactPage(null));
});

// Step 1: name + number → n8n sends the code on WhatsApp
app.post('/api/contact', async (req, res) => {
  let s = getSession(req);
  if (s && s.record.stage !== 'contact') return res.status(409).json({ ok: false, stale: true, error: 'This step is not available right now.' });

  const name   = String(req.body?.name || '').trim().replace(/\s+/g, ' ');
  // Same normalisation as the browser: 0803…, 234803…, +234 803… → 8031234567
  let digits = String(req.body?.phone || '').replace(/\D/g, '');
  if (digits.startsWith(COUNTRY_CODE) && digits.length > PHONE_LENGTH) digits = digits.slice(COUNTRY_CODE.length);
  digits = digits.replace(/^0+/, '');
  if (!isFullName(name)) return res.status(400).json({ ok: false, error: FULL_NAME_ERROR });
  if (!isValidPhone(digits)) return res.status(400).json({ ok: false, error: `Please enter all ${PHONE_LENGTH} digits of your WhatsApp number.` });
  const phone = COUNTRY_CODE + digits;

  if (overLimit('ip:' + req.ip, SENDS_PER_IP_PER_HOUR) || overLimit('phone:' + phone, SENDS_PER_PHONE_PER_HOUR)) {
    return res.status(429).json({ ok: false, error: 'Too many code requests. Please wait a while and try again.' });
  }

  const sent = await requestCode(name, phone);
  if (!sent.ok) return res.status(sent.status).json({ ok: false, error: sent.error });

  if (!s) {
    const sid = randomUUID();
    store[sid] = { createdAt: Date.now(), expiresAt: Date.now() + TTL_MS, stage: 'contact', phoneChanges: 0 };
    s = { sid, record: store[sid] };
    res.cookie(COOKIE_NAME, sid, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: TTL_MS });
  }

  Object.assign(s.record, { name, phone, stage: 'pin', attempts: 0, resendCount: 0, codeSentAt: Date.now() });
  persist();
  res.json({ ok: true });
});

// Step 2: code → n8n verifies and returns { month, year, items }
app.post('/api/verify', requireStage('pin'), async (req, res) => {
  const { sid, record } = req.bday;
  const code = String(req.body?.code || '').trim();
  if (!new RegExp(`^\\d{${PIN_LENGTH}}$`).test(code)) return res.status(400).json({ ok: false, error: `Please enter the ${PIN_LENGTH}-digit code.` });

  const result = await callWebhook(VERIFY_CODE_URL, { name: record.name, phone: record.phone, code });
  if (!result.reachable) return res.status(502).json({ ok: false, error: 'Could not reach the verification service. Please try again.' });

  const d     = result.data && typeof result.data === 'object' ? result.data : null;
  const calendars = parseCalendars(d);

  if (!infoText(d) && calendars.length) {
    record.calendars = calendars;
    record.items    = normalizeItems(d.items ?? d.options ?? d.list);
    record.stage    = 'birthday';
    record.attempts = 0;
    persist();
    return res.json({ ok: true });
  }

  if (!infoText(d)) console.error('Unexpected verify response:', result.status, result.raw.slice(0, 300));

  record.attempts = (record.attempts || 0) + 1;
  if (record.attempts >= MAX_PIN_ATTEMPTS) {
    endSession(res, sid);
    return res.json({ ok: false, locked: true, error: 'Too many incorrect attempts. Please start again.' });
  }
  persist();
  const remaining = MAX_PIN_ATTEMPTS - record.attempts;
  res.json({ ok: false, error: `${infoText(d) || 'Incorrect code, try again.'} (${remaining} attempt${remaining === 1 ? '' : 's'} left)` });
});

// "Resend code": same send-code webhook, at most MAX_RESEND times, one per cooldown window.
// A failed send (n8n unreachable / refused) doesn't use up a resend.
app.post('/api/resend', requireStage('pin'), async (req, res) => {
  const { record } = req.bday;
  const used = record.resendCount || 0;
  if (used >= MAX_RESEND) return res.json({ ok: false, remaining: 0, error: `You've used all ${MAX_RESEND} resends.` });

  const wait = Math.ceil(((record.codeSentAt || 0) + RESEND_COOLDOWN_SECONDS * 1000 - Date.now()) / 1000);
  if (wait > 0) return res.status(429).json({ ok: false, remaining: MAX_RESEND - used, resendIn: wait, error: 'Please wait a moment before asking for another code.' });

  if (overLimit('resend-ip:' + req.ip, 20)) return res.status(429).json({ ok: false, remaining: MAX_RESEND - used, resendIn: RESEND_COOLDOWN_SECONDS, error: 'Too many code requests. Please wait a while and try again.' });

  const sent = await requestCode(record.name, record.phone);
  if (!sent.ok) return res.status(sent.status).json({ ok: false, remaining: MAX_RESEND - used, error: sent.error });

  record.resendCount = used + 1;
  record.attempts    = 0;          // fresh code → fresh set of attempts
  record.codeSentAt  = Date.now();
  persist();
  res.json({ ok: true, remaining: MAX_RESEND - record.resendCount, resendIn: RESEND_COOLDOWN_SECONDS });
});

// From the code page: go back and fix the number (capped so codes can't be spammed)
app.post('/api/back', requireStage('pin'), (req, res) => {
  const { sid, record } = req.bday;
  record.phoneChanges = (record.phoneChanges || 0) + 1;
  if (record.phoneChanges > MAX_PHONE_CHANGES) {
    endSession(res, sid);
    return res.json({ ok: false, locked: true, error: 'Too many number changes. Please start again.' });
  }
  record.stage = 'contact';
  record.attempts = 0;
  persist();
  res.json({ ok: true });
});

// Step 3: day + dropdown choice + images → final webhook
app.post('/api/submit', requireStage('birthday'), receiveImages, async (req, res) => {
  const { record } = req.bday;
  const files = req.files || [];
  const month = parseInt(req.body?.month, 10);
  const year  = parseInt(req.body?.year, 10);
  if (!calendarsOf(record).some(c => c.month === month && c.year === year)) return res.status(400).json({ ok: false, error: 'Please pick a day on the calendar.' });

  const day = parseInt(req.body?.day, 10);
  if (!(day >= 1 && day <= daysInMonth(year, month))) return res.status(400).json({ ok: false, error: 'Please pick a day on the calendar.' });

  const position = String(req.body?.position || '').trim().replace(/\s+/g, ' ');
  if (position.length > POSITION_MAX) return res.status(400).json({ ok: false, error: `Position must be ${POSITION_MAX} characters or fewer.` });

  let selection = null;
  if (record.items?.length) {
    selection = String(req.body?.selection || '');
    if (!record.items.includes(selection)) return res.status(400).json({ ok: false, error: 'Please choose an option from the list.' });
  }

  if (files.length < MIN_IMAGES) return res.status(400).json({ ok: false, error: `Please add at least ${MIN_IMAGES} image${MIN_IMAGES === 1 ? '' : 's'}.` });
  const sniffed = files.map(f => sniffImage(f.buffer));
  const badIndex = sniffed.findIndex(m => !m);
  if (badIndex >= 0) return res.status(400).json({ ok: false, error: `"${files[badIndex].originalname}" is not a valid ${EXT_LIST} image.` });

  const pad  = n => String(n).padStart(2, '0');
  const form = new FormData();
  form.append('name', record.name);
  form.append('phone', record.phone);
  form.append('day', String(day));
  form.append('month', String(month));
  form.append('month_name', MONTH_NAMES[month - 1]);
  form.append('year', String(year));
  form.append('date', `${year}-${pad(month)}-${pad(day)}`);
  if (selection !== null) form.append('selection', selection);
  form.append('position', position); // optional — empty string when left blank
  form.append('image_count', String(files.length));
  form.append('submitted_at', new Date().toISOString());
  files.forEach((f, i) => form.append(`image_${i + 1}`, new Blob([f.buffer], { type: sniffed[i] }), safeFileName(f.originalname, i, sniffed[i])));

  const result = await callWebhook(FINAL_URL, form, true);
  if (!result.reachable) return res.status(502).json({ ok: false, error: 'Could not reach the server. Please try again.' });

  const info = infoText(result.data);
  if (info) return res.status(400).json({ ok: false, error: info });
  if (!result.httpOk) {
    console.error('Final webhook failed:', result.status, result.raw.slice(0, 300));
    return res.status(502).json({ ok: false, error: 'Your details could not be submitted. Please try again.' });
  }

  record.stage = 'done';
  record.submitted = { day, month, year, selection };
  persist();
  res.json({ ok: true });
});

// "Submit another" from the done page, or any manual restart
app.post('/api/reset', (req, res) => {
  endSession(res, req.cookies?.[COOKIE_NAME]);
  res.json({ ok: true });
});

app.get('/health', (req, res) => res.json({ status: 'ok', service: 'FECAMDS BIRTHDAY' }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Birthday server running on port ${PORT}`));

// ── Page shell ────────────────────────────────────────────────────────────────

const BASE_STYLE = `
  *,*::before,*::after{box-sizing:border-box;margin:0;padding:0;}
  :root{
    color-scheme:light;
    --bg:#ececea;--surface:#ececea;--surface2:#e1e1de;--border:#cdccc6;
    --accent:#FFD400;          /* brand yellow: fills, buttons, highlights */
    --accent2:#7a5e00;         /* darker gold: yellow TEXT that must read on white */
    --good:#067647;--bad:#d92d20;--amber:#b07a00;
    --text:#111111;--muted:#5c5c5c;--mono:'JetBrains Mono',monospace;
  }
  body{background:var(--bg);color:var(--text);font-family:'Sora',sans-serif;min-height:100vh;margin:0;overflow-x:hidden;}

  /* Page background: soft white/yellow gradient, or (with .photo) your image, blurred. */
  .bg-image{position:fixed;inset:0;z-index:0;pointer-events:none;
    background:radial-gradient(circle at 15% 10%,rgba(255,212,0,.30),transparent 55%),radial-gradient(circle at 90% 90%,rgba(255,212,0,.16),transparent 50%),#ececea;}
  .bg-image.photo{inset:-40px;background-size:cover;background-position:center;background-repeat:no-repeat;filter:blur(18px);transform:translateZ(0);}
  .bg-veil{position:fixed;inset:0;z-index:0;pointer-events:none;background:rgba(232,232,230,.40);}

  .wrap{max-width:440px;margin:0 auto;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px;position:relative;z-index:1;}
  .card{background:rgba(236,236,234,.95);border:1px solid rgba(0,0,0,.08);border-radius:18px;padding:30px 26px 32px;width:100%;
    box-shadow:0 24px 60px rgba(0,0,0,.14);animation:slideIn .35s cubic-bezier(.4,0,.2,1);}
  .logo{display:block;width:76px;height:76px;margin:0 auto 10px;object-fit:contain;}
  @keyframes slideIn{from{opacity:0;transform:translateY(14px);}to{opacity:1;transform:translateY(0);}}
  @keyframes fadeIn{from{opacity:0;}to{opacity:1;}}
  .eyebrow{font-family:var(--mono);font-size:.7rem;font-weight:600;color:var(--accent2);letter-spacing:.14em;text-transform:uppercase;margin-bottom:6px;}
  h1{font-size:1.35rem;font-weight:700;margin-bottom:8px;}
  .sub{color:var(--muted);font-size:.86rem;line-height:1.55;margin-bottom:22px;}
  .sub strong{color:var(--text);}
  .steps{display:flex;gap:6px;margin-bottom:22px;}
  .step-dot{height:4px;flex:1;border-radius:2px;background:var(--border);}
  .step-dot.done{background:#111;} .step-dot.active{background:var(--accent);}
  label{display:block;font-size:.78rem;color:var(--muted);margin-bottom:6px;letter-spacing:.02em;}
  input[type=text],select{width:100%;background:var(--surface2);border:1px solid var(--border);border-radius:10px;color:var(--text);
    font-family:'Sora',sans-serif;font-size:.92rem;padding:13px 14px;outline:none;transition:border-color .2s,box-shadow .2s;margin-bottom:4px;}
  input::placeholder{color:#8c8c8c;}
  input:focus,select:focus,.pin-box:focus,.phone-field:focus-within{border-color:#d4aa00;box-shadow:0 0 0 3px rgba(255,212,0,.28);}
  .field{margin-bottom:18px;}
  .err{color:var(--bad);font-size:.78rem;margin-top:6px;display:none;}
  .err.show{display:block;animation:fadeIn .2s ease;}
  .err.reserve{display:block;visibility:hidden;min-height:1.3em;}   /* space is always held, so showing it never shifts the form */
  .err.reserve.show{visibility:visible;}
  input[type=text].bad{border-color:var(--bad);}
  .banner{font-size:.82rem;padding:12px 14px;border-radius:10px;margin-bottom:16px;display:none;line-height:1.5;}
  .banner.show{display:block;animation:fadeIn .2s ease;}
  .banner.bad{background:#fef3f2;border:1px solid #fecdca;color:#b42318;}
  .banner.good{background:#ecfdf3;border:1px solid #abefc6;color:#067647;}
  .btn{width:100%;padding:14px;border-radius:12px;border:none;font-family:'Sora',sans-serif;font-size:.92rem;font-weight:700;
    cursor:pointer;transition:all .2s;background:var(--accent);color:#111;}
  .btn:hover:not(:disabled){transform:translateY(-1px);background:#ffdd1f;box-shadow:0 6px 18px rgba(255,212,0,.5);}
  .btn:disabled{opacity:.45;cursor:not-allowed;transform:none;box-shadow:none;}
  .btn.locked:disabled{opacity:.55;filter:blur(.5px) grayscale(.4);}   /* requirements not met yet */
  .link-btn{background:none;border:none;color:var(--muted);font-family:'Sora',sans-serif;font-size:.8rem;cursor:pointer;text-decoration:underline;}
  .link-btn:disabled{opacity:.4;cursor:default;}
  .pin-row{display:flex;gap:8px;margin-bottom:14px;}
  .pin-box{width:100%;aspect-ratio:1;text-align:center;font-family:var(--mono);font-size:1.3rem;font-weight:600;
    background:var(--surface2);border:1px solid var(--border);border-radius:10px;color:var(--text);outline:none;transition:border-color .2s,box-shadow .2s;}
  .phone-field{display:flex;align-items:stretch;background:var(--surface2);border:1px solid var(--border);border-radius:10px;overflow:hidden;cursor:text;margin-bottom:4px;transition:border-color .2s,box-shadow .2s;}
  .phone-field.bad{border-color:var(--bad);}
  .phone-prefix{display:flex;align-items:center;padding:0 12px 0 14px;border-right:1px solid var(--border);color:var(--muted);
    font-family:var(--mono);font-size:1.05rem;font-weight:600;user-select:none;-webkit-user-select:none;cursor:default;}
  .phone-field input{flex:1;min-width:0;margin:0;padding:13px 14px;background:transparent;border:none;box-shadow:none;outline:none;color:var(--text);
    font-family:var(--mono);font-size:1.05rem;font-weight:600;letter-spacing:.08em;}
  .phone-field input:focus{box-shadow:none;}
  .phone-field input::placeholder{color:var(--muted);opacity:.5;font-weight:400;}
  .center-icon{font-size:2.4rem;text-align:center;margin-bottom:14px;}
  .expiry-timer{font-family:var(--mono);font-size:.7rem;color:var(--muted);text-align:right;margin-bottom:10px;min-height:1em;}
  .expiry-timer.warn{color:var(--amber);} .expiry-timer.danger{color:var(--bad);}
  .cal{background:var(--surface2);border:1px solid var(--border);border-radius:12px;padding:14px 12px;margin-bottom:6px;}
  .cal-head{text-align:center;font-weight:700;font-size:.95rem;margin-bottom:10px;}
  .cal-grid{display:grid;grid-template-columns:repeat(7,1fr);gap:4px;}
  .cal-dow{font-family:var(--mono);font-size:.62rem;color:var(--muted);text-align:center;padding:4px 0;text-transform:uppercase;}
  .cal-day{aspect-ratio:1;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--text);
    font-family:'Sora',sans-serif;font-size:.85rem;cursor:pointer;transition:all .15s;}
  .cal-day:hover{border-color:#d4aa00;background:rgba(255,212,0,.16);}
  .cal-day.sel{background:var(--accent);border-color:#d4aa00;color:#111;font-weight:700;}
  .cal-month + .cal-month{border-top:1px solid var(--border);margin-top:8px;padding-top:8px;}
  .cal-month:not(.open) .cal-grid{display:none;}
  .cal-month.open .cal-grid{animation:fadeIn .2s ease;}
  .cal-toggle{width:100%;display:flex;align-items:center;gap:10px;background:none;border:none;color:var(--text);font-family:'Sora',sans-serif;
    font-size:.95rem;font-weight:700;padding:8px 2px;cursor:pointer;text-align:left;}
  .cal-month.open .cal-toggle{margin-bottom:6px;}
  .cal-title{flex:1;}
  .cal-pick{display:none;font-family:var(--mono);font-size:.68rem;font-weight:700;color:#111;background:var(--accent);border-radius:6px;padding:2px 8px;}
  .cal-month.has-pick .cal-pick{display:inline-block;}
  .cal-chev{color:var(--accent2);font-size:.8rem;transition:transform .2s;}
  .cal-month.open .cal-chev{transform:rotate(180deg);}
  .picked-day{font-size:.78rem;color:var(--muted);margin-top:8px;text-align:center;min-height:1.2em;}
  .picked-day strong{color:var(--accent2);}
  .drop{border:1.5px dashed #b3b2aa;border-radius:12px;padding:22px 14px;text-align:center;cursor:pointer;transition:all .2s;color:var(--muted);font-size:.84rem;line-height:1.5;background:var(--surface2);}
  .drop:hover,.drop.over{border-color:#d4aa00;background:rgba(255,212,0,.12);color:var(--text);}
  .drop .hint{font-size:.72rem;margin-top:4px;}
  .drop.full{opacity:.5;cursor:default;}
  .thumbs{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:10px;}
  .thumb{position:relative;aspect-ratio:1;border-radius:10px;overflow:hidden;border:1px solid var(--border);background:var(--surface2);}
  .thumb img{width:100%;height:100%;object-fit:cover;display:block;}
  .thumb button{position:absolute;top:4px;right:4px;width:24px;height:24px;border-radius:50%;border:none;background:rgba(0,0,0,.72);color:#fff;cursor:pointer;font-size:.8rem;line-height:24px;}
  .thumb .size{position:absolute;left:0;right:0;bottom:0;font-family:var(--mono);font-size:.6rem;padding:3px 5px;background:rgba(0,0,0,.62);color:#fff;}
  .resend-row{text-align:center;margin-top:16px;}
  .resend-btn{background:none;border:none;color:var(--accent2);font-family:'Sora',sans-serif;font-size:.86rem;font-weight:700;cursor:pointer;text-decoration:underline;}
  .resend-btn:disabled{color:var(--muted);font-weight:400;cursor:default;text-decoration:none;}
  .resend-note{font-size:.72rem;color:var(--muted);margin-top:4px;min-height:1em;}
  .support{margin-top:22px;padding-top:14px;border-top:1px solid var(--border);text-align:center;font-size:.78rem;color:var(--muted);}
  .support a{color:var(--accent2);font-weight:600;text-decoration:underline;}
  .support a:hover{color:var(--text);}
  @media(max-width:380px){.card{padding:26px 18px;}}
`;

// Shared browser helpers (no backticks or backslashes — this lives inside a template literal).
const CLIENT_HELPERS = `<script>
  function showBanner(msg, good) {
    var b = document.getElementById('banner'); if (!b) return;
    b.textContent = msg; b.classList.toggle('good', !!good); b.classList.toggle('bad', !good); b.classList.add('show');
  }
  function hideBanner() { var b = document.getElementById('banner'); if (b) b.classList.remove('show'); }
  // Main action buttons stay blurred + disabled until every requirement is met.
  function setReady(btn, ready) { btn.disabled = !ready; btn.classList.toggle('locked', !ready); }
  // While a request is running: disabled and dimmed, but still readable.
  function setBusy(btn, label) { btn.disabled = true; btn.classList.remove('locked'); btn.textContent = label; }
  async function postJSON(url, body) {
    var r = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    try { return await r.json(); } catch (e) { return { ok: false, error: 'Unexpected server response. Please try again.' }; }
  }
  // Session ended / step no longer valid → show why, then reload to whatever stage the server says.
  function endFlow(data) {
    if (!data || !(data.locked || data.expired || data.stale)) return false;
    showBanner(data.error || 'Please start again.', false);
    document.querySelectorAll('button,input,select').forEach(function (el) { el.disabled = true; });
    setTimeout(function () { location.reload(); }, 1800);
    return true;
  }
  // Dropped connection (not a real error reply): retry once back online, or after 8s.
  function retryOnReconnect(fn) {
    showBanner("No connection — we'll retry automatically once you're back online.", false);
    var fired = false, timer;
    function go() {
      if (fired) return; fired = true;
      window.removeEventListener('online', go); clearTimeout(timer);
      showBanner('Reconnected — retrying…', false); fn();
    }
    window.addEventListener('online', go);
    timer = setTimeout(go, 8000);
  }
</script>`;

function shell(bodyHtml, title, extraScript) {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>${escapeHtml(title)}</title>
  <meta name="theme-color" content="#ececea"/>
  <link rel="icon" type="image/png" sizes="192x192" href="/assets/logo.png?v=3"/>
  <link rel="shortcut icon" type="image/png" href="/assets/logo.png?v=3"/>
  <link rel="apple-touch-icon" href="/assets/logo.png?v=3"/>
  <link href="https://fonts.googleapis.com/css2?family=Sora:wght@300;400;600;700&family=JetBrains+Mono:wght@400;600&display=swap" rel="stylesheet"/>
  <style>${BASE_STYLE}</style>${CLIENT_HELPERS}</head><body>
  ${(() => { const bg = backgroundUrl(); return bg
    ? `<div class="bg-image photo" style="background-image:url('${escapeHtml(bg)}')"></div>`
    : '<div class="bg-image"></div>'; })()}
  <div class="bg-veil"></div>
  <div class="wrap"><div class="card"><img class="logo" src="/assets/logo.png?v=3" alt="FECAMDS logo" width="76" height="76"/>${bodyHtml}<div class="support">Need help? <a href="${escapeHtml(SUPPORT_URL)}" target="_blank" rel="noopener noreferrer">Contact the admin</a></div></div></div>
  ${extraScript || ''}
  </body></html>`;
}

function expiryTimerScript(expiresAt) {
  return `<script>
    (function () {
      var expiresAt = ${Number(expiresAt)};
      var el = document.getElementById('expiryTimer'); if (!el) return;
      function tick() {
        var ms = expiresAt - Date.now();
        if (ms <= 0) { location.reload(); return; }
        var t = Math.floor(ms / 1000), m = Math.floor(t / 60), s = t % 60;
        el.textContent = 'Session expires in ' + m + ':' + String(s).padStart(2, '0');
        el.className = 'expiry-timer' + (ms < 5 * 60 * 1000 ? ' danger' : (ms < 15 * 60 * 1000 ? ' warn' : ''));
      }
      tick(); setInterval(tick, 1000);
    })();
  </script>`;
}

function stepDots(active) {
  const order = ['contact', 'pin', 'birthday'];
  const a = order.indexOf(active);
  return `<div class="steps">${order.map((_, i) => `<div class="step-dot ${i < a ? 'done' : i === a ? 'active' : ''}"></div>`).join('')}</div>`;
}

function renderStage(record) {
  if (record.stage === 'contact')  return contactPage(record);
  if (record.stage === 'pin')      return pinPage(record);
  if (record.stage === 'birthday') return birthdayPage(record);
  if (record.stage === 'done')     return donePage(record);
  return contactPage(null);
}

// ── Stage 1: name + WhatsApp number ───────────────────────────────────────────
function contactPage(record) {
  const prefillName  = record?.name || '';
  const prefillPhone = record?.phone ? String(record.phone).slice(COUNTRY_CODE.length) : '';
  const body = `
    <div class="expiry-timer" id="expiryTimer"></div>
    <div class="eyebrow">FECAMDS BIRTHDAY</div>
    <h1>Let's get your birthday in 🎂</h1>
    ${stepDots('contact')}
    <div class="sub">Enter your full name and WhatsApp number. We'll send you a verification code on WhatsApp.</div>
    <div class="banner bad" id="banner"></div>
    <div class="field" style="margin-bottom:8px;">
      <label for="name">Full name</label>
      <input id="name" type="text" maxlength="${NAME_MAX}" autocomplete="name" placeholder="e.g. Ada Okafor" value="${escapeHtml(prefillName)}"/>
      <div class="err reserve" id="nameErr">Enter at least two names, e.g. Ada Okafor.</div>
    </div>
    <div class="field">
      <label for="phone">WhatsApp number</label>
      <div class="phone-field" id="phoneField">
        <span class="phone-prefix">+${COUNTRY_CODE}</span>
        <input id="phone" type="tel" inputmode="numeric" autocomplete="tel-national" placeholder="803 123 4567"/>
      </div>
      <div class="err" id="phoneErr">Please enter all ${PHONE_LENGTH} digits (without the leading 0).</div>
    </div>
    <button class="btn locked" id="submitBtn" disabled>Send code</button>
    <script>
      var PHONE_LEN = ${PHONE_LENGTH}, CC = ${safeJson(COUNTRY_CODE)};
      var nameIn = document.getElementById('name'), nameErr = document.getElementById('nameErr');
      var field = document.getElementById('phoneField'), phoneIn = document.getElementById('phone'), phoneErr = document.getElementById('phoneErr');
      var btn = document.getElementById('submitBtn');

      // Whatever is typed/pasted (0803…, +234 803…, 234803…) → the 10 digits after +234.
      function normalize(raw) {
        var d = String(raw || '').replace(/[^0-9]/g, '');
        if (d.indexOf(CC) === 0 && d.length > PHONE_LEN) d = d.slice(CC.length);
        d = d.replace(/^0+/, '');
        return d.slice(0, PHONE_LEN);
      }
      function format(d) { return d.slice(0, 3) + (d.length > 3 ? ' ' + d.slice(3, 6) : '') + (d.length > 6 ? ' ' + d.slice(6) : ''); }
      function caretAfterDigit(f, n) {
        if (n <= 0) return 0;
        for (var i = 0, seen = 0; i < f.length; i++) if (/[0-9]/.test(f.charAt(i)) && ++seen === n) return i + 1;
        return f.length;
      }
      function digits() { return phoneIn.value.replace(/[^0-9]/g, ''); }
      // At least two names separated by a space, each 2+ characters, no digits. (Server re-checks.)
      function nameOk() {
        var parts = nameIn.value.trim().split(' ').filter(function (p) { return p; });
        return parts.length >= 2 && parts.every(function (p) { return p.length >= 2 && !/[0-9]/.test(p); });
      }
      function phoneOk() { return digits().length === PHONE_LEN; }
      // The Send button stays blurred + disabled until both fields are valid.
      function updateBtn() { setReady(btn, nameOk() && phoneOk()); }

      phoneIn.addEventListener('input', function () {
        var raw = phoneIn.value, rawDigits = raw.replace(/[^0-9]/g, '');
        var caret = phoneIn.selectionStart == null ? raw.length : phoneIn.selectionStart;
        var left = raw.slice(0, caret).replace(/[^0-9]/g, '').length;
        var d = normalize(raw), f = format(d);
        phoneIn.value = f;
        var pos = rawDigits.indexOf(d) === 0 ? caretAfterDigit(f, Math.min(left, d.length)) : f.length;
        try { phoneIn.setSelectionRange(pos, pos); } catch (e) {}
        if (phoneOk()) { phoneErr.classList.remove('show'); field.classList.remove('bad'); }
        updateBtn();
      });
      phoneIn.addEventListener('change', updateBtn);   // autofill
      // The button is locked until the number is complete, so show the hint when they leave a half-filled box.
      phoneIn.addEventListener('blur', function () {
        var bad = digits().length > 0 && !phoneOk();
        phoneErr.classList.toggle('show', bad); field.classList.toggle('bad', bad);
      });
      function showNameError(show) { nameErr.classList.toggle('show', show); nameIn.classList.toggle('bad', show); }
      // An empty field never shows an error; only a filled-in but invalid name does.
      nameIn.addEventListener('blur', function () { showNameError(nameIn.value.trim() !== '' && !nameOk()); });
      nameIn.addEventListener('input', function () {
        if (nameOk() || nameIn.value.trim() === '') showNameError(false);   // clears when fixed or emptied
        updateBtn();
      });
      nameIn.addEventListener('change', updateBtn);   // autofill
      nameIn.addEventListener('keydown', function (e) { if (e.key === 'Enter') phoneIn.focus(); });
      phoneIn.addEventListener('keydown', function (e) { if (e.key === 'Enter') btn.click(); });
      field.addEventListener('mousedown', function (e) { if (e.target !== phoneIn) { e.preventDefault(); phoneIn.focus(); } });

      var PREFILL = ${safeJson(prefillPhone)};
      if (PREFILL) phoneIn.value = format(normalize(PREFILL));
      updateBtn();
      (nameIn.value ? phoneIn : nameIn).focus();

      async function attemptSend() {
        setBusy(btn, 'Sending…');
        try {
          var data = await postJSON('/api/contact', { name: nameIn.value.trim(), phone: digits() });
          if (data.ok) { location.reload(); return; }
          if (endFlow(data)) return;
          showBanner(data.error || 'Something went wrong. Please try again.', false);
          btn.textContent = 'Send code'; updateBtn();
        } catch (e) { retryOnReconnect(attemptSend); }
      }

      btn.addEventListener('click', function () {
        if (btn.disabled) return;
        hideBanner();
        attemptSend();
      });
    </script>`;
  return shell(body, 'FECAMDS BIRTHDAY', record ? expiryTimerScript(record.expiresAt) : '');
}

// ── Stage 2: code ─────────────────────────────────────────────────────────────
function pinPage(record) {
  // Seconds left on the resend cooldown, worked out here (server clock) so a reload can't reset it.
  const resendIn   = Math.max(0, Math.ceil(((record.codeSentAt || Date.now()) + RESEND_COOLDOWN_SECONDS * 1000 - Date.now()) / 1000));
  const resendLeft = Math.max(0, MAX_RESEND - (record.resendCount || 0));
  const boxes = Array.from({ length: PIN_LENGTH }, () => `<input class="pin-box" maxlength="1" inputmode="numeric" pattern="[0-9]*"/>`).join('');
  const body = `
    <div class="expiry-timer" id="expiryTimer"></div>
    <div class="eyebrow">FECAMDS BIRTHDAY</div>
    <h1>Enter your code</h1>
    ${stepDots('pin')}
    <div class="sub">We've sent a ${PIN_LENGTH}-digit code to <strong>${escapeHtml(formatPhone(record.phone))}</strong> on WhatsApp.</div>
    <div class="banner bad" id="banner"></div>
    <div class="pin-row">${boxes}</div>
    <div class="err" id="pinErr" style="text-align:center;margin-bottom:14px;">Please enter all ${PIN_LENGTH} digits.</div>
    <button class="btn locked" id="submitBtn" disabled>Verify code</button>
    <div class="resend-row"><button type="button" class="resend-btn" id="resendBtn" disabled>Resend code</button><div class="resend-note" id="resendNote"></div></div>
    <div style="text-align:center;margin-top:12px;"><button type="button" class="link-btn" id="backBtn">Wrong number? Go back</button></div>
    <script>
      var PIN_LEN = ${PIN_LENGTH};
      var boxes = Array.prototype.slice.call(document.querySelectorAll('.pin-box'));
      var pinErr = document.getElementById('pinErr'), btn = document.getElementById('submitBtn'), backBtn = document.getElementById('backBtn');
      var verifying = false;

      function code() { return boxes.map(function (b) { return b.value; }).join(''); }
      // The Verify button stays blurred + disabled until every box is filled.
      function updateBtn() { if (!verifying) setReady(btn, code().length === PIN_LEN); }
      function maybeAuto() { updateBtn(); if (!verifying && code().length === PIN_LEN) { pinErr.classList.remove('show'); attemptVerify(); } }

      boxes.forEach(function (el, i) {
        el.addEventListener('input', function () {
          el.value = el.value.replace(/[^0-9]/g, '').slice(0, 1);
          if (el.value && i < boxes.length - 1) boxes[i + 1].focus();
          maybeAuto();
        });
        el.addEventListener('keydown', function (e) { if (e.key === 'Backspace' && !el.value && i > 0) boxes[i - 1].focus(); });
        el.addEventListener('paste', function (e) {
          e.preventDefault();
          var d = (e.clipboardData.getData('text') || '').replace(/[^0-9]/g, '').split('');
          boxes.forEach(function (b, j) { b.value = d[j] || ''; });
          (boxes[Math.min(d.length, boxes.length) - 1] || boxes[0]).focus();
          maybeAuto();
        });
      });

      async function attemptVerify() {
        verifying = true; setBusy(btn, 'Verifying…');
        try {
          var data = await postJSON('/api/verify', { code: code() });
          if (data.ok) { location.reload(); return; }
          if (endFlow(data)) return;
          showBanner(data.error || 'Incorrect code, try again.', false);
          boxes.forEach(function (b) { b.value = ''; }); boxes[0].focus();
          btn.textContent = 'Verify code'; verifying = false; updateBtn();
        } catch (e) { verifying = false; retryOnReconnect(attemptVerify); }
      }

      btn.addEventListener('click', function () {
        if (btn.disabled) return;
        hideBanner();
        if (code().length !== PIN_LEN) { pinErr.classList.add('show'); return; }
        attemptVerify();
      });

      async function attemptBack() {
        backBtn.disabled = true;
        try {
          var data = await postJSON('/api/back', {});
          if (data.ok) { location.reload(); return; }
          if (endFlow(data)) return;
          showBanner(data.error || 'Something went wrong. Please try again.', false);
          backBtn.disabled = false;
        } catch (e) { backBtn.disabled = false; retryOnReconnect(attemptBack); }
      }
      backBtn.addEventListener('click', function () { hideBanner(); attemptBack(); });

      // ── Resend code: timed button, limited number of uses ──
      var resendBtn = document.getElementById('resendBtn'), resendNote = document.getElementById('resendNote');
      var RESEND_SECONDS = ${RESEND_COOLDOWN_SECONDS}, resendLeft = ${resendLeft}, cd = null;

      function paintNote() {
        resendNote.textContent = resendLeft > 0 ? resendLeft + (resendLeft === 1 ? ' resend left' : ' resends left') : 'No resends left';
      }
      function startCooldown(secs) {
        clearInterval(cd);
        var left = secs;
        function paint() {
          if (resendLeft <= 0) { resendBtn.disabled = true; resendBtn.textContent = 'Resend code'; clearInterval(cd); return; }
          if (left > 0) { resendBtn.disabled = true; resendBtn.textContent = 'Resend code (' + left + 's)'; }
          else { resendBtn.disabled = false; resendBtn.textContent = 'Resend code'; clearInterval(cd); }
        }
        paint();
        if (left > 0 && resendLeft > 0) cd = setInterval(function () { left--; paint(); }, 1000);
      }

      async function attemptResend() {
        hideBanner(); resendBtn.disabled = true; resendBtn.textContent = 'Sending…';
        try {
          var data = await postJSON('/api/resend', {});
          if (typeof data.remaining === 'number') resendLeft = data.remaining;
          paintNote();
          if (data.ok) {
            showBanner('A new code has been sent to your WhatsApp.', true);
            boxes.forEach(function (b) { b.value = ''; }); boxes[0].focus(); updateBtn();
            startCooldown(data.resendIn || RESEND_SECONDS);
            return;
          }
          if (endFlow(data)) return;
          showBanner(data.error || 'Could not resend the code. Please try again.', false);
          startCooldown(typeof data.resendIn === 'number' ? data.resendIn : 0);
        } catch (e) {
          showBanner('No connection. Please try again.', false);
          startCooldown(0);
        }
      }
      resendBtn.addEventListener('click', attemptResend);
      paintNote();
      startCooldown(${resendIn});
      boxes[0].focus();
      updateBtn();
    </script>`;
  return shell(body, 'FECAMDS BIRTHDAY — Enter Code', expiryTimerScript(record.expiresAt));
}

// ── Stage 3: calendar (that month only) + dropdown + images ──────────────────
function birthdayPage(record) {
  const calendars = calendarsOf(record);
  const items     = record.items || [];
  const multi     = calendars.length > 1;

  // One block per month. With several months each is a collapsible row (first one open);
  // with a single month it is just shown, as before.
  const monthBlocks = calendars.map((c, idx) => {
    const dim      = daysInMonth(c.year, c.month);
    const firstDow = new Date(Date.UTC(c.year, c.month - 1, 1)).getUTCDay();
    const name     = MONTH_NAMES[c.month - 1];
    const open     = idx === 0;
    let cells = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].map(d => `<div class="cal-dow">${d}</div>`).join('');
    for (let i = 0; i < firstDow; i++) cells += '<div></div>';
    for (let d = 1; d <= dim; d++) cells += `<button type="button" class="cal-day" data-day="${d}">${d}</button>`;
    const head = multi
      ? `<button type="button" class="cal-toggle" aria-expanded="${open}"><span class="cal-title">${escapeHtml(name)} ${c.year}</span><span class="cal-pick"></span><span class="cal-chev">▾</span></button>`
      : `<div class="cal-head">${escapeHtml(name)} ${c.year}</div>`;
    return `<div class="cal-month${open ? ' open' : ''}" data-month="${c.month}" data-year="${c.year}" data-name="${escapeHtml(name)}">${head}<div class="cal-grid">${cells}</div></div>`;
  }).join('');

  const dropdown = items.length ? `
    <div class="field">
      <label for="selection">${escapeHtml(DROPDOWN_LABEL)}</label>
      <select id="selection">
        <option value="">Select…</option>
        ${items.map(it => `<option value="${escapeHtml(it)}">${escapeHtml(it)}</option>`).join('')}
      </select>
    </div>` : '';

  const body = `
    <div class="expiry-timer" id="expiryTimer"></div>
    <div class="eyebrow">FECAMDS BIRTHDAY</div>
    <h1>Pick your birthday</h1>
    ${stepDots('birthday')}
    <div class="sub">Hi <strong>${escapeHtml(record.name)}</strong> — ${multi ? 'tap a month to open it, then tap your day' : 'tap your day in ' + escapeHtml(MONTH_NAMES[calendars[0].month - 1])}, then add your photo${MAX_IMAGES > 1 ? 's' : ''}.</div>
    <div class="banner bad" id="banner"></div>
    <div class="field">
      <div class="cal" id="calBox">${monthBlocks}</div>
      <div class="picked-day" id="pickedDay">No day selected yet</div>
    </div>
    ${dropdown}
    <div class="field">
      <label for="position">Are you currently holding any position? <span style="opacity:.7;">(optional)</span></label>
      <input id="position" type="text" maxlength="${POSITION_MAX}" autocomplete="off" placeholder="e.g. Class rep — leave blank if none"/>
    </div>
    <div class="field">
      <label>Photo${MAX_IMAGES > 1 ? 's' : ''}</label>
      <div class="drop" id="drop" role="button" tabindex="0">
        <div>📷 Drop image${MAX_IMAGES > 1 ? 's' : ''} here or <span style="color:var(--accent2);text-decoration:underline;">browse</span></div>
        <div class="hint">${EXT_LIST} · up to ${MAX_MB} MB each · max ${MAX_IMAGES}</div>
      </div>
      <input type="file" id="fileIn" accept="${ALLOWED_EXT.join(',')},${ALLOWED_MIME.join(',')}" ${MAX_IMAGES > 1 ? 'multiple' : ''} hidden/>
      <div class="thumbs" id="thumbs"></div>
    </div>
    <button class="btn locked" id="submitBtn" disabled>Submit</button>
    <script>
      var MAX_IMAGES = ${MAX_IMAGES}, MIN_IMAGES = ${MIN_IMAGES}, MAX_BYTES = ${MAX_IMAGE_BYTES}, MAX_MB = ${MAX_MB};
      var ALLOWED_EXT = ${safeJson(ALLOWED_EXT)}, ALLOWED_MIME = ${safeJson(ALLOWED_MIME)};
      var sel = document.getElementById('selection');
      var posIn = document.getElementById('position');
      var btn = document.getElementById('submitBtn');
      var drop = document.getElementById('drop'), fileIn = document.getElementById('fileIn'), thumbs = document.getElementById('thumbs');
      var pickedDayEl = document.getElementById('pickedDay');
      var day = null, chosen = null, picked = [];
      var months = Array.prototype.slice.call(document.querySelectorAll('.cal-month'));

      function ordinal(n) { var s = ['th','st','nd','rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); }
      // The Submit button stays blurred + disabled until a day, the dropdown choice (if any) and enough photos are in.
      function checkValid() { setReady(btn, !!(day && chosen && (!sel || sel.value) && picked.length >= MIN_IMAGES)); }

      // Several months: tapping a month header opens it and closes the others.
      function setOpen(m, open) {
        m.classList.toggle('open', open);
        var t = m.querySelector('.cal-toggle'); if (t) t.setAttribute('aria-expanded', open ? 'true' : 'false');
      }
      months.forEach(function (m) {
        var t = m.querySelector('.cal-toggle');
        if (t) t.addEventListener('click', function () {
          var willOpen = !m.classList.contains('open');
          months.forEach(function (x) { setOpen(x, false); });
          setOpen(m, willOpen);
        });
      });

      // One birthday only: picking a day anywhere replaces the previous pick.
      document.getElementById('calBox').addEventListener('click', function (e) {
        var b = e.target.closest('.cal-day'); if (!b) return;
        var m = b.closest('.cal-month');
        document.querySelectorAll('.cal-day.sel').forEach(function (x) { x.classList.remove('sel'); });
        months.forEach(function (x) { x.classList.remove('has-pick'); var p = x.querySelector('.cal-pick'); if (p) p.textContent = ''; });
        b.classList.add('sel');
        day = Number(b.getAttribute('data-day'));
        chosen = { month: m.getAttribute('data-month'), year: m.getAttribute('data-year'), name: m.getAttribute('data-name') };
        m.classList.add('has-pick');
        var pick = m.querySelector('.cal-pick'); if (pick) pick.textContent = ordinal(day);
        pickedDayEl.innerHTML = 'Selected: <strong>' + ordinal(day) + ' ' + chosen.name + ' ' + chosen.year + '</strong>';
        checkValid();
      });
      if (sel) sel.addEventListener('change', checkValid);

      function sizeLabel(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }

      function addFiles(list) {
        var problems = [];
        Array.prototype.forEach.call(list, function (f) {
          var m = f.name.match(/[.][^.]+$/), ext = m ? m[0].toLowerCase() : '';
          if (ALLOWED_EXT.indexOf(ext) < 0 || (f.type && ALLOWED_MIME.indexOf(f.type) < 0)) { problems.push(f.name + ' is not a JPG, PNG or WebP image'); return; }
          if (f.size > MAX_BYTES) { problems.push(f.name + ' is larger than ' + MAX_MB + ' MB'); return; }
          if (picked.length >= MAX_IMAGES) { problems.push('Only ' + MAX_IMAGES + ' image' + (MAX_IMAGES === 1 ? '' : 's') + ' allowed'); return; }
          picked.push({ file: f, url: URL.createObjectURL(f) });
        });
        if (problems.length) showBanner(problems.filter(function (p, i) { return problems.indexOf(p) === i; }).join('. ') + '.', false);
        else hideBanner();
        render();
      }

      function render() {
        thumbs.innerHTML = '';
        picked.forEach(function (p, i) {
          var d = document.createElement('div'); d.className = 'thumb';
          var img = document.createElement('img'); img.src = p.url; img.alt = '';
          var x = document.createElement('button'); x.type = 'button'; x.textContent = '✕'; x.setAttribute('aria-label', 'Remove image');
          x.addEventListener('click', function () { URL.revokeObjectURL(p.url); picked.splice(i, 1); render(); });
          var s = document.createElement('div'); s.className = 'size'; s.textContent = sizeLabel(p.file.size);
          d.appendChild(img); d.appendChild(x); d.appendChild(s); thumbs.appendChild(d);
        });
        drop.classList.toggle('full', picked.length >= MAX_IMAGES);
        checkValid();
      }

      function openPicker() { if (picked.length < MAX_IMAGES) fileIn.click(); }
      drop.addEventListener('click', openPicker);
      drop.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPicker(); } });
      fileIn.addEventListener('change', function () { addFiles(fileIn.files); fileIn.value = ''; });
      ['dragenter', 'dragover'].forEach(function (t) { drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.add('over'); }); });
      ['dragleave', 'drop'].forEach(function (t) { drop.addEventListener(t, function (e) { e.preventDefault(); drop.classList.remove('over'); }); });
      drop.addEventListener('drop', function (e) { if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files); });
      // Stop a missed drop from navigating the page away to the image.
      window.addEventListener('dragover', function (e) { e.preventDefault(); });
      window.addEventListener('drop', function (e) { e.preventDefault(); });

      // XHR (not fetch) so a progress percentage can be shown on slow connections.
      function upload(fd, onProgress) {
        return new Promise(function (resolve, reject) {
          var x = new XMLHttpRequest();
          x.open('POST', '/api/submit');
          x.withCredentials = true;
          x.upload.onprogress = function (e) { if (e.lengthComputable) onProgress(Math.round(e.loaded / e.total * 100)); };
          x.onload = function () { try { resolve(JSON.parse(x.responseText)); } catch (e) { resolve({ ok: false, error: x.status === 413 ? 'Upload too large.' : 'Unexpected server response. Please try again.' }); } };
          x.onerror = function () { reject(new Error('network')); };
          x.send(fd);
        });
      }

      async function attemptSubmit() {
        setBusy(btn, 'Uploading… 0%');
        var fd = new FormData();
        fd.append('day', String(day));
        fd.append('month', chosen.month);
        fd.append('year', chosen.year);
        if (sel) fd.append('selection', sel.value);
        fd.append('position', posIn.value.trim());
        picked.forEach(function (p) { fd.append('images', p.file, p.file.name); });
        try {
          var data = await upload(fd, function (pct) { btn.textContent = pct < 100 ? 'Uploading… ' + pct + '%' : 'Submitting…'; });
          if (data.ok) { location.reload(); return; }
          if (endFlow(data)) return;
          showBanner(data.error || 'Something went wrong. Please try again.', false);
          btn.textContent = 'Submit'; checkValid();
        } catch (e) { retryOnReconnect(attemptSubmit); }
      }
      btn.addEventListener('click', function () { hideBanner(); attemptSubmit(); });
    </script>`;
  return shell(body, 'FECAMDS BIRTHDAY — Your Birthday', expiryTimerScript(record.expiresAt));
}

// ── Stage 4: done ─────────────────────────────────────────────────────────────
function donePage(record) {
  const { day, month, year } = record.submitted || {};
  const body = `
    <div class="center-icon">🎉</div>
    <h1 style="text-align:center;">Thanks, ${escapeHtml(record.name)}!</h1>
    <div class="sub" style="text-align:center;">Your birthday${day && month ? ` (<strong>${day} ${escapeHtml(MONTH_NAMES[month - 1])} ${year}</strong>)` : ''} has been submitted. We'll be ready to celebrate with you.</div>
    <div class="banner bad" id="banner"></div>
    <div style="text-align:center;"><button type="button" class="link-btn" id="againBtn">Submit for someone else</button></div>
    <script>
      document.getElementById('againBtn').addEventListener('click', async function () {
        this.disabled = true;
        try { await postJSON('/api/reset', {}); location.reload(); }
        catch (e) { this.disabled = false; showBanner('No connection. Please try again.', false); }
      });
    </script>`;
  return shell(body, 'FECAMDS BIRTHDAY — Submitted');
}
