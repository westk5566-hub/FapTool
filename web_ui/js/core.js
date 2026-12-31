let MODEL_CATALOGS = null;
let PROVIDER_PRESETS = [];
let EDITOR_FILTER = "all";
let SELECTED_SRC = "";
let LAST_SCAN_MISSING = 0;
let LAST_SCAN_STATE = { loaded: false, engine: "", total: 0, cached: 0, missing: 0, failed: 0, hasBackup: false };
let LAST_TRANSLATE_RUNNING = false;
let WS_SETTINGS_PANE = "model";
let FS_CURRENT_DIR = "";
let _editorSearchTimer = null;
let _discoverTimer = null;
const CUSTOM_MODEL_SENTINEL = "__custom__";
const LAST_VALID_MODEL_VAL = { model: "", polish_model: "", fallback_model: "", agent_model: "" };
let STORED_KEY_STATE = {
  main: { configured: false, count: 0, masked: [] },
  polish: { configured: false, count: 0, masked: [] },
  fallback: { configured: false, count: 0, masked: [] },
};

const FIELDS = [
  "game_dir","api_base","api_keys_raw","model","reasoning_effort","target_lang",
  "batch_size","concurrency","wrap_width","two_pass","polish_model","polish_reasoning_effort",
  "polish_api_base","polish_api_keys_raw",
  "fallback_api_base","fallback_api_keys_raw","fallback_model",
  "agent_model","agent_reasoning_effort",
  "auto_replace_font","custom_font_path","adv_font_scale","install_qol_plugin","scan_plugins_js","auto_glossary_on_translate","auto_export_novel_pdf",
  "glossary_raw"
];

let STYLE_STATE = {
  activeId: "default",
  styles: [],
  editingId: "default",
  creating: false,
  promptTab: "pass1",
  dirty: false,
};

/* ---- Hover & Focus Floating Tooltip System ---- */
const tooltipEl = document.getElementById("ft-tooltip");
let activeTipTarget = null;

function positionTooltip(target) {
  const text = target.getAttribute("data-tip");
  if (!text) return;
  tooltipEl.textContent = text;
  tooltipEl.classList.add("visible");
  tooltipEl.setAttribute("aria-hidden", "false");

  const rect = target.getBoundingClientRect();
  const tt = tooltipEl.getBoundingClientRect();
  const pad = 10;

  let left = rect.left + (rect.width - tt.width) / 2;
  left = Math.max(pad, Math.min(window.innerWidth - tt.width - pad, left));

  let top = rect.top - tt.height - 8;
  if (top < pad) {
    top = rect.bottom + 8;
  }
  tooltipEl.style.left = Math.round(left) + "px";
  tooltipEl.style.top = Math.round(top) + "px";
}

function hideTooltip() {
  activeTipTarget = null;
  tooltipEl.classList.remove("visible");
  tooltipEl.setAttribute("aria-hidden", "true");
}

const isCoarsePointer = () => window.matchMedia && window.matchMedia("(hover: none), (pointer: coarse)").matches;

document.addEventListener("pointerover", (e) => {
  if (e.pointerType === "touch" || isCoarsePointer()) return;
  const target = e.target && e.target.closest ? e.target.closest("[data-tip]") : null;
  if (target && target !== activeTipTarget) {
    activeTipTarget = target;
    positionTooltip(target);
  }
});
document.addEventListener("pointerout", (e) => {
  if (!activeTipTarget) return;
  const related = e.relatedTarget;
  if (!related || !activeTipTarget.contains(related)) {
    hideTooltip();
  }
});
document.addEventListener("focusin", (e) => {
  if (isCoarsePointer()) return;
  const target = e.target && e.target.closest ? e.target.closest("[data-tip]") : null;
  if (target && target.matches && target.matches(":focus-visible")) {
    activeTipTarget = target;
    positionTooltip(target);
  }
});
document.addEventListener("focusout", hideTooltip);
document.addEventListener("pointerdown", hideTooltip, true);
window.addEventListener("scroll", hideTooltip, true);

/* ---- Non-blocking Toast ---- */
let toastTimer = null;
function showToast(msg, type = "info") {
  const el = document.getElementById("ft-toast");
  el.textContent = msg;
  el.className = "visible" + (type === "err" ? " toast-err" : type === "ok" ? " toast-ok" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.classList.remove("visible"); }, 2600);
}

/* ---- Helpers ---- */
function escapeHtml(s) {
  return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");
}
function jsAttr(val) {
  return JSON.stringify(val)
    .replace(/&/g, "&amp;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function getCurrentGameDir() {
  return document.getElementById("game_dir").value.trim();
}

function updateExportLinks() {
  const gd = encodeURIComponent(getCurrentGameDir());
  const q = gd ? `?game_dir=${gd}` : "";
  document.getElementById("link-export-zip").href = `/api/export_patch_zip${q}`;
  document.getElementById("link-export-json").href = `/api/export_json${q}`;
}

function getActiveStyleObj() {
  return (
    STYLE_STATE.styles.find((s) => s.id === STYLE_STATE.activeId) ||
    STYLE_STATE.styles[0] ||
    null
  );
}

function collectConfig() {
  const obj = {};
  for (const id of FIELDS) {
    const el = document.getElementById(id);
    if (!el) continue;
    if (el.type === "checkbox") {
      obj[id] = el.checked;
    } else if (el.type === "number" || el.type === "range") {
      obj[id] = Number(el.value);
    } else if (el.value === CUSTOM_MODEL_SENTINEL) {
      const inp = document.getElementById(id + "_custom_input");
      obj[id] = (inp && inp.value.trim()) || LAST_VALID_MODEL_VAL[id] || "";
    } else {
      obj[id] = el.value;
    }
  }
  const activeStyle = getActiveStyleObj();
  obj.active_style_id = activeStyle ? activeStyle.id : (STYLE_STATE.activeId || "default");
  if (activeStyle && activeStyle.system_prompt) {
    obj.r18_prompt = activeStyle.system_prompt;
  }
  return obj;
}

function updateClearDirBtn() {
  const btn = document.getElementById("btn-clear-dir");
  if (!btn) return;
  btn.classList.toggle("visible", Boolean(getCurrentGameDir()));
}

function clearGameDir() {
  document.getElementById("game_dir").value = "";
  LAST_SCAN_STATE = { loaded: false, engine: "", total: 0, cached: 0, missing: 0, failed: 0, hasBackup: false };
  LAST_SCAN_MISSING = 0;
  updateClearDirBtn();
  updateExportLinks();
  resetEditorSelection();
  document.getElementById("scan-summary").textContent = "已清除路徑 · 拖入 Game.exe 或點「掃描」選擇目錄";
  const advB = document.getElementById("adv-scan-banner");
  if (advB) {
    advB.style.display = "none";
    advB.innerHTML = "";
  }
  updateWorkflowStepper();
  saveConfig().catch(() => {});
}

function switchWorkspaceSettingsTab(pane) {
  const valid = pane === "api" || pane === "glossary" ? pane : "model";
  WS_SETTINGS_PANE = valid;
  document.querySelectorAll(".ws-settings-pane").forEach((el) => {
    el.classList.toggle("active", el.id === "ws-pane-" + valid);
  });
  document.querySelectorAll(".ws-settings-tabs .seg-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-ws-pane") === valid);
  });
  if (valid === "glossary") {
    updateGlossaryCount();
  }
}

function openWorkspaceGlossaryPane() {
  const mainNav = document.querySelector('.nav-link[data-tab="main"]');
  switchTab("main", mainNav);
  switchWorkspaceSettingsTab("glossary");
  const ta = document.getElementById("glossary_raw");
  if (ta) ta.focus();
}

