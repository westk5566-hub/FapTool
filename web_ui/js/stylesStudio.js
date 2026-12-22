/* ---- Translation Style Studio & Glossary ---- */
function openStyleStudioTab() {
  const promptsNav = document.querySelector('.nav-link[data-tab="prompts"]');
  switchTab("prompts", promptsNav);
  switchPromptsSubview("styles");
}

function switchPromptsSubview(view) {
  if (view === "glossary") {
    if (typeof openWorkspaceGlossaryPane === "function") {
      openWorkspaceGlossaryPane();
    }
    return;
  }
}

function updateGlossaryCount() {
  const ta = document.getElementById("glossary_raw");
  const info = document.getElementById("glossary-entry-count");
  const badge = document.getElementById("ws-glossary-count");
  if (!ta) return;
  const lines = ta.value.split(/\r?\n/).filter((l) => {
    const t = l.trim();
    return t && !t.startsWith("#") && t.includes("=");
  });
  if (info) {
    info.textContent = `${lines.length} 筆詞條 · 每行「原文=譯文」`;
  }
  if (badge) {
    badge.textContent = `(${lines.length})`;
  }
}

function syncStylesState(styles, activeId, preferredEditId) {
  STYLE_STATE.styles = Array.isArray(styles) ? styles : [];
  const validActive = STYLE_STATE.styles.find((s) => s.id === activeId) || STYLE_STATE.styles[0];
  STYLE_STATE.activeId = validActive ? validActive.id : "default";
  if (preferredEditId && STYLE_STATE.styles.some((s) => s.id === preferredEditId)) {
    STYLE_STATE.editingId = preferredEditId;
    STYLE_STATE.creating = false;
  } else if (!STYLE_STATE.creating) {
    const keepEdit = STYLE_STATE.styles.find((s) => s.id === STYLE_STATE.editingId);
    STYLE_STATE.editingId = keepEdit ? keepEdit.id : STYLE_STATE.activeId;
  }
  renderWorkspaceStyleSelector();
  renderStyleStudio();
}

function renderWorkspaceStyleSelector() {
  const sel = document.getElementById("active_style_select");
  const note = document.getElementById("workspace-style-note");
  const activeLabel = document.getElementById("style-active-label");
  const countLabel = document.getElementById("style-total-count");
  const activeStyle = getActiveStyleObj();

  if (sel) {
    sel.innerHTML = "";
    for (const st of STYLE_STATE.styles) {
      const opt = document.createElement("option");
      opt.value = st.id;
      const tag = st.builtin ? "內建" : "自訂";
      opt.textContent = st.subtitle ? `${st.name}（${tag}）— ${st.subtitle}` : `${st.name}（${tag}）`;
      sel.appendChild(opt);
    }
    if (activeStyle) sel.value = activeStyle.id;
  }
  if (note) {
    note.textContent = activeStyle
      ? (activeStyle.description || activeStyle.subtitle || "已套用此翻譯風格")
      : "";
  }
  if (activeLabel && activeStyle) {
    activeLabel.textContent = activeStyle.name;
  }
  if (countLabel) {
    countLabel.textContent = `共 ${STYLE_STATE.styles.length} 組`;
  }
}

async function onWorkspaceStyleChange(styleId) {
  if (!styleId || styleId === STYLE_STATE.activeId) return;
  await selectTranslationStyle(styleId);
}

async function selectTranslationStyle(styleId) {
  try {
    const res = await api("/api/styles/select", "POST", { id: styleId });
    syncStylesState(res.styles, res.active_style_id, STYLE_STATE.creating ? undefined : STYLE_STATE.editingId);
    const active = getActiveStyleObj();
    showToast(`已切換翻譯風格：${active ? active.name : styleId}`, "ok");
  } catch (e) {
    renderWorkspaceStyleSelector();
    showNotice(e.message, "切換風格失敗");
  }
}

function renderStyleRail() {
  const list = document.getElementById("style-rail-list");
  if (!list) return;
  list.innerHTML = "";
  for (const st of STYLE_STATE.styles) {
    const isActive = st.id === STYLE_STATE.activeId;
    const isEditing = !STYLE_STATE.creating && st.id === STYLE_STATE.editingId;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "style-item" + (isEditing ? " editing" : "");
    btn.setAttribute("data-style-id", st.id);
    btn.setAttribute("aria-pressed", isEditing ? "true" : "false");
    const metaText = isActive ? "使用中" : (st.builtin ? "內建" : "自訂");
    btn.innerHTML = `
      <div class="style-item-top">
        <span class="style-item-name">${escapeHtml(st.name)}</span>
        <span class="style-item-meta ${isActive ? "is-active" : ""}">${metaText}</span>
      </div>
      <div class="style-item-sub">${escapeHtml(st.subtitle || st.description || "自訂翻譯風格")}</div>
    `;
    btn.onclick = () => selectStyleForEdit(st.id);
    list.appendChild(btn);
  }
}

