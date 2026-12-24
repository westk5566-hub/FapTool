/* ---- Paginated Proofread Editor (Plan B: Batch Actions, Shortcuts, Live Control-Code Guard) ---- */
let EDITOR_PAGE = 1;
let EDITOR_PAGE_SIZE = 100;
let EDITOR_TOTAL_PAGES = 1;
let EDITOR_ROWS = [];
let EDITOR_SELECTED_IDX = -1;
const EDITOR_CHECKED_SRCS = new Set();

function setEditorFilter(filter, btn) {
  EDITOR_FILTER = filter;
  EDITOR_PAGE = 1;
  document.querySelectorAll("#tab-editor .seg-btn").forEach((b) => b.classList.remove("active"));
  if (btn) btn.classList.add("active");
  loadEditor(1);
}

function debouncedLoadEditor() {
  clearTimeout(_editorSearchTimer);
  _editorSearchTimer = setTimeout(() => {
    EDITOR_PAGE = 1;
    loadEditor(1);
  }, 180);
}

function setEditorPageSize(val) {
  const n = Number(val);
  EDITOR_PAGE_SIZE = Number.isFinite(n) && n >= 20 ? Math.min(500, n) : 100;
  EDITOR_PAGE = 1;
  loadEditor(1);
}

function goEditorPage(targetPage) {
  const next = Math.max(1, Math.min(EDITOR_TOTAL_PAGES, Number(targetPage) || 1));
  if (next === EDITOR_PAGE) return;
  loadEditor(next);
}

function extractControlCodesForGuard(text) {
  const raw = String(text || "");
  if (!raw) return [];
  const regex =
    /\\(?:[A-Za-z]{1,6}\[[^\]]*\]|cself\[\d+\]|cdb\[[^\]]*\]|udb\[[^\]]*\]|sdb\[[^\]]*\]|r\[[^\]]*\]|[\{\}\.\|\!\$\>\<\^])|\[(?:p|l|r|er|cm|ct|wait|font|resetfont|ruby|emb|graph|se|bgm|stopbgm)[^\]]*\]|%[A-Za-z0-9_]+%/g;
  const found = [];
  let m;
  while ((m = regex.exec(raw)) !== null) {
    found.push(m[0]);
  }
  return found;
}

function computeMissingControlCodes(src, dst) {
  const srcCodes = extractControlCodesForGuard(src);
  if (srcCodes.length === 0) return [];
  const dstCounts = new Map();
  for (const code of extractControlCodesForGuard(dst)) {
    dstCounts.set(code, (dstCounts.get(code) || 0) + 1);
  }
  const missing = [];
  for (const code of srcCodes) {
    const rem = dstCounts.get(code) || 0;
    if (rem > 0) {
      dstCounts.set(code, rem - 1);
    } else {
      missing.push(code);
    }
  }
  return missing;
}

function insertMissingControlCode(code) {
  const ta = document.getElementById("edit-dst");
  if (!ta) return;
  const start = ta.selectionStart ?? ta.value.length;
  const end = ta.selectionEnd ?? ta.value.length;
  ta.value = ta.value.slice(0, start) + code + ta.value.slice(end);
  ta.focus();
  ta.selectionStart = ta.selectionEnd = start + code.length;
  updateEditorLiveMetrics();
}

