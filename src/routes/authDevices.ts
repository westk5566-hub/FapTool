/**
 * Authentication, Pairing, Device Whitelist, and Global Access Gate routes.
 */

import type { Express, NextFunction, Request, Response } from 'express';
import { loadConfig, saveConfig } from '../lib/configManager';
import {
  clearSessionCookie,
  generateQrSvg,
  hashAccessPin,
  isAccessGateActive,
  isDirectLocalHostRequest,
  isPinLockActive,
  renderPairConfirmHtml,
  renderPinUnlockHtml,
  resolveAuthenticatedDevice,
  sanitizeRemoteNextPath,
  setSessionCookie,
  verifyAccessPin,
} from '../lib/mobileAccess';
import type { ServerContext } from '../server/context';

const LOGIN_FAIL_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_FAILS = 15;

export function registerAuthAndDeviceRoutes(app: Express, ctx: ServerContext): void {
  const loginFailures = new Map<string, number[]>();

  const getClientIpKey = (req: Request): string => String(req.ip || req.socket.remoteAddress || 'unknown');

  const isLoginRateLimited = (ipKey: string): boolean => {
    const now = Date.now();
    const recent = (loginFailures.get(ipKey) || []).filter((t) => now - t < LOGIN_FAIL_WINDOW_MS);
    if (recent.length === 0) loginFailures.delete(ipKey);
    else loginFailures.set(ipKey, recent);
    return recent.length >= LOGIN_MAX_FAILS;
  };

  const recordLoginFailure = (ipKey: string): void => {
    const now = Date.now();
    const recent = (loginFailures.get(ipKey) || []).filter((t) => now - t < LOGIN_FAIL_WINDOW_MS);
    recent.push(now);
    loginFailures.set(ipKey, recent);
  };

  // Dual-mode Device Verification Page (6-digit Single-Use Pair Code + PIN Passcode)
  app.get('/unlock', (req: Request, res: Response) => {
    const cfg = loadConfig(ctx.configPath);
    const remoteClient = !ctx.isLocalAdmin(req);
    const nextPath = sanitizeRemoteNextPath(String(req.query.next || '/lan/'), remoteClient);
    const errCode = String(req.query.err || '');
    const errorMsg =
      errCode === 'expired'
        ? '此一次性配對連結已過期或已被使用，請在主機端重新產生配對 QR 或輸入最新 6 位數配對碼。'
        : errCode === 'rate'
          ? '嘗試次數過多，請 5 分鐘後再試。'
          : '';
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(
      renderPinUnlockHtml(nextPath, {
        pinEnabled: isPinLockActive(cfg.access_pin_hash),
        strictDeviceLock: Boolean(cfg.strict_device_lock),
        isDirectLocalHost: isDirectLocalHostRequest(req),
        errorMsg,
      }),
    );
  });

  // Direct Local PC Host Recovery
  app.post('/api/auth/local_recover', (req: Request, res: Response) => {
    if (!isDirectLocalHostRequest(req)) {
      res.status(403).json({ error: '僅限本機主機直接存取時使用，遠端裝置請透過配對碼或 QR 驗證' });
      return;
    }
    const cfg = loadConfig(ctx.configPath);
    const devId = ctx.ensureCallerRegisteredDevice(req, res, cfg, '本機主機');
    ctx.appendLog('本機主機已透過本機直接返回工作台並更新信任憑證。');
    res.json({ ok: true, authenticated: true, device_id: devId, redirect: '/' });
  });

  // Public lightweight connectivity ping
  app.get('/api/connect/ping', (_req: Request, res: Response) => {
    const cfg = loadConfig(ctx.configPath);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      service: 'faptool',
      instance_short: cfg.instance_id.slice(0, 12),
      lan_enabled: ctx.state.lanEnabled,
      ts: Date.now(),
    });
  });

  // Single-use QR / Magic-Link Device Pairing Page (NEVER consumes token on GET)
  app.get('/pair', (req: Request, res: Response) => {
    const ipKey = getClientIpKey(req);
    const remoteClient = !ctx.isLocalAdmin(req);
    const safeNext = sanitizeRemoteNextPath(String(req.query.next || '/lan/'), remoteClient);
    if (isLoginRateLimited(ipKey)) {
      res.redirect(`/unlock?next=${encodeURIComponent(safeNext)}&err=rate`);
      return;
    }
    const code = String(req.query.code || '').trim();
    const peeked = ctx.devices.peekQrPairToken(code);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(
      renderPairConfirmHtml(code, safeNext, {
        valid: Boolean(peeked),
        label: peeked?.label || '',
        isRemote: remoteClient,
      }),
    );
  });

  app.post('/api/devices/pair_redeem_qr', (req: Request, res: Response) => {
    const ipKey = getClientIpKey(req);
    if (isLoginRateLimited(ipKey)) {
      res.status(429).json({ error: '嘗試次數過多，請 5 分鐘後再試' });
      return;
    }
    const code = String(req.body?.code || '').trim();
    const consumed = ctx.devices.consumeQrPairToken(code);
    if (!consumed) {
      recordLoginFailure(ipKey);
      res.status(401).json({ error: '此一次性 QR 配對連結已過期或已被使用，請在電腦端重新產生 QR Code' });
      return;
    }
    loginFailures.delete(ipKey);
    const cfg = loadConfig(ctx.configPath);
    const { record, cookieToken } = ctx.devices.registerDevice({
      instanceId: cfg.instance_id,
      userAgent: req.get('user-agent') || '',
      ip: String(req.ip || req.socket.remoteAddress || ''),
      customName: consumed.label,
      authMethod: 'pair_qr',
    });
    setSessionCookie(res, cookieToken, req);
    ctx.appendLog(`新裝置已透過一次性 QR 完成配對並信任：${record.name} (${record.ip})`);
    res.json({ ok: true, authenticated: true, device_id: record.id, device_name: record.name });
  });

  app.post('/api/devices/pair_redeem', (req: Request, res: Response) => {
    const ipKey = getClientIpKey(req);
    if (isLoginRateLimited(ipKey)) {
      res.status(429).json({ error: '嘗試次數過多，請 5 分鐘後再試' });
      return;
    }
    const code = String(req.body?.code || '').trim();
    const deviceName = String(req.body?.device_name || '').trim();
    const consumed = ctx.devices.consumeShortPairCode(code);
    if (!consumed) {
      recordLoginFailure(ipKey);
      res.status(401).json({ error: '配對碼無效或已過期（每組限用一次且 5 分鐘有效）' });
      return;
    }
    loginFailures.delete(ipKey);
    const cfg = loadConfig(ctx.configPath);
    const { record, cookieToken } = ctx.devices.registerDevice({
      instanceId: cfg.instance_id,
      userAgent: req.get('user-agent') || '',
      ip: String(req.ip || req.socket.remoteAddress || ''),
      customName: deviceName || consumed.label,
      authMethod: 'pair_code',
    });
    setSessionCookie(res, cookieToken, req);
    ctx.appendLog(`新裝置已透過 6 位數配對碼完成驗證並信任：${record.name} (${record.ip})`);
    res.json({ ok: true, authenticated: true, device_id: record.id, device_name: record.name });
  });

  app.get('/api/auth/status', (req: Request, res: Response) => {
    const cfg = loadConfig(ctx.configPath);
    if (!ctx.isLocalAdmin(req)) {
      res.json({
        gate_active: isAccessGateActive(cfg),
        authenticated: ctx.checkCallerAuth(req, cfg),
        remote_play_only: true,
      });
      return;
    }
    const currentDev = resolveAuthenticatedDevice(req, ctx.devices, cfg.instance_id);
    res.json({
      pin_enabled: isPinLockActive(cfg.access_pin_hash),
      strict_device_lock: Boolean(cfg.strict_device_lock),
      gate_active: isAccessGateActive(cfg),
      env_managed: Boolean((process.env.FAPTOOL_ACCESS_PIN || '').trim()),
      authenticated: ctx.checkCallerAuth(req, cfg),
      current_device_id: currentDev ? currentDev.id : null,
      device_count: ctx.devices.countDevices(cfg.instance_id),
    });
  });

  app.post('/api/auth/login', (req: Request, res: Response) => {
    const ipKey = getClientIpKey(req);
    if (isLoginRateLimited(ipKey)) {
      res.status(429).json({ error: '嘗試次數過多，請 5 分鐘後再試' });
      return;
    }
    const cfg = loadConfig(ctx.configPath);
    if (!isPinLockActive(cfg.access_pin_hash)) {
      if (cfg.strict_device_lock) {
        res.status(400).json({ error: '目前未設定 PIN 密碼，請改用 6 位數配對碼或掃描主機 QR 完成驗證' });
        return;
      }
      res.json({ ok: true, authenticated: true });
      return;
    }
    const pin = String(req.body?.pin || '');
    const deviceName = String(req.body?.device_name || '').trim();
    if (!verifyAccessPin(pin, cfg.access_pin_hash)) {
      recordLoginFailure(ipKey);
      res.status(401).json({ error: '存取密碼錯誤，請再試一次' });
      return;
    }
    loginFailures.delete(ipKey);
    const { record, cookieToken } = ctx.devices.registerDevice({
      instanceId: cfg.instance_id,
      userAgent: req.get('user-agent') || '',
      ip: String(req.ip || req.socket.remoteAddress || ''),
      customName: deviceName,
      authMethod: 'pin',
    });
    setSessionCookie(res, cookieToken, req);
    ctx.appendLog(`裝置已通過 PIN 驗證並加入信任清單：${record.name} (${record.ip})`);
    res.json({ ok: true, authenticated: true, device_id: record.id, device_name: record.name });
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    const cfg = loadConfig(ctx.configPath);
    const currentDev = resolveAuthenticatedDevice(req, ctx.devices, cfg.instance_id);
    if (currentDev) {
      ctx.devices.revokeDevice(currentDev.id, cfg.instance_id);
      ctx.appendLog(`裝置已主動登出並移出信任清單：${currentDev.name}`);
    }
    clearSessionCookie(res, req);
    res.json({ ok: true });
  });

  app.post('/api/auth/pin', (req: Request, res: Response) => {
    const cfg = loadConfig(ctx.configPath);
    if ((process.env.FAPTOOL_ACCESS_PIN || '').trim()) {
      res.status(400).json({ error: '目前由環境變數 FAPTOOL_ACCESS_PIN 控管密碼，請修改 .env 設定' });
      return;
    }
    if (isAccessGateActive(cfg) && !ctx.checkCallerAuth(req, cfg)) {
      res.status(401).json({ error: '請先通過原裝置或密碼驗證後再修改' });
      return;
    }
    const action = String(req.body?.action || 'set');
    if (action === 'clear') {
      saveConfig(ctx.configPath, { access_pin_hash: '' });
      if (!cfg.strict_device_lock) {
        clearSessionCookie(res, req);
      }
      ctx.appendLog('已停用存取 PIN 密碼鎖。');
      res.json({ ok: true, pin_enabled: false, strict_device_lock: Boolean(cfg.strict_device_lock) });
      return;
    }
    try {
      const pin = String(req.body?.pin || '');
      const hash = hashAccessPin(pin);
      saveConfig(ctx.configPath, { access_pin_hash: hash, strict_device_lock: true });
      const devId = ctx.ensureCallerRegisteredDevice(req, res, cfg);
      ctx.appendLog('已啟用私密存取密碼鎖與裝置白名單保護（scrypt 雜湊加密）。');
      res.json({ ok: true, pin_enabled: true, strict_device_lock: true, current_device_id: devId });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // Global Access Gate enforcement: protects ALL subsequent routes when PIN or strict device allowlist is active
  app.use((req: Request, res: Response, next: NextFunction) => {
    const cfg = loadConfig(ctx.configPath);
    if (!isAccessGateActive(cfg) || ctx.checkCallerAuth(req, cfg)) {
      next();
      return;
    }
    if (isDirectLocalHostRequest(req) && !isPinLockActive(cfg.access_pin_hash)) {
      ctx.ensureCallerRegisteredDevice(req, res, cfg, '本機主機');
      next();
      return;
    }
    const p = req.path || '/';
    if (p.startsWith('/api/') || p.startsWith('/game/') || p.startsWith('/cover/')) {
      res.status(401).json({ error: '此裝置尚未通過驗證或授權已移除，請重新驗證' });
      return;
    }
    res.redirect(`/unlock?next=${encodeURIComponent(req.originalUrl || '/')}`);
  });

  // ---- Authenticated Trusted Device Management APIs ----
  app.get('/api/devices', (req: Request, res: Response) => {
    const cfg = loadConfig(ctx.configPath);
    const currentDev = resolveAuthenticatedDevice(req, ctx.devices, cfg.instance_id);
    res.json({
      devices: ctx.devices.listDevices(cfg.instance_id, currentDev?.id || null),
      current_device_id: currentDev ? currentDev.id : null,
      strict_device_lock: Boolean(cfg.strict_device_lock),
      pin_enabled: isPinLockActive(cfg.access_pin_hash),
      instance_id_short: cfg.instance_id.slice(0, 12),
    });
  });

  app.post('/api/devices/lock', (req: Request, res: Response) => {
    const cfg = loadConfig(ctx.configPath);
    const enabled = Boolean(req.body?.enabled);
    if (enabled) {
      const devId = ctx.ensureCallerRegisteredDevice(req, res, cfg);
      saveConfig(ctx.configPath, { strict_device_lock: true });
      ctx.appendLog('已啟用「僅允許已驗證裝置」白名單鎖定，陌生連線將自動攔截。');
      res.json({
        ok: true,
        strict_device_lock: true,
        current_device_id: devId,
        devices: ctx.devices.listDevices(cfg.instance_id, devId),
      });
      return;
    }
    saveConfig(ctx.configPath, { strict_device_lock: false });
    ctx.appendLog('已關閉裝置白名單鎖定。');
    const currentDev = resolveAuthenticatedDevice(req, ctx.devices, cfg.instance_id);
    res.json({
      ok: true,
      strict_device_lock: false,
      current_device_id: currentDev?.id || null,
      devices: ctx.devices.listDevices(cfg.instance_id, currentDev?.id || null),
    });
  });

  app.post('/api/devices/pair_token', async (req: Request, res: Response) => {
    try {
      const cfg = loadConfig(ctx.configPath);
      const label = String(req.body?.label || '').trim();
      const targetGameId = String(req.body?.game_id || '').trim();
      const autoLock = req.body?.enable_lock !== false;

      ctx.state.lanEnabled = true;
      const ownerDevId = ctx.ensureCallerRegisteredDevice(req, res, cfg);
      if (autoLock && !cfg.strict_device_lock) {
        saveConfig(ctx.configPath, { strict_device_lock: true });
      }

      const updatedCfg = loadConfig(ctx.configPath);
      const ticket = ctx.devices.issuePairingTicket(label);
      const baseInfo = await ctx.buildMobileConnectPayload(req, targetGameId);
      const requestedScheme = String(req.body?.scheme || '').toUpperCase();
      const chosenUrl =
        requestedScheme === 'A'
          ? baseInfo.local_https_active
            ? String(baseInfo.scheme_a_https_url || '')
            : String(baseInfo.scheme_a_http_url || '')
          : requestedScheme === 'B'
            ? String(baseInfo.scheme_b_url || baseInfo.preferred_url || '')
            : String(baseInfo.preferred_url || '');
      const baseOrigin = chosenUrl.replace(/\/(lan|play\/[^/]+)\/?$/i, '').replace(/\/+$/, '');
      const nextPath = String(baseInfo.target_play_path || '/lan/');
      const pairUrl = `${baseOrigin}/pair?code=${encodeURIComponent(ticket.qr_token)}&next=${encodeURIComponent(nextPath)}`;
      const qrSvg = await generateQrSvg(pairUrl);

      res.json({
        ok: true,
        pair_url: pairUrl,
        short_code: ticket.short_code,
        expires_at: ticket.expires_at,
        ttl_seconds: ticket.ttl_seconds,
        qr_svg: qrSvg,
        strict_device_lock: Boolean(updatedCfg.strict_device_lock),
        current_device_id: ownerDevId,
        devices: ctx.devices.listDevices(updatedCfg.instance_id, ownerDevId),
      });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/devices/rename', (req: Request, res: Response) => {
    try {
      const cfg = loadConfig(ctx.configPath);
      const id = String(req.body?.id || '').trim();
      const name = String(req.body?.name || '').trim();
      if (!id) {
        res.status(400).json({ error: '缺少裝置 ID' });
        return;
      }
      const updated = ctx.devices.renameDevice(id, cfg.instance_id, name);
      if (!updated) {
        res.status(404).json({ error: '找不到指定的已驗證裝置' });
        return;
      }
      const currentDev = resolveAuthenticatedDevice(req, ctx.devices, cfg.instance_id);
      res.json({ ok: true, devices: ctx.devices.listDevices(cfg.instance_id, currentDev?.id || null) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/devices/revoke', (req: Request, res: Response) => {
    const cfg = loadConfig(ctx.configPath);
    const id = String(req.body?.id || '').trim();
    if (!id) {
      res.status(400).json({ error: '缺少裝置 ID' });
      return;
    }
    const currentDev = resolveAuthenticatedDevice(req, ctx.devices, cfg.instance_id);
    const removed = ctx.devices.revokeDevice(id, cfg.instance_id);
    if (!removed) {
      res.status(404).json({ error: '找不到該裝置或已移除' });
      return;
    }
    const revokedSelf = Boolean(currentDev && currentDev.id === id);
    if (revokedSelf) {
      clearSessionCookie(res, req);
    }
    ctx.appendLog(`已手動移除已驗證裝置：${id}`);
    res.json({
      ok: true,
      revoked_self: revokedSelf,
      devices: ctx.devices.listDevices(cfg.instance_id, revokedSelf ? null : currentDev?.id || null),
    });
  });

  app.post('/api/devices/revoke_others', (req: Request, res: Response) => {
    const cfg = loadConfig(ctx.configPath);
    const currentDev = resolveAuthenticatedDevice(req, ctx.devices, cfg.instance_id);
    const keepId = currentDev ? currentDev.id : ctx.ensureCallerRegisteredDevice(req, res, cfg);
    const removedCount = ctx.devices.revokeOtherDevices(keepId, cfg.instance_id);
    ctx.appendLog(`已強制移除其他 ${removedCount} 台已驗證裝置，僅保留目前裝置。`);
    res.json({
      ok: true,
      removed_count: removedCount,
      devices: ctx.devices.listDevices(cfg.instance_id, keepId),
    });
  });
}