function focusWorkflowStep(stepNum) {
  if (stepNum === 1) {
    const inp = document.getElementById("game_dir");
    if (!getCurrentGameDir()) {
      openDirBrowserModal();
    } else if (inp) {
      inp.focus();
      inp.select();
    }
    return;
  }
  if (stepNum === 2) {
    switchWorkspaceSettingsTab("api");
    const keyEl = document.getElementById("api_keys_raw");
    if (keyEl) keyEl.focus();
    return;
  }
  if (stepNum === 3) {
    const btn = document.getElementById("btn-start");
    if (btn) btn.focus();
    return;
  }
  if (stepNum === 4) {
    const btn = document.getElementById("btn-patch");
    if (btn) btn.focus();
  }
}

function hasMainApiReady() {
  const baseVal = (document.getElementById("api_base")?.value || "").trim();
  const typedRaw = (document.getElementById("api_keys_raw")?.value || "").trim();
  const typedCount = typedRaw.split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean).length;
  const storedCount = STORED_KEY_STATE.main?.configured ? Number(STORED_KEY_STATE.main.count || 1) : 0;
  const isOllama = /(?:localhost|127\.0\.0\.1):11434/i.test(baseVal);
  return {
    ready: typedCount > 0 || storedCount > 0 || isOllama,
    keyCount: typedCount > 0 ? typedCount : storedCount,
    isOllama,
  };
}

function updateWorkflowStepper() {
  const apiInfo = hasMainApiReady();
  const indEl = document.getElementById("ws-api-indicator");
  if (indEl) {
    indEl.textContent = apiInfo.ready ? "· 已連" : "· 未設";
    indEl.className = "ws-tab-sub " + (apiInfo.ready ? "is-ok" : "is-warn");
  }

  const s1 = document.getElementById("wf-step-1");
  const s2 = document.getElementById("wf-step-2");
  const s3 = document.getElementById("wf-step-3");
  const s4 = document.getElementById("wf-step-4");
  const m1 = document.getElementById("wf-step-1-meta");
  const m2 = document.getElementById("wf-step-2-meta");
  const m3 = document.getElementById("wf-step-3-meta");
  const m4 = document.getElementById("wf-step-4-meta");
  if (!s1 || !s2 || !s3 || !s4) return;

  const gameLoaded = Boolean(LAST_SCAN_STATE.loaded && getCurrentGameDir());
  const allTranslated = gameLoaded && LAST_SCAN_STATE.total > 0 && LAST_SCAN_STATE.missing === 0;
  const hasAnyTranslated = gameLoaded && LAST_SCAN_STATE.cached > 0;
  const patched = gameLoaded && LAST_SCAN_STATE.hasBackup && hasAnyTranslated;
  const hasArchiveBackupOnly = gameLoaded && LAST_SCAN_STATE.hasBackup && !hasAnyTranslated;

  if (m1) {
    if (gameLoaded) {
      m1.textContent = `${LAST_SCAN_STATE.engine || "RPGM"} · ${LAST_SCAN_STATE.total} 句`;
    } else if (getCurrentGameDir()) {
      m1.textContent = "待掃描";
    } else {
      m1.textContent = "尚未載入";
    }
  }
  if (m2) {
    const modelVal = document.getElementById("model")?.value || "";
    const shortModel = modelVal && modelVal !== CUSTOM_MODEL_SENTINEL ? modelVal : (LAST_VALID_MODEL_VAL.model || "");
    const twoPassOn = Boolean(document.getElementById("two_pass")?.checked);
    const polishTag = twoPassOn ? "含潤色" : "不潤色";
    if (apiInfo.ready) {
      m2.textContent = apiInfo.isOllama && apiInfo.keyCount === 0
        ? `Ollama · ${shortModel || "本機"} · ${polishTag}`
        : `${shortModel || "已就緒"} · ${apiInfo.keyCount} Key · ${polishTag}`;
    } else {
      m2.textContent = `請填 API 金鑰 · ${polishTag}`;
    }
  }
  if (m3) {
    if (LAST_TRANSLATE_RUNNING) {
      m3.textContent = "翻譯執行中...";
    } else if (allTranslated) {
      m3.textContent = `已完成 ${LAST_SCAN_STATE.cached}/${LAST_SCAN_STATE.total}`;
    } else if (hasAnyTranslated) {
      m3.textContent = `已譯 ${LAST_SCAN_STATE.cached} · 缺 ${LAST_SCAN_STATE.missing}`;
    } else if (gameLoaded) {
      m3.textContent = `待譯 ${LAST_SCAN_STATE.total} 句`;
    } else {
      m3.textContent = "待命中";
    }
  }
  if (m4) {
    if (patched) {
      m4.textContent = "已寫回並備份";
    } else if (hasAnyTranslated) {
      m4.textContent = "可寫回遊戲";
    } else if (hasArchiveBackupOnly) {
      m4.textContent = "已解包備份 · 待寫回";
    } else {
      m4.textContent = "尚未寫回";
    }
  }

  const activeStep = !gameLoaded ? 1 : !apiInfo.ready ? 2 : (!allTranslated || LAST_TRANSLATE_RUNNING) ? 3 : 4;
  const states = [
    { el: s1, done: gameLoaded, active: activeStep === 1 },
    { el: s2, done: apiInfo.ready, active: activeStep === 2 },
    { el: s3, done: allTranslated && !LAST_TRANSLATE_RUNNING, active: activeStep === 3 },
    { el: s4, done: patched, active: activeStep === 4 },
  ];
  for (const st of states) {
    st.el.classList.toggle("is-done", st.done && !st.active);
    st.el.classList.toggle("is-active", st.active);
  }
}

function populateProviderPresetSelects(presets) {
  if (Array.isArray(presets) && presets.length > 0) {
    PROVIDER_PRESETS = presets;
  }
  const selectIds = [
    { id: "main_provider_preset", emptyLabel: "快速套用廠商端點..." },
    { id: "polish_provider_preset", emptyLabel: "選擇潤色廠商端點..." },
    { id: "fallback_provider_preset", emptyLabel: "快速套用備援廠商..." },
  ];
  for (const item of selectIds) {
    const sel = document.getElementById(item.id);
    if (!sel) continue;
    sel.innerHTML = "";
    const defOpt = document.createElement("option");
    defOpt.value = "";
    defOpt.textContent = item.emptyLabel;
    sel.appendChild(defOpt);
    for (const p of PROVIDER_PRESETS) {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.label;
      sel.appendChild(opt);
    }
  }
  syncProviderPresetSelectors();
}

function matchPresetByBase(apiBase) {
  const norm = String(apiBase || "").trim().replace(/\/+$/, "").toLowerCase();
  if (!norm) return "";
  for (const p of PROVIDER_PRESETS) {
    const pNorm = String(p.api_base || "").trim().replace(/\/+$/, "").toLowerCase();
    if (norm === pNorm) return p.id;
  }
  if (norm.includes("generativelanguage.googleapis.com")) return "gemini";
  if (norm.includes("api.openai.com")) return "openai";
  if (norm.includes("anthropic.com")) return "anthropic";
  if (norm.includes("deepseek.com")) return "deepseek";
  if (norm.includes("api.x.ai")) return "xai";
  if (norm.includes("dashscope")) return "qwen";
  if (norm.includes("openrouter.ai")) return "openrouter";
  if (norm.includes(":11434")) return "ollama";
  return "";
}

function syncProviderPresetSelectors() {
  const pairs = [
    { role: "main", presetId: "main_provider_preset", baseId: "api_base", keyId: "api_keys_raw" },
    { role: "polish", presetId: "polish_provider_preset", baseId: "polish_api_base", keyId: "polish_api_keys_raw" },
    { role: "fallback", presetId: "fallback_provider_preset", baseId: "fallback_api_base", keyId: "fallback_api_keys_raw" },
  ];
  for (const pair of pairs) {
    const sel = document.getElementById(pair.presetId);
    const baseEl = document.getElementById(pair.baseId);
    const keyEl = document.getElementById(pair.keyId);
    if (!sel || !baseEl) continue;
    const matched = matchPresetByBase(baseEl.value);
    sel.value = matched;
    const preset = PROVIDER_PRESETS.find(p => p.id === matched);
    const isStored = STORED_KEY_STATE[pair.role] && STORED_KEY_STATE[pair.role].configured;
    if (preset && keyEl && pair.baseId !== "polish_api_base" && !isStored) {
      keyEl.placeholder = preset.key_placeholder;
    }
  }
}