function updateStyleCharCount() {
  const el = document.getElementById("style-char-count");
  if (!el) return;
  const activeTa =
    STYLE_STATE.promptTab === "pass2"
      ? document.getElementById("style-ed-polish")
      : document.getElementById("style-ed-system");
  const len = activeTa ? activeTa.value.length : 0;
  el.textContent = `${len.toLocaleString()} 字元`;
}

function setStylePromptTab(tab) {
  STYLE_STATE.promptTab = tab === "pass2" ? "pass2" : "pass1";
  const isPass1 = STYLE_STATE.promptTab === "pass1";
  document.getElementById("btn-prompt-pass1")?.classList.toggle("active", isPass1);
  document.getElementById("btn-prompt-pass2")?.classList.toggle("active", !isPass1);
  const p1 = document.getElementById("style-pass1-wrap");
  const p2 = document.getElementById("style-pass2-wrap");
  if (p1) p1.style.display = isPass1 ? "flex" : "none";
  if (p2) p2.style.display = isPass1 ? "none" : "flex";
  updateStyleCharCount();
}

function insertStyleVariable(token) {
  const ta =
    STYLE_STATE.promptTab === "pass2"
      ? document.getElementById("style-ed-polish")
      : document.getElementById("style-ed-system");
  if (!ta) return;
  const start = ta.selectionStart ?? ta.value.length;
  const end = ta.selectionEnd ?? ta.value.length;
  ta.value = ta.value.slice(0, start) + token + ta.value.slice(end);
  ta.focus();
  ta.selectionStart = ta.selectionEnd = start + token.length;
  onStyleEditorInput();
}

function onStyleEditorInput() {
  STYLE_STATE.dirty = true;
  updateStyleCharCount();
  renderStyleEditorHeader();
}

function renderStyleEditorHeader() {
  const heading = document.getElementById("style-editor-heading");
  const statusEl = document.getElementById("style-editor-status");
  const actionsEl = document.getElementById("style-editor-actions");
  const tmplStrip = document.getElementById("style-template-strip");
  if (!heading || !statusEl || !actionsEl) return;

  if (STYLE_STATE.creating) {
    heading.textContent = "新增風格";
    statusEl.innerHTML = '<span>建立後可立即套用於翻譯與潤色</span>';
    if (tmplStrip) tmplStrip.style.display = "flex";
    actionsEl.innerHTML = `
      <button type="button" class="btn btn-sm" onclick="cancelCreateStyle()">取消</button>
      <button type="button" class="btn btn-sm" id="btn-style-create-only" onclick="saveStyleEditor(false)">僅建立</button>
      <button type="button" class="btn btn-primary btn-sm" id="btn-style-create-apply" onclick="saveStyleEditor(true)">建立並套用</button>
    `;
    return;
  }

  if (tmplStrip) tmplStrip.style.display = "none";
  const st = STYLE_STATE.styles.find((s) => s.id === STYLE_STATE.editingId) || getActiveStyleObj();
  if (!st) return;
  const isActive = st.id === STYLE_STATE.activeId;
  heading.textContent = st.name;

  const statusParts = [];
  statusParts.push(isActive ? '<span style="color:#34d399;font-weight:600">使用中</span>' : '<span>編輯中</span>');
  statusParts.push(st.builtin ? "內建（可微調或還原）" : "自訂");
  if (STYLE_STATE.dirty) {
    statusParts.push('<span class="style-dirty-flag">未儲存</span>');
  }
  statusEl.innerHTML = statusParts.join('<span class="meta-sep">·</span>');

  const activateBtn = isActive
    ? ""
    : `<button type="button" class="btn btn-ok btn-sm" id="btn-style-activate" onclick="activateSelectedStyle()">設為使用中</button>`;
  const resetOrDelBtn = st.builtin
    ? `<button type="button" class="btn btn-sm" id="btn-style-reset" onclick="resetSelectedBuiltinStyle()" data-tip="恢復出廠原始提示詞">還原內建</button>`
    : `<button type="button" class="btn btn-danger btn-sm" id="btn-style-delete" onclick="deleteSelectedStyle()">刪除</button>`;

  actionsEl.innerHTML = `
    ${activateBtn}
    <button type="button" class="btn btn-sm" id="btn-style-duplicate" onclick="duplicateSelectedStyle()">複製</button>
    ${resetOrDelBtn}
    <button type="button" class="btn btn-primary btn-sm" id="btn-style-save" onclick="saveStyleEditor(false)">儲存</button>
  `;
}