function updateEditorLiveMetrics() {
  const srcEl = document.getElementById("edit-src");
  const dstEl = document.getElementById("edit-dst");
  const metricsEl = document.getElementById("edit-live-metrics");
  const guardEl = document.getElementById("edit-code-guard");
  if (!dstEl || !metricsEl) return;

  const src = srcEl ? srcEl.value : "";
  const dst = dstEl.value || "";
  const wrapWidth = Math.max(0, Number(document.getElementById("wrap_width")?.value || 0));
  const lines = dst.split(/\r?\n/);
  const maxLineLen = lines.reduce((acc, ln) => Math.max(acc, ln.length), 0);
  const totalLen = dst.length;

  if (!src && !dst) {
    metricsEl.textContent = "0 字";
  } else if (wrapWidth > 0) {
    const over = maxLineLen > wrapWidth;
    metricsEl.innerHTML =
      `<span>共 ${totalLen} 字</span>` +
      `<span class="meta-sep">·</span>` +
      `<span class="${over ? "ed-metric-warn" : ""}">最長行 ${maxLineLen}/${wrapWidth} 字${over ? "（超寬）" : ""}</span>`;
  } else {
    metricsEl.textContent = `共 ${totalLen} 字 · 最長行 ${maxLineLen} 字`;
  }

  if (!guardEl) return;
  if (!src || !dst.trim()) {
    guardEl.style.display = "none";
    guardEl.innerHTML = "";
    return;
  }

  const missing = computeMissingControlCodes(src, dst);
  if (missing.length === 0) {
    guardEl.style.display = "none";
    guardEl.innerHTML = "";
    return;
  }

  const uniqueMissing = Array.from(new Set(missing));
  const btnsHtml = uniqueMissing
    .map(
      (code) =>
        `<button type="button" class="ed-code-insert-btn" onclick='insertMissingControlCode(${jsAttr(code)})' title="點擊插入游標處">＋ ${escapeHtml(code)}</button>`,
    )
    .join("");
  guardEl.style.display = "flex";
  guardEl.innerHTML =
    `<div>控制碼提醒：譯文缺少原文的 ${missing.length} 個控制碼，點擊可補回：</div>` +
    `<div class="ed-code-guard-tokens">${btnsHtml}</div>`;
}

function updateEditorBatchBar() {
  const bar = document.getElementById("ed-batch-bar");
  const cnt = document.getElementById("ed-batch-count");
  const selAll = document.getElementById("ed-select-all");
  const n = EDITOR_CHECKED_SRCS.size;
  if (cnt) cnt.textContent = String(n);
  if (bar) bar.style.display = n > 0 ? "flex" : "none";

  if (selAll) {
    const pageSrcs = EDITOR_ROWS.map((r) => r.src);
    const checkedOnPage = pageSrcs.filter((s) => EDITOR_CHECKED_SRCS.has(s)).length;
    selAll.checked = pageSrcs.length > 0 && checkedOnPage === pageSrcs.length;
    selAll.indeterminate = checkedOnPage > 0 && checkedOnPage < pageSrcs.length;
  }
}

function toggleEditorRowCheck(idx, checked) {
  const row = EDITOR_ROWS[idx];
  if (!row) return;
  if (checked) EDITOR_CHECKED_SRCS.add(row.src);
  else EDITOR_CHECKED_SRCS.delete(row.src);
  updateEditorBatchBar();
}

function toggleEditorSelectAll(checked) {
  for (const r of EDITOR_ROWS) {
    if (checked) EDITOR_CHECKED_SRCS.add(r.src);
    else EDITOR_CHECKED_SRCS.delete(r.src);
  }
  document.querySelectorAll("#editor-tbody .ed-row-chk").forEach((el) => {
    el.checked = Boolean(checked);
  });
  updateEditorBatchBar();
}

function clearEditorBatchSelection() {
  EDITOR_CHECKED_SRCS.clear();
  document.querySelectorAll("#editor-tbody .ed-row-chk").forEach((el) => {
    el.checked = false;
  });
  updateEditorBatchBar();
}

function getFinalSourceMeta(r) {
  if (!r) return { label: "", cls: "" };
  if (r.status === "failed") return { label: "翻譯失敗 · 可手動翻譯", cls: "src-failed" };
  if (r.status === "untranslated") return { label: "尚未翻譯 · 可手動輸入", cls: "" };
  const fs = r.final_source || "";
  if (fs === "manual" || r.model === "manual_edit") return { label: "目前採用：手動編修", cls: "src-manual" };
  if (fs === "polish") return { label: "目前採用：潤色翻譯", cls: "src-polish" };
  if (fs === "fallback") return { label: "目前採用：備援翻譯", cls: "src-fallback" };
  if (fs === "static" || r.model === "static_dict") return { label: "目前採用：內建詞典", cls: "" };
  return { label: "目前採用：主力翻譯", cls: "" };
}