function ensureSelectHasValue(sel, val) {
  if (!sel || !val) return;
  const exists = Array.from(sel.options).some(o => o.value === val);
  if (!exists) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = `${val}（自訂模型）`;
    const customOpt = Array.from(sel.options).find(o => o.value === CUSTOM_MODEL_SENTINEL);
    if (customOpt && customOpt.parentElement) {
      customOpt.parentElement.insertBefore(opt, customOpt);
    } else {
      sel.appendChild(opt);
    }
  }
  sel.value = val;
}

function applyProviderPreset(role, presetId) {
  if (!presetId) return;
  const preset = PROVIDER_PRESETS.find(p => p.id === presetId);
  if (!preset) return;
  if (role === "main") {
    const baseEl = document.getElementById("api_base");
    const keyEl = document.getElementById("api_keys_raw");
    const modelSel = document.getElementById("model");
    const polishSel = document.getElementById("polish_model");
    const polishBaseEl = document.getElementById("polish_api_base");
    const polishKeyEl = document.getElementById("polish_api_keys_raw");
    if (baseEl) baseEl.value = preset.api_base;
    if (keyEl) keyEl.placeholder = preset.key_placeholder;
    if (modelSel && preset.default_main_model) {
      ensureSelectHasValue(modelSel, preset.default_main_model);
      LAST_VALID_MODEL_VAL.model = preset.default_main_model;
    }
    // If Polish API is not configured independently, align polish model to the same provider preset so Pass 2 works seamlessly
    const hasIndependentPolish =
      (polishBaseEl && polishBaseEl.value.trim()) || (polishKeyEl && polishKeyEl.value.trim());
    if (!hasIndependentPolish && polishSel && preset.default_polish_model) {
      ensureSelectHasValue(polishSel, preset.default_polish_model);
      LAST_VALID_MODEL_VAL.polish_model = preset.default_polish_model;
    }
    onModelChange();
    showToast(`主力端點已套用 ${preset.label}（${preset.default_main_model}）`, "ok");
  } else if (role === "polish") {
    const baseEl = document.getElementById("polish_api_base");
    const keyEl = document.getElementById("polish_api_keys_raw");
    const polishSel = document.getElementById("polish_model");
    if (baseEl) baseEl.value = preset.api_base;
    if (keyEl) keyEl.placeholder = preset.key_placeholder;
    if (polishSel && preset.default_polish_model) {
      ensureSelectHasValue(polishSel, preset.default_polish_model);
      LAST_VALID_MODEL_VAL.polish_model = preset.default_polish_model;
    }
    updatePolishApiBadge();
    showToast(`獨立潤色端點已套用 ${preset.label}（${preset.default_polish_model}）`, "ok");
  } else if (role === "fallback") {
    const baseEl = document.getElementById("fallback_api_base");
    const keyEl = document.getElementById("fallback_api_keys_raw");
    const fbSel = document.getElementById("fallback_model");
    if (baseEl) baseEl.value = preset.api_base;
    if (keyEl) keyEl.placeholder = preset.key_placeholder;
    if (fbSel && preset.default_fallback_model) {
      ensureSelectHasValue(fbSel, preset.default_fallback_model);
      LAST_VALID_MODEL_VAL.fallback_model = preset.default_fallback_model;
    }
    updateFallbackStatusBadge();
    showToast(`備援端點已套用 ${preset.label}（${preset.default_fallback_model}）`, "ok");
  }
  saveConfig().catch(() => {});
}

function populateRoleSelect(selectId, roleCatalog, preferredVal) {
  const sel = document.getElementById(selectId);
  if (!sel || !roleCatalog) return;
  const currentVal = sel.value === CUSTOM_MODEL_SENTINEL ? LAST_VALID_MODEL_VAL[selectId] : sel.value;
  const keepVal = preferredVal !== undefined ? preferredVal : currentVal;
  sel.innerHTML = "";

  const recGroup = document.createElement("optgroup");
  recGroup.label = "推薦模型（含 1M Token 成本）";
  for (const m of roleCatalog.recommended || []) {
    const opt = document.createElement("option");
    opt.value = m.model_id;
    opt.textContent = m.label;
    recGroup.appendChild(opt);
  }
  sel.appendChild(recGroup);

  const avail = roleCatalog.available || [];
  if (avail.length > 0) {
    const avGroup = document.createElement("optgroup");
    avGroup.label = `API 即時偵測模型（共 ${avail.length} 個）`;
    for (const m of avail) {
      const opt = document.createElement("option");
      opt.value = m.model_id;
      opt.textContent = m.label;
      avGroup.appendChild(opt);
    }
    sel.appendChild(avGroup);
  }

  const popular = roleCatalog.popular || [];
  if (popular.length > 0) {
    const groups = new Map();
    for (const m of popular) {
      const gLabel = m.provider_label || "熱門 AI 模型";
      if (!groups.has(gLabel)) groups.set(gLabel, []);
      groups.get(gLabel).push(m);
    }
    for (const [gLabel, items] of groups.entries()) {
      const pg = document.createElement("optgroup");
      pg.label = `熱門模型 · ${gLabel}`;
      for (const m of items) {
        const opt = document.createElement("option");
        opt.value = m.model_id;
        opt.textContent = m.label;
        pg.appendChild(opt);
      }
      sel.appendChild(pg);
    }
  }

  const customGroup = document.createElement("optgroup");
  customGroup.label = "其他 / 手動輸入";
  const customTrigger = document.createElement("option");
  customTrigger.value = CUSTOM_MODEL_SENTINEL;
  customTrigger.textContent = "＋ 手動輸入任意模型 ID...";
  customGroup.appendChild(customTrigger);
  sel.appendChild(customGroup);

  const targetVal = (keepVal && String(keepVal).trim()) || roleCatalog.default_model;
  if (targetVal && targetVal !== CUSTOM_MODEL_SENTINEL) {
    ensureSelectHasValue(sel, targetVal);
    LAST_VALID_MODEL_VAL[selectId] = targetVal;
  }
}

function populateAgentModelSelect(roleCatalog, preferredVal) {
  const sel = document.getElementById("agent_model");
  if (!sel || !roleCatalog) return;
  const currentVal = sel.value === CUSTOM_MODEL_SENTINEL ? LAST_VALID_MODEL_VAL.agent_model : sel.value;
  const keepVal = preferredVal !== undefined ? String(preferredVal || "").trim() : String(currentVal || "").trim();
  sel.innerHTML = "";

  const autoOpt = document.createElement("option");
  autoOpt.value = "";
  autoOpt.textContent = "自動（沿用潤色／主力高推理模型）";
  sel.appendChild(autoOpt);

  const recGroup = document.createElement("optgroup");
  recGroup.label = "推薦高推理診斷模型";
  for (const m of roleCatalog.recommended || []) {
    const opt = document.createElement("option");
    opt.value = m.model_id;
    opt.textContent = m.label;
    recGroup.appendChild(opt);
  }
  sel.appendChild(recGroup);

  const avail = roleCatalog.available || [];
  if (avail.length > 0) {
    const avGroup = document.createElement("optgroup");
    avGroup.label = `API 即時偵測模型（共 ${avail.length} 個）`;
    for (const m of avail) {
      const opt = document.createElement("option");
      opt.value = m.model_id;
      opt.textContent = m.label;
      avGroup.appendChild(opt);
    }
    sel.appendChild(avGroup);
  }

  const popular = roleCatalog.popular || [];
  if (popular.length > 0) {
    const groups = new Map();
    for (const m of popular) {
      const gLabel = m.provider_label || "熱門 AI 模型";
      if (!groups.has(gLabel)) groups.set(gLabel, []);
      groups.get(gLabel).push(m);
    }
    for (const [gLabel, items] of groups.entries()) {
      const pg = document.createElement("optgroup");
      pg.label = `熱門模型 · ${gLabel}`;
      for (const m of items) {
        const opt = document.createElement("option");
        opt.value = m.model_id;
        opt.textContent = m.label;
        pg.appendChild(opt);
      }
      sel.appendChild(pg);
    }
  }

  const customGroup = document.createElement("optgroup");
  customGroup.label = "其他 / 手動輸入";
  const customTrigger = document.createElement("option");
  customTrigger.value = CUSTOM_MODEL_SENTINEL;
  customTrigger.textContent = "＋ 手動輸入任意模型 ID...";
  customGroup.appendChild(customTrigger);
  sel.appendChild(customGroup);

  if (keepVal && keepVal !== CUSTOM_MODEL_SENTINEL) {
    ensureSelectHasValue(sel, keepVal);
    LAST_VALID_MODEL_VAL.agent_model = keepVal;
  } else {
    sel.value = "";
    LAST_VALID_MODEL_VAL.agent_model = "";
  }
}

