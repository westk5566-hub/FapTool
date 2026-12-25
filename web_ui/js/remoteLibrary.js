let MOBILE_CONNECT_DATA = null;
let CONNECT_SCHEME = "B";
let CONNECT_GAME_ID = "";
let ACTIVE_PAIR_TICKET = null;
let PAIR_COUNTDOWN_TIMER = null;
let DEFERRED_PWA_PROMPT = null;
let DEVICES_STATE = { devices: [], strict_device_lock: false, pin_enabled: false, instance_id_short: "" };

window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  DEFERRED_PWA_PROMPT = e;
});

async function triggerPwaInstall() {
  if (DEFERRED_PWA_PROMPT) {
    DEFERRED_PWA_PROMPT.prompt();
    try { await DEFERRED_PWA_PROMPT.userChoice; } catch (_) {}
    DEFERRED_PWA_PROMPT = null;
    showToast("已觸發加入主畫面安裝", "ok");
    return;
  }
  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  showToast(
    isIos
      ? "iOS Safari：請點下方「分享」圖示 →「加入主畫面」"
      : "請點擊瀏覽器右上選單 →「安裝應用程式」或「加入主畫面」",
    "info"
  );
}

async function copyTextToClipboard(text, label = "已複製到剪貼簿") {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    showToast(label, "ok");
  } catch (_) {
    showToast("請手動選取並複製文字", "err");
  }
}

function stopPairCountdown() {
  if (PAIR_COUNTDOWN_TIMER) {
    clearInterval(PAIR_COUNTDOWN_TIMER);
    PAIR_COUNTDOWN_TIMER = null;
  }
}

function startPairCountdown() {
  stopPairCountdown();
  if (!ACTIVE_PAIR_TICKET || !ACTIVE_PAIR_TICKET.expires_at) return;
  const tick = () => {
    const el = document.getElementById("mc-pair-ttl");
    if (!el || !ACTIVE_PAIR_TICKET) {
      stopPairCountdown();
      return;
    }
    const remSec = Math.max(0, Math.floor((ACTIVE_PAIR_TICKET.expires_at - Date.now()) / 1000));
    if (remSec <= 0) {
      el.textContent = "已過期（請重新產生）";
      el.className = "status-dot-warn";
      stopPairCountdown();
      return;
    }
    const mm = String(Math.floor(remSec / 60)).padStart(2, "0");
    const ss = String(remSec % 60).padStart(2, "0");
    el.textContent = `剩餘 ${mm}:${ss}（限用一次）`;
    el.className = "status-dot-ok";
  };
  tick();
  PAIR_COUNTDOWN_TIMER = setInterval(tick, 1000);
}

