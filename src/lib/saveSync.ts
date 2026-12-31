/**
 * Bidirectional PC <-> Phone Save File Auto-Sync for RPG Maker MV (.rpgsave) & MZ (.rmmzsave).
 * Reads and atomically writes directly to the PC game's `save/` folder so PC and Phone
 * share the exact same save slots seamlessly without opening the game on PC.
 */

import fs from 'node:fs';
import path from 'node:path';
import { renderAntiWatermarkRuntimeSnippet } from './antiWatermark';
import { findWebRoot } from './library';
import { renderExternMessageRuntimeGuardSnippet } from './rpgmExtraDocs';
import { detectRpgmEngine } from './rpgmParser';

const SAFE_SLOT_RE = /^[a-zA-Z0-9_-](?:[a-zA-Z0-9_.-]{0,62}[a-zA-Z0-9_-])?$/;
function isSafeSlotName(slot: string): boolean {
  return SAFE_SLOT_RE.test(slot) && !slot.includes('..') && !/\.(?:rmmzsave|rpgsave)$/i.test(slot);
}
export const MAX_SAVE_PAYLOAD_BYTES = 16 * 1024 * 1024; // 16 MB safety cap per save slot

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

function findCaseInsensitiveSaveDir(baseDir: string): string {
  const exact = path.resolve(baseDir, 'save');
  if (fs.existsSync(exact)) return exact;
  try {
    if (fs.existsSync(baseDir) && fs.statSync(baseDir).isDirectory()) {
      for (const name of fs.readdirSync(baseDir)) {
        if (name.toLowerCase() === 'save') {
          const cand = path.resolve(baseDir, name);
          if (fs.statSync(cand).isDirectory()) return cand;
        }
      }
    }
  } catch {
    // Ignore read errors
  }
  return exact;
}

function resolvePackageMainDir(gameDir: string): string | null {
  try {
    const pkgPath = path.resolve(gameDir, 'package.json');
    if (!fs.existsSync(pkgPath) || !fs.statSync(pkgPath).isFile()) return null;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const mainRel = typeof pkg.main === 'string' ? pkg.main.trim() : '';
    if (!mainRel) return null;
    const resolvedMain = path.resolve(gameDir, mainRel);
    const normGame = path.resolve(gameDir);
    if (!resolvedMain.startsWith(normGame + path.sep) && resolvedMain !== normGame) return null;
    const mainDir = path.dirname(resolvedMain);
    if (fs.existsSync(mainDir) && fs.statSync(mainDir).isDirectory()) {
      return mainDir;
    }
  } catch {
    // Non-fatal
  }
  return null;
}

function inspectSaveDirStats(saveDir: string, ext: string): { exists: boolean; count: number; latestMtimeMs: number } {
  if (!fs.existsSync(saveDir)) return { exists: false, count: 0, latestMtimeMs: 0 };
  let isDir = false;
  try {
    isDir = fs.statSync(saveDir).isDirectory();
  } catch {
    return { exists: false, count: 0, latestMtimeMs: 0 };
  }
  if (!isDir) return { exists: false, count: 0, latestMtimeMs: 0 };
  let count = 0;
  let latestMtimeMs = 0;
  const lowExt = ext.toLowerCase();
  try {
    for (const fileName of fs.readdirSync(saveDir)) {
      if (!fileName.toLowerCase().endsWith(lowExt)) continue;
      const slot = fileName.slice(0, -ext.length);
      if (!isSafeSlotName(slot)) continue;
      try {
        const st = fs.statSync(path.resolve(saveDir, fileName));
        if (!st.isFile()) continue;
        count++;
        if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
      } catch {
        // Skip unreadable
      }
    }
  } catch {
    // Ignore
  }
  return { exists: true, count, latestMtimeMs };
}

export function resolveSaveLocations(gameDir: string): {
  saveDir: string;
  mirrorDirs: string[];
  allCandidateDirs: string[];
  engine: 'MV' | 'MZ';
  ext: '.rpgsave' | '.rmmzsave';
} {
  const engineRaw = detectRpgmEngine(gameDir);
  const engine: 'MV' | 'MZ' = engineRaw === 'MV' ? 'MV' : 'MZ';
  const ext = getSaveExtension(engine);
  const normGameDir = path.resolve(gameDir);
  let webRoot = normGameDir;
  try {
    webRoot = path.resolve(findWebRoot(normGameDir));
  } catch {
    webRoot = normGameDir;
  }

  const baseCandidates: string[] = [];
  const addBase = (dir: string | null) => {
    if (!dir) return;
    const r = path.resolve(dir);
    if (!baseCandidates.includes(r)) baseCandidates.push(r);
  };

  // NW.js (Game.exe) resolves save/ from path.dirname(process.mainModule.filename), i.e. package.json's `main`
  const pkgMainDir = resolvePackageMainDir(normGameDir);
  addBase(pkgMainDir);
  addBase(webRoot);
  addBase(normGameDir);
  if (path.basename(normGameDir).toLowerCase() === 'www') {
    addBase(path.dirname(normGameDir));
  }

  const candidateDirs: string[] = [];
  for (const base of baseCandidates) {
    const sDir = findCaseInsensitiveSaveDir(base);
    if (!candidateDirs.includes(sDir)) candidateDirs.push(sDir);
  }

  // Pick the directory that actively holds the newest PC save files; otherwise prefer package.json main -> webRoot -> gameDir
  let primaryDir = candidateDirs[0] || path.resolve(webRoot, 'save');
  let bestCount = -1;
  let bestMtime = -1;

  for (const dir of candidateDirs) {
    const stats = inspectSaveDirStats(dir, ext);
    if (stats.count > 0 && (stats.latestMtimeMs > bestMtime || (stats.latestMtimeMs === bestMtime && stats.count > bestCount))) {
      bestMtime = stats.latestMtimeMs;
      bestCount = stats.count;
      primaryDir = dir;
    }
  }

  // If no candidate dir has save files yet, prefer the first one that already exists on disk (or fallback to pkgMain/webRoot)
  if (bestCount <= 0) {
    const firstExisting = candidateDirs.find((d) => {
      try {
        return fs.existsSync(d) && fs.statSync(d).isDirectory();
      } catch {
        return false;
      }
    });
    if (firstExisting) {
      primaryDir = firstExisting;
    }
  }

  const mirrorDirs = candidateDirs.filter((d) => d !== primaryDir);
  return {
    saveDir: primaryDir,
    mirrorDirs,
    allCandidateDirs: candidateDirs,
    engine,
    ext,
  };
}

export function resolveSaveDir(gameDir: string): {
  saveDir: string;
  engine: 'MV' | 'MZ';
  ext: '.rpgsave' | '.rmmzsave';
} {
  const { saveDir, engine, ext } = resolveSaveLocations(gameDir);
  return { saveDir, engine, ext };
}