function onRoleModelSelectChange(selectId) {
  const sel = document.getElementById(selectId);
  const wrap = document.getElementById(selectId + "_custom_wrap");
  const inp = document.getElementById(selectId + "_custom_input");
  if (!sel) return;
  if (sel.value === CUSTOM_MODEL_SENTINEL) {
    if (wrap) wrap.classList.add("visible");
    if (inp) {
      inp.value = LAST_VALID_MODEL_VAL[selectId] || "";
      inp.focus();
      inp.select();
    }
    return;
  }
  if (wrap) wrap.classList.remove("visible");
  LAST_VALID_MODEL_VAL[selectId] = sel.value;
  if (selectId === "model") onModelChange();
  if (selectId === "fallback_model") updateFallbackStatusBadge();
  saveConfig()
    .then(() => {
      if (selectId === "agent_model" && typeof refreshAgentPanel === "function") {
        refreshAgentPanel(false);
      }
    })
    .catch(() => {});
}

function commitCustomModel(selectId) {
  const sel = document.getElementById(selectId);
  const wrap = document.getElementById(selectId + "_custom_wrap");
  const inp = document.getElementById(selectId + "_custom_input");
  if (!sel || !inp) return;
  const val = inp.value.trim();
  if (!val) {
    sel.value = selectId === "agent_model" ? "" : (LAST_VALID_MODEL_VAL[selectId] || "");
    if (selectId === "agent_model") LAST_VALID_MODEL_VAL.agent_model = "";
    if (wrap) wrap.classList.remove("visible");
    return;
  }
  ensureSelectHasValue(sel, val);
  LAST_VALID_MODEL_VAL[selectId] = val;
  if (wrap) wrap.classList.remove("visible");
  if (selectId === "model") onModelChange();
  if (selectId === "fallback_model") updateFallbackStatusBadge();
  saveConfig()
    .then(() => {
      if (selectId === "agent_model" && typeof refreshAgentPanel === "function") {
        refreshAgentPanel(false);
      }
    })
    .catch(() => {});
  showToast(`已套用自訂模型：${val}`, "ok");
}

function _normalizeMaskedPreview(val) {
  if (Array.isArray(val)) return val.filter(Boolean).join(", ");
  return typeof val === "string" ? val.trim() : "";
}

function syncStoredKeyMeta(cfg) {
  if (!cfg || typeof cfg !== "object") return;
  if ("api_keys_configured" in cfg) {
    STORED_KEY_STATE.main = {
      configured: Boolean(cfg.api_keys_configured),
      count: Number(cfg.api_keys_count || 0),
      masked: _normalizeMaskedPreview(cfg.api_keys_masked),
    };
  }
  if ("polish_api_keys_configured" in cfg) {
    STORED_KEY_STATE.polish = {
      configured: Boolean(cfg.polish_api_keys_configured),
      count: Number(cfg.polish_api_keys_count || 0),
      masked: _normalizeMaskedPreview(cfg.polish_api_keys_masked),
    };
  }
  if ("fallback_api_keys_configured" in cfg) {
    STORED_KEY_STATE.fallback = {
      configured: Boolean(cfg.fallback_api_keys_configured),
      count: Number(cfg.fallback_api_keys_count || 0),
      masked: _normalizeMaskedPreview(cfg.fallback_api_keys_masked),
    };
  }
  renderStoredKeyStatus("main");
  renderStoredKeyStatus("polish");
  renderStoredKeyStatus("fallback");
  updateWorkflowStepper();
}

function renderStoredKeyStatus(role) {
  const map = {
    main: {
      rowId: "main_key_status",
      inputId: "api_keys_raw",
      defaultPh: "AIzaSy...（多組換行）",
      savedPh: "已儲存（留空沿用，輸入即覆蓋）",
    },
    polish: {
      rowId: "polish_key_status",
      inputId: "polish_api_keys_raw",
      defaultPh: "留空沿用主力金鑰",
      savedPh: "已儲存（留空沿用）",
    },
    fallback: {
      rowId: "fallback_key_status",
      inputId: "fallback_api_keys_raw",
      defaultPh: "sk-...（填入即啟用）",
      savedPh: "已儲存（留空沿用）",
    },
  };
  const meta = map[role];
  if (!meta) return;
  const rowEl = document.getElementById(meta.rowId);
  const inpEl = document.getElementById(meta.inputId);
  const st = STORED_KEY_STATE[role] || { configured: false, count: 0, masked: "" };
  if (inpEl) {
    inpEl.placeholder = st.configured ? meta.savedPh : meta.defaultPh;
  }
  if (!rowEl) return;
  if (!st.configured || st.count <= 0) {
    rowEl.classList.remove("visible");
    rowEl.innerHTML = "";
    return;
  }
  const preview = typeof st.masked === "string" ? st.masked : _normalizeMaskedPreview(st.masked);
  const countSuffix = st.count > 1 ? ` · ${st.count} 組` : "";
  rowEl.classList.add("visible");
  rowEl.innerHTML = `<span class="key-status-text" title="已安全儲存 ${st.count} 組金鑰：${escapeHtml(preview)}">已存 ${escapeHtml(preview || "••••")}${countSuffix}</span><button type="button" class="btn-key-clear" onclick="clearStoredApiKeys('${role}')">清除</button>`;
}

async function clearStoredApiKeys(role) {
  const clearField =
    role === "polish"
      ? "clear_polish_api_keys"
      : role === "fallback"
        ? "clear_fallback_api_keys"
        : "clear_api_keys";
  const inputId =
    role === "polish"
      ? "polish_api_keys_raw"
      : role === "fallback"
        ? "fallback_api_keys_raw"
        : "api_keys_raw";
  const roleName = role === "polish" ? "獨立潤色" : role === "fallback" ? "備援" : "主力";
  try {
    const inp = document.getElementById(inputId);
    if (inp) inp.value = "";
    const res = await api("/api/config", "POST", { [clearField]: true });
    if (res && res.config) {
      syncStoredKeyMeta(res.config);
    } else {
      STORED_KEY_STATE[role] = { configured: false, count: 0, masked: [] };
      renderStoredKeyStatus(role);
    }
    updatePolishApiBadge();
    updateFallbackStatusBadge();
    showToast(`已清除${roleName} API 金鑰`, "ok");
  } catch (e) {
    showNotice(e.message, "清除金鑰失敗");
  }
}