function renderMobileConnectModal() {
  const d = MOBILE_CONNECT_DATA;
  if (!d) return;

  const useB = CONNECT_SCHEME === "B";
  const baseDirectUrl = useB
    ? (d.scheme_b_url || d.preferred_url)
    : (d.local_https_active ? d.scheme_a_https_url : d.scheme_a_http_url);
  const hasPair = Boolean(ACTIVE_PAIR_TICKET && ACTIVE_PAIR_TICKET.pair_url && ACTIVE_PAIR_TICKET.expires_at > Date.now());
  const displayUrl = hasPair ? ACTIVE_PAIR_TICKET.pair_url : baseDirectUrl;
  const displayQr = hasPair
    ? ACTIVE_PAIR_TICKET.qr_svg
    : (useB ? (d.qr_remote_svg || d.qr_svg) : (d.qr_lan_svg || d.qr_svg));
  const gameNote = d.target_game_title
    ? `<div class="meta-line" style="margin-bottom:6px;color:#fda4af">直達遊戲：<strong>${escapeHtml(d.target_game_title)}</strong></div>`
    : "";

  const pairBlockHtml = hasPair
    ? `
      <ol class="modal-steps-list">
        <li><strong>1. 手機直接掃左側 QR Code</strong>（掃完即自動綁定，免打字）</li>
        <li><strong>2. 另一台電腦</strong>可開下方網址並輸入這組 6 位數碼</li>
        <li><strong>3. 綁定完成後</strong>會自動記住此裝置，存檔即時同步</li>
      </ol>
      <div class="pair-code-box">
        <div>
          <div style="font-size:11px;color:var(--text-secondary)">6 位數單次配對碼（給另一台電腦輸入）</div>
          <div class="pair-code-digits">${escapeHtml(ACTIVE_PAIR_TICKET.short_code)}</div>
        </div>
        <div class="row" style="gap:6px">
          <button type="button" class="btn btn-sm" onclick='copyTextToClipboard(${jsAttr(ACTIVE_PAIR_TICKET.short_code)}, "已複製 6 位數配對碼")'>複製碼</button>
          <button type="button" class="btn btn-sm" onclick="generatePairTicket(true)">換一組</button>
        </div>
      </div>
      <div class="meta-line" style="margin-bottom:6px">
        <span>限用一次</span>
        <span class="meta-sep">·</span>
        <span id="mc-pair-ttl" class="status-dot-ok">倒數中</span>
      </div>
    `
    : `
      <ol class="modal-steps-list">
        <li><strong>1. 先選下方連線方式</strong>（家裡同 Wi-Fi 或出門開外網）</li>
        <li><strong>2. 點「產生配對 QR」</strong>後用手機相機掃描左側 QR Code</li>
        <li><strong>3. 綁定一次即可</strong>，以後免重複驗證且存檔自動同步</li>
      </ol>
    `;

  const autoHttpsBadge = window.location.protocol === "https:"
    ? `<div class="meta-line" style="margin-top:8px"><span class="status-dot-ok">已自動偵測加密連線</span><span class="meta-sep">·</span><span>直接掃碼即可配對</span></div>`
    : "";

  const tunnel = d.tunnel || {
    running: false,
    starting: false,
    phase: "idle",
    phase_label: "",
    protocol_used: "",
    verified: false,
    latency_ms: null,
    url: "",
    binary_found: false,
    install_hint: "",
    error: "",
  };
  const isTunnelStarting = Boolean(TUNNEL_STARTING_LOCAL || tunnel.starting);
  const tunnelPhaseText =
    tunnel.phase_label || (isTunnelStarting ? "正在建立外網通道並驗證連通性..." : "按一下即可自動建立並驗證外網加密網址。");
  const tunnelErrHtml = !tunnel.running && !isTunnelStarting && tunnel.error
    ? `<div class="tunnel-err-box">${escapeHtml(tunnel.error)}</div>`
    : "";
  const tunnelVerifiedBadge = tunnel.verified
    ? `外網已驗證可連線${tunnel.latency_ms !== null && tunnel.latency_ms !== undefined ? " · " + tunnel.latency_ms + "ms" : ""}`
    : "外網已開啟";
  const tunnelCardHtml = tunnel.running
    ? `
      <div class="tunnel-card tunnel-active">
        <div class="tunnel-head">
          <span class="tunnel-title">出門外網連線（Cloudflare 加密${tunnel.protocol_used ? " · " + escapeHtml(tunnel.protocol_used) : ""}）</span>
          <span class="status-dot-ok">${escapeHtml(tunnelVerifiedBadge)}</span>
        </div>
        <div class="connect-url-box" style="margin:0">${escapeHtml(tunnel.url)}</div>
        <div class="row" style="gap:6px">
          <button type="button" class="btn btn-sm" onclick='copyTextToClipboard(${jsAttr(tunnel.url + (d.target_play_path || "/lan/"))}, "已複製外網網址")'>複製外網網址</button>
          <button type="button" class="btn btn-sm" onclick="openConnectDiagnosticsModal()">實測連通</button>
          <button type="button" class="btn btn-danger btn-sm" id="btn-modal-tunnel-stop" onclick="stopQuickTunnel(true)">關閉外網</button>
        </div>
      </div>
    `
    : `
      <div class="tunnel-card">
        <div class="tunnel-head">
          <span class="tunnel-title">出門用 4G/5G 玩：一鍵開外網</span>
          <span class="${isTunnelStarting ? "status-dot-warn" : (tunnel.binary_found ? "status-dot-ok" : "status-dot-warn")}">${isTunnelStarting ? "建立與驗證中..." : (tunnel.binary_found ? "已就緒" : "首次開啟將自動下載元件")}</span>
        </div>
        <div class="meta-line" id="mc-tunnel-phase-msg">
          ${escapeHtml(isTunnelStarting
            ? tunnelPhaseText
            : (tunnel.binary_found
                ? "按一下會自動嘗試最佳協定並實測外網可連通後才顯示 QR，同時自動上鎖防陌生人。"
                : "按「一鍵開啟外網」時系統會自動下載官方 Cloudflare 連線元件並建立加密網址。"))}
        </div>
        ${tunnelErrHtml}
        <div class="row" style="gap:6px">
          <button type="button" class="btn btn-ok btn-sm" id="btn-modal-tunnel-start" ${isTunnelStarting ? "disabled" : ""} onclick="startQuickTunnel(true)">${isTunnelStarting ? "建立與驗證中..." : "一鍵開啟外網"}</button>
          ${isTunnelStarting
            ? `<button type="button" class="btn btn-danger btn-sm" id="btn-modal-tunnel-cancel" onclick="cancelQuickTunnelStart(false)">取消</button>`
            : ""}
          ${!tunnel.binary_found && tunnel.install_hint
            ? `<button type="button" class="btn btn-sm" onclick='copyTextToClipboard(${jsAttr(tunnel.install_hint)}, "已複製手動安裝指令")'>手動安裝指令</button>`
            : ""}
        </div>
      </div>
    `;

  const lanCands = Array.isArray(d.lan_candidates) ? d.lan_candidates : [];
  const lanSelectOptions = [
    `<option value="" ${!d.selected_lan_ip ? "selected" : ""}>自動選擇最佳區網（目前：${escapeHtml(d.lan_ip || "127.0.0.1")}）</option>`,
    ...lanCands.map((c) => {
      const sel = d.selected_lan_ip === c.ip ? "selected" : "";
      const tag = c.kind === "physical_lan" ? "推薦" : c.kind === "vpn_mesh" ? "VPN" : "虛擬網卡";
      return `<option value="${escapeHtml(c.ip)}" ${sel}>${escapeHtml(c.ip)} — ${escapeHtml(c.name)}（${tag}）</option>`;
    }),
  ].join("");

  const fw = d.firewall || null;
  const fwWarnHtml =
    fw && fw.platform === "win32" && fw.status === "blocked_or_missing"
      ? `
        <div class="tunnel-err-box" style="margin-top:8px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
          <span>Windows 防火牆尚未放行 Port ${escapeHtml(String(d.port || 3000))}，手機連家裡 Wi-Fi 可能會逾時失敗。</span>
          <button type="button" class="btn btn-warn btn-sm" id="btn-modal-fw-fix" onclick="runFirewallAutoFix(true)">一鍵開放防火牆</button>
        </div>
      `
      : fw && fw.platform === "win32" && fw.status === "allowed"
        ? `<div class="meta-line" style="margin-top:6px"><span class="status-dot-ok">Windows 防火牆已放行 Port ${escapeHtml(String(d.port || 3000))}</span></div>`
        : "";

  const schemePanelHtml = useB
    ? `
      ${autoHttpsBadge}
      ${tunnelCardHtml}
    `
    : `
      <div class="tunnel-card" style="margin-top:10px">
        <div class="tunnel-head">
          <span class="tunnel-title">家裡 Wi-Fi 區網設定（速度最快、免外網）</span>
          <span class="${d.has_physical_lan ? "status-dot-ok" : "status-dot-warn"}">${d.has_physical_lan ? "已偵測實體區網" : "請確認區網網卡"}</span>
        </div>
        <div class="meta-line">手機與這台電腦連到<strong>同一個家裡 Wi-Fi</strong> 即可直接掃上方 QR Code。若電腦裝有虛擬機/WSL 導致連不上，請在下方切換實體網卡：</div>
        ${lanCands.length > 0 ? `
          <div class="field" style="margin-top:6px">
            <label class="field-label" for="mc-lan-ip-select">區網網卡 IP（Port ${escapeHtml(String(d.port || 3000))}）</label>
            <div class="row" style="gap:6px">
              <select id="mc-lan-ip-select" onchange="selectLanIpCandidate(this.value)" style="flex:1">${lanSelectOptions}</select>
              <button type="button" class="btn btn-sm" onclick="openConnectDiagnosticsModal()">連線健檢</button>
            </div>
          </div>
        ` : ""}
        ${fwWarnHtml}
      </div>
    `;

  const pinSectionHtml = d.pin_env_managed
    ? `<div class="meta-line" style="margin-top:8px">目前由系統環境變數控管備用 PIN 碼。</div>`
    : `
      <div class="field" style="margin-top:10px">
        <label class="field-label" for="mc-pin-input">備用 4 碼以上 PIN 密碼（選填，沒掃 QR 時可改輸密碼）</label>
        <div class="row">
          <input type="password" id="mc-pin-input" placeholder="${d.pin_enabled ? "輸入新 PIN 碼更新" : "例如 2468（不設也能正常配對）"}" style="flex:1;min-width:160px" />
          <button type="button" class="btn btn-sm" onclick="saveAccessPin()">${d.pin_enabled ? "更新 PIN" : "設定 PIN"}</button>
          ${d.pin_enabled ? '<button type="button" class="btn btn-danger btn-sm" onclick="clearAccessPin()">清除</button>' : ""}
        </div>
      </div>
    `;

  const advInnerHtml = useB
    ? `
      <div class="field">
        <label class="field-label" for="mc-remote-url">固定自訂外網網址（Tailscale / 自有網域，一般用戶可留空）</label>
        <div class="row" style="flex-wrap:nowrap">
          <input type="text" id="mc-remote-url" value="${escapeHtml(d.remote_https_url || "")}" placeholder="https://my-pc.tailnet.ts.net" />
          <button type="button" class="btn btn-primary btn-sm" onclick="saveRemoteHttpsSettings()">套用</button>
        </div>
      </div>
      <div class="connect-cmd">
        <code>${escapeHtml(d.commands.scheme_b_tailscale)}</code>
        <button type="button" class="btn btn-sm" onclick='copyTextToClipboard(${jsAttr(d.commands.scheme_b_tailscale)}, "已複製 Tailscale 指令")'>複製</button>
      </div>
    `
    : `
      <div class="meta-line" style="margin-bottom:8px">
        本機加密狀態：<span class="${d.local_https_active ? "status-dot-ok" : "status-dot-warn"}">${d.local_https_active ? "已啟用本機 HTTPS :" + d.lan_https_port : "目前為一般區網 HTTP :" + d.port + "（家裡直接玩已足夠）"}</span>
      </div>
      <div class="field">
        <label class="field-label" for="mc-lan-port">區網 HTTPS 連接埠</label>
        <div class="row" style="flex-wrap:nowrap">
          <input type="number" id="mc-lan-port" min="1024" max="65535" value="${escapeHtml(String(d.lan_https_port || 3443))}" style="max-width:140px" />
          <button type="button" class="btn btn-sm" onclick="saveRemoteHttpsSettings()">儲存埠號</button>
        </div>
      </div>
      <div class="connect-cmd">
        <code>${escapeHtml(d.commands.scheme_a_mkcert)}</code>
        <button type="button" class="btn btn-sm" onclick='copyTextToClipboard(${jsAttr(d.commands.scheme_a_mkcert)}, "已複製 mkcert 指令")'>複製</button>
      </div>
      <div class="connect-cmd">
        <code>${escapeHtml(d.commands.scheme_a_run)}</code>
        <button type="button" class="btn btn-sm" onclick='copyTextToClipboard(${jsAttr(d.commands.scheme_a_run)}, "已複製啟動指令")'>複製</button>
      </div>
    `;

  const bodyHtml = `
    <div class="connect-hero">
      <div class="qr-box">${displayQr}</div>
      <div>
        ${gameNote}
        ${pairBlockHtml}
        <div class="connect-url-box">${escapeHtml(displayUrl)}</div>
        <div class="row" style="gap:6px">
          <button type="button" class="btn btn-primary btn-sm" onclick="generatePairTicket(true)">${hasPair ? "重產新 QR" : "產生配對 QR"}</button>
          <button type="button" class="btn btn-sm" onclick='copyTextToClipboard(${jsAttr(displayUrl)}, ${jsAttr(hasPair ? "已複製配對連結" : "已複製連線網址")})'>${hasPair ? "複製配對連結" : "複製網址"}</button>
          <button type="button" class="btn btn-sm" onclick="triggerPwaInstall()">加到手機桌面</button>
        </div>
      </div>
    </div>

    <div class="seg-group" style="width:100%;display:grid;grid-template-columns:1fr 1fr">
      <button type="button" class="seg-btn ${useB ? "active" : ""}" onclick="switchConnectScheme('B')">出門用外網（4G/5G 也能玩）</button>
      <button type="button" class="seg-btn ${!useB ? "active" : ""}" onclick="switchConnectScheme('A')">家裡用 Wi-Fi（最快免外網）</button>
    </div>

    ${schemePanelHtml}

    <div class="connect-section">
      <div class="connect-section-title">
        <span>安全鎖（防止陌生人連入）</span>
        <span class="meta-line">
          <span class="${d.gate_active ? "status-dot-ok" : "status-dot-warn"}">${d.gate_active ? "已上鎖（安全）" : "未上鎖"}</span>
          <span class="meta-sep">·</span>
          <span>已綁定 ${Number(d.trusted_device_count || 0)} 台</span>
        </span>
      </div>
      <div class="row" style="gap:6px;margin-top:6px">
        <button type="button" class="btn btn-sm ${d.strict_device_lock ? "btn-danger" : "btn-primary"}" onclick="toggleStrictDeviceLock(true)">${d.strict_device_lock ? "關閉安全鎖" : "開啟安全鎖"}</button>
        <button type="button" class="btn btn-sm" onclick="jumpToLibraryDevices()">管理已綁定裝置</button>
      </div>
    </div>

    <details class="adv-details">
      <summary>進階選項（備用 PIN 碼 / 自訂網址與憑證指令）</summary>
      <div class="adv-details-body">
        ${pinSectionHtml}
        <div style="margin-top:12px">${advInnerHtml}</div>
      </div>
    </details>
  `;

  const lockSessionBtn = d.gate_active
    ? '<button type="button" class="btn btn-warn btn-sm" onclick="logoutSession()">登出並鎖定</button>'
    : "";

  showModal(
    "手機／其他電腦連線配對",
    bodyHtml,
    `${lockSessionBtn}<a class="btn btn-sm" href="${escapeHtml(d.target_play_path || "/lan/")}">開啟網頁遊戲庫</a><button type="button" class="btn" onclick="closeModal()">關閉</button>`,
    true
  );
  MOBILE_MODAL_OPEN = true;
  if (hasPair) startPairCountdown();
}

