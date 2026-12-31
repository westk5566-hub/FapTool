/* ---- Direct Drag-and-Drop Game Executable / Folder Auto-Scan ---- */
let _dropDragDepth = 0;

async function pickGameExeNative() {
  try {
    const res = await api("/api/browse_exe", "POST", {});
    if (res && res.unsupported) {
      showToast("目前環境不支援系統選檔視窗，改開目錄搜尋視窗", "info");
      await openDirBrowserModal();
      return;
    }
    if (!res || res.cancelled || !res.resolved_dir) {
      return;
    }
    closeModal();
    const mainNav = document.querySelector('.nav-link[data-tab="main"]');
    if (mainNav) switchTab("main", mainNav);
    document.getElementById("game_dir").value = res.resolved_dir;
    updateClearDirBtn();
    showToast(`已由執行檔定位遊戲目錄，開始掃描...`, "ok");
    await scanGame();
  } catch (e) {
    showNotice(e.message, "選取執行檔失敗");
  }
}

function _readDirEntryChildNames(entry) {
  return new Promise((resolve) => {
    if (!entry || !entry.isDirectory || typeof entry.createReader !== "function") {
      resolve([]);
      return;
    }
    try {
      const reader = entry.createReader();
      reader.readEntries(
        (entries) => resolve((entries || []).slice(0, 40).map((it) => it.name).filter(Boolean)),
        () => resolve([]),
      );
    } catch (_) {
      resolve([]);
    }
  });
}

async function resolveAndScanDrop(payload, displayLabel) {
  const summaryEl = document.getElementById("scan-summary");
  if (summaryEl) {
    summaryEl.textContent = `正在解析拖入項目「${displayLabel || "遊戲檔案"}」並定位遊戲資料夾...`;
  }
  try {
    const res = await api("/api/fs/resolve_drop", "POST", payload);
    if (res && res.ok && res.resolved_dir && (res.mode === "direct" || res.mode === "exact_match")) {
      closeModal();
      const mainNav = document.querySelector('.nav-link[data-tab="main"]');
      if (mainNav) switchTab("main", mainNav);
      document.getElementById("game_dir").value = res.resolved_dir;
      updateClearDirBtn();
      showToast(res.message || "已定位遊戲目錄，立即開始掃描...", "ok");
      await scanGame();
      return;
    }

    if (res && res.mode === "candidates" && Array.isArray(res.candidates) && res.candidates.length > 0) {
      const listHtml = res.candidates.map((c) => `
        <div class="fs-item">
          <div class="fs-item-main">
            <div class="fs-item-name">
              <span>${escapeHtml(c.name || c.path)}</span>
              ${c.engine ? `<span class="fs-tag">${escapeHtml(c.engine)}</span>` : ""}
            </div>
            <div class="fs-item-path">${escapeHtml(c.path)}</div>
          </div>
          <button type="button" class="btn btn-primary btn-sm" onclick='selectScannedDir(${jsAttr(c.path)})'>載入並掃描</button>
        </div>
      `).join("");
      showModal(
        "找到多個相符的遊戲資料夾",
        `<div class="meta-line" style="margin-bottom:10px">${escapeHtml(res.message || "請選擇要掃描的目標遊戲資料夾：")}</div><div class="fs-list">${listHtml}</div>`,
        `<button type="button" class="btn" onclick="closeModal()">取消</button>`,
      );
      return;
    }

    // Not found within browser-sandbox search scope -> offer 1-click native exe picker or directory browser
    showModal(
      "無法自動取得拖入檔案的完整路徑",
      `<div style="line-height:1.7;color:var(--text-secondary)">
        <p style="margin:0 0 10px">${escapeHtml((res && res.message) || "基於瀏覽器安全沙盒限制，網頁無法直接讀取磁碟深層路徑。")}</p>
        <p style="margin:0;font-size:12.5px;color:var(--muted)">請點擊下方「開啟系統視窗選取執行檔」，或在檔案總管對 Game.exe 按 Shift+右鍵「複製為路徑」貼入路徑欄即可直接掃描。</p>
      </div>`,
      `<button type="button" class="btn btn-primary" onclick="pickGameExeNative()">開啟系統視窗選取執行檔</button>
       <button type="button" class="btn" onclick="closeModal(); openDirBrowserModal()">瀏覽目錄</button>
       <button type="button" class="btn" onclick="closeModal()">關閉</button>`,
    );
  } catch (e) {
    showNotice(e.message, "解析拖入項目失敗");
  }
}

async function handleGameDropEvent(e) {
  e.preventDefault();
  e.stopPropagation();
  _dropDragDepth = 0;
  const overlay = document.getElementById("drop-overlay");
  const strip = document.getElementById("project-drop-zone");
  if (overlay) overlay.classList.remove("show");
  if (strip) strip.classList.remove("drag-over");

  const dt = e.dataTransfer;
  if (!dt) return;

  // 1. Check direct path / URI text (works when dragging path text or file:// URI)
  const uriList = (dt.getData("text/uri-list") || "").split(/\r?\n/).find((l) => l.trim() && !l.startsWith("#")) || "";
  const plainText = (dt.getData("text/plain") || "").trim();

  // 2. Check DataTransferItemList for dropped folder (webkitGetAsEntry)
  let folderName = "";
  let childNames = [];
  if (dt.items && dt.items.length > 0) {
    for (let i = 0; i < dt.items.length; i++) {
      const item = dt.items[i];
      if (item && typeof item.webkitGetAsEntry === "function") {
        const entry = item.webkitGetAsEntry();
        if (entry && entry.isDirectory) {
          folderName = entry.name || "";
          childNames = await _readDirEntryChildNames(entry);
          break;
        }
      }
    }
  }

  // 3. Check dropped file (e.g. Game.exe, Game.rpgproject, index.html, Data.wolf, data.xp3)
  const files = dt.files && dt.files.length > 0 ? Array.from(dt.files) : [];
  const primaryFile =
    files.find((f) => /\.(exe|bat|cmd|rpgproject|wolf|xp3|rpy|html)$/i.test(f.name || "")) ||
    files[0] ||
    null;

  let rawPath = "";
  if (primaryFile && typeof primaryFile.path === "string" && primaryFile.path.trim()) {
    rawPath = primaryFile.path.trim();
  } else if (uriList) {
    rawPath = uriList.trim();
  } else if (plainText && (/^[a-zA-Z]:[\\/]/.test(plainText) || plainText.startsWith("/") || plainText.startsWith("file://") || plainText.startsWith('"') || /\.(exe|rpgproject|html|wolf|xp3)$/i.test(plainText))) {
    rawPath = plainText;
  }

  if (!rawPath && !folderName && !primaryFile) {
    return;
  }

  const payload = {
    raw_path: rawPath,
    file_name: primaryFile ? primaryFile.name : "",
    file_size: primaryFile && typeof primaryFile.size === "number" ? primaryFile.size : undefined,
    last_modified: primaryFile && typeof primaryFile.lastModified === "number" ? primaryFile.lastModified : undefined,
    folder_name: folderName,
    child_names: childNames,
  };
  const displayLabel = folderName || (primaryFile && primaryFile.name) || rawPath;
  await resolveAndScanDrop(payload, displayLabel);
}

