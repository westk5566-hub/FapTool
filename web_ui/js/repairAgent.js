/* ---- Local AI Repair Agent Workbench Controller ---- */

let AGENT_STATE = {
  running: false,
  gameDir: "",
  engine: "",
  resolvedModel: "",
  keySourceLabel: "",
  hasApiAuth: false,
  incidents: [],
  pendingIncidentCount: 0,
  selectedIncidentId: "",
  snapshots: [],
  libraryGames: [],
  traceSteps: [],
  currentProposal: null,
  selectedHunkIds: new Set(),
};

let _agentStreamAbort = null;

function formatAgentShortTime(isoStr) {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function getHunkTypeLabel(type) {
  if (type === "file_hunk_patch") return "檔案區段修補";
  if (type === "restore_file_from_backup") return "從原始備份還原";
  if (type === "cache_update") return "更新翻譯快取並寫回";
  if (type === "runtime_dict_inject") return "注入執行期選單字典";
  return String(type || "變更項目");
}

function getIncidentSourceLabel(src) {
  if (src === "play_shell_remote") return "遠端行動裝置回報";
  if (src === "play_shell_local") return "本機遊玩視窗回報";
  return "工作台回報";
}

function updateTopbarAgentBadge(pendingCount) {
  const count = Math.max(0, Number(pendingCount || 0));
  AGENT_STATE.pendingIncidentCount = count;
  const badge = document.getElementById("nav-agent-badge");
  if (!badge) return;
  if (count > 0) {
    badge.textContent = `(${count})`;
    badge.className = "ws-tab-sub is-warn";
  } else {
    badge.textContent = "";
    badge.className = "ws-tab-sub";
  }
}

function renderAgentEndpointBar() {
  const metaEl = document.getElementById("agent-endpoint-meta");
  const authHintEl = document.getElementById("agent-auth-hint");
  if (metaEl) {
    const modelText = AGENT_STATE.resolvedModel || "尚未解析";
    const poolText = AGENT_STATE.keySourceLabel || "共用現有金鑰池";
    const engText = AGENT_STATE.engine ? `引擎：${AGENT_STATE.engine}` : "尚未選取遊戲";
    metaEl.innerHTML =
      `<span><strong>${escapeHtml(engText)}</strong></span>` +
      `<span class="meta-sep">·</span>` +
      `<span>金鑰來源：${escapeHtml(poolText)}</span>` +
      `<span class="meta-sep">·</span>` +
      `<span>診斷模型：<strong>${escapeHtml(modelText)}</strong></span>`;
  }
  if (authHintEl) {
    if (!AGENT_STATE.hasApiAuth) {
      authHintEl.style.display = "block";
      authHintEl.innerHTML =
        `尚未偵測到可用的 API 金鑰（您仍可直接使用零 Token 的「靜態快速健檢」檢查 JSON、JS 與 <code>:end</code> 標籤結構）。若需啟動多輪 AI 深度診斷，請點上方「<button type="button" class="meta-link" onclick="openWorkspaceApiSettingsFromAgent()">管理金鑰池</button>」設定主力或潤色 API Key。`;
    } else {
      authHintEl.style.display = "none";
      authHintEl.innerHTML = "";
    }
  }
}

function renderAgentGameSelector() {
  const sel = document.getElementById("agent-game-select");
  if (!sel) return;

  const wsDir = getCurrentGameDir();
  const seen = new Set();
  const options = [];

  if (wsDir) {
    seen.add(wsDir);
    options.push({
      dir: wsDir,
      label: `工作台目前載入：${wsDir.split(/[\\/]/).filter(Boolean).pop() || wsDir}`,
    });
  }

  for (const g of AGENT_STATE.libraryGames || []) {
    if (!g || !g.game_dir || seen.has(g.game_dir)) continue;
    seen.add(g.game_dir);
    options.push({
      dir: g.game_dir,
      label: `${g.title || g.id}（${g.engine || "Game"}）`,
    });
  }

  if (AGENT_STATE.gameDir && !seen.has(AGENT_STATE.gameDir)) {
    seen.add(AGENT_STATE.gameDir);
    options.push({
      dir: AGENT_STATE.gameDir,
      label: `${AGENT_STATE.gameDir.split(/[\\/]/).filter(Boolean).pop() || AGENT_STATE.gameDir}`,
    });
  }

  sel.innerHTML = "";
  if (options.length === 0) {
    const emptyOpt = document.createElement("option");
    emptyOpt.value = "";
    emptyOpt.textContent = "請先於「工作台」載入遊戲或由書庫新增...";
    sel.appendChild(emptyOpt);
    return;
  }

  for (const item of options) {
    const opt = document.createElement("option");
    opt.value = item.dir;
    opt.textContent = item.label;
    sel.appendChild(opt);
  }

  const target = AGENT_STATE.gameDir || wsDir || options[0].dir;
  sel.value = target;
  AGENT_STATE.gameDir = sel.value;
}

function renderAgentIncidentsQueue() {
  const secEl = document.getElementById("agent-incidents-section");
  const cntEl = document.getElementById("agent-incidents-count");
  const listEl = document.getElementById("agent-incidents-list");
  const activeTagEl = document.getElementById("agent-active-incident-tag");
  if (!secEl || !listEl) return;

  const activeItems = (AGENT_STATE.incidents || []).filter(
    (it) => it && (it.status === "pending" || it.status === "diagnosed" || it.id === AGENT_STATE.selectedIncidentId),
  );
  const pendingCount = (AGENT_STATE.incidents || []).filter((it) => it && it.status === "pending").length;
  updateTopbarAgentBadge(pendingCount);

  if (activeTagEl) {
    const selInc = (AGENT_STATE.incidents || []).find((x) => x.id === AGENT_STATE.selectedIncidentId);
    if (selInc) {
      activeTagEl.innerHTML =
        `<span>已載入回報：<strong>${escapeHtml(selInc.game_title)}</strong></span>` +
        `<span class="meta-sep">·</span>` +
        `<button type="button" class="meta-link" onclick="clearSelectedAgentIncident()">切回手動輸入</button>`;
    } else {
      activeTagEl.textContent = "手動診斷模式";
    }
  }

  if (activeItems.length === 0) {
    secEl.style.display = "none";
    listEl.innerHTML = "";
    return;
  }

  secEl.style.display = "block";
  if (cntEl) {
    cntEl.textContent = pendingCount > 0 ? `${pendingCount} 筆待處理` : `共 ${activeItems.length} 筆近期回報`;
  }

  listEl.innerHTML = activeItems
    .map((inc) => {
      const isSel = inc.id === AGENT_STATE.selectedIncidentId;
      const stLabel =
        inc.status === "pending"
          ? '<span style="color:#fbbf24">待診斷</span>'
          : inc.status === "diagnosed"
            ? '<span style="color:#38bdf8">已產出方案</span>'
            : '<span style="color:#34d399">已套用</span>';
      const sampleCount = Array.isArray(inc.untranslated_samples) ? inc.untranslated_samples.length : 0;
      const sampleMeta = sampleCount > 0 ? `<span class="meta-sep">·</span><span>漏翻取樣 ${sampleCount} 筆</span>` : "";
      return `
        <div class="agent-incident-row ${isSel ? "is-selected" : ""}">
          <div class="agent-incident-main">
            <div class="agent-incident-title" title="${escapeHtml(inc.error_title)}">${escapeHtml(inc.error_title)}</div>
            <div class="meta-line">
              <span><strong>${escapeHtml(inc.game_title)}</strong></span>
              <span class="meta-sep">·</span>
              <span>${stLabel}</span>
              <span class="meta-sep">·</span>
              <span>${escapeHtml(getIncidentSourceLabel(inc.source))}</span>
              <span class="meta-sep">·</span>
              <span>${escapeHtml(formatAgentShortTime(inc.created_at))}</span>
              ${sampleMeta}
            </div>
          </div>
          <div class="row" style="gap:6px;flex-shrink:0">
            <button type="button" class="btn btn-xs ${isSel ? "btn-primary" : ""}" onclick='selectAgentIncident(${jsAttr(inc.id)})'>${isSel ? "已載入" : "載入"}</button>
            <button type="button" class="btn btn-xs" onclick='dismissAgentIncident(${jsAttr(inc.id)})'>忽略</button>
          </div>
        </div>
      `;
    })
    .join("");
}

function renderAgentTrace() {
  const listEl = document.getElementById("agent-trace-list");
  const statusEl = document.getElementById("agent-trace-status");
  if (!listEl) return;

  if (statusEl) {
    statusEl.textContent = AGENT_STATE.running
      ? "探勘進行中..."
      : AGENT_STATE.traceSteps.length > 0
        ? `共 ${AGENT_STATE.traceSteps.length} 步紀錄`
        : "待命";
  }

  if (!AGENT_STATE.traceSteps || AGENT_STATE.traceSteps.length === 0) {
    listEl.innerHTML = `
      <div class="agent-empty-box" style="border:none">
        <div class="agent-empty-title">尚未啟動診斷</div>
        <div class="agent-empty-desc">AI Agent 在探勘階段僅擁有唯讀檢索權限（比對原始備份、檢查外掛與翻譯快取），不會自行改動任何遊戲檔案。您也可先點「靜態快速健檢」執行零 Token 結構檢查。</div>
      </div>
    `;
    return;
  }

  listEl.innerHTML = AGENT_STATE.traceSteps
    .map((step, idx) => {
      const numStr = String(step.step_index || idx + 1).padStart(2, "0");
      let stText = "完成";
      let stClass = "st-done";
      if (step.kind === "error") {
        stText = "異常";
        stClass = "st-err";
      } else if (step.kind === "thinking" || step.kind === "tool_call") {
        stText = AGENT_STATE.running && idx === AGENT_STATE.traceSteps.length - 1 ? "執行中" : "已檢索";
        stClass = AGENT_STATE.running && idx === AGENT_STATE.traceSteps.length - 1 ? "st-run" : "st-done";
      } else if (step.kind === "validation" && step.detail && step.detail.includes("未通過")) {
        stText = "自動校正";
        stClass = "st-warn";
      }
      const detailHtml = step.detail
        ? `<div class="agent-trace-detail">${escapeHtml(step.detail)}</div>`
        : "";
      return `
        <div class="agent-trace-row">
          <div class="agent-trace-top">
            <div class="agent-trace-head">
              <span class="agent-trace-idx">${escapeHtml(numStr)}</span>
              <span class="agent-trace-title">${escapeHtml(step.title || "診斷步驟")}</span>
            </div>
            <span class="agent-trace-state ${stClass}">${escapeHtml(stText)}</span>
          </div>
          ${detailHtml}
        </div>
      `;
    })
    .join("");
  listEl.scrollTop = listEl.scrollHeight;
}

function renderDiffLinesHtml(diffLines) {
  if (!Array.isArray(diffLines) || diffLines.length === 0) {
    return `<div class="agent-diff-line diff-hdr">（無文字差異明細）</div>`;
  }
  return diffLines
    .map((ln) => {
      const oldNo = ln.oldLine !== undefined && ln.oldLine !== null ? String(ln.oldLine).padStart(4, " ") : "    ";
      const newNo = ln.newLine !== undefined && ln.newLine !== null ? String(ln.newLine).padStart(4, " ") : "    ";
      if (ln.type === "add") {
        return `<div class="agent-diff-line diff-add">${escapeHtml(`${oldNo} ${newNo} + ${ln.content}`)}</div>`;
      }
      if (ln.type === "remove") {
        return `<div class="agent-diff-line diff-del">${escapeHtml(`${oldNo} ${newNo} - ${ln.content}`)}</div>`;
      }
      const isHdr = String(ln.content || "").startsWith("@@") || String(ln.content || "").startsWith("---");
      const prefix = isHdr ? "  " : "  ";
      return `<div class="agent-diff-line ${isHdr ? "diff-hdr" : ""}">${escapeHtml(`${oldNo} ${newNo} ${prefix}${ln.content}`)}</div>`;
    })
    .join("");
}

function updateAgentApplySelectionMeta() {
  const proposal = AGENT_STATE.currentProposal;
  const metaEl = document.getElementById("agent-apply-selection-meta");
  const applyBtn = document.getElementById("btn-agent-apply");
  if (!proposal || !Array.isArray(proposal.hunks)) {
    if (applyBtn) applyBtn.disabled = true;
    return;
  }
  const validTotal = proposal.hunks.filter((h) => h.valid).length;
  const selectedCount = proposal.hunks.filter((h) => h.valid && AGENT_STATE.selectedHunkIds.has(h.id)).length;
  if (metaEl) {
    metaEl.textContent =
      validTotal > 0
        ? `已勾選 ${selectedCount} / ${validTotal} 項有效變更 · 套用前自動建立無損快照`
        : "目前無可套用的變更項目（僅診斷分析結論）";
  }
  if (applyBtn) {
    applyBtn.disabled = selectedCount === 0 || AGENT_STATE.running;
  }
}

function renderAgentProposal() {
  const emptyEl = document.getElementById("agent-proposal-empty");
  const contentEl = document.getElementById("agent-proposal-content");
  const metaEl = document.getElementById("agent-proposal-meta");
  const summaryEl = document.getElementById("agent-proposal-summary");
  const rootCauseEl = document.getElementById("agent-proposal-root-cause");
  const warnEl = document.getElementById("agent-proposal-warnings");
  const hunksEl = document.getElementById("agent-hunks-list");

  const proposal = AGENT_STATE.currentProposal;
  if (!proposal) {
    if (emptyEl) emptyEl.style.display = "flex";
    if (contentEl) contentEl.style.display = "none";
    if (metaEl) metaEl.textContent = "等待診斷結果 · 確認前不會寫入磁碟";
    return;
  }

  if (emptyEl) emptyEl.style.display = "none";
  if (contentEl) contentEl.style.display = "flex";

  const hunks = Array.isArray(proposal.hunks) ? proposal.hunks : [];
  const validCount = hunks.filter((h) => h.valid).length;
  const invalidHunks = hunks.filter((h) => !h.valid);

  if (metaEl) {
    metaEl.innerHTML =
      `<span>模型：<strong>${escapeHtml(proposal.model_used || "靜態規則引擎")}</strong></span>` +
      `<span class="meta-sep">·</span>` +
      `<span>共 <strong>${hunks.length}</strong> 項修補建議（${validCount} 項通過語法預檢）</span>` +
      `<span class="meta-sep">·</span>` +
      `<span>${escapeHtml(formatAgentShortTime(proposal.created_at))}</span>`;
  }

  if (summaryEl) {
    summaryEl.textContent = proposal.summary || "AI 診斷與修復分析結果";
  }
  if (rootCauseEl) {
    rootCauseEl.textContent = proposal.root_cause || "已完成目標遊戲結構與翻譯快取分析。";
  }
  if (warnEl) {
    if (invalidHunks.length > 0) {
      warnEl.style.display = "block";
      warnEl.textContent = `注意：有 ${invalidHunks.length} 項建議未通過本機語法安全閘門，系統已自動攔截並取消勾選，不會寫入損壞語法。`;
    } else {
      warnEl.style.display = "none";
      warnEl.textContent = "";
    }
  }

  if (hunksEl) {
    if (hunks.length === 0) {
      hunksEl.innerHTML = `
        <div class="agent-empty-box">
          <div class="agent-empty-title">本次診斷未建議修改檔案</div>
          <div class="agent-empty-desc">請參考上方根因說明，或補充更具體的報錯訊息／漏翻畫面描述後再次診斷。</div>
        </div>
      `;
    } else {
      hunksEl.innerHTML = hunks
        .map((h) => {
          const checked = h.valid && AGENT_STATE.selectedHunkIds.has(h.id) ? "checked" : "";
          const disabled = !h.valid ? "disabled" : "";
          const targetLabel = h.target_file || h.affected_summary || getHunkTypeLabel(h.type);
          const checksText =
            Array.isArray(h.validation_checks) && h.validation_checks.length > 0
              ? h.validation_checks.join(" · ")
              : "已通過沙盒路徑與格式驗證";
          const gateHtml = h.valid
            ? `<span style="color:#34d399">語法預檢通過</span><span class="meta-sep">·</span><span>${escapeHtml(checksText)}</span>`
            : `<span style="color:#f87171">預檢攔截：${escapeHtml(h.validation_error || "語法或錨點不符")}</span>`;
          return `
            <div class="agent-hunk-item ${h.valid ? "" : "is-invalid"}">
              <div class="agent-hunk-head">
                <div class="agent-hunk-check-row">
                  <label class="agent-hunk-label">
                    <input type="checkbox" ${checked} ${disabled} onchange='toggleAgentHunkSelection(${jsAttr(h.id)}, this.checked)' />
                    <span>${escapeHtml(getHunkTypeLabel(h.type))}</span>
                    <span class="meta-sep">·</span>
                    <span class="agent-hunk-target" title="${escapeHtml(targetLabel)}">${escapeHtml(targetLabel)}</span>
                  </label>
                  <span class="meta-line">${escapeHtml(h.affected_summary || "")}</span>
                </div>
                <div class="agent-hunk-reason">${escapeHtml(h.description || "")}</div>
                <div class="meta-line">${gateHtml}</div>
              </div>
              <pre class="agent-diff-view">${renderDiffLinesHtml(h.diff_lines)}</pre>
            </div>
          `;
        })
        .join("");
    }
  }

  updateAgentApplySelectionMeta();
}

function renderAgentSnapshots() {
  const listEl = document.getElementById("agent-snapshots-list");
  if (!listEl) return;

  const snaps = AGENT_STATE.snapshots || [];
  if (snaps.length === 0) {
    listEl.innerHTML = `<div class="meta-line" style="padding:12px">尚無套用紀錄 · 每次套用修復皆會自動建立無損快照，可隨時一鍵回滾</div>`;
    return;
  }

  listEl.innerHTML = snaps
    .map((sn) => {
      const fileCnt = Array.isArray(sn.files) ? sn.files.length : 0;
      const cacheCnt = Array.isArray(sn.cache_records) ? sn.cache_records.length : 0;
      const isRolledBack = Boolean(sn.rolled_back_at);
      const statusHtml = isRolledBack
        ? `<span style="color:var(--muted)">已於 ${escapeHtml(formatAgentShortTime(sn.rolled_back_at))} 回滾</span>`
        : `<span style="color:#34d399">生效中</span>`;
      const actionHtml = isRolledBack
        ? `<span class="meta-line">已回滾</span>`
        : `<button type="button" class="btn btn-xs btn-warn" onclick='confirmRollbackAgentSnapshot(${jsAttr(sn.id)}, ${jsAttr(sn.summary || sn.id)})'>回滾此版本</button>`;
      return `
        <div class="agent-snap-row">
          <div class="agent-snap-main">
            <div class="agent-snap-summary" title="${escapeHtml(sn.summary || sn.id)}">${escapeHtml(sn.summary || sn.id)}</div>
            <div class="meta-line">
              <span>${statusHtml}</span>
              <span class="meta-sep">·</span>
              <span>${escapeHtml(formatAgentShortTime(sn.created_at))}</span>
              <span class="meta-sep">·</span>
              <span>備份檔案 ${fileCnt} 個 · 快取詞條 ${cacheCnt} 筆</span>
              <span class="meta-sep">·</span>
              <span><code>${escapeHtml(sn.id)}</code></span>
            </div>
          </div>
          <div style="flex-shrink:0">${actionHtml}</div>
        </div>
      `;
    })
    .join("");
}

function setAgentRunningUi(running) {
  AGENT_STATE.running = Boolean(running);
  const btnDiag = document.getElementById("btn-agent-diagnose");
  const btnStop = document.getElementById("btn-agent-stop");
  const btnPre = document.getElementById("btn-agent-prescan");
  if (btnDiag) {
    btnDiag.disabled = AGENT_STATE.running;
    btnDiag.textContent = AGENT_STATE.running ? "AI 診斷進行中..." : "開始 AI 診斷";
  }
  if (btnStop) {
    btnStop.style.display = AGENT_STATE.running ? "inline-flex" : "none";
  }
  if (btnPre) {
    btnPre.disabled = AGENT_STATE.running;
  }
  renderAgentTrace();
  updateAgentApplySelectionMeta();
}

async function refreshAgentPanel(showToastOnDone = false) {
  try {
    const queryDir = AGENT_STATE.gameDir || getCurrentGameDir();
    const qs = queryDir ? `?game_dir=${encodeURIComponent(queryDir)}` : "";
    const st = await api(`/api/agent/state${qs}`);
    AGENT_STATE.gameDir = st.game_dir || queryDir || "";
    AGENT_STATE.engine = st.engine || "";
    AGENT_STATE.resolvedModel = st.resolved_model || "";
    AGENT_STATE.keySourceLabel = st.key_source_label || "";
    AGENT_STATE.hasApiAuth = Boolean(st.has_api_auth);
    AGENT_STATE.incidents = Array.isArray(st.incidents) ? st.incidents : [];
    AGENT_STATE.snapshots = Array.isArray(st.snapshots) ? st.snapshots : [];
    AGENT_STATE.libraryGames = Array.isArray(st.library_games) ? st.library_games : [];

    const effortEl = document.getElementById("agent_reasoning_effort");
    if (effortEl && st.agent_reasoning_effort) {
      effortEl.value = st.agent_reasoning_effort;
    }

    renderAgentGameSelector();
    renderAgentEndpointBar();
    renderAgentIncidentsQueue();
    renderAgentSnapshots();
    if (showToastOnDone) {
      showToast("已重新整理 AI 修復面板狀態", "ok");
    }
  } catch (e) {
    if (showToastOnDone) {
      showNotice(e.message, "讀取 AI 修復狀態失敗");
    }
  }
}

async function initRepairAgentBoot() {
  const params = new URLSearchParams(window.location.search || "");
  const tabParam = params.get("tab");
  const incidentParam = params.get("incident") || "";

  await refreshAgentPanel(false);

  if (tabParam === "agent" || incidentParam) {
    const navBtn = document.querySelector('.nav-link[data-tab="agent"]');
    switchTab("agent", navBtn);
    if (incidentParam) {
      selectAgentIncident(incidentParam, false);
    }
    if (window.history && typeof window.history.replaceState === "function") {
      window.history.replaceState({}, document.title, "/");
    }
  }
}

function onAgentGameSelectChange(nextDir) {
  AGENT_STATE.gameDir = String(nextDir || "").trim();
  AGENT_STATE.selectedIncidentId = "";
  AGENT_STATE.currentProposal = null;
  AGENT_STATE.selectedHunkIds.clear();
  renderAgentProposal();
  refreshAgentPanel(false);
}

function syncAgentGameFromWorkspace() {
  const wsDir = getCurrentGameDir();
  if (!wsDir) {
    showToast("工作台目前尚未輸入遊戲路徑，請先於工作台載入或由下拉選單挑選", "err");
    return;
  }
  AGENT_STATE.gameDir = wsDir;
  refreshAgentPanel(false).then(() => {
    showToast("已同步為工作台目前載入的遊戲目錄", "ok");
  });
}

function openWorkspaceApiSettingsFromAgent() {
  const mainNav = document.querySelector('.nav-link[data-tab="main"]');
  switchTab("main", mainNav);
  switchWorkspaceSettingsTab("api");
  const keyEl = document.getElementById("api_keys_raw");
  if (keyEl) keyEl.focus();
}

function openAgentTabWithLogs() {
  const wsDir = getCurrentGameDir();
  if (wsDir) {
    AGENT_STATE.gameDir = wsDir;
  }
  const logEl = document.getElementById("log-box");
  const rawLogs = logEl ? logEl.textContent.trim() : "";
  const lines = rawLogs ? rawLogs.split(/\r?\n/).slice(-25).join("\n") : "";
  const navBtn = document.querySelector('.nav-link[data-tab="agent"]');
  switchTab("agent", navBtn);
  const promptEl = document.getElementById("agent-prompt-input");
  if (promptEl && lines) {
    promptEl.value = `請協助診斷此遊戲目前的翻譯或寫回異常日誌：\n${lines}`;
  }
  refreshAgentPanel(false);
}

function onAgentEffortChange() {
  saveConfig()
    .then(() => refreshAgentPanel(false))
    .catch(() => {});
}

function selectAgentIncident(incidentId, notify = true) {
  const inc = (AGENT_STATE.incidents || []).find((x) => x.id === incidentId);
  if (!inc) return;
  AGENT_STATE.selectedIncidentId = inc.id;
  if (inc.game_dir) {
    AGENT_STATE.gameDir = inc.game_dir;
  }
  const promptEl = document.getElementById("agent-prompt-input");
  if (promptEl) {
    const parts = [];
    parts.push(`【遊玩現場報錯／診斷】${inc.error_title}`);
    if (inc.error_report) {
      parts.push(inc.error_report.slice(0, 2400));
    }
    if (Array.isArray(inc.untranslated_samples) && inc.untranslated_samples.length > 0) {
      parts.push(`執行期偵測到的未翻譯日文字串樣本（共 ${inc.untranslated_samples.length} 筆）：\n` + inc.untranslated_samples.slice(0, 25).join("\n"));
    }
    promptEl.value = parts.join("\n\n");
  }
  renderAgentGameSelector();
  renderAgentIncidentsQueue();
  refreshAgentPanel(false);
  if (notify) {
    showToast(`已載入「${inc.game_title}」現場診斷回報`, "ok");
  }
}

function clearSelectedAgentIncident() {
  AGENT_STATE.selectedIncidentId = "";
  renderAgentIncidentsQueue();
}

async function dismissAgentIncident(incidentId) {
  try {
    const res = await api("/api/agent/incidents/dismiss", "POST", { id: incidentId });
    AGENT_STATE.incidents = Array.isArray(res.incidents) ? res.incidents : [];
    if (AGENT_STATE.selectedIncidentId === incidentId) {
      AGENT_STATE.selectedIncidentId = "";
    }
    updateTopbarAgentBadge(res.pending_incident_count);
    renderAgentIncidentsQueue();
    showToast("已忽略該筆現場回報", "ok");
  } catch (e) {
    showNotice(e.message, "操作失敗");
  }
}

function applyAgentQuickPreset(presetKey) {
  const promptEl = document.getElementById("agent-prompt-input");
  if (!promptEl) return;
  if (presetKey === "script_end") {
    promptEl.value =
      "遊戲啟動或進入事件時跳出「スクリプトが :endタグ で閉じられていません。」或腳本解析錯誤。請比對備份與目前遊戲內的 CSV／TXT／CommonEvents／Map JSON 與外掛腳本，找出未閉合的 :script / :end 標籤或被翻譯破壞的指令並提出精準修復。";
  } else if (presetKey === "untranslated") {
    promptEl.value =
      "遊戲畫面中仍有部分介面、狀態欄、自訂外掛選單或事件文字沒有被抓取翻譯（仍顯示日文）。請檢索 js/plugins、System.json、額外 CSV/TXT 資料檔與翻譯快取，補齊漏翻字串並注入執行期選單翻譯字典或快取。";
  } else if (presetKey === "control_codes") {
    promptEl.value =
      "遊戲對話或說明文字出現控制碼錯位（如 \\C[n]、\\V[n]、%1、標籤遺失）或壞譯汙染。請掃描翻譯快取與寫回檔案中的異常控制碼並產出修復方案。";
  }
  promptEl.focus();
}

function clearAgentSessionView() {
  if (AGENT_STATE.running) return;
  AGENT_STATE.selectedIncidentId = "";
  AGENT_STATE.traceSteps = [];
  AGENT_STATE.currentProposal = null;
  AGENT_STATE.selectedHunkIds.clear();
  const promptEl = document.getElementById("agent-prompt-input");
  if (promptEl) promptEl.value = "";
  renderAgentIncidentsQueue();
  renderAgentTrace();
  renderAgentProposal();
}

function loadProposalIntoReview(proposal) {
  AGENT_STATE.currentProposal = proposal || null;
  AGENT_STATE.selectedHunkIds.clear();
  if (proposal && Array.isArray(proposal.hunks)) {
    for (const h of proposal.hunks) {
      if (h && h.valid) {
        AGENT_STATE.selectedHunkIds.add(h.id);
      }
    }
  }
  renderAgentProposal();
}

function toggleAgentHunkSelection(hunkId, checked) {
  if (checked) {
    AGENT_STATE.selectedHunkIds.add(hunkId);
  } else {
    AGENT_STATE.selectedHunkIds.delete(hunkId);
  }
  updateAgentApplySelectionMeta();
}

function toggleAllAgentHunks(selectAll) {
  const proposal = AGENT_STATE.currentProposal;
  if (!proposal || !Array.isArray(proposal.hunks)) return;
  AGENT_STATE.selectedHunkIds.clear();
  if (selectAll) {
    for (const h of proposal.hunks) {
      if (h && h.valid) AGENT_STATE.selectedHunkIds.add(h.id);
    }
  }
  renderAgentProposal();
}

function discardAgentProposal() {
  AGENT_STATE.currentProposal = null;
  AGENT_STATE.selectedHunkIds.clear();
  renderAgentProposal();
  showToast("已捨棄目前預覽的修復方案");
}

async function runAgentPreScan() {
  const targetDir = AGENT_STATE.gameDir || getCurrentGameDir();
  if (!targetDir) {
    showNotice("請先於「診斷目標遊戲」選擇遊戲，或先在工作台載入遊戲資料夾。", "尚未選擇目標遊戲");
    return;
  }
  try {
    setAgentRunningUi(true);
    AGENT_STATE.traceSteps = [
      {
        step_index: 1,
        kind: "prescan",
        title: "執行零 Token 靜態結構與語法快速健檢...",
        detail: `目標目錄：${targetDir}`,
        timestamp: new Date().toISOString(),
      },
    ];
    renderAgentTrace();

    const res = await api("/api/agent/prescan", "POST", {
      game_dir: targetDir,
      incident_id: AGENT_STATE.selectedIncidentId || undefined,
    });
    const report = res.report || {};
    const findings = Array.isArray(report.findings) ? report.findings : [];

    if (findings.length === 0) {
      AGENT_STATE.traceSteps = [
        {
          step_index: 1,
          kind: "done",
          title: `靜態健檢通過（${report.engine || "Game"}）：未發現 JSON 損毀、JS 語法錯誤或未閉合 :end 標籤`,
          detail: "若遊戲仍有特定事件報錯或畫面漏翻，請於上方輸入框描述問題並點擊「開始 AI 診斷」進行跨檔案深度探勘。",
          timestamp: new Date().toISOString(),
        },
      ];
      renderAgentTrace();
      showToast("靜態快速健檢通過，未發現語法結構損毀", "ok");
    } else {
      const lines = findings.map((f, idx) => `${idx + 1}. [${f.severity === "high" ? "高風險" : "注意"}] ${f.location} — ${f.detail}`);
      AGENT_STATE.traceSteps = [
        {
          step_index: 1,
          kind: "validation",
          title: `靜態健檢發現 ${findings.length} 項潛在異常（${report.engine || "Game"}）`,
          detail: lines.join("\n"),
          timestamp: new Date().toISOString(),
        },
      ];
      renderAgentTrace();
      if (report.quick_proposal) {
        loadProposalIntoReview(report.quick_proposal);
        showToast(`發現 ${findings.length} 項異常，已於右側產出快速修復預覽`, "ok");
      } else {
        showToast(`靜態健檢發現 ${findings.length} 項線索，可點「開始 AI 診斷」自動生成修補方案`, "info");
      }
    }
  } catch (e) {
    AGENT_STATE.traceSteps.push({
      step_index: AGENT_STATE.traceSteps.length + 1,
      kind: "error",
      title: "靜態健檢失敗",
      detail: e.message || String(e),
      timestamp: new Date().toISOString(),
    });
    renderAgentTrace();
    showNotice(e.message, "靜態健檢失敗");
  } finally {
    setAgentRunningUi(false);
  }
}

async function startAgentDiagnoseStream() {
  if (AGENT_STATE.running) return;
  const targetDir = AGENT_STATE.gameDir || getCurrentGameDir();
  if (!targetDir) {
    showNotice("請先選擇要診斷的目標遊戲目錄。", "尚未選擇遊戲");
    return;
  }
  const promptEl = document.getElementById("agent-prompt-input");
  const promptText = promptEl ? promptEl.value.trim() : "";
  if (!promptText && !AGENT_STATE.selectedIncidentId) {
    showNotice("請先輸入遇到的遊戲報錯訊息、漏翻位置描述，或點選上方快速範本。", "請輸入問題描述");
    return;
  }

  const modelSel = document.getElementById("agent_model");
  const chosenModel =
    modelSel && modelSel.value === CUSTOM_MODEL_SENTINEL
      ? (document.getElementById("agent_model_custom_input")?.value.trim() || LAST_VALID_MODEL_VAL.agent_model || "")
      : (modelSel ? modelSel.value : "");
  const chosenEffort = document.getElementById("agent_reasoning_effort")?.value || "high";

  AGENT_STATE.traceSteps = [];
  AGENT_STATE.currentProposal = null;
  AGENT_STATE.selectedHunkIds.clear();
  renderAgentTrace();
  renderAgentProposal();
  setAgentRunningUi(true);

  const abortCtrl = new AbortController();
  _agentStreamAbort = abortCtrl;

  try {
    const res = await fetch("/api/agent/diagnose_stream", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "FapTool",
      },
      body: JSON.stringify({
        game_dir: targetDir,
        incident_id: AGENT_STATE.selectedIncidentId || undefined,
        prompt: promptText,
        agent_model: chosenModel,
        agent_reasoning_effort: chosenEffort,
      }),
      signal: abortCtrl.signal,
    });

    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(errJson.error || `AI 診斷請求失敗 (HTTP ${res.status})`);
    }

    if (!res.body || typeof res.body.getReader !== "function") {
      throw new Error("瀏覽器不支援串流讀取");
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    const handleSseBlock = (rawBlock) => {
      const lines = rawBlock.split(/\r?\n/);
      let eventName = "message";
      const dataLines = [];
      for (const line of lines) {
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trim());
        }
      }
      if (dataLines.length === 0) return;
      let payload = null;
      try {
        payload = JSON.parse(dataLines.join("\n"));
      } catch {
        return;
      }

      if (eventName === "step" && payload) {
        AGENT_STATE.traceSteps.push(payload);
        renderAgentTrace();
      } else if (eventName === "result" && payload) {
        if (payload.proposal) {
          loadProposalIntoReview(payload.proposal);
          const validCnt = (payload.proposal.hunks || []).filter((h) => h.valid).length;
          showToast(
            validCnt > 0
              ? `AI 診斷完成，已產出 ${validCnt} 項通過語法預檢的修補建議`
              : "AI 診斷完成，請檢視右側根因分析說明",
            "ok",
          );
        }
      } else if (eventName === "error" && payload) {
        throw new Error(payload.error || "AI 診斷過程發生未知錯誤");
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sepIdx;
      while ((sepIdx = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, sepIdx).trim();
        buffer = buffer.slice(sepIdx + 2);
        if (block) {
          handleSseBlock(block);
        }
      }
    }
    if (buffer.trim()) {
      handleSseBlock(buffer.trim());
    }
    await refreshAgentPanel(false);
  } catch (e) {
    if (e && e.name === "AbortError") {
      AGENT_STATE.traceSteps.push({
        step_index: AGENT_STATE.traceSteps.length + 1,
        kind: "error",
        title: "已中止 AI 診斷",
        detail: "未對任何遊戲檔案進行修改。",
        timestamp: new Date().toISOString(),
      });
      renderAgentTrace();
      showToast("已中止 AI 診斷");
    } else {
      const msg = (e && e.message) || String(e);
      AGENT_STATE.traceSteps.push({
        step_index: AGENT_STATE.traceSteps.length + 1,
        kind: "error",
        title: "AI 診斷未完成",
        detail: msg,
        timestamp: new Date().toISOString(),
      });
      renderAgentTrace();
      showNotice(msg, "AI 診斷無法完成");
    }
  } finally {
    _agentStreamAbort = null;
    setAgentRunningUi(false);
  }
}