function updatePolishApiBadge() {
  const badge = document.getElementById("polish-api-badge");
  const baseEl = document.getElementById("polish_api_base");
  const keyEl = document.getElementById("polish_api_keys_raw");
  if (!badge) return;
  const baseVal = baseEl ? baseEl.value.trim() : "";
  const raw = keyEl ? keyEl.value.trim() : "";
  const typedKeys = raw.split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean);
  const effectiveCount = typedKeys.length > 0 ? typedKeys.length : (STORED_KEY_STATE.polish.configured ? STORED_KEY_STATE.polish.count : 0);
  const isOllama = /(?:localhost|127\.0\.0\.1):11434/i.test(baseVal);
  if (effectiveCount > 0 || isOllama) {
    badge.textContent = isOllama && effectiveCount === 0 ? "已啟用 · 本機 Ollama" : `已啟用獨立 API (${effectiveCount} Key)`;
    badge.classList.add("active");
  } else {
    badge.textContent = "";
    badge.classList.remove("active");
  }
  syncProviderPresetSelectors();
}

function updateFallbackStatusBadge() {
  const badge = document.getElementById("fallback-status-badge");
  const baseEl = document.getElementById("fallback_api_base");
  const keyEl = document.getElementById("fallback_api_keys_raw");
  const modelEl = document.getElementById("fallback_model");
  if (!badge) return;
  const baseVal = baseEl ? baseEl.value.trim() : "";
  const raw = keyEl ? keyEl.value.trim() : "";
  const typedKeys = raw.split(/[\r\n,]+/).map(s => s.trim()).filter(Boolean);
  const effectiveCount = typedKeys.length > 0 ? typedKeys.length : (STORED_KEY_STATE.fallback.configured ? STORED_KEY_STATE.fallback.count : 0);
  const isOllama = /(?:localhost|127\.0\.0\.1):11434/i.test(baseVal);
  const model =
    (modelEl && modelEl.value !== CUSTOM_MODEL_SENTINEL && modelEl.value) ||
    LAST_VALID_MODEL_VAL.fallback_model ||
    "deepseek-chat";
  if (effectiveCount > 0) {
    badge.textContent = `已啟用 · ${model} (${effectiveCount} Key)`;
    badge.classList.add("active");
  } else if (isOllama) {
    badge.textContent = `已啟用 · ${model} (Ollama)`;
    badge.classList.add("active");
  } else {
    badge.textContent = "未設定（選填）";
    badge.classList.remove("active");
  }
}

function renderAllModelSelects(catalogs, cfgOverride, onlyRole) {
  if (!MODEL_CATALOGS) {
    MODEL_CATALOGS = catalogs;
  } else if (onlyRole) {
    MODEL_CATALOGS = {
      ...MODEL_CATALOGS,
      [onlyRole]: catalogs[onlyRole],
      provider_presets: catalogs.provider_presets || MODEL_CATALOGS.provider_presets,
    };
  } else {
    MODEL_CATALOGS = {
      ...catalogs,
      fallback:
        catalogs.fallback && (catalogs.fallback.available?.length || 0) === 0 && MODEL_CATALOGS.fallback?.available?.length
          ? MODEL_CATALOGS.fallback
          : catalogs.fallback,
    };
  }
  if (catalogs.provider_presets) {
    populateProviderPresetSelects(catalogs.provider_presets);
  }
  if (!onlyRole || onlyRole === "main") {
    populateRoleSelect("model", MODEL_CATALOGS.main, cfgOverride?.model);
  }
  if (!onlyRole || onlyRole === "main" || onlyRole === "polish") {
    populateRoleSelect("polish_model", MODEL_CATALOGS.polish, cfgOverride?.polish_model);
    populateAgentModelSelect(MODEL_CATALOGS.polish || MODEL_CATALOGS.main, cfgOverride?.agent_model);
  }
  if ((!onlyRole || onlyRole === "fallback") && MODEL_CATALOGS.fallback) {
    populateRoleSelect("fallback_model", MODEL_CATALOGS.fallback, cfgOverride?.fallback_model);
  }
  onModelChange();
  updatePolishApiBadge();
  updateFallbackStatusBadge();
}

async function discoverModels(silent = false, role = "main") {
  const btnId =
    role === "fallback" ? "btn-discover-fallback" : role === "polish" ? "btn-discover-polish" : "btn-discover-models";
  const btn = document.getElementById(btnId);
  const statusEl = document.getElementById("model-discover-status");
  const roleLabel = role === "fallback" ? "備援" : role === "polish" ? "獨立潤色" : "主力";
  if (btn) btn.disabled = true;
  if (statusEl) statusEl.textContent = `正在從${roleLabel} API 取得可用模型清單...`;
  try {
    const res = await api("/api/models/discover", "POST", {
      role,
      api_base: document.getElementById("api_base").value.trim(),
      api_keys_raw: document.getElementById("api_keys_raw").value,
      polish_api_base: document.getElementById("polish_api_base").value.trim(),
      polish_api_keys_raw: document.getElementById("polish_api_keys_raw").value,
      fallback_api_base: document.getElementById("fallback_api_base").value.trim(),
      fallback_api_keys_raw: document.getElementById("fallback_api_keys_raw").value,
    });
    renderAllModelSelects(res, undefined, role === "main" ? undefined : role);
    const cnt = res.role_discovered_count ?? res.discovered_count ?? 0;
    if (cnt > 0) {
      if (statusEl) statusEl.textContent = `已偵測 ${cnt} 個${roleLabel}可用模型（含主流熱門清單與 1M 成本）`;
      if (!silent) showToast(`已載入 ${cnt} 個${roleLabel}可用模型`, "ok");
    } else if (res.warning) {
      if (statusEl) statusEl.textContent = `${res.warning}（已顯示各大廠牌熱門與推薦清單）`;
      if (!silent) showToast(res.warning, "err");
    } else {
      if (statusEl) statusEl.textContent = "已載入主流熱門與推薦模型清單（填入有效 API 金鑰後可即時偵測）";
    }
  } catch (e) {
    if (statusEl) statusEl.textContent = `模型偵測失敗：${e.message}`;
    if (!silent) showNotice(e.message, "模型偵測失敗");
  } finally {
    if (btn) btn.disabled = false;
  }
}

function scheduleModelDiscover() {
  clearTimeout(_discoverTimer);
  syncProviderPresetSelectors();
  updateWorkflowStepper();
  const keyVal = document.getElementById("api_keys_raw").value.trim();
  const baseVal = document.getElementById("api_base").value.trim();
  const isOllama = /(?:localhost|127\.0\.0\.1):11434/i.test(baseVal);
  _discoverTimer = setTimeout(() => {
    saveConfig().catch(() => {});
    if (baseVal && (keyVal || STORED_KEY_STATE.main.configured || isOllama)) {
      discoverModels(true, "main").catch(() => {});
    }
  }, 500);
}

function applyConfig(cfg) {
  syncStoredKeyMeta(cfg);
  for (const id of FIELDS) {
    const el = document.getElementById(id);
    if (!el || cfg[id] === undefined) continue;
    // Do not wipe a key input the user just typed if a partial profile patch returns empty string
    if ((id === "api_keys_raw" || id === "polish_api_keys_raw" || id === "fallback_api_keys_raw") && cfg[id] === "") {
      continue;
    }
    if (el.type === "checkbox") el.checked = Boolean(cfg[id]);
    else el.value = cfg[id];
  }
  if (Array.isArray(cfg.prompt_styles) && cfg.prompt_styles.length > 0) {
    syncStylesState(cfg.prompt_styles, cfg.active_style_id);
  } else if (cfg.active_style_id && STYLE_STATE.styles.length > 0) {
    STYLE_STATE.activeId = cfg.active_style_id;
    renderWorkspaceStyleSelector();
    renderStyleStudio();
  }
  if (MODEL_CATALOGS) {
    renderAllModelSelects(MODEL_CATALOGS, cfg);
  }
  syncProviderPresetSelectors();
  onModelChange();
  updatePolishApiBadge();
  updateFallbackStatusBadge();
  togglePolishRow();
  syncAdvFontScaleUi(cfg.adv_font_scale !== undefined ? cfg.adv_font_scale : (document.getElementById("adv_font_scale")?.value || 100));
  updateExportLinks();
  updateClearDirBtn();
  updateGlossaryCount();
  updateWorkflowStepper();
}