function renderStageCard(stageKey, text, model, emptyLabel, isActive) {
  const boxEl = document.getElementById(`ed-stage-${stageKey}`);
  const textEl = document.getElementById(`edit-${stageKey}-text`);
  const modelEl = document.getElementById(`edit-${stageKey}-model`);
  const adoptBtn = document.getElementById(`btn-adopt-${stageKey}`);
  const cleanText = typeof text === "string" ? text : "";
  const hasContent = cleanText.trim().length > 0;

  if (boxEl) {
    boxEl.classList.toggle("is-active-stage", Boolean(isActive && hasContent));
  }
  if (modelEl) {
    modelEl.textContent = hasContent && model ? model : "";
  }
  if (textEl) {
    textEl.textContent = hasContent ? cleanText : emptyLabel;
    textEl.classList.toggle("is-empty", !hasContent);
  }
  if (adoptBtn) {
    adoptBtn.disabled = !hasContent;
  }
}

function clearEditorStageCards() {
  renderStageCard("main", "", "", "（尚無主力翻譯紀錄）", false);
  renderStageCard("polish", "", "", "（未執行潤色）", false);
  renderStageCard("fallback", "", "", "（未觸發備援）", false);
  const srcBadge = document.getElementById("edit-final-source");
  if (srcBadge) {
    srcBadge.textContent = "";
    srcBadge.className = "ed-final-source";
  }
}

function adoptStageToFinal(stageKey) {
  if (EDITOR_SELECTED_IDX < 0 || EDITOR_SELECTED_IDX >= EDITOR_ROWS.length) {
    return showToast("請先選取一筆文本", "err");
  }
  const r = EDITOR_ROWS[EDITOR_SELECTED_IDX];
  const map = {
    main: { text: r.main_translation || "", name: "主力翻譯" },
    polish: { text: r.polish_translation || "", name: "潤色翻譯" },
    fallback: { text: r.fallback_translation || "", name: "備援翻譯" },
  };
  const chosen = map[stageKey];
  if (!chosen || !chosen.text.trim()) {
    return showToast("此階段沒有可套用的譯文", "info");
  }
  const dstEl = document.getElementById("edit-dst");
  if (dstEl) {
    dstEl.value = chosen.text;
    dstEl.focus();
  }
  updateEditorLiveMetrics();
  showToast(`已將「${chosen.name}」填入最終語句（記得點擊儲存）`, "info");
}

function copySourceToFinal() {
  const srcEl = document.getElementById("edit-src");
  const dstEl = document.getElementById("edit-dst");
  if (!srcEl || !dstEl || !srcEl.value) {
    return showToast("請先選取一筆文本", "err");
  }
  dstEl.value = srcEl.value;
  dstEl.focus();
  updateEditorLiveMetrics();
  showToast("已將原文填入最終語句", "info");
}

