/**
 * Bidirectional PC <-> Phone Save File Auto-Sync for RPG Maker MV (.rpgsave) & MZ (.rmmzsave).
 * Reads and atomically writes directly to the PC game's `save/` folder so PC and Phone
 * share the exact same save slots seamlessly without opening the game on PC.
 */

import fs from 'node:fs';
import path from 'node:path';
import { findWebRoot } from './library';
import { detectRpgmEngine } from './rpgmParser';

const SAFE_SLOT_RE = /^[a-zA-Z0-9_-]{1,48}$/;
export const MAX_SAVE_PAYLOAD_BYTES = 4 * 1024 * 1024; // 4 MB safety cap per save slot

export function isValidSavePayload(data: unknown): data is string {
  if (typeof data !== 'string') return false;
  const trimmed = data.trim();
  if (!trimmed || trimmed === 'undefined') return false;
  return true;
}

export interface SaveSlotMeta {
  slot: string;
  fileName: string;
  size: number;
  mtimeMs: number;
}

export interface SaveSlotData extends SaveSlotMeta {
  data: string;
}

export interface SaveBundle {
  engine: 'MV' | 'MZ';
  ext: '.rpgsave' | '.rmmzsave';
  saveDir: string;
  slots: Record<string, SaveSlotData>;
  count: number;
  latestMtimeMs: number;
}

export function getSaveExtension(engine: string): '.rpgsave' | '.rmmzsave' {
  return engine === 'MV' ? '.rpgsave' : '.rmmzsave';
}

export function resolveSaveDir(gameDir: string): {
  saveDir: string;
  engine: 'MV' | 'MZ';
  ext: '.rpgsave' | '.rmmzsave';
} {
  const engineRaw = detectRpgmEngine(gameDir);
  const engine: 'MV' | 'MZ' = engineRaw === 'MV' ? 'MV' : 'MZ';
  const ext = getSaveExtension(engine);
  const webRoot = findWebRoot(gameDir);
  // RPG Maker MZ stores saves at <gameDir>/save/; MV stores saves at <gameDir>/www/save/ (or <gameDir>/save/ if already present)
  const webSave = path.resolve(webRoot, 'save');
  const rootSave = path.resolve(gameDir, 'save');
  if (engine === 'MV' && !fs.existsSync(webSave) && fs.existsSync(rootSave)) {
    return { saveDir: rootSave, engine, ext };
  }
  return { saveDir: webSave, engine, ext };
}

export function validateSaveSlotName(slot: string): string {
  const trimmed = String(slot || '').trim();
  if (!SAFE_SLOT_RE.test(trimmed)) {
    throw new Error('無效的存檔槽名稱');
  }
  return trimmed;
}

function resolveSlotFilePath(saveDir: string, slot: string, ext: string): string {
  const safeSlot = validateSaveSlotName(slot);
  const normalizedBase = path.resolve(saveDir);
  const resolved = path.resolve(normalizedBase, `${safeSlot}${ext}`);
  if (!resolved.startsWith(normalizedBase + path.sep)) {
    throw new Error('存檔路徑超出允許目錄範圍');
  }
  return resolved;
}

export function listSaveSlots(gameDir: string): {
  engine: 'MV' | 'MZ';
  ext: '.rpgsave' | '.rmmzsave';
  saveDir: string;
  slots: SaveSlotMeta[];
  latestMtimeMs: number;
} {
  const { saveDir, engine, ext } = resolveSaveDir(gameDir);
  const slots: SaveSlotMeta[] = [];
  let latestMtimeMs = 0;

  if (fs.existsSync(saveDir) && fs.statSync(saveDir).isDirectory()) {
    for (const fileName of fs.readdirSync(saveDir).sort()) {
      if (!fileName.endsWith(ext)) continue;
      const slot = fileName.slice(0, -ext.length);
      if (!SAFE_SLOT_RE.test(slot)) continue;
      const fullPath = path.resolve(saveDir, fileName);
      if (!fullPath.startsWith(path.resolve(saveDir) + path.sep)) continue;
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile()) continue;
        slots.push({ slot, fileName, size: st.size, mtimeMs: st.mtimeMs });
        if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
      } catch {
        // Skip unreadable entry
      }
    }
  }

  return { engine, ext, saveDir, slots, latestMtimeMs };
}