function jumpToLibraryDevices() {
  closeModal();
  const libNav = document.querySelector('.nav-link[data-tab="library"]');
  switchTab("library", libNav);
  refreshLibrary();
  refreshLanStatus();
  refreshDevices();
}

async function generatePairTicket(enableLock = true) {
  const sessionAtStart = MODAL_SESSION_ID;
  try {
    const res = await api("/api/devices/pair_token", "POST", {
      scheme: CONNECT_SCHEME,
      game_id: CONNECT_GAME_ID || "",
      enable_lock: enableLock,
    });
    ACTIVE_PAIR_TICKET = {
      pair_url: res.pair_url,
      short_code: res.short_code,
      expires_at: res.expires_at,
      qr_svg: res.qr_svg,
    };
    if (MOBILE_CONNECT_DATA) {
      MOBILE_CONNECT_DATA.strict_device_lock = !!res.strict_device_lock;
      MOBILE_CONNECT_DATA.gate_active = !!(res.strict_device_lock || MOBILE_CONNECT_DATA.pin_enabled);
      MOBILE_CONNECT_DATA.trusted_device_count = (res.devices || []).length;
    }
    if (res.devices) {
      DEVICES_STATE.devices = res.devices;
      DEVICES_STATE.strict_device_lock = !!res.strict_device_lock;
      renderDevicesPanel();
    }
    if (MOBILE_MODAL_OPEN && MODAL_SESSION_ID === sessionAtStart) {
      renderMobileConnectModal();
    }
    showToast("已產生 5 分鐘單次配對 QR 與 6 位數配對碼（主機已自動保護）", "ok");
  } catch (e) {
    showToast(e.message, "err");
  }
}

async function switchConnectScheme(scheme) {
  CONNECT_SCHEME = scheme === "A" ? "A" : "B";
  if (ACTIVE_PAIR_TICKET) {
    await generatePairTicket(Boolean(MOBILE_CONNECT_DATA && MOBILE_CONNECT_DATA.strict_device_lock));
  } else {
    renderMobileConnectModal();
  }
}

async function openMobileConnectModal(gameId = "", autoGeneratePair = false) {
  try {
    stopPairCountdown();
    ACTIVE_PAIR_TICKET = null;
    CONNECT_GAME_ID = gameId || "";
    // Auto-start remote server when user initiates pairing so scanning QR works immediately
    if (autoGeneratePair && (!LAST_LAN_STATUS || !LAST_LAN_STATUS.running)) {
      try {
        renderLanStatus(await api("/api/lan/start", "POST", {}));
      } catch (_) {}
    }
    const qs = CONNECT_GAME_ID ? `?game_id=${encodeURIComponent(CONNECT_GAME_ID)}` : "";
    const data = await api(`/api/mobile/connect${qs}`);
    MOBILE_CONNECT_DATA = data;
    CONNECT_SCHEME = (data.scheme_b_url || (data.tunnel && data.tunnel.running)) ? "B" : "A";
    renderMobileConnectModal();
    if (autoGeneratePair || data.gate_active) {
      await generatePairTicket(Boolean(autoGeneratePair || data.strict_device_lock));
    }
  } catch (e) {
    showNotice(e.message, "讀取遠端連線設定失敗");
  }
}

