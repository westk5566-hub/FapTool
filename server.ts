/**
 * FapTool Express Web UI & REST API server entrypoint.
 * Modular route architecture; listens on 0.0.0.0:3000 as required by AI Studio runtime.
 */

import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';

import { loadConfig } from './src/lib/configManager';
import { classifyRemotePlayOnlyRequest, verifySameOriginMutation } from './src/lib/mobileAccess';
import { registerAuthAndDeviceRoutes } from './src/routes/authDevices';
import { registerConfigAndModelRoutes } from './src/routes/configModels';
import { registerEditorRoutes } from './src/routes/editor';
import { registerFsAndScanRoutes } from './src/routes/fsScan';
import { registerLibraryAndLanRoutes } from './src/routes/libraryLan';
import { registerRepairAgentRoutes } from './src/routes/repairAgent';
import { registerTranslateAndPatchRoutes } from './src/routes/translatePatch';
import { createServerContext } from './src/server/context';

const INITIAL_PORT = Number(process.env.PORT || 3000);
const HOST = (process.env.HOST || '0.0.0.0').trim() || '0.0.0.0';

const ctx = createServerContext(
  INITIAL_PORT,
  typeof import.meta !== 'undefined' ? import.meta.url : undefined,
);

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '25mb' }));
app.use(express.text({ limit: '16mb', type: 'text/*' }));

// Global security headers & anti-cache for sensitive endpoints + global Same-Origin CSRF guard on API mutations
app.use((req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const p = req.path || '/';
  if (
    p.startsWith('/api/') ||
    p.startsWith('/pair') ||
    p.startsWith('/unlock') ||
    p.startsWith('/lan') ||
    p.startsWith('/play')
  ) {
    res.setHeader('Cache-Control', 'no-store');
  }
  if (p.startsWith('/api/') && !verifySameOriginMutation(req)) {
    res.status(403).json({ error: '來源驗證失敗，已拒絕跨站操作' });
    return;
  }
  next();
});

// Strict Remote Play-Only Security Firewall
app.use((req: Request, res: Response, next: NextFunction) => {
  if (ctx.isLocalAdmin(req)) {
    next();
    return;
  }
  const decision = classifyRemotePlayOnlyRequest(req.method, req.path || '/');
  if (decision === 'allow') {
    next();
    return;
  }
  if (decision === 'redirect_portal') {
    res.redirect(302, '/lan/');
    return;
  }
  res.status(403).json({
    error: '遠端連線僅允許使用遊戲書庫遊玩遊戲，管理與設定功能僅限本機電腦操作',
    remote_play_only: true,
  });
});

// PWA Manifest, Service Worker & App Icons (always publicly readable for installability)
app.get('/manifest.webmanifest', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(ctx.webUiDir, 'manifest.webmanifest'));
});

app.get('/sw.js', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Service-Worker-Allowed', '/');
  res.sendFile(path.join(ctx.webUiDir, 'sw.js'));
});

app.get('/icons/:name', (req: Request, res: Response) => {
  const iconsBase = path.resolve(ctx.webUiDir, 'icons');
  const fileName = path.basename(String(req.params.name || ''));
  const target = path.resolve(iconsBase, fileName);
  if (!target.startsWith(iconsBase + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
    res.status(404).send('Icon not found');
    return;
  }
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(target);
});

// 1. Auth, Pairing, Global Access Gate, and Trusted Device routes (MUST mount before protected UI/API routes)
registerAuthAndDeviceRoutes(app, ctx);

// Main Web UI & Modular Static Assets (protected by local-admin firewall + global access gate)
app.get(['/', '/index.html'], (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(ctx.webUiDir, 'index.html'));
});

app.get('/styles.css', (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/css; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(ctx.webUiDir, 'styles.css'));
});

app.get('/js/:file', (req: Request, res: Response) => {
  const jsBase = path.resolve(ctx.webUiDir, 'js');
  const fileName = path.basename(String(req.params.file || ''));
  if (!fileName.endsWith('.js')) {
    res.status(404).send('Not found');
    return;
  }
  const target = path.resolve(jsBase, fileName);
  if (!target.startsWith(jsBase + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
    res.status(404).send('Script not found');
    return;
  }
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(target);
});

// 2. Domain route modules
registerConfigAndModelRoutes(app, ctx);
registerFsAndScanRoutes(app, ctx);
registerEditorRoutes(app, ctx);
registerTranslateAndPatchRoutes(app, ctx);
registerLibraryAndLanRoutes(app, ctx);
registerRepairAgentRoutes(app, ctx);

const ALLOW_PORT_FALLBACK =
  (process.env.FAPTOOL_AUTO_PORT || '').trim() === '1' ||
  ctx.paths.mode === 'windows_installed' ||
  ctx.paths.mode === 'portable';

function startHttpServer(port: number, retriesLeft: number): void {
  const server = app.listen(port, HOST, () => {
    ctx.setActivePort(port);
    console.log(`FapTool Web UI 已啟動（背景無畫面伺服）：http://${HOST}:${port}/`);
    console.log(`FAPTOOL_READY port=${port} mode=${ctx.paths.mode} data=${ctx.paths.dataDir}`);
    setTimeout(() => {
      const st = ctx.updater.getPublicStatus();
      if (!st.configured || !st.auto_check) return;
      ctx.updater
        .checkForUpdate({ manual: false })
        .then((res) => {
          if (res.update_available && !res.dismissed) {
            console.log(`FAPTOOL_UPDATE_AVAILABLE version=${res.latest_version} track=${res.track}`);
          }
        })
        .catch(() => {
          // Silent on startup background check
        });
    }, 6000);
  });

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE' && ALLOW_PORT_FALLBACK && retriesLeft > 0) {
      const nextPort = port + 1;
      console.warn(`埠 ${port} 已被佔用，自動改用埠 ${nextPort}...`);
      startHttpServer(nextPort, retriesLeft - 1);
      return;
    }
    console.error(`無法監聽埠 ${port}：`, err);
    process.exit(1);
  });
}

startHttpServer(INITIAL_PORT, 20);

// Optional Scheme A native local HTTPS server
const certPath = (process.env.HTTPS_CERT_PATH || '').trim();
const keyPath = (process.env.HTTPS_KEY_PATH || '').trim();
if (certPath && keyPath && fs.existsSync(certPath) && fs.existsSync(keyPath)) {
  try {
    const cfg = loadConfig(ctx.configPath);
    const httpsPort = Number(process.env.HTTPS_PORT || cfg.lan_https_port || 3443);
    const httpsServer = https.createServer(
      {
        key: fs.readFileSync(keyPath),
        cert: fs.readFileSync(certPath),
      },
      app,
    );
    httpsServer.listen(httpsPort, HOST, () => {
      ctx.setLocalHttpsState(true, httpsPort);
      console.log(`FapTool 區網 HTTPS 已啟動：https://${HOST}:${httpsPort}/lan/`);
    });
  } catch (err) {
    console.warn(`本地 HTTPS 啟動失敗（仍保留埠 ${ctx.getActivePort()} 運作）：`, err);
  }
}

function handleShutdown(): void {
  try {
    ctx.flushCaches();
    ctx.remoteStream.shutdown();
    ctx.tunnel.stop();
  } catch {
    // ignore
  }
  process.exit(0);
}

process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);
process.on('exit', () => {
  try {
    ctx.flushCaches();
    ctx.remoteStream.shutdown();
    ctx.tunnel.stop();
  } catch {
    // ignore
  }
});