export function validateSaveSlotName(slot: string): string {
  const trimmed = String(slot || '').trim();
  if (!isSafeSlotName(trimmed)) {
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

function findExistingSlotFile(saveDir: string, slot: string, ext: string): string | null {
  const exact = resolveSlotFilePath(saveDir, slot, ext);
  if (fs.existsSync(exact)) {
    try {
      if (fs.statSync(exact).isFile()) return exact;
    } catch {
      return null;
    }
  }
  if (!fs.existsSync(saveDir)) return null;
  const want = `${validateSaveSlotName(slot)}${ext}`.toLowerCase();
  try {
    for (const fileName of fs.readdirSync(saveDir)) {
      if (fileName.toLowerCase() === want) {
        const full = path.resolve(saveDir, fileName);
        if (full.startsWith(path.resolve(saveDir) + path.sep) && fs.statSync(full).isFile()) {
          return full;
        }
      }
    }
  } catch {
    // Ignore
  }
  return null;
}

export function listSaveSlots(gameDir: string): {
  engine: 'MV' | 'MZ';
  ext: '.rpgsave' | '.rmmzsave';
  saveDir: string;
  slots: SaveSlotMeta[];
  latestMtimeMs: number;
} {
  const { saveDir, allCandidateDirs, engine, ext } = resolveSaveLocations(gameDir);
  const slotMap = new Map<string, SaveSlotMeta>();
  const lowExt = ext.toLowerCase();

  for (const dir of allCandidateDirs) {
    if (!fs.existsSync(dir)) continue;
    let isDir = false;
    try {
      isDir = fs.statSync(dir).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;
    const normDir = path.resolve(dir);
    for (const fileName of fs.readdirSync(normDir).sort()) {
      if (!fileName.toLowerCase().endsWith(lowExt)) continue;
      const slot = fileName.slice(0, -ext.length);
      if (!isSafeSlotName(slot)) continue;
      const fullPath = path.resolve(normDir, fileName);
      if (!fullPath.startsWith(normDir + path.sep)) continue;
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile()) continue;
        const prev = slotMap.get(slot);
        if (!prev || st.mtimeMs > prev.mtimeMs) {
          slotMap.set(slot, { slot, fileName, size: st.size, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Skip unreadable entry
      }
    }
  }

  const slots = Array.from(slotMap.values()).sort((a, b) => a.slot.localeCompare(b.slot));
  let latestMtimeMs = 0;
  for (const s of slots) {
    if (s.mtimeMs > latestMtimeMs) latestMtimeMs = s.mtimeMs;
  }

  return { engine, ext, saveDir, slots, latestMtimeMs };
}

export function readSaveSlot(gameDir: string, slot: string): SaveSlotData | null {
  const { allCandidateDirs, ext } = resolveSaveLocations(gameDir);
  const safeSlot = validateSaveSlotName(slot);
  let best: SaveSlotData | null = null;

  for (const dir of allCandidateDirs) {
    const filePath = findExistingSlotFile(dir, safeSlot, ext);
    if (!filePath) continue;
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile()) continue;
      const data = fs.readFileSync(filePath, 'utf8');
      if (!isValidSavePayload(data)) continue;
      if (!best || st.mtimeMs > best.mtimeMs) {
        best = {
          slot: safeSlot,
          fileName: path.basename(filePath),
          size: st.size,
          mtimeMs: st.mtimeMs,
          data,
        };
      }
    } catch {
      // Skip unreadable candidate
    }
  }
  return best;
}

export function readSaveBundle(gameDir: string): SaveBundle {
  const meta = listSaveSlots(gameDir);
  const slots: Record<string, SaveSlotData> = {};
  for (const item of meta.slots) {
    const rec = readSaveSlot(gameDir, item.slot);
    if (rec) {
      slots[item.slot] = rec;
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

function writeAtomicSaveFile(filePath: string, data: string): fs.Stats {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmpPath, data, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Windows fallback if file is transiently scanned by AV or opened by NW.js
    try {
      fs.writeFileSync(filePath, data, 'utf8');
    } finally {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
    }
  }
  return fs.statSync(filePath);
}

export function writeSaveSlot(gameDir: string, slot: string, data: string): SaveSlotMeta {
  if (!isValidSavePayload(data)) {
    throw new Error('存檔內容格式錯誤或為空白');
  }
  const byteLen = Buffer.byteLength(data, 'utf8');
  if (byteLen > MAX_SAVE_PAYLOAD_BYTES) {
    throw new Error('存檔資料超過大小上限 (16MB)');
  }
  const { saveDir, mirrorDirs, ext } = resolveSaveLocations(gameDir);
  const safeSlot = validateSaveSlotName(slot);
  fs.mkdirSync(saveDir, { recursive: true });
  const filePath = resolveSlotFilePath(saveDir, safeSlot, ext);
  const st = writeAtomicSaveFile(filePath, data);

  // Mirror to any OTHER existing save folder (e.g. MV games where both <game>/www/save and <game>/save exist)
  // so launching Game.exe directly from the PC folder ALWAYS reads the exact same latest save.
  for (const extraDir of mirrorDirs) {
    try {
      if (fs.existsSync(extraDir) && fs.statSync(extraDir).isDirectory()) {
        const extraPath = resolveSlotFilePath(extraDir, safeSlot, ext);
        writeAtomicSaveFile(extraPath, data);
      }
    } catch {
      // Non-fatal mirror failure
    }
  }

  return {
    slot: safeSlot,
    fileName: path.basename(filePath),
    size: st.size,
    mtimeMs: st.mtimeMs,
  };
}

export function deleteSaveSlot(gameDir: string, slot: string): boolean {
  const { allCandidateDirs, ext } = resolveSaveLocations(gameDir);
  const safeSlot = validateSaveSlotName(slot);
  let removed = false;
  for (const dir of allCandidateDirs) {
    const filePath = findExistingSlotFile(dir, safeSlot, ext);
    if (filePath) {
      try {
        fs.unlinkSync(filePath);
        removed = true;
      } catch {
        // Ignore
      }
    }
  }
  return removed;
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
  patchedUtf8ExtraPaths: string[] = [],
): string {
  const safeGid = JSON.stringify(gid);
  const safeEngine = JSON.stringify(engine);
  const safeInstanceId = JSON.stringify(instanceId || '');
  return `/* FapTool Bidirectional Host <-> Device Save Auto-Sync Bridge (Isolated & Non-Destructive) */
(function () {
  "use strict";
  if (window.__FAPTOOL_SAVE_SYNC__) return;

  // Browser-safe NW.js / Node require() compatibility shim for web/mobile RPG Maker MV/MZ play.
  // Prevents desktop-only plugins (e.g. DRS_AllDataExtractor.js, NWjs helpers, Steam/Greenworks wrappers)
  // that call require("fs") / require("path") / process.mainModule at top-level from crashing with
  // ReferenceError: require is not defined — while keeping Utils.isNwjs() === false!
  // (RPG Maker MV/MZ checks 'typeof require === "function" && typeof process === "object"'; using a
  //  callable function for window.process makes typeof process === "function" -> Utils.isNwjs() stays false!)
  try {
    if (typeof window.require === "undefined") {
      var _ftNormPath = function (p) {
        var s = String(p || "").replace(/\\\\/g, "/").replace(/\\/+/g, "/");
        var isAbs = s.charAt(0) === "/";
        var parts = s.split("/");
        var out = [];
        for (var i = 0; i < parts.length; i++) {
          var seg = parts[i];
          if (!seg || seg === ".") continue;
          if (seg === "..") {
            if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
            else if (!isAbs) out.push("..");
          } else {
            out.push(seg);
          }
        }
        return (isAbs ? "/" : "") + out.join("/");
      };
      var _ftPathShim = {
        sep: "/",
        delimiter: ":",
        normalize: function (p) { return _ftNormPath(p) || "."; },
        isAbsolute: function (p) { return _ftNormPath(p).charAt(0) === "/"; },
        dirname: function (p) {
          var s = _ftNormPath(p).replace(/\\/+$/, "");
          var i = s.lastIndexOf("/");
          if (i < 0) return ".";
          return i === 0 ? "/" : s.slice(0, i);
        },
        basename: function (p, ext) {
          var s = _ftNormPath(p).replace(/\\/+$/, "");
          var i = s.lastIndexOf("/");
          var b = i >= 0 ? s.slice(i + 1) : s;
          if (ext && b.slice(-ext.length) === ext) b = b.slice(0, -ext.length);
          return b;
        },
        extname: function (p) {
          var b = _ftPathShim.basename(p);
          var i = b.lastIndexOf(".");
          return i > 0 ? b.slice(i) : "";
        },
        join: function () {
          var parts = [];
          for (var i = 0; i < arguments.length; i++) {
            var seg = String(arguments[i] || "");
            if (seg) parts.push(seg);
          }
          return _ftNormPath(parts.join("/")) || ".";
        },
        resolve: function () {
          var joined = _ftPathShim.join.apply(null, arguments);
          return joined.charAt(0) === "/" ? joined : "/" + joined;
        },
        relative: function (_from, to) { return _ftNormPath(to); },
        parse: function (p) {
          var dir = _ftPathShim.dirname(p);
          var base = _ftPathShim.basename(p);
          var ext = _ftPathShim.extname(p);
          return { root: "/", dir: dir, base: base, ext: ext, name: ext ? base.slice(0, -ext.length) : base };
        }
      };
      _ftPathShim.posix = _ftPathShim;
      _ftPathShim.win32 = _ftPathShim;

      var _ftGameBaseUrl = (function () {
        try {
          var pn = (typeof location !== "undefined" && location.pathname) ? String(location.pathname) : "/";
          var idx = pn.lastIndexOf("/");
          return idx >= 0 ? pn.slice(0, idx + 1) : "/";
        } catch (_) {
          return "/";
        }
      })();
      var _ftMemFs = Object.create(null);
      var _ftExistsCache = Object.create(null);
      var _ftReadCache = Object.create(null);
      var _ftRpgmArrayJsonRe = /(?:^|\\/)(?:actors|classes|skills|items|weapons|armors|enemies|troops|states|animations|tilesets|commonevents|mapinfos)\\.json$/i;

      var _ftMakeBuffer = function (str) {
        var s = String(str == null ? "" : str);
        var bytes;
        if (typeof TextEncoder !== "undefined") {
          bytes = new TextEncoder().encode(s);
        } else if (typeof Uint8Array !== "undefined") {
          bytes = new Uint8Array(s.length);
          for (var i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i) & 0xff;
        } else {
          return s;
        }
        try {
          Object.defineProperty(bytes, "toString", {
            value: function (enc) {
              if (enc === "base64" && typeof btoa === "function") {
                var bin = "";
                for (var j = 0; j < bytes.length; j++) bin += String.fromCharCode(bytes[j]);
                return btoa(bin);
              }
              return s;
            },
            configurable: true,
            writable: true
          });
        } catch (_) {}
        return bytes;
      };

      var _ftWantsText = function (opt) {
        return typeof opt === "string" || Boolean(opt && typeof opt === "object" && opt.encoding);
      };

      var _ftMemKey = function (p) {
        var n = _ftNormPath(p).replace(/^file:\\/+/i, "/");
        if (n.indexOf(_ftGameBaseUrl) === 0 && _ftGameBaseUrl.length > 1) {
          n = n.slice(_ftGameBaseUrl.length);
        }
        return n.replace(/^\\/+/, "");
      };

      var _ftResolveGameUrls = function (p) {
        var raw = String(p || "").trim();
        if (!raw || /^https?:\\/\\//i.test(raw)) return [];
        var norm = _ftNormPath(raw.replace(/^file:\\/+/i, "/"));
        if (!norm || norm === "/" || norm === ".") return [];
        var urls = [];
        var addUrl = function (u) {
          if (u && urls.indexOf(u) === -1) urls.push(u);
        };
        if (_ftGameBaseUrl.length > 1 && norm.indexOf(_ftGameBaseUrl) === 0) {
          addUrl(norm);
        } else {
          var rel = norm.replace(/^\\/+/, "");
          if (rel.indexOf("..") !== 0) {
            addUrl(_ftGameBaseUrl + rel);
            if (/^www\\//i.test(rel)) {
              addUrl(_ftGameBaseUrl + rel.slice(4));
            }
          }
        }
        return urls;
      };

      var _ftFetchTextSync = function (p) {
        var key = _ftMemKey(p);
        if (Object.prototype.hasOwnProperty.call(_ftMemFs, key)) {
          return { found: true, text: _ftMemFs[key] };
        }
        if (Object.prototype.hasOwnProperty.call(_ftReadCache, key)) {
          return _ftReadCache[key];
        }
        if (typeof XMLHttpRequest === "undefined") {
          return { found: false, text: "" };
        }
        var urls = _ftResolveGameUrls(p);
        for (var i = 0; i < urls.length; i++) {
          try {
            var xhr = new XMLHttpRequest();
            xhr.open("GET", urls[i], false);
            xhr.send(null);
            if (xhr.status >= 200 && xhr.status < 300) {
              var txt = typeof xhr.responseText === "string" ? xhr.responseText : "";
              if (/\\.json$/i.test(key) && txt.charCodeAt(0) === 0xfeff) {
                txt = txt.slice(1);
              }
              var hit = { found: true, text: txt };
              _ftReadCache[key] = hit;
              _ftExistsCache[key] = true;
              return hit;
            }
          } catch (_) {}
        }
        var miss = { found: false, text: "" };
        _ftReadCache[key] = miss;
        return miss;
      };

      var _ftReadFileSyncImpl = function (p, opt) {
        var key = _ftMemKey(p);
        var res = _ftFetchTextSync(p);
        var text = res.text;
        if (!res.found && /\\.json$/i.test(key)) {
          // Safe fallback for missing desktop-only JSON files so uncaught JSON.parse(fs.readFileSync(...)) never crashes
          text = _ftRpgmArrayJsonRe.test(key) ? "[]" : "{}";
        }
        return _ftWantsText(opt) ? text : _ftMakeBuffer(text);
      };

      var _ftExistsSyncImpl = function (p) {
        var key = _ftMemKey(p);
        if (!key) return false;
        if (Object.prototype.hasOwnProperty.call(_ftMemFs, key)) return true;
        if (Object.prototype.hasOwnProperty.call(_ftExistsCache, key)) return _ftExistsCache[key];
        if (typeof XMLHttpRequest === "undefined") return false;
        var urls = _ftResolveGameUrls(p);
        for (var i = 0; i < urls.length; i++) {
          try {
            var xhr = new XMLHttpRequest();
            xhr.open("HEAD", urls[i], false);
            xhr.send(null);
            if (xhr.status >= 200 && xhr.status < 300) {
              _ftExistsCache[key] = true;
              return true;
            }
          } catch (_) {}
        }
        _ftExistsCache[key] = false;
        return false;
      };

      var _ftEmptyStat = function () {
        return {
          isFile: function () { return false; },
          isDirectory: function () { return false; },
          isSymbolicLink: function () { return false; },
          size: 0,
          mtimeMs: 0,
          mtime: new Date(0)
        };
      };
      var _ftNoopCb = function (args, val) {
        var last = args.length > 0 ? args[args.length - 1] : null;
        if (typeof last === "function") {
          try { last(null, val); } catch (_) {}
        }
      };
      var _ftFsShim = {
        existsSync: _ftExistsSyncImpl,
        readdirSync: function (dir) {
          var prefix = _ftMemKey(dir).replace(/\\/+$/, "");
          var out = [];
          var keys = Object.keys(_ftMemFs);
          for (var i = 0; i < keys.length; i++) {
            var k = keys[i];
            if (!prefix) {
              var top = k.split("/")[0];
              if (top && out.indexOf(top) === -1) out.push(top);
            } else if (k.indexOf(prefix + "/") === 0) {
              var rest = k.slice(prefix.length + 1).split("/")[0];
              if (rest && out.indexOf(rest) === -1) out.push(rest);
            }
          }
          return out;
        },
        readFileSync: _ftReadFileSyncImpl,
        writeFileSync: function (p, data) {
          var key = _ftMemKey(p);
          if (!key) return;
          _ftMemFs[key] = typeof data === "string" ? data : String(data == null ? "" : data);
          _ftExistsCache[key] = true;
          delete _ftReadCache[key];
        },
        appendFileSync: function (p, data) {
          var key = _ftMemKey(p);
          if (!key) return;
          var prev = Object.prototype.hasOwnProperty.call(_ftMemFs, key) ? _ftMemFs[key] : "";
          _ftMemFs[key] = prev + (typeof data === "string" ? data : String(data == null ? "" : data));
          _ftExistsCache[key] = true;
          delete _ftReadCache[key];
        },
        mkdirSync: function () {},
        unlinkSync: function (p) {
          var key = _ftMemKey(p);
          delete _ftMemFs[key];
          delete _ftExistsCache[key];
          delete _ftReadCache[key];
        },
        rmdirSync: function () {},
        rmSync: function (p) {
          var key = _ftMemKey(p);
          delete _ftMemFs[key];
          delete _ftExistsCache[key];
          delete _ftReadCache[key];
        },
        renameSync: function (oldP, newP) {
          var ok = _ftMemKey(oldP);
          var nk = _ftMemKey(newP);
          if (Object.prototype.hasOwnProperty.call(_ftMemFs, ok) && nk) {
            _ftMemFs[nk] = _ftMemFs[ok];
            delete _ftMemFs[ok];
            _ftExistsCache[nk] = true;
            delete _ftExistsCache[ok];
            delete _ftReadCache[ok];
            delete _ftReadCache[nk];
          }
        },
        copyFileSync: function (srcP, dstP) {
          var res = _ftFetchTextSync(srcP);
          var dk = _ftMemKey(dstP);
          if (res.found && dk) {
            _ftMemFs[dk] = res.text;
            _ftExistsCache[dk] = true;
            delete _ftReadCache[dk];
          }
        },
        chmodSync: function () {},
        accessSync: function () {},
        statSync: function (p) {
          var exists = _ftExistsSyncImpl(p);
          return {
            isFile: function () { return exists; },
            isDirectory: function () { return false; },
            isSymbolicLink: function () { return false; },
            size: exists ? _ftFetchTextSync(p).text.length : 0,
            mtimeMs: exists ? Date.now() : 0,
            mtime: exists ? new Date() : new Date(0)
          };
        },
        lstatSync: _ftEmptyStat,
        realpathSync: function (p) { return _ftNormPath(p); },
        readFile: function (p, opt) {
          var val = _ftReadFileSyncImpl(p, typeof opt === "function" ? undefined : opt);
          _ftNoopCb(arguments, val);
        },
        writeFile: function (p, data) {
          _ftFsShim.writeFileSync(p, data);
          _ftNoopCb(arguments, undefined);
        },
        appendFile: function (p, data) {
          _ftFsShim.appendFileSync(p, data);
          _ftNoopCb(arguments, undefined);
        },
        readdir: function (dir) { _ftNoopCb(arguments, _ftFsShim.readdirSync(dir)); },
        mkdir: function () { _ftNoopCb(arguments, undefined); },
        unlink: function (p) { _ftFsShim.unlinkSync(p); _ftNoopCb(arguments, undefined); },
        stat: function (p) { _ftNoopCb(arguments, _ftFsShim.statSync(p)); },
        access: function () { _ftNoopCb(arguments, undefined); },
        exists: function (p, cb) { if (typeof cb === "function") try { cb(_ftExistsSyncImpl(p)); } catch (_) {} },
        createReadStream: function () { return { on: function () { return this; }, pipe: function (d) { return d; }, close: function () {} }; },
        createWriteStream: function () { return { on: function () { return this; }, write: function () { return true; }, end: function () {}, close: function () {} }; },
        promises: {
          readFile: function (p, opt) { return Promise.resolve(_ftReadFileSyncImpl(p, opt)); },
          writeFile: function (p, data) { _ftFsShim.writeFileSync(p, data); return Promise.resolve(); },
          appendFile: function (p, data) { _ftFsShim.appendFileSync(p, data); return Promise.resolve(); },
          readdir: function (dir) { return Promise.resolve(_ftFsShim.readdirSync(dir)); },
          mkdir: function () { return Promise.resolve(); },
          unlink: function (p) { _ftFsShim.unlinkSync(p); return Promise.resolve(); },
          stat: function (p) { return Promise.resolve(_ftFsShim.statSync(p)); },
          access: function () { return Promise.resolve(); }
        }
      };

      var _ftOsShim = {
        platform: function () { return "browser"; },
        type: function () { return "Browser"; },
        release: function () { return ""; },
        arch: function () { return "x64"; },
        homedir: function () { return "/"; },
        tmpdir: function () { return "/tmp"; },
        hostname: function () { return "localhost"; },
        cpus: function () { return []; },
        EOL: "\\n"
      };

      var _ftNwWin = {
        title: (typeof document !== "undefined" && document.title) ? document.title : "",
        isFullscreen: false,
        x: 0, y: 0,
        width: typeof window !== "undefined" ? (window.innerWidth || 816) : 816,
        height: typeof window !== "undefined" ? (window.innerHeight || 624) : 624,
        show: function () {}, hide: function () {}, focus: function () {}, blur: function () {},
        close: function () {}, maximize: function () {}, unmaximize: function () {},
        minimize: function () {}, restore: function () {},
        enterFullscreen: function () {}, leaveFullscreen: function () {}, toggleFullscreen: function () {},
        on: function () { return _ftNwWin; }, once: function () { return _ftNwWin; },
        removeListener: function () { return _ftNwWin; }, off: function () { return _ftNwWin; },
        setResizable: function () {}, resizeTo: function () {}, moveTo: function () {},
        setPosition: function () {}, setMinimumSize: function () {}, setMaximumSize: function () {},
        showDevTools: function () {}, closeDevTools: function () {},
        cookies: { getAll: function (_d, cb) { if (typeof cb === "function") cb([]); } }
      };
      var _ftNwGuiShim = {
        Window: { get: function () { return _ftNwWin; } },
        App: { argv: [], fullArgv: [], dataPath: "/", manifest: {}, quit: function () {}, closeAllWindows: function () {}, clearCache: function () {} },
        Shell: { openExternal: function () {}, openItem: function () {}, showItemInFolder: function () {} },
        Clipboard: { get: function () { return { get: function () { return ""; }, set: function () {}, clear: function () {} }; } },
        Screen: { Init: function () {}, screens: [] },
        Menu: function () { this.items = []; this.append = function () {}; },
        MenuItem: function () {}
      };

      var _ftZlibShim = {
        deflateSync: function (d) { return d || ""; },
        inflateSync: function (d) { return d || ""; },
        gzipSync: function (d) { return d || ""; },
        gunzipSync: function (d) { return d || ""; }
      };

      var _ftChildProcShim = {
        exec: function () { _ftNoopCb(arguments, ""); return { on: function () {} }; },
        execSync: function () { return ""; },
        spawn: function () { return { on: function () {}, stdout: { on: function () {} }, stderr: { on: function () {} }, kill: function () {} }; },
        spawnSync: function () { return { status: 0, stdout: "", stderr: "" }; }
      };

      var _ftModuleMap = {
        fs: _ftFsShim,
        "node:fs": _ftFsShim,
        path: _ftPathShim,
        "node:path": _ftPathShim,
        os: _ftOsShim,
        "node:os": _ftOsShim,
        "nw.gui": _ftNwGuiShim,
        zlib: _ftZlibShim,
        "node:zlib": _ftZlibShim,
        child_process: _ftChildProcShim,
        "node:child_process": _ftChildProcShim,
        events: { EventEmitter: function () { this.on = function () { return this; }; this.emit = function () { return false; }; } }
      };

      var _ftRequire = function (modName) {
        var key = String(modName || "").trim();
        if (Object.prototype.hasOwnProperty.call(_ftModuleMap, key)) {
          return _ftModuleMap[key];
        }
        return {};
      };
      _ftRequire.__faptoolBrowserShim = true;
      window.require = _ftRequire;
      window.__FAPTOOL_BROWSER_REQUIRE_SHIM__ = true;

      if (typeof window.process === "undefined") {
        // Callable function so typeof process === "function" (keeping Utils.isNwjs() false in MV/MZ core)
        // while still safely serving process.mainModule.filename, process.cwd(), and process.env.
        var _ftProcessShim = function () {};
        _ftProcessShim.mainModule = { filename: "/index.html" };
        _ftProcessShim.cwd = function () { return "/"; };
        _ftProcessShim.env = {};
        _ftProcessShim.argv = [];
        _ftProcessShim.versions = {};
        _ftProcessShim.platform = "browser";
        _ftProcessShim.nextTick = function (fn) { if (typeof fn === "function") setTimeout(fn, 0); };
        _ftProcessShim.__faptoolBrowserShim = true;
        window.process = _ftProcessShim;
      }
    }
  } catch (_) {}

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

  function safeTrunc(str, maxLen) {
    var s = String(str == null ? "" : str);
    return s.length > maxLen ? s.slice(0, maxLen) + "...(truncated)" : s;
  }

  function collectRpgmRuntimeContext() {
    var lines = [];
    try {
      var sm = window.SceneManager;
      if (sm && sm._scene && sm._scene.constructor && sm._scene.constructor.name) {
        lines.push("Scene: " + sm._scene.constructor.name);
      }
    } catch (_) {}

    try {
      var gm = window.$gameMap;
      if (gm && typeof gm.mapId === "function") {
        lines.push("MapId: " + gm.mapId());
      }
      var interp = gm && gm._interpreter;
      var depth = 0;
      while (interp && interp._childInterpreter && depth < 6) {
        interp = interp._childInterpreter;
        depth++;
      }
      if (interp && Array.isArray(interp._list) && interp._list.length > 0) {
        var idx = Number(interp._index || 0);
        lines.push(
          "ActiveInterpreter(depth=" + depth + "): mapId=" + (interp._mapId || 0) +
          ", eventId=" + (interp._eventId || 0) +
          ", index=" + idx + "/" + interp._list.length
        );
        var from = Math.max(0, idx - 5);
        var to = Math.min(interp._list.length - 1, idx + 8);
        lines.push("NearbyCommands:");
        for (var ci = from; ci <= to; ci++) {
          var cmd = interp._list[ci];
          if (!cmd) continue;
          var mark = ci === idx ? ">> " : "   ";
          var pStr = "";
          try { pStr = safeTrunc(JSON.stringify(cmd.parameters), 220); } catch (_) { pStr = "[unserializable]"; }
          lines.push(mark + "[" + ci + "] code=" + cmd.code + " params=" + pStr);
        }
      }
    } catch (_) {}

    try {
      var gmsg = window.$gameMessage;
      if (gmsg) {
        if (gmsg._speakerName) lines.push("MessageSpeaker: " + safeTrunc(gmsg._speakerName, 80));
        if (Array.isArray(gmsg._texts) && gmsg._texts.length > 0) {
          lines.push("MessageTexts: " + safeTrunc(JSON.stringify(gmsg._texts.slice(0, 8)), 400));
        }
      }
    } catch (_) {}

    try {
      var em = (typeof $externMessage !== "undefined" ? $externMessage : window.$externMessage);
      if (em) {
        var mapObj = em._map;
        var mapKeys = mapObj && typeof mapObj === "object" ? Object.keys(mapObj) : [];
        lines.push(
          "ExternMessage: path=" + String(em.CsvFilePath || "") +
          ", encode=" + String(em.CsvFileEncode || "") +
          ", mapKeys=" + mapKeys.length
        );
        var unclosed = [];
        for (var ki = 0; ki < mapKeys.length && unclosed.length < 5; ki++) {
          var mk = mapKeys[ki];
          var mv = mapObj[mk];
          var flat = Array.isArray(mv) ? mv.join("\\n") : (typeof mv === "string" ? mv : "");
          if (flat && /(?:^|\\r?\\n)\\s*:script(?:[\\s\\[;=(/]|$)/i.test(flat)) {
            var sLines = flat.split(/\\r?\\n/);
            var open = false;
            for (var si = 0; si < sLines.length; si++) {
              var st = sLines[si].trim();
              if (!open && /^:script(?:[\\s\\[;=(/]|$)/i.test(st)) open = true;
              else if (open && /^:end(?:[\\s\\[;=(/]|$)/i.test(st)) open = false;
            }
            if (open) unclosed.push(mk + " => " + safeTrunc(flat, 180));
          }
        }
        if (unclosed.length > 0) {
          lines.push("ExternMessageUnclosedScripts(" + unclosed.length + "): " + unclosed.join(" | "));
        }
      }
    } catch (_) {}

    try {
      var pl = window.$plugins;
      if (Array.isArray(pl)) {
        var activePl = [];
        for (var pi = 0; pi < pl.length; pi++) {
          if (pl[pi] && pl[pi].status && pl[pi].name) activePl.push(pl[pi].name);
        }
        lines.push("ActivePlugins(" + activePl.length + "): " + activePl.join(", "));
      }
    } catch (_) {}

    try {
      var uns = window.__ftUntranslatedSamples;
      if (Array.isArray(uns) && uns.length > 0) {
        lines.push("UntranslatedSamples(" + uns.length + "):");
        for (var ui = 0; ui < Math.min(uns.length, 25); ui++) {
          lines.push("  - " + safeTrunc(uns[ui], 140));
        }
      }
    } catch (_) {}

    return lines.join("\\n");
  }

  window.__ftCollectRuntimeDiagnostics = collectRpgmRuntimeContext;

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
      if (n !== "Diagnostics" && sig === reportedErrorSig) return;
      reportedErrorSig = sig;
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({
          type: "faptool-game-error",
          name: n,
          message: m,
          stack: s.slice(0, 7500),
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

  // Intercept window.alert (e.g. plugin script errors like "スクリプトが :endタグ で閉じられていません。")
  // so exact plugin file/line stack trace + active event interpreter + ExternMessage state are captured.
  try {
    if (typeof window.alert === "function" && !window.alert.__faptoolAlertTracked) {
      var _origAlert = window.alert;
      var trackedAlert = function (msg) {
        try {
          var alertText = msg === undefined ? "" : String(msg);
          var trace = "";
          try { trace = String(new Error("Alert: " + alertText).stack || ""); } catch (_) {}
          var ctx = collectRpgmRuntimeContext();
          var fullDetail = trace + (ctx ? "\\n\\n--- RPGM 執行期上下文 ---\\n" + ctx : "");
          forwardBootError("Alert", alertText, fullDetail, "", 0, 0);
        } catch (_) {}
        return _origAlert.apply(window, arguments);
      };
      trackedAlert.__faptoolAlertTracked = true;
      window.alert = trackedAlert;
    }
  } catch (_) {}

  try {
    window.addEventListener("message", function (ev) {
      if (ev.origin !== window.location.origin) return;
      if (ev.data && ev.data.type === "faptool-request-diagnostics") {
        var ctx = collectRpgmRuntimeContext();
        forwardBootError("Diagnostics", "即時執行期與漏翻診斷報告", ctx || "(尚無執行期資料)", "", 0, 0);
      }
    });
  } catch (_) {}

  function mvIdToSlot(savefileId) {
    if (typeof savefileId === "string") {
      var trimmed = savefileId.trim();
      var cleaned = trimmed.replace(/^RPG\\s+/i, "").replace(/\\s+/g, "_").toLowerCase();
      if (cleaned === "config" || cleaned === "global") return cleaned;
      if (/^file\\d+$/.test(cleaned)) return cleaned;
      var s = sanitizeSlot(trimmed);
      if (s) return s;
    }
    if (savefileId === -1) return "config";
    if (savefileId === 0) return "global";
    if (typeof savefileId === "number" && savefileId < -1) {
      try {
        var SM = window.StorageManager;
        if (SM && typeof SM.webStorageKey === "function") {
          var keyStr = String(SM.webStorageKey(savefileId) || "").trim();
          var m = /^RPG\\s+([a-zA-Z0-9_-]+)$/i.exec(keyStr);
          if (m && m[1]) return m[1].toLowerCase();
        }
      } catch (_) {}
      return "slot_" + String(Math.abs(savefileId));
    }
    return "file" + String(savefileId);
  }

  function sanitizeSlot(name) {
    var s = String(name || "").trim().replace(/^rmmzsave\\.[^.]+\\./i, "");
    if (
      !/^[a-zA-Z0-9_-](?:[a-zA-Z0-9_.-]{0,62}[a-zA-Z0-9_-])?$/.test(s) ||
      s.indexOf("..") !== -1 ||
      /\\.(?:rmmzsave|rpgsave)$/i.test(s)
    ) {
      return "";
    }
    return s;
  }

  function resolveStoredSlotKey(slot) {
    if (!slot) return "";
    if (Object.prototype.hasOwnProperty.call(slotStore, slot)) return slot;
    var lower = slot.toLowerCase();
    var keys = Object.keys(slotStore);
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].toLowerCase() === lower) return keys[i];
    }
    return slot;
  }

  var bootedSyncDone = false;
  var lastHostMetaMtime = 0;
  var lastHostMetaCount = -1;
  var lastFocusSyncAt = 0;
  var KEEPALIVE_SAFE_LIMIT = 48 * 1024; // Browsers reject fetch({ keepalive: true }) above 64 KiB!

  function refreshGameSaveCaches() {
    syncForageKeys();
    try {
      var DM = window.DataManager;
      var SM = window.StorageManager;
      var SceneMgr = window.SceneManager;
      var hasDataSys = Boolean(window.$dataSystem);

      // RPG Maker MZ caches DataManager._globalInfo once at boot; reload it so PC saves appear immediately
      if (DM && typeof DM.loadGlobalInfo === "function" && SM && typeof SM.saveToForage === "function" && hasDataSys) {
        try {
          var p = DM.loadGlobalInfo();
          if (p && typeof p.then === "function") {
            p.then(function () { refreshActiveSaveSceneUi(); }).catch(function () {});
          } else {
            refreshActiveSaveSceneUi();
          }
          return;
        } catch (_) {}
      }
      refreshActiveSaveSceneUi();
    } catch (_) {}
  }

  function refreshActiveSaveSceneUi() {
    try {
      var SceneMgr = window.SceneManager;
      var scene = SceneMgr && SceneMgr._scene;
      if (!scene) return;
      if (scene._commandWindow && typeof scene._commandWindow.refresh === "function") {
        scene._commandWindow.refresh();
      }
      if (scene._listWindow && typeof scene._listWindow.refresh === "function") {
        scene._listWindow.refresh();
      }
    } catch (_) {}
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
        bootedSyncDone = true;
        return true;
      }
    } catch (_) {}
    bootedSyncDone = true;
    return false;
  }

  function applyBundle(payload, replaceMissing) {
    if (!payload || !payload.slots) return;
    if (INSTANCE_ID && payload.instanceId && payload.instanceId !== INSTANCE_ID) return;
    var incoming = payload.slots;
    var changed = false;

    if (replaceMissing) {
      var oldKeys = Object.keys(slotStore);
      for (var r = 0; r < oldKeys.length; r++) {
        if (!incoming[oldKeys[r]] && !pendingOps[oldKeys[r]]) {
          delete slotStore[oldKeys[r]];
          changed = true;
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
      var incomingMtime = Number(rec.mtimeMs || 0);
      var curMtime = cur ? Number(cur.serverMtimeMs || cur.mtimeMs || 0) : 0;
      if (!cur || incomingMtime >= curMtime || cur.data !== rec.data) {
        if (!cur || cur.data !== rec.data) changed = true;
        slotStore[k] = {
          data: rec.data,
          mtimeMs: incomingMtime || Date.now(),
          serverMtimeMs: incomingMtime
        };
      }
    }
    if (typeof payload.latestMtimeMs === "number") {
      lastHostMetaMtime = payload.latestMtimeMs;
    }
    lastHostMetaCount = Object.keys(slotStore).length;
    syncForageKeys();
    if (changed && bootedSyncDone) {
      refreshGameSaveCaches();
    }
    lastSyncedAt = Date.now();
    notifyHost("synced", "已與電腦同步 " + Object.keys(slotStore).length + " 個存檔");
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

  function checkHostUpdatesLight() {
    if (revoked || syncing || Object.keys(pendingOps).length > 0) return Promise.resolve(false);
    if (typeof fetch !== "function") return Promise.resolve(false);
    return fetch(API_BASE, {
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
      .then(function (meta) {
        if (!meta) return false;
        var hostMtime = Number(meta.latestMtimeMs || 0);
        var hostCount = Array.isArray(meta.slots) ? meta.slots.length : 0;
        if (hostMtime > lastHostMetaMtime || hostCount !== lastHostMetaCount) {
          return pullBundleAsync();
        }
        return false;
      })
      .catch(function () {
        return false;
      });
  }

  function pushSlotToPc(slot, data, opts) {
    if (revoked) return Promise.resolve(false);
    var safeSlot = sanitizeSlot(slot);
    if (!safeSlot || !isValidPayload(data)) return Promise.resolve(false);
    var prevServerMtime = slotStore[safeSlot] ? Number(slotStore[safeSlot].serverMtimeMs || 0) : 0;
    slotStore[safeSlot] = {
      data: data,
      mtimeMs: Date.now(),
      serverMtimeMs: prevServerMtime
    };
    syncForageKeys();
    pendingOps[safeSlot] = {
      op: "put",
      data: data,
      baseMtimeMs: prevServerMtime,
      force: opts && opts.force !== undefined ? Boolean(opts.force) : true
    };
    notifyHost("syncing", "正在寫回電腦存檔 " + safeSlot + "...");
    return flushPending();
  }

  function deleteSlotOnPc(slot) {
    if (revoked) return Promise.resolve(false);
    var safeSlot = sanitizeSlot(slot);
    if (!safeSlot) return Promise.resolve(false);
    delete slotStore[safeSlot];
    syncForageKeys();
    pendingOps[safeSlot] = { op: "del" };
    notifyHost("syncing", "正在同步刪除電腦存檔 " + safeSlot + "...");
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
          var latestServerMtime = (slotStore[slot] && slotStore[slot].serverMtimeMs) ? slotStore[slot].serverMtimeMs : (task.baseMtimeMs || 0);
          var bodyStr = JSON.stringify({
            data: task.data,
            baseMtimeMs: latestServerMtime,
            force: Boolean(task.force)
          });
          var fetchOpts = {
            method: "PUT",
            credentials: "same-origin",
            headers: buildHeaders({ "Content-Type": "application/json" }),
            body: bodyStr
          };
          // Only attach keepalive for small payloads (< 48 KiB) so large RPG Maker saves never fail Chrome/Safari's 64 KiB keepalive cap!
          if (bodyStr.length <= KEEPALIVE_SAFE_LIMIT) {
            fetchOpts.keepalive = true;
          }
          return fetch(API_BASE + "/" + encodeURIComponent(slot), fetchOpts).then(function (res) {
            if (res.status === 401) {
              handleRevoked();
              throw new Error("REVOKED");
            }
            if (res.status === 409) {
              return res.json().then(function (conflict) {
                if (pendingOps[slot] === task) delete pendingOps[slot];
                if (conflict && conflict.latest && typeof conflict.latest.data === "string") {
                  slotStore[slot] = {
                    data: conflict.latest.data,
                    mtimeMs: conflict.latest.mtimeMs || Date.now(),
                    serverMtimeMs: conflict.latest.mtimeMs || 0
                  };
                  refreshGameSaveCaches();
                }
                notifyHost("synced", "偵測到電腦端已有更新存檔，已保留最新版本");
              });
            }
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.json().then(function (meta) {
              if (pendingOps[slot] === task) delete pendingOps[slot];
              if (slotStore[slot] && meta && meta.mtimeMs) {
                slotStore[slot].mtimeMs = meta.mtimeMs;
                slotStore[slot].serverMtimeMs = meta.mtimeMs;
                if (meta.mtimeMs > lastHostMetaMtime) lastHostMetaMtime = meta.mtimeMs;
              }
              lastHostMetaCount = Object.keys(slotStore).length;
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
            lastHostMetaCount = Object.keys(slotStore).length;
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
        notifyHost("synced", "存檔已自動寫回電腦資料夾");
        if (Object.keys(pendingOps).length > 0) return flushPending();
        return true;
      })
      .catch(function () {
        syncing = false;
        activeFlushPromise = null;
        if (!revoked) notifyHost("offline", "待重新連線後自動補傳至電腦");
        return false;
      });
    return activeFlushPromise;
  }

  function flushPendingOnUnload() {
    if (revoked) return;
    var slots = Object.keys(pendingOps);
    if (slots.length === 0) return;
    for (var i = 0; i < slots.length; i++) {
      var slot = slots[i];
      var task = pendingOps[slot];
      if (!task) continue;
      try {
        var url = API_BASE + "/" + encodeURIComponent(slot);
        if (task.op === "put") {
          var bodyStr = JSON.stringify({ data: task.data, baseMtimeMs: 0, force: true });
          if (bodyStr.length <= KEEPALIVE_SAFE_LIMIT && typeof fetch === "function") {
            fetch(url, {
              method: "PUT",
              credentials: "same-origin",
              keepalive: true,
              headers: buildHeaders({ "Content-Type": "application/json" }),
              body: bodyStr
            }).catch(function () {});
          } else if (typeof XMLHttpRequest === "function") {
            var xhr = new XMLHttpRequest();
            xhr.open("PUT", url, false);
            xhr.setRequestHeader("Content-Type", "application/json");
            xhr.setRequestHeader("X-Requested-With", "FapTool");
            if (INSTANCE_ID) xhr.setRequestHeader("X-FapTool-Instance", INSTANCE_ID);
            xhr.send(bodyStr);
          }
          delete pendingOps[slot];
        } else if (task.op === "del" && typeof fetch === "function") {
          fetch(url, {
            method: "DELETE",
            credentials: "same-origin",
            keepalive: true,
            headers: buildHeaders()
          }).catch(function () {});
          delete pendingOps[slot];
        }
      } catch (_) {}
    }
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
            try {
              var fk = SM.forageKey(slots[i]);
              if (fk) nextKeys.push(fk);
            } catch (_) {
              // $dataSystem may still be null during early Scene_Boot; retry safely later
              return;
            }
          }
        }
        SM._forageKeys = nextKeys;
      }
    } catch (_) {}
  }

  function installStorageHooks() {
    var SM = window.StorageManager;
    if (!SM || SM.__faptoolHooked) {
      return Boolean(SM && SM.__faptoolHooked);
    }
    var isMz = typeof SM.saveToForage === "function" || typeof SM.saveZip === "function";
    var isMv = typeof SM.saveToWebStorage === "function" && typeof SM.loadFromWebStorage === "function";
    // Ignore the browser's built-in Web Storage API window.StorageManager constructor before RPG Maker loads!
    if (!isMz && !isMv) {
      return false;
    }
    SM.__faptoolHooked = true;

    // RPG Maker MZ uses forage / saveZip / loadZip (Promise-based)
    if (isMz) {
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
        var slot = resolveStoredSlotKey(sanitizeSlot(saveName));
        var syncP = slot && isValidPayload(zip) ? pushSlotToPc(slot, zip, { force: true }) : Promise.resolve(true);
        var localP = origSaveToForage && isValidPayload(zip)
          ? origSaveToForage(saveName, zip).catch(function () { return true; })
          : Promise.resolve(true);
        return Promise.all([localP, syncP]).then(function () { return true; });
      };

      SM.loadFromForage = function (saveName) {
        var slot = resolveStoredSlotKey(sanitizeSlot(saveName));
        if (slot && slotStore[slot] && isValidPayload(slotStore[slot].data)) {
          return Promise.resolve(slotStore[slot].data);
        }
        // Match stock RPG Maker MZ rmmz_managers.js StorageManager.loadFromForage / loadFromLocalFile:
        // MUST reject with Error("Savefile not found") when absent or corrupt so StorageManager.loadObject(saveName)
        // triggers .catch(...) instead of resolving null over plugin defaults (e.g. UskAchievementSave.js, DataManager._globalInfo)!
        if (hydratedFromHost || (slot && slotStore[slot])) {
          return Promise.reject(new Error("Savefile not found"));
        }
        if (origLoadFromForage) {
          return Promise.resolve(origLoadFromForage(saveName)).then(function (val) {
            if (!isValidPayload(val)) {
              return Promise.reject(new Error("Savefile not found"));
            }
            return val;
          });
        }
        return Promise.reject(new Error("Savefile not found"));
      };

      if (typeof SM.loadObject === "function" && !SM.loadObject.__faptoolNullGuarded) {
        var origLoadObject = SM.loadObject.bind(SM);
        var guardedLoadObject = function (saveName) {
          return Promise.resolve(origLoadObject(saveName)).then(function (obj) {
            if (obj === null || obj === undefined) {
              return Promise.reject(new Error("Savefile not found"));
            }
            return obj;
          });
        };
        guardedLoadObject.__faptoolNullGuarded = true;
        SM.loadObject = guardedLoadObject;
      }

      SM.forageExists = function (saveName) {
        syncForageKeys();
        var slot = resolveStoredSlotKey(sanitizeSlot(saveName));
        if (slot && slotStore[slot] && isValidPayload(slotStore[slot].data)) return true;
        if (hydratedFromHost) return false;
        return origForageExists ? origForageExists(saveName) : false;
      };

      SM.removeForage = function (saveName) {
        var slot = resolveStoredSlotKey(sanitizeSlot(saveName));
        var syncP = slot ? deleteSlotOnPc(slot) : Promise.resolve(true);
        var localP = origRemoveForage
          ? origRemoveForage(saveName).catch(function () { return true; })
          : Promise.resolve(true);
        return Promise.all([localP, syncP]).then(function () { return true; });
      };
    }

    // RPG Maker MV uses synchronous webStorage methods
    if (isMv) {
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
          pushSlotToPc(slot, compressed, { force: true });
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

  // Hydrate immediately before RPG Maker scripts execute (fall back to async fetch if sync XHR is unavailable)
  if (!pullBundleSync()) {
    pullBundleAsync();
  }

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

  // Track in-flight async boot data fetches (.csv/.tsv/.txt/.json/.xml, e.g. UskCsvLoader.js) before Scene_Boot.start
  // so warm browser caches on fonts/images never let Scene_Boot.start fire before CSV/term tables finish parsing.
  var bootSceneStarted = false;
  var pendingBootDataRequests = 0;
  var bootGateStartMs = Date.now();
  var BOOT_DATA_URL_RE = /\\.(?:csv|tsv|txt|json|xml)(?:\\?|#|$)/i;

  function isBootDataUrl(rawUrl) {
    if (!rawUrl || bootSceneStarted) return false;
    var s = String(rawUrl);
    if (/\\/api\\//i.test(s) || /__r18_save_sync/i.test(s)) return false;
    return BOOT_DATA_URL_RE.test(s);
  }

  function incBootDataPending() {
    pendingBootDataRequests++;
    var released = false;
    var release = function () {
      if (released) return;
      released = true;
      if (pendingBootDataRequests > 0) pendingBootDataRequests--;
    };
    var safetyTimer = setTimeout(release, 5000);
    if (safetyTimer && typeof safetyTimer.unref === "function") safetyTimer.unref();
    return function () {
      clearTimeout(safetyTimer);
      // Defer by 1 macrotask so chained .then(csvText => parseCsv(csvText)) microtasks complete first
      var postParseTimer = setTimeout(release, 0);
      if (postParseTimer && typeof postParseTimer.unref === "function") postParseTimer.unref();
    };
  }

  if (typeof window.fetch === "function" && !window.fetch.__faptoolBootTracked) {
    var _origWindowFetch = window.fetch;
    var trackedFetch = function (input, init) {
      var urlStr = "";
      try {
        urlStr = typeof input === "string" ? input : (input && input.url ? String(input.url) : "");
      } catch (_) {}
      var method = (init && init.method) ? String(init.method).toUpperCase() : "GET";
      if (method !== "GET" || !isBootDataUrl(urlStr)) {
        return _origWindowFetch.apply(this, arguments);
      }
      var done = incBootDataPending();
      return _origWindowFetch.apply(this, arguments).then(
        function (res) {
          try {
            if (res && typeof res === "object") {
              var bodyConsumed = false;
              var wrapBodyMethod = function (mName) {
                if (typeof res[mName] !== "function") return;
                var origBodyFn = res[mName];
                res[mName] = function () {
                  bodyConsumed = true;
                  return origBodyFn.apply(this, arguments).then(
                    function (val) { done(); return val; },
                    function (err) { done(); throw err; }
                  );
                };
              };
              wrapBodyMethod("text");
              wrapBodyMethod("json");
              wrapBodyMethod("arrayBuffer");
              var fallbackRelease = setTimeout(function () {
                if (!bodyConsumed) done();
              }, 120);
              if (fallbackRelease && typeof fallbackRelease.unref === "function") fallbackRelease.unref();
            } else {
              done();
            }
          } catch (_) {
            done();
          }
          return res;
        },
        function (err) {
          done();
          throw err;
        }
      );
    };
    trackedFetch.__faptoolBootTracked = true;
    window.fetch = trackedFetch;
  }

  if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype && !XMLHttpRequest.prototype.__faptoolBootTracked) {
    XMLHttpRequest.prototype.__faptoolBootTracked = true;
    var _origXhrOpen = XMLHttpRequest.prototype.open;
    var _origXhrSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, asyncFlag) {
      try {
        this.__ftBootAsyncData =
          (asyncFlag === undefined || Boolean(asyncFlag)) &&
          String(method || "GET").toUpperCase() === "GET" &&
          isBootDataUrl(url);
      } catch (_) {
        this.__ftBootAsyncData = false;
      }
      return _origXhrOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      if (this.__ftBootAsyncData && !bootSceneStarted) {
        var doneXhr = incBootDataPending();
        if (typeof this.addEventListener === "function") {
          this.addEventListener("loadend", doneXhr);
          this.addEventListener("error", doneXhr);
          this.addEventListener("abort", doneXhr);
        } else {
          doneXhr();
        }
      }
      return _origXhrSend.apply(this, arguments);
    };
  }

  var __ftClassCache = Object.create(null);
  var __ftProbeSalt = Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
  var __ftProbeSeq = 0;

  function resolveGlobalClass(name) {
    if (window[name]) return window[name];
    if (__ftClassCache[name]) return __ftClassCache[name];
    var found;
    try {
      if (name === "PluginManagerEx" && typeof PluginManagerEx !== "undefined") found = PluginManagerEx;
      else if (name === "Window_Base" && typeof Window_Base !== "undefined") found = Window_Base;
      else if (name === "Window_Help" && typeof Window_Help !== "undefined") found = Window_Help;
      else if (name === "Scene_Boot" && typeof Scene_Boot !== "undefined") found = Scene_Boot;
    } catch (_) {}
    if (found === undefined && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) {
      try {
        var Fn = resolveGlobalClass.constructor;
        found = Fn(
          "/*" + __ftProbeSalt + "_" + (++__ftProbeSeq) + "*/return typeof " + name + "!=='undefined'?" + name + ":undefined"
        )();
      } catch (_) {}
    }
    if (found !== undefined && found !== null) {
      __ftClassCache[name] = found;
      return found;
    }
    return undefined;
  }

  function wrapStringEscapeFn(host, propName) {
    if (!host) return;
    var fn = host[propName];
    if (typeof fn !== "function" || fn.__faptoolEscGuarded) return;
    var guarded = function (text) {
      var safeText = text == null ? "" : (typeof text === "string" ? text : String(text));
      var args = Array.prototype.slice.call(arguments);
      if (args.length === 0) args.push(safeText);
      else args[0] = safeText;
      try {
        var out = fn.apply(this, args);
        return out == null ? "" : (typeof out === "string" ? out : String(out));
      } catch (err) {
        var msg = err && err.message ? String(err.message) : "";
        if ((err instanceof TypeError || (err && err.name === "TypeError")) && msg.indexOf("replace") !== -1) {
          return safeText;
        }
        throw err;
      }
    };
    guarded.__faptoolEscGuarded = true;
    host[propName] = guarded;
  }

  // Guards every plugin alias layer on PluginManagerEx.convertEscapeCharactersEx (e.g. PluginCommonBase ->
  // UskCsvLoader -> TextScriptBase -> UskMiraTerms -> SceneCustomMenuEx) and Window_Base.prototype.convertEscapeCharacters
  // so undefined/null text lookups never crash with Cannot read properties of undefined (reading 'replace').
  function installEscapeCharacterGuards() {
    try {
      var PMX = resolveGlobalClass("PluginManagerEx");
      if (PMX) {
        wrapStringEscapeFn(PMX, "convertEscapeCharactersEx");
        wrapStringEscapeFn(PMX, "convertEscapeCharacters");
        if (typeof PMX.convertVariables === "function" && !PMX.convertVariables.__faptoolEscGuarded) {
          var _origConvertVars = PMX.convertVariables;
          var guardedVars = function (text) {
            if (text == null) return text;
            try {
              return _origConvertVars.apply(this, arguments);
            } catch (err) {
              var msg = err && err.message ? String(err.message) : "";
              if ((err instanceof TypeError || (err && err.name === "TypeError")) && msg.indexOf("replace") !== -1) {
                return text;
              }
              throw err;
            }
          };
          guardedVars.__faptoolEscGuarded = true;
          PMX.convertVariables = guardedVars;
        }
        if (typeof PMX.findMetaValue === "function" && !PMX.findMetaValue.__faptoolEscGuarded) {
          var _origFindMeta = PMX.findMetaValue;
          var guardedMeta = function (object) {
            if (object == null) return undefined;
            return _origFindMeta.apply(this, arguments);
          };
          guardedMeta.__faptoolEscGuarded = true;
          PMX.findMetaValue = guardedMeta;
        }
      }

      var WB = resolveGlobalClass("Window_Base");
      if (WB && WB.prototype) {
        wrapStringEscapeFn(WB.prototype, "convertEscapeCharacters");
        if (typeof WB.prototype.drawTextEx === "function" && !WB.prototype.drawTextEx.__faptoolEscGuarded) {
          var _origDrawTextEx = WB.prototype.drawTextEx;
          var guardedDrawTextEx = function (text) {
            var args = Array.prototype.slice.call(arguments);
            args[0] = text == null ? "" : (typeof text === "string" ? text : String(text));
            return _origDrawTextEx.apply(this, args);
          };
          guardedDrawTextEx.__faptoolEscGuarded = true;
          WB.prototype.drawTextEx = guardedDrawTextEx;
        }
      }

      var WH = resolveGlobalClass("Window_Help");
      if (WH && WH.prototype && typeof WH.prototype.setText === "function" && !WH.prototype.setText.__faptoolEscGuarded) {
        var _origSetText = WH.prototype.setText;
        var guardedSetText = function (text) {
          var args = Array.prototype.slice.call(arguments);
          args[0] = text == null ? "" : (typeof text === "string" ? text : String(text));
          return _origSetText.apply(this, args);
        };
        guardedSetText.__faptoolEscGuarded = true;
        WH.prototype.setText = guardedSetText;
      }
      return Boolean(PMX || WB);
    } catch (_) {
      return false;
    }
  }

  function installSceneBootDataGate() {
    try {
      var SB = resolveGlobalClass("Scene_Boot");
      if (!SB || !SB.prototype) return false;
      if (typeof SB.prototype.isReady === "function" && !SB.prototype.isReady.__faptoolBootGated) {
        var _origBootIsReady = SB.prototype.isReady;
        var gatedIsReady = function () {
          var ready = _origBootIsReady.apply(this, arguments);
          if (!ready) return false;
          if (!bootSceneStarted && pendingBootDataRequests > 0 && (Date.now() - bootGateStartMs) < 8000) {
            return false;
          }
          return true;
        };
        gatedIsReady.__faptoolBootGated = true;
        SB.prototype.isReady = gatedIsReady;
      }
      if (typeof SB.prototype.start === "function" && !SB.prototype.start.__faptoolBootStartGuarded) {
        var _origBootStart = SB.prototype.start;
        var guardedBootStart = function () {
          bootSceneStarted = true;
          installEscapeCharacterGuards();
          wrapGameSystemPrototype();
          if (typeof window.__ftInstallAntiWatermarkHooks === "function") window.__ftInstallAntiWatermarkHooks();
          if (typeof window.__ftInstallExternMessageGuards === "function") window.__ftInstallExternMessageGuards();
          return _origBootStart.apply(this, arguments);
        };
        guardedBootStart.__faptoolBootStartGuarded = true;
        SB.prototype.start = guardedBootStart;
      }
      return true;
    } catch (_) {
      return false;
    }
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
        } else if (/(?:^|\\/)js\\/(?:rpg_core|rmmz_core)\\.js(?:\\?|#|$)/i.test(s)) {
          if (typeof window.__ftInstallAntiWatermarkHooks === "function") window.__ftInstallAntiWatermarkHooks();
        } else if (/(?:^|\\/)js\\/(?:rpg_windows|rmmz_windows)\\.js(?:\\?|#|$)/i.test(s)) {
          if (!hasPluginsScriptTag() && typeof window.$plugins === "undefined") {
            ensurePluginsDefinedSync("missing-script-tag");
          }
          installEscapeCharacterGuards();
          if (typeof window.__ftInstallAntiWatermarkHooks === "function") window.__ftInstallAntiWatermarkHooks();
        } else if (/(?:^|\\/)js\\/(?:rpg_scenes|rmmz_scenes)\\.js(?:\\?|#|$)/i.test(s)) {
          installSceneBootDataGate();
          if (typeof window.__ftInstallAntiWatermarkHooks === "function") window.__ftInstallAntiWatermarkHooks();
        } else if (/\\/js\\/plugins\\/.+\\.js(?:\\?|#|$)/i.test(s) || /^js\\/plugins\\/.+\\.js(?:\\?|#|$)/i.test(s)) {
          wrapGameSystemPrototype();
          installDataManagerGuards();
          installEscapeCharacterGuards();
          installSceneBootDataGate();
          if (typeof window.__ftInstallAntiWatermarkHooks === "function") window.__ftInstallAntiWatermarkHooks();
          if (typeof window.__ftInstallExternMessageGuards === "function") window.__ftInstallExternMessageGuards();
        }
      } catch (_) {}
    }, true);
  }

  // Defense-in-depth for custom achievement/global save plugins (e.g. UskAchievementSave.js on Scene_UskTitle
  // and UskMiraStatusEX.js calling Game_System.prototype.removeAchievement):
  // Guards Game_System.prototype.*Achievement* and DataManager.*Achievement* against null/undefined array
  // dereferences (includes, findIndex, indexOf, splice, filter, push, etc.) across V8/WebKit/Firefox.
  function repairNullAchievementProps(target) {
    try {
      if (!target || typeof target !== "object") return;
      var ownKeys = Object.keys(target);
      for (var k = 0; k < ownKeys.length; k++) {
        var prop = ownKeys[k];
        if (/(?:achieve|ach|trophy|medal)/i.test(prop) && target[prop] == null) {
          target[prop] = [];
        }
      }
    } catch (_) {}
  }

  function achievementFallbackReturn(fnName) {
    if (/^(?:check|is|has|can)/i.test(fnName)) return false;
    if (/index/i.test(fnName)) return -1;
    if (/(?:count|num|rate|percent|total)/i.test(fnName)) return 0;
    if (/^(?:get|all|list|filter)/i.test(fnName)) return [];
    return undefined;
  }

  function guardAchievementMethodsOn(host) {
    if (!host || (typeof host !== "object" && typeof host !== "function")) return false;
    var methodNames = Object.getOwnPropertyNames(host);
    for (var i = 0; i < methodNames.length; i++) {
      var fnName = methodNames[i];
      if (!/achieve/i.test(fnName)) continue;
      var origFn;
      try {
        origFn = host[fnName];
      } catch (_) {
        continue;
      }
      if (typeof origFn !== "function" || origFn.__faptoolAchGuarded) continue;
      (function (name, orig) {
        var wrapped = function () {
          try {
            return orig.apply(this, arguments);
          } catch (err) {
            var msg = err && err.message ? String(err.message) : "";
            var errName = err && err.name ? String(err.name) : "";
            var isNullDeref =
              (err instanceof TypeError || errName === "TypeError") &&
              (
                /cannot (?:read|set) propert/i.test(msg) ||
                /(?:null|undefined) is not an object/i.test(msg) ||
                /\bis (?:null|undefined)\b/i.test(msg) ||
                /is not iterable/i.test(msg) ||
                /(?:includes|indexOf|lastIndexOf|findIndex|find|filter|map|forEach|some|every|reduce|push|pop|shift|unshift|splice|slice|concat|sort|join|length)/i.test(msg)
              );
            if (isNullDeref) {
              repairNullAchievementProps(this);
              repairNullAchievementProps(window.$gameSystem);
              repairNullAchievementProps(window.DataManager);
              repairNullAchievementProps(window.ConfigManager);
              try {
                return orig.apply(this, arguments);
              } catch (_) {
                return achievementFallbackReturn(name);
              }
            }
            throw err;
          }
        };
        wrapped.__faptoolAchGuarded = true;
        host[name] = wrapped;
      })(fnName, origFn);
    }
    return true;
  }

  function wrapGameSystemPrototype() {
    try {
      var GS = resolveGlobalClass("Game_System");
      var DM = resolveGlobalClass("DataManager");
      var ok1 = Boolean(GS && GS.prototype && guardAchievementMethodsOn(GS.prototype));
      var ok2 = Boolean(DM && guardAchievementMethodsOn(DM));
      return ok1 || ok2;
    } catch (_) {
      return false;
    }
  }

  function installDataManagerGuards() {
    try {
      var DM = window.DataManager;
      if (!DM || typeof DM.createGameObjects !== "function") return false;
      if (DM.__faptoolGameObjGuarded) return true;
      DM.__faptoolGameObjGuarded = true;
      var _origCreateGameObjects = DM.createGameObjects;
      DM.createGameObjects = function () {
        wrapGameSystemPrototype();
        installEscapeCharacterGuards();
        if (typeof window.__ftInstallAntiWatermarkHooks === "function") window.__ftInstallAntiWatermarkHooks();
        if (typeof window.__ftInstallExternMessageGuards === "function") window.__ftInstallExternMessageGuards();
        return _origCreateGameObjects.apply(this, arguments);
      };
      return true;
    } catch (_) {
      return false;
    }
  }

  ${renderAntiWatermarkRuntimeSnippet()}
  ${renderExternMessageRuntimeGuardSnippet(patchedUtf8ExtraPaths)}

  // Attach hooks as soon as PluginManager / StorageManager / SceneManager / Graphics are defined.
  // Capture-phase "load" fires synchronously right after rmmz_managers.js / rpg_managers.js runs,
  // BEFORE js/main.js script.onload calls PluginManager.setup($plugins).
  var storageReady = installStorageHooks();
  var errHooksReady = installEarlyErrorHooks();
  var paramGuardReady = installPluginParamGuard();
  installDataManagerGuards();
  wrapGameSystemPrototype();
  installEscapeCharacterGuards();
  installSceneBootDataGate();
  if (typeof window.__ftInstallAntiWatermarkHooks === "function") window.__ftInstallAntiWatermarkHooks();
  if (typeof window.__ftInstallExternMessageGuards === "function") window.__ftInstallExternMessageGuards();

  function tryAttachAllBootHooks() {
    if (!paramGuardReady) paramGuardReady = installPluginParamGuard();
    // Always re-verify StorageManager in case a late script replaced it
    storageReady = installStorageHooks();
    if (!errHooksReady) errHooksReady = installEarlyErrorHooks();
    installDataManagerGuards();
    wrapGameSystemPrototype();
    installEscapeCharacterGuards();
    installSceneBootDataGate();
    if (typeof window.__ftInstallAntiWatermarkHooks === "function") window.__ftInstallAntiWatermarkHooks();
    if (typeof window.__ftInstallExternMessageGuards === "function") window.__ftInstallExternMessageGuards();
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
      document.addEventListener("DOMContentLoaded", tryAttachAllBootHooks);
    }
    if (typeof window.addEventListener === "function") {
      window.addEventListener("load", tryAttachAllBootHooks);
    }
    var attempts = 0;
    var timer = setInterval(function () {
      attempts++;
      if (tryAttachAllBootHooks() || attempts > 500) {
        clearInterval(timer);
      }
    }, 20);
    if (timer && typeof timer.unref === "function") {
      timer.unref();
    }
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
  window.addEventListener("focus", function () {
    var now = Date.now();
    if (now - lastFocusSyncAt < 2500) return;
    lastFocusSyncAt = now;
    flushPending().then(checkHostUpdatesLight);
  });
  window.addEventListener("online", function () {
    flushPending().then(pullBundleAsync);
  });
  window.addEventListener("pagehide", flushPendingOnUnload);
  window.addEventListener("beforeunload", flushPendingOnUnload);

  // Lightweight background check every 6s while tab is visible so saves written by PC Game.exe appear automatically
  if (typeof setInterval === "function") {
    var hostPollTimer = setInterval(function () {
      if (revoked) return;
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      checkHostUpdatesLight();
    }, 6000);
    if (hostPollTimer && typeof hostPollTimer.unref === "function") {
      hostPollTimer.unref();
    }
  }

  window.__FAPTOOL_SAVE_SYNC__ = {
    engine: ENGINE,
    gameId: GAME_ID,
    getSlotCount: function () { return Object.keys(slotStore).length; },
    getSlots: function () { return Object.keys(slotStore); },
    getPendingCount: function () { return Object.keys(pendingOps).length; },
    syncNow: function () {
      notifyHost("syncing", "正在與電腦雙向同步...");
      return flushPending().then(pullBundleAsync);
    }
  };
})();

`;
}

export interface UniversalSaveSummary {
  engine: string;
  mode: 'bidirectional_web' | 'host_native_sync';
  saveDir: string;
  count: number;
  latestMtimeMs: number;
  slots: SaveSlotMeta[];
}

function scanNativeSaveFiles(
  candidateDirs: string[],
  extFilter?: RegExp,
): { saveDir: string; slots: SaveSlotMeta[]; latestMtimeMs: number } {
  const seen = new Map<string, SaveSlotMeta>();
  let primaryDir = candidateDirs[0] || '';
  let latestMtimeMs = 0;

  for (const rawDir of candidateDirs) {
    const dir = path.resolve(rawDir);
    if (!fs.existsSync(dir)) continue;
    let isDir = false;
    try {
      isDir = fs.statSync(dir).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;

    let dirHasFiles = false;
    try {
      for (const name of fs.readdirSync(dir).sort()) {
        if (name.startsWith('.')) continue;
        if (extFilter && !extFilter.test(name)) continue;
        const full = path.resolve(dir, name);
        if (!full.startsWith(dir + path.sep)) continue;
        try {
          const st = fs.statSync(full);
          if (!st.isFile() || st.size === 0) continue;
          dirHasFiles = true;
          const key = name.toLowerCase();
          const prev = seen.get(key);
          if (!prev || st.mtimeMs > prev.mtimeMs) {
            seen.set(key, {
              slot: name.replace(/\.[^.]+$/, '') || name,
              fileName: name,
              size: st.size,
              mtimeMs: st.mtimeMs,
            });
          }
          if (st.mtimeMs > latestMtimeMs) latestMtimeMs = st.mtimeMs;
        } catch {
          // Skip unreadable file
        }
      }
    } catch {
      // Ignore read errors
    }
    if (dirHasFiles && !primaryDir) {
      primaryDir = dir;
    } else if (dirHasFiles && primaryDir === candidateDirs[0] && dir !== primaryDir && !fs.existsSync(primaryDir)) {
      primaryDir = dir;
    }
  }

  return {
    saveDir: primaryDir,
    slots: Array.from(seen.values()).sort((a, b) => b.mtimeMs - a.mtimeMs),
    latestMtimeMs,
  };
}

/**
 * Inspects save slots for ANY supported engine (RPG Maker MV/MZ, WOLF RPG, KiriKiri, Ren'Py,
 * Artemis, TyranoScript, Unity-WebGL) so the Portal, Library, and Play Shell `Q` drawer work
 * uniformly across every game.
 */
export function listUniversalSaves(gameDir: string, engine: string): UniversalSaveSummary {
  const normDir = path.resolve(gameDir);
  const eng = String(engine || '').trim();

  if (eng === 'MV' || eng === 'MZ') {
    const meta = listSaveSlots(normDir);
    return {
      engine: meta.engine,
      mode: 'bidirectional_web',
      saveDir: meta.saveDir,
      count: meta.slots.length,
      latestMtimeMs: meta.latestMtimeMs,
      slots: meta.slots,
    };
  }

  let candidateDirs: string[] = [path.join(normDir, 'save'), path.join(normDir, 'savedata')];
  let extFilter: RegExp | undefined;

  if (eng === 'WolfRPG') {
    candidateDirs = [
      path.join(normDir, 'Save'),
      path.join(normDir, 'save'),
      path.join(normDir, 'Data', 'Save'),
    ];
    extFilter = /\.(?:sav|dat|bin)$/i;
  } else if (eng === 'KiriKiri') {
    candidateDirs = [
      path.join(normDir, 'savedata'),
      path.join(normDir, 'Savedata'),
      path.join(normDir, 'save'),
      path.join(normDir, 'data', 'savedata'),
    ];
    extFilter = /\.(?:bmp|kdt|ksd|sav|dat|dat2|png)$/i;
  } else if (eng === 'RenPy') {
    candidateDirs = [
      path.join(normDir, 'game', 'saves'),
      path.join(normDir, 'saves'),
    ];
    extFilter = /(?:\.save$|^persistent$)/i;
  } else if (eng === 'Artemis') {
    candidateDirs = [
      path.join(normDir, 'save'),
      path.join(normDir, 'savedata'),
    ];
    extFilter = /\.(?:dat|sav|bin|png)$/i;
  }

  const scanned = scanNativeSaveFiles(candidateDirs, extFilter);
  if (eng === 'WolfRPG' && scanned.slots.length === 0) {
    const dataDirect = scanNativeSaveFiles(
      [path.join(normDir, 'Data'), normDir],
      /^SaveData\d*\.(?:sav|dat)$/i,
    );
    if (dataDirect.slots.length > 0) {
      return {
        engine: eng,
        mode: 'host_native_sync',
        saveDir: dataDirect.saveDir,
        count: dataDirect.slots.length,
        latestMtimeMs: dataDirect.latestMtimeMs,
        slots: dataDirect.slots,
      };
    }
  }
  if (eng === 'Artemis' && scanned.slots.length === 0) {
    const rootSaves = scanNativeSaveFiles(
      [normDir],
      /^(?:autosave|saveg|system|qsave|save\d*)\.(?:dat|sav)$/i,
    );
    if (rootSaves.slots.length > 0) {
      return {
        engine: eng,
        mode: 'host_native_sync',
        saveDir: rootSaves.saveDir,
        count: rootSaves.slots.length,
        latestMtimeMs: rootSaves.latestMtimeMs,
        slots: rootSaves.slots,
      };
    }
  }
  return {
    engine: eng || 'Unknown',
    mode: 'host_native_sync',
    saveDir: scanned.saveDir,
    count: scanned.slots.length,
    latestMtimeMs: scanned.latestMtimeMs,
    slots: scanned.slots,
  };
}

/**
 * Creates a timestamped backup snapshot of a game's current host save folder inside
 * `<gameDir>/faptool_save_backups/<stamp>/`. Works for all engines.
 */
export function backupUniversalSaves(
  gameDir: string,
  engine: string,
): { backupDir: string; copiedFiles: number; totalCount: number } {
  const normDir = path.resolve(gameDir);
  const summary = listUniversalSaves(normDir, engine);
  if (!summary.saveDir || !fs.existsSync(summary.saveDir) || summary.slots.length === 0) {
    return { backupDir: '', copiedFiles: 0, totalCount: summary.count };
  }

  const stamp = new Date().toISOString().replace(/[:T-]/g, '').slice(0, 14);
  const backupRoot = path.join(normDir, 'faptool_save_backups');
  const backupDir = path.join(backupRoot, stamp);
  fs.mkdirSync(backupDir, { recursive: true });

  let copiedFiles = 0;
  for (const s of summary.slots) {
    const src = path.resolve(summary.saveDir, s.fileName);
    const dst = path.resolve(backupDir, s.fileName);
    if (!src.startsWith(path.resolve(summary.saveDir) + path.sep)) continue;
    try {
      if (fs.existsSync(src) && fs.statSync(src).isFile()) {
        fs.copyFileSync(src, dst);
        copiedFiles++;
      }
    } catch {
      // Skip locked file
    }
  }

  return { backupDir, copiedFiles, totalCount: summary.count };
}