function initGameDropZone() {
  const overlay = document.getElementById("drop-overlay");
  const strip = document.getElementById("project-drop-zone");

  const hasDroppablePayload = (e) => {
    const types = e.dataTransfer && e.dataTransfer.types ? Array.from(e.dataTransfer.types) : [];
    return types.includes("Files") || types.includes("text/uri-list");
  };

  window.addEventListener("dragenter", (e) => {
    if (!hasDroppablePayload(e)) return;
    e.preventDefault();
    _dropDragDepth++;
    if (overlay) overlay.classList.add("show");
    if (strip) strip.classList.add("drag-over");
  });

  window.addEventListener("dragover", (e) => {
    if (!hasDroppablePayload(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  });

  window.addEventListener("dragleave", (e) => {
    if (_dropDragDepth <= 0) return;
    _dropDragDepth = Math.max(0, _dropDragDepth - 1);
    if (_dropDragDepth === 0 || !e.relatedTarget) {
      _dropDragDepth = 0;
      if (overlay) overlay.classList.remove("show");
      if (strip) strip.classList.remove("drag-over");
    }
  });

  window.addEventListener("drop", (e) => {
    // Let cover upload inputs or text inputs outside file drops behave normally unless files/URIs dropped
    if (hasDroppablePayload(e) || (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0)) {
      handleGameDropEvent(e);
    }
  });
}

/* ---- Directory Search Modal (MV / MZ Browser + Demo Picker) ---- */
async function openDirBrowserModal(startDir = "", query = "", forceRefresh = false) {
  try {
    const params = new URLSearchParams();
    if (startDir) params.set("dir", startDir);
    if (query) params.set("q", query);
    if (forceRefresh) params.set("refresh", "1");
    const data = await api(`/api/fs/browse?${params.toString()}`);
    FS_CURRENT_DIR = data.current_dir || "";

    const detectedHtml = (data.detected_games || []).length > 0
      ? data.detected_games.map(g => `
          <div class="fs-item">
            <div class="fs-item-main">
              <div class="fs-item-name">
                <span>${escapeHtml(g.name)}</span>
                <span class="fs-tag">${escapeHtml(g.engine)}</span>
                ${g.is_demo ? '<span class="fs-tag fs-tag-demo">內建範例</span>' : ""}
              </div>
              <div class="fs-item-path">${escapeHtml(g.path)}</div>
            </div>
            ${g.engine === "Unity-WebGL"
              ? `<button type="button" class="btn btn-primary btn-sm" onclick='addUnityWebGlToLibrary(${jsAttr(g.path)})'>加入雲端書庫</button>`
              : `<button type="button" class="btn btn-primary btn-sm" onclick='selectScannedDir(${jsAttr(g.path)})'>載入並掃描</button>`}
          </div>
        `).join("")
      : '<div class="fs-item" style="color:var(--muted)">此路徑下尚未自動偵測到 RPG Maker、ADV 或 Unity WebGL 遊戲</div>';

    const subdirsHtml = (data.subdirs || []).length > 0
      ? data.subdirs.map(d => `
          <div class="fs-item">
            <div class="fs-item-main">
              <div class="fs-item-name">
                <span>${escapeHtml(d.name)}</span>
                ${d.is_rpgm ? `<span class="fs-tag">${escapeHtml(d.engine || "MV/MZ")}</span>` : ""}
                ${d.is_demo ? '<span class="fs-tag fs-tag-demo">內建範例</span>' : ""}
              </div>
              <div class="fs-item-path">${escapeHtml(d.path)}</div>
            </div>
            <div class="row" style="gap:6px">
              <button type="button" class="btn btn-sm" onclick='openDirBrowserModal(${jsAttr(d.path)}, "")'>進入</button>
              ${d.is_rpgm
                ? (d.engine === "Unity-WebGL"
                    ? `<button type="button" class="btn btn-primary btn-sm" onclick='addUnityWebGlToLibrary(${jsAttr(d.path)})'>加入書庫</button>`
                    : `<button type="button" class="btn btn-primary btn-sm" onclick='selectScannedDir(${jsAttr(d.path)})'>選擇</button>`)
                : ""}
            </div>
          </div>
        `).join("")
      : '<div class="fs-item" style="color:var(--muted)">沒有符合的子資料夾</div>';

    const parentBtn = data.parent_dir
      ? `<button type="button" class="btn btn-sm" onclick='openDirBrowserModal(${jsAttr(data.parent_dir)}, "")'>上一層</button>`
      : "";
    const pickCurrentBtn = data.current_is_rpgm
      ? (data.current_engine === "Unity-WebGL"
          ? `<button type="button" class="btn btn-primary btn-sm" onclick='addUnityWebGlToLibrary(${jsAttr(data.current_dir)})'>加入雲端書庫 (${escapeHtml(data.current_engine)})</button>`
          : `<button type="button" class="btn btn-primary btn-sm" onclick='selectScannedDir(${jsAttr(data.current_dir)})'>選擇目前目錄 (${escapeHtml(data.current_engine)})</button>`)
      : "";

    const drivesHtml = (data.drives || []).length > 0
      ? `<div class="fs-drive-bar"><span class="meta-line">磁碟機：</span>${data.drives.map(drv => `<button type="button" class="btn btn-sm" onclick='openDirBrowserModal(${jsAttr(drv)}, "")'>${escapeHtml(drv)}</button>`).join("")}</div>`
      : "";

    const bodyHtml = `
      <div class="fs-toolbar">
        <input type="text" id="fs-search-input" value="${escapeHtml(query)}" placeholder="搜尋遊戲名稱或資料夾..." onkeydown="if(event.key==='Enter') openDirBrowserModal(FS_CURRENT_DIR, this.value)" />
        <button type="button" class="btn btn-sm" onclick="openDirBrowserModal(FS_CURRENT_DIR, document.getElementById('fs-search-input').value)">搜尋</button>
        <button type="button" class="btn btn-sm" onclick="openDirBrowserModal(FS_CURRENT_DIR, document.getElementById('fs-search-input').value, true)" title="忽略快取重新掃描此目錄">重新整理</button>
        ${parentBtn}
      </div>
      ${drivesHtml}
      <div class="fs-path-bar">${escapeHtml(data.current_dir)}</div>
      <div class="fs-section-label">已偵測的 RPG Maker / ADV / Unity WebGL 遊戲（含內建範例）</div>
      <div class="fs-list">${detectedHtml}</div>
      <div class="fs-section-label">瀏覽子資料夾</div>
      <div class="fs-list">${subdirsHtml}</div>
    `;

    showModal(
      "搜尋並選擇遊戲目錄",
      bodyHtml,
      `${pickCurrentBtn}<button type="button" class="btn" onclick="closeModal()">關閉</button>`
    );
  } catch (e) {
    showNotice(e.message, "開啟搜尋視窗失敗");
  }
}

async function selectScannedDir(dirPath) {
  closeModal();
  document.getElementById("game_dir").value = dirPath;
  updateClearDirBtn();
  await scanGame();
}

async function addUnityWebGlToLibrary(dirPath) {
  closeModal();
  try {
    await api("/api/library/add", "POST", { game_dir: dirPath });
    const libNav = document.querySelector('.nav-link[data-tab="library"]');
    if (libNav) switchTab("library", libNav);
    await refreshLibrary();
    showToast("已將 Unity WebGL 遊戲加入雲端書庫", "ok");
  } catch (e) {
    showNotice(e.message, "加入書庫失敗");
  }
}

function resetEditorSelection() {
  SELECTED_SRC = "";
  if (typeof EDITOR_SELECTED_IDX !== "undefined") EDITOR_SELECTED_IDX = -1;
  if (typeof EDITOR_CHECKED_SRCS !== "undefined" && EDITOR_CHECKED_SRCS.clear) EDITOR_CHECKED_SRCS.clear();
  const srcEl = document.getElementById("edit-src");
  const dstEl = document.getElementById("edit-dst");
  const reasonEl = document.getElementById("edit-reason");
  const metaEl = document.getElementById("edit-meta");
  if (srcEl) srcEl.value = "";
  if (dstEl) dstEl.value = "";
  if (reasonEl) reasonEl.textContent = "";
  if (metaEl) metaEl.textContent = "選取左側句子開始";
  if (typeof clearEditorStageCards === "function") clearEditorStageCards();
  if (typeof updateEditorLiveMetrics === "function") updateEditorLiveMetrics();
  if (typeof updateEditorBatchBar === "function") updateEditorBatchBar();
}

async function scanGame() {
  try {
    if (!getCurrentGameDir()) {
      await openDirBrowserModal();
      return;
    }
    const d = await api("/api/scan", "POST", collectConfig());
    if (d.game_dir && d.game_dir !== getCurrentGameDir()) {
      document.getElementById("game_dir").value = d.game_dir;
      updateClearDirBtn();
    }
    if (d.game_profile) {
      applyConfig(d.game_profile);
    }
    if (d.game_changed) {
      resetEditorSelection();
      showToast("已切換遊戲專案，快取與術語表已獨立隔離", "ok");
    }
    await saveConfig();

    LAST_SCAN_MISSING = Number(d.untranslated_count || 0);
    LAST_SCAN_STATE = {
      loaded: true,
      engine: d.engine || "RPGM",
      total: Number(d.total || 0),
      cached: Number(d.cached_count || 0),
      missing: LAST_SCAN_MISSING,
      failed: Number(d.failed_in_db || 0),
      hasBackup: Boolean(d.has_backup),
    };
    const engineBadge = d.engine ? `<span><strong>${escapeHtml(d.engine)}</strong></span><span class="meta-sep">·</span>` : "";
    const cleanedPart = d.polluted_cleaned > 0 ? `<span class="meta-sep">·</span><span style="color:#fbbf24">攔截汙染 ${d.polluted_cleaned}</span>` : "";
    const missingAction = LAST_SCAN_MISSING > 0
      ? `<span class="meta-sep">·</span><button type="button" class="meta-link" onclick="jumpToMissingEditor()">檢視 ${LAST_SCAN_MISSING} 句未譯</button>`
      : `<span class="meta-sep">·</span><span style="color:#34d399">全部已譯</span>`;

    document.getElementById("scan-summary").innerHTML =
      engineBadge +
      `<span>共 <strong>${d.total}</strong> 句 (${d.total_chars.toLocaleString()} 字)</span>` +
      `<span class="meta-sep">·</span><span>已譯 <strong style="color:#34d399">${d.cached_count}</strong></span>` +
      `<span class="meta-sep">·</span><span>未譯 <strong style="color:${LAST_SCAN_MISSING > 0 ? '#fbbf24' : '#34d399'}">${LAST_SCAN_MISSING}</strong></span>` +
      `<span class="meta-sep">·</span><span>失敗 <strong style="color:${d.failed_in_db > 0 ? '#f87171' : 'inherit'}">${d.failed_in_db}</strong></span>` +
      `<span class="meta-sep">·</span><span>備份 ${d.has_backup ? "有" : "無"}</span>` +
      cleanedPart +
      missingAction;
    updateWorkflowStepper();

    const advBanner = document.getElementById("adv-scan-banner");
    if (advBanner) {
      const renderLocaleSection = (loc, gDir) => {
        if (!loc) return "";
        const le = loc.le_status || {};
        const exeName = loc.primary_exe || "";
        const moji = Array.isArray(loc.mojibake_filenames) ? loc.mojibake_filenames : [];
        let html = "";
        if (moji.length > 0) {
          html += `<div style="color:#fbbf24;margin-top:6px">⚠ 偵測到解壓亂碼檔名（${escapeHtml(moji.slice(0, 3).join("、"))}${moji.length > 3 ? ` 等 ${moji.length} 筆` : ""}）：建議使用 7-Zip 指定 <code>Shift-JIS (CP932)</code> 或 Bandizip 日文編碼重新解壓，避免圖片／語音遺失。</div>`;
        }
        const nonSjis = Array.isArray(loc.non_sjis_path_chars) ? loc.non_sjis_path_chars : [];
        if (nonSjis.length > 0) {
          html += `<div style="color:#93c5fd;margin-top:6px">ℹ 目錄路徑含非日文 Shift-JIS 字元（<code>${escapeHtml(nonSjis.slice(0, 6).join(""))}</code>），點擊「免轉區啟動」時將自動建立純英文路徑連結執行，無須移動原資料夾。</div>`;
        }
        if (le.utf8_beta_enabled) {
          html += `<div style="color:#fbbf24;margin-top:6px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">` +
            `<span>⚠ 偵測到 Windows 已啟用 <strong>Beta：使用 Unicode UTF-8 (CP65001)</strong>，啟動時會自動改用 Locale Remulator；若舊版 KiriKiri2 仍跳出 ANSI/UNICODE 錯誤，請取消勾選 UTF-8 Beta 並重開機。</span>` +
            `<button type="button" class="btn btn-sm" onclick="openWindowsRegionSettings()">開啟 Windows 地區設定</button>` +
            `</div>`;
        }
        const missingDlls = Array.isArray(le.missing_core_dlls) ? le.missing_core_dlls : [];
        const exeArch = loc.primary_exe_arch || "unknown";
        const leBadge = le.utf8_beta_enabled
          ? (le.remulator_installed
            ? `<span style="color:#34d399">已就緒 Locale Remulator（支援 UTF-8 系統 CP932 轉區）</span>`
            : `<span style="color:#fbbf24">將自動安裝 Locale Remulator（因應 Windows UTF-8 系統）</span>`)
          : exeArch === "x64"
            ? `<span style="color:#93c5fd">64 位元原生 Unicode 主程式（直接啟動免 LE 注入）</span>`
            : le.installed
              ? `<span style="color:#34d399">已偵測 Locale Emulator（核心 DLL 完整）</span>`
              : missingDlls.length > 0
                ? `<span style="color:#fca5a5">轉區元件缺少 ${escapeHtml(missingDlls.join(", "))}（可能遭防毒隔離，請重新安裝）</span>`
                : le.platform_supported
                  ? `<span style="color:#fbbf24">尚未安裝 Locale Emulator（可一鍵自動下載）</span>`
                  : `<span style="color:var(--muted)">免轉區設定檔已支援 Windows 端</span>`;
        const batNote = loc.has_launcher_bat
          ? ` · 已就緒 <code>FapTool_免轉區啟動.bat</code>`
          : ` · 寫回時將自動建立 <code>.le.config</code> 與 <code>FapTool_免轉區啟動.bat</code>`;
        const launchBtn = exeName
          ? `<button type="button" class="btn btn-sm btn-primary" onclick='launchWithLocale(${jsAttr(gDir)})' data-tip="自動以日本區碼 (ja-JP / CP932) 啟動遊戲，解決 Lilith / Miel / WOLF 等商業作開啟跳區碼錯誤或亂碼">${exeArch === "x64" && !le.utf8_beta_enabled ? "直接啟動" : "免轉區啟動"} (${escapeHtml(exeName)})</button>`
          : "";
        const setupBtn = !le.installed && le.platform_supported && exeArch !== "x64"
          ? `<button type="button" class="btn btn-sm" id="btn-le-setup" onclick="setupLocaleEmulator()" data-tip="自動從官方 GitHub 下載 Locale Emulator 至 FapTool 工具目錄，免修改 Windows 系統語系">${missingDlls.length > 0 ? "修復轉區元件 (LE)" : "安裝轉區元件 (LE)"}</button>`
          : "";
        html += `<div style="margin-top:8px;padding-top:8px;border-top:1px dashed var(--border);display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">` +
          `<div><strong>商業作區碼與字型防護：</strong>${leBadge}${batNote}</div>` +
          `<div class="row" style="gap:6px">${launchBtn}${setupBtn}</div>` +
          `</div>`;
        return html;
      };

      if (d.is_wolf && d.wolf_info) {
        const wi = d.wolf_info;
        const archives = wi.wolf_archives || [];
        const utStatus = wi.unpack_tool_status || {};
        advBanner.style.display = "block";
        if (wi.unpacked_data_required && d.total === 0) {
          advBanner.style.borderColor = "rgba(245, 158, 11, 0.55)";
          const errLine = wi.unpack_error
            ? `<div style="color:#fca5a5;margin-top:4px">自動解包回報：${escapeHtml(wi.unpack_error)}</div>`
            : "";
          const toolHint = utStatus.installed
            ? `已就緒解包工具 <code>${escapeHtml(utStatus.tool)}</code>`
            : `將自動下載官方 <strong>UberWolfCli</strong>（含 WolfDec 備援）`;
          advBanner.innerHTML =
            `<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px">` +
            `<div style="color:#fbbf24;font-weight:600">偵測到未解包的 WOLF RPG 封包（${escapeHtml(archives.join(", "))}）</div>` +
            `<button type="button" class="btn btn-sm btn-primary" id="btn-wolf-unpack" onclick='unpackWolfGame(${jsAttr(d.game_dir)}, false)' data-tip="自動下載 UberWolfCli / WolfDec 並將 Data.wolf 解包至 Data/、備份原封包後自動重新掃描">一鍵自動解包並掃描</button>` +
            `</div>` +
            `<div>點擊右側按鈕即可自動完成：${toolHint}，將 <code>Data.wolf</code> 解包至遊戲目錄內的 <code>Data/</code>、安全備份原封包至 <code>faptool_wolf_backup/archives/</code>，並自動重新掃描可翻譯文本。</div>` +
            errLine +
            renderLocaleSection(d.locale_info, d.game_dir);
        } else {
          advBanner.style.borderColor = "var(--border-strong)";
          const encDesc = wi.detected_encoding === "utf8"
            ? "WOLF v3（UTF-8 原生繁體直寫）"
            : "WOLF v2（ANSI 架構，寫回自動轉換 Big5 CP950 繁體編碼）";
          const autoUnpackedNote = wi.auto_unpacked
            ? `<div style="color:#34d399;margin-top:4px">已自動使用 <strong>${escapeHtml(wi.unpack_tool || "UberWolfCli")}</strong> 完成 <code>Data.wolf</code> 解包至 <code>Data/</code>${(wi.archived_backups || []).length ? `，並已安全備份原封包（${escapeHtml((wi.archived_backups || []).join(", "))}）至 <code>faptool_wolf_backup/archives/</code>` : ""}。</div>`
            : "";
          const archiveNote = archives.length > 0
            ? `<div style="color:#fbbf24;margin-top:6px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px">` +
              `<span>提醒：偵測到原始封包 ${escapeHtml(archives.join(", "))} 仍在目錄中；為避免遊戲優先讀取舊封包，建議一鍵將其移至備份資料夾讓引擎改讀 <code>Data/</code>（還原備份時會自動移回）。</span>` +
              `<button type="button" class="btn btn-sm" id="btn-wolf-unpack" onclick='unpackWolfGame(${jsAttr(d.game_dir)}, true)'>自動備份封包並改讀 Data/</button>` +
              `</div>`
            : "";
          advBanner.innerHTML =
            `<div style="color:#93c5fd;font-weight:600;margin-bottom:2px">WOLF RPG Editor 引擎模式（${escapeHtml(encDesc)}）</div>` +
            `<div>已掃描地圖 <strong>${wi.map_count}</strong> 個、資料庫 <strong>${wi.db_count}</strong> 個${wi.has_common_event ? "、共用事件 <code>CommonEvent.dat</code>" : ""} · 自動保護 <code>\\cself[...]</code>／<code>\\cdb[...]</code>／<code>\\r[漢字,振假名]</code> 控制碼，寫回時自動備份原檔至 <code>faptool_wolf_backup</code>。</div>` +
            autoUnpackedNote +
            archiveNote +
            renderLocaleSection(d.locale_info, d.game_dir);
        }
      } else if (d.is_adv && d.adv_info) {
        const ai = d.adv_info;
        const encList = ai.encrypted_xp3_files || [];
        if (encList.length > 0 && d.total === 0) {
          advBanner.style.display = "block";
          advBanner.style.borderColor = "rgba(245, 158, 11, 0.55)";
          advBanner.innerHTML =
            `<div style="color:#fbbf24;font-weight:600;margin-bottom:3px">偵測到 ${escapeHtml(d.engine)} 加密封包（${escapeHtml(encList.join(", "))}）</div>` +
            `<div>目前目錄沒有未加密的 <code>.ks</code> 劇本檔。請先使用 <strong>GARbro</strong> 或 <strong>KrkrExtract</strong> 將 <code>.ks</code> 解包至遊戲根目錄的 <code>scenario/</code> 或 <code>data/</code> 後再點「掃描」；翻譯完成點「寫回遊戲」將自動寫入繁體 <strong>UTF-16LE BOM</strong> 劇本、建立 <code>scenario/</code> 與 <code>Override.tjs</code>／<code>afterinit2.tjs</code> 優先掛載與繁體字型覆寫（不產生明文 <code>patch.xp3</code> 避免加密濾鏡衝突）。</div>` +
            renderLocaleSection(d.locale_info, d.game_dir);
        } else if (ai.unpacked_rpy_required && d.total === 0) {
          advBanner.style.display = "block";
          advBanner.style.borderColor = "rgba(245, 158, 11, 0.55)";
          advBanner.innerHTML =
            `<div style="color:#fbbf24;font-weight:600;margin-bottom:3px">偵測到僅含已編譯 .rpyc 的 Ren'Py 遊戲</div>` +
            `<div>請先以 <strong>unrpyc</strong> 將 <code>game/*.rpyc</code> 反編譯為 <code>.rpy</code> 後重新點擊「掃描」，即可完整提取、翻譯與寫回。</div>`;
        } else {
          advBanner.style.display = "block";
          advBanner.style.borderColor = "var(--border-strong)";
          let detail = "";
          if (d.engine === "KiriKiri") {
            const repatchHint = d.needs_repatch
              ? `<div style="color:#fbbf24;margin-top:4px">⚠ 偵測到此遊戲為舊版 KiriKiri 補丁格式：請點一次「寫回遊戲」或直接點「免轉區啟動」（將自動升級為 XP3 原地寫入＋多路徑掛載補丁），即可確保商業作 100% 載入繁體劇本。</div>`
              : "";
            detail = `已載入散檔劇本 <strong>${ai.loose_script_count}</strong> 個` +
              (ai.xp3_script_count > 0 ? `、未加密封包劇本 <strong>${ai.xp3_script_count}</strong> 個` : "") +
              ` · 寫回時將自動以 <strong>UTF-16LE BOM</strong> 無損原地更新 <code>.xp3</code> 封包並建立多路徑 <code>patch.xp3</code>，同步注入 <code>Override.tjs</code>／<code>afterinit2.tjs</code> 優先掛載與繁體字型、解除 TJS 區碼檢查並建立免轉區啟動檔（原檔可一鍵無損位元級還原於 <code>faptool_adv_backup</code>）。` +
              (encList.length > 0 ? `<div style="color:#fbbf24;margin-top:3px">提示：偵測到加密封包 ${escapeHtml(encList.join(", "))}，寫回時將自動改以散檔劇本＋<code>scenario/</code> 與 <code>Override.tjs</code> 優先掛載載入繁體。</div>` : "") +
              repatchHint;
          } else if (d.engine === "TyranoScript") {
            detail = `已載入 <code>data/scenario/*.ks</code> <strong>${ai.loose_script_count}</strong> 個 · 此作品為 HTML5 架構，除翻譯外亦可加入「遊戲書庫」於瀏覽器／手機雲端直接遊玩。`;
          } else if (d.engine === "RenPy") {
            detail = `已載入 <code>.rpy</code> 劇本 <strong>${ai.loose_script_count}</strong> 個（保留對話角色、選項與 <code>{tag}/[var]</code> 標籤，原檔自動備份於 <code>faptool_adv_backup</code>）。`;
          } else {
            const fmtParts = Object.entries(ai.pfs_script_formats || {})
              .map(([ext, cnt]) => `<code>${escapeHtml(ext)}</code>×${cnt}`)
              .join("、");
            const fmtSuffix = fmtParts ? `（${fmtParts}）` : "";
            const pfsInfo = ai.pfs_count > 0
              ? `封包 <strong>${ai.pfs_count}</strong> 個（<code>${escapeHtml((ai.pfs_files || []).join(", "))}</code>，含 <strong>${ai.pfs_script_count || 0}</strong> 個劇本${fmtSuffix}）` +
                (ai.loose_script_count > 0 ? `、散檔劇本 <strong>${ai.loose_script_count}</strong> 個` : "")
              : `散檔劇本 <strong>${ai.loose_script_count}</strong> 個`;
            const zeroDiag = (ai.pfs_count > 0 && (ai.pfs_script_count || 0) === 0 && (ai.loose_script_count || 0) === 0)
              ? `<div style="color:#fbbf24;margin-top:4px">封包診斷：版本 <code>${escapeHtml((ai.pfs_archive_versions || []).join("/") || "未知")}</code>，共索引 <strong>${ai.pfs_total_files || 0}</strong> 檔` +
                ((ai.pfs_top_extensions || []).length > 0
                  ? `（主要副檔名：<code>${escapeHtml(ai.pfs_top_extensions.slice(0, 6).map((x) => `${x.ext}×${x.count}`).join(", "))}</code>）`
                  : "（封包索引格式可能為特殊加密變體）") +
                `</div>`
              : "";
            detail = `已載入 Artemis ${pfsInfo} · 寫回時將比照 KiriKiri 管線嚴格依術語表翻譯人物姓名與對話（支援 <code>.asb</code> 二進位、<code>.ast</code> 與 <code>.txt/.art</code> 劇本），無損打包為遞增補丁封包（如 <code>root.pfs.003</code>，絕不改動原始大型封包），並自動修正 <code>system.ini</code> UTF-8 編碼、替換內嵌繁體字型防亂碼、套用遠端字體縮放、注入執行期術語表人名修正與 <strong>F8 安全全開 CG／回想</strong>外掛（可於 <code>faptool_adv_backup</code> 一鍵還原）。${zeroDiag}`;
          }
          const novelPdfBtnHtml = d.cached_count > 0
            ? `<button type="button" class="btn btn-sm" id="btn-adv-banner-novel" onclick='exportNovelPdf(${jsAttr(d.game_dir)})' data-tip="立即將目前已翻譯的劇本依章節、角色與對話整理成繁體小說 PDF 並存入遊戲資料夾">輸出小說 PDF</button>`
            : `<span style="font-size:11.5px;color:var(--muted)">開啟「自動小說 PDF」後，翻譯完成即自動於遊戲資料夾產出小說 PDF</span>`;
          advBanner.innerHTML =
            `<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px">` +
            `<div style="color:#93c5fd;font-weight:600">ADV 引擎模式：${escapeHtml(d.engine)}（Miel / Lilith / 商業抜作通用管線）</div>` +
            `<div>${novelPdfBtnHtml}</div>` +
            `</div>` +
            `<div>${detail}</div>` +
            renderLocaleSection(d.locale_info, d.game_dir);
        }
      } else {
        advBanner.style.display = "none";
        advBanner.innerHTML = "";
      }
    }

    updateRetryButton(false, LAST_SCAN_MISSING);
    loadEditor();
  } catch (e) {
    showNotice(e.message, "掃描失敗");
  }
}

function updateRetryButton(running, count) {
  const retryBtn = document.getElementById("btn-retry");
  if (count > 0 && !running) {
    retryBtn.style.display = "inline-flex";
    document.getElementById("fail-cnt").textContent = count;
  } else {
    retryBtn.style.display = "none";
  }
}

async function estimateCost() {
  try {
    const est = await api("/api/estimate", "POST", collectConfig());
    const mins = (est.est_seconds / 60).toFixed(1);
    showModal("成本與耗時預估", `
      <p>總句數：<strong>${est.total_entries}</strong> 句（已譯 ${est.cached_count} · 待譯 ${est.pending_count}）</p>
      <p>預估用量：Input <strong>${est.est_input_tokens.toLocaleString()}</strong> · Output <strong>${est.est_output_tokens.toLocaleString()}</strong> tokens</p>
      <p>預估費用：<strong style="color:#fb7185;font-size:17px">$${est.est_usd} USD</strong>（約 NT$ ${est.est_twd}）</p>
      <p>預估耗時：約 <strong>${est.est_seconds} 秒</strong>（${mins} 分鐘）</p>
      <p style="color:var(--muted);margin-bottom:0">建議思考強度：${escapeHtml(est.recommended_reasoning)}</p>
    `);
  } catch (e) { showNotice(e.message, "預估失敗"); }
}

async function previewR18() {
  try {
    const activeStyle = getActiveStyleObj();
    const styleTitle = activeStyle ? ` · 風格：${activeStyle.name}` : "";
    showModal(`R18 試譯預覽${styleTitle}`, "<p>正在自動挑選本遊戲最長的 3 句 R18 / 劇情台詞進行試譯...</p>");
    const res = await api("/api/preview_r18", "POST", collectConfig());
    const usedName = res.style_name || (activeStyle ? activeStyle.name : "預設風格");
    const html = (res.samples || []).map((s, i) => `
      <div class="sample-item">
        <div class="meta-line"><span>#${i + 1} · ${escapeHtml(s.category)} · ${s.source.length} 字</span></div>
        <div class="sample-src">${escapeHtml(s.source)}</div>
        <div class="sample-dst">${escapeHtml(s.translated)}</div>
      </div>
    `).join("") || "<p>找不到可供預覽的對話範例。</p>";
    showModal(`R18 長句試譯結果 · 風格：${usedName}（未寫入快取）`, html);
  } catch (e) { closeModal(); showNotice(e.message, "預覽失敗"); }
}

let TASK_ACTION_IN_FLIGHT = false;
let PATCHING_IN_FLIGHT = false;
let RESTORING_IN_FLIGHT = false;
let NOVEL_PDF_IN_FLIGHT = false;

async function exportNovelPdf(customGameDir = "") {
  if (NOVEL_PDF_IN_FLIGHT) return;
  const fromLibrary = Boolean(customGameDir && String(customGameDir).trim());
  const targetDir = fromLibrary ? String(customGameDir).trim() : getCurrentGameDir();
  if (!targetDir) {
    showToast("請先載入或選擇遊戲目錄", "err");
    return;
  }
  NOVEL_PDF_IN_FLIGHT = true;
  const btn = document.getElementById("btn-export-novel-pdf");
  const advBtn = document.getElementById("btn-adv-banner-novel");
  const prevText = btn ? btn.textContent : "輸出小說 PDF";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "整理 PDF 中...";
  }
  if (advBtn) advBtn.disabled = true;
  showToast("正在整理劇本章節並排版輸出繁體小說 PDF...", "info");
  try {
    const payload = fromLibrary
      ? { game_dir: targetDir, from_library: true }
      : { ...collectConfig(), game_dir: targetDir };
    const res = await api("/api/export_novel_pdf", "POST", payload);
    const dlHref = `/api/export_novel_pdf?game_dir=${encodeURIComponent(targetDir)}`;
    const sizeKb = Math.max(1, Math.round(Number(res.bytes_written || 0) / 1024));
    const sizeLabel = sizeKb >= 1024 ? `${(sizeKb / 1024).toFixed(2)} MB` : `${sizeKb} KB`;
    showModal(
      "繁體小說 PDF 已輸出至遊戲資料夾",
      `<div style="line-height:1.75;color:var(--text-secondary)">
        <p style="margin:0 0 8px">作品名稱：<strong style="color:var(--text)">${escapeHtml(res.game_title || "")}</strong>（${escapeHtml(res.engine || "ADV")}）</p>
        <p style="margin:0 0 8px">整理規模：共 <strong style="color:var(--text)">${Number(res.chapter_count || 0)}</strong> 章 · <strong style="color:var(--text)">${Number(res.page_count || 0)}</strong> 頁 · 已收錄 <strong style="color:#34d399">${Number(res.translated_line_count || 0).toLocaleString()}</strong> 句（約 ${Number(res.char_count || 0).toLocaleString()} 字 · ${sizeLabel}）</p>
        <div style="margin-top:10px;padding:10px 12px;border-radius:6px;border:1px solid var(--border-strong);background:var(--input-bg);font-family:var(--font-mono);font-size:12px;word-break:break-all;color:var(--text)">${escapeHtml(res.pdf_path || res.file_name || "")}</div>
        <p style="margin:8px 0 0;font-size:12px;color:var(--muted)">檔案已直接保存在該遊戲資料夾下；您也可以點擊下方按鈕透過瀏覽器直接開啟或另存 PDF。</p>
      </div>`,
      `<a class="btn btn-primary" href="${escapeHtml(dlHref)}" target="_blank" rel="noopener">開啟／下載 PDF</a>` +
        `<button type="button" class="btn" onclick='copyTextToClipboard(${jsAttr(res.pdf_path || "")}, "已複製小說 PDF 完整路徑")'>複製路徑</button>` +
        `<button type="button" class="btn" onclick="closeModal()">完成</button>`,
    );
  } catch (e) {
    showNotice(e.message, "輸出小說 PDF 失敗");
  } finally {
    NOVEL_PDF_IN_FLIGHT = false;
    if (btn) {
      btn.textContent = prevText;
      btn.disabled = false;
    }
    if (advBtn) advBtn.disabled = false;
  }
}

async function startTranslate() {
  if (TASK_ACTION_IN_FLIGHT) return;
  TASK_ACTION_IN_FLIGHT = true;
  const btn = document.getElementById("btn-start");
  if (btn) btn.disabled = true;
  try {
    await api("/api/translate/start", "POST", collectConfig());
    showToast("翻譯已開始");
    pollStatus(true);
  } catch (e) {
    if (btn) btn.disabled = false;
    showNotice(e.message, "無法啟動翻譯");
  } finally {
    TASK_ACTION_IN_FLIGHT = false;
  }
}

async function polishExisting() {
  if (TASK_ACTION_IN_FLIGHT) return;
  TASK_ACTION_IN_FLIGHT = true;
  const btn = document.getElementById("btn-polish-all");
  if (btn) btn.disabled = true;
  try {
    await api("/api/translate/polish_existing", "POST", collectConfig());
    showToast("批量潤色已開始");
    pollStatus(true);
  } catch (e) {
    if (btn) btn.disabled = false;
    showNotice(e.message, "無法啟動潤色");
  } finally {
    TASK_ACTION_IN_FLIGHT = false;
  }
}

function retranslateAll() {
  showConfirm(
    "確認全部重新翻譯",
    "確定清空目前遊戲的翻譯快取，並從原始日文全部重新翻譯？（不會影響其他遊戲快取）",
    async () => {
      try {
        await api("/api/translate/retranslate_all", "POST", collectConfig());
        showToast("已清空本遊戲快取並重新翻譯");
      } catch (e) { showNotice(e.message, "重新翻譯失敗"); }
    }
  );
}

async function stopTranslate() {
  try {
    await api("/api/translate/stop", "POST", {});
    showToast("正在安全暫停...");
  } catch (e) { showNotice(e.message, "暫停失敗"); }
}

async function retryFailed() {
  if (TASK_ACTION_IN_FLIGHT) return;
  TASK_ACTION_IN_FLIGHT = true;
  const btn = document.getElementById("btn-retry");
  if (btn) btn.disabled = true;
  try {
    const res = await api("/api/translate/retry_failed", "POST", collectConfig());
    showToast(`開始補譯 ${res.retrying} 句未譯 / 失敗文本`);
  } catch (e) {
    if (btn) btn.disabled = false;
    showNotice(e.message, "補譯失敗");
  } finally {
    TASK_ACTION_IN_FLIGHT = false;
  }
}

async function patchGame() {
  if (PATCHING_IN_FLIGHT) return;
  PATCHING_IN_FLIGHT = true;
  const btn = document.getElementById("btn-patch");
  const prevText = btn ? btn.textContent : "寫回遊戲";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "寫回中...";
  }
  try {
    const res = await api("/api/patch", "POST", collectConfig());
    const parts = [`已修改 ${res.stats.files_modified} 個檔案，寫入 ${res.stats.strings_replaced} 處譯文。`];
    if (res.is_wolf && res.stats.encoding_used) {
      parts.push(`WOLF RPG 寫回編碼：${String(res.stats.encoding_used).toUpperCase()}（原檔已備份於 faptool_wolf_backup）。`);
    }
    if (Array.isArray(res.stats.xp3_patched_in_place) && res.stats.xp3_patched_in_place.length > 0) {
      parts.push(`已無損原地更新 KiriKiri 封包：${res.stats.xp3_patched_in_place.join(", ")}（確保自訂啟動腳本的商業作 100% 載入繁體劇本）。`);
    }
    if (res.stats.patch_xp3) parts.push(`已生成 KiriKiri 多路徑繁體補丁封包：${res.stats.patch_xp3}（UTF-16LE BOM 編碼）。`);
    if (res.stats.patch_pfs) parts.push(`已無損生成 Artemis 遞增繁體補丁封包：${res.stats.patch_pfs}（原大型封包未改動）。`);
    if (res.stats.artemis_system_ini_patched || res.stats.artemis_fonts_replaced > 0 || res.stats.artemis_shiftjis_transcoded > 0) {
      const fixItems = [];
      if (res.stats.artemis_system_ini_patched) fixItems.push("system.ini 已鎖定 UTF-8 編碼");
      if (res.stats.artemis_fonts_replaced > 0) fixItems.push(`已替換 ${res.stats.artemis_fonts_replaced} 個內嵌繁體字型`);
      if (res.stats.artemis_shiftjis_transcoded > 0) fixItems.push(`已轉碼 ${res.stats.artemis_shiftjis_transcoded} 個 Shift-JIS 系統檔`);
      parts.push(`Artemis 中文防亂碼已套用（${fixItems.join("、")}）。`);
    }
    if (res.stats.font_scale_pct && res.stats.font_scale_pct !== 100) {
      const f9Hint = res.stats.engine === "KiriKiri" ? "（遊戲內按 F9 亦可即時微調）" : "";
      parts.push(`ADV 遠端字體大小已調整為 ${res.stats.font_scale_pct}%${f9Hint}。`);
    }
    if (res.stats.override_tjs_applied) parts.push(`已自動注入 Override.tjs／afterinit.tjs／afterinit2.tjs 優先掛載與繁體字型覆寫（Microsoft JhengHei），防止商業作漏讀補丁或顯示口口亂碼。`);
    if (res.stats.cg_unlock_enabled) parts.push(`已啟用 ${res.stats.engine || "ADV"} 安全全開 CG／回想（遊戲內按 F8 切換全開／再按 F8 精確還原，共綁定 ${res.stats.cg_flags_detected || 0} 項靜態旗標＋執行期動態解鎖）。`);
    if (res.stats.tjs_locale_guards_patched > 0) parts.push(`已自動解除 ${res.stats.tjs_locale_guards_patched} 處 TJS 日文系統區碼檢查。`);
    if (res.stats.locale_launcher) {
      parts.push(`已建立免轉區啟動檔：${res.stats.locale_launcher}${res.stats.le_config ? `（含 ${res.stats.le_config}）` : ""}，可直接點上方「免轉區啟動」或雙擊該 .bat 開玩。`);
    }
    if (res.polluted_blocked > 0) parts.push(`已自動攔截 ${res.polluted_blocked} 句異常汙染內容。`);
    if (res.untranslated_remaining > 0) parts.push(`尚有 ${res.untranslated_remaining} 句未翻譯，可至「校對編輯 → 未譯與失敗」檢視。`);
    if (res.qol && res.qol.recollection_map_id > 0) {
      parts.push(`外掛已加入（回想地圖 #${res.qol.recollection_map_id}，安全開關 ${res.qol.safe_switch_count} 個，已排除 ${res.qol.excluded_danger_switches} 個自動事件開關）。`);
    }
    if (res.menu_hook && res.menu_hook.plugin_path) {
      parts.push(`選單插件已加入（執行期攔截 ${res.menu_hook.entry_count || 0} 筆硬編碼選單譯文，未修改原插件檔案）。`);
    }
    if (res.font_warning) parts.push(`⚠ ${res.font_warning}`);
    if (res.qol_warning) parts.push(`⚠ ${res.qol_warning}`);
    if (res.menu_hook_warning) parts.push(`⚠ ${res.menu_hook_warning}`);
    showNotice(parts.join("\n"), "寫回完成");
    scanGame();
    if (typeof refreshLibrary === "function") refreshLibrary();
  } catch (e) {
    showNotice(e.message, "寫回失敗");
  } finally {
    PATCHING_IN_FLIGHT = false;
    if (btn) {
      btn.textContent = prevText;
      btn.disabled = false;
    }
  }
}