async function stopAgentDiagnose() {
  try {
    await api("/api/agent/stop", "POST", {});
  } catch (_) {}
  if (_agentStreamAbort) {
    _agentStreamAbort.abort();
  }
}

async function applySelectedAgentProposal() {
  const proposal = AGENT_STATE.currentProposal;
  if (!proposal) return;
  const selectedIds = Array.from(AGENT_STATE.selectedHunkIds);
  if (selectedIds.length === 0) {
    showToast("請至少勾選一項要套用的有效變更", "err");
    return;
  }

  const applyBtn = document.getElementById("btn-agent-apply");
  if (applyBtn) {
    applyBtn.disabled = true;
    applyBtn.textContent = "正在建立快照並套用...";
  }

  try {
    const res = await api("/api/agent/apply", "POST", {
      game_dir: AGENT_STATE.gameDir || proposal.game_dir,
      proposal,
      selected_hunk_ids: selectedIds,
      incident_id: AGENT_STATE.selectedIncidentId || undefined,
    });

    AGENT_STATE.snapshots = Array.isArray(res.snapshots) ? res.snapshots : AGENT_STATE.snapshots;
    if (Array.isArray(res.incidents)) {
      AGENT_STATE.incidents = res.incidents;
    }
    updateTopbarAgentBadge(res.pending_incident_count);
    AGENT_STATE.currentProposal = null;
    AGENT_STATE.selectedHunkIds.clear();
    AGENT_STATE.selectedIncidentId = "";

    renderAgentIncidentsQueue();
    renderAgentProposal();
    renderAgentSnapshots();

    AGENT_STATE.traceSteps.push({
      step_index: AGENT_STATE.traceSteps.length + 1,
      kind: "done",
      title: `已安全備份並套用 ${res.applied_count} 項修復（快照：${res.snapshot?.id || ""}）`,
      detail: "若套用後遊戲表現不如預期，可隨時於右側「修復備份快照」一鍵無損回滾。",
      timestamp: new Date().toISOString(),
    });
    renderAgentTrace();

    showToast(`已建立備份快照並套用 ${res.applied_count} 項修復`, "ok");

    // If workspace is currently pointing to the same game, refresh scan summary silently
    if (getCurrentGameDir() && AGENT_STATE.gameDir && getCurrentGameDir() === AGENT_STATE.gameDir) {
      scanGame().catch(() => {});
    }
  } catch (e) {
    showNotice(e.message, "套用修復方案失敗");
  } finally {
    if (applyBtn) {
      applyBtn.textContent = "確認備份並套用";
    }
    updateAgentApplySelectionMeta();
  }
}