let LAST_LAN_STATUS = null;
let TUNNEL_START_ABORT = null;
let TUNNEL_STARTING_LOCAL = false;
let TUNNEL_CANCELLED_BY_USER = false;
let TUNNEL_PHASE_POLL = null;

function stopTunnelPhasePoll() {
  if (TUNNEL_PHASE_POLL) {
    clearInterval(TUNNEL_PHASE_POLL);
    TUNNEL_PHASE_POLL = null;
  }
}

function startTunnelPhasePoll() {
  stopTunnelPhasePoll();
  TUNNEL_PHASE_POLL = setInterval(async () => {
    if (!TUNNEL_STARTING_LOCAL) {
      stopTunnelPhasePoll();
      return;
    }
    try {
      const t = await api("/api/tunnel/status");
      const msgEl = document.getElementById("mc-tunnel-phase-msg");
      if (msgEl && t.phase_label) msgEl.textContent = t.phase_label;
      const step1State = document.getElementById("step1-state");
      if (step1State && t.phase_label) {
        step1State.textContent = t.phase === "verifying" ? "實測外網中..." : t.phase === "downloading" ? "下載元件中..." : "開啟外網中...";
      }
      const box = document.getElementById("lan-status-box");
      if (box && t.phase_label) {
        box.innerHTML = `狀態：<span class="status-dot-warn">${escapeHtml(t.phase_label)}</span>`;
      }
      if (MOBILE_CONNECT_DATA) MOBILE_CONNECT_DATA.tunnel = t;
    } catch (_) {}
  }, 900);
}

async function selectLanIpCandidate(ip) {
  try {
    const res = await api("/api/connect/lan_ip", "POST", {
      ip: ip || "",
      game_id: CONNECT_GAME_ID || "",
    });
    if (res.connect) MOBILE_CONNECT_DATA = res.connect;
    if (res.lan_status) renderLanStatus(res.lan_status);
    if (ACTIVE_PAIR_TICKET) {
      await generatePairTicket(Boolean(MOBILE_CONNECT_DATA && MOBILE_CONNECT_DATA.strict_device_lock));
    } else if (MOBILE_MODAL_OPEN) {
      renderMobileConnectModal();
    }
    showToast(ip ? `已切換區網 IP：${ip}` : "已切換為自動偵測實體區網", "ok");
  } catch (e) {
    showToast(e.message || "切換區網 IP 失敗", "err");
  }
}

async function runFirewallAutoFix(fromConnectModal = false) {
  const btn = document.getElementById("btn-modal-fw-fix") || document.getElementById("btn-diag-fw-fix");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "等待系統授權中...";
  }
  try {
    const res = await api("/api/connect/firewall_fix", "POST", {});
    showToast(res.message || "Windows 防火牆已放行", "ok");
    if (fromConnectModal) {
      await openMobileConnectModal(CONNECT_GAME_ID, Boolean(ACTIVE_PAIR_TICKET));
    } else {
      await openConnectDiagnosticsModal();
    }
  } catch (e) {
    showToast(e.message || "無法自動設定防火牆", "err");
    if (btn) {
      btn.disabled = false;
      btn.textContent = "一鍵開放防火牆";
    }
  }
}

async function openConnectDiagnosticsModal() {
  MOBILE_MODAL_OPEN = false;
  showModal(
    "區網與外網連線健檢",
    `<div class="meta-line" style="padding:18px 0;text-align:center">正在實測本機伺服、區網網卡、Windows 防火牆與外網連通性...</div>`,
    `<button type="button" class="btn" onclick="closeModal()">關閉</button>`,
    false
  );
  try {
    const rep = await api("/api/connect/diagnose");
    const itemsHtml = (rep.checks || []).map((c) => {
      const badgeCls = c.severity === "ok" ? "status-dot-ok" : c.severity === "warn" ? "status-dot-warn" : "st-failed";
      const badgeText = c.severity === "ok" ? "通過" : c.severity === "warn" ? "需注意" : "失敗";
      const hintHtml = c.action_hint
        ? `<div class="meta-line" style="margin-top:4px;color:#fcd34d">建議：${escapeHtml(c.action_hint)}</div>`
        : "";
      return `
        <div class="device-item" style="align-items:flex-start">
          <div class="device-info">
            <div class="device-name-row">
              <span>${escapeHtml(c.title)}</span>
              <span class="${badgeCls}" style="font-size:12px;font-weight:700">${badgeText}</span>
            </div>
            <div class="device-sub" style="margin-top:3px;white-space:normal">${escapeHtml(c.detail)}</div>
            ${hintHtml}
          </div>
        </div>
      `;
    }).join("");

    const fwBtn =
      rep.firewall && rep.firewall.can_auto_fix
        ? `<button type="button" class="btn btn-warn btn-sm" id="btn-diag-fw-fix" onclick="runFirewallAutoFix(false)">一鍵開放 Windows 防火牆</button>`
        : "";

    const bodyHtml = `
      <div class="meta-line" style="margin-bottom:10px">
        <span>區網網址：<strong>${escapeHtml(rep.lan_url || "")}</strong></span>
        ${rep.external_url ? `<span class="meta-sep">·</span><span>外網網址：<strong>${escapeHtml(rep.external_url)}</strong></span>` : ""}
      </div>
      <div class="device-list">${itemsHtml}</div>
      <div class="meta-line" style="margin-top:12px;line-height:1.6">
        小提示：手機連家裡 Wi-Fi 時，請確認手機與電腦連在<strong>同一個路由器 Wi-Fi</strong>（且未開啟路由器「AP 隔離 / 訪客網路」）。若仍受網路限制，請改用「一鍵開外網」。
      </div>
    `;
    showModal(
      "區網與外網連線健檢",
      bodyHtml,
      `${fwBtn}<button type="button" class="btn btn-sm" onclick="openConnectDiagnosticsModal()">重新檢測</button><button type="button" class="btn btn-primary btn-sm" onclick="openMobileConnectModal('', true)">前往配對 QR</button><button type="button" class="btn" onclick="closeModal()">關閉</button>`,
      false
    );
  } catch (e) {
    showNotice(e.message || "連線健檢失敗", "連線健檢失敗");
  }
}

async function cancelQuickTunnelStart(silent = false) {
  TUNNEL_CANCELLED_BY_USER = true;
  TUNNEL_STARTING_LOCAL = false;
  stopTunnelPhasePoll();
  if (TUNNEL_START_ABORT) {
    try { TUNNEL_START_ABORT.abort(); } catch (_) {}
    TUNNEL_START_ABORT = null;
  }
  try {
    const res = await api("/api/tunnel/stop", "POST", { game_id: CONNECT_GAME_ID || "" });
    if (res && res.connect) MOBILE_CONNECT_DATA = res.connect;
  } catch (_) {}
  await refreshLanStatus();
  if (MOBILE_MODAL_OPEN && MOBILE_CONNECT_DATA) {
    renderMobileConnectModal();
  }
  if (!silent) {
    showToast("已取消建立外網通道");
  }
}

