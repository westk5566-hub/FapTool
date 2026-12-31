/**
 * HTML renderers for FapTool Mobile HTTPS Game Portal (/lan/) and
 * Headless Mobile Play Shell (/play/:gid/) with Virtual Gamepad, Save Auto-Sync HUD,
 * iOS Audio Auto-Unlock, and PWA Installability.
 */

import type { GameLibrary } from './library';
import { isDesktopRemoteStreamEngine } from './remoteDesktopStream';
import { listUniversalSaves } from './saveSync';

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export interface PortalRenderOptions {
  pinProtected?: boolean;
  remoteHttpsUrl?: string;
  remoteOnly?: boolean;
}

export function renderPortalHtml(
  library: GameLibrary,
  baseUrl: string,
  opts: PortalRenderOptions = {},
): string {
  const games = library.listGames();
  const cardsHtml = games.map((g) => {
    const gid = escapeHtml(g.id || '');
    const title = escapeHtml(g.title || '未命名遊戲');
    const engine = escapeHtml(g.engine || 'MV/MZ');
    const rjCode = escapeHtml(g.rj_code || '');
    const cached = Number(g.cached_count || 0);
    const exists = Boolean(g.exists);
    const hasCover = Boolean(g.has_cover);
    const coverVer = Number(g.cover_ver || 0);

    const isWebGlUnity = engine === 'Unity-WebGL';
    const isDesktopStream = isDesktopRemoteStreamEngine(engine);

    let saveCount = 0;
    if (exists && g.game_dir) {
      try {
        saveCount = listUniversalSaves(g.game_dir, g.engine).count;
      } catch {
        saveCount = 0;
      }
    }

    const coverHtml = hasCover
      ? `<img class="card-cover" src="/cover/${gid}?v=${coverVer}" alt="${title}" loading="lazy" referrerpolicy="no-referrer" />`
      : `<div class="card-cover placeholder">${engine}</div>`;

    const metaParts = isWebGlUnity
      ? ['Unity WebGL', '雲端瀏覽器遊玩']
      : isDesktopStream
        ? [engine, `已譯 ${cached} 句`, `電腦存檔 ${saveCount} 筆`, '遠端串流']
        : [engine, `已譯 ${cached} 句`, `電腦存檔 ${saveCount} 筆`];
    if (rjCode) metaParts.unshift(rjCode);
    const metaLine = exists
      ? metaParts.join(' · ')
      : `${rjCode ? `${rjCode} · ` : ''}找不到遊戲目錄`;

    const actionBtn = !exists
      ? '<span class="play-btn disabled">目錄無效</span>'
      : `<a class="play-btn" href="/play/${gid}/">開始遊玩</a>`;

    const searchData = escapeHtml(`${g.title || ''} ${g.rj_code || ''} ${g.engine || ''}`.toLowerCase());

    return `
      <article class="card" data-search="${searchData}">
        ${coverHtml}
        <div class="card-info">
          <div class="card-title">${title}</div>
          <div class="card-meta ${exists ? '' : 'warn'}">${escapeHtml(metaLine)}</div>
        </div>
        <div class="card-action">${actionBtn}</div>
      </article>`;
  });

  const cardsBlock =
    cardsHtml.length > 0
      ? cardsHtml.join('\n')
      : '<div class="empty">書庫尚無遊戲。請先於 FapTool 電腦工作台掃描或加入遊戲目錄。</div>';

  const logoutBtn = opts.pinProtected
    ? '<button type="button" class="top-btn" id="btn-logout">鎖定</button>'
    : '';
  const workbenchBtn = opts.remoteOnly
    ? '<span class="top-badge" title="遠端連線已啟用安全隔離，僅允許透過遊戲書庫遊玩遊戲">僅限遊玩</span>'
    : '<a class="top-btn" href="/">工作台</a>';
  const modeSubLine = opts.remoteOnly
    ? '<strong>遠端安全遊玩模式</strong> · 支援全引擎遠端遊玩與存檔同步 · 管理與設定功能僅限本機電腦操作'
    : '<strong>全引擎遠端遊戲伺服</strong> · 支援 RPG Maker / WOLF / KiriKiri / Tyrano / Ren&#39;Py / Artemis / Unity · 手機與電腦跨裝置同步';

  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#0b0d12" />
  <meta name="mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <meta name="apple-mobile-web-app-title" content="FapTool" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <link rel="icon" type="image/svg+xml" href="/icons/icon.svg" />
  <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />
  <title>FapTool · 遠端遊戲書庫</title>
  <style>
    :root {
      --bg: #0b0d12;
      --surface: #131720;
      --input-bg: #0d1017;
      --border: #232938;
      --border-strong: #343d52;
      --text: #f3f4f6;
      --muted: #8b94a7;
      --accent: #e11d48;
      --accent-hover: #f43f5e;
      --ok: #34d399;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      background: var(--bg);
      color: var(--text);
      font-family: "Plus Jakarta Sans", "Noto Sans TC", system-ui, -apple-system, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .topbar {
      position: sticky;
      top: 0;
      z-index: 30;
      background: rgba(11, 13, 18, 0.92);
      backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
      padding: calc(10px + env(safe-area-inset-top, 0px)) 16px 10px;
    }
    .topbar-inner {
      max-width: 1120px;
      margin: 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand {
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: var(--text);
      text-decoration: none;
      white-space: nowrap;
    }
    .top-actions {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .top-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 40px;
      padding: 0 13px;
      border-radius: 8px;
      border: 1px solid var(--border-strong);
      background: var(--surface);
      color: var(--text);
      text-decoration: none;
      font-size: 13px;
      font-weight: 500;
      white-space: nowrap;
      cursor: pointer;
    }
    .top-btn:hover { border-color: #4b556d; }
    .top-btn-accent {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
      font-weight: 600;
    }
    .top-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 36px;
      padding: 0 11px;
      border-radius: 8px;
      border: 1px solid rgba(52, 211, 153, 0.35);
      background: rgba(16, 185, 129, 0.12);
      color: var(--ok);
      font-size: 12px;
      font-weight: 600;
      white-space: nowrap;
      user-select: none;
    }
    .wrap {
      max-width: 1120px;
      margin: 0 auto;
      padding: 18px 20px calc(36px + env(safe-area-inset-bottom, 0px));
    }
    .sub-line {
      font-size: 12.5px;
      color: var(--muted);
      line-height: 1.6;
      margin-bottom: 14px;
      word-break: break-all;
    }
    .sub-line strong { color: var(--ok); font-weight: 600; }
    .search-bar {
      margin-bottom: 16px;
    }
    .search-bar input {
      width: 100%;
      max-width: 460px;
      min-height: 44px;
      padding: 10px 14px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: var(--input-bg);
      color: var(--text);
      font-size: 14px;
    }
    .search-bar input:focus { outline: 2px solid var(--accent); outline-offset: 1px; }
    #portal-list {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 14px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      transition: border-color 140ms ease, background-color 140ms ease;
    }
    .card:hover {
      border-color: var(--border-strong);
      background: #171c27;
    }
    .card-cover {
      width: 84px;
      height: 63px;
      border-radius: 8px;
      object-fit: cover;
      flex-shrink: 0;
      border: 1px solid var(--border);
      background: #0b0d12;
    }
    .card-cover.placeholder {
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 13px;
      font-weight: 700;
      color: var(--muted);
    }
    .card-info { min-width: 0; flex: 1; }
    .card-title {
      font-size: 15px;
      font-weight: 600;
      margin-bottom: 5px;
      word-break: break-word;
      line-height: 1.35;
    }
    .card-meta {
      font-size: 12px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
      line-height: 1.4;
    }
    .card-meta.warn { color: #f87171; }
    .play-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 44px;
      min-width: 88px;
      text-decoration: none;
      background: var(--accent);
      color: #fff;
      font-weight: 600;
      font-size: 13px;
      padding: 0 16px;
      border-radius: 9px;
      white-space: nowrap;
    }
    .play-btn:hover { background: var(--accent-hover); }
    .play-btn.disabled { background: #232938; color: #64748b; cursor: not-allowed; }
    .empty {
      grid-column: 1 / -1;
      text-align: center;
      padding: 40px 16px;
      color: var(--muted);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      font-size: 14px;
    }
    .modal-bg {
      display: none;
      position: fixed;
      inset: 0;
      z-index: 99;
      background: rgba(5, 7, 11, 0.78);
      backdrop-filter: blur(4px);
      align-items: flex-end;
      justify-content: center;
      padding: 16px;
    }
    .modal-bg.open { display: flex; }
    .sheet {
      width: 100%;
      max-width: 440px;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: 18px;
      padding: 20px;
      margin-bottom: env(safe-area-inset-bottom, 0px);
    }
    .sheet h2 { margin: 0 0 10px; font-size: 16px; }
    .sheet p { margin: 0 0 14px; font-size: 13px; color: var(--muted); line-height: 1.65; }
    .sheet button {
      width: 100%;
      min-height: 44px;
      border-radius: 10px;
      border: 1px solid var(--border-strong);
      background: #1b2130;
      color: var(--text);
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
    @media (max-width: 840px) {
      #portal-list { grid-template-columns: 1fr; }
      .search-bar input { max-width: none; font-size: 16px; }
      .wrap { padding: 14px 14px calc(36px + env(safe-area-inset-bottom, 0px)); }
    }
    @media (max-width: 520px) {
      .card { flex-wrap: wrap; align-items: center; }
      .card-action { width: 100%; }
      .play-btn { width: 100%; }
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="/lan/">FapTool 遠端書庫</a>
      <div class="top-actions">
        <button type="button" class="top-btn top-btn-accent" id="btn-pwa-install" style="display:none">加入主畫面</button>
        ${logoutBtn}
        ${workbenchBtn}
      </div>
    </div>
  </header>
  <main class="wrap">
    <div class="sub-line">
      ${modeSubLine}<br />
      連線入口：${escapeHtml(opts.remoteHttpsUrl || baseUrl)}
    </div>
    <div class="search-bar">
      <input type="search" id="portal-search" placeholder="搜尋遊戲名稱或 RJ / VJ 編號..." aria-label="搜尋遊戲" />
    </div>
    <div id="portal-list">${cardsBlock}</div>
  </main>

  <div class="modal-bg" id="ios-guide" onclick="if(event.target===this) this.classList.remove('open')">
    <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="ios-guide-title">
      <h2 id="ios-guide-title">加入 iPhone / iPad 主畫面</h2>
      <p>
        1. 點擊 Safari 下方的「<strong>分享</strong>」按鈕。<br />
        2. 往下滑並選擇「<strong>加入主畫面</strong>」。<br />
        3. 從桌面圖示開啟後，即可全螢幕無網址列遊玩遊戲。
      </p>
      <button type="button" onclick="document.getElementById('ios-guide').classList.remove('open')">我知道了</button>
    </div>
  </div>

  <script>
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(function(){});
    }
    (function () {
      var search = document.getElementById("portal-search");
      function applySearchFilter() {
        if (!search) return;
        var q = search.value.trim().toLowerCase();
        document.querySelectorAll("#portal-list .card").forEach(function (el) {
          var txt = el.getAttribute("data-search") || "";
          el.style.display = (!q || txt.indexOf(q) !== -1) ? "" : "none";
        });
      }
      if (search) {
        search.addEventListener("input", applySearchFilter);
        window.addEventListener("keydown", function (e) {
          if (e.key === "/" && document.activeElement !== search && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            search.focus();
          } else if (e.key === "Escape" && document.activeElement === search) {
            search.value = "";
            applySearchFilter();
            search.blur();
          }
        });
      }

      var logoutBtn = document.getElementById("btn-logout");
      if (logoutBtn) {
        logoutBtn.addEventListener("click", function () {
          var clearP = (typeof caches !== "undefined" && caches.delete)
            ? caches.delete("faptool-game-media-v1").catch(function(){})
            : Promise.resolve();
          clearP.finally(function () {
            fetch("/api/auth/logout", { method: "POST", credentials: "same-origin", headers: { "X-Requested-With": "FapTool" } })
              .finally(function () { window.location.replace("/unlock?next=%2Flan%2F"); });
          });
        });
      }

      // PWA Install Prompt
      var installBtn = document.getElementById("btn-pwa-install");
      var isStandalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
      var isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
      var deferredPrompt = null;
      if (!isStandalone && installBtn) {
        if (isIOS) {
          installBtn.style.display = "inline-flex";
          installBtn.addEventListener("click", function () {
            document.getElementById("ios-guide").classList.add("open");
          });
        }
        window.addEventListener("beforeinstallprompt", function (e) {
          e.preventDefault();
          deferredPrompt = e;
          installBtn.style.display = "inline-flex";
        });
        installBtn.addEventListener("click", function () {
          if (!deferredPrompt) return;
          deferredPrompt.prompt();
          deferredPrompt.userChoice.finally(function () {
            deferredPrompt = null;
            installBtn.style.display = "none";
          });
        });
      }
    })();
  </script>
</body>
</html>`;
}

export interface PlayShellOptions {
  engine?: string;
  initialSaveCount?: number;
  hasNovelPdf?: boolean;
}

function renderUnifiedRemotePlayShellHtml(
  gid: string,
  title: string,
  opts: {
    engine: string;
    initialSaveCount: number;
    hasNovelPdf: boolean;
    mode: 'web_html5' | 'desktop_stream';
  },
): string {
  const safeGid = escapeHtml(gid);
  const safeTitle = escapeHtml(title || 'FapTool Game');
  const engineLabel = escapeHtml(opts.engine || 'Game');
  const initialSaves = Number(opts.initialSaveCount || 0);
  const isDesktopStream = opts.mode === 'desktop_stream';
  const isAdvLike =
    opts.engine === 'KiriKiri' ||
    opts.engine === 'TyranoScript' ||
    opts.engine === 'RenPy' ||
    opts.engine === 'Artemis';

  const stageHtml = isDesktopStream
    ? `
  <div id="stream-stage" tabindex="0" aria-label="遠端遊戲畫面">
    <canvas id="stream-canvas"></canvas>
    <div id="stream-overlay" class="visible">
      <div class="overlay-card">
        <div class="overlay-kicker">${engineLabel} · 遠端畫面串流</div>
        <h2 id="stream-overlay-title">${safeTitle}</h2>
        <p id="stream-overlay-msg">正在連線主機並準備啟動遊戲視窗...</p>
        <div class="overlay-actions">
          <button type="button" class="overlay-btn primary" id="btn-stream-retry">啟動／重新連線</button>
          <a class="overlay-btn" href="/lan/">返回遊戲書庫</a>
        </div>
      </div>
    </div>
  </div>`
    : `<iframe id="game-frame" src="/game/${safeGid}/" allow="autoplay; fullscreen; gamepad" allowfullscreen tabindex="0"></iframe>`;

  const kirikiriCgBtnHtml =
    isDesktopStream && opts.engine === 'KiriKiri'
      ? `<button class="qol-btn qol-span2" type="button" id="btn-act-krkr-cg" title="切換 KiriKiri 安全全開 CG／回想（F8，再按一次還原）">安全全開 CG／回想 (F8)</button>`
      : '';

  const engineControlsHtml = isDesktopStream
    ? `
      <div class="sync-card" id="stream-meta-box">
        串流狀態：<strong id="stream-state-label">準備中</strong>
        <div id="stream-detail-label" style="margin-top:2px;color:#94a3b8">單指點擊＝左鍵 · 雙指點一下＝右鍵選單</div>
      </div>
      <div class="quality-row qol-span2">
        <button type="button" class="qol-btn quality-btn" data-fps="10" data-q="55" data-w="720">省流 720p</button>
        <button type="button" class="qol-btn quality-btn active" data-fps="15" data-q="68" data-w="960">標準 960p</button>
        <button type="button" class="qol-btn quality-btn" data-fps="24" data-q="80" data-w="1280">高畫質</button>
      </div>
      ${kirikiriCgBtnHtml}
      <button class="qol-btn" type="button" id="btn-act-rightclick" title="傳送滑鼠右鍵開啟選單或存檔畫面">右鍵選單</button>
      <button class="qol-btn" type="button" id="btn-act-skip" title="切換按住 Ctrl 快進對話">快進：關 (Ctrl)</button>
      <button class="qol-btn" type="button" id="btn-act-space" title="傳送空白鍵或確定鍵前進對話">繼續／空白鍵</button>
      <button class="qol-btn" type="button" id="btn-act-esc" title="開啟遊戲選單或取消 (ESC)">選單 (ESC)</button>
      <button class="qol-btn" type="button" id="btn-act-focus" title="將主機遊戲視窗喚醒至最前景">喚醒視窗</button>
      <button class="qol-btn" type="button" id="btn-act-restart" title="安全關閉舊程序並重新啟動主機遊戲">重啟主機遊戲</button>
      <button class="qol-btn qol-span2 active" type="button" id="btn-act-autoclose" title="關閉手機分頁或離開 15 秒未重連時，自動關閉由串流啟動的主機遊戲">離開自動關遊戲：開</button>
      <button class="qol-btn qol-span2 danger-btn" type="button" id="btn-act-close-host" title="立即關閉主機端的遊戲視窗並停止串流">關閉主機遊戲視窗</button>`
    : `
      <button class="qol-btn" type="button" id="btn-act-skip" title="切換按住 Ctrl 快進對話">快進：關 (Ctrl)</button>
      <button class="qol-btn" type="button" id="btn-act-esc" title="開啟遊戲選單或取消 (ESC)">選單 (ESC)</button>
      <button class="qol-btn" type="button" id="btn-act-space" title="傳送空白鍵或確定鍵">確定／空白鍵</button>
      <button class="qol-btn" type="button" id="btn-act-reload" title="重新載入遊戲畫面">重新載入遊戲</button>`;

  const novelPdfBtnHtml = opts.hasNovelPdf
    ? `<a class="qol-btn qol-span2" style="text-decoration:none;border-color:rgba(52,211,153,0.4);color:#6ee7b7" href="/api/remote_play/${safeGid}/novel_pdf" target="_blank" rel="noopener">閱讀繁體小說 PDF</a>`
    : '';

  const kbdHintText = isAdvLike
    ? '<strong>操作提示：</strong>點擊畫面推進劇情 · <strong>右鍵／雙指點一下</strong> 呼出選單與存檔 · <strong>Ctrl</strong> 快進 · <strong>滾輪</strong> 查看回顧 · <strong>Enter / Space</strong> 確定 · <strong>ESC</strong> 選單'
    : '<strong>電腦鍵盤操作：</strong>方向鍵移動 · <strong>Z / Enter</strong> 確定 · <strong>X / ESC</strong> 選單 · <strong>Shift</strong> 加速 · <strong>Ctrl</strong> 快進 · 手機可使用虛擬手把或直接觸控';

  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover" />
  <meta name="theme-color" content="#000000" />
  <meta name="mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />
  <title>${safeTitle} · FapTool</title>
  <style>
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body {
      margin: 0; padding: 0; width: 100%; height: 100%; height: 100dvh;
      overflow: hidden; overscroll-behavior: none; background: #000;
      user-select: none; -webkit-user-select: none;
      font-family: "Plus Jakarta Sans", "Noto Sans TC", system-ui, sans-serif;
    }
    #game-frame {
      position: fixed; inset: 0; width: 100%; height: 100%;
      border: none; background: #000; z-index: 1;
    }
    #stream-stage {
      position: fixed; inset: 0; width: 100%; height: 100%; height: 100dvh;
      display: flex; align-items: center; justify-content: center;
      background: #05070b; z-index: 1; touch-action: none; outline: none;
    }
    #stream-canvas {
      max-width: 100%; max-height: 100%; width: 100%; height: 100%;
      object-fit: contain; display: block; cursor: pointer; touch-action: none;
    }
    #stream-overlay {
      position: fixed; inset: 0; z-index: 20;
      display: none; align-items: center; justify-content: center;
      padding: 20px; background: rgba(7, 10, 16, 0.88); backdrop-filter: blur(8px);
    }
    #stream-overlay.visible { display: flex; }
    .overlay-card {
      width: min(440px, 100%); background: #131720; border: 1px solid #2b3345;
      border-radius: 16px; padding: 24px 20px; text-align: center;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.72);
    }
    .overlay-kicker {
      font-size: 12px; font-weight: 700; color: #fda4af; margin-bottom: 8px;
    }
    .overlay-card h2 {
      margin: 0 0 10px; font-size: 18px; color: #f8fafc; line-height: 1.35;
    }
    .overlay-card p {
      margin: 0 0 18px; font-size: 13.5px; color: #94a3b8; line-height: 1.65;
    }
    .overlay-actions {
      display: flex; gap: 10px; justify-content: center; flex-wrap: wrap;
    }
    .overlay-btn {
      display: inline-flex; align-items: center; justify-content: center;
      min-height: 44px; padding: 0 16px; border-radius: 10px;
      border: 1px solid #334155; background: #1c2230; color: #f3f4f6;
      font-size: 13.5px; font-weight: 600; text-decoration: none; cursor: pointer;
    }
    .overlay-btn.primary {
      background: #e11d48; border-color: #e11d48; color: #fff;
    }

    /* Consistent Top-left floating dock matching MV/MZ Play Shell */
    #outer-qol {
      position: fixed;
      top: calc(10px + env(safe-area-inset-top, 0px));
      left: calc(10px + env(safe-area-inset-left, 0px));
      z-index: 999999;
      touch-action: manipulation;
    }
    .dock-row { display: flex; align-items: center; gap: 8px; }
    .dock-btn {
      display: inline-flex; align-items: center; justify-content: center;
      min-width: 44px; height: 44px; padding: 0 12px; border-radius: 22px;
      border: 1.5px solid rgba(255, 255, 255, 0.22);
      background: rgba(11, 13, 18, 0.84); backdrop-filter: blur(8px);
      color: #f3f4f6; font-size: 13px; font-weight: 700; cursor: pointer;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.5);
    }
    #qol-toggle { width: 44px; padding: 0; border-color: #e11d48; color: #fda4af; font-size: 17px; }
    .dock-btn.active { border-color: #e11d48; background: rgba(225, 29, 72, 0.28); color: #fff; }

    #qol-panel {
      display: none;
      grid-template-columns: repeat(2, minmax(118px, 1fr));
      gap: 6px; margin-top: 8px;
      width: min(304px, calc(100vw - 24px));
      max-height: calc(100vh - 84px); overflow-y: auto;
      background: rgba(15, 19, 28, 0.96); backdrop-filter: blur(12px);
      border: 1px solid #2b3345; border-radius: 12px; padding: 12px;
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.78);
    }
    #qol-panel.open { display: grid; }
    .qol-btn {
      display: inline-flex; align-items: center; justify-content: center;
      width: 100%; min-height: 42px; background: #1c2230; color: #f3f4f6;
      border: 1px solid #2e364a; border-radius: 8px; padding: 6px 10px;
      font-size: 12.5px; font-weight: 600; cursor: pointer; text-align: center;
    }
    .qol-btn:active { background: #2d374e; }
    .qol-btn.active { border-color: #e11d48; background: rgba(225, 29, 72, 0.28); color: #fff; }
    .qol-btn.danger-btn { border-color: rgba(248, 113, 113, 0.45); color: #fca5a5; }
    .qol-span2 { grid-column: span 2; }
    .quality-row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
    .quality-row .qol-btn { min-height: 36px; font-size: 11.5px; padding: 4px 6px; }
    .sync-card {
      grid-column: span 2; padding: 8px 10px; border-radius: 8px;
      background: #0d1017; border: 1px solid #232938;
      font-size: 11.5px; color: #cbd5e1; line-height: 1.45;
    }
    .sync-card strong { color: #34d399; }
    .sync-card.warn strong { color: #fbbf24; }
    .opacity-row {
      grid-column: span 2; display: flex; align-items: center;
      justify-content: space-between; gap: 10px; padding: 4px 2px;
      font-size: 12px; color: #94a3b8;
    }
    .opacity-row input { width: 130px; accent-color: #e11d48; }
    .qol-back {
      grid-column: span 2; display: inline-flex; align-items: center; justify-content: center;
      min-height: 40px; text-decoration: none; background: #0b0d12; color: #94a3b8;
      border: 1px solid #232938; border-radius: 8px; font-size: 12.5px; font-weight: 600;
    }
    .kbd-hint {
      grid-column: span 2; padding: 7px 9px; border-radius: 8px;
      background: rgba(11, 13, 18, 0.72); border: 1px solid #232938;
      font-size: 11px; color: #94a3b8; line-height: 1.5;
    }
    .kbd-hint strong { color: #e2e8f0; }

    #outer-toast {
      position: fixed;
      top: calc(12px + env(safe-area-inset-top, 0px));
      right: calc(12px + env(safe-area-inset-right, 0px));
      z-index: 999999; pointer-events: none; opacity: 0; max-width: 280px;
      background: rgba(19, 23, 32, 0.94); color: #fda4af;
      border: 1px solid #e11d48; border-radius: 8px; padding: 8px 12px;
      font-size: 12.5px; font-weight: 600; transition: opacity 0.2s;
    }

    /* Consistent Virtual Gamepad Overlay matching MV/MZ Play Shell */
    #vpad-layer {
      position: fixed; inset: 0; z-index: 500000;
      pointer-events: none; opacity: 0.72; transition: opacity 0.15s;
    }
    #vpad-layer.hidden { display: none; }
    .dpad {
      position: fixed;
      left: calc(16px + env(safe-area-inset-left, 0px));
      bottom: calc(20px + env(safe-area-inset-bottom, 0px));
      width: 148px; height: 148px; pointer-events: auto; touch-action: none;
    }
    .dpad-btn {
      position: absolute; width: 48px; height: 48px; border-radius: 12px;
      border: 1.5px solid rgba(255, 255, 255, 0.26); background: rgba(15, 19, 28, 0.78);
      color: #f3f4f6; font-size: 18px; font-weight: 700;
      display: flex; align-items: center; justify-content: center; touch-action: none;
    }
    .dpad-btn.pressed { background: rgba(225, 29, 72, 0.72); border-color: #fb7185; transform: scale(0.94); }
    .dpad-up { top: 0; left: 50px; }
    .dpad-down { bottom: 0; left: 50px; }
    .dpad-left { top: 50px; left: 0; }
    .dpad-right { top: 50px; right: 0; }
    .action-pad {
      position: fixed;
      right: calc(16px + env(safe-area-inset-right, 0px));
      bottom: calc(20px + env(safe-area-inset-bottom, 0px));
      display: grid; grid-template-columns: 56px 56px; gap: 12px;
      pointer-events: auto; touch-action: none;
    }
    .act-btn {
      width: 56px; height: 56px; border-radius: 50%;
      border: 1.5px solid rgba(255, 255, 255, 0.28); background: rgba(15, 19, 28, 0.8);
      color: #f3f4f6; font-size: 12px; font-weight: 700;
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      line-height: 1.15; touch-action: none;
    }
    .act-btn small { font-size: 9.5px; opacity: 0.75; font-weight: 500; }
    .act-btn.ok-btn { background: rgba(225, 29, 72, 0.72); border-color: #fb7185; }
    .act-btn.pressed, .act-btn.latched { background: rgba(225, 29, 72, 0.92); border-color: #fff; transform: scale(0.94); }
    @media (hover: hover) and (pointer: fine) and (min-width: 901px) {
      #vpad-toggle { display: none; }
    }
  </style>
</head>
<body>
  ${stageHtml}

  <div id="outer-qol">
    <div class="dock-row">
      <button id="qol-toggle" class="dock-btn" type="button" aria-label="展開選單與設定" title="展開遠端遊玩控制、存檔與快捷鍵選單">Q</button>
      <button id="speed-toggle" class="dock-btn" type="button" aria-label="切換快進模式" title="一鍵切換快進對話 (Ctrl)">快進</button>
      <button id="vpad-toggle" class="dock-btn" type="button" aria-label="切換虛擬手把" title="顯示或隱藏觸控虛擬手把">手把</button>
    </div>
    <div id="qol-panel">
      <div class="sync-card" id="sync-status-box">
        存檔同步 (${engineLabel})：<strong id="sync-state-label">已就緒 (${initialSaves} 筆)</strong>
        <div id="sync-detail-label" style="margin-top:2px;color:#94a3b8">${isDesktopStream ? '遊玩存檔即時寫入主機遊戲資料夾' : '瀏覽器即時遊玩並可一鍵備份主機存檔'}</div>
      </div>
      <button class="qol-btn qol-span2" type="button" id="btn-sync-now">立即備份／同步主機存檔</button>
      ${engineControlsHtml}
      ${novelPdfBtnHtml}
      <button class="qol-btn" type="button" id="btn-fullscreen">切換全螢幕</button>
      <button class="qol-btn" type="button" id="btn-vpad-panel-toggle">顯示虛擬手把</button>
      <div class="opacity-row" id="vpad-opacity-row">
        <span>手把透明度</span>
        <input type="range" id="vpad-opacity" min="25" max="100" value="72" aria-label="虛擬手把透明度" />
      </div>
      <div class="kbd-hint">${kbdHintText}</div>
      <button class="qol-btn qol-span2" type="button" id="btn-stream-ai-repair" title="將目前遊戲回報至主機 AI 修復面板排查腳本報錯或漏翻">AI 診斷與修復</button>
      <a class="qol-back" href="/lan/">返回遊戲書庫</a>
    </div>
  </div>

  <!-- Consistent Mobile Virtual Gamepad -->
  <div id="vpad-layer" aria-label="虛擬遊戲手把">
    <div class="dpad">
      <button type="button" class="dpad-btn dpad-up" data-input="up" data-key="ArrowUp" data-keycode="38" aria-label="上">▲</button>
      <button type="button" class="dpad-btn dpad-down" data-input="down" data-key="ArrowDown" data-keycode="40" aria-label="下">▼</button>
      <button type="button" class="dpad-btn dpad-left" data-input="left" data-key="ArrowLeft" data-keycode="37" aria-label="左">◀</button>
      <button type="button" class="dpad-btn dpad-right" data-input="right" data-key="ArrowRight" data-keycode="39" aria-label="右">▶</button>
    </div>
    <div class="action-pad">
      <button type="button" class="act-btn" data-input="control" data-key="Control" data-keycode="17" data-latch="1" aria-label="快進對話">快進<small>Ctrl</small></button>
      <button type="button" class="act-btn" data-input="shift" data-key="Shift" data-keycode="16" aria-label="加速">加速<small>Shift</small></button>
      <button type="button" class="act-btn" data-input="escape" data-key="Escape" data-keycode="27" aria-label="選單或右鍵">選單<small>${isAdvLike ? '右鍵' : 'ESC'}</small></button>
      <button type="button" class="act-btn ok-btn" data-input="ok" data-key="Enter" data-keycode="13" aria-label="確定">確定<small>Enter</small></button>
    </div>
  </div>

  <div id="outer-toast" role="status" aria-live="polite"></div>

  <script>
    (function () {
      var GAME_ID = ${JSON.stringify(gid)};
      var IS_DESKTOP_STREAM = ${isDesktopStream ? 'true' : 'false'};
      var IS_ADV_LIKE = ${isAdvLike ? 'true' : 'false'};
      var API_BASE = "/api/remote_play/" + encodeURIComponent(GAME_ID);

      var frame = document.getElementById("game-frame");
      var stage = document.getElementById("stream-stage");
      var canvas = document.getElementById("stream-canvas");
      var overlay = document.getElementById("stream-overlay");
      var overlayMsg = document.getElementById("stream-overlay-msg");
      var toggleBtn = document.getElementById("qol-toggle");
      var speedToggleBtn = document.getElementById("speed-toggle");
      var vpadToggleBtn = document.getElementById("vpad-toggle");
      var vpadLayer = document.getElementById("vpad-layer");
      var vpadPanelToggleBtn = document.getElementById("btn-vpad-panel-toggle");
      var vpadOpacityRow = document.getElementById("vpad-opacity-row");
      var opacitySlider = document.getElementById("vpad-opacity");
      var panel = document.getElementById("qol-panel");
      var fullscreenBtn = document.getElementById("btn-fullscreen");
      var toastEl = document.getElementById("outer-toast");
      var syncStateEl = document.getElementById("sync-state-label");
      var syncDetailEl = document.getElementById("sync-detail-label");
      var streamStateEl = document.getElementById("stream-state-label");
      var streamDetailEl = document.getElementById("stream-detail-label");
      var skipPanelBtn = document.getElementById("btn-act-skip");
      var toastTimer = null;

      function showOuterToast(msg) {
        if (!toastEl) return;
        toastEl.textContent = msg;
        toastEl.style.opacity = "1";
        clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { toastEl.style.opacity = "0"; }, 2600);
      }

      function focusPlaySurface() {
        try {
          if (frame) {
            frame.focus();
            if (frame.contentWindow) frame.contentWindow.focus();
          } else if (stage) {
            stage.focus();
          }
        } catch (_) {}
      }

      function postRemote(subPath, payload) {
        return fetch(API_BASE + subPath, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Requested-With": "FapTool" },
          body: JSON.stringify(payload || {})
        }).then(function (r) { return r.json().catch(function () { return {}; }); });
      }

      function sendRemoteInput(ev) {
        if (!IS_DESKTOP_STREAM) return Promise.resolve();
        return postRemote("/input", ev).catch(function () {});
      }

      function dispatchWebKey(keyName, keyCode, pressed) {
        if (!frame) return;
        try {
          var cw = frame.contentWindow;
          if (!cw) return;
          var evtName = pressed ? "keydown" : "keyup";
          var makeEvt = function () {
            var e = new cw.KeyboardEvent(evtName, {
              key: keyName, code: keyName, keyCode: keyCode, which: keyCode,
              bubbles: true, cancelable: true
            });
            try {
              Object.defineProperty(e, "keyCode", { get: function () { return keyCode; } });
              Object.defineProperty(e, "which", { get: function () { return keyCode; } });
            } catch (_) {}
            return e;
          };
          cw.document.dispatchEvent(makeEvt());
          cw.dispatchEvent(makeEvt());
          var cnv = cw.document.querySelector("canvas");
          if (cnv) cnv.dispatchEvent(makeEvt());
        } catch (_) {}
      }

      function sendUnifiedKey(keyName, keyCode, pressed) {
        if (IS_DESKTOP_STREAM) {
          sendRemoteInput({ type: pressed ? "key_down" : "key_up", key: keyName });
        } else {
          dispatchWebKey(keyName, keyCode, pressed);
        }
      }

      // Consistent Virtual Gamepad visibility & opacity persistence
      var isTouchViewport = window.matchMedia("(pointer: coarse)").matches || window.innerWidth <= 900;
      var savedVpadPref = null;
      try { savedVpadPref = localStorage.getItem("faptool_vpad_visible"); } catch (_) {}
      var vpadVisible = savedVpadPref !== null ? savedVpadPref === "1" : isTouchViewport;

      function applyVpadVisibility() {
        vpadLayer.classList.toggle("hidden", !vpadVisible);
        vpadToggleBtn.classList.toggle("active", vpadVisible);
        if (vpadPanelToggleBtn) vpadPanelToggleBtn.textContent = vpadVisible ? "隱藏虛擬手把" : "顯示虛擬手把";
        if (vpadOpacityRow) vpadOpacityRow.style.display = vpadVisible ? "flex" : "none";
        try { localStorage.setItem("faptool_vpad_visible", vpadVisible ? "1" : "0"); } catch (_) {}
        if (IS_DESKTOP_STREAM && typeof fitStreamCanvasToViewport === "function") {
          fitStreamCanvasToViewport();
        }
      }
      applyVpadVisibility();

      toggleBtn.addEventListener("click", function () {
        var willOpen = !panel.classList.contains("open");
        panel.classList.toggle("open", willOpen);
        if (!willOpen) focusPlaySurface();
      });
      vpadToggleBtn.addEventListener("click", function () {
        vpadVisible = !vpadVisible;
        applyVpadVisibility();
        focusPlaySurface();
      });
      if (vpadPanelToggleBtn) {
        vpadPanelToggleBtn.addEventListener("click", function () {
          vpadVisible = !vpadVisible;
          applyVpadVisibility();
          focusPlaySurface();
        });
      }
      try {
        var savedOpacity = localStorage.getItem("faptool_vpad_opacity");
        if (savedOpacity !== null) {
          var numOp = Math.max(25, Math.min(100, Number(savedOpacity) || 72));
          opacitySlider.value = String(numOp);
          vpadLayer.style.opacity = String(numOp / 100);
        }
      } catch (_) {}
      opacitySlider.addEventListener("input", function () {
        var numOp = Math.max(25, Math.min(100, Number(opacitySlider.value) || 72));
        vpadLayer.style.opacity = String(numOp / 100);
        try { localStorage.setItem("faptool_vpad_opacity", String(numOp)); } catch (_) {}
      });

      document.addEventListener("pointerdown", function (e) {
        if (!panel.classList.contains("open")) return;
        var qolRoot = document.getElementById("outer-qol");
        if (qolRoot && !qolRoot.contains(e.target)) {
          panel.classList.remove("open");
          focusPlaySurface();
        }
      });

      // Fast-forward Ctrl latch shared by dock button, Q drawer button, and virtual gamepad
      var latchedCtrl = false;
      function setCtrlLatch(next) {
        latchedCtrl = Boolean(next);
        if (speedToggleBtn) speedToggleBtn.classList.toggle("active", latchedCtrl);
        if (skipPanelBtn) {
          skipPanelBtn.classList.toggle("active", latchedCtrl);
          skipPanelBtn.textContent = latchedCtrl ? "快進：開 (Ctrl)" : "快進：關 (Ctrl)";
        }
        var vpadCtrl = document.querySelector('#vpad-layer [data-input="control"]');
        if (vpadCtrl) vpadCtrl.classList.toggle("latched", latchedCtrl);
        sendUnifiedKey("Control", 17, latchedCtrl);
        showOuterToast(latchedCtrl ? "快進模式：開啟" : "快進模式：關閉");
      }
      if (speedToggleBtn) speedToggleBtn.addEventListener("click", function () { setCtrlLatch(!latchedCtrl); focusPlaySurface(); });
      if (skipPanelBtn) skipPanelBtn.addEventListener("click", function () { setCtrlLatch(!latchedCtrl); focusPlaySurface(); });

      // Fullscreen toggle
      document.addEventListener("fullscreenchange", function () {
        if (fullscreenBtn) fullscreenBtn.textContent = document.fullscreenElement ? "退出全螢幕" : "切換全螢幕";
        setTimeout(focusPlaySurface, 60);
      });
      if (fullscreenBtn) {
        fullscreenBtn.addEventListener("click", function () {
          var docEl = document.documentElement;
          if (!document.fullscreenElement) {
            if (docEl.requestFullscreen) docEl.requestFullscreen().catch(function () {});
            else showOuterToast("iOS Safari 請使用「加入主畫面」進入全螢幕");
          } else if (document.exitFullscreen) {
            document.exitFullscreen().catch(function () {});
          }
          focusPlaySurface();
        });
      }

      // Universal Save Sync / Backup button
      var syncNowBtn = document.getElementById("btn-sync-now");
      if (syncNowBtn) {
        syncNowBtn.addEventListener("click", function () {
          syncNowBtn.disabled = true;
          syncNowBtn.textContent = "備份同步中...";
          fetch("/api/saves/" + encodeURIComponent(GAME_ID) + "/backup", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json", "X-Requested-With": "FapTool" },
            body: "{}"
          })
            .then(function (r) { return r.json(); })
            .then(function (res) {
              var cnt = Number(res.count || 0);
              if (syncStateEl) syncStateEl.textContent = "已同步 (" + cnt + " 筆)";
              if (syncDetailEl) {
                syncDetailEl.textContent = res.copiedFiles > 0
                  ? ("已建立主機存檔備份快照 (" + res.copiedFiles + " 檔)")
                  : "主機存檔狀態已更新";
              }
              showOuterToast(res.copiedFiles > 0 ? ("已備份主機存檔共 " + res.copiedFiles + " 檔") : ("主機目前共 " + cnt + " 筆存檔"));
            })
            .catch(function (err) {
              showOuterToast("存檔同步失敗：" + err);
            })
            .finally(function () {
              syncNowBtn.disabled = false;
              syncNowBtn.textContent = "立即備份／同步主機存檔";
              focusPlaySurface();
            });
        });
      }

      // Quick Q-panel action buttons
      var btnSpace = document.getElementById("btn-act-space");
      if (btnSpace) {
        btnSpace.addEventListener("click", function () {
          panel.classList.remove("open");
          if (IS_DESKTOP_STREAM) sendRemoteInput({ type: "key_tap", key: "Enter" });
          else { dispatchWebKey("Enter", 13, true); setTimeout(function () { dispatchWebKey("Enter", 13, false); }, 60); }
          focusPlaySurface();
        });
      }
      var btnEsc = document.getElementById("btn-act-esc");
      if (btnEsc) {
        btnEsc.addEventListener("click", function () {
          panel.classList.remove("open");
          if (IS_DESKTOP_STREAM) sendRemoteInput({ type: "key_tap", key: "Escape" });
          else { dispatchWebKey("Escape", 27, true); setTimeout(function () { dispatchWebKey("Escape", 27, false); }, 60); }
          focusPlaySurface();
        });
      }
      var btnReload = document.getElementById("btn-act-reload");
      if (btnReload && frame) {
        btnReload.addEventListener("click", function () {
          panel.classList.remove("open");
          frame.src = frame.src;
          showOuterToast("已重新載入遊戲");
        });
      }
      var btnStreamAiRepair = document.getElementById("btn-stream-ai-repair");
      if (btnStreamAiRepair) {
        btnStreamAiRepair.addEventListener("click", function () {
          btnStreamAiRepair.disabled = true;
          fetch("/api/games/" + encodeURIComponent(GAME_ID) + "/incidents", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json", "X-Requested-With": "FapTool" },
            body: JSON.stringify({
              error_title: "遊玩現場診斷與漏翻回報 (" + ${JSON.stringify(engineLabel)} + ")",
              error_report: "使用者於遊玩選單送交 AI 診斷請求（引擎：" + ${JSON.stringify(engineLabel)} + "，狀態：" + (streamStateEl ? streamStateEl.textContent : "執行中") + "）"
            })
          })
            .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, data: d }; }); })
            .then(function (res) {
              panel.classList.remove("open");
              if (!res.ok) {
                showOuterToast((res.data && res.data.error) || "送交 AI 修復失敗");
                return;
              }
              if (res.data && res.data.is_local_admin && res.data.incident && res.data.incident.id) {
                window.location.assign("/?tab=agent&incident=" + encodeURIComponent(res.data.incident.id));
              } else {
                showOuterToast("已送交主機 AI 修復佇列，請於電腦端工作台確認套用");
              }
            })
            .catch(function (err) {
              showOuterToast("送交失敗：" + err);
            })
            .finally(function () {
              btnStreamAiRepair.disabled = false;
            });
        });
      }

      // Virtual Gamepad binding (consistent across all engines)
      var activeHoldReleasers = [];
      function releaseAllVpadHolds() {
        for (var i = 0; i < activeHoldReleasers.length; i++) {
          try { activeHoldReleasers[i](); } catch (_) {}
        }
        if (latchedCtrl) setCtrlLatch(false);
      }
      window.addEventListener("blur", releaseAllVpadHolds);
      document.addEventListener("visibilitychange", function () {
        if (document.visibilityState !== "visible") releaseAllVpadHolds();
      });

      document.querySelectorAll("#vpad-layer [data-input]").forEach(function (btn) {
        var inputName = btn.getAttribute("data-input");
        var keyName = btn.getAttribute("data-key");
        var keyCode = Number(btn.getAttribute("data-keycode") || 0);
        var isLatch = btn.getAttribute("data-latch") === "1";

        if (isLatch) {
          btn.addEventListener("pointerdown", function (e) {
            e.preventDefault();
            setCtrlLatch(!latchedCtrl);
          });
          return;
        }
        if (IS_DESKTOP_STREAM && IS_ADV_LIKE && inputName === "escape") {
          btn.addEventListener("pointerdown", function (e) {
            e.preventDefault();
            btn.classList.add("pressed");
            sendRemoteInput({ type: "click", x: 0.5, y: 0.5, button: "right" });
            setTimeout(function () { btn.classList.remove("pressed"); }, 140);
          });
          return;
        }

        var isHeld = false;
        var releaseHold = function () {
          if (!isHeld) return;
          isHeld = false;
          btn.classList.remove("pressed");
          sendUnifiedKey(keyName, keyCode, false);
        };
        activeHoldReleasers.push(releaseHold);

        btn.addEventListener("pointerdown", function (e) {
          e.preventDefault();
          if (btn.setPointerCapture) { try { btn.setPointerCapture(e.pointerId); } catch (_) {} }
          isHeld = true;
          btn.classList.add("pressed");
          sendUnifiedKey(keyName, keyCode, true);
        });
        btn.addEventListener("pointerup", function (e) { e.preventDefault(); releaseHold(); });
        btn.addEventListener("pointercancel", function () { releaseHold(); });
        btn.addEventListener("lostpointercapture", releaseHold);
      });

      // PC Keyboard forwarding
      window.addEventListener("keydown", function (e) {
        if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return;
        if (e.key === "Escape" && panel.classList.contains("open")) {
          e.preventDefault();
          panel.classList.remove("open");
          focusPlaySurface();
          return;
        }
        if (panel.classList.contains("open")) return;
        if (IS_DESKTOP_STREAM) {
          if (["ArrowUp","ArrowDown","ArrowLeft","ArrowRight"," ","Enter","Escape","Tab","PageUp","PageDown"].indexOf(e.key) !== -1) {
            e.preventDefault();
          }
          if (!e.repeat) sendRemoteInput({ type: "key_down", key: e.key, code: e.code });
        } else {
          dispatchWebKey(e.key, e.keyCode || 0, true);
          if (["ArrowUp","ArrowDown","ArrowLeft","ArrowRight"," ","Enter","Escape"].indexOf(e.key) !== -1) {
            e.preventDefault();
          }
        }
      });
      window.addEventListener("keyup", function (e) {
        if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return;
        if (panel.classList.contains("open")) return;
        if (IS_DESKTOP_STREAM) {
          sendRemoteInput({ type: "key_up", key: e.key, code: e.code });
        } else {
          dispatchWebKey(e.key, e.keyCode || 0, false);
        }
      });

      if (!IS_DESKTOP_STREAM) {
        if (frame) {
          frame.addEventListener("load", function () { setTimeout(focusPlaySurface, 80); });
        }
        return;
      }

      // ---- Desktop Native Remote Streaming Client (Long-Poll JPEG Canvas + Touch/Mouse/Wheel) ----
      var ctx2d = canvas ? canvas.getContext("2d") : null;
      var lastSeq = 0;
      var streamStopped = false;
      var frameW = 1280;
      var frameH = 720;
      var fpsCount = 0;
      var fpsStamp = Date.now();
      var measuredFps = 0;

      function setOverlayState(visible, message) {
        if (overlay) overlay.classList.toggle("visible", Boolean(visible));
        if (overlayMsg && message) overlayMsg.textContent = message;
      }

      function updateStreamHud(st) {
        if (!st) return;
        if (typeof st.save_count === "number" && syncStateEl) {
          syncStateEl.textContent = "已就緒 (" + st.save_count + " 筆)";
        }
        if (streamStateEl) {
          if (!st.platform_supported) streamStateEl.textContent = "需 Windows 主機";
          else if (st.phase === "streaming") streamStateEl.textContent = "即時串流中" + (measuredFps ? " · " + measuredFps + " FPS" : "");
          else if (st.phase === "waiting_window") streamStateEl.textContent = "等待遊戲視窗...";
          else if (st.phase === "launching") streamStateEl.textContent = "啟動主機遊戲中...";
          else if (st.phase === "error") streamStateEl.textContent = "串流異常";
          else streamStateEl.textContent = "尚未啟動";
        }
        if (streamDetailEl && st.width > 0 && st.height > 0) {
          streamDetailEl.textContent = "畫面 " + st.width + "×" + st.height + " · " + (st.exe_name || "主機遊戲") + " · 雙指點一下＝右鍵";
        }
      }

      function computeCanvasDisplayRect() {
        if (!canvas) return { x: 0, y: 0, w: 1, h: 1 };
        var r = canvas.getBoundingClientRect();
        var aspect = frameW / Math.max(1, frameH);
        var boxAspect = r.width / Math.max(1, r.height);
        var dw = r.width;
        var dh = r.height;
        var dx = r.left;
        var dy = r.top;
        if (boxAspect > aspect) {
          dw = r.height * aspect;
          dx = r.left + (r.width - dw) / 2;
        } else {
          dh = r.width / aspect;
          dy = r.top + (r.height - dh) / 2;
        }
        return { x: dx, y: dy, w: Math.max(1, dw), h: Math.max(1, dh) };
      }

      function toNormalizedCoords(clientX, clientY) {
        var rect = computeCanvasDisplayRect();
        var nx = (clientX - rect.x) / rect.w;
        var ny = (clientY - rect.y) / rect.h;
        return {
          x: Math.max(0, Math.min(1, nx)),
          y: Math.max(0, Math.min(1, ny))
        };
      }

      if (canvas) {
        var activePointers = new Map();
        var twoFingerRightClickDone = false;
        var lastMoveSent = 0;

        canvas.addEventListener("contextmenu", function (e) { e.preventDefault(); });

        canvas.addEventListener("pointerdown", function (e) {
          e.preventDefault();
          focusPlaySurface();
          activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
          if (e.pointerType === "touch" && activePointers.size === 2) {
            twoFingerRightClickDone = true;
            var pt2 = toNormalizedCoords(e.clientX, e.clientY);
            sendRemoteInput({ type: "click", x: pt2.x, y: pt2.y, button: "right" });
            showOuterToast("已傳送右鍵選單");
            return;
          }
          if (e.pointerType === "mouse") {
            var btnName = e.button === 2 ? "right" : (e.button === 1 ? "middle" : "left");
            var pt = toNormalizedCoords(e.clientX, e.clientY);
            sendRemoteInput({ type: "mouse_down", x: pt.x, y: pt.y, button: btnName });
          }
        });

        canvas.addEventListener("pointermove", function (e) {
          if (e.pointerType !== "mouse" && !activePointers.has(e.pointerId)) return;
          var now = Date.now();
          if (now - lastMoveSent < 45) return;
          lastMoveSent = now;
          var pt = toNormalizedCoords(e.clientX, e.clientY);
          sendRemoteInput({ type: "mouse_move", x: pt.x, y: pt.y });
        });

        canvas.addEventListener("pointerup", function (e) {
          e.preventDefault();
          var wasTracked = activePointers.has(e.pointerId);
          activePointers.delete(e.pointerId);
          if (e.pointerType === "touch") {
            if (activePointers.size === 0) {
              if (twoFingerRightClickDone) {
                twoFingerRightClickDone = false;
              } else if (wasTracked) {
                var ptT = toNormalizedCoords(e.clientX, e.clientY);
                sendRemoteInput({ type: "click", x: ptT.x, y: ptT.y, button: "left" });
              }
            }
            return;
          }
          var btnName = e.button === 2 ? "right" : (e.button === 1 ? "middle" : "left");
          var ptM = toNormalizedCoords(e.clientX, e.clientY);
          sendRemoteInput({ type: "mouse_up", x: ptM.x, y: ptM.y, button: btnName });
        });

        canvas.addEventListener("pointercancel", function (e) {
          activePointers.delete(e.pointerId);
          if (activePointers.size === 0) twoFingerRightClickDone = false;
        });

        canvas.addEventListener("wheel", function (e) {
          e.preventDefault();
          var pt = toNormalizedCoords(e.clientX, e.clientY);
          sendRemoteInput({ type: "wheel", x: pt.x, y: pt.y, deltaY: Math.round(e.deltaY) });
        }, { passive: false });
      }

      // Desktop stream controls in Q panel
      var autoCloseOnLeave = true;
      try {
        var savedAc = localStorage.getItem("faptool_stream_autoclose");
        if (savedAc !== null) autoCloseOnLeave = savedAc === "1";
      } catch (_) {}
      var btnAutoClose = document.getElementById("btn-act-autoclose");
      function renderAutoCloseBtn() {
        if (!btnAutoClose) return;
        btnAutoClose.classList.toggle("active", autoCloseOnLeave);
        btnAutoClose.textContent = autoCloseOnLeave ? "離開自動關遊戲：開" : "離開自動關遊戲：關";
      }
      renderAutoCloseBtn();
      if (btnAutoClose) {
        btnAutoClose.addEventListener("click", function () {
          autoCloseOnLeave = !autoCloseOnLeave;
          try { localStorage.setItem("faptool_stream_autoclose", autoCloseOnLeave ? "1" : "0"); } catch (_) {}
          renderAutoCloseBtn();
          postRemote("/settings", { auto_close_on_leave: autoCloseOnLeave }).catch(function () {});
          showOuterToast(autoCloseOnLeave ? "手機關閉／離開後將自動關閉主機遊戲" : "已關閉自動關遊戲（主機將保持開啟）");
          focusPlaySurface();
        });
      }

      var btnKrkrCg = document.getElementById("btn-act-krkr-cg");
      if (btnKrkrCg) {
        btnKrkrCg.addEventListener("click", function () {
          panel.classList.remove("open");
          sendRemoteInput({ type: "key_tap", key: "F8", code: "F8" });
          showOuterToast("已觸發 KiriKiri 全CG切換 (F8，再按一次可還原)");
          focusPlaySurface();
        });
      }

      var btnRightClick = document.getElementById("btn-act-rightclick");
      if (btnRightClick) {
        btnRightClick.addEventListener("click", function () {
          panel.classList.remove("open");
          sendRemoteInput({ type: "click", x: 0.5, y: 0.5, button: "right" });
          showOuterToast("已傳送右鍵選單");
          focusPlaySurface();
        });
      }
      var btnFocus = document.getElementById("btn-act-focus");
      if (btnFocus) {
        btnFocus.addEventListener("click", function () {
          postRemote("/focus", {}).then(function () { showOuterToast("已喚醒主機遊戲視窗"); });
          focusPlaySurface();
        });
      }
      var btnRestart = document.getElementById("btn-act-restart");
      if (btnRestart) {
        btnRestart.addEventListener("click", function () {
          panel.classList.remove("open");
          startRemoteHostStream(true);
        });
      }
      var btnRetry = document.getElementById("btn-stream-retry");
      if (btnRetry) {
        btnRetry.addEventListener("click", function () { startRemoteHostStream(false); });
      }
      var manualHostClosed = false;
      var btnCloseHost = document.getElementById("btn-act-close-host");
      if (btnCloseHost) {
        btnCloseHost.addEventListener("click", function () {
          manualHostClosed = true;
          postRemote("/stop", { close_game: true }).then(function () {
            panel.classList.remove("open");
            setOverlayState(true, "已關閉主機遊戲視窗並停止遠端串流。");
            showOuterToast("已關閉主機遊戲視窗");
          });
        });
      }

      document.querySelectorAll(".quality-btn").forEach(function (qBtn) {
        qBtn.addEventListener("click", function () {
          document.querySelectorAll(".quality-btn").forEach(function (b) { b.classList.remove("active"); });
          qBtn.classList.add("active");
          postRemote("/quality", {
            fps: Number(qBtn.getAttribute("data-fps") || 15),
            quality: Number(qBtn.getAttribute("data-q") || 68),
            maxWidth: Number(qBtn.getAttribute("data-w") || 960)
          }).then(function () { showOuterToast("已切換串流畫質：" + qBtn.textContent); });
          focusPlaySurface();
        });
      });

      function fitStreamCanvasToViewport() {
        if (!stage || !canvas) return;
        var vw = window.innerWidth || document.documentElement.clientWidth || 1;
        var vh = window.innerHeight || document.documentElement.clientHeight || 1;
        var padTop = 0;
        var padBottom = 0;

        if (vh > vw && vpadVisible) {
          try {
            var dockRow = document.querySelector("#outer-qol .dock-row");
            if (dockRow) {
              var dr = dockRow.getBoundingClientRect();
              if (dr.bottom > 0 && dr.bottom < vh * 0.35) padTop = Math.ceil(dr.bottom + 6);
            }
            var dpad = vpadLayer ? vpadLayer.querySelector(".dpad") : null;
            var apad = vpadLayer ? vpadLayer.querySelector(".action-pad") : null;
            var minVpadTop = vh;
            if (dpad) {
              var dpR = dpad.getBoundingClientRect();
              if (dpR.height > 0) minVpadTop = Math.min(minVpadTop, dpR.top);
            }
            if (apad) {
              var apR = apad.getBoundingClientRect();
              if (apR.height > 0) minVpadTop = Math.min(minVpadTop, apR.top);
            }
            if (minVpadTop > padTop + 120 && minVpadTop < vh) {
              padBottom = Math.max(0, Math.ceil(vh - minVpadTop + 6));
            }
          } catch (_) {}
        }

        stage.style.paddingTop = padTop + "px";
        stage.style.paddingBottom = padBottom + "px";

        var availW = Math.max(1, vw);
        var availH = Math.max(1, vh - padTop - padBottom);
        var aspect = frameW / Math.max(1, frameH);
        var drawW = availW;
        var drawH = drawW / aspect;
        if (drawH > availH) {
          drawH = availH;
          drawW = drawH * aspect;
        }
        canvas.style.width = Math.max(1, Math.round(drawW)) + "px";
        canvas.style.height = Math.max(1, Math.round(drawH)) + "px";
      }

      window.addEventListener("resize", fitStreamCanvasToViewport);
      window.addEventListener("orientationchange", function () {
        setTimeout(fitStreamCanvasToViewport, 80);
      });
      fitStreamCanvasToViewport();

      function drawBlobToCanvas(blob) {
        if (!canvas || !ctx2d) return Promise.resolve();
        if (typeof createImageBitmap === "function") {
          return createImageBitmap(blob).then(function (bmp) {
            var dimsChanged = (canvas.width !== bmp.width || canvas.height !== bmp.height || frameW !== bmp.width || frameH !== bmp.height);
            if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
              canvas.width = bmp.width;
              canvas.height = bmp.height;
            }
            frameW = bmp.width;
            frameH = bmp.height;
            if (dimsChanged) fitStreamCanvasToViewport();
            ctx2d.drawImage(bmp, 0, 0);
            if (typeof bmp.close === "function") bmp.close();
          });
        }
        return new Promise(function (resolve) {
          var url = URL.createObjectURL(blob);
          var img = new Image();
          img.onload = function () {
            var dimsChanged = (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight || frameW !== img.naturalWidth || frameH !== img.naturalHeight);
            if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) {
              canvas.width = img.naturalWidth;
              canvas.height = img.naturalHeight;
            }
            frameW = img.naturalWidth;
            frameH = img.naturalHeight;
            if (dimsChanged) fitStreamCanvasToViewport();
            ctx2d.drawImage(img, 0, 0);
            URL.revokeObjectURL(url);
            resolve();
          };
          img.onerror = function () { URL.revokeObjectURL(url); resolve(); };
          img.src = url;
        });
      }

      function pollNextFrameLoop() {
        if (streamStopped) return;
        fetch(API_BASE + "/frame?after=" + lastSeq + "&timeout=2500", {
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
          headers: { "X-Requested-With": "FapTool" }
        })
          .then(function (res) {
            if (res.status === 401) {
              window.location.replace("/unlock?next=" + encodeURIComponent(window.location.pathname));
              streamStopped = true;
              return null;
            }
            if (res.status === 204) return null;
            if (!res.ok) throw new Error("HTTP " + res.status);
            var seqHdr = Number(res.headers.get("X-Frame-Seq") || 0);
            if (seqHdr > lastSeq) lastSeq = seqHdr;
            return res.blob();
          })
          .then(function (blob) {
            if (!blob || streamStopped) return;
            setOverlayState(false);
            fpsCount++;
            var now = Date.now();
            if (now - fpsStamp >= 1000) {
              measuredFps = Math.round((fpsCount * 1000) / (now - fpsStamp));
              fpsCount = 0;
              fpsStamp = now;
              if (streamStateEl) streamStateEl.textContent = "即時串流中 · " + measuredFps + " FPS";
            }
            return drawBlobToCanvas(blob);
          })
          .catch(function () {
            return new Promise(function (r) { setTimeout(r, 900); });
          })
          .finally(function () {
            if (!streamStopped) setTimeout(pollNextFrameLoop, 10);
          });
      }

      var pollStarted = false;
      function startRemoteHostStream(forceRestart) {
        manualHostClosed = false;
        lastSeq = 0;
        setOverlayState(
          true,
          forceRestart
            ? "正在安全關閉舊程序並重新啟動主機遊戲..."
            : "正在主機電腦免轉區啟動遊戲並建立遠端畫面串流..."
        );
        postRemote("/start", {
          fps: 15,
          quality: 68,
          maxWidth: 960,
          force_restart: Boolean(forceRestart),
          auto_close_on_leave: autoCloseOnLeave
        })
          .then(function (st) {
            updateStreamHud(st);
            if (st.error && !st.platform_supported) {
              setOverlayState(true, st.error + "。您仍可點擊左上角 Q 開啟選單、管理存檔或閱讀小說 PDF。");
              return;
            }
            if (st.error) {
              setOverlayState(true, "串流啟動提示：" + st.error);
              return;
            }
            setOverlayState(true, st.detail || "主機遊戲啟動中，正在偵測遊戲視窗並傳回第一幀畫面...");
            if (!pollStarted) {
              pollStarted = true;
              pollNextFrameLoop();
            }
          })
          .catch(function (err) {
            setOverlayState(true, "無法啟動遠端串流：" + err);
          });
      }

      // Refresh stream & save metadata every 2.5s so waiting progress & any host errors surface promptly
      var metaTimer = setInterval(function () {
        if (streamStopped || document.visibilityState !== "visible") return;
        fetch(API_BASE + "/status", { credentials: "same-origin", cache: "no-store" })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (st) {
            if (!st) return;
            updateStreamHud(st);
            if (st.running && !pollStarted) {
              pollStarted = true;
              pollNextFrameLoop();
            }
            if (st.running && st.phase !== "streaming" && !st.has_frame && st.detail && overlay && overlay.classList.contains("visible")) {
              setOverlayState(true, st.detail);
            }
            if (!st.running && !manualHostClosed && st.platform_supported) {
              setOverlayState(true, st.error ? ("主機串流中斷：" + st.error) : "主機畫面擷取已停止，請點擊下方「啟動／重新連線」。");
            }
          })
          .catch(function () {});
      }, 2500);

      var leaveNotified = false;
      function notifyClientLeaveBeacon() {
        if (leaveNotified || manualHostClosed) return;
        leaveNotified = true;
        streamStopped = true;
        clearInterval(metaTimer);
        var url = API_BASE + "/leave";
        try {
          if (navigator.sendBeacon) {
            navigator.sendBeacon(url, new Blob(["{}"], { type: "application/json" }));
            return;
          }
        } catch (_) {}
        try {
          fetch(url, {
            method: "POST",
            credentials: "same-origin",
            keepalive: true,
            headers: { "Content-Type": "application/json", "X-Requested-With": "FapTool" },
            body: "{}"
          }).catch(function () {});
        } catch (_) {}
      }

      window.addEventListener("pagehide", notifyClientLeaveBeacon);
      window.addEventListener("beforeunload", notifyClientLeaveBeacon);
      document.querySelectorAll('a[href="/lan/"]').forEach(function (lnk) {
        lnk.addEventListener("click", notifyClientLeaveBeacon);
      });

      startRemoteHostStream(false);
    })();
  </script>
</body>
</html>`;
}

export function renderPlayShellHtml(
  gid: string,
  title: string,
  opts: PlayShellOptions = {},
): string {
  const safeGid = escapeHtml(gid);
  const safeTitle = escapeHtml(title || 'FapTool Game');
  const engine = String(opts.engine || 'MV/MZ').trim();
  const initialSaves = Number(opts.initialSaveCount || 0);
  const hasNovelPdf = Boolean(opts.hasNovelPdf);

  if (isDesktopRemoteStreamEngine(engine)) {
    return renderUnifiedRemotePlayShellHtml(gid, title, {
      engine,
      initialSaveCount: initialSaves,
      hasNovelPdf,
      mode: 'desktop_stream',
    });
  }
  if (engine === 'Unity-WebGL' || engine === 'TyranoScript') {
    return renderUnifiedRemotePlayShellHtml(gid, title, {
      engine,
      initialSaveCount: initialSaves,
      hasNovelPdf,
      mode: 'web_html5',
    });
  }
  const engineLabel = escapeHtml(engine || 'MV/MZ');
  return `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover" />
  <meta name="theme-color" content="#000000" />
  <meta name="mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />
  <title>${safeTitle} · FapTool</title>
  <style>
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      overscroll-behavior: none;
      background: #000;
      user-select: none;
      -webkit-user-select: none;
      font-family: "Plus Jakarta Sans", "Noto Sans TC", system-ui, sans-serif;
    }
    #game-frame {
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100%;
      border: none;
      background: #000;
      z-index: 1;
    }

    /* Top-left compact floating dock */
    #outer-qol {
      position: fixed;
      top: calc(10px + env(safe-area-inset-top, 0px));
      left: calc(10px + env(safe-area-inset-left, 0px));
      z-index: 999999;
      touch-action: manipulation;
    }
    .dock-row {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .dock-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 44px;
      height: 44px;
      padding: 0 12px;
      border-radius: 22px;
      border: 1.5px solid rgba(255, 255, 255, 0.22);
      background: rgba(11, 13, 18, 0.84);
      backdrop-filter: blur(8px);
      color: #f3f4f6;
      font-size: 13px;
      font-weight: 700;
      cursor: pointer;
      box-shadow: 0 4px 16px rgba(0, 0, 0, 0.5);
    }
    #qol-toggle {
      width: 44px;
      padding: 0;
      border-color: #e11d48;
      color: #fda4af;
      font-size: 17px;
    }
    .dock-btn.active {
      border-color: #e11d48;
      background: rgba(225, 29, 72, 0.28);
      color: #fff;
    }

    #qol-panel {
      display: none;
      grid-template-columns: repeat(2, minmax(118px, 1fr));
      gap: 6px;
      margin-top: 8px;
      width: min(296px, calc(100vw - 24px));
      max-height: calc(100vh - 84px);
      overflow-y: auto;
      background: rgba(15, 19, 28, 0.96);
      backdrop-filter: blur(12px);
      border: 1px solid #2b3345;
      border-radius: 12px;
      padding: 12px;
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.78);
    }
    #qol-panel.open { display: grid; }
    .qol-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      min-height: 42px;
      background: #1c2230;
      color: #f3f4f6;
      border: 1px solid #2e364a;
      border-radius: 8px;
      padding: 6px 10px;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      text-align: center;
    }
    .qol-btn:active { background: #2d374e; }
    .qol-btn.active {
      border-color: #e11d48;
      background: rgba(225, 29, 72, 0.28);
      color: #fff;
    }
    .qol-span2 { grid-column: span 2; }
    .sync-card {
      grid-column: span 2;
      padding: 8px 10px;
      border-radius: 8px;
      background: #0d1017;
      border: 1px solid #232938;
      font-size: 11.5px;
      color: #cbd5e1;
      line-height: 1.45;
    }
    .sync-card strong { color: #34d399; }
    .sync-card.warn strong { color: #fbbf24; }
    .opacity-row {
      grid-column: span 2;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 4px 2px;
      font-size: 12px;
      color: #94a3b8;
    }
    .opacity-row input { width: 130px; accent-color: #e11d48; }
    .qol-back {
      grid-column: span 2;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-height: 40px;
      text-decoration: none;
      background: #0b0d12;
      color: #94a3b8;
      border: 1px solid #232938;
      border-radius: 8px;
      font-size: 12.5px;
      font-weight: 600;
    }

    #outer-toast {
      position: fixed;
      top: calc(12px + env(safe-area-inset-top, 0px));
      right: calc(12px + env(safe-area-inset-right, 0px));
      z-index: 999999;
      pointer-events: none;
      opacity: 0;
      max-width: 260px;
      background: rgba(19, 23, 32, 0.94);
      color: #fda4af;
      border: 1px solid #e11d48;
      border-radius: 8px;
      padding: 8px 12px;
      font-size: 12.5px;
      font-weight: 600;
      transition: opacity 0.2s;
    }

    /* Mobile Virtual Gamepad Overlay */
    #vpad-layer {
      position: fixed;
      inset: 0;
      z-index: 500000;
      pointer-events: none;
      opacity: 0.72;
      transition: opacity 0.15s;
    }
    #vpad-layer.hidden { display: none; }

    .dpad {
      position: fixed;
      left: calc(16px + env(safe-area-inset-left, 0px));
      bottom: calc(20px + env(safe-area-inset-bottom, 0px));
      width: 148px;
      height: 148px;
      pointer-events: auto;
      touch-action: none;
    }
    .dpad-btn {
      position: absolute;
      width: 48px;
      height: 48px;
      border-radius: 12px;
      border: 1.5px solid rgba(255, 255, 255, 0.26);
      background: rgba(15, 19, 28, 0.78);
      color: #f3f4f6;
      font-size: 18px;
      font-weight: 700;
      display: flex;
      align-items: center;
      justify-content: center;
      touch-action: none;
    }
    .dpad-btn.pressed {
      background: rgba(225, 29, 72, 0.72);
      border-color: #fb7185;
      transform: scale(0.94);
    }
    .dpad-up { top: 0; left: 50px; }
    .dpad-down { bottom: 0; left: 50px; }
    .dpad-left { top: 50px; left: 0; }
    .dpad-right { top: 50px; right: 0; }

    .action-pad {
      position: fixed;
      right: calc(16px + env(safe-area-inset-right, 0px));
      bottom: calc(20px + env(safe-area-inset-bottom, 0px));
      display: grid;
      grid-template-columns: 56px 56px;
      gap: 12px;
      pointer-events: auto;
      touch-action: none;
    }
    .act-btn {
      width: 56px;
      height: 56px;
      border-radius: 50%;
      border: 1.5px solid rgba(255, 255, 255, 0.28);
      background: rgba(15, 19, 28, 0.8);
      color: #f3f4f6;
      font-size: 12px;
      font-weight: 700;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      line-height: 1.15;
      touch-action: none;
    }
    .act-btn small { font-size: 9.5px; opacity: 0.75; font-weight: 500; }
    .act-btn.ok-btn {
      background: rgba(225, 29, 72, 0.72);
      border-color: #fb7185;
    }
    .act-btn.pressed, .act-btn.latched {
      background: rgba(225, 29, 72, 0.92);
      border-color: #fff;
      transform: scale(0.94);
    }
    .kbd-hint {
      grid-column: span 2;
      padding: 7px 9px;
      border-radius: 8px;
      background: rgba(11, 13, 18, 0.72);
      border: 1px solid #232938;
      font-size: 11px;
      color: #94a3b8;
      line-height: 1.5;
    }
    .kbd-hint strong { color: #e2e8f0; }
    @media (hover: hover) and (pointer: fine) and (min-width: 901px) {
      #vpad-toggle { display: none; }
    }

    /* Hidden by default; appears ONLY if the game throws an uncaught runtime error */
    #game-error-banner {
      display: none;
      position: fixed;
      left: 50%;
      bottom: calc(16px + env(safe-area-inset-bottom, 0px));
      transform: translateX(-50%);
      z-index: 1000000;
      width: min(680px, calc(100vw - 24px));
      background: rgba(15, 19, 28, 0.96);
      border: 1px solid #e11d48;
      border-radius: 12px;
      padding: 12px 14px;
      color: #f3f4f6;
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.85);
      user-select: text;
      -webkit-user-select: text;
    }
    #game-error-banner.open { display: block; }
    .err-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 6px;
    }
    .err-title {
      font-size: 13px;
      font-weight: 700;
      color: #fda4af;
    }
    .err-actions {
      display: flex;
      gap: 6px;
      flex-shrink: 0;
    }
    .err-btn {
      min-height: 30px;
      padding: 0 10px;
      border-radius: 7px;
      border: 1px solid #334155;
      background: #1e293b;
      color: #f3f4f6;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
    }
    .err-btn:hover { border-color: #64748b; }
    .err-btn.err-btn-ai {
      background: #e11d48;
      border-color: #fb7185;
      color: #fff;
    }
    .err-btn.err-btn-ai:hover {
      background: #f43f5e;
      border-color: #fda4af;
    }
    .err-detail {
      margin: 0;
      padding: 8px 10px;
      max-height: 150px;
      overflow: auto;
      border-radius: 8px;
      background: #0b0d12;
      border: 1px solid #232938;
      color: #cbd5e1;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11.5px;
      line-height: 1.45;
      white-space: pre-wrap;
      word-break: break-all;
    }
  </style>
</head>
<body>
  <iframe id="game-frame" src="/game/${safeGid}/" allow="autoplay; fullscreen" tabindex="0"></iframe>

  <div id="outer-qol">
    <div class="dock-row">
      <button id="qol-toggle" class="dock-btn" type="button" aria-label="展開外掛與存檔選單" title="展開 FapTool 外掛、存檔同步與快捷鍵選單">Q</button>
      <button id="speed-toggle" class="dock-btn" type="button" aria-label="切換移動與戰鬥倍速 (F6)" title="一鍵切換移動／戰鬥倍速 1x / 1.5x / 2x / 3x (F6，文字恆直接顯示)">1x</button>
      <button id="vpad-toggle" class="dock-btn" type="button" aria-label="切換虛擬手把" title="顯示或隱藏觸控虛擬手把">手把</button>
    </div>
    <div id="qol-panel">
      <div class="sync-card" id="sync-status-box">
        存檔同步 (${engineLabel})：<strong id="sync-state-label">已就緒 (${initialSaves} 筆)</strong>
        <div id="sync-detail-label" style="margin-top:2px;color:#94a3b8">主機 ↔ 目前裝置自動雙向同步</div>
      </div>
      <button class="qol-btn qol-span2" type="button" id="btn-sync-now">立即同步主機存檔</button>
      <button class="qol-btn" type="button" id="btn-qol-walk" data-act="toggleWalkThrough" title="切換穿牆移動 (Ins)">穿牆開關</button>
      <button class="qol-btn" type="button" id="btn-qol-speed" data-act="cycleSpeed" title="僅於人物移動與戰鬥時加速 1x~3x，任何情況下文字皆直接顯示 (F6)">倍速 1x (F6)</button>
      <button class="qol-btn" type="button" id="btn-qol-warp" data-act="warpRecollection" title="智慧傳送回想房內部安全點，再按返回原地圖 (F7)">回想傳送</button>
      <button class="qol-btn" type="button" id="btn-qol-cg" data-act="unlockAllSwitches" title="安全解鎖回想開關，排除自動事件防卡死，再按可還原 (F8)">安全全CG</button>
      <button class="qol-btn" type="button" id="btn-qol-god" data-act="toggleGodMode" title="切換主角無敵不扣血 (F9)">主角無敵</button>
      <button class="qol-btn" type="button" data-act="instantWinBattle" title="戰鬥中直接勝利 (F10)">戰鬥秒勝</button>
      <button class="qol-btn" type="button" data-act="giveGoldAndHeal" title="金幣 +999,999 與全隊滿狀態 (F11)">滿血加錢</button>
      <button class="qol-btn" type="button" data-act="triggerMenu" title="開啟遊戲選單或取消 (ESC)">選單 (ESC)</button>
      <button class="qol-btn" type="button" id="btn-fullscreen">切換全螢幕</button>
      <button class="qol-btn" type="button" id="btn-vpad-panel-toggle">顯示虛擬手把</button>
      <div class="opacity-row" id="vpad-opacity-row">
        <span>手把透明度</span>
        <input type="range" id="vpad-opacity" min="25" max="100" value="72" aria-label="虛擬手把透明度" />
      </div>
      <div class="kbd-hint">
        <strong>電腦鍵盤操作：</strong>方向鍵移動 · <strong>Z / Enter</strong> 確定 · <strong>X / ESC</strong> 選單 · <strong>Shift</strong> 加速 · <strong>Ctrl</strong> 快進 · <strong>Ins / F6~F11</strong> 外掛
      </div>
      <button class="qol-btn qol-span2" type="button" id="btn-game-diag" title="匯出目前遊戲的錯誤堆疊、外掛清單、檔案結構與未翻譯文字樣本，方便除錯回報">除錯／漏翻診斷報告</button>
      <a class="qol-back" href="/lan/">返回遊戲書庫</a>
    </div>
  </div>

  <!-- Mobile Virtual Gamepad -->
  <div id="vpad-layer" aria-label="虛擬遊戲手把">
    <div class="dpad">
      <button type="button" class="dpad-btn dpad-up" data-input="up" data-key="ArrowUp" data-keycode="38" aria-label="上">▲</button>
      <button type="button" class="dpad-btn dpad-down" data-input="down" data-key="ArrowDown" data-keycode="40" aria-label="下">▼</button>
      <button type="button" class="dpad-btn dpad-left" data-input="left" data-key="ArrowLeft" data-keycode="37" aria-label="左">◀</button>
      <button type="button" class="dpad-btn dpad-right" data-input="right" data-key="ArrowRight" data-keycode="39" aria-label="右">▶</button>
    </div>
    <div class="action-pad">
      <button type="button" class="act-btn" data-input="control" data-key="Control" data-keycode="17" data-latch="1" aria-label="快進對話">快進<small>Ctrl</small></button>
      <button type="button" class="act-btn" data-input="shift" data-key="Shift" data-keycode="16" aria-label="跑步加速">加速<small>Shift</small></button>
      <button type="button" class="act-btn" data-input="escape" data-key="Escape" data-keycode="27" aria-label="取消或選單">選單<small>ESC</small></button>
      <button type="button" class="act-btn ok-btn" data-input="ok" data-key="Enter" data-keycode="13" aria-label="確定">確定<small>Z</small></button>
    </div>
  </div>

  <div id="outer-toast" role="status" aria-live="polite"></div>

  <div id="game-error-banner" role="alert" aria-live="assertive">
    <div class="err-head">
      <div class="err-title" id="game-error-title">遊戲腳本錯誤診斷</div>
      <div class="err-actions">
        <button type="button" class="err-btn err-btn-ai" id="btn-ai-repair-err">AI 診斷與修復</button>
        <button type="button" class="err-btn" id="btn-copy-game-err">複製錯誤詳情</button>
        <button type="button" class="err-btn" id="btn-reload-game">重新載入</button>
        <button type="button" class="err-btn" id="btn-close-game-err">關閉</button>
      </div>
    </div>
    <pre class="err-detail" id="game-error-detail"></pre>
  </div>

  <script>
    window.__R18_QOL_OUTER__ = true;
    var frame = document.getElementById("game-frame");
    var toggleBtn = document.getElementById("qol-toggle");
    var speedToggleBtn = document.getElementById("speed-toggle");
    var vpadToggleBtn = document.getElementById("vpad-toggle");
    var vpadLayer = document.getElementById("vpad-layer");
    var opacitySlider = document.getElementById("vpad-opacity");
    var panel = document.getElementById("qol-panel");
    var qolSpeedBtn = document.getElementById("btn-qol-speed");
    var qolWalkBtn = document.getElementById("btn-qol-walk");
    var qolGodBtn = document.getElementById("btn-qol-god");
    var qolWarpBtn = document.getElementById("btn-qol-warp");
    var qolCgBtn = document.getElementById("btn-qol-cg");
    var fullscreenBtn = document.getElementById("btn-fullscreen");
    var toastEl = document.getElementById("outer-toast");
    var syncBox = document.getElementById("sync-status-box");
    var syncStateEl = document.getElementById("sync-state-label");
    var syncDetailEl = document.getElementById("sync-detail-label");
    var toastTimer = null;

    function showOuterToast(msg) {
      toastEl.textContent = msg;
      toastEl.style.opacity = "1";
      clearTimeout(toastTimer);
      toastTimer = setTimeout(function () { toastEl.style.opacity = "0"; }, 2400);
    }
    window.__R18_SHOW_OUTER_TOAST__ = showOuterToast;

    function applyQolUiState(st) {
      if (!st) return;
      var spd = Number(st.speed || 1);
      if (speedToggleBtn) {
        speedToggleBtn.textContent = spd + "x";
        speedToggleBtn.classList.toggle("active", spd > 1);
      }
      if (qolSpeedBtn) {
        qolSpeedBtn.textContent = "倍速 " + spd + "x (F6)";
        qolSpeedBtn.classList.toggle("active", spd > 1);
      }
      if (qolWalkBtn && typeof st.walkThrough === "boolean") {
        qolWalkBtn.classList.toggle("active", st.walkThrough);
        qolWalkBtn.textContent = st.walkThrough ? "穿牆：開" : "穿牆開關";
      }
      if (qolGodBtn && typeof st.godMode === "boolean") {
        qolGodBtn.classList.toggle("active", st.godMode);
        qolGodBtn.textContent = st.godMode ? "無敵：開" : "主角無敵";
      }
      if (qolCgBtn && typeof st.switchesUnlocked === "boolean") {
        qolCgBtn.classList.toggle("active", st.switchesUnlocked);
        qolCgBtn.textContent = st.switchesUnlocked ? "全CG：開 (還原)" : "安全全CG";
      }
      if (qolWarpBtn && typeof st.inRecollection === "boolean") {
        qolWarpBtn.classList.toggle("active", st.inRecollection);
        qolWarpBtn.textContent = st.inRecollection ? "返回原圖 (F7)" : "回想傳送";
      }
    }

    function syncQolStateFromFrame() {
      try {
        var cw = frame.contentWindow;
        var api = cw && cw.__R18_QOL_API__;
        if (api && typeof api.getState === "function") {
          applyQolUiState(api.getState());
        }
      } catch (_) {}
    }

    // Unlock WebAudio on iOS Safari / Android Chrome on first user interaction
    function unlockMobileAudio() {
      try {
        var cw = frame.contentWindow;
        if (cw && cw.WebAudio && cw.WebAudio._context && cw.WebAudio._context.state === "suspended") {
          cw.WebAudio._context.resume().catch(function () {});
        }
      } catch (_) {}
    }
    window.addEventListener("pointerdown", unlockMobileAudio, { passive: true });

    var vpadPanelToggleBtn = document.getElementById("btn-vpad-panel-toggle");
    var vpadOpacityRow = document.getElementById("vpad-opacity-row");

    function focusGameFrame() {
      try {
        if (document.activeElement && document.activeElement !== frame && typeof document.activeElement.blur === "function") {
          document.activeElement.blur();
        }
        frame.focus();
        if (frame.contentWindow) frame.contentWindow.focus();
      } catch (_) {}
    }

    frame.addEventListener("load", function () {
      setTimeout(focusGameFrame, 80);
      setTimeout(syncQolStateFromFrame, 200);
      setTimeout(syncQolStateFromFrame, 1200);
    });
    document.addEventListener("fullscreenchange", function () {
      if (fullscreenBtn) {
        fullscreenBtn.textContent = document.fullscreenElement ? "退出全螢幕" : "切換全螢幕";
      }
      setTimeout(focusGameFrame, 60);
    });

    // Default show virtual gamepad on touch/narrow viewports, hide on remote desktop PC unless explicitly toggled
    var isTouchViewport = window.matchMedia("(pointer: coarse)").matches || window.innerWidth <= 900;
    var savedVpadPref = null;
    try { savedVpadPref = localStorage.getItem("faptool_vpad_visible"); } catch (_) {}
    var vpadVisible = savedVpadPref !== null ? savedVpadPref === "1" : isTouchViewport;

    function applyVpadVisibility() {
      vpadLayer.classList.toggle("hidden", !vpadVisible);
      vpadToggleBtn.classList.toggle("active", vpadVisible);
      if (vpadPanelToggleBtn) {
        vpadPanelToggleBtn.textContent = vpadVisible ? "隱藏虛擬手把" : "顯示虛擬手把";
      }
      if (vpadOpacityRow) {
        vpadOpacityRow.style.display = vpadVisible ? "flex" : "none";
      }
      try { localStorage.setItem("faptool_vpad_visible", vpadVisible ? "1" : "0"); } catch (_) {}
    }
    applyVpadVisibility();

    toggleBtn.addEventListener("click", function () {
      var willOpen = !panel.classList.contains("open");
      panel.classList.toggle("open", willOpen);
      if (willOpen) syncQolStateFromFrame();
      else focusGameFrame();
    });
    vpadToggleBtn.addEventListener("click", function () {
      vpadVisible = !vpadVisible;
      applyVpadVisibility();
      focusGameFrame();
    });
    if (vpadPanelToggleBtn) {
      vpadPanelToggleBtn.addEventListener("click", function () {
        vpadVisible = !vpadVisible;
        applyVpadVisibility();
        focusGameFrame();
      });
    }
    try {
      var savedOpacity = localStorage.getItem("faptool_vpad_opacity");
      if (savedOpacity !== null) {
        var numOp = Math.max(25, Math.min(100, Number(savedOpacity) || 72));
        opacitySlider.value = String(numOp);
        vpadLayer.style.opacity = String(numOp / 100);
      }
    } catch (_) {}
    opacitySlider.addEventListener("input", function () {
      var numOp = Math.max(25, Math.min(100, Number(opacitySlider.value) || 72));
      vpadLayer.style.opacity = String(numOp / 100);
      try { localStorage.setItem("faptool_vpad_opacity", String(numOp)); } catch (_) {}
    });

    // Close Q drawer when clicking outside #outer-qol
    document.addEventListener("pointerdown", function (e) {
      if (!panel.classList.contains("open")) return;
      var qolRoot = document.getElementById("outer-qol");
      if (qolRoot && !qolRoot.contains(e.target)) {
        panel.classList.remove("open");
        focusGameFrame();
      }
    });

    // Forward remote PC keyboard events to game iframe seamlessly when outer page holds focus
    function forwardKeyboardToGame(e) {
      if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) return;
      if (e.type === "keydown" && e.key === "Escape" && panel.classList.contains("open")) {
        e.preventDefault();
        panel.classList.remove("open");
        focusGameFrame();
        return;
      }
      if (panel.classList.contains("open")) return;
      try {
        var cw = frame.contentWindow;
        if (!cw) return;
        var forwarded = new cw.KeyboardEvent(e.type, {
          key: e.key,
          code: e.code,
          keyCode: e.keyCode,
          which: e.which,
          shiftKey: e.shiftKey,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          metaKey: e.metaKey,
          repeat: e.repeat,
          bubbles: true,
          cancelable: true
        });
        Object.defineProperty(forwarded, "keyCode", { get: function () { return e.keyCode; } });
        Object.defineProperty(forwarded, "which", { get: function () { return e.which; } });
        // bubbles: true already propagates from cw.document to cw (window) — never dispatch twice!
        cw.document.dispatchEvent(forwarded);
        if (["ArrowUp","ArrowDown","ArrowLeft","ArrowRight"," ","Enter","Escape","Insert","F6","F7","F8","F9","F10","F11"].indexOf(e.key) !== -1) {
          e.preventDefault();
        }
      } catch (_) {}
    }
    window.addEventListener("keydown", forwardKeyboardToGame);
    window.addEventListener("keyup", forwardKeyboardToGame);

    // Fullscreen toggle
    document.getElementById("btn-fullscreen").addEventListener("click", function () {
      var docEl = document.documentElement;
      if (!document.fullscreenElement) {
        if (docEl.requestFullscreen) docEl.requestFullscreen().catch(function () {});
        else showOuterToast("iOS Safari 請使用「加入主畫面」進入全螢幕");
      } else if (document.exitFullscreen) {
        document.exitFullscreen().catch(function () {});
      }
      focusGameFrame();
    });

    var DIAG_GAME_ID = ${JSON.stringify(gid)};
    var errBanner = document.getElementById("game-error-banner");
    var errTitleEl = document.getElementById("game-error-title");
    var errDetailEl = document.getElementById("game-error-detail");
    var lastErrorReport = "";
    var errorHistory = [];
    var cachedServerDiag = "";
    var serverDiagFetching = false;

    function renderCombinedErrorReport() {
      if (!errDetailEl) return;
      var body = errorHistory.join("\\n\\n--- 後續連帶錯誤 ---\\n");
      if (cachedServerDiag) {
        body += "\\n\\n=== 伺服器檔案與外掛診斷 ===\\n" + cachedServerDiag;
      }
      lastErrorReport = body;
      errDetailEl.textContent = lastErrorReport;
    }

    function ensureServerDiagnostics() {
      if (cachedServerDiag || serverDiagFetching || !DIAG_GAME_ID) return;
      serverDiagFetching = true;
      fetch("/api/games/" + encodeURIComponent(DIAG_GAME_ID) + "/diagnostics", {
        headers: { "X-Requested-With": "FapTool" }
      }).then(function (r) {
        return r.ok ? r.json() : null;
      }).then(function (data) {
        if (data && typeof data.summary === "string" && data.summary) {
          cachedServerDiag = data.summary;
          renderCombinedErrorReport();
        }
      }).catch(function () {
      }).finally(function () {
        serverDiagFetching = false;
      });
    }

    function showGameErrorDiagnostic(msg) {
      if (!errBanner || !errTitleEl || !errDetailEl) return;
      var name = String(msg.name || "Error");
      var text = String(msg.message || "");
      var source = String(msg.source || "");
      var line = Number(msg.line || 0);
      var col = Number(msg.col || 0);
      var stack = String(msg.stack || "").trim();
      var loc = source ? (source + (line ? ":" + line + (col ? ":" + col : "") : "")) : "";
      var lines = [];
      lines.push(name + (text ? ": " + text : ""));
      if (loc) lines.push("來源位置: " + loc);
      if (stack) lines.push(stack);
      var entryReport = lines.join("\\n");
      if (name === "Diagnostics") {
        errorHistory = [entryReport];
        errTitleEl.textContent = "遊戲除錯／漏翻診斷報告（可一鍵複製回報）";
      } else if (errorHistory.length === 0) {
        errorHistory.push(entryReport);
        errTitleEl.textContent = "遊戲啟動／腳本錯誤：" + name + (text ? " (" + text.slice(0, 64) + ")" : "");
      } else if (errorHistory.length < 4 && errorHistory.indexOf(entryReport) === -1) {
        errorHistory.push(entryReport);
      }
      renderCombinedErrorReport();
      errBanner.classList.add("open");
      ensureServerDiagnostics();
    }

    var diagBtn = document.getElementById("btn-game-diag");
    if (diagBtn) {
      diagBtn.addEventListener("click", function () {
        panel.classList.remove("open");
        cachedServerDiag = "";
        try {
          var cw = frame.contentWindow;
          if (cw && typeof cw.__ftCollectRuntimeDiagnostics === "function") {
            var ctx = cw.__ftCollectRuntimeDiagnostics();
            showGameErrorDiagnostic({ name: "Diagnostics", message: "即時執行期與漏翻診斷報告", stack: ctx || "(尚無執行期資料)" });
            return;
          }
          if (cw && cw.postMessage) {
            cw.postMessage({ type: "faptool-request-diagnostics" }, window.location.origin);
          }
        } catch (_) {}
        showGameErrorDiagnostic({ name: "Diagnostics", message: "即時執行期與漏翻診斷報告", stack: "(正在載入伺服器檔案與外掛結構...)" });
      });
    }

    var aiRepairErrBtn = document.getElementById("btn-ai-repair-err");
    if (aiRepairErrBtn) {
      aiRepairErrBtn.addEventListener("click", function () {
        var reportText = lastErrorReport || (errDetailEl ? errDetailEl.textContent : "") || "遊戲執行期診斷回報";
        var titleText = (errTitleEl && errTitleEl.textContent) ? errTitleEl.textContent : "遊戲腳本錯誤診斷";
        var samples = [];
        try {
          var cw = frame && frame.contentWindow;
          if (cw && cw.__ftUntranslatedSamples) {
            if (Array.isArray(cw.__ftUntranslatedSamples)) {
              samples = cw.__ftUntranslatedSamples.slice(0, 60);
            } else if (cw.__ftUntranslatedSamples instanceof cw.Set || typeof cw.__ftUntranslatedSamples.forEach === "function") {
              cw.__ftUntranslatedSamples.forEach(function (v) { if (samples.length < 60) samples.push(String(v)); });
            }
          }
        } catch (_) {}
        aiRepairErrBtn.disabled = true;
        aiRepairErrBtn.textContent = "送交中...";
        fetch("/api/games/" + encodeURIComponent(DIAG_GAME_ID) + "/incidents", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-Requested-With": "FapTool" },
          body: JSON.stringify({
            error_title: titleText,
            error_report: reportText,
            untranslated_samples: samples
          })
        })
          .then(function (r) {
            return r.json().then(function (d) { return { ok: r.ok, data: d }; });
          })
          .then(function (res) {
            if (!res.ok) {
              showOuterToast((res.data && res.data.error) || "送交 AI 修復失敗");
              return;
            }
            if (res.data && res.data.is_local_admin && res.data.incident && res.data.incident.id) {
              window.location.assign("/?tab=agent&incident=" + encodeURIComponent(res.data.incident.id));
            } else {
              showOuterToast("已送交主機 AI 修復佇列，請於電腦端工作台確認套用");
            }
          })
          .catch(function (err) {
            showOuterToast("送交 AI 修復失敗：" + err);
          })
          .finally(function () {
            aiRepairErrBtn.disabled = false;
            aiRepairErrBtn.textContent = "AI 診斷與修復";
          });
      });
    }

    var copyErrBtn = document.getElementById("btn-copy-game-err");
    if (copyErrBtn) {
      copyErrBtn.addEventListener("click", function () {
        if (!lastErrorReport) return;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(lastErrorReport).then(function () {
            showOuterToast("已複製完整診斷報告");
          }).catch(function () {
            showOuterToast("無法存取剪貼簿，請手動選取文字複製");
          });
        } else {
          showOuterToast("請手動選取下方錯誤文字複製");
        }
      });
    }
    var reloadGameBtn = document.getElementById("btn-reload-game");
    if (reloadGameBtn) {
      reloadGameBtn.addEventListener("click", function () {
        errorHistory = [];
        lastErrorReport = "";
        cachedServerDiag = "";
        if (errBanner) errBanner.classList.remove("open");
        frame.src = frame.src;
      });
    }
    var closeErrBtn = document.getElementById("btn-close-game-err");
    if (closeErrBtn) {
      closeErrBtn.addEventListener("click", function () {
        errorHistory = [];
        lastErrorReport = "";
        if (errBanner) errBanner.classList.remove("open");
        focusGameFrame();
      });
    }

    // Listen to Host <-> Client save sync, QoL state, and runtime error messages from iframe
    window.addEventListener("message", function (ev) {
      if (ev.origin !== window.location.origin) return;
      var msg = ev.data;
      if (!msg) return;
      if (msg.type === "faptool-game-error") {
        showGameErrorDiagnostic(msg);
        return;
      }
      if (msg.type === "faptool-qol-state") {
        applyQolUiState(msg);
        return;
      }
      if (msg.type !== "faptool-save-sync") return;
      if (msg.state === "revoked") {
        syncBox.classList.add("warn");
        syncStateEl.textContent = "裝置授權已移除";
        if (msg.detail) syncDetailEl.textContent = msg.detail;
        var clearP = (typeof caches !== "undefined" && caches.delete)
          ? caches.delete("faptool-game-media-v1").catch(function () {})
          : Promise.resolve();
        clearP.finally(function () {
          window.location.replace("/unlock?next=" + encodeURIComponent(window.location.pathname));
        });
        return;
      }
      var cnt = Number(msg.count || 0);
      if (msg.state === "syncing") {
        syncBox.classList.remove("warn");
        syncStateEl.textContent = "同步中...";
      } else if (msg.state === "offline") {
        syncBox.classList.add("warn");
        syncStateEl.textContent = "暫存於本機 (" + cnt + " 筆)";
      } else {
        syncBox.classList.remove("warn");
        syncStateEl.textContent = "已同步 (" + cnt + " 筆)";
      }
      if (msg.detail) syncDetailEl.textContent = msg.detail;
    });

    var syncNowBtn = document.getElementById("btn-sync-now");
    syncNowBtn.addEventListener("click", function () {
      try {
        var cw = frame.contentWindow;
        var bridge = cw && cw.__FAPTOOL_SAVE_SYNC__;
        if (!bridge || typeof bridge.syncNow !== "function") {
          showOuterToast("遊戲尚在載入，請稍候再試");
          focusGameFrame();
          return;
        }
        syncNowBtn.disabled = true;
        syncNowBtn.textContent = "同步中...";
        bridge.syncNow().then(function (ok) {
          var cnt = typeof bridge.getSlotCount === "function" ? bridge.getSlotCount() : 0;
          showOuterToast(ok ? ("已與電腦完成雙向存檔同步 (" + cnt + " 筆)") : "連線不穩，存檔已暫存並將於連線恢復後補傳");
        }).catch(function (err) {
          showOuterToast("同步失敗：" + err);
        }).finally(function () {
          syncNowBtn.disabled = false;
          syncNowBtn.textContent = "立即同步主機存檔";
          focusGameFrame();
        });
      } catch (err) {
        syncNowBtn.disabled = false;
        syncNowBtn.textContent = "立即同步主機存檔";
        showOuterToast("同步失敗：" + err);
        focusGameFrame();
      }
    });

    var AUTO_CLOSE_ACTS = { triggerMenu: true, warpRecollection: true, instantWinBattle: true };

    function runQolAction(act) {
      try {
        var cw = frame.contentWindow;
        var api = cw && cw.__R18_QOL_API__;
        if (!api || typeof api[act] !== "function") {
          showOuterToast("遊戲尚在載入引擎，請稍候再試");
          focusGameFrame();
          return;
        }
        if (AUTO_CLOSE_ACTS[act] && panel.classList.contains("open")) {
          panel.classList.remove("open");
        }
        // Focus game iframe FIRST so RPG Maker Input._onLostFocus never clears synthetic Escape/menu triggers!
        focusGameFrame();
        if (typeof api.ensureHooks === "function") {
          api.ensureHooks();
        }
        api[act]();
        if (typeof api.getState === "function") {
          applyQolUiState(api.getState());
        }
      } catch (err) {
        showOuterToast("操作失敗：" + err);
        focusGameFrame();
      }
    }

    if (speedToggleBtn) {
      speedToggleBtn.addEventListener("click", function () {
        unlockMobileAudio();
        runQolAction("cycleSpeed");
      });
    }

    // QoL panel buttons (always return focus back to game for remote PC keyboard players)
    document.querySelectorAll(".qol-btn[data-act]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        unlockMobileAudio();
        runQolAction(btn.dataset.act);
      });
    });

    // Virtual Gamepad -> RPG Maker MV/MZ Input bridge
    function setGameInput(inputName, keyName, keyCode, pressed) {
      unlockMobileAudio();
      try {
        var cw = frame.contentWindow;
        if (!cw) return;
        if (pressed && inputName === "escape") {
          var api = cw.__R18_QOL_API__;
          if (api && typeof api.triggerMenu === "function" && cw.SceneManager && cw.SceneManager._scene && cw.Scene_Map && cw.SceneManager._scene instanceof cw.Scene_Map) {
            api.triggerMenu();
            return;
          }
        }
        if (cw.Input && cw.Input._currentState) {
          cw.Input._currentState[inputName] = Boolean(pressed);
          if (pressed) {
            cw.Input._latestButton = inputName;
            cw.Input._pressedTime = 0;
          }
        }
        var evType = pressed ? "keydown" : "keyup";
        var evt = new cw.KeyboardEvent(evType, {
          key: keyName,
          code: keyName,
          keyCode: keyCode,
          which: keyCode,
          bubbles: true,
          cancelable: true
        });
        Object.defineProperty(evt, "keyCode", { get: function () { return keyCode; } });
        Object.defineProperty(evt, "which", { get: function () { return keyCode; } });
        // bubbles: true already propagates from cw.document to cw (window) — never dispatch twice!
        cw.document.dispatchEvent(evt);
      } catch (_) {}
    }

    var latchedCtrl = false;
    var activeHoldReleasers = [];
    function releaseAllVpadHolds() {
      for (var i = 0; i < activeHoldReleasers.length; i++) {
        try { activeHoldReleasers[i](); } catch (_) {}
      }
    }
    window.addEventListener("blur", releaseAllVpadHolds);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState !== "visible") releaseAllVpadHolds();
    });

    document.querySelectorAll("#vpad-layer [data-input]").forEach(function (btn) {
      var inputName = btn.getAttribute("data-input");
      var keyName = btn.getAttribute("data-key");
      var keyCode = Number(btn.getAttribute("data-keycode") || 0);
      var isLatch = btn.getAttribute("data-latch") === "1";

      if (isLatch) {
        // Fast-forward Ctrl supports click-toggle so thumbs can rest during long dialogues
        btn.addEventListener("pointerdown", function (e) {
          e.preventDefault();
          latchedCtrl = !latchedCtrl;
          btn.classList.toggle("latched", latchedCtrl);
          setGameInput(inputName, keyName, keyCode, latchedCtrl);
          showOuterToast(latchedCtrl ? "快進模式：開啟" : "快進模式：關閉");
        });
        return;
      }

      var isHeld = false;
      var releaseHold = function () {
        if (!isHeld) return;
        isHeld = false;
        btn.classList.remove("pressed");
        setGameInput(inputName, keyName, keyCode, false);
      };
      activeHoldReleasers.push(releaseHold);

      var downHandler = function (e) {
        e.preventDefault();
        if (btn.setPointerCapture) {
          try { btn.setPointerCapture(e.pointerId); } catch (_) {}
        }
        isHeld = true;
        btn.classList.add("pressed");
        setGameInput(inputName, keyName, keyCode, true);
      };
      var upHandler = function (e) {
        if (e && e.preventDefault) e.preventDefault();
        releaseHold();
      };
      btn.addEventListener("pointerdown", downHandler);
      btn.addEventListener("pointerup", upHandler);
      btn.addEventListener("pointercancel", upHandler);
      btn.addEventListener("lostpointercapture", releaseHold);
    });
  </script>
</body>
</html>`;
}