function syncAdvFontScaleUi(rawVal) {
  const n = Number(rawVal);
  const clamped = Number.isFinite(n) ? Math.max(80, Math.min(160, Math.round(n))) : 100;
  const slider = document.getElementById("adv_font_scale");
  if (slider) slider.value = String(clamped);
  const badge = document.getElementById("adv_font_scale_val");
  if (badge) {
    badge.textContent = `${clamped}%`;
    badge.classList.toggle("is-scaled", clamped !== 100);
  }
  document.querySelectorAll(".adv-font-preset-btn").forEach((btn) => {
    const presetVal = Number(btn.getAttribute("data-scale") || 100);
    btn.classList.toggle("active", presetVal === clamped);
  });
}

function onAdvFontScaleInput(val, persist = false) {
  syncAdvFontScaleUi(val);
  if (persist) {
    const clamped = Number(document.getElementById("adv_font_scale")?.value || 100);
    saveConfig()
      .then(() => {
        showToast(
          clamped === 100
            ? "ADV 遠端字體大小已重設為原尺寸 100%（重新寫回生效）"
            : `ADV 遠端字體大小已設為 ${clamped}%（重新寫回生效）`,
          "ok",
        );
      })
      .catch(() => {});
  }
}

function setAdvFontScale(pct) {
  onAdvFontScaleInput(pct, true);
}

function togglePolishRow() {
  const wrap = document.getElementById("polish-model-wrap");
  const chk = document.getElementById("two_pass");
  const enabled = Boolean(chk && chk.checked);
  if (wrap) {
    wrap.classList.toggle("model-field-dim", !enabled);
    wrap.querySelectorAll("select, input").forEach((el) => {
      el.disabled = !enabled;
    });
  }
  const stateEl = document.getElementById("polish-switch-state");
  if (stateEl) {
    stateEl.textContent = enabled ? "已開啟" : "已關閉";
    stateEl.classList.toggle("is-on", enabled);
    stateEl.classList.toggle("is-off", !enabled);
  }
  const btnOn = document.getElementById("btn-polish-mode-on");
  const btnOff = document.getElementById("btn-polish-mode-off");
  if (btnOn) {
    btnOn.classList.toggle("active", enabled);
    btnOn.setAttribute("aria-checked", enabled ? "true" : "false");
  }
  if (btnOff) {
    btnOff.classList.toggle("active", !enabled);
    btnOff.setAttribute("aria-checked", !enabled ? "true" : "false");
  }
  const hintEl = document.getElementById("polish-mode-hint");
  if (hintEl) {
    hintEl.textContent = enabled
      ? "主力初翻後自動交由潤色模型精修，品質較佳"
      : "僅執行主力翻譯（跳過二次潤色，速度更快、更省 Token 費用）";
  }
  const quickBtn = document.getElementById("btn-quick-two-pass");
  const quickLbl = document.getElementById("quick-two-pass-label");
  if (quickBtn) {
    quickBtn.classList.toggle("is-on", enabled);
    quickBtn.classList.toggle("is-off", !enabled);
  }
  if (quickLbl) {
    quickLbl.textContent = enabled ? "二次潤色：開啟" : "二次潤色：關閉（僅初翻）";
  }
  updateWorkflowStepper();
}

function onTwoPassToggle(persist = true) {
  togglePolishRow();
  if (persist) {
    const enabled = Boolean(document.getElementById("two_pass")?.checked);
    saveConfig()
      .then(() => {
        showToast(enabled ? "已開啟二次潤色（初翻＋精修）" : "已關閉潤色（僅執行主力翻譯）", "ok");
      })
      .catch(() => {});
  }
}

function setTwoPassEnabled(enabled, persist = true) {
  const chk = document.getElementById("two_pass");
  if (!chk) return;
  const next = Boolean(enabled);
  if (chk.checked === next) {
    togglePolishRow();
    return;
  }
  chk.checked = next;
  onTwoPassToggle(persist);
}

function toggleQuickTwoPass() {
  const chk = document.getElementById("two_pass");
  if (!chk) return;
  setTwoPassEnabled(!chk.checked, true);
}

async function api(url, method = "GET", body = null, extraOpts = {}) {
  const opts = { method, credentials: "same-origin", headers: { "X-Requested-With": "FapTool" }, ...extraOpts };
  if (body !== null) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  if (res.status === 401 && !url.startsWith("/api/auth/")) {
    window.location.replace("/unlock?next=" + encodeURIComponent(window.location.pathname || "/"));
    throw new Error("請先輸入私密存取密碼解鎖");
  }
  const ct = (res.headers.get("content-type") || "").toLowerCase();
  const data = ct.includes("application/json")
    ? await res.json().catch(() => ({}))
    : { error: await res.text().catch(() => "伺服器回應格式異常") };
  if (!res.ok) throw new Error(data.error || `請求失敗 (HTTP ${res.status})`);
  return data;
}

function downloadExportFile(url, fallbackName) {
  (async () => {
    try {
      const res = await fetch(url, { credentials: "same-origin", headers: { "X-Requested-With": "FapTool" } });
      if (!res.ok) {
        let msg = `匯出失敗 (HTTP ${res.status})`;
        try {
          const j = await res.json();
          if (j && j.error) msg = j.error;
        } catch (_) {}
        showNotice(msg, "匯出失敗");
        return;
      }
      const disp = res.headers.get("content-disposition") || "";
      const m = disp.match(/filename="([^"]+)"/i);
      const fname = (m && m[1]) || fallbackName;
      const blob = await res.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objUrl;
      a.download = fname;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objUrl), 2000);
      showToast(`已開始下載 ${fname}`, "ok");
    } catch (e) {
      showNotice(e.message || String(e), "匯出失敗");
    }
  })();
  return false;
}

async function saveConfig() {
  updateExportLinks();
  updateClearDirBtn();
  const res = await api("/api/config", "POST", collectConfig());
  if (res && res.config) {
    syncStoredKeyMeta(res.config);
    updatePolishApiBadge();
    updateFallbackStatusBadge();
  }
}

async function saveConfigWithToast() {
  try {
    await saveConfig();
    showToast("設定已儲存", "ok");
  } catch (e) {
    showNotice(e.message, "儲存失敗");
  }
}

function onModelChange() {
  const val = document.getElementById("model").value;
  const allMain = MODEL_CATALOGS
    ? [
        ...(MODEL_CATALOGS.main.recommended || []),
        ...(MODEL_CATALOGS.main.available || []),
        ...(MODEL_CATALOGS.main.popular || []),
      ]
    : [];
  const m = allMain.find(x => x.model_id === val);
  const note = document.getElementById("model-note");
  if (note) {
    if (m) {
      const prov = m.provider_label ? `${m.provider_label} · ` : "";
      note.textContent = `${prov}建議思考：${m.recommended_reasoning} · ${m.note}`;
    } else {
      note.textContent = "";
    }
  }
  updateWorkflowStepper();
}

function switchTab(name, btn) {
  hideTooltip();
  document.querySelectorAll(".tab-panel").forEach(p => p.classList.remove("active"));
  document.querySelectorAll(".nav-link").forEach(b => b.classList.toggle("active", b.getAttribute("data-tab") === name));
  document.querySelectorAll(".mob-nav-btn").forEach(b => b.classList.toggle("active", b.getAttribute("data-tab") === name));
  const panel = document.getElementById("tab-" + name);
  if (panel) panel.classList.add("active");
  if (btn && btn.classList) btn.classList.add("active");
  if (window.innerWidth <= 768) {
    window.scrollTo({ top: 0, behavior: "instant" });
  }
}

function jumpToMissingEditor() {
  const editorNav = document.querySelector('.nav-link[data-tab="editor"]');
  const missingSeg = document.querySelector('.seg-btn[data-filter="untranslated"]');
  switchTab("editor", editorNav);
  setEditorFilter("untranslated", missingSeg);
}