export function readSaveSlot(gameDir: string, slot: string): SaveSlotData | null {
  const { saveDir, ext } = resolveSaveDir(gameDir);
  const filePath = resolveSlotFilePath(saveDir, slot, ext);
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return null;
  }
  const st = fs.statSync(filePath);
  const data = fs.readFileSync(filePath, 'utf8');
  if (!isValidSavePayload(data)) {
    return null;
  }
  return {
    slot: validateSaveSlotName(slot),
    fileName: path.basename(filePath),
    size: st.size,
    mtimeMs: st.mtimeMs,
    data,
  };
}

export function readSaveBundle(gameDir: string): SaveBundle {
  const meta = listSaveSlots(gameDir);
  const slots: Record<string, SaveSlotData> = {};
  for (const item of meta.slots) {
    const filePath = resolveSlotFilePath(meta.saveDir, item.slot, meta.ext);
    try {
      const data = fs.readFileSync(filePath, 'utf8');
      if (!isValidSavePayload(data)) continue;
      slots[item.slot] = { ...item, data };
    } catch {
      // Skip unreadable file
    }
  }
  return {
    engine: meta.engine,
    ext: meta.ext,
    saveDir: meta.saveDir,
    slots,
    count: Object.keys(slots).length,
    latestMtimeMs: meta.latestMtimeMs,
  };
}

export function writeSaveSlot(gameDir: string, slot: string, data: string): SaveSlotMeta {
  if (!isValidSavePayload(data)) {
    throw new Error('存檔內容格式錯誤或為空白');
  }
  const byteLen = Buffer.byteLength(data, 'utf8');
  if (byteLen > MAX_SAVE_PAYLOAD_BYTES) {
    throw new Error('存檔資料超過大小上限 (4MB)');
  }
  const { saveDir, ext } = resolveSaveDir(gameDir);
  fs.mkdirSync(saveDir, { recursive: true });
  const filePath = resolveSlotFilePath(saveDir, slot, ext);
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, data, 'utf8');
  fs.renameSync(tmpPath, filePath);
  const st = fs.statSync(filePath);
  return {
    slot: validateSaveSlotName(slot),
    fileName: path.basename(filePath),
    size: st.size,
    mtimeMs: st.mtimeMs,
  };
}

export function deleteSaveSlot(gameDir: string, slot: string): boolean {
  const { saveDir, ext } = resolveSaveDir(gameDir);
  const filePath = resolveSlotFilePath(saveDir, slot, ext);
  if (!fs.existsSync(filePath)) return false;
  fs.unlinkSync(filePath);
  return true;
}

/**
 * Generates the runtime Save Sync Bridge JS injected into `/game/:gid/index.html`.
 * Hooks both RPG Maker MV (StorageManager webStorage) and MZ (StorageManager forage/zip)
 * so every PC save is preloaded on boot and every phone save is automatically written back to PC.
 */