async function patchLibraryGame(gameDir) {
  const targetDir = String(gameDir || "").trim();
  if (!targetDir || PATCHING_IN_FLIGHT) return;
  PATCHING_IN_FLIGHT = true;
  try {
    showToast("正在將已翻譯快取寫回遊戲檔案...", "info");
    const res = await api("/api/patch", "POST", { game_dir: targetDir, from_library: true });
    showToast(
      `寫回完成：已更新 ${res.stats.files_modified} 個檔案（${res.stats.strings_replaced} 處譯文）`,
      "ok",
    );
    if (typeof refreshLibrary === "function") await refreshLibrary();
    if (getCurrentGameDir() && getCurrentGameDir() === targetDir) {
      await scanGame();
    }
  } catch (e) {
    showNotice(e.message, "寫回失敗");
  } finally {
    PATCHING_IN_FLIGHT = false;
  }
}

async function setupLocaleEmulator() {
  const btn = document.getElementById("btn-le-setup");
  const prevText = btn ? btn.textContent : "";
  if (btn) {
    btn.disabled = true;
    btn.textContent = "下載安裝中...";
  }
  try {
    const res = await api("/api/locale/setup", "POST", {});
    showToast(`Locale Emulator (${res.version || "最新"}) 已安裝就緒`, "ok");
    if (document.getElementById("game_dir") && document.getElementById("game_dir").value.trim()) {
      scanGame();
    }
  } catch (e) {
    showNotice(e.message, "安裝轉區元件失敗");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevText || "安裝轉區元件 (LE)";
    }
  }
}