/* ---- Modal ---- */
let MODAL_SESSION_ID = 0;
let MOBILE_MODAL_OPEN = false;

function showModal(title, html, actionsHtml, wide = false) {
  MODAL_SESSION_ID += 1;
  document.getElementById("modal-title").textContent = title;
  document.getElementById("modal-body").innerHTML = html;
  const modalCard = document.querySelector("#modal-bg .modal");
  if (modalCard) modalCard.classList.toggle("modal-wide", Boolean(wide));
  const actions = document.getElementById("modal-actions");
  actions.innerHTML = actionsHtml || '<button type="button" class="btn" onclick="closeModal()">關閉</button>';
  document.getElementById("modal-bg").classList.add("open");
}
function closeModal() {
  MODAL_SESSION_ID += 1;
  const wasMobileOpen = MOBILE_MODAL_OPEN;
  MOBILE_MODAL_OPEN = false;
  stopPairCountdown();
  if (typeof UPDATE_MODAL_OPEN !== "undefined") UPDATE_MODAL_OPEN = false;
  if (wasMobileOpen && typeof TUNNEL_STARTING_LOCAL !== "undefined" && TUNNEL_STARTING_LOCAL) {
    cancelQuickTunnelStart(true);
  }
  const modalCard = document.querySelector("#modal-bg .modal");
  if (modalCard) modalCard.classList.remove("modal-wide");
  document.getElementById("modal-bg").classList.remove("open");
}

/* ---- Interactive Detailed Usage Guide Modal ---- */
let GUIDE_CHAPTER_IDX = 0;

const USAGE_GUIDE_CHAPTERS = [
  {
    id: "quickstart",
    tab: "1. 快速上手",
    title: "4 步驟完成翻譯並開始遊玩",
    quickAction: null,
    render: () => `
      <p class="guide-lead">支援 <strong>RPG Maker MV／MZ</strong>、<strong>WOLF RPG</strong>、<strong>KiriKiri（.ks／.xp3）</strong>、<strong>TyranoScript</strong>、<strong>Ren'Py</strong>、<strong>Artemis</strong> 與 <strong>Unity</strong>，寫回時自動處理免轉區與繁體字型。</p>
      <div class="guide-step-list">
        <div class="guide-step">
          <div class="guide-step-num">01</div>
          <div>
            <div class="guide-step-title">載入遊戲</div>
            <div class="guide-step-desc">拖入遊戲資料夾或 <code>Game.exe</code>，或留空直接按「掃描」從各磁碟挑選遊戲。</div>
          </div>
        </div>
        <div class="guide-step">
          <div class="guide-step-num">02</div>
          <div>
            <div class="guide-step-title">設定 AI 金鑰</div>
            <div class="guide-step-desc">於右側「API 與參數」選擇廠商（Gemini / OpenAI / Claude / DeepSeek / Grok / Qwen / OpenRouter / Ollama），貼上 API Key（換行可填多組自動輪詢）。</div>
          </div>
        </div>
        <div class="guide-step">
          <div class="guide-step-num">03</div>
          <div>
            <div class="guide-step-title">試譯並開始翻譯</div>
            <div class="guide-step-desc">先點「成本預估」或「R18 試譯」確認口吻，再按「開始翻譯」（支援隨時暫停、斷點續傳）。</div>
          </div>
        </div>
        <div class="guide-step">
          <div class="guide-step-num">04</div>
          <div>
            <div class="guide-step-title">一鍵寫回遊玩</div>
            <div class="guide-step-desc">按「寫回遊戲」即自動備份原檔、套用字型與外掛；隨時可按「還原備份」恢復日文原版。</div>
          </div>
        </div>
      </div>
      <div class="guide-callout">
        <strong>遊戲獨立隔離：</strong>快取（<code>translations_cache.json</code>）與術語表皆存在各遊戲資料夾內，多款遊戲互不干擾。
      </div>
    `,
  },
  {
    id: "translate",
    tab: "2. 翻譯、潤色與校對",
    title: "風格庫、雙階段潤色、自動術語與校對編輯",
    quickAction: { label: "前往翻譯風格", run: "closeModal(); openStyleStudioTab();" },
    render: () => `
      <div class="guide-grid2">
        <div class="guide-card">
          <h4 class="guide-card-title">翻譯風格與模型</h4>
          <ul class="guide-list">
            <li><strong>預設風格</strong>：依情境與角色狀態分流，含蓄期自然直白、墮落期釋放重口詞彙。</li>
            <li><strong>輕量風格</strong>：保留完整 R18 情節與描寫，但不用粗俗髒話；也可自由新增自訂風格。</li>
            <li><strong>二次潤色開關</strong>：工作台一鍵切換「初翻＋潤色」或「單階段省費直出」，支援跨廠牌混搭與備援模型自動救回。</li>
          </ul>
        </div>
        <div class="guide-card">
          <h4 class="guide-card-title">術語固定與省 Token 過濾</h4>
          <ul class="guide-list">
            <li><strong>自動術語表</strong>：翻前自動抓取角色名與專有名詞，連沒有資料庫的文字 ADV 也會由劇本自動提取並鎖定譯名。</li>
            <li><strong>KiriKiri 代碼過濾</strong>：自動濾除 <code>[if]</code>、<code>[image]</code>、<code>[eval]</code> 等純腳本指令，大幅節省 Token 並防破圖。</li>
            <li><strong>校對編輯器</strong>：可依「未譯與失敗」篩選、查看 5 階段翻譯紀錄並單句手動修正或 AI 重潤。</li>
          </ul>
        </div>
      </div>
    `,
  },
  {
    id: "qol",
    tab: "3. 外掛、字型與小說 PDF",
    title: "安全外掛熱鍵、KiriKiri 全 CG 與 ADV 小說輸出",
    quickAction: null,
    render: () => `
      <div class="guide-grid2">
        <div class="guide-card">
          <h4 class="guide-card-title">寫回附帶功能</h4>
          <ul class="guide-list">
            <li><strong>自動字型 &amp; ADV 遠端放大</strong>：自動換繁體黑體防「口口」與亂碼；工作台可自訂 ADV 對話字體大小（手機遠端遊玩推薦 125%～140%），支援 KiriKiri、Artemis、TyranoScript 與 Ren'Py。</li>
            <li><strong>ADV 小說 PDF</strong>：支援自動整理章節、過濾日文與腳本指令，在遊戲資料夾輸出排版清晰的繁體小說 PDF。</li>
            <li><strong>匯出補丁／JSON</strong>：一鍵打包已寫回檔案，方便備份或分享。</li>
          </ul>
        </div>
        <div class="guide-card">
          <h4 class="guide-card-title">ADV 遊戲內快捷鍵（F8／F9）</h4>
          <ul class="guide-list">
            <li><span class="guide-kbd">F8</span>（KiriKiri／Artemis）：一鍵全開 CG／回想；<strong>再按一次完整還原</strong>原本進度。</li>
            <li><span class="guide-kbd">F9</span>（KiriKiri）：遊戲中即時循環切換對話字體大小（100% → 115% → 125% → 140% → 155%），免重啟配合手機遠端閱讀。</li>
          </ul>
        </div>
      </div>
      <div class="guide-card">
        <h4 class="guide-card-title">遊戲內安全外掛熱鍵（勾選「加入外掛」生效）</h4>
        <table class="guide-hotkey-table">
          <thead>
            <tr><th style="width:76px">熱鍵</th><th style="width:136px">功能</th><th>說明</th></tr>
          </thead>
          <tbody>
            <tr><td><span class="guide-kbd">Ins</span></td><td>穿牆模式</td><td>開關角色穿牆移動（MV／MZ）。</td></tr>
            <tr><td><span class="guide-kbd">F6</span></td><td>移動／戰鬥倍速</td><td>僅在<strong>人物移動</strong>與<strong>戰鬥時</strong>加速（1x~3x），任何情況下對話文字皆直接顯示。</td></tr>
            <tr><td><span class="guide-kbd">F7</span></td><td>回想房傳送</td><td>自動傳送至回想地圖安全點，再按切下一個或回原位。</td></tr>
            <tr><td><span class="guide-kbd">F8</span></td><td>安全全開 CG</td><td>MV／MZ 與 KiriKiri 皆支援，自動防卡死且再按可還原。</td></tr>
            <tr><td><span class="guide-kbd">F9</span></td><td>主角無敵</td><td>開關不扣血模式（MV／MZ）。</td></tr>
            <tr><td><span class="guide-kbd">F10</span></td><td>戰鬥秒勝</td><td>戰鬥中直接勝利並正常結算獎勵（MV／MZ）。</td></tr>
            <tr><td><span class="guide-kbd">F11</span></td><td>滿血加錢</td><td>全隊滿狀態並補充金幣（MV／MZ）。</td></tr>
          </tbody>
        </table>
      </div>
    `,
  },
  {
    id: "remote",
    tab: "4. 手機與遠端遊玩",
    title: "全引擎遠端遊玩、一鍵外網與自動收尾",
    quickAction: { label: "開啟遠端連線", run: "closeModal(); openMobileConnectModal();" },
    render: () => `
      <div class="guide-grid2">
        <div class="guide-card">
          <h4 class="guide-card-title">連線與安全白名單</h4>
          <ul class="guide-list">
            <li><strong>區網直連</strong>：同 Wi-Fi 下掃碼零延遲連線。</li>
            <li><strong>一鍵外網 HTTPS</strong>：點右上角「遠端連線」自動建立 Cloudflare 加密網址，出門用 5G 也能玩。</li>
            <li><strong>裝置鎖定</strong>：配對後 365 天免重複驗證，可在書庫隨時踢除裝置。</li>
          </ul>
        </div>
        <div class="guide-card">
          <h4 class="guide-card-title">全引擎串流與存檔同步</h4>
          <ul class="guide-list">
            <li><strong>MV／MZ／網頁引擎</strong>：電腦零畫面背景伺服，存檔自動雙向同步主機。</li>
            <li><strong>KiriKiri／WOLF 等桌面遊戲</strong>：主機免轉區啟動並等比滿版即時串流至手機（單指左鍵、雙指右鍵、左上角 Q 選單）。</li>
            <li><strong>自動關閉主機遊戲</strong>：關閉手機頁面 15 秒未重連（或斷線逾時）會自動關閉串流啟動的主機遊戲，杜絕下次防雙開重啟失敗。</li>
          </ul>
        </div>
      </div>
    `,
  },
  {
    id: "update",
    tab: "5. 更新與排錯",
    title: "隨身資料隔離、雙軌更新與常見問題",
    quickAction: { label: "開啟更新中心", run: "closeModal(); openUpdateModal();" },
    render: () => `
      <div class="guide-grid2">
        <div class="guide-card">
          <h4 class="guide-card-title">隨身版與自動更新</h4>
          <ul class="guide-list">
            <li>所有設定、金鑰與書庫皆存在 <code>./data/</code>，整個資料夾可直接備份搬移。</li>
            <li>於右上角「更新」填入私人 GitHub 倉庫與唯讀 Token，即可 3 秒核心熱更新（保留 <code>./data/</code>）。</li>
            <li>右鍵右下角系統匣圖示可開啟「開機背景待命」，讓手機隨時可連。</li>
          </ul>
        </div>
        <div class="guide-card">
          <h4 class="guide-card-title">AI 修復與常見問題速解</h4>
          <ul class="guide-list">
            <li><strong>本機 AI 修復</strong>：遊戲跳出腳本報錯（如 <code>:end</code> 標籤未閉合）或仍有選單／外掛日文漏翻時，可直接在報錯橫幅點「AI 診斷與修復」或切至上方「AI 修復」分頁，預覽差異後安全備份套用並支援一鍵回滾。</li>
            <li><strong>翻譯常遇到 429 限速</strong>：在 API 金鑰欄換行多貼幾組 Key，或把併發調低至 5–8。</li>
            <li><strong>中文字缺字變口口</strong>：勾選「自動字型」後重新按一次「寫回遊戲」。</li>
            <li><strong>串流畫面異常或想重開</strong>：點手機左上角 <strong>Q → 重啟主機遊戲</strong> 即可乾淨重啟。</li>
          </ul>
        </div>
      </div>
    `,
  },
];