function confirmRollbackAgentSnapshot(snapshotId, summaryText) {
  showConfirm(
    "確認回滾此修復快照？",
    `即將把「${summaryText}」（快照編號：${snapshotId}）修改過的檔案、翻譯快取與選單字典無損恢復至套用前狀態。`,
    () => executeRollbackAgentSnapshot(snapshotId),
  );
}

async function executeRollbackAgentSnapshot(snapshotId) {
  try {
    const res = await api("/api/agent/rollback", "POST", {
      game_dir: AGENT_STATE.gameDir || getCurrentGameDir(),
      snapshot_id: snapshotId,
    });
    AGENT_STATE.snapshots = Array.isArray(res.snapshots) ? res.snapshots : [];
    renderAgentSnapshots();
    AGENT_STATE.traceSteps.push({
      step_index: AGENT_STATE.traceSteps.length + 1,
      kind: "done",
      title: `已無損回滾快照 ${snapshotId}`,
      detail: "受影響的遊戲檔案與翻譯快取已恢復至套用前版本。",
      timestamp: new Date().toISOString(),
    });
    renderAgentTrace();
    showToast(`已回滾快照 ${snapshotId}`, "ok");
    if (getCurrentGameDir() && AGENT_STATE.gameDir && getCurrentGameDir() === AGENT_STATE.gameDir) {
      scanGame().catch(() => {});
    }
  } catch (e) {
    showNotice(e.message, "回滾快照失敗");
  }
}
