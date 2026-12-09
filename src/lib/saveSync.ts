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
  if (typeof data !== 'string') {
    throw new Error('存檔內容格式錯誤');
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
      if (!rec || typeof rec.data !== "string") continue;
      var cur = slotStore[k];
      if (!cur || (rec.mtimeMs || 0) >= (cur.mtimeMs || 0)) {
        slotStore[k] = { data: rec.data, mtimeMs: rec.mtimeMs || Date.now() };
      }
    }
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
    if (!safeSlot || typeof data !== "string") return Promise.resolve(false);
    var prevMtime = slotStore[safeSlot] ? (slotStore[safeSlot].mtimeMs || 0) : 0;
    slotStore[safeSlot] = { data: data, mtimeMs: Date.now() };
    pendingOps[safeSlot] = { op: "put", data: data, baseMtimeMs: prevMtime };
    notifyHost("syncing", "正在同步存檔 " + safeSlot + " 至主機...");
    return flushPending();
  }

  function deleteSlotOnPc(slot) {
    if (revoked) return Promise.resolve(false);
    var safeSlot = sanitizeSlot(slot);
    if (!safeSlot) return Promise.resolve(false);
    delete slotStore[safeSlot];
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

      SM.saveToForage = function (saveName, zip) {
        var slot = sanitizeSlot(saveName);
        var syncP = slot ? pushSlotToPc(slot, zip) : Promise.resolve(true);
        var localP = origSaveToForage
          ? origSaveToForage(saveName, zip).catch(function () { return true; })
          : Promise.resolve(true);
        return Promise.all([localP, syncP]).then(function () { return true; });
      };

      SM.loadFromForage = function (saveName) {
        var slot = sanitizeSlot(saveName);
        if (slot && slotStore[slot]) {
          return Promise.resolve(slotStore[slot].data);
        }
        // When hydrated from host, host is strictly authoritative (prevents stale cross-session browser storage leakage)
        if (hydratedFromHost) {
          return Promise.reject(new Error("Save not found on host: " + saveName));
        }
        if (origLoadFromForage) return origLoadFromForage(saveName);
        return Promise.reject(new Error("Save not found: " + saveName));
      };

      SM.forageExists = function (saveName) {
        var slot = sanitizeSlot(saveName);
        if (slot && slotStore[slot]) return true;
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
        try { origMvSave(savefileId, json); } catch (_) {}
        var slot = mvIdToSlot(savefileId);
        var compressed = json;
        try {
          if (typeof window.LZString !== "undefined" && typeof window.LZString.compressToBase64 === "function") {
            compressed = window.LZString.compressToBase64(json);
          } else if (typeof SM.webStorageKey === "function" && window.localStorage) {
            var stored = window.localStorage.getItem(SM.webStorageKey(savefileId));
            if (typeof stored === "string") compressed = stored;
          }
        } catch (_) {}
        pushSlotToPc(slot, compressed);
      };

      SM.loadFromWebStorage = function (savefileId) {
        var slot = mvIdToSlot(savefileId);
        if (slotStore[slot]) {
          var raw = slotStore[slot].data;
          try {
            if (typeof window.LZString !== "undefined" && typeof window.LZString.decompressFromBase64 === "function") {
              var dec = window.LZString.decompressFromBase64(raw);
              if (dec !== null && dec !== "") return dec;
            }
          } catch (_) {}
          return raw;
        }
        if (hydratedFromHost) return null;
        return origMvLoad(savefileId);
      };

      if (origMvExists) {
        SM.webStorageExists = function (savefileId) {
          var slot = mvIdToSlot(savefileId);
          if (slotStore[slot]) return true;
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

  // Attach hooks as soon as StorageManager is defined
  if (!installStorageHooks()) {
    var attempts = 0;
    var timer = setInterval(function () {
      attempts++;
      if (installStorageHooks() || attempts > 200) {
        clearInterval(timer);
      }
    }, 25);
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
