let UPDATE_STATE = null;
let UPDATE_BANNER_HIDDEN_SESSION = false;
let UPDATE_MODAL_OPEN = false;

function formatBytesMb(bytes) {
  const n = Number(bytes || 0);
  if (!n) return "";
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function getTrackLabel(track) {
  if (track === "core") return "軌道 1 · 快速核心更新（秒換主程式與介面）";
  if (track === "full") return "軌道 2 · 完整隨身版更新（自動保留 ./data 個人資料）";
  return "已是最新";
}

function renderUpdateIndicators() {
  const st = UPDATE_STATE;
  const btn = document.getElementById("btn-topbar-update");
  const txt = document.getElementById("topbar-update-text");
  const banner = document.getElementById("update-banner");
  if (!btn || !txt || !banner || !st) return;

  const avail = st.available && st.available.update_available ? st.available : null;
  if (avail) {
    btn.classList.add("has-update");
    txt.innerHTML = `有新版本 <span class="upd-label-ver">v${escapeHtml(avail.latest_version)}</span>`;
  } else {
    btn.classList.remove("has-update");
    txt.innerHTML = `<span class="upd-label-ver">v${escapeHtml(st.current_version)} </span>更新`;
  }

  if (avail && !avail.dismissed && !UPDATE_BANNER_HIDDEN_SESSION) {
    const sizeText = formatBytesMb(avail.asset_size);
    const trackShort = avail.track === "core" ? "軌道 1 快速核心更新" : "軌道 2 完整隨身版更新";
    banner.style.display = "flex";
    banner.innerHTML = `
      <div class="update-banner-main">
        <div class="update-banner-title">發現您的私人更新版本 v${escapeHtml(avail.latest_version)}（目前 v${escapeHtml(st.current_version)}）</div>
        <div class="update-banner-desc">${escapeHtml(trackShort)}${sizeText ? ` · ${escapeHtml(sizeText)}` : ""} · 已開啟更新通知確認模式，點擊「立即更新」才會下載並套用。</div>
      </div>
      <div class="update-banner-actions">
        <button type="button" class="btn btn-ok btn-sm" onclick="confirmApplyUpdate()">立即更新</button>
        <button type="button" class="btn btn-sm" onclick="openUpdateModal()">查看詳情</button>
        <button type="button" class="btn btn-sm" onclick="dismissUpdateBannerLater()">稍後再說</button>
        <button type="button" class="btn btn-sm" onclick='skipUpdateVersion(${jsAttr(avail.latest_version)})'>略過此版</button>
      </div>
    `;
  } else {
    banner.style.display = "none";
    banner.innerHTML = "";
  }
}

async function refreshUpdateStatus() {
  try {
    UPDATE_STATE = await api("/api/update/status");
    renderUpdateIndicators();
    if (UPDATE_MODAL_OPEN && document.getElementById("upd-modal-root")) {
      renderUpdateModal();
    }
  } catch {
    // ignore background status fetch failures
  }
}

function dismissUpdateBannerLater() {
  UPDATE_BANNER_HIDDEN_SESSION = true;
  renderUpdateIndicators();
}

async function skipUpdateVersion(ver) {
  try {
    const res = await api("/api/update/dismiss", "POST", { version: ver });
    UPDATE_STATE = res.status;
    renderUpdateIndicators();
    if (UPDATE_MODAL_OPEN && document.getElementById("upd-modal-root")) {
      renderUpdateModal();
    }
    showToast(`已略過 v${ver} 更新通知`);
  } catch (e) {
    showToast(e.message, "err");
  }
}

function openUpdateModal() {
  UPDATE_MODAL_OPEN = true;
  showModal(
    "私人雙軌更新中心（免安裝隨身版）",
    `<div id="upd-modal-root" class="stack" style="gap:12px"><div class="meta-line">正在讀取更新狀態...</div></div>`,
    `<button type="button" class="btn" onclick="closeUpdateModal()">關閉</button>`,
  );
  if (UPDATE_STATE) {
    renderUpdateModal();
  }
  refreshUpdateStatus().then(() => renderUpdateModal());
}

function closeUpdateModal() {
  UPDATE_MODAL_OPEN = false;
  closeModal();
}

function renderUpdateModal() {
  const root = document.getElementById("upd-modal-root");
  if (!root) return;
  const st = UPDATE_STATE;
  if (!st) {
    root.innerHTML = `<div class="meta-line">正在讀取更新狀態...</div>`;
    return;
  }
  const avail = st.available && st.available.update_available ? st.available : null;
  const checkedAtText = st.last_checked_at
    ? new Date(st.last_checked_at).toLocaleString()
    : "尚未檢查";

  const statusBoxHtml = avail
    ? `
      <div class="upd-card" style="border-color:rgba(52,211,153,0.45);background:rgba(52,211,153,0.06)">
        <div class="row-between">
          <div>
            <div style="font-size:14px;font-weight:700;color:#a7f3d0">有可用新版本：v${escapeHtml(avail.latest_version)}</div>
            <div class="meta-line" style="margin-top:4px">${escapeHtml(getTrackLabel(avail.track))}${avail.asset_size ? ` · ${escapeHtml(formatBytesMb(avail.asset_size))}` : ""}</div>
          </div>
          <div class="row">
            <button type="button" class="btn btn-ok btn-sm" id="btn-upd-apply" onclick="confirmApplyUpdate()" ${st.applying ? "disabled" : ""}>${st.applying ? "正在套用..." : "立即更新並重啟"}</button>
            <button type="button" class="btn btn-sm" onclick='skipUpdateVersion(${jsAttr(avail.latest_version)})'>略過此版</button>
          </div>
        </div>
        ${avail.release_notes ? `<pre class="log-console" style="height:auto;max-height:140px;margin-top:10px;white-space:pre-wrap">${escapeHtml(avail.release_notes)}</pre>` : ""}
        <div class="meta-line" style="margin-top:8px">檔案：${escapeHtml(avail.asset_name)} · SHA-256 強制驗證 · 自動保留 ./data 個人設定與已驗證裝置</div>
        ${!st.packaged_portable ? `<div class="meta-line" style="margin-top:6px;color:#fbbf24">目前處於開發預覽模式；正式一鍵原地套用請於 Windows 免安裝隨身版（FapTool.exe）中執行。</div>` : ""}
      </div>
    `
    : `
      <div class="upd-card">
        <div class="row-between">
          <div>
            <div style="font-size:13.5px;font-weight:600;color:var(--text)">目前版本：v${escapeHtml(st.current_version)}（執行環境代號 r${escapeHtml(st.current_runtime_version)}）</div>
            <div class="meta-line" style="margin-top:4px">上次檢查：${escapeHtml(checkedAtText)}${st.last_error ? ` · <span style="color:#fda4af">${escapeHtml(st.last_error)}</span>` : ""}</div>
          </div>
          <button type="button" class="btn btn-primary btn-sm" id="btn-upd-check" onclick="runUpdateCheck()" ${st.checking ? "disabled" : ""}>${st.checking ? "檢查中..." : "立即檢查更新"}</button>
        </div>
      </div>
    `;

  root.innerHTML = `
    ${statusBoxHtml}
    <div class="upd-card">
      <div style="font-size:13.5px;font-weight:600;color:var(--text);margin-bottom:6px">私人 GitHub Release 連線設定（僅供本人自動更新）</div>
      <div class="meta-line" style="display:block;margin-bottom:12px;line-height:1.55">
        專案可完全保持 <strong>Private（私人）</strong>，不需公開 Release。本機僅保存您自己的唯讀 Token，絕不回傳明文也不會被打包外洩。
      </div>
      <div class="grid2">
        <div>
          <label for="upd-repo">私人 GitHub 倉庫（擁有者/倉庫名）</label>
          <input type="text" id="upd-repo" value="${escapeHtml(st.repo || "")}" placeholder="例如：myname/faptool-private" autocomplete="off" />
        </div>
        <div>
          <label for="upd-token">私人存取 Token（Fine-grained · Contents 唯讀）</label>
          <input type="password" id="upd-token" value="" placeholder="${st.has_token ? `已儲存：${escapeHtml(st.token_masked)}（留空維持不變）` : "貼上 github_pat_...（唯讀權限）"}" autocomplete="new-password" />
        </div>
      </div>
      <div class="row-between" style="margin-top:12px">
        <label class="upd-chk">
          <input type="checkbox" id="upd-auto-check" ${st.auto_check ? "checked" : ""} />
          啟動時背景檢查更新（僅跳出通知，由我決定是否更新）
        </label>
        <div class="row">
          ${st.has_token && st.token_source === "config" ? `<button type="button" class="btn btn-sm" onclick="clearUpdateToken()">清除 Token</button>` : ""}
          <button type="button" class="btn btn-sm" onclick="saveUpdateConfig(false)">儲存設定</button>
          <button type="button" class="btn btn-primary btn-sm" onclick="saveUpdateConfig(true)">儲存並檢查更新</button>
        </div>
      </div>
      ${st.token_source === "env" ? `<div class="meta-line" style="margin-top:8px;color:#93c5fd">目前由環境變數 FAPTOOL_GITHUB_TOKEN 提供憑證。</div>` : ""}
    </div>
    <div class="upd-card">
      <div style="font-size:13px;font-weight:600;color:var(--text);margin-bottom:6px">雙軌免安裝更新運作說明</div>
      <div class="meta-line" style="line-height:1.65;display:block">
        1. <strong>軌道 1（快速核心更新，約 2 MB）</strong>：平日只改翻譯／介面／後端時，下載 <code>faptool-core-v*.zip</code> 並原子替換 <code>app/</code>，約 3 秒自動重啟，異常自動回滾 <code>app.bak</code>。<br/>
        2. <strong>軌道 2（完整隨身版更新）</strong>：升級 <code>FapTool.exe</code>、<code>node.exe</code> 或 <code>cloudflared.exe</code> 時自動切換，完整保留 <code>./data/</code> 與 <code>portable.flag</code>。<br/>
        3. <strong>推送新版本</strong>：在您的私人 GitHub 倉庫推送變更或標籤（如 <code>git tag v3.0.18 &amp;&amp; git push origin v3.0.18</code>），雲端即自動產出雙軌檔案與 <code>update-manifest.json</code>。
      </div>
    </div>
  `;
}

async function saveUpdateConfig(andCheck) {
  const repoEl = document.getElementById("upd-repo");
  const tokenEl = document.getElementById("upd-token");
  const autoEl = document.getElementById("upd-auto-check");
  if (!repoEl || !tokenEl || !autoEl) return;
  try {
    const payload = {
      repo: repoEl.value.trim(),
      auto_check: autoEl.checked,
    };
    if (tokenEl.value.trim()) {
      payload.token = tokenEl.value.trim();
    }
    const res = await api("/api/update/config", "POST", payload);
    UPDATE_STATE = res.status;
    renderUpdateIndicators();
    renderUpdateModal();
    showToast("私人更新設定已儲存", "ok");
    if (andCheck) {
      await runUpdateCheck();
    }
  } catch (e) {
    showNotice(e.message, "儲存更新設定失敗");
  }
}

async function clearUpdateToken() {
  try {
    const res = await api("/api/update/config", "POST", { clear_token: true });
    UPDATE_STATE = res.status;
    renderUpdateIndicators();
    renderUpdateModal();
    showToast("已清除本機儲存的 GitHub Token");
  } catch (e) {
    showNotice(e.message, "清除失敗");
  }
}

async function runUpdateCheck() {
  const btn = document.getElementById("btn-upd-check");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "檢查中...";
  }
  try {
    UPDATE_BANNER_HIDDEN_SESSION = false;
    const res = await api("/api/update/check", "POST", {});
    UPDATE_STATE = res.status;
    renderUpdateIndicators();
    renderUpdateModal();
    if (res.result && res.result.update_available) {
      showToast(`發現新版本 v${res.result.latest_version}（尚未套用，可自行決定是否更新）`, "ok");
    } else {
      showToast(`目前已是最新版本 v${res.result?.current_version || UPDATE_STATE.current_version}`, "ok");
    }
  } catch (e) {
    await refreshUpdateStatus();
    showNotice(e.message, "檢查更新失敗");
  }
}

