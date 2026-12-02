import crypto from 'node:crypto';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';

export interface MockSiteConfig {
  providerMode: 'redirect' | 'iframe' | 'popup';
  requiresVerifyVpa: boolean;
  quotaLimit: number;
  burstRateLimitPerSec: number; // 0 = unlimited
  paymentDelayMs: number;
  fastBenchmarkMode: boolean; // localhost benchmark-only deterministic test code
  unlockAtMs: number;
}

interface MockSession {
  sid: string;
  username?: string;
  authenticated: boolean;
  loginCaptcha: string;
  formCaptcha: string;
  step1Done: boolean;
  step2Done: boolean;
  createdAt: number;
}

interface MockOrder {
  orderId: string;
  sid: string;
  username: string;
  customerCount: number;
  upiId?: string;
  status: 'PENDING_PAYMENT' | 'UPI_COLLECT_SENT' | 'SOLD_OUT';
  createdAt: number;
  upiSentAt?: number;
}

function randomCode(len = 5): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += chars[Math.floor(Math.random() * chars.length)];
  }
  return out;
}

function renderCaptchaSvg(code: string): string {
  const noiseLines = Array.from({ length: 5 }, (_, i) => {
    const y1 = 10 + i * 9;
    const y2 = 45 - i * 6;
    return `<line x1="0" y1="${y1}" x2="150" y2="${y2}" stroke="#94a3b8" stroke-width="1" opacity="0.5"/>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="150" height="48" viewBox="0 0 150 48">
    <rect width="150" height="48" rx="6" fill="#0f172a"/>
    ${noiseLines}
    <text x="20" y="33" font-family="monospace" font-size="24" font-weight="bold" letter-spacing="5" fill="#38bdf8">${code}</text>
  </svg>`;
}

const BASE_CSS = `
  body { font-family: system-ui, -apple-system, sans-serif; background: #0b1120; color: #e2e8f0; margin: 0; padding: 24px; }
  .card { max-width: 780px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; }
  h1, h2 { margin-top: 0; color: #f8fafc; }
  label { display: block; font-size: 13px; color: #94a3b8; margin-bottom: 4px; }
  input, select { width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 6px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; margin-bottom: 12px; }
  button { padding: 10px 18px; border-radius: 8px; border: none; background: #2563eb; color: #fff; font-weight: 600; cursor: pointer; }
  button:disabled { background: #475569; color: #94a3b8; cursor: not-allowed; }
  .row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
  .slot { border: 1px solid #334155; border-radius: 8px; padding: 12px; margin-bottom: 12px; background: #0f172a; }
  .timer { font-size: 28px; font-weight: 700; font-family: monospace; color: #fbbf24; margin: 12px 0; }
  .err { color: #f87171; font-size: 14px; margin-bottom: 10px; }
  .ok { color: #34d399; font-size: 16px; font-weight: 600; }
`;

export async function createMockSiteApp(initial?: Partial<MockSiteConfig>): Promise<{
  app: FastifyInstance;
  config: MockSiteConfig;
  getStats: () => {
    quotaLimit: number;
    quotaUsed: number;
    ordersCreated: number;
    upiSentCount: number;
    activeSessions: number;
  };
  setUnlockInSeconds: (seconds: number) => number;
  resetState: () => void;
}> {
  const config: MockSiteConfig = {
    providerMode: initial?.providerMode ?? 'redirect',
    requiresVerifyVpa: initial?.requiresVerifyVpa ?? false,
    quotaLimit: initial?.quotaLimit ?? 100,
    burstRateLimitPerSec: initial?.burstRateLimitPerSec ?? 0,
    paymentDelayMs: initial?.paymentDelayMs ?? 120,
    fastBenchmarkMode: initial?.fastBenchmarkMode ?? process.env.MOCK_FAST_BENCHMARK === '1',
    unlockAtMs: initial?.unlockAtMs ?? Date.now() + 120_000,
  };

  const sessions = new Map<string, MockSession>();
  const orders = new Map<string, MockOrder>();
  let quotaUsed = 0;
  let burstTimestamps: number[] = [];

  const getOrCreateSession = (sidCookie?: string): MockSession => {
    if (sidCookie && sessions.has(sidCookie)) {
      return sessions.get(sidCookie)!;
    }
    const sid = crypto.randomUUID();
    const s: MockSession = {
      sid,
      authenticated: false,
      loginCaptcha: config.fastBenchmarkMode ? 'MOCK1' : randomCode(),
      formCaptcha: config.fastBenchmarkMode ? 'MOCK2' : randomCode(),
      step1Done: false,
      step2Done: false,
      createdAt: Date.now(),
    };
    sessions.set(sid, s);
    return s;
  };

  const checkRateLimit = (): boolean => {
    if (config.burstRateLimitPerSec <= 0) return true;
    const now = Date.now();
    burstTimestamps = burstTimestamps.filter((t) => now - t < 1000);
    if (burstTimestamps.length >= config.burstRateLimitPerSec) {
      return false;
    }
    burstTimestamps.push(now);
    return true;
  };

  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const app = Fastify({ logger: false });
  await app.register(cookie);

  // ---- Admin & Clock API ----

  app.get('/api/clock', async () => ({
    nowMs: Date.now(),
    unlockAtMs: config.unlockAtMs,
    remainingMs: Math.max(0, config.unlockAtMs - Date.now()),
  }));

  app.get('/admin/stats', async () => {
    const upiSentCount = [...orders.values()].filter((o) => o.status === 'UPI_COLLECT_SENT').length;
    return {
      config,
      quotaLimit: config.quotaLimit,
      quotaUsed,
      ordersCreated: orders.size,
      upiSentCount,
      activeSessions: sessions.size,
    };
  });

  app.post('/admin/config', async (req) => {
    const body = (req.body ?? {}) as Partial<MockSiteConfig>;
    if (body.providerMode) config.providerMode = body.providerMode;
    if (typeof body.requiresVerifyVpa === 'boolean') config.requiresVerifyVpa = body.requiresVerifyVpa;
    if (typeof body.quotaLimit === 'number') config.quotaLimit = body.quotaLimit;
    if (typeof body.burstRateLimitPerSec === 'number') config.burstRateLimitPerSec = body.burstRateLimitPerSec;
    if (typeof body.paymentDelayMs === 'number') config.paymentDelayMs = body.paymentDelayMs;
    if (typeof body.fastBenchmarkMode === 'boolean') config.fastBenchmarkMode = body.fastBenchmarkMode;
    if (typeof body.unlockAtMs === 'number') config.unlockAtMs = body.unlockAtMs;
    return { ok: true, config };
  });

  app.post('/admin/trigger-in', async (req) => {
    const body = (req.body ?? {}) as { seconds?: number };
    const seconds = Number(body.seconds ?? 10);
    config.unlockAtMs = Date.now() + Math.max(1, seconds) * 1000;
    return { ok: true, unlockAtMs: config.unlockAtMs, seconds };
  });

  app.post('/admin/reset', async () => {
    sessions.clear();
    orders.clear();
    quotaUsed = 0;
    burstTimestamps = [];
    config.unlockAtMs = Date.now() + 120_000;
    return { ok: true };
  });

  app.get('/admin', async (_req, reply) => {
    return reply.type('text/html').send(`<!doctype html>
<html><head><title>Mock Portal Admin</title><style>${BASE_CSS}</style></head>
<body><div class="card">
  <h1>AutoBook Local Mock Portal — Admin</h1>
  <p>Current mode: <b id="mode"></b> | Quota: <b id="quota"></b> | Unlock in: <b id="rem"></b></p>
  <div style="display:flex;gap:8px;flex-wrap:wrap;margin:16px 0">
    <button onclick="triggerIn(5)">Unlock T=0 in 5s</button>
    <button onclick="triggerIn(15)">Unlock T=0 in 15s</button>
    <button onclick="triggerIn(60)">Unlock T=0 in 60s</button>
    <button onclick="setMode('redirect')">Mode: Redirect</button>
    <button onclick="setMode('iframe')">Mode: Iframe</button>
    <button onclick="setMode('popup')">Mode: Popup</button>
    <button onclick="resetAll()" style="background:#dc2626">Reset All</button>
  </div>
  <script>
    async function refresh() {
      const r = await fetch('/admin/stats').then(x => x.json());
      const c = await fetch('/api/clock').then(x => x.json());
      document.getElementById('mode').textContent = r.config.providerMode + (r.config.requiresVerifyVpa ? ' (+Verify VPA)' : '');
      document.getElementById('quota').textContent = r.quotaUsed + ' / ' + r.quotaLimit + ' (UPI sent: ' + r.upiSentCount + ')';
      document.getElementById('rem').textContent = (c.remainingMs / 1000).toFixed(1) + 's';
    }
    async function triggerIn(s) { await fetch('/admin/trigger-in', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ seconds: s }) }); refresh(); }
    async function setMode(m) { await fetch('/admin/config', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ providerMode: m }) }); refresh(); }
    async function resetAll() { await fetch('/admin/reset', { method:'POST' }); refresh(); }
    setInterval(refresh, 1000); refresh();
  </script>
</div></body></html>`);
  });

  // ---- Dummy heavy asset endpoint to benchmark CDP Network.setBlockedURLs ----
  app.get('/assets/banner.png', async (_req, reply) => {
    await delay(80);
    return reply.type('image/png').send(Buffer.alloc(32 * 1024, 0));
  });

  // ---- CAPTCHA SVG endpoints ----
  app.get('/captcha/login', async (req, reply) => {
    const s = getOrCreateSession(req.cookies.mock_sid);
    reply.setCookie('mock_sid', s.sid, { path: '/', httpOnly: true });
    return reply.type('image/svg+xml').send(renderCaptchaSvg(s.loginCaptcha));
  });

  app.get('/captcha/form', async (req, reply) => {
    const s = getOrCreateSession(req.cookies.mock_sid);
    reply.setCookie('mock_sid', s.sid, { path: '/', httpOnly: true });
    return reply.type('image/svg+xml').send(renderCaptchaSvg(s.formCaptcha));
  });

  // ---- Step 0: Login Page ----
  app.get('/', async (req, reply) => {
    const s = getOrCreateSession(req.cookies.mock_sid);
    reply.setCookie('mock_sid', s.sid, { path: '/', httpOnly: true });
    return reply.type('text/html').send(`<!doctype html>
<html><head><title>Mock Ticket Portal — Login</title><style>${BASE_CSS}</style></head>
<body><div class="card">
  <h1>Ticket Portal Login</h1>
  <div id="err" class="err"></div>
  <form id="login-form">
    <label>Username</label>
    <input id="username" name="username" required autocomplete="off" />
    <label>Password</label>
    <input id="password" name="password" type="password" required />
    <label>Enter Login CAPTCHA</label>
    <div style="display:flex;gap:12px;align-items:center;margin-bottom:12px">
      <img id="login-captcha-img" src="/captcha/login?t=${Date.now()}" alt="captcha" />
      <input id="login-captcha" name="captcha" placeholder="Type code" required style="margin:0" autocomplete="off" />
    </div>
    <button id="login-submit" type="submit">Sign In</button>
  </form>
  <script>
    document.getElementById('login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: document.getElementById('username').value,
          password: document.getElementById('password').value,
          captcha: document.getElementById('login-captcha').value
        })
      });
      const data = await res.json();
      if (!res.ok) {
        document.getElementById('err').textContent = data.error || 'Login failed';
        document.getElementById('login-captcha-img').src = '/captcha/login?t=' + Date.now();
        document.getElementById('login-captcha').value = '';
        return;
      }
      window.location.href = '/step-1';
    });
  </script>
</div></body></html>`);
  });

  app.post('/api/login', async (req, reply) => {
    const s = getOrCreateSession(req.cookies.mock_sid);
    const body = (req.body ?? {}) as { username?: string; password?: string; captcha?: string };
    const code = (body.captcha ?? '').trim().toUpperCase();
    if (!body.username || !body.password) {
      return reply.code(400).send({ error: 'Missing credentials' });
    }
    if (code !== s.loginCaptcha) {
      s.loginCaptcha = config.fastBenchmarkMode ? 'MOCK1' : randomCode();
      return reply.code(401).send({ error: 'Invalid CAPTCHA' });
    }
    s.authenticated = true;
    s.username = body.username;
    return { ok: true };
  });

  // ---- Step 1: Intermediate Click Page 1 ----
  app.get('/step-1', async (req, reply) => {
    const s = getOrCreateSession(req.cookies.mock_sid);
    if (!s.authenticated) return reply.redirect('/');
    return reply.type('text/html').send(`<!doctype html>
<html><head><title>Step 1 — Guidelines</title><style>${BASE_CSS}</style></head>
<body><div class="card">
  <h1>Booking Guidelines</h1>
  <p>Logged in as <b>${s.username}</b>. Confirm rules to continue.</p>
  <label style="display:flex;align-items:center;gap:8px;margin:16px 0">
    <input id="accept-terms" type="checkbox" style="width:auto;margin:0" /> I accept the booking rules
  </label>
  <button id="step1-next" disabled onclick="window.location.href='/step-2'">Next Step</button>
  <script>
    document.getElementById('accept-terms').addEventListener('change', (e) => {
      document.getElementById('step1-next').disabled = !e.target.checked;
    });
  </script>
</div></body></html>`);
  });

  // ---- Step 2: Intermediate Click Page 2 ----
  app.get('/step-2', async (req, reply) => {
    const s = getOrCreateSession(req.cookies.mock_sid);
    if (!s.authenticated) return reply.redirect('/');
    return reply.type('text/html').send(`<!doctype html>
<html><head><title>Step 2 — Select Quota</title><style>${BASE_CSS}</style></head>
<body><div class="card">
  <h1>Select Ticket Item</h1>
  <div style="display:flex;gap:12px;margin:16px 0">
    <button id="item-general-quota" type="button" onclick="selectItem()">General Quota Ticket</button>
  </div>
  <button id="step2-continue" disabled onclick="window.location.href='/booking-form'">Proceed to Customer Details</button>
  <script>
    function selectItem() {
      document.getElementById('item-general-quota').style.outline = '2px solid #34d399';
      document.getElementById('step2-continue').disabled = false;
    }
  </script>
</div></body></html>`);
  });

  // ---- Step 3: 4-User Details Form + CAPTCHA #2 + Countdown Timer ----
  app.get('/booking-form', async (req, reply) => {
    const s = getOrCreateSession(req.cookies.mock_sid);
    if (!s.authenticated) return reply.redirect('/');

    const slotsHtml = [1, 2, 3, 4]
      .map(
        (n) => `<div class="slot" data-slot="${n}">
        <strong>Customer #${n}</strong>
        <div class="row" style="margin-top:8px">
          <div><label>Full Name</label><input name="name_${n}" data-field="fullName" /></div>
          <div><label>Age</label><input name="age_${n}" type="number" data-field="age" /></div>
          <div><label>Gender</label>
            <select name="gender_${n}" data-field="gender">
              <option value="M">Male (M)</option><option value="F">Female (F)</option><option value="T">Transgender (T)</option>
            </select>
          </div>
          <div><label>ID Type</label>
            <select name="id_type_${n}" data-field="idType">
              <option value="AADHAAR">Aadhaar</option><option value="PAN">PAN</option><option value="PASSPORT">Passport</option>
            </select>
          </div>
          <div><label>ID Number</label><input name="id_num_${n}" data-field="idNumber" /></div>
          <div><label>Phone</label><input name="phone_${n}" data-field="phone" /></div>
        </div>
      </div>`
      )
      .join('');

    return reply.type('text/html').send(`<!doctype html>
<html><head><title>Booking Form — Waiting for Timer</title><style>${BASE_CSS}</style></head>
<body><div class="card">
  <h1>Passenger / Customer Details (Max 4)</h1>
  <div class="timer">Booking Opens In: <span id="countdown-timer">--:--</span></div>
  <div id="err" class="err"></div>
  <form id="booking-form">
    ${slotsHtml}
    <label>Enter Form CAPTCHA (valid until timer hits 00:00)</label>
    <div style="display:flex;gap:12px;align-items:center;margin-bottom:16px">
      <img id="form-captcha-img" src="/captcha/form?t=${Date.now()}" alt="captcha" />
      <input id="form-captcha" name="formCaptcha" placeholder="Type code" style="margin:0" autocomplete="off" />
    </div>
    <button id="btn-continue" type="button" disabled>Continue to Payment</button>
  </form>
  <script>
    let unlockAtMs = 0;
    let serverOffsetMs = 0;
    const btn = document.getElementById('btn-continue');
    const timerEl = document.getElementById('countdown-timer');

    async function syncClock() {
      const t0 = Date.now();
      const data = await fetch('/api/clock').then(r => r.json());
      serverOffsetMs = data.nowMs - Math.round((t0 + Date.now()) / 2);
      unlockAtMs = data.unlockAtMs;
    }

    function tick() {
      if (!unlockAtMs) return;
      const rem = unlockAtMs - (Date.now() + serverOffsetMs);
      if (rem <= 0) {
        timerEl.textContent = '00:00';
        btn.disabled = false;
        return;
      }
      btn.disabled = true;
      const secs = Math.ceil(rem / 1000);
      const m = String(Math.floor(secs / 60)).padStart(2, '0');
      const s = String(secs % 60).padStart(2, '0');
      timerEl.textContent = m + ':' + s;
    }

    syncClock().then(() => {
      tick();
      setInterval(tick, 50);
      setInterval(syncClock, 2000);
    });

    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const customers = [];
      for (let i = 1; i <= 4; i++) {
        const slot = document.querySelector('[data-slot="' + i + '"]');
        const fullName = slot.querySelector('[data-field="fullName"]').value.trim();
        if (!fullName) continue;
        customers.push({
          fullName,
          age: Number(slot.querySelector('[data-field="age"]').value),
          gender: slot.querySelector('[data-field="gender"]').value,
          idType: slot.querySelector('[data-field="idType"]').value,
          idNumber: slot.querySelector('[data-field="idNumber"]').value.trim(),
          phone: slot.querySelector('[data-field="phone"]').value.trim()
        });
      }
      const res = await fetch('/api/booking-submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customers,
          captcha: document.getElementById('form-captcha').value
        })
      });
      const data = await res.json();
      if (!res.ok) {
        document.getElementById('err').textContent = data.error || 'Submission failed';
        return;
      }
      window.location.href = data.redirectUrl;
    });
  </script>
</div></body></html>`);
  });

  app.post('/api/booking-submit', async (req, reply) => {
    const s = getOrCreateSession(req.cookies.mock_sid);
    if (!s.authenticated) return reply.code(401).send({ error: 'UNAUTHENTICATED' });
    if (!checkRateLimit()) return reply.code(429).send({ error: 'HTTP_429_RATE_LIMITED' });
    if (Date.now() < config.unlockAtMs - 100) {
      return reply.code(403).send({ error: 'BOOKING_NOT_OPEN_YET' });
    }
    const body = (req.body ?? {}) as { customers?: unknown[]; captcha?: string };
    if ((body.captcha ?? '').trim().toUpperCase() !== s.formCaptcha) {
      return reply.code(400).send({ error: 'INVALID_FORM_CAPTCHA' });
    }
    const count = Array.isArray(body.customers) ? body.customers.length : 0;
    if (count < 1 || count > 4) {
      return reply.code(400).send({ error: 'INVALID_CUSTOMER_COUNT' });
    }
    if (quotaUsed >= config.quotaLimit) {
      return reply.code(409).send({ error: 'SOLD_OUT' });
    }
    if (config.paymentDelayMs > 0) await delay(config.paymentDelayMs);

    const orderId = crypto.randomUUID();
    orders.set(orderId, {
      orderId,
      sid: s.sid,
      username: s.username ?? 'unknown',
      customerCount: count,
      status: 'PENDING_PAYMENT',
      createdAt: Date.now(),
    });
    return { ok: true, orderId, redirectUrl: `/payment?orderId=${orderId}` };
  });

  // ---- Step 4: Site Payment Page ----
  app.get('/payment', async (req, reply) => {
    const { orderId } = req.query as { orderId?: string };
    if (!orderId || !orders.has(orderId)) return reply.code(404).send('Order not found');
    const mode = config.providerMode;

    return reply.type('text/html').send(`<!doctype html>
<html><head><title>Select Payment Method</title><style>${BASE_CSS}</style></head>
<body><div class="card">
  <h1>Payment Selection</h1>
  <img src="/assets/banner.png" alt="banner" style="width:1px;height:1px;opacity:0.01" />
  <p>Order: <code>${orderId}</code></p>
  <label style="display:flex;align-items:center;gap:8px;margin:16px 0">
    <input id="pay-method-upi" type="radio" name="payMethod" value="UPI" style="width:auto;margin:0" /> Pay via UPI ID (VPA)
  </label>
  <button id="btn-proceed-payment" disabled>Proceed to Payment Provider</button>
  <div id="iframe-host" style="margin-top:16px"></div>
  <script>
    const radio = document.getElementById('pay-method-upi');
    const proceed = document.getElementById('btn-proceed-payment');
    radio.addEventListener('change', () => { proceed.disabled = false; });
    proceed.addEventListener('click', () => {
      const url = '/provider?orderId=${orderId}';
      const mode = '${mode}';
      if (mode === 'redirect') {
        window.location.href = url;
      } else if (mode === 'iframe') {
        document.getElementById('iframe-host').innerHTML =
          '<iframe id="provider-frame" src="' + url + '" style="width:100%;height:340px;border:1px solid #475569;border-radius:8px"></iframe>';
      } else {
        window.open(url, '_blank', 'width=520,height=640');
      }
    });
  </script>
</div></body></html>`);
  });

  // ---- Step 5: Payment Provider Page ----
  app.get('/provider', async (req, reply) => {
    const { orderId } = req.query as { orderId?: string };
    if (!orderId || !orders.has(orderId)) return reply.code(404).send('Order not found');
    const requiresVerify = config.requiresVerifyVpa;

    return reply.type('text/html').send(`<!doctype html>
<html><head><title>MockPay UPI Gateway</title><style>${BASE_CSS}</style></head>
<body><div class="card">
  <h2>MockPay — UPI Collect</h2>
  <div id="err" class="err"></div>
  <div id="form-area">
    <label>Enter UPI ID (VPA)</label>
    <input id="upi-vpa-input" placeholder="name@bank" autocomplete="off" />
    ${requiresVerify ? '<button id="btn-verify-vpa" type="button" style="margin-right:8px;background:#0284c7">Verify VPA</button>' : ''}
    <button id="btn-pay-upi" type="button" ${requiresVerify ? 'disabled' : ''}>Pay Now</button>
  </div>
  <div id="upi-collect-sent-banner" class="ok" style="display:none;margin-top:16px">
    UPI Collect Request Sent! Please approve in your UPI app within 05:00.
  </div>
  <script>
    const payBtn = document.getElementById('btn-pay-upi');
    const verifyBtn = document.getElementById('btn-verify-vpa');
    if (verifyBtn) {
      verifyBtn.addEventListener('click', () => {
        const vpa = document.getElementById('upi-vpa-input').value.trim();
        if (!vpa.includes('@')) {
          document.getElementById('err').textContent = 'Invalid VPA';
          return;
        }
        setTimeout(() => { payBtn.disabled = false; }, 80);
      });
    }
    payBtn.addEventListener('click', async () => {
      payBtn.disabled = true;
      const res = await fetch('/api/provider-pay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId: '${orderId}',
          upiId: document.getElementById('upi-vpa-input').value.trim()
        })
      });
      const data = await res.json();
      if (!res.ok) {
        document.getElementById('err').textContent = data.error || 'Payment failed';
        payBtn.disabled = false;
        return;
      }
      document.getElementById('form-area').style.display = 'none';
      document.getElementById('upi-collect-sent-banner').style.display = 'block';
    });
  </script>
</div></body></html>`);
  });

  app.post('/api/provider-pay', async (req, reply) => {
    const body = (req.body ?? {}) as { orderId?: string; upiId?: string };
    const order = body.orderId ? orders.get(body.orderId) : undefined;
    if (!order) return reply.code(404).send({ error: 'ORDER_NOT_FOUND' });
    if (!body.upiId || !body.upiId.includes('@')) {
      return reply.code(400).send({ error: 'INVALID_UPI_ID' });
    }
    if (config.paymentDelayMs > 0) await delay(config.paymentDelayMs);
    if (quotaUsed >= config.quotaLimit) {
      order.status = 'SOLD_OUT';
      return reply.code(409).send({ error: 'SOLD_OUT' });
    }
    quotaUsed += 1;
    order.upiId = body.upiId;
    order.status = 'UPI_COLLECT_SENT';
    order.upiSentAt = Date.now();
    return { ok: true, orderId: order.orderId, status: order.status };
  });

  return {
    app,
    config,
    getStats: () => ({
      quotaLimit: config.quotaLimit,
      quotaUsed,
      ordersCreated: orders.size,
      upiSentCount: [...orders.values()].filter((o) => o.status === 'UPI_COLLECT_SENT').length,
      activeSessions: sessions.size,
    }),
    setUnlockInSeconds: (seconds: number) => {
      config.unlockAtMs = Date.now() + Math.max(1, seconds) * 1000;
      return config.unlockAtMs;
    },
    resetState: () => {
      sessions.clear();
      orders.clear();
      quotaUsed = 0;
      burstTimestamps = [];
    },
  };
}

const isMain =
  (process.argv[1] && path.resolve(process.argv[1]).endsWith('server.ts')) ||
  (process.argv[1] && path.resolve(process.argv[1]).endsWith('server.js'));

if (isMain) {
  const port = Number(process.env.MOCK_SITE_PORT ?? 4100);
  createMockSiteApp()
    .then(async ({ app }) => {
      await app.listen({ host: '127.0.0.1', port });
      console.log(`[MockSite] Listening on http://127.0.0.1:${port} (Admin: http://127.0.0.1:${port}/admin)`);
    })
    .catch((err) => {
      console.error('[MockSite] Startup error:', err);
      process.exit(1);
    });
}
