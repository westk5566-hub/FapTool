/**
 * Remote HTTPS access security:
 * - Persistent server-verified trusted device cookies (v2.<deviceId>.<secret>, 1-year HttpOnly)
 * - Scrypt PIN passcode hashing & timing-safe verification
 * - Same-origin / X-Requested-With CSRF protection
 * - URL validation for Scheme A (LAN HTTPS) & Scheme B (Private HTTPS Tunnel)
 * - Local SVG QR code generation
 * - Dual-mode Unlock UI (6-digit single-use Pair Code + PIN Passcode + Custom Device Name)
 */

import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import QRCode from 'qrcode';
import type { DeviceRegistry, TrustedDeviceRecord } from './deviceRegistry';

export const SESSION_COOKIE_NAME = 'faptool_sid';
const SESSION_MAX_AGE_SEC = 60 * 60 * 24 * 365; // 365 days — verified devices stay trusted until manually revoked

// Session signing key from env or ephemeral CSPRNG fallback (for legacy v1 tokens)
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

export function isAccessGateActive(opts: {
  access_pin_hash?: string;
  strict_device_lock?: boolean;
}): boolean {
  return Boolean(opts.strict_device_lock || isPinLockActive(opts.access_pin_hash || ''));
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
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

export function getPinFingerprint(storedHash: string): string {
  const envPin = (process.env.FAPTOOL_ACCESS_PIN || '').trim();
  return envPin ? `env:${envPin}` : storedHash;
}

export function isSecureRequest(req?: Request): boolean {
  if (!req) return true;
  if (req.secure) return true;
  const xfProto = String(req.headers?.['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (xfProto === 'https') return true;
  const origin = String(req.headers?.origin || '').trim().toLowerCase();
  if (origin.startsWith('https://')) return true;
  return false;
}

const LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

/**
 * Strictly detects a direct local PC browser request (127.0.0.1 / localhost).
 * Returns false for ANY proxied / Cloudflare Tunnel / LAN request so external
 * visitors can NEVER bypass device verification.
 */
export function isDirectLocalHostRequest(req?: Request): boolean {
  if (!req) return false;
  const headers = req.headers || {};
  const proxyHeaders = [
    'cf-connecting-ip',
    'cf-ray',
    'cf-visitor',
    'x-forwarded-for',
    'x-forwarded-host',
    'x-forwarded-proto',
    'x-real-ip',
    'true-client-ip',
    'forwarded',
    'via',
  ];
  for (const h of proxyHeaders) {
    if (headers[h]) return false;
  }
  const host = String(headers.host || '').trim();
  if (!LOOPBACK_HOST_RE.test(host)) return false;
  const rawAddr = String(req.socket?.remoteAddress || req.ip || '').trim();
  return rawAddr === '127.0.0.1' || rawAddr === '::1' || rawAddr === '::ffff:127.0.0.1';
}

const AI_STUDIO_PREVIEW_HOST_RE = /^ais-(?:dev|pre)-[a-z0-9-]+\.[a-z0-9-]+\.run\.app$/i;

/**
 * Extracts a verified AI Studio cloud preview hostname from `APP_URL` ONLY when
 * running in workspace dev mode. Always returns empty string on real local PCs
 * (Windows EXE, Portable ZIP, or local Node runs), guaranteeing host-spoofing
 * can never bypass remote lockdown on a user's computer.
 */
export function resolveAiStudioPreviewHost(
  runtimeMode: string,
  appUrl: string | undefined,
): string {
  if (runtimeMode !== 'workspace' || !appUrl) return '';
  try {
    const u = new URL(appUrl.trim());
    const hostname = u.hostname.toLowerCase();
    if (u.protocol === 'https:' && AI_STUDIO_PREVIEW_HOST_RE.test(hostname)) {
      return hostname;
    }
  } catch {
    // ignore invalid URL
  }
  return '';
}

/**
 * Determines whether a request comes from the trusted local host computer (admin).
 * On a user's real computer, ONLY `isDirectLocalHostRequest(req)` returns true.
 */
export function isLocalAdminRequest(
  req?: Request,
  opts?: { aiStudioPreviewHost?: string },
): boolean {
  if (!req) return false;
  if (isDirectLocalHostRequest(req)) return true;

  const expectedPreview = String(opts?.aiStudioPreviewHost || '').trim().toLowerCase();
  if (!expectedPreview || !AI_STUDIO_PREVIEW_HOST_RE.test(expectedPreview)) {
    return false;
  }
  const headers = req.headers || {};
  // Never trust Cloudflare Tunnel or third-party proxy chains even in workspace mode
  if (headers['cf-connecting-ip'] || headers['cf-ray'] || headers['cf-visitor']) {
    return false;
  }
  const reqHostRaw = String(headers['x-forwarded-host'] || headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  const reqHostname = reqHostRaw.replace(/:\d+$/, '');
  return reqHostname === expectedPreview;
}

const REMOTE_SAFE_NEXT_RE = /^\/(?:lan\/?|play\/[A-Za-z0-9_-]+\/?)$/;

/**
 * Sanitizes post-login / post-pair `next` redirect targets.
 * Remote clients are strictly confined to `/lan/` or `/play/<id>/` and can never
 * redirect into `/` (Workbench) or any external/arbitrary route.
 */
export function sanitizeRemoteNextPath(rawNext: string, isRemote: boolean): string {
  const trimmed = String(rawNext || '').trim();
  if (!trimmed || !trimmed.startsWith('/') || trimmed.startsWith('//') || /[\r\n\\]/.test(trimmed)) {
    return '/lan/';
  }
  if (isRemote) {
    return REMOTE_SAFE_NEXT_RE.test(trimmed) ? trimmed : '/lan/';
  }
  return trimmed;
}

export type RemoteAccessDecision = 'allow' | 'redirect_portal' | 'deny_json';

const REMOTE_GET_ALLOW_PATTERNS: RegExp[] = [
  /^\/manifest\.webmanifest$/,
  /^\/sw\.js$/,
  /^\/icons\/[a-z0-9._-]+$/,
  /^\/api\/connect\/ping$/,
  /^\/api\/auth\/status$/,
  /^\/unlock$/,
  /^\/pair$/,
  /^\/lan$/,
  /^\/play\/[a-z0-9_-]+$/,
  /^\/game\/[a-z0-9_-]+(?:\/.*)?$/,
  /^\/cover\/[a-z0-9_-]+$/,
  /^\/api\/saves\/[a-z0-9_-]+$/,
  /^\/api\/saves\/[a-z0-9_-]+\/bundle$/,
  /^\/api\/saves\/[a-z0-9_-]+\/[a-z0-9._-]+$/,
  /^\/api\/remote_play\/[a-z0-9_-]+\/status$/,
  /^\/api\/remote_play\/[a-z0-9_-]+\/frame$/,
  /^\/api\/remote_play\/[a-z0-9_-]+\/stream$/,
  /^\/api\/remote_play\/[a-z0-9_-]+\/novel_pdf$/,
];

const REMOTE_POST_ALLOW_PATTERNS: RegExp[] = [
  /^\/api\/auth\/login$/,
  /^\/api\/auth\/logout$/,
  /^\/api\/devices\/pair_redeem$/,
  /^\/api\/devices\/pair_redeem_qr$/,
  /^\/api\/saves\/[a-z0-9_-]+\/backup$/,
  /^\/api\/remote_play\/[a-z0-9_-]+\/start$/,
  /^\/api\/remote_play\/[a-z0-9_-]+\/stop$/,
  /^\/api\/remote_play\/[a-z0-9_-]+\/input$/,
  /^\/api\/remote_play\/[a-z0-9_-]+\/quality$/,
  /^\/api\/remote_play\/[a-z0-9_-]+\/focus$/,
  /^\/api\/remote_play\/[a-z0-9_-]+\/leave$/,
  /^\/api\/remote_play\/[a-z0-9_-]+\/settings$/,
  /^\/api\/games\/[a-z0-9_-]+\/incidents$/,
];

const REMOTE_SAVE_MUTATE_RE = /^\/api\/saves\/[a-z0-9_-]+\/[a-z0-9._-]+$/;

/**
 * Strict default-deny firewall classifier for remote connections.
 * Remote clients may ONLY authenticate, browse the read-only game portal (/lan/),
 * stream browser-playable games (/play/:gid/, /game/:gid/*, /cover/:gid), sync saves
 * (/api/saves/:gid*), and load PWA icons/manifest.
 * Every other page redirects to `/lan/`; every other API or mutation gets HTTP 403.
 */
export function classifyRemotePlayOnlyRequest(
  rawMethod: string,
  rawPath: string,
): RemoteAccessDecision {
  const method = String(rawMethod || 'GET').toUpperCase();
  const pathOnly = String(rawPath || '/').split('?')[0];

  // Decode percent-encoding safely so encoded traversal/bypass tricks (e.g. /%61pi/config) cannot slip past
  let decoded = pathOnly;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    return 'deny_json';
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    return 'deny_json';
  }
  // Reject dot-segment traversal attempts on non-game paths (and game paths also enforce path.resolve confinement)
  const segments = decoded.split('/');
  if (segments.some((seg) => seg === '..')) {
    return 'deny_json';
  }

  let normalized = decoded.replace(/\/{2,}/g, '/');
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  const lower = normalized.toLowerCase();

  if (method === 'GET' || method === 'HEAD') {
    if (REMOTE_GET_ALLOW_PATTERNS.some((re) => re.test(lower))) {
      return 'allow';
    }
    if (lower === '/api' || lower.startsWith('/api/')) {
      return 'deny_json';
    }
    return 'redirect_portal';
  }

  if (method === 'POST') {
    if (REMOTE_POST_ALLOW_PATTERNS.some((re) => re.test(lower))) {
      return 'allow';
    }
    return 'deny_json';
  }

  if (method === 'PUT' || method === 'DELETE') {
    if (REMOTE_SAVE_MUTATE_RE.test(lower)) {
      return 'allow';
    }
    return 'deny_json';
  }

  return 'deny_json';
}

const SENSITIVE_GAME_INTERNAL_SEGMENTS = new Set([
  'translations_cache.json',
  'faptool_profile.json',
  'glossary.txt',
  'data_backup',
  'www_backup',
  'faptool_adv_backup',
  'faptool_wolf_backup',
  'faptool_免轉區啟動.bat',
  '.env',
]);

/**
 * Blocks remote or web downloads of FapTool internal caches, profiles, backups,
 * or Windows locale helper configs that may reside inside an RPG Maker MZ game root.
 */
export function isSensitiveGameInternalPath(relPath: string): boolean {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean) return false;
  const parts = clean.split('/').map((p) => p.toLowerCase());
  for (const part of parts) {
    if (SENSITIVE_GAME_INTERNAL_SEGMENTS.has(part)) return true;
    if (part.endsWith('.le.config') || part.endsWith('.sqlite') || part.endsWith('.sqlite3')) {
      return true;
    }
  }
  return false;
}

function isCrossSiteFrameRequest(req?: Request): boolean {
  if (!req) return false;
  const sfs = String(req.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
  const sfd = String(req.headers?.['sec-fetch-dest'] || '').trim().toLowerCase();
  return sfs === 'cross-site' || (sfd === 'iframe' && sfs !== 'same-origin');
}

export function setSessionCookie(res: Response, token: string, req?: Request): void {
  const secure = isSecureRequest(req);
  const crossSite = isCrossSiteFrameRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    `Max-Age=${SESSION_MAX_AGE_SEC}`,
    'HttpOnly',
  ];
  if (secure) {
    if (crossSite) {
      // Embedded cross-site iframe preview requires SameSite=None; Partitioned
      parts.push('Secure', 'SameSite=None', 'Partitioned');
    } else {
      // First-party HTTPS (Cloudflare Tunnel, Tailscale, PWA standalone, iOS Safari, Android Chrome)
      // works most reliably with Secure; SameSite=Lax (never dropped on redirects or PWA launches)
      parts.push('Secure', 'SameSite=Lax');
    }
  } else {
    // Plain HTTP (e.g. http://192.168.x.x:3000 or http://127.0.0.1:3000) requires SameSite=Lax without Secure
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res: Response, req?: Request): void {
  const secure = isSecureRequest(req);
  const crossSite = isCrossSiteFrameRequest(req);
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'Max-Age=0',
    'HttpOnly',
  ];
  if (secure) {
    if (crossSite) {
      parts.push('Secure', 'SameSite=None', 'Partitioned');
    } else {
      parts.push('Secure', 'SameSite=Lax');
    }
  } else {
    parts.push('SameSite=Lax');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

function normalizeHostPort(rawHost: string, isHttps: boolean): string {
  const clean = String(rawHost || '').trim().toLowerCase();
  if (!clean) return '';
  if (isHttps && clean.endsWith(':443')) return clean.slice(0, -4);
  if (!isHttps && clean.endsWith(':80')) return clean.slice(0, -3);
  return clean;
}

/**
 * Verifies same-origin or explicit X-Requested-With header on cookie-authenticated mutating requests.
 * Normalizes default :80 / :443 ports so reverse proxies (Cloudflare/Tailscale/Nginx) never cause false 403s.
 */
export function verifySameOriginMutation(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  if (req.headers['x-requested-with'] === 'FapTool') return true;
  const origin = req.headers.origin;
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  if (!origin) return true; // Non-browser / direct same-origin request
  try {
    const u = new URL(origin);
    const isHttps = u.protocol === 'https:';
    const originHost = normalizeHostPort(u.host, isHttps);
    const reqHost = normalizeHostPort(rawHost, isHttps);
    return Boolean(originHost && reqHost && originHost === reqHost);
  } catch {
    return false;
  }
}

export function resolveAuthenticatedDevice(
  req: Request,
  registry: DeviceRegistry,
  instanceId: string,
): TrustedDeviceRecord | null {
  const cookies = parseCookieHeader(req.headers.cookie);
  const token = cookies[SESSION_COOKIE_NAME] || '';
  if (!token) return null;
  const ip = String(req.ip || req.socket.remoteAddress || '');
  return registry.verifyDeviceToken(token, instanceId, ip);
}

export function isRequestAuthenticated(
  req: Request,
  storedHash: string,
  opts?: {
    registry?: DeviceRegistry;
    instanceId?: string;
    strictDeviceLock?: boolean;
  },
): boolean {
  const gateActive = isAccessGateActive({
    access_pin_hash: storedHash,
    strict_device_lock: opts?.strictDeviceLock,
  });
  if (!gateActive) return true;

  const cookies = parseCookieHeader(req.headers.cookie);
  const token = cookies[SESSION_COOKIE_NAME] || '';
  if (!token) return false;

  // Primary v2 server-side trusted device check (revocable & persistent across restarts)
  if (opts?.registry && opts?.instanceId && token.startsWith('v2.')) {
    const ip = String(req.ip || req.socket.remoteAddress || '');
    return Boolean(opts.registry.verifyDeviceToken(token, opts.instanceId, ip));
  }

  // Legacy v1 stateless token fallback only when PIN is active and strict_device_lock is off
  if (!opts?.strictDeviceLock && isPinLockActive(storedHash)) {
    return verifySessionToken(token, getPinFingerprint(storedHash));
  }
  return false;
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

export interface UnlockPageOptions {
  pinEnabled?: boolean;
  strictDeviceLock?: boolean;
  isDirectLocalHost?: boolean;
  errorMsg?: string;
}

export function renderPinUnlockHtml(nextPath: string, opts: UnlockPageOptions = {}): string {
  const isDirectLocalHost = Boolean(opts.isDirectLocalHost);
  const safeNext = sanitizeRemoteNextPath(nextPath, !isDirectLocalHost);
  const pinEnabled = opts.pinEnabled !== false;
  const defaultTab = pinEnabled ? 'pin' : 'pair';
  const initialErr = opts.errorMsg ? escapeHtml(opts.errorMsg) : '';

  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#0b0d12" />
  <meta name="referrer" content="no-referrer" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />
  <title>裝置驗證 · FapTool</title>
  <style>
    :root { --bg: #0b0d12; --surface: #131720; --border: #232938; --border-strong: #323b50; --text: #f3f4f6; --muted: #8b94a7; --accent: #e11d48; --accent-hover: #f43f5e; }
    * { box-sizing: border-box; }
    html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--text); font-family: "Plus Jakarta Sans", "Noto Sans TC", system-ui, sans-serif; }
    body { display: flex; align-items: center; justify-content: center; padding: 24px 16px; }
    .card { width: 100%; max-width: 400px; background: var(--surface); border: 1px solid var(--border); border-radius: 16px; padding: 26px 22px; }
    h1 { margin: 0 0 8px; font-size: 20px; font-weight: 700; letter-spacing: -0.02em; }
    p { margin: 0 0 18px; font-size: 13px; color: var(--muted); line-height: 1.6; }
    .tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-bottom: 16px; background: #0d1017; padding: 4px; border-radius: 10px; border: 1px solid var(--border); }
    .tab-btn { min-height: 38px; border: none; border-radius: 7px; background: transparent; color: var(--muted); font-size: 13px; font-weight: 600; cursor: pointer; }
    .tab-btn.active { background: #1e2433; color: var(--text); }
    .field { margin-bottom: 12px; }
    label { display: block; font-size: 12px; font-weight: 600; color: var(--muted); margin-bottom: 6px; }
    input { width: 100%; min-height: 46px; padding: 10px 14px; border-radius: 10px; border: 1px solid var(--border); background: #0d1017; color: var(--text); font-size: 16px; }
    input.code-inp { letter-spacing: 0.18em; font-weight: 600; text-align: center; }
    input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
    button.submit-btn { width: 100%; min-height: 48px; margin-top: 6px; border: none; border-radius: 10px; background: var(--accent); color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; }
    button.submit-btn:hover { background: var(--accent-hover); }
    button.submit-btn:disabled { opacity: 0.6; cursor: not-allowed; }
    .secondary-actions { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
    button.back-btn { width: 100%; min-height: 42px; border-radius: 10px; border: 1px solid var(--border-strong); background: #181e2c; color: var(--text); font-size: 13.5px; font-weight: 600; cursor: pointer; font-family: inherit; transition: background-color 140ms ease, border-color 140ms ease; }
    button.back-btn:hover { background: #222a3d; border-color: #46516b; }
    button.back-btn.local-btn { border-color: rgba(52, 211, 153, 0.45); background: rgba(16, 185, 129, 0.12); color: #6ee7b7; }
    button.back-btn.local-btn:hover { background: rgba(16, 185, 129, 0.22); }
    button.back-btn:disabled { opacity: 0.6; cursor: not-allowed; }
    .err { margin-top: 12px; font-size: 13px; color: #fca5a5; min-height: 20px; line-height: 1.5; }
    .hint { margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--border); font-size: 12px; color: var(--muted); line-height: 1.55; }
    .pane { display: none; }
    .pane.active { display: block; }
  </style>
</head>
<body>
  <div class="card">
    <h1>FapTool 私密裝置驗證</h1>
    <p>此主機已開啟裝置白名單保護，防止陌生裝置誤連。通過驗證後本機會自動記住，之後免再重複驗證。</p>

    ${pinEnabled ? `
    <div class="tabs" role="tablist">
      <button type="button" class="tab-btn ${defaultTab === 'pair' ? 'active' : ''}" data-mode="pair">6 位數配對碼</button>
      <button type="button" class="tab-btn ${defaultTab === 'pin' ? 'active' : ''}" data-mode="pin">私密 PIN 碼</button>
    </div>` : ''}

    <form id="unlock-form">
      <div class="pane ${defaultTab === 'pair' ? 'active' : ''}" id="pane-pair">
        <div class="field">
          <label for="pair-code">輸入主機顯示的 6 位數單次配對碼</label>
          <input id="pair-code" class="code-inp" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="例如 482-915" maxlength="10" />
        </div>
      </div>

      ${pinEnabled ? `
      <div class="pane ${defaultTab === 'pin' ? 'active' : ''}" id="pane-pin">
        <div class="field">
          <label for="pin-input">存取密碼 / PIN 碼</label>
          <input id="pin-input" type="password" inputmode="text" autocomplete="current-password" placeholder="請輸入私密 PIN 碼" />
        </div>
      </div>` : ''}

      <div class="field">
        <label for="device-name">裝置別名（選填，方便在書庫管理）</label>
        <input id="device-name" type="text" maxlength="48" placeholder="留空將自動偵測系統與瀏覽器" />
      </div>

      <button type="submit" class="submit-btn" id="unlock-btn">驗證並信任此裝置</button>

      <div class="secondary-actions">
        ${isDirectLocalHost ? `<button type="button" class="back-btn local-btn" id="btn-local-return">← 返回本機工作台（本機主機免輸入）</button>` : ''}
        <button type="button" class="back-btn" id="btn-unlock-back">← 返回上一頁</button>
      </div>

      <div class="err" id="err-msg" role="alert">${initialErr}</div>
    </form>

    <div class="hint">
      小提示：您也可以直接在主機「遠端連線」視窗掃描一次性配對 QR Code，一秒完成免打字驗證；隨時可在「遊戲書庫 → 已驗證裝置」中移除任意機器。
    </div>
  </div>
  <script>
    (function () {
      var nextUrl = ${JSON.stringify(safeNext)};
      var currentMode = ${JSON.stringify(defaultTab)};
      var tabs = document.querySelectorAll(".tab-btn");
      var panePair = document.getElementById("pane-pair");
      var panePin = document.getElementById("pane-pin");
      var errEl = document.getElementById("err-msg");

      function setMode(m) {
        currentMode = m;
        tabs.forEach(function (b) { b.classList.toggle("active", b.getAttribute("data-mode") === m); });
        if (panePair) panePair.classList.toggle("active", m === "pair");
        if (panePin) panePin.classList.toggle("active", m === "pin");
        if (errEl) errEl.textContent = "";
        var focusTarget = m === "pair" ? document.getElementById("pair-code") : document.getElementById("pin-input");
        if (focusTarget) focusTarget.focus();
      }

      tabs.forEach(function (b) {
        b.addEventListener("click", function () { setMode(b.getAttribute("data-mode") || "pair"); });
      });

      var localReturnBtn = document.getElementById("btn-local-return");
      if (localReturnBtn) {
        localReturnBtn.addEventListener("click", async function () {
          localReturnBtn.disabled = true;
          errEl.textContent = "";
          try {
            var res = await fetch("/api/auth/local_recover", {
              method: "POST",
              credentials: "same-origin",
              headers: { "Content-Type": "application/json", "X-Requested-With": "FapTool" },
              body: JSON.stringify({})
            });
            var data = await res.json().catch(function () { return {}; });
            if (!res.ok) throw new Error(data.error || "無法直接返回，請重新驗證");
            window.location.replace(data.redirect || "/");
          } catch (ex) {
            errEl.textContent = ex.message || "返回失敗";
            localReturnBtn.disabled = false;
          }
        });
      }

      var backBtn = document.getElementById("btn-unlock-back");
      if (backBtn) {
        backBtn.addEventListener("click", function () {
          if (window.history.length > 1) {
            window.history.back();
          } else {
            window.location.assign(${JSON.stringify(isDirectLocalHost ? '/' : '/lan/')});
          }
        });
      }

      document.getElementById("unlock-form").addEventListener("submit", async function (e) {
        e.preventDefault();
        var btn = document.getElementById("unlock-btn");
        var devName = (document.getElementById("device-name").value || "").trim();
        errEl.textContent = "";
        btn.disabled = true;
        try {
          var endpoint = currentMode === "pair" ? "/api/devices/pair_redeem" : "/api/auth/login";
          var payload = currentMode === "pair"
            ? { code: (document.getElementById("pair-code").value || "").trim(), device_name: devName }
            : { pin: (document.getElementById("pin-input").value || ""), device_name: devName };
          var res = await fetch(endpoint, {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json", "X-Requested-With": "FapTool" },
            body: JSON.stringify(payload)
          });
          var data = await res.json().catch(function () { return {}; });
          if (!res.ok) throw new Error(data.error || "驗證失敗，請重新確認");
          window.location.replace(nextUrl);
        } catch (ex) {
          errEl.textContent = ex.message || "驗證失敗";
          btn.disabled = false;
        }
      });
    })();
  </script>
</body>
</html>`;
}

/**
 * Interactive QR pairing confirmation page rendered on `GET /pair?code=...`.
 *
 * CRITICAL RELIABILITY DESIGN:
 * - `GET /pair` NEVER consumes the single-use QR token directly, so iOS Camera /
 *   Android Lens / LINE / Chrome link-preview prefetches CANNOT burn the token
 *   before the user opens the browser.
 * - Real browser JS immediately redeems the token via `POST /api/devices/pair_redeem_qr`,
 *   verifies that the HttpOnly cookie actually persisted, and enters `/lan/` or `/play/:gid/`.
 */
export function renderPairConfirmHtml(
  code: string,
  nextPath: string,
  opts: { valid: boolean; label?: string; isRemote?: boolean } = { valid: true },
): string {
  const safeNext = sanitizeRemoteNextPath(nextPath, opts.isRemote !== false);
  const valid = Boolean(opts.valid);
  const labelHtml = opts.label ? `（${escapeHtml(opts.label)}）` : '';

  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#0b0d12" />
  <meta name="referrer" content="no-referrer" />
  <title>正在綁定裝置 · FapTool</title>
  <style>
    :root { --bg: #0b0d12; --surface: #131720; --border: #232938; --text: #f3f4f6; --muted: #8b94a7; --accent: #e11d48; --ok: #34d399; }
    * { box-sizing: border-box; }
    html, body { margin: 0; min-height: 100%; background: var(--bg); color: var(--text); font-family: "Plus Jakarta Sans", "Noto Sans TC", system-ui, sans-serif; }
    body { display: flex; align-items: center; justify-content: center; padding: 24px 16px; }
    .card { width: 100%; max-width: 400px; background: var(--surface); border: 1px solid var(--border); border-radius: 16px; padding: 26px 22px; text-align: center; }
    h1 { margin: 0 0 10px; font-size: 20px; font-weight: 700; }
    p { margin: 0 0 18px; font-size: 13.5px; color: var(--muted); line-height: 1.6; }
    .status { font-size: 14px; font-weight: 600; color: var(--ok); margin-bottom: 16px; min-height: 22px; }
    .status.err { color: #fca5a5; }
    button, a.btn { display: inline-flex; align-items: center; justify-content: center; width: 100%; min-height: 46px; border: none; border-radius: 10px; background: var(--accent); color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; text-decoration: none; font-family: inherit; }
    button:disabled { opacity: 0.6; cursor: not-allowed; }
    a.sub { display: inline-block; margin-top: 14px; color: var(--muted); font-size: 13px; text-decoration: underline; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${valid ? `FapTool 裝置配對${labelHtml}` : '配對連結已過期或已使用'}</h1>
    <p id="pair-desc">${
      valid
        ? '正在自動完成本機安全綁定，綁定後即可進入遊戲書庫並自動同步電腦存檔。'
        : '此一次性 QR 配對連結已超過 5 分鐘或已被使用過。請回到電腦端重新點「顯示 QR Code 配對」，或改用 6 位數配對碼驗證。'
    }</p>
    <div class="status ${valid ? '' : 'err'}" id="pair-status">${valid ? '正在驗證配對憑證...' : '連結無效'}</div>
    ${
      valid
        ? '<button type="button" id="btn-pair-go">立即綁定並進入遊戲書庫</button>'
        : `<a class="btn" href="/unlock?next=${encodeURIComponent(safeNext)}">改用 6 位數配對碼 / PIN 驗證</a>`
    }
    <a class="sub" href="/unlock?next=${encodeURIComponent(safeNext)}">手動輸入 6 位數配對碼</a>
  </div>
  ${
    valid
      ? `<script>
    (function () {
      var code = ${JSON.stringify(code)};
      var nextUrl = ${JSON.stringify(safeNext)};
      var statusEl = document.getElementById("pair-status");
      var btn = document.getElementById("btn-pair-go");
      var running = false;

      async function redeem() {
        if (running) return;
        running = true;
        if (btn) btn.disabled = true;
        if (statusEl) { statusEl.className = "status"; statusEl.textContent = "正在綁定此裝置..."; }
        try {
          var res = await fetch("/api/devices/pair_redeem_qr", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json", "X-Requested-With": "FapTool" },
            body: JSON.stringify({ code: code })
          });
          var data = await res.json().catch(function () { return {}; });
          if (!res.ok) throw new Error(data.error || "配對失敗，請在電腦端重新產生 QR Code");

          // Verify cookie persisted in this browser before navigating
          var chk = await fetch("/api/auth/status", { credentials: "same-origin", cache: "no-store" });
          var st = await chk.json().catch(function () { return {}; });
          if (st.gate_active && !st.authenticated) {
            throw new Error("此瀏覽器封鎖了 Cookie（請改用 Safari / Chrome 一般分頁開啟，勿使用封鎖 Cookie 的無痕或內建預覽）");
          }

          if (statusEl) { statusEl.className = "status"; statusEl.textContent = "綁定成功！正在進入遊戲書庫..."; }
          window.location.replace(nextUrl);
        } catch (ex) {
          running = false;
          if (statusEl) { statusEl.className = "status err"; statusEl.textContent = ex.message || "綁定失敗"; }
          if (btn) { btn.disabled = false; btn.textContent = "重試綁定"; }
        }
      }

      if (btn) btn.addEventListener("click", redeem);
      // Only auto-redeem when the page is actually visible (never in hidden prerender/link-preview tabs)
      if (document.visibilityState === "hidden") {
        document.addEventListener("visibilitychange", function onVis() {
          if (document.visibilityState !== "hidden") {
            document.removeEventListener("visibilitychange", onVis);
            redeem();
          }
        });
      } else {
        setTimeout(redeem, 120);
      }
    })();
  </script>`
      : ''
  }
</body>
</html>`;
}