function openUsageGuideModal(chapterIdx = 0) {
  const safeIdx = Math.max(0, Math.min(USAGE_GUIDE_CHAPTERS.length - 1, Number(chapterIdx) || 0));
  GUIDE_CHAPTER_IDX = safeIdx;
  const ch = USAGE_GUIDE_CHAPTERS[safeIdx];
  const ver = (typeof UPDATE_STATE !== "undefined" && UPDATE_STATE && UPDATE_STATE.current_version)
    ? `v${UPDATE_STATE.current_version}`
    : "v3.0.19";

  const navHtml = USAGE_GUIDE_CHAPTERS.map((c, idx) => `
    <button type="button" class="guide-tab ${idx === safeIdx ? "active" : ""}" data-guide-idx="${idx}" onclick="openUsageGuideModal(${idx})">${escapeHtml(c.tab)}</button>
  `).join("");

  const bodyHtml = `
    <div class="guide-nav" role="tablist" aria-label="使用教學章節">${navHtml}</div>
    <div class="guide-body-wrap">
      <div style="font-size:15px;font-weight:600;color:var(--text)">${escapeHtml(ch.title)}</div>
      ${ch.render()}
    </div>
  `;

  const quickBtnHtml = ch.quickAction
    ? `<button type="button" class="btn btn-sm btn-guide" onclick="${ch.quickAction.run}">${escapeHtml(ch.quickAction.label)}</button>`
    : "";
  const prevDisabled = safeIdx === 0 ? "disabled" : "";
  const nextBtnHtml = safeIdx < USAGE_GUIDE_CHAPTERS.length - 1
    ? `<button type="button" class="btn btn-primary btn-sm" onclick="openUsageGuideModal(${safeIdx + 1})">下一章 →</button>`
    : `<button type="button" class="btn btn-primary btn-sm" onclick="closeModal()">完成閱讀</button>`;

  const actionsHtml = `
    <div class="guide-footer-bar">
      <div class="row" style="gap:8px">
        <span class="meta-line">第 ${safeIdx + 1} / ${USAGE_GUIDE_CHAPTERS.length} 章</span>
        ${quickBtnHtml}
      </div>
      <div class="row" style="gap:8px">
        <button type="button" class="btn btn-sm" ${prevDisabled} onclick="openUsageGuideModal(${safeIdx - 1})">← 上一章</button>
        ${nextBtnHtml}
        <button type="button" class="btn btn-sm" onclick="closeModal()">關閉</button>
      </div>
    </div>
  `;

  showModal(`FapTool 使用教學（${ver}）`, bodyHtml, actionsHtml, true);
  const modalBody = document.getElementById("modal-body");
  if (modalBody) modalBody.scrollTop = 0;
}
function showNotice(msg, title = "提示") {
  showModal(title, `<p style="margin:0;white-space:pre-wrap">${escapeHtml(msg)}</p>`);
}
let _pendingConfirm = null;
function _runConfirm() {
  const fn = _pendingConfirm;
  _pendingConfirm = null;
  closeModal();
  if (fn) fn();
}
function showConfirm(title, msg, onConfirm) {
  _pendingConfirm = onConfirm;
  showModal(
    title,
    `<p style="margin:0">${escapeHtml(msg)}</p>`,
    '<button type="button" class="btn" onclick="closeModal()">取消</button><button type="button" class="btn btn-primary" onclick="_runConfirm()">確定</button>'
  );
}