async function confirmApplyUpdate() {
  const avail = UPDATE_STATE && UPDATE_STATE.available;
  if (!avail || !avail.update_available) {
    openUpdateModal();
    return;
  }
  const trackDesc = avail.track === "core"
    ? "軌道 1（快速核心更新，約數秒自動重啟）"
    : "軌道 2（完整隨身版更新，將自動保留 ./data 個人設定後重啟）";
  showModal(
    "確認套用私人更新？",
    `<div class="stack" style="gap:10px">
      <div style="font-size:14px;color:var(--text)">即將從您的私人倉庫下載並套用 <strong>v${escapeHtml(avail.latest_version)}</strong>。</div>
      <div class="meta-line">更新模式：${escapeHtml(trackDesc)}</div>
      <div class="meta-line">安全保護：SHA-256 數位指紋強制校驗、自動備份回滾，絕不覆蓋 <code>./data/</code> 與遊戲檔案。</div>
    </div>`,
    `<button type="button" class="btn" onclick="closeModal()">稍後再說</button>
     <button type="button" class="btn btn-ok" id="btn-confirm-apply-now" onclick="executeApplyUpdate()">確認下載並更新</button>`,
  );
}

async function executeApplyUpdate() {
  const btn = document.getElementById("btn-confirm-apply-now");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "下載與校驗中...";
  }
  try {
    const res = await api("/api/update/apply", "POST", {});
    showModal(
      "正在重啟 FapTool...",
      `<div class="stack" style="gap:10px">
        <div style="font-size:14px;color:#a7f3d0">${escapeHtml(res.message || "更新已完成，背景伺服器正在自動重啟...")}</div>
        <div class="meta-line">頁面將於新版本就緒後自動重新載入，請稍候約 3–8 秒。</div>
      </div>`,
      "",
    );
    // Poll until restarted server comes back online with the updated version, then reload cleanly
    const expectedVersion = String(res.target_version || "").trim();
    let tries = 0;
    let sawOffline = false;
    const timer = setInterval(async () => {
      tries += 1;
      if (tries > 60) {
        clearInterval(timer);
        showNotice("伺服器重啟時間較長，請稍後手動重新整理瀏覽器頁面。", "請重新整理");
        return;
      }
      try {
        const ping = await fetch("/api/update/status", { cache: "no-store" });
        if (ping.ok) {
          const st = await ping.json().catch(() => null);
          const curVer = st && st.current_version ? String(st.current_version).trim() : "";
          if ((expectedVersion && curVer === expectedVersion) || sawOffline || tries >= 6) {
            clearInterval(timer);
            window.location.reload();
          }
        }
      } catch {
        sawOffline = true;
      }
    }, 1000);
  } catch (e) {
    closeModal();
    showNotice(e.message, "無法套用更新");
  }
}

