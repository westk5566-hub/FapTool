/**
 * Server-side Persistent Trusted Device Registry & Single-Use Pairing Token Manager.
 *
 * Security model:
 * - Each verified device gets a unique device_id + 256-bit random secret in an HttpOnly cookie.
 * - Only sha256(secret) is persisted in trusted_devices.json (never plaintext tokens).
 * - Revoking a device deletes its record immediately, rejecting its cookie on the very next request.
 * - Pairing tokens (both 256-bit QR/link tokens and 6-digit short codes) live strictly in RAM,
 *   expire automatically after 5 minutes, and are atomically single-use.
 * - Every host installation has its own instance_id so devices/sessions from one host can never
 *   contaminate or authenticate against another host.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type DeviceType = 'mobile' | 'tablet' | 'desktop';
export type AuthMethod = 'pair_qr' | 'pair_code' | 'pin' | 'owner_auto';

export interface TrustedDeviceRecord {
  id: string;
  name: string;
  device_type: DeviceType;
  os: string;
  browser: string;
  token_hash: string;
  instance_id: string;
  ip: string;
  auth_method: AuthMethod;
  created_at: string;
  last_seen_at: string;
}

export interface PublicDeviceInfo {
  id: string;
  name: string;
  device_type: DeviceType;
  os: string;
  browser: string;
  ip: string;
  auth_method: AuthMethod;
  created_at: string;
  last_seen_at: string;
  is_current: boolean;
}

export interface PairingTicket {
  qr_token: string;
  short_code: string; // e.g. "482-915"
  expires_at: number; // epoch ms
  ttl_seconds: number;
  label: string;
}

interface StoredRegistry {
  version: number;
  devices: TrustedDeviceRecord[];
}

interface ActivePairEntry {
  qrTokenHash: string;
  shortCodeHash: string;
  expiresAt: number;
  label: string;
}

const PAIR_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_ACTIVE_PAIR_TOKENS = 8;
const LAST_SEEN_FLUSH_INTERVAL_MS = 60 * 1000; // Throttle disk writes

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  try {
    const a = Buffer.from(aHex, 'hex');
    const b = Buffer.from(bHex, 'hex');
    if (a.length === 0 || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function sanitizeDeviceName(raw: string): string {
  const cleaned = String(raw || '')
    .replace(/[\r\n\t<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 48);
}

export function normalizeClientIp(rawIp: string | undefined): string {
  const ip = String(rawIp || '').split(',')[0].trim();
  if (!ip) return 'unknown';
  return ip.replace(/^::ffff:/i, '');
}

export function parseUserAgentInfo(uaRaw: string | undefined): {
  device_type: DeviceType;
  os: string;
  browser: string;
  default_name: string;
} {
  const ua = String(uaRaw || '');
  const low = ua.toLowerCase();

  let os = '未知系統';
  let device_type: DeviceType = 'desktop';

  if (/iphone/i.test(ua)) {
    os = 'iPhone (iOS)';
    device_type = 'mobile';
  } else if (/ipad/i.test(ua)) {
    os = 'iPad (iPadOS)';
    device_type = 'tablet';
  } else if (/android/i.test(ua)) {
    const isMobile = /mobile/i.test(ua);
    os = isMobile ? 'Android 手機' : 'Android 平板';
    device_type = isMobile ? 'mobile' : 'tablet';
  } else if (/windows/i.test(ua)) {
    os = 'Windows 電腦';
    device_type = 'desktop';
  } else if (/macintosh|mac os x/i.test(ua)) {
    os = 'macOS 電腦';
    device_type = 'desktop';
  } else if (/cros/i.test(ua)) {
    os = 'Chromebook';
    device_type = 'desktop';
  } else if (/linux/i.test(ua)) {
    os = 'Linux 電腦';
    device_type = 'desktop';
  }

  let browser = '瀏覽器';
  if (/edg\//i.test(ua) || /edga|edgios/i.test(ua)) {
    browser = 'Edge';
  } else if (/opr\/|opera/i.test(ua)) {
    browser = 'Opera';
  } else if (/firefox|fxios/i.test(ua)) {
    browser = 'Firefox';
  } else if (/crios|chrome|chromium/i.test(ua)) {
    browser = 'Chrome';
  } else if (/safari/i.test(ua) && !low.includes('chrome')) {
    browser = 'Safari';
  }

  return {
    device_type,
    os,
    browser,
    default_name: `${os} · ${browser}`,
  };
}

export class DeviceRegistry {
  private readonly filePath: string;
  private devices: TrustedDeviceRecord[] = [];
  private readonly activePairs: ActivePairEntry[] = [];
  private readonly lastSeenFlushed = new Map<string, number>();

  constructor(filePath: string) {
    this.filePath = filePath;
    this.load();
  }

  private load(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<StoredRegistry>;
        if (parsed && Array.isArray(parsed.devices)) {
          this.devices = parsed.devices.filter(
            (d): d is TrustedDeviceRecord =>
              Boolean(d && typeof d.id === 'string' && typeof d.token_hash === 'string' && d.token_hash.length === 64),
          );
          return;
        }
      }
    } catch {
      // Corrupted file falls back to clean registry
    }
    this.devices = [];
  }

  private save(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    const payload: StoredRegistry = { version: 1, devices: this.devices };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  private pruneExpiredPairs(): void {
    const now = Date.now();
    for (let i = this.activePairs.length - 1; i >= 0; i--) {
      if (this.activePairs[i].expiresAt <= now) {
        this.activePairs.splice(i, 1);
      }
    }
  }

  /**
   * Registers a newly verified device and returns its raw cookie token (`v2.<id>.<secret>`).
   * The raw secret is returned ONCE to be placed in an HttpOnly cookie and is NEVER persisted.
   */
  registerDevice(opts: {
    instanceId: string;
    userAgent?: string;
    ip?: string;
    customName?: string;
    authMethod: AuthMethod;
  }): { record: TrustedDeviceRecord; cookieToken: string } {
    const uaInfo = parseUserAgentInfo(opts.userAgent);
    const id = `dev_${crypto.randomBytes(6).toString('hex')}`;
    const secret = crypto.randomBytes(32).toString('base64url');
    const nowIso = new Date().toISOString();
    const cleanCustom = sanitizeDeviceName(opts.customName || '');

    const record: TrustedDeviceRecord = {
      id,
      name: cleanCustom || uaInfo.default_name,
      device_type: uaInfo.device_type,
      os: uaInfo.os,
      browser: uaInfo.browser,
      token_hash: sha256Hex(secret),
      instance_id: opts.instanceId,
      ip: normalizeClientIp(opts.ip),
      auth_method: opts.authMethod,
      created_at: nowIso,
      last_seen_at: nowIso,
    };

    this.devices.unshift(record);
    this.save();
    return {
      record,
      cookieToken: `v2.${id}.${secret}`,
    };
  }

  /**
   * Verifies a `v2.<deviceId>.<secret>` cookie token against the server-side registry and host instanceId.
   */
  verifyDeviceToken(
    cookieToken: string,
    instanceId: string,
    touchIp?: string,
  ): TrustedDeviceRecord | null {
    if (!cookieToken || typeof cookieToken !== 'string') return null;
    if (!cookieToken.startsWith('v2.')) return null;
    const parts = cookieToken.split('.');
    if (parts.length !== 3) return null;
    const [, devId, secret] = parts;
    if (!devId || !secret) return null;

    const rec = this.devices.find((d) => d.id === devId);
    if (!rec) return null;
    if (rec.instance_id !== instanceId) return null;

    const candidateHash = sha256Hex(secret);
    if (!timingSafeHexEqual(candidateHash, rec.token_hash)) return null;

    const now = Date.now();
    const lastFlushed = this.lastSeenFlushed.get(rec.id) || 0;
    if (now - lastFlushed >= LAST_SEEN_FLUSH_INTERVAL_MS) {
      rec.last_seen_at = new Date(now).toISOString();
      if (touchIp) rec.ip = normalizeClientIp(touchIp);
      this.lastSeenFlushed.set(rec.id, now);
      try {
        this.save();
      } catch {
        // Non-fatal touch error
      }
    }
    return rec;
  }

  listDevices(instanceId: string, currentDeviceId?: string | null): PublicDeviceInfo[] {
    return this.devices
      .filter((d) => d.instance_id === instanceId)
      .sort((a, b) => Date.parse(b.last_seen_at || b.created_at) - Date.parse(a.last_seen_at || a.created_at))
      .map((d) => ({
        id: d.id,
        name: d.name,
        device_type: d.device_type,
        os: d.os,
        browser: d.browser,
        ip: d.ip,
        auth_method: d.auth_method,
        created_at: d.created_at,
        last_seen_at: d.last_seen_at,
        is_current: Boolean(currentDeviceId && d.id === currentDeviceId),
      }));
  }

  countDevices(instanceId: string): number {
    return this.devices.filter((d) => d.instance_id === instanceId).length;
  }

  renameDevice(deviceId: string, instanceId: string, newName: string): PublicDeviceInfo | null {
    const clean = sanitizeDeviceName(newName);
    if (!clean) {
      throw new Error('裝置名稱不能為空');
    }
    const rec = this.devices.find((d) => d.id === deviceId && d.instance_id === instanceId);
    if (!rec) return null;
    rec.name = clean;
    this.save();
    return {
      id: rec.id,
      name: rec.name,
      device_type: rec.device_type,
      os: rec.os,
      browser: rec.browser,
      ip: rec.ip,
      auth_method: rec.auth_method,
      created_at: rec.created_at,
      last_seen_at: rec.last_seen_at,
      is_current: false,
    };
  }

  revokeDevice(deviceId: string, instanceId: string): boolean {
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => !(d.id === deviceId && d.instance_id === instanceId));
    if (this.devices.length !== before) {
      this.lastSeenFlushed.delete(deviceId);
      this.save();
      return true;
    }
    return false;
  }

  revokeOtherDevices(keepDeviceId: string | null, instanceId: string): number {
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => {
      if (d.instance_id !== instanceId) return true;
      return Boolean(keepDeviceId && d.id === keepDeviceId);
    });
    const removed = before - this.devices.length;
    if (removed > 0) {
      this.save();
    }
    return removed;
  }

  /**
   * Generates a single-use, 5-minute TTL pairing ticket (both 256-bit QR token & 6-digit code).
   */
  issuePairingTicket(label = ''): PairingTicket {
    this.pruneExpiredPairs();
    while (this.activePairs.length >= MAX_ACTIVE_PAIR_TOKENS) {
      this.activePairs.shift();
    }
    const qrToken = crypto.randomBytes(24).toString('base64url');
    const digits = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    const shortCode = `${digits.slice(0, 3)}-${digits.slice(3)}`;
    const expiresAt = Date.now() + PAIR_TTL_MS;

    this.activePairs.push({
      qrTokenHash: sha256Hex(qrToken),
      shortCodeHash: sha256Hex(digits),
      expiresAt,
      label: sanitizeDeviceName(label),
    });

    return {
      qr_token: qrToken,
      short_code: shortCode,
      expires_at: expiresAt,
      ttl_seconds: Math.round(PAIR_TTL_MS / 1000),
      label: sanitizeDeviceName(label),
    };
  }

  /**
   * Read-only validity check for a QR pairing token WITHOUT consuming it.
   * Prevents iOS Camera / Android Lens / chat app link-preview prefetches from
   * burning the single-use token before the user's actual browser opens.
   */
  peekQrPairToken(rawToken: string): { ok: true; label: string; expiresAt: number } | null {
    this.pruneExpiredPairs();
    const token = String(rawToken || '').trim();
    if (!token || token.length < 16) return null;
    const candidate = sha256Hex(token);
    for (let i = 0; i < this.activePairs.length; i++) {
      if (timingSafeHexEqual(candidate, this.activePairs[i].qrTokenHash)) {
        const entry = this.activePairs[i];
        return { ok: true, label: entry.label, expiresAt: entry.expiresAt };
      }
    }
    return null;
  }

  /**
   * Atomically consumes a single-use QR pairing token. Returns label if valid, null otherwise.
   */
  consumeQrPairToken(rawToken: string): { ok: true; label: string } | null {
    this.pruneExpiredPairs();
    const token = String(rawToken || '').trim();
    if (!token || token.length < 16) return null;
    const candidate = sha256Hex(token);
    for (let i = 0; i < this.activePairs.length; i++) {
      if (timingSafeHexEqual(candidate, this.activePairs[i].qrTokenHash)) {
        const entry = this.activePairs.splice(i, 1)[0];
        return { ok: true, label: entry.label };
      }
    }
    return null;
  }

  /**
   * Atomically consumes a single-use 6-digit short pair code (accepts "123-456" or "123456").
   */
  consumeShortPairCode(rawCode: string): { ok: true; label: string } | null {
    this.pruneExpiredPairs();
    const digits = String(rawCode || '').replace(/\D+/g, '');
    if (digits.length !== 6) return null;
    const candidate = sha256Hex(digits);
    for (let i = 0; i < this.activePairs.length; i++) {
      if (timingSafeHexEqual(candidate, this.activePairs[i].shortCodeHash)) {
        const entry = this.activePairs.splice(i, 1)[0];
        return { ok: true, label: entry.label };
      }
    }
    return null;
  }

  getActivePairCount(): number {
    this.pruneExpiredPairs();
    return this.activePairs.length;
  }
}
