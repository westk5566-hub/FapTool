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
const LAST_VALID_MODEL_VAL = { model: "", polish_model: "", fallback_model: "" };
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
  "auto_replace_font","custom_font_path","install_qol_plugin","scan_plugins_js","auto_glossary_on_translate","auto_export_novel_pdf",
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
    } else if (el.type === "number") {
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
  saveConfig().catch(() => {});
}

function commitCustomModel(selectId) {
  const sel = document.getElementById(selectId);
  const wrap = document.getElementById(selectId + "_custom_wrap");
  const inp = document.getElementById(selectId + "_custom_input");
  if (!sel || !inp) return;
  const val = inp.value.trim();
  if (!val) {
    if (LAST_VALID_MODEL_VAL[selectId]) sel.value = LAST_VALID_MODEL_VAL[selectId];
    if (wrap) wrap.classList.remove("visible");
    return;
  }
  ensureSelectHasValue(sel, val);
  LAST_VALID_MODEL_VAL[selectId] = val;
  if (wrap) wrap.classList.remove("visible");
  if (selectId === "model") onModelChange();
  if (selectId === "fallback_model") updateFallbackStatusBadge();
  saveConfig().catch(() => {});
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
  updateExportLinks();
  updateClearDirBtn();
  updateGlossaryCount();
  updateWorkflowStepper();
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
    title: "5 步驟完成第一款 RPG Maker / WOLF RPG / ADV 遊戲翻譯",
    quickAction: null,
    render: () => `
      <p class="guide-lead">FapTool 支援 <strong>RPG Maker MV</strong>（<code>www/data/System.json</code>）、<strong>RPG Maker MZ</strong>（<code>data/System.json</code>）、<strong>WOLF RPG Editor（ウディタ）</strong>（<code>Data/BasicData</code> 與 <code>MapData/*.mps</code>）以及 <strong>ADV 拔作引擎</strong>（<code>KiriKiri .ks / .xp3</code>、<code>TyranoScript</code>、<code>Ren'Py .rpy</code>、<code>Artemis .ast</code>），商業日文作寫回時還會自動解除區碼限制並生成免轉區啟動檔。</p>
      <div class="guide-step-list">
        <div class="guide-step">
          <div class="guide-step-num">01</div>
          <div>
            <div class="guide-step-title">啟動工具（Windows 免安裝隨身版）</div>
            <div class="guide-step-desc">解壓縮隨身版 ZIP 後雙擊 <code>FapTool.exe</code>，背景伺服器會靜默啟動並常駐右下角系統匣，同時開啟獨立操作視窗。關閉視窗後服務仍在背景運行，隨時可從系統匣雙擊叫回或讓手機連線。</div>
          </div>
        </div>
        <div class="guide-step">
          <div class="guide-step-num">02</div>
          <div>
            <div class="guide-step-title">選擇並掃描遊戲資料夾</div>
            <div class="guide-step-desc">在工作台最上方貼上遊戲資料夾路徑並按「掃描」；若<strong>路徑留空直接按「掃描」</strong>，會開啟跨磁碟搜尋視窗（支援 C:\\、D:\\、E:\\ 快速切換並自動辨識 MV／MZ 與嵌套解壓資料夾）。</div>
          </div>
        </div>
        <div class="guide-step">
          <div class="guide-step-num">03</div>
          <div>
            <div class="guide-step-title">選擇 AI 廠商與模型（開放支援各大熱門 AI）</div>
            <div class="guide-step-desc">在右側「主力 API 連線」可一鍵套用 <strong>Google Gemini、OpenAI、Anthropic Claude、DeepSeek、xAI Grok、Alibaba Qwen、OpenRouter 或本機 Ollama</strong> 端點並填入 API Key（支援多組換行輪詢），系統會自動偵測模型並標示 1M Token 成本。主力、潤色（支援獨立潤色 API 跨廠牌混搭）與備援皆開放全部熱門模型與手動自訂模型 ID。</div>
          </div>
        </div>
        <div class="guide-step">
          <div class="guide-step-num">04</div>
          <div>
            <div class="guide-step-title">挑選翻譯風格，先按「R18 試譯」確認口吻</div>
            <div class="guide-step-desc">在工作台「模型配置 → 翻譯風格」可立即切換 <strong>預設風格</strong>（重口雙狀態分流）或 <strong>輕量風格</strong>（柔情直譯 R18，無髒話）。建議正式開翻前先按「成本預估」與「R18 試譯」（抽取最長 3 句預覽，不寫入快取）。</div>
          </div>
        </div>
        <div class="guide-step">
          <div class="guide-step-num">05</div>
          <div>
            <div class="guide-step-title">開始翻譯並一鍵「寫回遊戲」</div>
            <div class="guide-step-desc">點擊「開始翻譯」，過程可隨時「暫停」（已完成批次會即時存入本遊戲專屬快取）。翻完後按「寫回遊戲」即自動備份原檔（<code>data_backup</code>）、替換繁體字型與安裝安全版外掛，立即開玩！</div>
          </div>
        </div>
      </div>
      <div class="guide-callout">
        <strong>多遊戲完全隔離提示：</strong>每款遊戲的翻譯快取（<code>translations_cache.json</code>）與術語表皆獨立存在各遊戲資料夾內，切換遊戲時不會互相覆蓋或污染。
      </div>
    `,
  },
  {
    id: "styles",
    tab: "2. 翻譯與風格庫",
    title: "雙階段翻譯管線、風格切換與自訂提示詞",
    quickAction: { label: "前往翻譯風格庫", run: "closeModal(); openStyleStudioTab();" },
    render: () => `
      <div class="guide-grid2">
        <div class="guide-card">
          <h4 class="guide-card-title">內建兩組 R18 翻譯風格</h4>
          <ul class="guide-list">
            <li><strong>預設風格（雙狀態直白 × 墮落重口）</strong>：會先自動判斷日常／H 情境、男女角色與角色當下狀態——含蓄期直白色氣不飆髒話，墮落崩壞期則徹底釋放重口詞彙與濕黏狀聲詞。</li>
            <li><strong>輕量風格（柔情自然 × 忠實直譯 R18）</strong>：口味較淡，<strong>完整保留所有 R18 情節與身體描寫絕不刪減</strong>，但避免三字經髒話與極端辱罵詞，適合純愛、戀愛劇情或偏好清爽口吻的玩家。</li>
          </ul>
        </div>
        <div class="guide-card">
          <h4 class="guide-card-title">自訂擴充與全流程同步生效</h4>
          <ul class="guide-list">
            <li>前往 <strong>「術語與風格 → 翻譯風格庫」</strong> 可無限新增、複製、編輯或刪除自訂風格（內建風格亦可微調或隨時一鍵「還原內建」）。</li>
            <li>可分別編輯 <strong>Pass 1 主力翻譯提示詞</strong> 與選填的 <strong>Pass 2 二次潤色提示詞</strong>；若 Pass 2 留空，系統會自動對齊您設定的 Pass 1 風格，絕不會被覆蓋回其他口吻。</li>
            <li>系統自動補齊 <code>{target_lang}</code>、控制碼 <code>__TAG_i__</code> 與 JSON 批次輸出格式保護，任何自訂提示詞都能穩定生效。</li>
          </ul>
        </div>
      </div>
      <div class="guide-card">
        <h4 class="guide-card-title">模型、參數與防汙染守衛建議</h4>
        <ul class="guide-list">
          <li><strong>二次潤色（Two-Pass）</strong>：預設開啟。Pass 1 先完成全劇翻譯（UI 短字自動雙倍批次加速），Pass 2 再交給潤色模型精修；也可展開「獨立潤色 API」跨廠牌混搭（例如 Gemini / DeepSeek 初翻 + Claude / GPT 潤色）。</li>
          <li><strong>多廠牌備援模型（選填）</strong>：在「模型配置 → 備援模型」填入備援端點與 API Key（預設 <code>deepseek-chat</code>，亦可選擇 Grok / OpenAI / Claude / Gemini / Qwen / OpenRouter / Ollama）即自動啟用；只要主力模型發生錯誤、逾時、拒答或遭防汙染攔截，系統會自動轉由備援模型補譯，並再送交潤色模型完成潤色。</li>
          <li><strong>每批句數 &amp; 併發數</strong>：一般建議每批 <code>20</code> 句、併發 <code>10–15</code>；若您輸入多組 API Key，輪詢加速效果最明顯；若頻繁遇 429 限速可將併發調降至 <code>5–8</code>。</li>
          <li><strong>防汙染品質守衛 &amp; 補譯缺漏</strong>：自動攔截 AI 拒答句、Prompt 外洩、控制碼遺失與殘留日文假名，被攔截句會標記為失敗且絕不寫入遊戲，完成後點擊紅色 <strong>「補譯缺漏」</strong> 即可一鍵重翻所有缺漏句。</li>
        </ul>
      </div>
    `,
  },
  {
    id: "editor",
    tab: "3. 校對與術語表",
    title: "專有名詞術語表與雙欄校對編輯",
    quickAction: { label: "前往校對編輯", run: "closeModal(); switchTab('editor', document.querySelector('.nav-link[data-tab=editor]')); loadEditor();" },
    render: () => `
      <div class="guide-grid2">
        <div class="guide-card">
          <h4 class="guide-card-title">遊戲專屬術語表（人名／技能統一）</h4>
          <ul class="guide-list">
            <li>在 <strong>「術語與風格 → 遊戲術語表」</strong> 管理目前遊戲的專有名詞，格式為每行一筆 <code>原文=譯文</code>（<code>#</code> 開頭為註解）。</li>
            <li>點擊 <strong>「AI 生成術語」</strong>（或在工作台開啟「自動術語」），系統會自動提取資料庫中的角色名、職業、道具與地名並生成對照表。</li>
            <li>術語表獨立儲存於每款遊戲資料夾內，切換其他遊戲時會自動載入對應作品的詞條。</li>
          </ul>
        </div>
        <div class="guide-card">
          <h4 class="guide-card-title">雙欄校對編輯器操作</h4>
          <ul class="guide-list">
            <li>上方可依 <strong>「全部」／「未譯與失敗」／「已翻譯」</strong> 快速篩選，搜尋框支援同時比對原文與譯文（自動忽略控制碼與全半形差異）。</li>
            <li>點選任一句子後，右側會顯示失敗或遭防汙染攔截的具體原因，可直接手動修訂並按「儲存譯文」。</li>
            <li>點擊 <strong>「AI 潤色」</strong> 會依您目前啟用的翻譯風格單句重寫並通過品質驗證後自動存檔。</li>
          </ul>
        </div>
      </div>
      <div class="guide-callout">
        <strong>修改完譯文別忘了寫回：</strong>在「校對編輯」修改或單句 AI 潤色後的內容會立即存進快取，回到「工作台」再按一次 <strong>「寫回遊戲」</strong> 即可更新遊戲本體檔案。
      </div>
    `,
  },
  {
    id: "patch",
    tab: "4. 寫回、字型與外掛",
    title: "安全寫回、繁體字型與 7 項 QoL 快捷熱鍵",
    quickAction: null,
    render: () => `
      <div class="guide-card">
        <h4 class="guide-card-title">寫回選項與非破壞式保護</h4>
        <ul class="guide-list">
          <li><strong>自動備份與還原</strong>：首次寫回會自動建立 <code>data_backup/</code>；隨時點擊「還原備份」即可完整復原原始日文檔案、原字型與 <code>plugins.js</code>。</li>
          <li><strong>自動字型（預設開啟）</strong>：自動套用繁體思源黑體解決缺字變「口口」的問題，亦可展開「自訂字型路徑」指定本機 <code>.ttf / .otf</code>。</li>
          <li><strong>選單插件（預設開啟）</strong>：以唯讀方式提取第三方插件內的日文選單文字，透過執行期攔截外掛動態替換顯示，<strong>絕不修改原插件程式碼</strong>，避免遊戲崩潰。</li>
          <li><strong>匯出補丁 / 匯出 JSON</strong>：一鍵打包已寫回的 <code>data/</code>、字型與外掛成補丁 ZIP（自動帶入 RJ 編號檔名），方便留存或分享。</li>
        </ul>
      </div>
      <div class="guide-card">
        <h4 class="guide-card-title">內建安全版外掛熱鍵速查表（勾選「加入外掛」即生效，遠端遊玩同步支援）</h4>
        <table class="guide-hotkey-table">
          <thead>
            <tr><th style="width:92px">熱鍵</th><th style="width:150px">功能名稱</th><th>說明</th></tr>
          </thead>
          <tbody>
            <tr><td><span class="guide-kbd">Ins</span></td><td>穿牆模式</td><td>開啟／關閉角色穿牆通行，快速跳過繁瑣迷宮障礙。</td></tr>
            <tr><td><span class="guide-kbd">F6</span></td><td>倍速與瞬顯</td><td>切換移動加速與對話文字瞬間顯示，大幅節省跑圖時間。</td></tr>
            <tr><td><span class="guide-kbd">F7</span></td><td>智慧回想房傳送</td><td>自動偵測回想地圖與安全室內落點避免卡牆；再按可切換下一個回想房或返回原位。</td></tr>
            <tr><td><span class="guide-kbd">F8</span></td><td>安全全開 CG／回想</td><td>解鎖回想與 CG 開關，並<strong>自動排除自動／並列事件開關</strong>防止卡死無限動畫；再按可還原。</td></tr>
            <tr><td><span class="guide-kbd">F9</span></td><td>無敵模式</td><td>戰鬥與探索中不受傷害，安心體驗劇情。</td></tr>
            <tr><td><span class="guide-kbd">F10</span></td><td>戰鬥一鍵秒勝</td><td>戰鬥中按下立即判定勝利並取得正常戰利品與經驗值。</td></tr>
            <tr><td><span class="guide-kbd">F11</span></td><td>滿血滿魔加錢</td><td>立即回復全隊 HP／MP 並補充大量金幣。</td></tr>
          </tbody>
        </table>
      </div>
    `,
  },
  {
    id: "remote",
    tab: "5. 遠端連線遊玩",
    title: "電腦零畫面背景串流、外網 HTTPS 與跨裝置存檔同步",
    quickAction: { label: "開啟遠端連線設定", run: "closeModal(); openMobileConnectModal();" },
    render: () => `
      <p class="guide-lead">無需安裝遠端桌面或暴露主機螢幕——FapTool 以背景伺服將 MV／MZ 遊戲直接串流至手機或另一台電腦的瀏覽器，<strong>電腦主機全程不顯示遊戲視窗</strong>，且存檔即時雙向同步。</p>
      <div class="guide-grid2">
        <div class="guide-card">
          <h4 class="guide-card-title">方案 B：一鍵外網 HTTPS（推薦，出門也能連）</h4>
          <ul class="guide-list">
            <li>點擊右上角 <strong>「遠端連線」</strong>（或書庫的「一鍵開外網」），按下「一鍵開啟外網 HTTPS 通道」，免開終端機自動建立 Cloudflare 加密網址。</li>
            <li>啟動時會<strong>自動強制開啟「裝置白名單鎖定」</strong>並產生限時 5 分鐘的一次性配對 QR Code 與 6 位數配對碼，防陌生人連線。</li>
            <li>也支援進階填入您自己的固定外網網址（如 Tailscale Serve 或自有網域）。</li>
          </ul>
        </div>
        <div class="guide-card">
          <h4 class="guide-card-title">方案 A：家中同 Wi-Fi 區網直連</h4>
          <ul class="guide-list">
            <li>手機與電腦連同一個 Wi-Fi 時可選方案 A，零延遲直連電腦區網 IP，亦提供 <code>mkcert</code> 本機 HTTPS 憑證指令參考。</li>
            <li><strong>手機遊玩</strong>：掃描一次性配對 QR 即完成授權，建議「加入主畫面」享全螢幕 PWA、虛擬方向鍵與單鍵 Q 外掛選單。</li>
            <li><strong>另一台電腦遊玩</strong>：輸入 6 位數配對碼即可信任該電腦，支援完整鍵盤操作與雙欄遠端書庫（按 <code>/</code> 快速搜尋）。</li>
          </ul>
        </div>
      </div>
      <div class="guide-card">
        <h4 class="guide-card-title">已驗證裝置白名單與雙向存檔安全</h4>
        <ul class="guide-list">
          <li><strong>驗證一次，365 天免重複驗證</strong>：配對成功後會核發獨立 <code>HttpOnly</code> 加密憑證，伺服器僅存雜湊值。您隨時可在 <strong>「遊戲書庫 → 已驗證的裝置」</strong> 改名、單台踢除或一鍵移除其他全部裝置。</li>
          <li><strong>MV／MZ 雙向存檔自動同步</strong>：遊玩啟動時自動載入主機硬碟最新存檔，遊戲內存檔時即時原子寫回主機 <code>save/</code> 目錄，並帶主機隔離 ID 與衝突版本保護，避免多裝置誤覆蓋。</li>
        </ul>
      </div>
    `,
  },
  {
    id: "portable",
    tab: "6. 隨身版、更新與排錯",
    title: "免安裝資料隔離、私人雙軌自動更新與常見 Q&A",
    quickAction: { label: "開啟私人更新中心", run: "closeModal(); openUpdateModal();" },
    render: () => `
      <div class="guide-grid2">
        <div class="guide-card">
          <h4 class="guide-card-title">私人 GitHub 雙軌自動更新設定</h4>
          <ul class="guide-list">
            <li><strong>步驟 1</strong>：在 GitHub 建立 Fine-grained Token，僅授權您的私人 FapTool 倉庫與 <code>Contents: Read-only</code> 唯讀權限。</li>
            <li><strong>步驟 2</strong>：點擊右上角 <strong>「檢查更新」</strong>，填入 <code>帳號/倉庫名</code> 與 Token 儲存（僅存在本機 <code>./data/config.json</code>，絕不外洩）。</li>
            <li><strong>步驟 3</strong>：偵測到新版時會先跳出通知由您決定是否更新——平日改功能走<strong>軌道 1（約 2 MB 核心熱更新，3 秒自動重啟）</strong>；升級執行環境時自動走<strong>軌道 2（完整隨身版更新並完整保留 <code>./data/</code>）</strong>。</li>
          </ul>
        </div>
        <div class="guide-card">
          <h4 class="guide-card-title">系統匣與資料儲存位置</h4>
          <ul class="guide-list">
            <li>所有設定、金鑰、書庫清單與裝置白名單皆存放在隨身版資料夾內的 <code>./data/</code>，整個資料夾可直接備份或搬到別台電腦。</li>
            <li>右鍵點擊 Windows 右下角 FapTool 系統匣圖示，可勾選 <strong>「開機自動背景啟動」</strong>，電腦開機即靜默待命讓手機隨時連線。</li>
          </ul>
        </div>
      </div>
      <div class="guide-card">
        <h4 class="guide-card-title">常見問題快速排錯</h4>
        <ul class="guide-list">
          <li><strong>首次雙擊 FapTool.exe 出現 Windows SmartScreen 藍框？</strong>：因為個人編譯執行檔未購買商業簽章，點擊「其他資訊 → 仍要執行」即可正常啟動。</li>
          <li><strong>翻譯時遇到大量重試或速度變慢？</strong>：通常是單組 Gemini API Key 觸發每分鐘限速（HTTP 429），建議在「API 金鑰」換行多加幾組 Key，或把「併發數」調低至 5–8。</li>
          <li><strong>遊戲內中文字變「口口」或換行跑出對話框？</strong>：確認「自動字型」已勾選並重新按「寫回遊戲」；若對話框過寬，將「單行字數」調整為 <code>20–24</code> 後重新寫回即可。</li>
          <li><strong>遠端手機無法連線或顯示未授權？</strong>：請確認電腦端 FapTool 仍在系統匣執行，若開啟外網通道則重新點擊「遠端連線」掃描最新的 5 分鐘單次配對 QR Code。</li>
        </ul>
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
    : "v2.10.13";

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