function selectEditorRowByIndex(idx, scrollMobile = false) {
  if (idx < 0 || idx >= EDITOR_ROWS.length) return;
  const r = EDITOR_ROWS[idx];
  EDITOR_SELECTED_IDX = idx;
  SELECTED_SRC = r.src;

  const tbody = document.getElementById("editor-tbody");
  if (tbody) {
    const trs = tbody.querySelectorAll("tr");
    trs.forEach((tr, i) => tr.classList.toggle("selected", i === idx));
    const activeTr = trs[idx];
    if (activeTr && typeof activeTr.scrollIntoView === "function") {
      activeTr.scrollIntoView({ block: "nearest" });
    }
  }

  document.getElementById("edit-src").value = r.src;
  const dstEl = document.getElementById("edit-dst");
  dstEl.value = r.status === "translated" ? r.dst : "";
  dstEl.placeholder =
    r.status === "failed"
      ? "此句翻譯失敗，請直接輸入繁體中文手動翻譯後儲存..."
      : r.status === "untranslated"
        ? "此句尚未翻譯，可直接在此手動輸入譯文後儲存..."
        : "修改最終語句後點擊儲存...";

  const finalMeta = getFinalSourceMeta(r);
  const srcBadge = document.getElementById("edit-final-source");
  if (srcBadge) {
    srcBadge.textContent = finalMeta.label;
    srcBadge.className = "ed-final-source" + (finalMeta.cls ? " " + finalMeta.cls : "");
  }

  const activeStage = r.status === "translated" ? r.final_source : "";
  renderStageCard(
    "main",
    r.main_translation || "",
    r.main_model || "",
    r.status === "failed" ? "（主力翻譯失敗或未產出）" : "（尚無主力翻譯紀錄）",
    activeStage === "main",
  );
  renderStageCard(
    "polish",
    r.polish_translation || "",
    r.polish_model || "",
    "（未執行潤色）",
    activeStage === "polish",
  );
  renderStageCard(
    "fallback",
    r.fallback_translation || "",
    r.fallback_model || "",
    "（未觸發備援）",
    activeStage === "fallback",
  );

  document.getElementById("edit-meta").textContent = `#${idx + 1}/${EDITOR_ROWS.length} · ${r.category} · ${r.model || "未譯"}`;
  document.getElementById("edit-reason").textContent =
    r.fail_reason && r.status !== "translated" ? `原因：${r.fail_reason}` : "";
  updateEditorLiveMetrics();

  if (scrollMobile && window.innerWidth <= 768) {
    const card = document.getElementById("editor-detail-card");
    if (card) card.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

function navigateEditorRow(delta) {
  if (EDITOR_ROWS.length === 0) return;
  let nextIdx = EDITOR_SELECTED_IDX;
  if (nextIdx < 0) {
    nextIdx = delta >= 0 ? 0 : EDITOR_ROWS.length - 1;
  } else {
    nextIdx = Math.max(0, Math.min(EDITOR_ROWS.length - 1, nextIdx + delta));
  }
  selectEditorRowByIndex(nextIdx, false);
}

function updateEditorPaginationUi(res) {
  const matched = Number(res.matched_count || 0);
  const page = Number(res.page || 1);
  const totalPages = Math.max(1, Number(res.total_pages || 1));
  const pageSize = Number(res.page_size || EDITOR_PAGE_SIZE);
  const rowsLen = Array.isArray(res.rows) ? res.rows.length : 0;

  EDITOR_PAGE = page;
  EDITOR_TOTAL_PAGES = totalPages;

  const startIdx = matched > 0 ? (page - 1) * pageSize + 1 : 0;
  const endIdx = matched > 0 ? Math.min(matched, startIdx + rowsLen - 1) : 0;

  const infoEl = document.getElementById("ed-page-info");
  const numEl = document.getElementById("ed-page-num");
  const prevBtn = document.getElementById("btn-ed-prev");
  const nextBtn = document.getElementById("btn-ed-next");
  if (infoEl) {
    infoEl.textContent = matched > 0 ? `第 ${startIdx}–${endIdx} 筆 / 共 ${matched} 筆` : "共 0 筆";
  }
  if (numEl) {
    numEl.textContent = `${page} / ${totalPages}`;
  }
  if (prevBtn) prevBtn.disabled = page <= 1;
  if (nextBtn) nextBtn.disabled = page >= totalPages;
}

async function loadEditor(targetPage) {
  try {
    if (typeof targetPage === "number" && Number.isFinite(targetPage) && targetPage >= 1) {
      EDITOR_PAGE = Math.floor(targetPage);
    }
    const rawQ = document.getElementById("search-q").value;
    const q = encodeURIComponent(rawQ);
    const gd = encodeURIComponent(getCurrentGameDir());
    const lang = encodeURIComponent(document.getElementById("target_lang").value.trim() || "繁體中文");
    const res = await api(
      `/api/editor/search?game_dir=${gd}&target_lang=${lang}&filter=${EDITOR_FILTER}&q=${q}&page=${EDITOR_PAGE}&page_size=${EDITOR_PAGE_SIZE}`,
    );

    document.getElementById("cnt-all").textContent = res.total_count || 0;
    document.getElementById("cnt-missing").textContent = res.untranslated_count || 0;
    document.getElementById("cnt-done").textContent = res.translated_count || 0;

    EDITOR_ROWS = Array.isArray(res.rows) ? res.rows : [];
    updateEditorPaginationUi(res);

    const matchEl = document.getElementById("editor-match-info");
    if (matchEl) {
      const mc = res.matched_count !== undefined ? res.matched_count : EDITOR_ROWS.length;
      matchEl.textContent = rawQ.trim()
        ? `「${rawQ.trim()}」符合 ${mc} 筆`
        : `共 ${mc} / ${res.total_count || 0} 筆`;
    }

    LAST_SCAN_MISSING = Number(res.untranslated_count || 0);
    const tbody = document.getElementById("editor-tbody");
    tbody.innerHTML = "";

    if (EDITOR_ROWS.length === 0) {
      EDITOR_SELECTED_IDX = -1;
      tbody.innerHTML =
        '<tr><td colspan="3" style="text-align:center;color:var(--muted);padding:32px">沒有符合條件的文本</td></tr>';
      updateEditorBatchBar();
      return;
    }

    let foundSelectedIdx = -1;
    EDITOR_ROWS.forEach((r, idx) => {
      const tr = document.createElement("tr");
      const isSelected = r.src === SELECTED_SRC;
      if (isSelected) foundSelectedIdx = idx;
      tr.className = "selectable" + (isSelected ? " selected" : "");

      let statusLabel = "";
      if (r.status === "failed") {
        statusLabel = '<span class="status-txt st-failed">[失敗]</span>';
      } else if (r.status === "untranslated") {
        statusLabel = '<span class="status-txt st-untranslated">[未譯]</span>';
      } else {
        const fs = r.final_source || "";
        if (fs === "manual" || r.model === "manual_edit") {
          statusLabel = '<span class="ed-stage-tag t-manual" title="手動編修">手</span>';
        } else if (fs === "polish") {
          statusLabel = '<span class="ed-stage-tag t-polish" title="潤色翻譯">潤</span>';
        } else if (fs === "fallback") {
          statusLabel = '<span class="ed-stage-tag t-fallback" title="備援翻譯">備</span>';
        } else if (fs === "main") {
          statusLabel = '<span class="ed-stage-tag t-main" title="主力翻譯">主</span>';
        }
      }

      const dstDisplay =
        r.status === "untranslated"
          ? '<span style="color:var(--muted)">（尚未翻譯）</span>'
          : r.status === "failed"
            ? '<span style="color:#fca5a5">（翻譯失敗 — 點擊右側手動翻譯）</span>'
            : escapeHtml(r.dst);
      const isChecked = EDITOR_CHECKED_SRCS.has(r.src);

      tr.innerHTML =
        `<td class="ed-chk-col"><input type="checkbox" class="ed-row-chk" ${isChecked ? "checked" : ""} aria-label="選取此列" onclick="event.stopPropagation()" onchange="toggleEditorRowCheck(${idx}, this.checked)" /></td>` +
        `<td>${escapeHtml(r.src)}</td>` +
        `<td>${statusLabel}${dstDisplay}</td>`;
      tr.onclick = () => selectEditorRowByIndex(idx, true);
      tbody.appendChild(tr);
    });

    EDITOR_SELECTED_IDX = foundSelectedIdx;
    if (foundSelectedIdx >= 0) {
      selectEditorRowByIndex(foundSelectedIdx, false);
    }
    updateEditorBatchBar();
  } catch (e) {
    console.error(e);
  }
}

function scrollToEditorList() {
  const sec = document.getElementById("tab-editor");
  if (sec) sec.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function saveEditorRow(advanceNext = false) {
  const src = document.getElementById("edit-src").value;
  const dst = document.getElementById("edit-dst").value;
  if (!src) return showToast("請先選取一筆文本", "err");
  if (!dst.trim()) return showToast("最終語句不可為空白，請輸入譯文", "err");
  const prevIdx = EDITOR_SELECTED_IDX;
  try {
    const saved = await api("/api/editor/save", "POST", {
      game_dir: getCurrentGameDir(),
      target_lang: document.getElementById("target_lang").value.trim() || "繁體中文",
      src,
      dst,
    });
    showToast(advanceNext ? "已儲存最終語句並跳下一句" : "最終語句已儲存", "ok");
    await loadEditor(EDITOR_PAGE);
    if (advanceNext && EDITOR_ROWS.length > 0) {
      const targetIdx =
        EDITOR_SELECTED_IDX >= 0
          ? Math.min(EDITOR_ROWS.length - 1, EDITOR_SELECTED_IDX + 1)
          : Math.min(EDITOR_ROWS.length - 1, Math.max(0, prevIdx));
      selectEditorRowByIndex(targetIdx, false);
      document.getElementById("edit-dst")?.focus();
    } else if (EDITOR_SELECTED_IDX < 0 && saved) {
      // Row moved out of current filter (e.g. rescued from failed/untranslated filter)
      const reasonEl = document.getElementById("edit-reason");
      if (reasonEl) reasonEl.textContent = "";
      const srcBadge = document.getElementById("edit-final-source");
      if (srcBadge) {
        srcBadge.textContent = "目前採用：手動編修";
        srcBadge.className = "ed-final-source src-manual";
      }
      renderStageCard("main", saved.main_translation || "", saved.main_model || "", "（尚無主力翻譯紀錄）", false);
      renderStageCard("polish", saved.polish_translation || "", saved.polish_model || "", "（未執行潤色）", false);
      renderStageCard("fallback", saved.fallback_translation || "", saved.fallback_model || "", "（未觸發備援）", false);
    }
  } catch (e) {
    showNotice(e.message, "儲存失敗");
  }
}

async function aiPolishRow() {
  const src = document.getElementById("edit-src").value;
  const dst = document.getElementById("edit-dst").value;
  if (!src) return showToast("請先選取一筆文本", "err");
  const btn = document.getElementById("btn-ai-polish");
  btn.disabled = true;
  try {
    await saveConfig();
    const res = await api("/api/editor/ai_polish", "POST", {
      game_dir: getCurrentGameDir(),
      src,
      dst: dst || src,
      active_style_id: STYLE_STATE.activeId,
    });
    document.getElementById("edit-dst").value = res.polished;
    updateEditorLiveMetrics();
    showToast(`潤色完成（${res.style_name || "目前風格"}）`, "ok");
    await loadEditor(EDITOR_PAGE);
  } catch (e) {
    showNotice(e.message, "潤色失敗");
  } finally {
    btn.disabled = false;
  }
}

async function batchResetEditorRows() {
  const srcs = Array.from(EDITOR_CHECKED_SRCS);
  if (srcs.length === 0) return showToast("請先勾選項目", "err");
  const btn = document.getElementById("btn-batch-reset");
  if (btn) btn.disabled = true;
  try {
    const res = await api("/api/editor/batch_reset", "POST", {
      game_dir: getCurrentGameDir(),
      target_lang: document.getElementById("target_lang").value.trim() || "繁體中文",
      srcs,
    });
    clearEditorBatchSelection();
    showToast(`已重設 ${res.reset_count || 0} 筆為未譯`, "ok");
    await loadEditor(EDITOR_PAGE);
    if (SELECTED_SRC && srcs.includes(SELECTED_SRC)) {
      document.getElementById("edit-dst").value = "";
      updateEditorLiveMetrics();
    }
  } catch (e) {
    showNotice(e.message, "批次重設失敗");
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function batchPolishEditorRows() {
  const srcs = Array.from(EDITOR_CHECKED_SRCS);
  if (srcs.length === 0) return showToast("請先勾選項目", "err");
  if (srcs.length > 30) {
    showToast("單次批次潤色最多 30 筆，將處理前 30 筆", "info");
  }
  const rowMap = new Map(EDITOR_ROWS.map((r) => [r.src, r]));
  const items = srcs.slice(0, 30).map((s) => ({
    src: s,
    dst: rowMap.get(s)?.dst || "",
  }));

  const btn = document.getElementById("btn-batch-polish");
  const prevText = btn ? btn.textContent : "";
  if (btn) {
    btn.disabled = true;
    btn.textContent = `潤色中 (${items.length})...`;
  }
  try {
    await saveConfig();
    const res = await api("/api/editor/batch_polish", "POST", {
      game_dir: getCurrentGameDir(),
      target_lang: document.getElementById("target_lang").value.trim() || "繁體中文",
      active_style_id: STYLE_STATE.activeId,
      items,
    });
    clearEditorBatchSelection();
    const msg =
      res.failed_count > 0
        ? `批次潤色完成：成功 ${res.polished_count} 筆，失敗 ${res.failed_count} 筆`
        : `批次潤色完成：共 ${res.polished_count} 筆`;
    showToast(msg, res.failed_count > 0 ? "info" : "ok");
    await loadEditor(EDITOR_PAGE);
  } catch (e) {
    showNotice(e.message, "批次潤色失敗");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevText || "批次 AI 潤色";
    }
  }
}

/* ---- Proofread Editor Keyboard Shortcuts ---- */
document.addEventListener("keydown", (e) => {
  const editorTab = document.getElementById("tab-editor");
  if (!editorTab || !editorTab.classList.contains("active")) return;
  if (document.getElementById("modal-bg")?.classList.contains("open")) return;

  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    saveEditorRow(true);
    return;
  }
  if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
    e.preventDefault();
    navigateEditorRow(e.key === "ArrowDown" ? 1 : -1);
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "p") {
    e.preventDefault();
    aiPolishRow();
  }
});