async function openWindowsRegionSettings() {
  try {
    await api("/api/locale/open_region_settings", "POST", {});
    showToast("已開啟 Windows 地區設定（管理 → 變更系統地區設定 → 取消勾選 UTF-8 Beta）", "info");
  } catch (e) {
    showNotice(e.message, "開啟 Windows 地區設定失敗");
  }
}

async function launchWithLocale(gameDir, opts = {}) {
  const targetDir = (gameDir || (document.getElementById("game_dir") ? document.getElementById("game_dir").value : "") || "").trim();
  if (!targetDir) return showToast("請先選擇遊戲目錄", "err");
  try {
    showToast(
      opts.autoPatch
        ? "正在自動寫回繁體補丁並免轉區啟動遊戲..."
        : "正在啟動遊戲（自動檢查繁體補丁、日本區碼與路徑相容性）...",
      "info",
    );
    const res = await api("/api/locale/launch", "POST", {
      game_dir: targetDir,
      auto_patch: Boolean(opts.autoPatch),
      force_unpatched: Boolean(opts.forceUnpatched),
    });
    if (res && res.unpatched_warning) {
      const cnt = Number(res.cached_count || 0);
      const isRunning = Boolean(res.translation_running);
      const msgHtml = isRunning
        ? `<p style="margin:0;line-height:1.7">此遊戲快取中已有 <strong>${cnt}</strong> 句翻譯，但目前翻譯任務仍在執行中且尚未執行「寫回遊戲」。<br/>建議先於工作台等待完成或點「暫停」後再寫回，或先以日文原版啟動測試。</p>`
        : `<p style="margin:0;line-height:1.7">此遊戲快取中已有 <strong>${cnt}</strong> 句已翻譯文本，但尚未執行<strong>「寫回遊戲」</strong>——若直接啟動，遊戲將只會讀取原始日文檔案。<br/>是否立即<strong>一鍵寫回繁體補丁並免轉區啟動</strong>？</p>`;
      const autoPatchBtn = isRunning
        ? ""
        : `<button type="button" class="btn btn-ok" onclick='closeModal(); launchWithLocale(${jsAttr(targetDir)}, { autoPatch: true })'>一鍵寫回並啟動</button>`;
      showModal(
        "偵測到翻譯尚未寫回遊戲",
        msgHtml,
        `${autoPatchBtn}` +
          `<button type="button" class="btn" onclick='closeModal(); launchWithLocale(${jsAttr(targetDir)}, { forceUnpatched: true })'>直接以日文原版啟動</button>` +
          `<button type="button" class="btn" onclick="closeModal()">取消</button>`,
      );
      return;
    }
    if (res && res.auto_patched) {
      if (typeof refreshLibrary === "function") refreshLibrary();
      if (getCurrentGameDir() && getCurrentGameDir() === targetDir) {
        scanGame();
      }
    }
    const patchPrefix = res && res.auto_patched ? "已自動寫回繁體補丁並啟動：" : "已免轉區啟動：";
    showToast(
      res.note && !res.auto_patched ? res.note : `${patchPrefix}${res.exe_name || "遊戲"}`,
      "ok",
    );
    if (res.utf8_beta_warning) {
      showModal(
        "已啟動（偵測到 Windows UTF-8 Beta 設定）",
        `<p style="margin:0;white-space:pre-wrap;line-height:1.65">${escapeHtml(res.utf8_beta_warning)}</p>`,
        `<button type="button" class="btn btn-primary" onclick="openWindowsRegionSettings()">開啟 Windows 地區設定</button>` +
        `<button type="button" class="btn" onclick="closeModal()">關閉</button>`,
      );
    }
  } catch (e) {
    showNotice(e.message, "免轉區啟動失敗");
  }
}