async function init() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }
  const catalogs = await api("/api/models");
  const cfg = await api("/api/config");
  renderAllModelSelects(catalogs, cfg);
  applyConfig(cfg);

  for (const id of FIELDS) {
    const el = document.getElementById(id);
    if (!el) continue;
    if (id === "game_dir") {
      el.addEventListener("input", updateClearDirBtn);
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          scanGame().catch(() => {});
        }
      });
      el.addEventListener("change", () => {
        updateExportLinks();
        updateClearDirBtn();
        resetEditorSelection();
      });
    } else if (id === "api_base" || id === "api_keys_raw") {
      el.addEventListener("input", scheduleModelDiscover);
      el.addEventListener("change", () => {
        saveConfig().catch(() => {});
        scheduleModelDiscover();
      });
    } else if (id === "model" || id === "polish_model" || id === "fallback_model" || id === "agent_model") {
      // Handled by onRoleModelSelectChange + commitCustomModel so __custom__ never persists
    } else {
      el.addEventListener("change", () => saveConfig().catch(() => {}));
    }
  }

  if (typeof initGameDropZone === "function") {
    initGameDropZone();
  }

  if ((cfg.api_keys_raw && cfg.api_keys_raw.trim()) || cfg.api_keys_configured) {
    discoverModels(true, "main").catch(() => {});
  }
  if (cfg.game_dir && cfg.game_dir.trim()) {
    scanGame().catch(() => {});
  }
  refreshLanStatus();
  refreshLibrary();
  refreshDevices();
  refreshUpdateStatus();
  if (typeof initRepairAgentBoot === "function") {
    initRepairAgentBoot().catch(() => {});
  }
  if (window.location.hash === "#update") {
    openUpdateModal();
  }
  pollStatus(true);
  setInterval(() => pollStatus(false), 1000);
  setInterval(() => {
    if (typeof document === "undefined" || !document.hidden) refreshUpdateStatus();
  }, 60000);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) pollStatus(true);
    });
  }
}
init();