function populateStyleEditorForm(styleObj) {
  const nameEl = document.getElementById("style-ed-name");
  const subEl = document.getElementById("style-ed-subtitle");
  const descEl = document.getElementById("style-ed-desc");
  const sysEl = document.getElementById("style-ed-system");
  const polEl = document.getElementById("style-ed-polish");
  if (!nameEl || !sysEl) return;
  nameEl.value = styleObj ? (styleObj.name || "") : "";
  if (subEl) subEl.value = styleObj ? (styleObj.subtitle || "") : "";
  if (descEl) descEl.value = styleObj ? (styleObj.description || "") : "";
  sysEl.value = styleObj ? (styleObj.system_prompt || "") : "";
  if (polEl) polEl.value = styleObj ? (styleObj.polish_prompt || "") : "";
  STYLE_STATE.dirty = false;
  updateStyleCharCount();
}

function renderStyleStudio() {
  renderStyleRail();
  if (!STYLE_STATE.creating) {
    const st = STYLE_STATE.styles.find((s) => s.id === STYLE_STATE.editingId) || getActiveStyleObj();
    if (st) {
      STYLE_STATE.editingId = st.id;
      populateStyleEditorForm(st);
    }
  }
  setStylePromptTab(STYLE_STATE.promptTab);
  renderStyleEditorHeader();
}

function selectStyleForEdit(styleId) {
  if (!STYLE_STATE.creating && STYLE_STATE.editingId === styleId) return;
  const doSwitch = () => {
    STYLE_STATE.creating = false;
    STYLE_STATE.editingId = styleId;
    STYLE_STATE.dirty = false;
    renderStyleStudio();
  };
  if (STYLE_STATE.dirty) {
    showConfirm("捨棄未儲存的修改？", "目前編輯中的提示詞尚未儲存，切換風格將會捨棄這些變更，確定要切換嗎？", doSwitch);
  } else {
    doSwitch();
  }
}

function startCreateStyle(seedStyle) {
  STYLE_STATE.creating = true;
  STYLE_STATE.dirty = false;
  STYLE_STATE.promptTab = "pass1";
  renderStyleRail();
  if (seedStyle) {
    populateStyleEditorForm({
      name: `${seedStyle.name}（副本）`.slice(0, 40),
      subtitle: seedStyle.subtitle || "",
      description: seedStyle.description || "",
      system_prompt: seedStyle.system_prompt || "",
      polish_prompt: seedStyle.polish_prompt || "",
    });
  } else {
    prefillNewStyleFrom("blank", true);
  }
  setStylePromptTab("pass1");
  renderStyleEditorHeader();
  document.getElementById("style-ed-name")?.focus();
}

function prefillNewStyleFrom(kind, silent) {
  const sysEl = document.getElementById("style-ed-system");
  const polEl = document.getElementById("style-ed-polish");
  const subEl = document.getElementById("style-ed-subtitle");
  const descEl = document.getElementById("style-ed-desc");
  if (!sysEl) return;

  if (kind === "blank") {
    if (subEl && !subEl.value.trim()) subEl.value = "自訂翻譯語氣 × R18 完整保留";
    if (descEl && !descEl.value.trim()) descEl.value = "依個人喜好客製化對話語氣與詞彙尺度。";
    sysEl.value = `你是一位專業的日本成人遊戲（R18 ACG）本地化翻譯師。
請將以下日文遊戲對話與旁白忠實翻譯為自然流暢的「{target_lang}」。

【風格要求】
1. 依角色性別與當下情緒自然區分語氣：日常對話自然流暢，親密與成人場景完整忠實翻譯，不刪減、不迴避。
2. 請在此補充您偏好的語氣特色（例如：古風文雅、甜寵口語、冷峻寫實或特定稱謂習慣）。
3. 嚴格保留所有 __TAG_0__、__TAG_1__ 占位符、換行 \\n 以及 ♥、～、…… 等符號。
4. 對話引號使用中文「」，不可在譯文內使用半形雙引號 "。
5. 直接輸出嚴格合法的純 JSON 物件：{"items": [{"id": 0, "text": "譯文"}, ...]}。
{glossary_block}`;
    if (polEl) polEl.value = "";
  } else {
    const src = STYLE_STATE.styles.find((s) => s.id === kind) || STYLE_STATE.styles[0];
    if (src) {
      sysEl.value = src.system_prompt || "";
      if (polEl) polEl.value = src.polish_prompt || "";
      if (subEl && !subEl.value.trim()) subEl.value = src.subtitle || "";
      if (descEl && !descEl.value.trim()) descEl.value = src.description || "";
    }
  }
  STYLE_STATE.dirty = !silent;
  updateStyleCharCount();
  if (!silent) {
    renderStyleEditorHeader();
    showToast("已帶入範本，您可自由修改內容", "ok");
  }
}