async function unpackWolfGame(gameDir, archiveBackupOnly = false) {
  const targetDir = (gameDir || (document.getElementById("game_dir") ? document.getElementById("game_dir").value : "") || "").trim();
  if (!targetDir) return showToast("請先選擇遊戲目錄", "err");
  const btn = document.getElementById("btn-wolf-unpack");
  const prevText = btn ? btn.textContent : "";
  if (btn) {
    btn.disabled = true;
    btn.textContent = archiveBackupOnly ? "備份封包中..." : "自動解包中...";
  }
  try {
    showToast(
      archiveBackupOnly
        ? "正在安全備份原始 .wolf 封包..."
        : "正在自動下載／啟動解包工具並解包 Data.wolf，請稍候...",
      "info",
    );
    const res = await api("/api/wolf/unpack", "POST", {
      game_dir: targetDir,
      backup_archives: true,
      archive_backup_only: Boolean(archiveBackupOnly),
    });
    const backed = (res.archived_backups || []).length;
    showToast(
      archiveBackupOnly
        ? `已安全備份 ${backed} 個原始封包，遊戲將直接讀取 Data/`
        : `解包完成（${res.tool_used || "UberWolfCli"}）：地圖 ${res.map_count || 0} 個、資料庫 ${res.db_count || 0} 個`,
      "ok",
    );
    await scanGame();
  } catch (e) {
    showNotice(e.message, archiveBackupOnly ? "備份封包失敗" : "自動解包 Data.wolf 失敗");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevText || "一鍵自動解包並掃描";
    }
  }
}