async function startQuickTunnel(fromModal = false) {
  if (TUNNEL_STARTING_LOCAL) return;
  TUNNEL_STARTING_LOCAL = true;
  TUNNEL_CANCELLED_BY_USER = false;
  TUNNEL_START_ABORT = new AbortController();
  startTunnelPhasePoll();

  const libBtn = document.getElementById("btn-lib-tunnel");
  if (libBtn) {
    libBtn.disabled = false;
    libBtn.textContent = "取消建立通道";
    libBtn.className = "btn btn-danger btn-sm";
  }
  if (fromModal && MOBILE_MODAL_OPEN && MOBILE_CONNECT_DATA) {
    renderMobileConnectModal();
  }

  try {
    const res = await api(
      "/api/tunnel/start",
      "POST",
      {
        enable_lock: true,
        game_id: CONNECT_GAME_ID || "",
      },
      { signal: TUNNEL_START_ABORT.signal },
    );
    TUNNEL_STARTING_LOCAL = false;
    TUNNEL_START_ABORT = null;
    stopTunnelPhasePoll();
    if (TUNNEL_CANCELLED_BY_USER) return;

    if (res.connect) MOBILE_CONNECT_DATA = res.connect;
    CONNECT_SCHEME = "B";
    await refreshLanStatus();
    await refreshDevices();

    const latNote = res.tunnel && res.tunnel.latency_ms !== null && res.tunnel.latency_ms !== undefined
      ? `（已實測可連通 · ${res.tunnel.latency_ms}ms）`
      : "（已實測可連通）";

    if (fromModal) {
      if (MOBILE_MODAL_OPEN) {
        renderMobileConnectModal();
        await generatePairTicket(true);
      } else {
        showToast(`外網 HTTPS 通道已開啟${latNote}`, "ok");
      }
    } else {
      showToast(`外網 HTTPS 通道已開啟${latNote}`, "ok");
      await openMobileConnectModal("", true);
    }
  } catch (e) {
    TUNNEL_STARTING_LOCAL = false;
    TUNNEL_START_ABORT = null;
    stopTunnelPhasePoll();
    if (TUNNEL_CANCELLED_BY_USER || (e && e.name === "AbortError")) {
      return;
    }
    showToast(e.message || "外網通道啟動失敗", "err");
    await refreshLanStatus();
    if (fromModal && MOBILE_MODAL_OPEN && MOBILE_CONNECT_DATA) {
      try {
        MOBILE_CONNECT_DATA.tunnel = await api("/api/tunnel/status");
      } catch (_) {}
      if (MOBILE_MODAL_OPEN) {
        renderMobileConnectModal();
      }
    }
  } finally {
    stopTunnelPhasePoll();
    if (LAST_LAN_STATUS) {
      renderLanStatus(LAST_LAN_STATUS);
    }
  }
}

async function stopQuickTunnel(fromModal = false) {
  const modalBtn = document.getElementById("btn-modal-tunnel-stop");
  const libBtn = document.getElementById("btn-lib-tunnel");
  if (modalBtn) modalBtn.disabled = true;
  if (libBtn) libBtn.disabled = true;
  try {
    const res = await api("/api/tunnel/stop", "POST", { game_id: CONNECT_GAME_ID || "" });
    if (res.connect) MOBILE_CONNECT_DATA = res.connect;
    ACTIVE_PAIR_TICKET = null;
    stopPairCountdown();
    await refreshLanStatus();
    if (fromModal && MOBILE_MODAL_OPEN) {
      renderMobileConnectModal();
    }
    showToast("外網 HTTPS 通道已關閉");
  } catch (e) {
    showToast(e.message, "err");
  } finally {
    if (modalBtn) modalBtn.disabled = false;
    if (libBtn) libBtn.disabled = false;
  }
}

async function toggleQuickTunnelFromLibrary() {
  if (TUNNEL_STARTING_LOCAL) {
    await cancelQuickTunnelStart(false);
    return;
  }
  const isRunning = Boolean(LAST_LAN_STATUS && LAST_LAN_STATUS.tunnel && LAST_LAN_STATUS.tunnel.running);
  if (isRunning) {
    await stopQuickTunnel(false);
  } else {
    await startQuickTunnel(false);
  }
}

async function saveRemoteHttpsSettings() {
  try {
    const urlEl = document.getElementById("mc-remote-url");
    const portEl = document.getElementById("mc-lan-port");
    const payload = {
      remote_https_url: urlEl ? urlEl.value.trim() : (MOBILE_CONNECT_DATA?.remote_https_url || ""),
      lan_https_port: portEl ? Number(portEl.value) : (MOBILE_CONNECT_DATA?.lan_https_port || 3443),
      game_id: CONNECT_GAME_ID || "",
    };
    MOBILE_CONNECT_DATA = await api("/api/mobile/settings", "POST", payload);
    if (ACTIVE_PAIR_TICKET) {
      await generatePairTicket(Boolean(MOBILE_CONNECT_DATA.strict_device_lock));
    } else {
      renderMobileConnectModal();
    }
    refreshLanStatus();
    showToast("HTTPS 連線設定已更新", "ok");
  } catch (e) {
    showToast(e.message, "err");
  }
}

async function saveAccessPin() {
  const inp = document.getElementById("mc-pin-input");
  const pin = inp ? inp.value.trim() : "";
  if (pin.length < 4) return showToast("密碼至少需 4 碼", "err");
  try {
    await api("/api/auth/pin", "POST", { action: "set", pin });
    showToast("私密 PIN 密碼與裝置白名單已啟用", "ok");
    await refreshDevices();
    await openMobileConnectModal(CONNECT_GAME_ID, true);
  } catch (e) {
    showToast(e.message, "err");
  }
}

async function clearAccessPin() {
  try {
    await api("/api/auth/pin", "POST", { action: "clear" });
    showToast("已清除備用 PIN 碼");
    await refreshDevices();
    await openMobileConnectModal(CONNECT_GAME_ID);
  } catch (e) {
    showToast(e.message, "err");
  }
}

async function logoutSession() {
  try {
    if (typeof caches !== "undefined" && caches.delete) {
      await caches.delete("faptool-game-media-v1").catch(() => {});
    }
    if (navigator.serviceWorker && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({ type: "CLEAR_PRIVATE_CACHES" });
    }
    await api("/api/auth/logout", "POST", {});
  } catch (_) {}
  window.location.replace("/unlock?next=%2F");
}