export function renderSaveSyncBridgeJs(
  gid: string,
  engine: 'MV' | 'MZ',
  instanceId = '',
): string {
  const safeGid = JSON.stringify(gid);
  const safeEngine = JSON.stringify(engine);
  const safeInstanceId = JSON.stringify(instanceId || '');
  return `/* FapTool Bidirectional Host <-> Device Save Auto-Sync Bridge (Isolated & Non-Destructive) */
(function () {
  "use strict";
  if (window.__FAPTOOL_SAVE_SYNC__) return;

  var GAME_ID = ${safeGid};
  var ENGINE = ${safeEngine};
  var INSTANCE_ID = ${safeInstanceId};
  var API_BASE = "/api/saves/" + encodeURIComponent(GAME_ID);
  var slotStore = Object.create(null); // slot -> { data, mtimeMs }
  var pendingOps = Object.create(null); // slot -> { op: "put"|"del", data?: string, baseMtimeMs?: number }
  var hydratedFromHost = false;
  var revoked = false;
  var syncing = false;
  var lastSyncedAt = 0;

  function buildHeaders(extra) {
    var h = { "X-Requested-With": "FapTool" };
    if (INSTANCE_ID) h["X-FapTool-Instance"] = INSTANCE_ID;
    if (extra) {
      var ks = Object.keys(extra);
      for (var i = 0; i < ks.length; i++) h[ks[i]] = extra[ks[i]];
    }
    return h;
  }

  function notifyHost(state, detail) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({
          type: "faptool-save-sync",
          gameId: GAME_ID,
          engine: ENGINE,
          state: state,
          count: Object.keys(slotStore).length,
          lastSyncedAt: lastSyncedAt,
          detail: detail || ""
        }, window.location.origin);
      }
    } catch (_) {}
  }

  function handleRevoked() {
    if (revoked) return;
    revoked = true;
    slotStore = Object.create(null);
    pendingOps = Object.create(null);
    try {
      if (typeof caches !== "undefined" && caches.delete) {
        caches.delete("faptool-game-media-v1").catch(function () {});
      }
    } catch (_) {}
    notifyHost("revoked", "此裝置授權已移除或失效，請重新驗證");
  }

  function isValidPayload(val) {
    if (typeof val !== "string" || !val) return false;
    var t = val.trim();
    return t.length > 0 && t !== "undefined";
  }

  // Early boot error capture (runs in <head> before RPG Maker core/plugins load)
  var lastJsonParseErr = null;
  var reportedErrorSig = "";
  try {
    var _origJsonParse = JSON.parse;
    if (typeof _origJsonParse === "function" && !_origJsonParse.__faptoolTracked) {
      var trackedJsonParse = function (text, reviver) {
        try {
          return arguments.length >= 2
            ? _origJsonParse.call(this, text, reviver)
            : _origJsonParse.call(this, text);
        } catch (e) {
          lastJsonParseErr = {
            time: Date.now(),
            message: (e && e.message) ? String(e.message) : String(e),
            argType: typeof text,
            argPreview: typeof text === "string" ? text.slice(0, 80) : String(text),
            stack: (e && e.stack) ? String(e.stack) : ""
          };
          throw e;
        }
      };
      trackedJsonParse.__faptoolTracked = true;
      JSON.parse = trackedJsonParse;
    }
  } catch (_) {}

  function enrichWithJsonParseTrace(name, message, stack) {
    var outStack = String(stack || "").trim();
    if (
      lastJsonParseErr &&
      (Date.now() - lastJsonParseErr.time) < 10000 &&
      (String(name || "").indexOf("SyntaxError") !== -1 || String(message || "").indexOf("JSON") !== -1)
    ) {
      var detail = "JSON.parse 傳入值型別: " + lastJsonParseErr.argType + " (預覽: " + lastJsonParseErr.argPreview + ")";
      if (!outStack && lastJsonParseErr.stack) {
        outStack = detail + "\\n" + lastJsonParseErr.stack;
      } else if (outStack && outStack.indexOf("JSON.parse 傳入值型別") === -1) {
        outStack = detail + "\\n" + outStack;
      } else if (!outStack) {
        outStack = detail;
      }
    }
    return outStack;
  }

  function extractRealCallerFromStack(stackStr) {
    if (!stackStr) return null;
    var lines = String(stackStr).split(/\\r?\\n/);
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i];
      if (!ln || ln.indexOf("__r18_save_sync.js") !== -1) continue;
      var m = /(https?:\\/\\/[^\\s)]+|\\/[^\\s)]+\\.js):(\\d+):(\\d+)/.exec(ln);
      if (m) {
        return { source: m[1], line: Number(m[2]) || 0, col: Number(m[3]) || 0 };
      }
    }
    return null;
  }

  function forwardBootError(name, message, stack, source, line, col) {
    try {
      var n = String(name || "Error");
      var m = String(message || "");
      var s = enrichWithJsonParseTrace(n, m, stack);
      var outSource = String(source || "");
      var outLine = Number(line || 0);
      var outCol = Number(col || 0);
      if (!outSource || outSource.indexOf("__r18_save_sync.js") !== -1) {
        var realCaller = extractRealCallerFromStack(s);
        if (realCaller) {
          outSource = realCaller.source;
          outLine = realCaller.line;
          outCol = realCaller.col;
        }
      }
      var sig = n + "|" + m + "|" + s.slice(0, 120);
      if (sig === reportedErrorSig) return;
      reportedErrorSig = sig;
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({
          type: "faptool-game-error",
          name: n,
          message: m,
          stack: s.slice(0, 2400),
          source: outSource,
          line: outLine,
          col: outCol
        }, window.location.origin);
      }
    } catch (_) {}
  }

  function installPluginParamGuard() {
    try {
      var PM = window.PluginManager;
      if (!PM || typeof PM.parameters !== "function") return false;
      if (PM.__faptoolParamGuarded) return true;
      PM.__faptoolParamGuarded = true;

      var _origParams = PM.parameters;
      PM.parameters = function (name) {
        var res = _origParams.call(this, name);
        if (res && typeof res === "object" && Object.keys(res).length > 0) {
          return res;
        }
        // Fallback when a plugin resolves its own name via scripts[scripts.length - 1]
        // or PluginManager._scripts[last] (which shifts to R18Translator_QoL / FapTool_MenuTranslate
        // when appended at the end of plugins.js) or uses a slightly different hardcoded name.
        try {
          var cs = typeof document !== "undefined" ? document.currentScript : null;
          var src = cs && cs.src ? String(cs.src) : "";
          if (src && /\\/js\\/plugins\\//i.test(src)) {
            var cleanPath = src.split("?")[0].split("#")[0];
            var match = /\\/js\\/plugins\\/(.+)\\.js$/i.exec(cleanPath);
            if (match && match[1]) {
              var decodedRel = match[1];
              try { decodedRel = decodeURIComponent(decodedRel); } catch (_) {}
              var baseName = decodedRel.split("/").pop() || decodedRel;
              var reqLower = String(name || "").toLowerCase();
              var candidates = [baseName, decodedRel];
              for (var i = 0; i < candidates.length; i++) {
                var cand = candidates[i];
                if (cand && cand.toLowerCase() !== reqLower) {
                  var alt = _origParams.call(this, cand);
                  if (alt && typeof alt === "object" && Object.keys(alt).length > 0) {
                    return alt;
                  }
                }
              }
            }
          }
        } catch (_) {}
        return res || {};
      };
      return true;
    } catch (_) {
      return false;
    }
  }

  function installEarlyErrorHooks() {
    var hookedAll = true;
    try {
      var SMgr = window.SceneManager;
      if (SMgr && !SMgr.__faptoolErrHooked) {
        SMgr.__faptoolErrHooked = true;
        if (typeof SMgr.catchException === "function") {
          var _origCatchEx = SMgr.catchException;
          SMgr.catchException = function (e) {
            try {
              if (e instanceof Error) {
                forwardBootError(e.name || "Error", e.message || "", e.stack || "", "", 0, 0);
              } else if (e !== undefined && e !== null) {
                forwardBootError("Error", String(e), "", "", 0, 0);
              }
            } catch (_) {}
            return _origCatchEx.apply(this, arguments);
          };
        }
        if (typeof SMgr.catchNormalError === "function") {
          var _origCatchNorm = SMgr.catchNormalError;
          SMgr.catchNormalError = function (e) {
            try {
              if (e instanceof Error) {
                forwardBootError(e.name || "Error", e.message || "", e.stack || "", "", 0, 0);
              }
            } catch (_) {}
            return _origCatchNorm.apply(this, arguments);
          };
        }
      } else if (!SMgr) {
        hookedAll = false;
      }
    } catch (_) {}

    try {
      var Gfx = window.Graphics;
      if (Gfx && typeof Gfx.printError === "function" && !Gfx.__faptoolEarlyErrHooked) {
        Gfx.__faptoolEarlyErrHooked = true;
        var _origPrintErr = Gfx.printError;
        Gfx.printError = function (name, message, error) {
          try {
            var stack = (error && error.stack) ? String(error.stack) : "";
            forwardBootError(name || "Error", message || "", stack, "", 0, 0);
          } catch (_) {}
          return _origPrintErr.apply(this, arguments);
        };
      } else if (!Gfx) {
        hookedAll = false;
      }
    } catch (_) {}

    try {
      if (typeof document !== "undefined") {
        var ep = document.getElementById("errorPrinter") || document.getElementById("ErrorPrinter");
        if (ep && ep.textContent && ep.textContent.trim().length > 0 && !reportedErrorSig) {
          var rawTxt = ep.textContent.trim().replace(/\\s+/g, " ");
          forwardBootError("Error", rawTxt, "", "", 0, 0);
        }
      }
    } catch (_) {}

    return hookedAll;
  }

  window.addEventListener("error", function (ev) {
    var err = ev && ev.error;
    forwardBootError(
      (err && err.name) || "Error",
      (err && err.message) || (ev && ev.message) || "",
      (err && err.stack) || "",
      (ev && ev.filename) || "",
      (ev && ev.lineno) || 0,
      (ev && ev.colno) || 0
    );
  });
  window.addEventListener("unhandledrejection", function (ev) {
    var reason = ev && ev.reason;
    if (reason instanceof Error) {
      forwardBootError(reason.name || "UnhandledRejection", reason.message || "", reason.stack || "", "", 0, 0);
    } else if (reason !== undefined && reason !== null) {
      forwardBootError("UnhandledRejection", String(reason), "", "", 0, 0);
    }
  });

  function mvIdToSlot(savefileId) {
    if (savefileId === -1) return "config";
    if (savefileId === 0) return "global";
    return "file" + String(savefileId);
  }

  function sanitizeSlot(name) {
    var s = String(name || "").trim().replace(/^rmmzsave\.[^.]+\./i, "");
    if (!/^[a-zA-Z0-9_-]{1,48}$/.test(s)) return "";
    return s;
  }

  // Synchronous initial hydrate so Host saves exist before SceneManager boots
  function pullBundleSync() {
    if (revoked) return false;
    try {
      var xhr = new XMLHttpRequest();
      xhr.open("GET", API_BASE + "/bundle", false);
      xhr.setRequestHeader("X-Requested-With", "FapTool");
      if (INSTANCE_ID) xhr.setRequestHeader("X-FapTool-Instance", INSTANCE_ID);
      xhr.send(null);
      if (xhr.status === 401) {
        handleRevoked();
        return false;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        var payload = JSON.parse(xhr.responseText);
        if (INSTANCE_ID && payload && payload.instanceId && payload.instanceId !== INSTANCE_ID) {
          notifyHost("offline", "主機識別碼不符，已阻止跨主機存檔混用");
          return false;
        }
        hydratedFromHost = true;
        applyBundle(payload, true);
        return true;
      }
    } catch (_) {}
    return false;
  }

  function applyBundle(payload, replaceMissing) {
    if (!payload || !payload.slots) return;
    if (INSTANCE_ID && payload.instanceId && payload.instanceId !== INSTANCE_ID) return;
    var incoming = payload.slots;
    if (replaceMissing) {
      var oldKeys = Object.keys(slotStore);
      for (var r = 0; r < oldKeys.length; r++) {
        if (!incoming[oldKeys[r]] && !pendingOps[oldKeys[r]]) {
          delete slotStore[oldKeys[r]];
        }
      }
    }
    var keys = Object.keys(incoming);
    for (var i = 0; i < keys.length; i++) {
      var k = sanitizeSlot(keys[i]);
      if (!k) continue;
      if (pendingOps[k]) continue; // Don't clobber local unsent save
      var rec = incoming[k];
      if (!rec || !isValidPayload(rec.data)) continue;
      var cur = slotStore[k];
      if (!cur || (rec.mtimeMs || 0) >= (cur.mtimeMs || 0)) {
        slotStore[k] = { data: rec.data, mtimeMs: rec.mtimeMs || Date.now() };
      }
    }
    syncForageKeys();
    lastSyncedAt = Date.now();
    notifyHost("synced", "已同步主機端 " + Object.keys(slotStore).length + " 個存檔");
  }

  function pullBundleAsync() {
    if (revoked) return Promise.resolve(false);
    return fetch(API_BASE + "/bundle", {
      method: "GET",
      credentials: "same-origin",
      headers: buildHeaders()
    })
      .then(function (res) {
        if (res.status === 401) {
          handleRevoked();
          return null;
        }
        return res.ok ? res.json() : null;
      })
      .then(function (payload) {
        if (payload) {
          hydratedFromHost = true;
          applyBundle(payload, true);
        }
        return Boolean(payload);
      })
      .catch(function () {
        if (!revoked) notifyHost("offline", "連線暫時中斷，存檔已暫存於本裝置");
        return false;
      });
  }

  function pushSlotToPc(slot, data) {
    if (revoked) return Promise.resolve(false);
    var safeSlot = sanitizeSlot(slot);
    if (!safeSlot || !isValidPayload(data)) return Promise.resolve(false);
    var prevMtime = slotStore[safeSlot] ? (slotStore[safeSlot].mtimeMs || 0) : 0;
    slotStore[safeSlot] = { data: data, mtimeMs: Date.now() };
    syncForageKeys();
    pendingOps[safeSlot] = { op: "put", data: data, baseMtimeMs: prevMtime };
    notifyHost("syncing", "正在同步存檔 " + safeSlot + " 至主機...");
    return flushPending();
  }

  function deleteSlotOnPc(slot) {
    if (revoked) return Promise.resolve(false);
    var safeSlot = sanitizeSlot(slot);
    if (!safeSlot) return Promise.resolve(false);
    delete slotStore[safeSlot];
    syncForageKeys();
    pendingOps[safeSlot] = { op: "del" };
    notifyHost("syncing", "正在同步刪除存檔 " + safeSlot + "...");
    return flushPending();
  }

  var activeFlushPromise = null;

  function flushPending() {
    if (revoked) return Promise.resolve(false);
    if (syncing && activeFlushPromise) return activeFlushPromise;
    var slots = Object.keys(pendingOps);
    if (slots.length === 0) return Promise.resolve(true);
    syncing = true;

    var chain = Promise.resolve();
    slots.forEach(function (slot) {
      chain = chain.then(function () {
        if (revoked) return;
        var task = pendingOps[slot];
        if (!task) return;
        if (task.op === "put") {
          return fetch(API_BASE + "/" + encodeURIComponent(slot), {
            method: "PUT",
            credentials: "same-origin",
            keepalive: true,
            headers: buildHeaders({ "Content-Type": "application/json" }),
            body: JSON.stringify({ data: task.data, baseMtimeMs: task.baseMtimeMs || 0 })
          }).then(function (res) {
            if (res.status === 401) {
              handleRevoked();
              throw new Error("REVOKED");
            }
            if (res.status === 409) {
              // Another device saved newer data on this slot — keep host's newer copy instead of clobbering
              return res.json().then(function (conflict) {
                if (pendingOps[slot] === task) delete pendingOps[slot];
                if (conflict && conflict.latest && typeof conflict.latest.data === "string") {
                  slotStore[slot] = { data: conflict.latest.data, mtimeMs: conflict.latest.mtimeMs || Date.now() };
                }
                notifyHost("synced", "偵測到主機已有更新存檔，已保留最新版本避免覆蓋");
              });
            }
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.json().then(function (meta) {
              if (pendingOps[slot] === task) delete pendingOps[slot];
              if (slotStore[slot] && meta && meta.mtimeMs) {
                slotStore[slot].mtimeMs = meta.mtimeMs;
              }
            });
          });
        } else {
          return fetch(API_BASE + "/" + encodeURIComponent(slot), {
            method: "DELETE",
            credentials: "same-origin",
            keepalive: true,
            headers: buildHeaders()
          }).then(function (res) {
            if (res.status === 401) {
              handleRevoked();
              throw new Error("REVOKED");
            }
            if (!res.ok && res.status !== 404) throw new Error("HTTP " + res.status);
            if (pendingOps[slot] === task) delete pendingOps[slot];
          });
        }
      });
    });

    activeFlushPromise = chain
      .then(function () {
        syncing = false;
        activeFlushPromise = null;
        if (revoked) return false;
        lastSyncedAt = Date.now();
        notifyHost("synced", "存檔已自動寫回主機");
        if (Object.keys(pendingOps).length > 0) return flushPending();
        return true;
      })
      .catch(function () {
        syncing = false;
        activeFlushPromise = null;
        if (!revoked) notifyHost("offline", "待重新連線後自動補傳至主機");
        return false;
      });
    return activeFlushPromise;
  }

  function syncForageKeys() {
    try {
      var SM = window.StorageManager;
      if (!SM || typeof SM.forageKey !== "function") return;
      if (!Array.isArray(SM._forageKeys)) SM._forageKeys = [];
      if (hydratedFromHost) {
        var nextKeys = [];
        var slots = Object.keys(slotStore);
        for (var i = 0; i < slots.length; i++) {
          if (slotStore[slots[i]] && isValidPayload(slotStore[slots[i]].data)) {
            nextKeys.push(SM.forageKey(slots[i]));
          }
        }
        SM._forageKeys = nextKeys;
      }
    } catch (_) {}
  }

  function installStorageHooks() {
    if (typeof window.StorageManager === "undefined" || window.StorageManager.__faptoolHooked) {
      return false;
    }
    var SM = window.StorageManager;
    SM.__faptoolHooked = true;

    // RPG Maker MZ uses forage / saveZip / loadZip (Promise-based)
    if (typeof SM.saveToForage === "function" || typeof SM.saveZip === "function") {
      var origSaveToForage = typeof SM.saveToForage === "function" ? SM.saveToForage.bind(SM) : null;
      var origLoadFromForage = typeof SM.loadFromForage === "function" ? SM.loadFromForage.bind(SM) : null;
      var origForageExists = typeof SM.forageExists === "function" ? SM.forageExists.bind(SM) : null;
      var origRemoveForage = typeof SM.removeForage === "function" ? SM.removeForage.bind(SM) : null;
      var origUpdateForageKeys = typeof SM.updateForageKeys === "function" ? SM.updateForageKeys.bind(SM) : null;

      syncForageKeys();

      if (origUpdateForageKeys) {
        SM.updateForageKeys = function () {
          return origUpdateForageKeys().then(function (res) {
            syncForageKeys();
            return res;
          });
        };
      }

      SM.saveToForage = function (saveName, zip) {
        var slot = sanitizeSlot(saveName);
        var syncP = slot && isValidPayload(zip) ? pushSlotToPc(slot, zip) : Promise.resolve(true);
        var localP = origSaveToForage && isValidPayload(zip)
          ? origSaveToForage(saveName, zip).catch(function () { return true; })
          : Promise.resolve(true);
        return Promise.all([localP, syncP]).then(function () { return true; });
      };

      SM.loadFromForage = function (saveName) {
        var slot = sanitizeSlot(saveName);
        if (slot && slotStore[slot] && isValidPayload(slotStore[slot].data)) {
          return Promise.resolve(slotStore[slot].data);
        }
        // Match native localforage.getItem(key) semantics: resolve null (NOT reject!) when absent,
        // so MZ plugins using .then(zip => ...) or .catch(() => {}) never receive undefined into JSON.parse().
        if (hydratedFromHost) {
          return Promise.resolve(null);
        }
        if (origLoadFromForage) return origLoadFromForage(saveName);
        return Promise.resolve(null);
      };

      SM.forageExists = function (saveName) {
        var slot = sanitizeSlot(saveName);
        if (slot && slotStore[slot] && isValidPayload(slotStore[slot].data)) return true;
        if (hydratedFromHost) return false;
        return origForageExists ? origForageExists(saveName) : false;
      };

      SM.removeForage = function (saveName) {
        var slot = sanitizeSlot(saveName);
        var syncP = slot ? deleteSlotOnPc(slot) : Promise.resolve(true);
        var localP = origRemoveForage
          ? origRemoveForage(saveName).catch(function () { return true; })
          : Promise.resolve(true);
        return Promise.all([localP, syncP]).then(function () { return true; });
      };
    }

    // RPG Maker MV uses synchronous webStorage methods
    if (typeof SM.saveToWebStorage === "function" && typeof SM.loadFromWebStorage === "function") {
      var origMvSave = SM.saveToWebStorage.bind(SM);
      var origMvLoad = SM.loadFromWebStorage.bind(SM);
      var origMvExists = typeof SM.webStorageExists === "function" ? SM.webStorageExists.bind(SM) : null;
      var origMvRemove = typeof SM.removeWebStorage === "function" ? SM.removeWebStorage.bind(SM) : null;

      SM.saveToWebStorage = function (savefileId, json) {
        if (!isValidPayload(json)) return;
        try { origMvSave(savefileId, json); } catch (_) {}
        var slot = mvIdToSlot(savefileId);
        var compressed = json;
        try {
          if (typeof window.LZString !== "undefined" && typeof window.LZString.compressToBase64 === "function") {
            compressed = window.LZString.compressToBase64(json);
          } else if (typeof SM.webStorageKey === "function" && window.localStorage) {
            var stored = window.localStorage.getItem(SM.webStorageKey(savefileId));
            if (isValidPayload(stored)) compressed = stored;
          }
        } catch (_) {}
        if (isValidPayload(compressed)) {
          pushSlotToPc(slot, compressed);
        }
      };

      SM.loadFromWebStorage = function (savefileId) {
        var slot = mvIdToSlot(savefileId);
        if (slotStore[slot] && isValidPayload(slotStore[slot].data)) {
          var raw = slotStore[slot].data;
          var hasLz = typeof window.LZString !== "undefined" && typeof window.LZString.decompressFromBase64 === "function";
          if (hasLz) {
            try {
              var dec = window.LZString.decompressFromBase64(raw);
              if (isValidPayload(dec)) return dec;
            } catch (_) {}
            var trimmedRaw = raw.trim();
            if (trimmedRaw.charAt(0) === "{" || trimmedRaw.charAt(0) === "[") {
              return raw;
            }
            return "";
          }
          return raw;
        }
        // Match stock RPG Maker MV LZString.decompressFromBase64(null) === ""
        if (hydratedFromHost) return "";
        return origMvLoad(savefileId);
      };

      if (origMvExists) {
        SM.webStorageExists = function (savefileId) {
          var slot = mvIdToSlot(savefileId);
          if (slotStore[slot] && isValidPayload(slotStore[slot].data)) return true;
          if (hydratedFromHost) return false;
          return origMvExists(savefileId);
        };
      }

      if (origMvRemove) {
        SM.removeWebStorage = function (savefileId) {
          try { origMvRemove(savefileId); } catch (_) {}
          deleteSlotOnPc(mvIdToSlot(savefileId));
        };
      }
    }

    return true;
  }

  // Hydrate immediately before RPG Maker scripts execute
  pullBundleSync();

  // Defense-in-depth for RPG Maker MV/MZ: if js/plugins.js fails to load over the network,
  // throws before assigning $plugins, or is missing from a cached index.html, recover $plugins
  // synchronously before js/main.js calls PluginManager.setup($plugins).
  function ensurePluginsDefinedSync(reason) {
    if (typeof window.$plugins !== "undefined" && Array.isArray(window.$plugins)) return true;
    try {
      var xhr = new XMLHttpRequest();
      xhr.open("GET", "js/plugins.js?_ft_retry=" + Date.now(), false);
      xhr.send(null);
      if (xhr.status >= 200 && xhr.status < 300 && xhr.responseText) {
        (0, eval)(xhr.responseText);
      }
    } catch (_) {}
    if (typeof window.$plugins === "undefined" || !Array.isArray(window.$plugins)) {
      try { console.warn("[FapTool] fallback $plugins = [] (" + String(reason || "guard") + ")"); } catch (_) {}
      window.$plugins = [];
    }
    return true;
  }

  function hasPluginsScriptTag() {
    try {
      var scripts = document.getElementsByTagName("script");
      for (var i = 0; i < scripts.length; i++) {
        var s = String(scripts[i].getAttribute("src") || scripts[i].src || "");
        if (/(?:^|\\/)js\\/plugins\\.js(?:\\?|#|$)/i.test(s)) return true;
      }
    } catch (_) {}
    return false;
  }

  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("error", function (ev) {
      try {
        var el = ev && ev.target;
        if (!el || el.tagName !== "SCRIPT") return;
        var s = String(el.getAttribute("src") || el.src || "");
        if (/(?:^|\\/)js\\/plugins\\.js(?:\\?|#|$)/i.test(s)) {
          ensurePluginsDefinedSync("script-error");
        }
      } catch (_) {}
    }, true);

    document.addEventListener("load", function (ev) {
      try {
        var el = ev && ev.target;
        if (!el || el.tagName !== "SCRIPT") return;
        var s = String(el.getAttribute("src") || el.src || "");
        if (/(?:^|\\/)js\\/plugins\\.js(?:\\?|#|$)/i.test(s)) {
          if (typeof window.$plugins === "undefined" || !Array.isArray(window.$plugins)) {
            ensurePluginsDefinedSync("post-load-missing");
          }
        } else if (/(?:^|\\/)js\\/rpg_windows\\.js(?:\\?|#|$)/i.test(s)) {
          if (!hasPluginsScriptTag() && typeof window.$plugins === "undefined") {
            ensurePluginsDefinedSync("missing-script-tag");
          }
        }
      } catch (_) {}
    }, true);
  }

  // Attach hooks as soon as PluginManager / StorageManager / SceneManager / Graphics are defined.
  // Capture-phase "load" fires synchronously right after rmmz_managers.js / rpg_managers.js runs,
  // BEFORE js/main.js script.onload calls PluginManager.setup($plugins).
  var storageReady = installStorageHooks();
  var errHooksReady = installEarlyErrorHooks();
  var paramGuardReady = installPluginParamGuard();

  function tryAttachAllBootHooks() {
    if (!paramGuardReady) paramGuardReady = installPluginParamGuard();
    if (!storageReady) storageReady = installStorageHooks();
    if (!errHooksReady) errHooksReady = installEarlyErrorHooks();
    return storageReady && errHooksReady && paramGuardReady;
  }

  if (!tryAttachAllBootHooks()) {
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      var onCaptureLoad = function () {
        if (tryAttachAllBootHooks()) {
          try { document.removeEventListener("load", onCaptureLoad, true); } catch (_) {}
        }
      };
      document.addEventListener("load", onCaptureLoad, true);
    }
    var attempts = 0;
    var timer = setInterval(function () {
      attempts++;
      if (tryAttachAllBootHooks() || attempts > 300) {
        clearInterval(timer);
      }
    }, 20);
  }

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible") {
        flushPending().then(pullBundleAsync);
      } else {
        flushPending();
      }
    });
  }
  window.addEventListener("online", function () {
    flushPending().then(pullBundleAsync);
  });

  window.__FAPTOOL_SAVE_SYNC__ = {
    engine: ENGINE,
    gameId: GAME_ID,
    getSlotCount: function () { return Object.keys(slotStore).length; },
    getSlots: function () { return Object.keys(slotStore); },
    syncNow: function () {
      notifyHost("syncing", "正在與電腦雙向同步...");
      return flushPending().then(pullBundleAsync);
    }
  };
})();
`;
}