function restoreGame() {
  if (RESTORING_IN_FLIGHT) return;
  showConfirm(
    "確認還原遊戲備份",
    "確定要將此遊戲還原為原始未翻譯檔案？（不會刪除您已翻譯好的快取，隨時可再次點擊「寫回遊戲」）",
    async () => {
      if (RESTORING_IN_FLIGHT) return;
      RESTORING_IN_FLIGHT = true;
      const btn = document.getElementById("btn-restore");
      if (btn) btn.disabled = true;
      try {
        const res = await api("/api/restore", "POST", collectConfig());
        const okMsg = res.is_wolf
          ? `已還原 WOLF RPG 原始遊戲檔案（還原 ${res.files_restored || 0} 個檔案、移除 ${res.removed_files || 0} 個輔助／轉區檔）。`
          : res.is_adv
            ? `已還原 ADV 原始遊戲檔案（還原 ${res.files_restored || 0} 個劇本、移除 ${res.removed_archives || 0} 個補丁與轉區檔）。`
            : `已還原原始遊戲檔案（含 ${res.fonts_restored} 個字型備份）。`;
        showNotice(
          res.ok ? okMsg : "找不到此遊戲的備份目錄。",
          "還原結果"
        );
        scanGame();
      } catch (e) {
        showNotice(e.message, "還原失敗");
      } finally {
        RESTORING_IN_FLIGHT = false;
        if (btn) btn.disabled = false;
      }
    }
  );
}