function cancelCreateStyle() {
  STYLE_STATE.creating = false;
  STYLE_STATE.dirty = false;
  renderStyleStudio();
}

function duplicateSelectedStyle() {
  const st = STYLE_STATE.styles.find((s) => s.id === STYLE_STATE.editingId) || getActiveStyleObj();
  if (!st) return;
  startCreateStyle(st);
  showToast(`已複製「${st.name}」為新風格草稿，請修改名稱後儲存`);
}

async function activateSelectedStyle() {
  const st = STYLE_STATE.styles.find((s) => s.id === STYLE_STATE.editingId);
  if (!st) return;
  if (STYLE_STATE.dirty) {
    await saveStyleEditor(true);
    return;
  }
  await selectTranslationStyle(st.id);
}

async function saveStyleEditor(setActive) {
  const name = (document.getElementById("style-ed-name")?.value || "").trim();
  const subtitle = (document.getElementById("style-ed-subtitle")?.value || "").trim();
  const description = (document.getElementById("style-ed-desc")?.value || "").trim();
  const systemPrompt = (document.getElementById("style-ed-system")?.value || "").trim();
  const polishPrompt = (document.getElementById("style-ed-polish")?.value || "").trim();

  if (!name) {
    showToast("請先輸入風格名稱", "err");
    document.getElementById("style-ed-name")?.focus();
    return;
  }
  if (systemPrompt.length < 10) {
    showToast("主力翻譯提示詞內容過短，請輸入完整說明", "err");
    setStylePromptTab("pass1");
    document.getElementById("style-ed-system")?.focus();
    return;
  }

  try {
    const payload = {
      name,
      subtitle,
      description,
      system_prompt: systemPrompt,
      polish_prompt: polishPrompt,
      set_active: Boolean(setActive),
    };
    if (!STYLE_STATE.creating && STYLE_STATE.editingId) {
      payload.id = STYLE_STATE.editingId;
    }
    const res = await api("/api/styles/save", "POST", payload);
    STYLE_STATE.creating = false;
    STYLE_STATE.dirty = false;
    syncStylesState(res.styles, res.active_style_id, res.style?.id);
    showToast(
      setActive ? `已儲存並套用風格：${res.style?.name || name}` : `已儲存風格：${res.style?.name || name}`,
      "ok",
    );
  } catch (e) {
    showNotice(e.message, "儲存風格失敗");
  }
}

function resetSelectedBuiltinStyle() {
  const st = STYLE_STATE.styles.find((s) => s.id === STYLE_STATE.editingId);
  if (!st || !st.builtin) return;
  showConfirm(
    `還原內建「${st.name}」`,
    `確定將「${st.name}」的提示詞恢復為系統出廠原始內容？您對此風格的手動修改將會被覆蓋。`,
    async () => {
      try {
        const res = await api("/api/styles/reset_builtin", "POST", { id: st.id });
        STYLE_STATE.dirty = false;
        syncStylesState(res.styles, res.active_style_id, st.id);
        showToast(`已還原「${st.name}」出廠預設提示詞`, "ok");
      } catch (e) {
        showNotice(e.message, "還原失敗");
      }
    },
  );
}

function deleteSelectedStyle() {
  const st = STYLE_STATE.styles.find((s) => s.id === STYLE_STATE.editingId);
  if (!st || st.builtin) return;
  showConfirm(
    `刪除自訂風格「${st.name}」`,
    `確定永久刪除自訂風格「${st.name}」？若目前正在使用此風格，系統會自動切換回「預設風格」。`,
    async () => {
      try {
        const res = await api("/api/styles/delete", "POST", { id: st.id });
        STYLE_STATE.dirty = false;
        syncStylesState(res.styles, res.active_style_id, res.active_style_id);
        showToast(`已刪除風格：${st.name}`, "ok");
      } catch (e) {
        showNotice(e.message, "刪除失敗");
      }
    },
  );
}

async function autoGlossary() {
  const btn = document.getElementById("btn-auto-gloss");
  btn.disabled = true;
  try {
    const res = await api("/api/glossary/auto_generate", "POST", collectConfig());
    document.getElementById("glossary_raw").value = res.glossary;
    updateGlossaryCount();
    await saveConfig();
    showToast("已為本遊戲生成專屬術語表", "ok");
  } catch (e) { showNotice(e.message, "生成失敗"); }
  finally { btn.disabled = false; }
}

/* ---- Status Polling ---- */
