/**
 * Mobile HTTPS access security (PIN passcode hashing + signed session cookies),
 * URL validation for Scheme A (LAN HTTPS) & Scheme B (Private HTTPS Tunnel),
 * and local SVG QR code generation.
 */

import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import QRCode from 'qrcode';

export const SESSION_COOKIE_NAME = 'faptool_sid';
const SESSION_MAX_AGE_SEC = 60 * 60 * 24 * 14; // 14 days

// Session signing key from env or ephemeral CSPRNG fallback (never hardcoded)
const SESSION_SECRET: Buffer = process.env.FAPTOOL_SESSION_SECRET
  ? crypto.createHash('sha256').update(process.env.FAPTOOL_SESSION_SECRET).digest()
  : crypto.randomBytes(32);

export function hashAccessPin(pin: string): string {
  const clean = String(pin || '').trim();
  if (clean.length < 4 || clean.length > 64) {
    throw new Error('存取密碼長度需介於 4 到 64 字元之間');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(clean, salt, 32).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyAccessPin(pin: string, storedHash: string): boolean {
  const clean = String(pin || '').trim();
  if (!clean) return false;

  // Environment variable passcode overrides saved hash when configured
  const envPin = (process.env.FAPTOOL_ACCESS_PIN || '').trim();
  if (envPin) {
    const a = Buffer.from(clean, 'utf8');
    const b = Buffer.from(envPin, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  if (!storedHash || !storedHash.startsWith('scrypt$')) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3) return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derived = crypto.scryptSync(clean, salt, 32);
    const expected = Buffer.from(expectedHex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function isPinLockActive(storedHash: string): boolean {
  return Boolean((process.env.FAPTOOL_ACCESS_PIN || '').trim() || (storedHash && storedHash.startsWith('scrypt$')));
}

export function createSessionToken(pinFingerprint: string): string {
  const exp = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SEC;
  const fp = crypto.createHash('sha256').update(pinFingerprint || 'pin').digest('hex').slice(0, 16);
  const payload = `${exp}.${fp}`;
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySessionToken(token: string, pinFingerprint: string): boolean {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [expStr, fp, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expectedFp = crypto.createHash('sha256').update(pinFingerprint || 'pin').digest('hex').slice(0, 16);
  if (fp !== expectedFp) return false;
  const payload = `${expStr}.${fp}`;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function getPinFingerprint(storedHash: string): string {
  const envPin = (process.env.FAPTOOL_ACCESS_PIN || '').trim();
  return envPin ? `env:${envPin}` : storedHash;
}

export function setSessionCookie(res: Response, token: string): void {
  // Emit HttpOnly; Secure; SameSite=None; Partitioned directly so it works cleanly inside HTTPS tunnels & iframes
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${SESSION_MAX_AGE_SEC}`,
    'HttpOnly',
    'Secure',
    'SameSite=None',
    'Partitioned',
  ];
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res: Response): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'HttpOnly',
    'Secure',
    'SameSite=None',
    'Partitioned',
  ];
  res.setHeader('Set-Cookie', parts.join('; '));
}

/**
 * Verifies same-origin or explicit X-Requested-With header on cookie-authenticated mutating requests.
 */
export function verifySameOriginMutation(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  if (req.headers['x-requested-with'] === 'FapTool') return true;
  const origin = req.headers.origin;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  if (!origin) return true; // Non-browser / direct same-origin form post
  try {
    const u = new URL(origin);
    return u.host.toLowerCase() === host;
  } catch {
    return false;
  }
}

export function isRequestAuthenticated(req: Request, storedHash: string): boolean {
  if (!isPinLockActive(storedHash)) return true;
  const cookies = parseCookieHeader(req.headers.cookie);
  const token = cookies[SESSION_COOKIE_NAME] || '';
  return verifySessionToken(token, getPinFingerprint(storedHash));
}

/**
 * Validates and normalizes a user-configured remote HTTPS URL (e.g., Cloudflare Tunnel or Tailscale Serve).
 */
export function normalizeRemoteHttpsUrl(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('無效的 HTTPS 網址格式，請輸入完整網址（例如 https://your-tunnel.trycloudflare.com）');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('外網連線網址必須使用 https:// 加密協定');
  }
  const cleanPath = parsed.pathname.replace(/\/lan\/?$/i, '').replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

export async function generateQrSvg(url: string): Promise<string> {
  if (!url) return '';
  return QRCode.toString(url, {
    type: 'svg',
    margin: 2,
    width: 220,
    color: {
      dark: '#0b0d12',
      light: '#ffffff',
    },
  });
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderPinUnlockHtml(nextPath: string): string {
  const safeNext = nextPath && nextPath.startsWith('/') && !nextPath.startsWith('//') ? nextPath : '/lan/';
  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#0b0d12" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />
  <title>解鎖私密書庫 · FapTool</title>
  <style>
    :root { --bg: #0b0d12; --surface: #131720; --border: #232938; --text: #f3f4f6; --muted: #8b94a7; --accent: #e11d48; --accent-hover: #f43f5e; }
    * { box-sizing: border-box; }
    html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--text); font-family: "Plus Jakarta Sans", "Noto Sans TC", system-ui, sans-serif; }
    body { display: flex; align-items: center; justify-content: center; padding: 24px 16px; }
    .card { width: 100%; max-width: 380px; background: var(--surface); border: 1px solid var(--border); border-radius: 16px; padding: 28px 22px; }
    h1 { margin: 0 0 8px; font-size: 20px; font-weight: 700; letter-spacing: -0.02em; }
    p { margin: 0 0 20px; font-size: 13px; color: var(--muted); line-height: 1.6; }
    label { display: block; font-size: 12px; font-weight: 600; color: var(--muted); margin-bottom: 6px; }
    input { width: 100%; min-height: 48px; padding: 10px 14px; border-radius: 10px; border: 1px solid var(--border); background: #0d1017; color: var(--text); font-size: 16px; letter-spacing: 0.14em; }
    input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
    button { width: 100%; min-height: 48px; margin-top: 14px; border: none; border-radius: 10px; background: var(--accent); color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; }
    button:hover { background: var(--accent-hover); }
    .err { margin-top: 12px; font-size: 13px; color: #fca5a5; min-height: 20px; }
  </style>
</head>
<body>
  <form class="card" id="unlock-form">
    <h1>FapTool 私密書庫</h1>
    <p>此連線已啟用安全密碼鎖，請輸入存取 PIN 碼以繼續。電腦端不會顯示任何遊戲畫面。</p>
    <label for="pin-input">存取密碼 / PIN 碼</label>
    <input id="pin-input" type="password" inputmode="text" autocomplete="current-password" placeholder="請輸入 PIN 碼" required autofocus />
    <button type="submit" id="unlock-btn">驗證並進入</button>
    <div class="err" id="err-msg" role="alert"></div>
  </form>
  <script>
    const nextUrl = ${JSON.stringify(escapeHtml(safeNext))};
    document.getElementById("unlock-form").addEventListener("submit", async function(e) {
      e.preventDefault();
      const btn = document.getElementById("unlock-btn");
      const err = document.getElementById("err-msg");
      const pin = document.getElementById("pin-input").value;
      err.textContent = "";
      btn.disabled = true;
      try {
        const res = await fetch("/api/auth/login", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Requested-With": "FapTool" },
          body: JSON.stringify({ pin })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "密碼錯誤");
        window.location.replace(nextUrl);
      } catch (ex) {
        err.textContent = ex.message || "驗證失敗";
        btn.disabled = false;
      }
    });
  </script>
</body>
</html>`;
}