/* ---- Remote HTTPS Connect & One-Tap Device Pairing Modal ---- */

let LOG_FILTER = "all";
let LAST_RAW_LOGS = [];

function isLogWarningOrError(line) {
  return /警告|失敗|錯誤|攔截|逾時|限速|429|500|502|503|error|warn|fail|⚠|❌/i.test(String(line || ""));
}

function renderFilteredLogs() {
  const logBox = document.getElementById("log-box");
  if (!logBox) return;
  const lines = LOG_FILTER === "warn" ? LAST_RAW_LOGS.filter(isLogWarningOrError) : LAST_RAW_LOGS;
  const text = lines.length > 0
    ? lines.join("\n")
    : (LOG_FILTER === "warn" && LAST_RAW_LOGS.length > 0 ? "目前沒有警告或錯誤訊息。" : "");
  if (logBox.textContent !== text) {
    logBox.textContent = text;
    logBox.scrollTop = logBox.scrollHeight;
  }
}

function setLogFilter(mode, btn) {
  LOG_FILTER = mode === "warn" ? "warn" : "all";
  document.getElementById("btn-log-all")?.classList.toggle("active", LOG_FILTER === "all");
  document.getElementById("btn-log-warn")?.classList.toggle("active", LOG_FILTER === "warn");
  if (btn) btn.classList.add("active");
  renderFilteredLogs();
}