/* ---- Verified Trusted Devices Management (Library Tab) ---- */
function formatRelativeTime(iso) {
  if (!iso) return "未知";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "剛剛";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分鐘前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小時前`;
  return new Date(ts).toLocaleDateString("zh-TW", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

function authMethodLabel(m) {
  if (m === "pair_qr") return "QR 配對";
  if (m === "pair_code") return "6 位數配對碼";
  if (m === "pin") return "PIN 驗證";
  return "主機信任";
}

function deviceKindLabel(t) {
  if (t === "mobile") return "手機";
  if (t === "tablet") return "平板";
  return "電腦";
}

function renderDevicesPanel() {
  const listEl = document.getElementById("devices-list");
  const statusEl = document.getElementById("devices-status-line");
  const lockBtn = document.getElementById("btn-toggle-device-lock");
  const revokeOthersBtn = document.getElementById("btn-revoke-others");
  const step2El = document.getElementById("remote-step-2");
  const step2State = document.getElementById("step2-state");
  const step3El = document.getElementById("remote-step-3");
  const step3State = document.getElementById("step3-state");
  if (!listEl || !statusEl) return;

  const devs = DEVICES_STATE.devices || [];
  const locked = Boolean(DEVICES_STATE.strict_device_lock || DEVICES_STATE.pin_enabled);

  if (step2El) step2El.classList.toggle("is-done", devs.length > 0);
  if (step2State) {
    step2State.textContent = devs.length > 0 ? `已綁定 ${devs.length} 台` : "尚未綁定";
    step2State.className = devs.length > 0 ? "step-state status-dot-ok" : "step-state";
  }
  if (step3El) step3El.classList.toggle("is-done", locked);
  if (step3State) {
    step3State.textContent = locked ? "已上鎖（安全）" : "未上鎖";
    step3State.className = locked ? "step-state status-dot-ok" : "step-state status-dot-warn";
  }

  statusEl.innerHTML =
    `共 <strong>${devs.length}</strong> 台已綁定` +
    `<span class="meta-sep">·</span>` +
    `<span class="${locked ? "status-dot-ok" : "status-dot-warn"}">${locked ? "安全鎖已開啟" : "未上鎖（同 Wi-Fi 可連入）"}</span>`;

  if (lockBtn) {
    lockBtn.textContent = DEVICES_STATE.strict_device_lock ? "關閉安全鎖" : "開啟安全鎖";
    lockBtn.className = DEVICES_STATE.strict_device_lock ? "btn btn-sm" : "btn btn-sm";
  }
  const othersCount = devs.filter(d => !d.is_current).length;
  if (revokeOthersBtn) {
    revokeOthersBtn.style.display = othersCount > 0 ? "inline-flex" : "none";
  }

  if (devs.length === 0) {
    listEl.innerHTML = `<div class="meta-line" style="padding:8px 0">尚無已綁定裝置 · 點上方「顯示配對 QR」以手機掃碼加入</div>`;
    return;
  }

  listEl.innerHTML = devs.map((d) => {
    const curBadge = d.is_current ? '<span class="device-current-badge">本機</span>' : "";
    const metaText = `${d.os} · ${d.browser} · ${authMethodLabel(d.auth_method)} · 最近使用：${formatRelativeTime(d.last_seen_at)}`;
    return `
      <div class="device-item">
        <div class="device-main">
          <div class="device-kind">${escapeHtml(deviceKindLabel(d.device_type))}</div>
          <div class="device-info">
            <div class="device-name-row">
              <span>${escapeHtml(d.name)}</span>
              ${curBadge}
            </div>
            <div class="device-sub">${escapeHtml(metaText)}</div>
          </div>
        </div>
        <div class="device-actions">
          <button type="button" class="btn btn-sm" onclick='openRenameDeviceModal(${jsAttr(d.id)}, ${jsAttr(d.name)})' data-tip="幫這台裝置取一個好認的名字">改名</button>
          <button type="button" class="btn btn-danger btn-sm" onclick='revokeTrustedDevice(${jsAttr(d.id)}, ${jsAttr(d.name)}, ${d.is_current ? "true" : "false"})' data-tip="移除這台裝置的連線權限">移除</button>
        </div>
      </div>
    `;
  }).join("");
}

async function refreshDevices() {
  try {
    DEVICES_STATE = await api("/api/devices");
    renderDevicesPanel();
  } catch (_) {}
}

async function toggleStrictDeviceLock(refreshConnectModal = false) {
  const nextVal = !Boolean(DEVICES_STATE.strict_device_lock);
  try {
    const res = await api("/api/devices/lock", "POST", { enabled: nextVal });
    DEVICES_STATE.strict_device_lock = !!res.strict_device_lock;
    if (res.devices) DEVICES_STATE.devices = res.devices;
    renderDevicesPanel();
    showToast(
      nextVal
        ? "安全鎖已開啟（只允許清單內已綁定的裝置連入）"
        : "安全鎖已關閉",
      nextVal ? "ok" : "info"
    );
    if (refreshConnectModal) {
      await openMobileConnectModal(CONNECT_GAME_ID, nextVal);
    }
  } catch (e) {
    showNotice(e.message, "更新安全鎖失敗");
  }
}

function openRenameDeviceModal(deviceId, currentName) {
  showModal(
    "重新命名已驗證裝置",
    `
      <div class="field">
        <label class="field-label" for="rename-dev-input">裝置名稱（例如：我的 iPhone、客廳筆電）</label>
        <input type="text" id="rename-dev-input" maxlength="48" value="${escapeHtml(currentName)}" onkeydown='if(event.key==="Enter") submitRenameDevice(${jsAttr(deviceId)})' />
      </div>
    `,
    `<button type="button" class="btn" onclick="closeModal()">取消</button><button type="button" class="btn btn-primary" onclick='submitRenameDevice(${jsAttr(deviceId)})'>儲存名稱</button>`
  );
  setTimeout(() => {
    const el = document.getElementById("rename-dev-input");
    if (el) { el.focus(); el.select(); }
  }, 30);
}

async function submitRenameDevice(deviceId) {
  const inp = document.getElementById("rename-dev-input");
  const name = inp ? inp.value.trim() : "";
  if (!name) return showToast("請輸入裝置名稱", "err");
  try {
    const res = await api("/api/devices/rename", "POST", { id: deviceId, name });
    if (res.devices) DEVICES_STATE.devices = res.devices;
    renderDevicesPanel();
    closeModal();
    showToast("裝置名稱已更新", "ok");
  } catch (e) {
    showToast(e.message, "err");
  }
}

function revokeTrustedDevice(deviceId, deviceName, isCurrent) {
  const msg = isCurrent
    ? `確定移除「${deviceName}」（目前正在使用的這台裝置）？若已啟用安全鎖定，移除後本機需重新驗證。`
    : `確定移除「${deviceName}」？移除後該裝置將立即失去存取書庫與同步存檔的權限。`;
  showConfirm("確認移除已驗證裝置", msg, async () => {
    try {
      const res = await api("/api/devices/revoke", "POST", { id: deviceId });
      if (res.devices) DEVICES_STATE.devices = res.devices;
      renderDevicesPanel();
      showToast(`已移除裝置：${deviceName}`, "ok");
      if (res.revoked_self && (DEVICES_STATE.strict_device_lock || DEVICES_STATE.pin_enabled)) {
        window.location.replace("/unlock?next=%2F");
      }
    } catch (e) {
      showNotice(e.message, "移除失敗");
    }
  });
}

function revokeOtherDevices() {
  showConfirm(
    "確認移除其他所有裝置",
    "確定立即踢除除「目前這台裝置」以外的所有已驗證機器？被踢除的手機與電腦將需重新配對才能連線。",
    async () => {
      try {
        const res = await api("/api/devices/revoke_others", "POST", {});
        if (res.devices) DEVICES_STATE.devices = res.devices;
        renderDevicesPanel();
        showToast(`已移除其他 ${res.removed_count || 0} 台裝置`, "ok");
      } catch (e) {
        showNotice(e.message, "操作失敗");
      }
    }
  );
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && document.getElementById("modal-bg").classList.contains("open")) {
    closeModal();
  }
});


function renderLanStatus(st) {
  LAST_LAN_STATUS = st;
  const box = document.getElementById("lan-status-box");
  const startBtn = document.getElementById("btn-lan-start");
  const stopBtn = document.getElementById("btn-lan-stop");
  const tunnelBtn = document.getElementById("btn-lib-tunnel");
  const step1El = document.getElementById("remote-step-1");
  const step1State = document.getElementById("step1-state");
  const step1Url = document.getElementById("step1-url");
  if (!box) return;

  const tunnel = st.tunnel || {};
  const isRunning = !!st.running;
  const isTunnelOn = !!tunnel.running;
  const isTunnelStarting = !!(TUNNEL_STARTING_LOCAL || tunnel.starting);

  if (startBtn) {
    startBtn.style.display = isRunning ? "none" : "inline-flex";
    startBtn.disabled = isRunning;
  }
  if (stopBtn) {
    stopBtn.style.display = isRunning ? "inline-flex" : "none";
    stopBtn.disabled = !isRunning;
  }

  if (tunnelBtn) {
    if (isTunnelStarting) {
      tunnelBtn.textContent = "取消開外網";
      tunnelBtn.className = "btn btn-danger btn-sm";
      tunnelBtn.disabled = false;
    } else if (isTunnelOn) {
      tunnelBtn.textContent = "關閉外網";
      tunnelBtn.className = "btn btn-danger btn-sm";
      tunnelBtn.disabled = false;
    } else {
      tunnelBtn.textContent = "一鍵開外網";
      tunnelBtn.className = "btn btn-ok btn-sm";
      tunnelBtn.disabled = false;
    }
  }

  if (step1El) step1El.classList.toggle("is-done", isRunning || isTunnelOn);
  if (step1State) {
    if (isTunnelStarting) {
      step1State.textContent = tunnel.phase === "verifying" ? "實測外網中..." : tunnel.phase === "downloading" ? "下載元件中..." : "開啟外網中...";
      step1State.className = "step-state status-dot-warn";
    } else if (isTunnelOn) {
      step1State.textContent = tunnel.verified ? "外網已驗證" : "外網已開啟";
      step1State.className = "step-state status-dot-ok";
    } else if (isRunning) {
      step1State.textContent = "家裡 Wi-Fi 已開啟";
      step1State.className = "step-state status-dot-ok";
    } else {
      step1State.textContent = "尚未開啟";
      step1State.className = "step-state";
    }
  }

  const portalHref = st.portal_path || "/lan/";
  const activeUrl = isTunnelOn && tunnel.url
    ? tunnel.url + portalHref
    : (st.external_url || st.lan_url || st.url || (window.location.origin + portalHref));

  if (step1Url) {
    if (isRunning || isTunnelOn) {
      step1Url.style.display = "block";
      const linkHref = isTunnelOn && tunnel.url ? activeUrl : portalHref;
      step1Url.innerHTML = `<a href="${escapeHtml(linkHref)}" target="_blank" rel="noopener">${escapeHtml(activeUrl)}</a>`;
    } else {
      step1Url.style.display = "none";
      step1Url.textContent = "";
    }
  }

  if (isTunnelStarting) {
    box.innerHTML = `狀態：<span class="status-dot-warn">${escapeHtml(tunnel.phase_label || "正在建立外網加密通道...")}</span>`;
  } else if (isTunnelOn) {
    const latStr = tunnel.latency_ms !== null && tunnel.latency_ms !== undefined ? ` · ${tunnel.latency_ms}ms` : "";
    box.innerHTML = `狀態：<span class="status-dot-ok">外網已開啟（4G/5G 可連${latStr}）</span><span class="meta-sep">·</span><span>點「顯示配對 QR」掃碼開玩</span>`;
  } else if (!isTunnelOn && tunnel.phase === "error" && tunnel.error) {
    const lanFallback = isRunning
      ? `<span class="meta-sep">·</span><span>家裡 Wi-Fi 仍可用 (${escapeHtml(st.lan_ip || "")}:${escapeHtml(String(st.port || 3000))})</span>`
      : "";
    box.innerHTML = `狀態：<span class="st-failed">外網啟動失敗：${escapeHtml(tunnel.error)}</span>${lanFallback}`;
  } else if (isRunning) {
    const nicWarn = st.has_physical_lan === false ? ` <span class="status-dot-warn">（建議點「連線健檢」確認網卡）</span>` : "";
    box.innerHTML = `狀態：<span class="status-dot-ok">區網已開啟 (${escapeHtml(st.lan_ip || "")}:${escapeHtml(String(st.port || 3000))})</span>${nicWarn}<span class="meta-sep">·</span><span>點「顯示配對 QR」掃碼開玩</span>`;
  } else {
    box.innerHTML = `狀態：未開啟<span class="meta-sep">·</span>先點步驟 1 開啟連線，或直接點「顯示配對 QR」`;
  }
}

async function refreshLanStatus() {
  try { renderLanStatus(await api("/api/lan/status")); } catch (_) {}
}
async function startLanServer() {
  try {
    renderLanStatus(await api("/api/lan/start", "POST", {}));
    showToast("家裡 Wi-Fi 遠端連線已開啟，請進行步驟 2 掃碼配對", "ok");
  } catch (e) { showNotice(e.message, "開啟失敗"); }
}
async function stopLanServer() {
  try {
    renderLanStatus(await api("/api/lan/stop", "POST", {}));
    showToast("遠端連線已關閉");
  } catch (e) { showNotice(e.message, "關閉失敗"); }
}

async function refreshLibrary() {
  try {
    const res = await api("/api/library");
    const tbody = document.getElementById("library-tbody");
    if (!tbody) return;
    tbody.innerHTML = "";
    const games = res.games || [];
    if (games.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--muted);padding:32px">書庫尚無遊戲，請在工作台掃描或在上方加入路徑</td></tr>';
      return;
    }
    for (const g of games) {
      const tr = document.createElement("tr");
      const coverHtml = g.has_cover
        ? `<img class="cover-thumb" src="/api/library/cover/${encodeURIComponent(g.id)}?v=${g.cover_ver || 0}" alt="${escapeHtml(g.title)}" referrerpolicy="no-referrer" />`
        : `<div class="cover-fallback">${escapeHtml(g.engine || "MZ")}</div>`;
      const metaSub = [g.engine || "MV/MZ", g.rj_code || ""].filter(Boolean).join(" · ");
      const titleHtml = g.exists
        ? `<div style="font-weight:600">${escapeHtml(g.title)}</div><div class="meta-line" style="margin-top:2px">${escapeHtml(metaSub)}</div>`
        : `<div style="font-weight:600;color:#f87171">${escapeHtml(g.title)}（目錄不存在）</div>`;
      const saveCount = Number(g.save_count || 0);
      const dlBtn = g.rj_code
        ? `<button type="button" class="btn btn-sm" onclick='fetchLibraryCover(${jsAttr(g.id)})' data-tip="從 DLsite 自動下載此作品封面">抓封面</button>`
        : "";
      const isUnityWebGl = g.engine === "Unity-WebGL";
      const isTyrano = g.engine === "TyranoScript";
      const isWolf = g.engine === "WolfRPG";
      const isDesktopAdv = g.engine === "KiriKiri" || g.engine === "RenPy" || g.engine === "Artemis";
      const isDesktopNative = isDesktopAdv || isWolf;
      const isLocaleLaunchable = g.engine === "KiriKiri" || g.engine === "Artemis" || isWolf;
      const playTip = isUnityWebGl
        ? "透過瀏覽器雲端串流遊玩此 Unity WebGL 遊戲（支援區網與外網 HTTPS）"
        : isTyrano
          ? "透過瀏覽器雲端遊玩此 TyranoScript HTML5 ADV 遊戲（支援區網與外網 HTTPS）"
          : isDesktopNative
            ? "透過遠端桌面串流在手機或其他電腦遊玩（免轉區啟動主機視窗，含虛擬手把與存檔同步）"
            : "在此裝置瀏覽器直接開始遊玩（自動雙向同步電腦存檔，電腦端不開遊戲視窗）";
      const remotePlayBtnHtml = !g.exists
        ? `<span class="lib-desktop-badge">目錄遺失</span>`
        : `<button type="button" class="btn btn-primary btn-sm" onclick='playInBrowser(${jsAttr(g.id)})' data-tip="${playTip}">${isDesktopNative ? "遠端遊玩" : "遊玩"}</button>`;
      const qrBtnHtml = g.exists
        ? `<button type="button" class="btn btn-sm" onclick='openMobileConnectModal(${jsAttr(g.id)}, true)' data-tip="產生此遊戲專屬的手機／其他電腦配對 QR Code，掃碼直達遊玩">手機 QR</button>`
        : "";
      const localeBtnHtml = g.exists && isLocaleLaunchable
        ? `<button type="button" class="btn btn-sm" onclick='launchWithLocale(${jsAttr(g.game_dir)})' data-tip="於本機電腦以日本區碼 (ja-JP / CP932) 免轉區啟動此遊戲">免轉區啟動</button>`
        : "";
      const loadBtnHtml = isUnityWebGl || !g.exists
        ? ""
        : `<button type="button" class="btn btn-sm" onclick='loadLibraryGame(${jsAttr(g.game_dir)})' data-tip="切換工作台至此遊戲並載入其獨立快取與術語表">載入</button>`;
      const cachedCnt = Number(g.cached_count || 0);
      const hasPatched = Boolean(g.has_patched !== undefined ? g.has_patched : g.has_backup);
      const needsRepatch = Boolean(g.needs_repatch);
      const patchBadgeHtml = isUnityWebGl || !g.exists || cachedCnt <= 0
        ? ""
        : hasPatched && needsRepatch
          ? `<div class="meta-line" style="margin-top:2px"><span class="status-dot-warn">補丁待升級</span></div>`
          : hasPatched
            ? `<div class="meta-line" style="margin-top:2px"><span class="status-dot-ok">已寫回繁體</span></div>`
            : `<div class="meta-line" style="margin-top:2px"><span class="status-dot-warn">尚未寫回</span></div>`;
      const patchBtnHtml = !isUnityWebGl && g.exists && cachedCnt > 0 && (!hasPatched || needsRepatch)
        ? `<button type="button" class="btn btn-ok btn-sm" onclick='patchLibraryGame(${jsAttr(g.game_dir)})' data-tip="${needsRepatch ? "一鍵升級 KiriKiri 補丁為封包原地寫回與多路徑掛載格式" : "將已翻譯快取寫回遊戲檔案，使遊戲內載入繁體中文"}">${needsRepatch ? "更新補丁" : "寫回"}</button>`
        : "";
      const statCellHtml = isUnityWebGl
        ? `<div>Unity WebGL</div><div class="meta-line" style="margin-top:2px">雲端遊玩</div>`
        : isDesktopNative
          ? `<div>${cachedCnt} 句</div><div class="meta-line" style="margin-top:2px">存檔 ${saveCount} 筆 · 遠端串流</div>${patchBadgeHtml}`
          : `<div>${cachedCnt} 句</div><div class="meta-line" style="margin-top:2px">存檔 ${saveCount} 筆</div>${patchBadgeHtml}`;
      const novelBtnHtml = (isDesktopAdv || isTyrano) && g.exists && cachedCnt > 0
        ? `<button type="button" class="btn btn-sm" onclick='exportNovelPdf(${jsAttr(g.game_dir)})' data-tip="將已翻譯的 ADV 劇本整理成繁體小說 PDF 並直接存於此遊戲資料夾下">小說 PDF</button>`
        : "";
      tr.innerHTML = `
        <td class="lib-td-cover">${coverHtml}</td>
        <td>${titleHtml}</td>
        <td class="num-col">${statCellHtml}</td>
        <td class="path-col">${escapeHtml(g.game_dir)}</td>
        <td class="lib-td-actions">
          <div class="row" style="gap:6px">
            ${remotePlayBtnHtml}
            ${qrBtnHtml}
            ${localeBtnHtml}
            ${patchBtnHtml}
            ${novelBtnHtml}
            ${loadBtnHtml}
            ${dlBtn}
            <button type="button" class="btn btn-sm" onclick='pickLocalCover(${jsAttr(g.id)})' data-tip="從本機上傳自訂封面圖片">封面</button>
            <button type="button" class="btn btn-sm" onclick='removeLibraryGame(${jsAttr(g.id)})' data-tip="僅從書庫清單移除，不刪除硬碟遊戲檔">移除</button>
          </div>
        </td>
      `;
      tbody.appendChild(tr);
    }
  } catch (e) { console.error(e); }
}

async function fetchLibraryCover(gameId) {
  try {
    await api("/api/library/fetch_cover", "POST", { id: gameId });
    await refreshLibrary();
    showToast("封面下載完成", "ok");
  } catch (e) { showNotice(e.message, "抓取封面失敗"); }
}

function pickLocalCover(gameId) {
  const fileInp = document.getElementById("lib-cover-file");
  fileInp.value = "";
  fileInp.onchange = () => {
    const file = fileInp.files && fileInp.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        await api("/api/library/upload_cover", "POST", {
          id: gameId,
          filename: file.name,
          data_base64: reader.result,
        });
        await refreshLibrary();
        showToast("封面已更新", "ok");
      } catch (e) { showNotice(e.message, "上傳封面失敗"); }
    };
    reader.readAsDataURL(file);
  };
  fileInp.click();
}

async function addLibraryGame() {
  const inp = document.getElementById("lib-add-dir");
  const gdir = inp.value.trim();
  if (!gdir) return showToast("請先輸入遊戲目錄路徑", "err");
  try {
    await api("/api/library/add", "POST", { game_dir: gdir });
    inp.value = "";
    await refreshLibrary();
    showToast("已加入書庫", "ok");
  } catch (e) { showNotice(e.message, "加入失敗"); }
}

async function removeLibraryGame(id) {
  try {
    await api("/api/library/remove", "POST", { id });
    await refreshLibrary();
    showToast("已從書庫移除");
  } catch (e) { showNotice(e.message, "移除失敗"); }
}

async function loadLibraryGame(gameDir) {
  document.getElementById("game_dir").value = gameDir;
  const mainNav = document.querySelector('.nav-link[data-tab="main"]');
  switchTab("main", mainNav);
  await scanGame();
}

async function playInBrowser(gameId) {
  try {
    await api("/api/lan/start", "POST", {});
    window.location.href = `/play/${encodeURIComponent(gameId)}/`;
  } catch (e) {
    showNotice(e.message, "無法開啟試玩");
  }
}

// ---------------------------------------------------------------------------
// Private GitHub Release Dual-Track Auto-Update (User-Confirmed Only)
// ---------------------------------------------------------------------------