function copyLogsToClipboard() {
  const logBox = document.getElementById("log-box");
  const txt = (logBox && logBox.textContent) || "";
  if (!txt.trim()) {
    showToast("目前沒有可複製的日誌", "info");
    return;
  }
  if (typeof copyTextToClipboard === "function") {
    copyTextToClipboard(txt, "已複製執行日誌");
  }
}

let _pollStatusInFlight = false;
let _idlePollTick = 0;
let _lastLogSignature = "";

async function pollStatus(force = false) {
  if (_pollStatusInFlight) return;
  if (!force && !LAST_TRANSLATE_RUNNING) {
    if (typeof document !== "undefined" && document.hidden) return;
    _idlePollTick = (_idlePollTick + 1) % 3;
    if (_idlePollTick !== 1) return;
  }
  _pollStatusInFlight = true;
  try {
    const st = await api("/api/translate/status");
    const pct = st.total > 0 ? Math.min(100, Math.round((st.done / st.total) * 100)) : 0;
    document.getElementById("prog-bar").style.width = pct + "%";
    document.getElementById("prog-text").textContent = `${st.done} / ${st.total} (${pct}%)`;
    document.getElementById("run-state").textContent = st.running ? "翻譯中" : "待命";
    document.getElementById("btn-start").disabled = st.running || TASK_ACTION_IN_FLIGHT;
    document.getElementById("btn-polish-all").disabled = st.running || TASK_ACTION_IN_FLIGHT;
    document.getElementById("btn-retranslate").disabled = st.running;
    document.getElementById("btn-stop").disabled = !st.running;
    const patchBtn = document.getElementById("btn-patch");
    if (patchBtn) patchBtn.disabled = st.running || PATCHING_IN_FLIGHT;
    const restoreBtn = document.getElementById("btn-restore");
    if (restoreBtn) restoreBtn.disabled = st.running || RESTORING_IN_FLIGHT;
    const novelBtn = document.getElementById("btn-export-novel-pdf");
    if (novelBtn) novelBtn.disabled = st.running || NOVEL_PDF_IN_FLIGHT;
    const retryBtn = document.getElementById("btn-retry");
    if (retryBtn) retryBtn.disabled = st.running || TASK_ACTION_IN_FLIGHT;

    const wasRunning = LAST_TRANSLATE_RUNNING;
    const nowRunning = Boolean(st.running);
    if (wasRunning !== nowRunning) {
      LAST_TRANSLATE_RUNNING = nowRunning;
      updateWorkflowStepper();
      if (wasRunning && !nowRunning && getCurrentGameDir()) {
        scanGame().catch(() => {});
      }
    }

    const retryCount = Math.max(Number(st.failed_count || 0), LAST_SCAN_MISSING);
    updateRetryButton(st.running, retryCount);

    const logs = Array.isArray(st.logs) ? st.logs : [];
    const sig = `${LOG_FILTER}|${logs.length}|${logs.length > 0 ? logs[logs.length - 1] : ""}`;
    if (sig !== _lastLogSignature) {
      _lastLogSignature = sig;
      LAST_RAW_LOGS = logs;
      renderFilteredLogs();
    }
  } catch (_) {
  } finally {
    _pollStatusInFlight = false;
  }
}

/* ---- Library & Portal ---- */
