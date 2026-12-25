/**
 * FapTool RPG Maker MV/MZ Safe QoL Plugin Injector:
 * - [Ins] WalkThrough
 * - [F6] Speed (1x~3x)
 * - [F7] Smart Recollection Warp (static Transfer-201 spawn analysis + runtime walkable-tile BFS + return-to-previous-map)
 * - [F8] Safe Recollection/CG Unlock (strictly excludes Autorun/Parallel switches to prevent infinite cutscene loops, with 1-click Undo snapshot)
 * - [F9] GodMode | [F10] InstantWin | [F11] Gold+Heal
 */

import fs from 'node:fs';
import path from 'node:path';
import { renderAntiWatermarkRuntimeSnippet } from './antiWatermark';
import { upsertFapToolPlugin } from './pluginsConfig';
import { findDataDir } from './rpgmParser';

const RECOLLECTION_NAME_RE =
  /(回想|回憶|CG|畫廊|画廊|相簿|相册|ギャラリー|Gallery|Recollection|シーン|Extra|特典|附錄|附录|おまけ|オマケ|Omake|Bonus|ボーナス|鑑賞|鉴赏|思い出|Memory|メモリー|Album|アルバム|回顧|回顾|H部屋|Hルーム|イベント部屋)/i;

const SAFE_CG_SWITCH_NAME_RE =
  /(回想|回憶|CG|場景|场景|シーン|Hイベント|H事件|Hシーン|エッチ|解放|開放|开放|解鎖|解锁|畫廊|画廊|相簿|相册|ギャラリー|Gallery|Recollection|Scene|閲覧|瀏覽|浏览|実績|成就|トロフィー|コンプ|見た|既読|已讀|已读|Album|特典|附錄|附录|おまけ)/i;

const DANGER_SWITCH_NAME_RE =
  /(自動|自动|並列|并列|ループ|loop|auto|parallel|強制|强制|進行中|进行中|演出|再生中|禁止|移動不可|移动不可|操作不可|バトル|戦闘中|战斗中|敗北|败北|ゲームオーバー|gameover|エンディング|ending|導入|导入|プロローグ|prologue|OP|チュートリアル|暗転|暗转|フェード|fade|会話中|对话中|イベント中)/i;

export interface RecollectionMapInfo {
  id: number;
  name: string;
  spawnX: number;
  spawnY: number;
  spawnDir: number;
}

export interface QolGameAnalysis {
  recollectionMaps: RecollectionMapInfo[];
  safeRecollectionSwitches: number[];
  dangerSwitches: number[];
}

function readJsonSafe(filePath: string): unknown {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function findRecollectionMaps(gameRoot: string): Array<{ id: number; name: string }> {
  const dataDir = findDataDir(gameRoot);
  const data = readJsonSafe(path.join(dataDir, 'MapInfos.json'));
  const matches: Array<{ id: number; name: string }> = [];
  if (Array.isArray(data)) {
    for (const item of data) {
      if (item && typeof item === 'object' && typeof item.name === 'string') {
        if (RECOLLECTION_NAME_RE.test(item.name)) {
          matches.push({ id: Number(item.id), name: item.name });
        }
      }
    }
  }
  return matches;
}

function collectTransferTargetsFromList(
  list: unknown,
  targetMapIds: Set<number>,
  found: Map<number, { x: number; y: number; dir: number }>,
): void {
  if (!Array.isArray(list)) return;
  for (const cmd of list) {
    if (!cmd || typeof cmd !== 'object') continue;
    const rec = cmd as Record<string, unknown>;
    // Code 201: Transfer Player -> [designation(0=direct), mapId, x, y, dir, fade]
    if (rec.code === 201 && Array.isArray(rec.parameters) && rec.parameters.length >= 4) {
      const mode = Number(rec.parameters[0]);
      const mapId = Number(rec.parameters[1]);
      const x = Number(rec.parameters[2]);
      const y = Number(rec.parameters[3]);
      const dir = Number(rec.parameters[4] || 2);
      if (mode === 0 && targetMapIds.has(mapId) && !found.has(mapId)) {
        found.set(mapId, { x, y, dir: dir || 2 });
      }
    }
  }
}

/**
 * Inspects MapXXX.json to estimate a safe interior spawn point when no direct Transfer(201) exists.
 */
function inferInteriorSpawnFromMap(
  mapData: Record<string, unknown>,
): { x: number; y: number; dir: number } {
  const width = Math.max(3, Number(mapData.width || 17));
  const height = Math.max(3, Number(mapData.height || 13));
  const events = Array.isArray(mapData.events) ? mapData.events : [];

  const occupied = new Set<string>();
  const exitCoords: Array<{ x: number; y: number }> = [];
  const allCoords: Array<{ x: number; y: number }> = [];

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const obj = ev as Record<string, unknown>;
    const ex = Number(obj.x);
    const ey = Number(obj.y);
    if (!Number.isFinite(ex) || !Number.isFinite(ey)) continue;
    occupied.add(`${ex},${ey}`);
    allCoords.push({ x: ex, y: ey });

    const pages = Array.isArray(obj.pages) ? obj.pages : [];
    for (const p of pages) {
      if (!p || typeof p !== 'object') continue;
      const list = (p as Record<string, unknown>).list;
      if (Array.isArray(list) && list.some((c) => c && typeof c === 'object' && (c as Record<string, unknown>).code === 201)) {
        exitCoords.push({ x: ex, y: ey });
        break;
      }
    }
  }

  const inInnerBounds = (x: number, y: number) => x >= 1 && x <= width - 2 && y >= 1 && y <= height - 2;

  // Prefer an unoccupied tile immediately adjacent to an exit/door event
  for (const door of exitCoords) {
    for (const [dx, dy] of [
      [0, -1],
      [0, 1],
      [-1, 0],
      [1, 0],
    ]) {
      const nx = door.x + dx;
      const ny = door.y + dy;
      if (inInnerBounds(nx, ny) && !occupied.has(`${nx},${ny}`)) {
        return { x: nx, y: ny, dir: 8 };
      }
    }
  }

  // Otherwise pick an unoccupied tile near the centroid of events (or map center)
  let cx = Math.floor(width / 2);
  let cy = Math.floor(height / 2);
  if (allCoords.length > 0) {
    cx = Math.round(allCoords.reduce((s, c) => s + c.x, 0) / allCoords.length);
    cy = Math.round(allCoords.reduce((s, c) => s + c.y, 0) / allCoords.length);
  }
  for (let r = 0; r <= Math.max(width, height); r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
        const nx = cx + dx;
        const ny = cy + dy;
        if (inInnerBounds(nx, ny) && !occupied.has(`${nx},${ny}`)) {
          return { x: nx, y: ny, dir: 2 };
        }
      }
    }
  }

  return { x: Math.floor(width / 2), y: Math.floor(height / 2), dir: 2 };
}

/**
 * Analyzes RPG Maker data files to find:
 * 1) Exact recollection map spawn points (via Transfer 201 or interior event centroid)
 * 2) Danger switches (Autorun/Parallel event triggers that cause infinite loops if enabled)
 * 3) Safe recollection/CG switches (Action-button event conditions in recollection maps + CG-named switches minus danger switches)
 */
export function analyzeGameQolMetadata(gameRoot: string): QolGameAnalysis {
  const dataDir = findDataDir(gameRoot);
  const rawMaps = findRecollectionMaps(gameRoot);
  const targetMapIds = new Set<number>(rawMaps.map((m) => m.id));
  const transferSpawns = new Map<number, { x: number; y: number; dir: number }>();

  const dangerSwitches = new Set<number>();
  const safeRecollectionSwitches = new Set<number>();

  // 1. Inspect System.json switch names
  const sysData = readJsonSafe(path.join(dataDir, 'System.json'));
  const rawSwitches =
    sysData && typeof sysData === 'object' ? (sysData as Record<string, unknown>).switches : null;
  if (Array.isArray(rawSwitches)) {
    for (let i = 1; i < rawSwitches.length; i++) {
      const name = typeof rawSwitches[i] === 'string' ? rawSwitches[i].trim() : '';
      if (!name) continue;
      if (DANGER_SWITCH_NAME_RE.test(name)) {
        dangerSwitches.add(i);
      } else if (SAFE_CG_SWITCH_NAME_RE.test(name)) {
        safeRecollectionSwitches.add(i);
      }
    }
  }

  // 2. Inspect CommonEvents.json: Autorun (1) / Parallel (2) switches are strictly dangerous;
  // also discover recollection maps targeted by Transfer(201) inside recollection-named CommonEvents
  const commonEvents = readJsonSafe(path.join(dataDir, 'CommonEvents.json'));
  if (Array.isArray(commonEvents)) {
    for (const ce of commonEvents) {
      if (!ce || typeof ce !== 'object') continue;
      const obj = ce as Record<string, unknown>;
      const trigger = Number(obj.trigger || 0);
      const swId = Number(obj.switchId || 0);
      if ((trigger === 1 || trigger === 2) && swId > 0) {
        dangerSwitches.add(swId);
      }
      const ceName = typeof obj.name === 'string' ? obj.name : '';
      if (ceName && RECOLLECTION_NAME_RE.test(ceName) && Array.isArray(obj.list)) {
        for (const cmd of obj.list) {
          if (!cmd || typeof cmd !== 'object') continue;
          const rec = cmd as Record<string, unknown>;
          if (rec.code === 201 && Array.isArray(rec.parameters) && rec.parameters.length >= 4) {
            const mode = Number(rec.parameters[0]);
            const mapId = Number(rec.parameters[1]);
            const x = Number(rec.parameters[2]);
            const y = Number(rec.parameters[3]);
            const dir = Number(rec.parameters[4] || 2);
            if (mode === 0 && mapId > 0) {
              if (!targetMapIds.has(mapId)) {
                targetMapIds.add(mapId);
                rawMaps.push({ id: mapId, name: ceName });
              }
              if (!transferSpawns.has(mapId)) {
                transferSpawns.set(mapId, { x, y, dir: dir || 2 });
              }
            }
          }
        }
      }
      collectTransferTargetsFromList(obj.list, targetMapIds, transferSpawns);
    }
  }

  // 3. Scan all Map*.json files
  const files = fs.readdirSync(dataDir).sort();
  for (const fname of files) {
    if (!/^Map\d+\.json$/i.test(fname)) continue;
    const mapId = Number(fname.slice(3, -5));
    const mapData = readJsonSafe(path.join(dataDir, fname));
    if (!mapData || typeof mapData !== 'object') continue;
    const events = (mapData as Record<string, unknown>).events;
    if (!Array.isArray(events)) continue;

    const isRecollectionMap = targetMapIds.has(mapId);
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      const pages = (ev as Record<string, unknown>).pages;
      if (!Array.isArray(pages)) continue;
      for (const page of pages) {
        if (!page || typeof page !== 'object') continue;
        const pObj = page as Record<string, unknown>;
        const trigger = Number(pObj.trigger || 0);
        const cond = (pObj.conditions || {}) as Record<string, unknown>;
        const pageSwitches: number[] = [];
        if (cond.switch1Valid && Number(cond.switch1Id) > 0) pageSwitches.push(Number(cond.switch1Id));
        if (cond.switch2Valid && Number(cond.switch2Id) > 0) pageSwitches.push(Number(cond.switch2Id));

        // Map event triggers: 3 = Autorun, 4 = Parallel -> ALWAYS dangerous!
        if (trigger === 3 || trigger === 4) {
          for (const sw of pageSwitches) dangerSwitches.add(sw);
        } else if (isRecollectionMap && trigger === 0) {
          // Action-button event inside recollection map -> safe CG unlock condition!
          for (const sw of pageSwitches) safeRecollectionSwitches.add(sw);
        }

        collectTransferTargetsFromList(pObj.list, targetMapIds, transferSpawns);
      }
    }
  }

  // Strictly remove any danger switches from the safe whitelist
  for (const d of dangerSwitches) {
    safeRecollectionSwitches.delete(d);
  }

  // 4. Resolve spawn coordinates for every recollection map
  const recollectionMaps: RecollectionMapInfo[] = rawMaps.map((m) => {
    const direct = transferSpawns.get(m.id);
    if (direct) {
      return { id: m.id, name: m.name, spawnX: direct.x, spawnY: direct.y, spawnDir: direct.dir };
    }
    const mapFile = path.join(dataDir, `Map${String(m.id).padStart(3, '0')}.json`);
    const mapData = readJsonSafe(mapFile);
    if (mapData && typeof mapData === 'object') {
      const inferred = inferInteriorSpawnFromMap(mapData as Record<string, unknown>);
      return {
        id: m.id,
        name: m.name,
        spawnX: inferred.x,
        spawnY: inferred.y,
        spawnDir: inferred.dir,
      };
    }
    return { id: m.id, name: m.name, spawnX: 8, spawnY: 6, spawnDir: 2 };
  });

  return {
    recollectionMaps,
    safeRecollectionSwitches: Array.from(safeRecollectionSwitches).sort((a, b) => a - b),
    dangerSwitches: Array.from(dangerSwitches).sort((a, b) => a - b),
  };
}

export const PLUGIN_JS_TEMPLATE = `//=============================================================================
// R18Translator_QoL.js - Auto-generated by FapTool
//=============================================================================
/*:
 * @plugindesc FapTool QoL: [Ins]穿牆 | [F6]倍速 | [F7]智慧回想房 | [F8]安全解鎖回想(可還原) | [F9]無敵 | [F10]秒勝 | [F11]滿狀態
 * @author FapTool
 */
(function() {
    if (window.__R18_QOL_LOADED__) return;
    window.__R18_QOL_LOADED__ = true;

    var QOL_META = __QOL_META_JSON__;
    var RECOLLECTION_MAPS = Array.isArray(QOL_META.recollectionMaps) ? QOL_META.recollectionMaps : [];
    var SAFE_SWITCHES = Array.isArray(QOL_META.safeRecollectionSwitches) ? QOL_META.safeRecollectionSwitches : [];
    var DANGER_SET = {};
    (Array.isArray(QOL_META.dangerSwitches) ? QOL_META.dangerSwitches : []).forEach(function(id) { DANGER_SET[id] = true; });

    var TITLE_SUFFIX = " [FapTool: Ins穿牆 | F6倍速 | F7回想房 | F8安全全CG | F9無敵 | F10秒勝 | F11滿狀態]";
    var SPEEDS = [1, 1.5, 2, 3];
    var speedIdx = 0;
    var speedAcc = 0;
    var inSpeedStep = false;
    var godMode = false;
    var walkThrough = false;
    var hooksInstalled = false;
    var speedHookMode = "none";
    var hookedTitle = false;
    var hookedMapLoaded = false;
    var hookedMessage = false;
    var hookedPlayer = false;
    var hookedActor = false;
    var hookedBattler = false;
    var pendingRecollectionVerify = false;
    var prevLocation = null;
    var recollectionCursor = 0;
    var switchSnapshot = null;

    var RUNTIME_RECOLL_RE = /(回想|回憶|CG|畫廊|画廊|相簿|相册|ギャラリー|Gallery|Recollection|シーン|Extra|特典|附錄|附录|おまけ|オマケ|Omake|Bonus|ボーナス|鑑賞|思い出|Memory|メモリー|Album|アルバム|回顧|H部屋|イベント部屋)/i;
    var RUNTIME_SAFE_CG_RE = /(回想|回憶|CG|場景|场景|シーン|Hイベント|H事件|Hシーン|エッチ|解放|開放|解鎖|畫廊|相簿|ギャラリー|Gallery|Recollection|Scene|閲覧|瀏覽|実績|成就|トロフィー|コンプ|見た|既読|已讀|Album|特典|附錄|おまけ)/i;
    var hookedGraphicsErr = false;
    var standaloneUiUpdater = null;

    function isCurrentlyInRecollection() {
        try {
            if (typeof $gameMap === "undefined" || !$gameMap || typeof $gameMap.mapId !== "function") return false;
            var curId = $gameMap.mapId();
            if (curId <= 0) return false;
            return RECOLLECTION_MAPS.some(function(m) { return m.id === curId; });
        } catch (_) {
            return false;
        }
    }

    function reportGameError(name, message, stack, source, line, col) {
        try {
            if (window.parent && window.parent !== window) {
                window.parent.postMessage({
                    type: "faptool-game-error",
                    name: String(name || "Error"),
                    message: String(message || ""),
                    stack: String(stack || "").slice(0, 2400),
                    source: String(source || ""),
                    line: Number(line || 0),
                    col: Number(col || 0)
                }, window.location.origin);
            }
        } catch (e) {}
    }

    function hookGraphicsPrintError() {
        if (hookedGraphicsErr) return;
        if (typeof Graphics !== "undefined" && Graphics && typeof Graphics.printError === "function") {
            if (Graphics.__faptoolEarlyErrHooked) {
                hookedGraphicsErr = true;
                return;
            }
            hookedGraphicsErr = true;
            var _origPrintError = Graphics.printError;
            Graphics.printError = function(name, message, error) {
                var errObj = error instanceof Error ? error : (name instanceof Error ? name : null);
                var stack = errObj && errObj.stack ? errObj.stack : "";
                if (!stack) {
                    try { stack = (new Error()).stack || ""; } catch (_) {}
                }
                reportGameError(name, message, stack, "", 0, 0);
                return _origPrintError.apply(this, arguments);
            };
        }
    }

    window.addEventListener("error", function(ev) {
        var err = ev && ev.error;
        reportGameError(
            (err && err.name) || "Error",
            (err && err.message) || (ev && ev.message) || "",
            (err && err.stack) || "",
            (ev && ev.filename) || "",
            (ev && ev.lineno) || 0,
            (ev && ev.colno) || 0
        );
    });
    window.addEventListener("unhandledrejection", function(ev) {
        var reason = ev && ev.reason;
        if (reason instanceof Error) {
            reportGameError(reason.name || "UnhandledRejection", reason.message || "", reason.stack || "", "", 0, 0);
        } else if (reason !== undefined && reason !== null) {
            reportGameError("UnhandledRejection", String(reason), "", "", 0, 0);
        }
    });

    function buildPublicState() {
        return {
            hooksInstalled: hooksInstalled,
            speedHookMode: speedHookMode,
            walkThrough: walkThrough,
            speed: SPEEDS[speedIdx],
            godMode: godMode,
            recollectionCount: RECOLLECTION_MAPS.length,
            safeSwitchCount: SAFE_SWITCHES.length,
            switchesUnlocked: switchSnapshot !== null,
            inRecollection: isCurrentlyInRecollection()
        };
    }

    function notifyParentState() {
        var st = buildPublicState();
        try {
            if (typeof standaloneUiUpdater === "function") standaloneUiUpdater(st);
        } catch (_) {}
        try {
            if (window.parent && window.parent !== window) {
                window.parent.postMessage({
                    type: "faptool-qol-state",
                    speed: st.speed,
                    walkThrough: st.walkThrough,
                    godMode: st.godMode,
                    switchesUnlocked: st.switchesUnlocked,
                    inRecollection: st.inRecollection,
                    hooksInstalled: st.hooksInstalled
                }, window.location.origin);
            }
        } catch (e) {}
    }

    function showToast(text) {
        try {
            if (window.parent && window.parent !== window && window.parent.__R18_QOL_OUTER__ && typeof window.parent.__R18_SHOW_OUTER_TOAST__ === "function") {
                window.parent.__R18_SHOW_OUTER_TOAST__(text);
                return;
            }
        } catch (e) {}
        var host = document.body || document.documentElement;
        if (!host) return;
        var el = document.getElementById("r18_qol_toast");
        if (!el) {
            el = document.createElement("div");
            el.id = "r18_qol_toast";
            el.style.cssText = "position:fixed;top:12px;right:12px;z-index:2147483647;background:rgba(15,23,42,0.94);color:#fda4af;padding:9px 14px;border-radius:8px;font-family:sans-serif;font-size:13px;font-weight:600;border:1px solid #e11d48;pointer-events:none;transition:opacity 0.25s;max-width:340px;line-height:1.4;";
            host.appendChild(el);
        }
        el.textContent = text;
        el.style.opacity = "1";
        clearTimeout(el._timer);
        el._timer = setTimeout(function() { el.style.opacity = "0"; }, 3000);
    }

    function isTileSafeForPlayer(x, y) {
        if (typeof $gameMap === "undefined" || !$gameMap) return false;
        if (!$gameMap.isValid(x, y)) return false;
        var passDirs = 0;
        var dirs = [2, 4, 6, 8];
        for (var i = 0; i < dirs.length; i++) {
            var d = dirs[i];
            if ($gameMap.isPassable(x, y, d)) passDirs++;
        }
        if (passDirs === 0) return false;
        if ($gameMap.eventsXyNt) {
            var evs = $gameMap.eventsXyNt(x, y);
            for (var j = 0; j < evs.length; j++) {
                if (evs[j] && evs[j].isNormalPriority && evs[j].isNormalPriority()) return false;
            }
        }
        return true;
    }

    function ensureSafeLandingOnMap() {
        if (!pendingRecollectionVerify) return;
        pendingRecollectionVerify = false;
        if (typeof $gameMap === "undefined" || !$gameMap || typeof $gamePlayer === "undefined" || !$gamePlayer) return;

        var px = $gamePlayer.x;
        var py = $gamePlayer.y;
        if (isTileSafeForPlayer(px, py)) return;

        // Compute interior anchor from visible events or map center
        var w = $gameMap.width();
        var h = $gameMap.height();
        var evs = ($gameMap.events ? $gameMap.events() : []).filter(function(e) { return e && e.x >= 0 && e.y >= 0; });
        var cx = Math.floor(w / 2);
        var cy = Math.floor(h / 2);
        if (evs.length > 0) {
            var sx = 0, sy = 0;
            for (var i = 0; i < evs.length; i++) { sx += evs[i].x; sy += evs[i].y; }
            cx = Math.round(sx / evs.length);
            cy = Math.round(sy / evs.length);
        }

        var maxR = Math.max(w, h);
        for (var r = 0; r <= maxR; r++) {
            for (var dy = -r; dy <= r; dy++) {
                for (var dx = -r; dx <= r; dx++) {
                    if (Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
                    var nx = cx + dx;
                    var ny = cy + dy;
                    if (isTileSafeForPlayer(nx, ny)) {
                        $gamePlayer.locate(nx, ny);
                        showToast("已自動調整至室內可行走座標 (" + nx + ", " + ny + ")");
                        return;
                    }
                }
            }
        }
        // Last resort: enable walkThrough temporarily so player is never trapped
        walkThrough = true;
        notifyParentState();
        showToast("地圖碰撞特殊，已自動開啟穿牆防卡點 (按 Ins 可關閉)");
    }

    function isInBattleContext(scene) {
        if (!scene) return false;
        if (typeof Scene_Battle !== "undefined" && Scene_Battle && scene instanceof Scene_Battle) {
            return true;
        }
        if (
            typeof $gameParty !== "undefined" && $gameParty &&
            typeof $gameParty.inBattle === "function" && $gameParty.inBattle()
        ) {
            if (typeof Scene_MenuBase !== "undefined" && Scene_MenuBase && scene instanceof Scene_MenuBase) {
                return false;
            }
            if (typeof Scene_Title !== "undefined" && Scene_Title && scene instanceof Scene_Title) {
                return false;
            }
            return true;
        }
        return false;
    }

    function isCharacterMovingContext(scene) {
        if (!scene) return false;
        if (typeof Scene_Map !== "undefined" && Scene_Map) {
            if (!(scene instanceof Scene_Map)) return false;
        } else {
            if (typeof Scene_MenuBase !== "undefined" && Scene_MenuBase && scene instanceof Scene_MenuBase) {
                return false;
            }
            if (typeof Scene_Title !== "undefined" && Scene_Title && scene instanceof Scene_Title) {
                return false;
            }
        }
        if (typeof $gamePlayer === "undefined" || !$gamePlayer) return false;

        // Never accelerate map frames while a message/choice window is open
        if (
            typeof $gameMessage !== "undefined" && $gameMessage &&
            typeof $gameMessage.isBusy === "function" && $gameMessage.isBusy()
        ) {
            return false;
        }

        if (typeof $gamePlayer.isMoving === "function" && $gamePlayer.isMoving()) {
            return true;
        }
        if (typeof $gamePlayer.isJumping === "function" && $gamePlayer.isJumping()) {
            return true;
        }
        if (typeof $gamePlayer.vehicle === "function") {
            var veh = $gamePlayer.vehicle();
            if (veh && typeof veh.isMoving === "function" && veh.isMoving()) {
                return true;
            }
        }

        // Seamless tile-boundary continuation while player can move and is holding D-pad or tap-to-move destination
        var canMoveNow = typeof $gamePlayer.canMove === "function" ? Boolean($gamePlayer.canMove()) : false;
        if (canMoveNow) {
            if (typeof Input !== "undefined" && Input && Number(Input.dir4) > 0) {
                var dir = Number(Input.dir4);
                if (
                    walkThrough ||
                    typeof $gamePlayer.canPass !== "function" ||
                    $gamePlayer.canPass($gamePlayer.x, $gamePlayer.y, dir)
                ) {
                    return true;
                }
            }
            if (
                typeof $gameTemp !== "undefined" && $gameTemp &&
                typeof $gameTemp.isDestinationValid === "function" && $gameTemp.isDestinationValid()
            ) {
                return true;
            }
        }

        return false;
    }

    function isSafeToAccelerateScene(sm) {
        if (!sm || !sm._scene) return false;
        // NEVER accelerate while a scene transition or exit is queued/in-progress
        if (sm._nextScene || sm._exiting) return false;
        if (typeof sm.isSceneChanging === "function" && sm.isSceneChanging()) return false;
        // NEVER accelerate during Boot, Save, Load, or Gameover scenes
        if (typeof Scene_Boot !== "undefined" && Scene_Boot && sm._scene instanceof Scene_Boot) return false;
        if (typeof Scene_Save !== "undefined" && Scene_Save && sm._scene instanceof Scene_Save) return false;
        if (typeof Scene_Load !== "undefined" && Scene_Load && sm._scene instanceof Scene_Load) return false;
        if (typeof Scene_Gameover !== "undefined" && Scene_Gameover && sm._scene instanceof Scene_Gameover) return false;
        // Require the current scene to be fully started and idle (not loading/fading/busy)
        if (typeof sm.isCurrentSceneStarted === "function" && !sm.isCurrentSceneStarted()) return false;
        if (typeof sm._scene.isStarted === "function" && !sm._scene.isStarted()) return false;
        if (typeof sm.isCurrentSceneBusy === "function" && sm.isCurrentSceneBusy()) return false;
        if (typeof sm._scene.isBusy === "function" && sm._scene.isBusy()) return false;
        if (typeof sm.isGameActive === "function" && !sm.isGameActive()) return false;
        // Strictly accelerate ONLY during (1) Character Movement on Map or (2) Battle
        return isInBattleContext(sm._scene) || isCharacterMovingContext(sm._scene);
    }

    function wrapSceneManagerSpeed() {
        if (hooksInstalled) return true;
        if (typeof SceneManager === "undefined" || !SceneManager) {
            return false;
        }
        // Wait until the game has booted (all core scripts & third-party plugins loaded)
        // so we NEVER wrap SceneManager mid-plugin-init or double-wrap plugin aliases.
        if (!SceneManager._scene) {
            return false;
        }

        // Preferred Path A (RPG Maker MZ native): hook SceneManager.determineRepeatNumber(deltaTime).
        // MZ's own SceneManager.update() natively loops updateMain() (updateFrameCount -> updateInputData
        // -> updateEffekseer -> changeScene -> updateScene) inside catchException, avoiding ALL out-of-order
        // stage/Effekseer/transition crashes!
        if (typeof SceneManager.determineRepeatNumber === "function") {
            var _origDetermineRepeatNumber = SceneManager.determineRepeatNumber;
            SceneManager.determineRepeatNumber = function(deltaTime) {
                var baseN = _origDetermineRepeatNumber.call(this, deltaTime);
                var mult = SPEEDS[speedIdx];
                if (mult <= 1 || baseN <= 0 || !isSafeToAccelerateScene(this)) {
                    speedAcc = 0;
                    return baseN;
                }
                speedAcc += baseN * mult;
                var steps = Math.floor(speedAcc);
                if (steps < 1) steps = 1;
                if (steps > 3) steps = 3;
                speedAcc -= steps;
                return steps;
            };
            speedHookMode = "mz_repeat";
            hooksInstalled = true;
            return true;
        }

        // Fallback Path B (RPG Maker MV): hook SceneManager.updateScene safely.
        // NEVER calls changeScene() or mutates Graphics.frameCount inside updateScene();
        // only runs extra this._scene.update() ticks when the scene is started, active, and not transitioning,
        // with automatic fallback to 1x if any exotic plugin throws.
        if (typeof SceneManager.updateScene === "function") {
            var _origUpdateScene = SceneManager.updateScene;
            SceneManager.updateScene = function() {
                _origUpdateScene.call(this);
                var mult = SPEEDS[speedIdx];
                if (mult <= 1 || inSpeedStep || !isSafeToAccelerateScene(this)) {
                    speedAcc = 0;
                    return;
                }
                inSpeedStep = true;
                try {
                    speedAcc += (mult - 1);
                    var extra = Math.floor(speedAcc);
                    if (extra > 2) extra = 2;
                    speedAcc -= extra;
                    for (var i = 0; i < extra; i++) {
                        if (!isSafeToAccelerateScene(this)) {
                            speedAcc = 0;
                            break;
                        }
                        if (this._scene && typeof this._scene.update === "function") {
                            this._scene.update();
                        } else {
                            break;
                        }
                    }
                } catch (err) {
                    // Self-heal instead of crashing the game if a third-party plugin dislikes extra ticks
                    speedIdx = 0;
                    speedAcc = 0;
                    notifyParentState();
                    showToast("此場景不支援倍速，已自動恢復 1x 防止崩潰");
                } finally {
                    inSpeedStep = false;
                }
            };
            speedHookMode = "mv_scene_update";
            hooksInstalled = true;
            return true;
        }

        return false;
    }

    function installEngineHooks() {
        hookGraphicsPrintError();
        // Always wait until SceneManager._scene exists (meaning core + plugins finished loading)
        if (typeof SceneManager === "undefined" || !SceneManager || !SceneManager._scene) {
            return false;
        }

        var speedReady = wrapSceneManagerSpeed();

        if (!hookedTitle && typeof Scene_Boot !== "undefined" && Scene_Boot && Scene_Boot.prototype && Scene_Boot.prototype.updateDocumentTitle) {
            hookedTitle = true;
            var _Scene_Boot_updateDocumentTitle = Scene_Boot.prototype.updateDocumentTitle;
            Scene_Boot.prototype.updateDocumentTitle = function() {
                _Scene_Boot_updateDocumentTitle.call(this);
                if (document.title && document.title.indexOf("[FapTool:") === -1) {
                    document.title += TITLE_SUFFIX;
                }
            };
            if (window.parent === window && document.title && document.title.indexOf("[FapTool:") === -1) {
                document.title += TITLE_SUFFIX;
            }
        }

        if (!hookedMapLoaded && typeof Scene_Map !== "undefined" && Scene_Map && Scene_Map.prototype && Scene_Map.prototype.onMapLoaded) {
            hookedMapLoaded = true;
            var _Scene_Map_onMapLoaded = Scene_Map.prototype.onMapLoaded;
            Scene_Map.prototype.onMapLoaded = function() {
                _Scene_Map_onMapLoaded.call(this);
                ensureSafeLandingOnMap();
                notifyParentState();
            };
        }

        // Always display message text immediately in ALL situations (1x~3x, map, events, H-scenes, and battle)
        if (!hookedMessage && typeof Window_Message !== "undefined" && Window_Message && Window_Message.prototype) {
            hookedMessage = true;
            if (typeof Window_Message.prototype.clearFlags === "function") {
                var _Window_Message_clearFlags = Window_Message.prototype.clearFlags;
                Window_Message.prototype.clearFlags = function() {
                    _Window_Message_clearFlags.call(this);
                    this._showFast = true;
                };
            }
            if (typeof Window_Message.prototype.updateShowFast === "function") {
                var _Window_Message_updateShowFast = Window_Message.prototype.updateShowFast;
                Window_Message.prototype.updateShowFast = function() {
                    _Window_Message_updateShowFast.call(this);
                    this._showFast = true;
                };
            }
            if (typeof Window_Message.prototype.updateMessage === "function") {
                var _Window_Message_updateMessage = Window_Message.prototype.updateMessage;
                Window_Message.prototype.updateMessage = function() {
                    if (this._textState) {
                        this._showFast = true;
                        this._lineShowFast = true;
                    }
                    return _Window_Message_updateMessage.call(this);
                };
            }
        }

        if (!hookedPlayer && typeof Game_Player !== "undefined" && Game_Player && Game_Player.prototype) {
            hookedPlayer = true;
            var _Game_Player_isDebugThrough = Game_Player.prototype.isDebugThrough;
            Game_Player.prototype.isDebugThrough = function() {
                return walkThrough || (_Game_Player_isDebugThrough ? _Game_Player_isDebugThrough.call(this) : false);
            };
        }

        if (!hookedActor && typeof Game_Actor !== "undefined" && Game_Actor && Game_Actor.prototype && Game_Actor.prototype.gainHp) {
            hookedActor = true;
            var _Game_Actor_gainHp = Game_Actor.prototype.gainHp;
            Game_Actor.prototype.gainHp = function(value) {
                if (godMode && value < 0) value = 0;
                _Game_Actor_gainHp.call(this, value);
                if (godMode && this._hp < 1) this._hp = 1;
            };
        }

        if (!hookedBattler && typeof Game_BattlerBase !== "undefined" && Game_BattlerBase && Game_BattlerBase.prototype) {
            hookedBattler = true;
            if (typeof Game_BattlerBase.prototype.setHp === "function") {
                var _Game_BattlerBase_setHp = Game_BattlerBase.prototype.setHp;
                Game_BattlerBase.prototype.setHp = function(hp) {
                    if (godMode && this.isActor && this.isActor() && hp < 1) {
                        hp = 1;
                    }
                    _Game_BattlerBase_setHp.call(this, hp);
                };
            }
            if (typeof Game_BattlerBase.prototype.die === "function") {
                var _Game_BattlerBase_die = Game_BattlerBase.prototype.die;
                Game_BattlerBase.prototype.die = function() {
                    if (godMode && this.isActor && this.isActor()) {
                        this._hp = 1;
                        return;
                    }
                    _Game_BattlerBase_die.call(this);
                };
            }
            if (typeof Game_Battler !== "undefined" && Game_Battler && Game_Battler.prototype && typeof Game_Battler.prototype.addState === "function") {
                var _Game_Battler_addState = Game_Battler.prototype.addState;
                Game_Battler.prototype.addState = function(stateId) {
                    if (godMode && this.isActor && this.isActor() && typeof this.deathStateId === "function" && stateId === this.deathStateId()) {
                        if (this._hp < 1) this._hp = 1;
                        return;
                    }
                    _Game_Battler_addState.call(this, stateId);
                };
            }
        }

        return speedReady;
    }

    installEngineHooks();

    // RPG Maker MZ loads core scripts and plugins asynchronously via js/main.js.
    // Poll lightly ONLY until SceneManager._scene is created (meaning all plugins have finished loading),
    // install hooks ONCE, then immediately stop polling.
    var hookPollCount = 0;
    var hookPollTimer = null;
    if (!hooksInstalled) {
        hookPollTimer = setInterval(function() {
            hookPollCount++;
            if (installEngineHooks() || hookPollCount >= 400) {
                clearInterval(hookPollTimer);
                hookPollTimer = null;
                notifyParentState();
            }
        }, 150);
    }

    function toggleWalkThrough() {
        installEngineHooks();
        walkThrough = !walkThrough;
        notifyParentState();
        showToast("穿牆模式: " + (walkThrough ? "開啟 (ON)" : "關閉 (OFF)"));
    }

    function cycleSpeed() {
        installEngineHooks();
        speedIdx = (speedIdx + 1) % SPEEDS.length;
        speedAcc = 0;
        notifyParentState();
        if (!hooksInstalled) {
            showToast("倍速已排程: " + SPEEDS[speedIdx] + "x（載入後於移動／戰鬥自動加速，文字恆直接顯示）");
        } else {
            showToast("倍速模式: " + SPEEDS[speedIdx] + "x" + (SPEEDS[speedIdx] > 1 ? " (僅移動／戰鬥加速・文字直接顯示)" : " (原速・文字直接顯示)"));
        }
    }

    function warpRecollection() {
        installEngineHooks();
        if (
            typeof $gamePlayer === "undefined" || !$gamePlayer ||
            typeof $gameMap === "undefined" || !$gameMap ||
            (typeof $gameMap.mapId === "function" && $gameMap.mapId() <= 0)
        ) {
            showToast("請先進入遊戲地圖畫面後再使用回想傳送");
            return;
        }
        if (typeof $gameParty !== "undefined" && $gameParty && typeof $gameParty.inBattle === "function" && $gameParty.inBattle()) {
            showToast("戰鬥中不可使用回想傳送");
            return;
        }
        if (
            typeof SceneManager !== "undefined" && SceneManager && SceneManager._scene &&
            typeof Scene_Map !== "undefined" && Scene_Map &&
            !(SceneManager._scene instanceof Scene_Map)
        ) {
            showToast("請先回到地圖畫面後再使用回想傳送");
            return;
        }
        // Runtime fallback: scan $dataMapInfos if static list was empty
        if (RECOLLECTION_MAPS.length === 0 && typeof $dataMapInfos !== "undefined" && Array.isArray($dataMapInfos)) {
            $dataMapInfos.forEach(function(info) {
                if (info && info.id > 0 && typeof info.name === "string" && RUNTIME_RECOLL_RE.test(info.name)) {
                    RECOLLECTION_MAPS.push({ id: Number(info.id), name: info.name, spawnX: 8, spawnY: 6, spawnDir: 2 });
                }
            });
        }
        if (RECOLLECTION_MAPS.length === 0) {
            showToast("此遊戲未偵測到回想房地圖");
            return;
        }
        var curMapId = $gameMap.mapId();
        var inRecollection = RECOLLECTION_MAPS.some(function(m) { return m.id === curMapId; });

        if (!inRecollection) {
            prevLocation = { mapId: curMapId, x: $gamePlayer.x, y: $gamePlayer.y, dir: $gamePlayer.direction() };
            recollectionCursor = 0;
        } else {
            recollectionCursor++;
            if (recollectionCursor >= RECOLLECTION_MAPS.length) {
                if (prevLocation && prevLocation.mapId > 0) {
                    $gamePlayer.reserveTransfer(prevLocation.mapId, prevLocation.x, prevLocation.y, prevLocation.dir || 2, 0);
                    showToast("已返回原地圖 (Map " + prevLocation.mapId + ")");
                    prevLocation = null;
                    recollectionCursor = 0;
                    notifyParentState();
                    return;
                }
                recollectionCursor = 0;
            }
        }

        var target = RECOLLECTION_MAPS[recollectionCursor];
        pendingRecollectionVerify = true;
        $gamePlayer.reserveTransfer(target.id, target.spawnX, target.spawnY, target.spawnDir || 2, 0);
        notifyParentState();
        showToast("傳送至回想房：" + target.name + " (" + target.spawnX + "," + target.spawnY + ")，再按 F7 可返回");
    }

    function unlockAllSwitches() {
        installEngineHooks();
        if (typeof $gameSwitches === "undefined" || !$gameSwitches) {
            showToast("請先進入遊戲後再解鎖回想");
            return;
        }
        // Toggle back / Undo ONLY the switches we flipped (never clobbering unrelated later progress!)
        if (switchSnapshot !== null) {
            for (var u = 0; u < switchSnapshot.length; u++) {
                var pair = switchSnapshot[u];
                $gameSwitches.setValue(pair[0], Boolean(pair[1]));
            }
            if (typeof $gameMap !== "undefined" && $gameMap && $gameMap.requestRefresh) $gameMap.requestRefresh();
            switchSnapshot = null;
            notifyParentState();
            showToast("已還原解鎖前的回想開關狀態");
            return;
        }

        var targets = SAFE_SWITCHES.slice();
        // Runtime fallback 1: scan $dataSystem.switches by safe CG keywords (excluding danger switches)
        if (targets.length === 0 && typeof $dataSystem !== "undefined" && $dataSystem && Array.isArray($dataSystem.switches)) {
            for (var si = 1; si < $dataSystem.switches.length; si++) {
                var sName = typeof $dataSystem.switches[si] === "string" ? $dataSystem.switches[si].trim() : "";
                if (sName && RUNTIME_SAFE_CG_RE.test(sName) && !DANGER_SET[si]) {
                    targets.push(si);
                }
            }
        }
        // Runtime fallback 2: collect ONLY Action-Button (trigger===0) condition switches on current map
        if (targets.length === 0 && typeof $dataMap !== "undefined" && $dataMap && Array.isArray($dataMap.events)) {
            var seen = {};
            $dataMap.events.forEach(function(ev) {
                if (!ev || !Array.isArray(ev.pages)) return;
                ev.pages.forEach(function(p) {
                    if (!p || Number(p.trigger) !== 0 || !p.conditions) return;
                    if (p.conditions.switch1Valid && p.conditions.switch1Id > 0 && !DANGER_SET[p.conditions.switch1Id]) {
                        seen[p.conditions.switch1Id] = true;
                    }
                    if (p.conditions.switch2Valid && p.conditions.switch2Id > 0 && !DANGER_SET[p.conditions.switch2Id]) {
                        seen[p.conditions.switch2Id] = true;
                    }
                });
            });
            targets = Object.keys(seen).map(Number);
        }

        if (targets.length === 0) {
            showToast("未偵測到安全的回想開關（為避免自動事件卡死已跳過全開）");
            return;
        }

        var diffList = [];
        for (var i = 0; i < targets.length; i++) {
            var swId = targets[i];
            if (!DANGER_SET[swId]) {
                var prevVal = typeof $gameSwitches.value === "function" ? Boolean($gameSwitches.value(swId)) : Boolean($gameSwitches._data && $gameSwitches._data[swId]);
                diffList.push([swId, prevVal]);
                $gameSwitches.setValue(swId, true);
            }
        }
        switchSnapshot = diffList;
        if (typeof $gameMap !== "undefined" && $gameMap && $gameMap.requestRefresh) $gameMap.requestRefresh();
        notifyParentState();
        showToast("已安全解鎖 " + diffList.length + " 個回想/CG 開關（排除自動事件防卡死，再按 F8 可還原）");
    }

    function toggleGodMode() {
        installEngineHooks();
        godMode = !godMode;
        if (godMode && typeof $gameParty !== "undefined" && $gameParty) {
            try {
                var actors = typeof $gameParty.allMembers === "function" ? $gameParty.allMembers() : $gameParty.members();
                actors.forEach(function(actor) {
                    if (!actor) return;
                    if (typeof actor.isDead === "function" && actor.isDead() && typeof actor.revive === "function") {
                        actor.revive();
                    }
                    var curHp = typeof actor.hp === "number" ? actor.hp : (typeof actor._hp === "number" ? actor._hp : 1);
                    if (curHp < 1 && typeof actor.setHp === "function") {
                        actor.setHp(1);
                    }
                });
            } catch (_) {}
        }
        notifyParentState();
        showToast("主角無敵模式: " + (godMode ? "開啟 (ON)" : "關閉 (OFF)"));
    }

    function instantWinBattle() {
        installEngineHooks();
        if (typeof $gameParty === "undefined" || !$gameParty || !$gameParty.inBattle() || typeof $gameTroop === "undefined" || !$gameTroop) {
            showToast("請在戰鬥畫面中使用戰鬥秒勝");
            return;
        }
        try {
            if (typeof SceneManager !== "undefined" && SceneManager && SceneManager._scene && typeof SceneManager._scene.endCommandSelection === "function") {
                try { SceneManager._scene.endCommandSelection(); } catch (_) {}
            }
            var members = typeof $gameTroop.aliveMembers === "function" ? $gameTroop.aliveMembers() : $gameTroop.members();
            members.forEach(function(enemy) {
                if (!enemy || (typeof enemy.isDead === "function" && enemy.isDead())) return;
                if (typeof enemy.isHidden === "function" && enemy.isHidden()) return;
                enemy.setHp(0);
                if (typeof enemy.die === "function") enemy.die();
                else if (typeof enemy.addState === "function") enemy.addState(enemy.deathStateId());
                if (typeof enemy.performCollapse === "function") enemy.performCollapse();
            });
            if (typeof BattleManager !== "undefined" && BattleManager && BattleManager._phase !== "battleEnd" && typeof BattleManager.checkBattleEnd === "function") {
                BattleManager.checkBattleEnd();
            }
            showToast("戰鬥直接獲勝！");
        } catch (err) {
            showToast("此戰鬥系統不支援直接秒勝，已略過以防崩潰");
        }
    }

    function giveGoldAndHeal() {
        installEngineHooks();
        if (typeof $gameParty === "undefined" || !$gameParty) {
            showToast("請先進入遊戲後再使用滿血加錢");
            return;
        }
        try {
            $gameParty.gainGold(999999);
            var actors = typeof $gameParty.allMembers === "function" ? $gameParty.allMembers() : $gameParty.members();
            actors.forEach(function(actor) { if (actor && typeof actor.recoverAll === "function") actor.recoverAll(); });
            if (typeof SceneManager !== "undefined" && SceneManager && SceneManager._scene) {
                if (SceneManager._scene._statusWindow && typeof SceneManager._scene._statusWindow.refresh === "function") {
                    SceneManager._scene._statusWindow.refresh();
                }
                if (SceneManager._scene._goldWindow && typeof SceneManager._scene._goldWindow.refresh === "function") {
                    SceneManager._scene._goldWindow.refresh();
                }
            }
            showToast("金幣 +999,999 ＆ 全隊滿血滿魔！");
        } catch (err) {
            showToast("滿血加錢套用受限，已安全略過");
        }
    }

    function triggerMenu() {
        installEngineHooks();
        try {
            if (typeof window.focus === "function") window.focus();
            // Direct reliable menu open when standing idle on Scene_Map
            if (
                typeof SceneManager !== "undefined" && SceneManager && SceneManager._scene &&
                typeof Scene_Map !== "undefined" && Scene_Map &&
                SceneManager._scene instanceof Scene_Map &&
                (typeof SceneManager._scene.isMenuEnabled !== "function" || SceneManager._scene.isMenuEnabled()) &&
                (typeof $gameMap === "undefined" || !$gameMap || typeof $gameMap.isEventRunning !== "function" || !$gameMap.isEventRunning()) &&
                (typeof $gameMessage === "undefined" || !$gameMessage || typeof $gameMessage.isBusy !== "function" || !$gameMessage.isBusy())
            ) {
                SceneManager._scene.menuCalling = true;
            }
            if (typeof Input !== "undefined" && Input && Input._currentState) {
                Input._currentState["escape"] = true;
                Input._latestButton = "escape";
                Input._pressedTime = 0;
            }
            if (typeof KeyboardEvent !== "undefined") {
                var downEv = new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true });
                Object.defineProperty(downEv, "keyCode", { get: function() { return 27; } });
                Object.defineProperty(downEv, "which", { get: function() { return 27; } });
                document.dispatchEvent(downEv);
            }
            setTimeout(function() {
                try {
                    if (typeof Input !== "undefined" && Input && Input._currentState) {
                        Input._currentState["escape"] = false;
                    }
                    if (typeof KeyboardEvent !== "undefined") {
                        var upEv = new KeyboardEvent("keyup", { key: "Escape", code: "Escape", keyCode: 27, which: 27, bubbles: true, cancelable: true });
                        Object.defineProperty(upEv, "keyCode", { get: function() { return 27; } });
                        Object.defineProperty(upEv, "which", { get: function() { return 27; } });
                        document.dispatchEvent(upEv);
                    }
                } catch (_) {}
            }, 75);
        } catch (e) {}
    }

    document.addEventListener("keydown", function(e) {
        if (e.key === "Insert") { e.preventDefault(); toggleWalkThrough(); }
        else if (e.key === "F6") { e.preventDefault(); cycleSpeed(); }
        else if (e.key === "F7") { e.preventDefault(); warpRecollection(); }
        else if (e.key === "F8") { e.preventDefault(); unlockAllSwitches(); }
        else if (e.key === "F9") { e.preventDefault(); toggleGodMode(); }
        else if (e.key === "F10") { e.preventDefault(); instantWinBattle(); }
        else if (e.key === "F11") { e.preventDefault(); giveGoldAndHeal(); }
    });

    // Standalone PC floating QoL dock (ONLY when running directly via Game.exe, never duplicated inside FapTool Play Shell)
    function mountStandaloneOverlayIfNeeded() {
        try {
            if (window.parent && window.parent !== window && window.parent.__R18_QOL_OUTER__) return;
            if (typeof document === "undefined" || !document.body || typeof document.createElement !== "function") return;
            if (document.getElementById("r18_qol_standalone")) return;

            var wrap = document.createElement("div");
            wrap.id = "r18_qol_standalone";
            wrap.style.cssText = "position:fixed;top:10px;left:10px;z-index:2147483646;font-family:sans-serif;user-select:none;";

            var stopGameTouch = function(ev) { ev.stopPropagation(); };
            ["mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "touchend", "click"].forEach(function(evtName) {
                wrap.addEventListener(evtName, stopGameTouch);
            });

            var row = document.createElement("div");
            row.style.cssText = "display:flex;align-items:center;gap:6px;opacity:0.48;transition:opacity 0.18s;";
            wrap.addEventListener("mouseenter", function() { row.style.opacity = "1"; });
            wrap.addEventListener("mouseleave", function() { if (panel.style.display === "none") row.style.opacity = "0.48"; });

            var mkPill = function(label, title, borderColor, color) {
                var b = document.createElement("button");
                b.type = "button";
                b.textContent = label;
                b.title = title;
                b.style.cssText = "min-width:36px;height:36px;padding:0 10px;border-radius:18px;border:1.5px solid " + borderColor + ";background:rgba(11,13,18,0.88);color:" + color + ";font-size:12.5px;font-weight:700;cursor:pointer;box-shadow:0 3px 12px rgba(0,0,0,0.55);";
                return b;
            };

            var qBtn = mkPill("Q", "展開 FapTool 外掛選單", "#e11d48", "#fda4af");
            qBtn.setAttribute("data-r18-toggle", "1");
            var sBtn = mkPill("1x", "切換遊戲倍速 (F6)", "rgba(255,255,255,0.28)", "#f3f4f6");
            sBtn.setAttribute("data-r18-speed", "1");
            row.appendChild(qBtn);
            row.appendChild(sBtn);

            var panel = document.createElement("div");
            panel.setAttribute("data-r18-panel", "1");
            panel.style.cssText = "display:none;grid-template-columns:repeat(2,minmax(108px,1fr));gap:6px;margin-top:6px;width:248px;background:rgba(15,19,28,0.96);border:1px solid #2b3345;border-radius:10px;padding:10px;box-shadow:0 12px 32px rgba(0,0,0,0.78);";

            var btns = {};
            var items = [
                { key: "walk", act: "toggleWalkThrough", label: "穿牆開關", fn: toggleWalkThrough },
                { key: "speed", act: "cycleSpeed", label: "倍速 1x (F6)", fn: cycleSpeed },
                { key: "warp", act: "warpRecollection", label: "回想傳送", fn: function() { panel.style.display = "none"; row.style.opacity = "0.48"; warpRecollection(); } },
                { key: "cg", act: "unlockAllSwitches", label: "安全全CG", fn: unlockAllSwitches },
                { key: "god", act: "toggleGodMode", label: "主角無敵", fn: toggleGodMode },
                { key: "win", act: "instantWinBattle", label: "戰鬥秒勝", fn: function() { panel.style.display = "none"; row.style.opacity = "0.48"; instantWinBattle(); } },
                { key: "heal", act: "giveGoldAndHeal", label: "滿血加錢", fn: giveGoldAndHeal },
                { key: "menu", act: "triggerMenu", label: "選單 (ESC)", fn: function() { panel.style.display = "none"; row.style.opacity = "0.48"; triggerMenu(); } }
            ];
            items.forEach(function(item) {
                var b = document.createElement("button");
                b.type = "button";
                b.setAttribute("data-r18-act", item.act);
                b.textContent = item.label;
                b.style.cssText = "min-height:36px;background:#1c2230;color:#f3f4f6;border:1px solid #2e364a;border-radius:7px;padding:4px 8px;font-size:12px;font-weight:600;cursor:pointer;";
                b.addEventListener("click", function(e) { e.preventDefault(); e.stopPropagation(); item.fn(); });
                panel.appendChild(b);
                btns[item.key] = b;
            });

            var setActiveStyle = function(el, active) {
                if (!el) return;
                el.style.borderColor = active ? "#e11d48" : "#2e364a";
                el.style.background = active ? "rgba(225,29,72,0.32)" : "#1c2230";
            };
            standaloneUiUpdater = function(st) {
                sBtn.textContent = st.speed + "x";
                sBtn.style.borderColor = st.speed > 1 ? "#e11d48" : "rgba(255,255,255,0.28)";
                sBtn.style.background = st.speed > 1 ? "rgba(225,29,72,0.32)" : "rgba(11,13,18,0.88)";
                btns.speed.textContent = "倍速 " + st.speed + "x (F6)";
                setActiveStyle(btns.speed, st.speed > 1);
                btns.walk.textContent = st.walkThrough ? "穿牆：開" : "穿牆開關";
                setActiveStyle(btns.walk, st.walkThrough);
                btns.god.textContent = st.godMode ? "無敵：開" : "主角無敵";
                setActiveStyle(btns.god, st.godMode);
                btns.cg.textContent = st.switchesUnlocked ? "全CG：開 (還原)" : "安全全CG";
                setActiveStyle(btns.cg, st.switchesUnlocked);
                btns.warp.textContent = st.inRecollection ? "返回原圖 (F7)" : "回想傳送";
                setActiveStyle(btns.warp, st.inRecollection);
            };

            qBtn.addEventListener("click", function(e) {
                e.preventDefault();
                e.stopPropagation();
                var open = panel.style.display === "none";
                panel.style.display = open ? "grid" : "none";
                row.style.opacity = open ? "1" : "0.48";
                if (open) standaloneUiUpdater(buildPublicState());
            });
            sBtn.addEventListener("click", function(e) {
                e.preventDefault();
                e.stopPropagation();
                cycleSpeed();
            });

            wrap.appendChild(row);
            wrap.appendChild(panel);
            document.body.appendChild(wrap);
            standaloneUiUpdater(buildPublicState());
        } catch (_) {}
    }

    if (typeof document !== "undefined") {
        if (document.body) {
            mountStandaloneOverlayIfNeeded();
        } else if (typeof document.addEventListener === "function") {
            document.addEventListener("DOMContentLoaded", mountStandaloneOverlayIfNeeded);
        }
    }

    function installStandaloneEscapeGuards() {
        try {
            var guardFn = function(host, prop) {
                if (!host || typeof host[prop] !== "function" || host[prop].__faptoolEscGuarded) return;
                var _orig = host[prop];
                var wrapped = function(text) {
                    var safeText = text == null ? "" : (typeof text === "string" ? text : String(text));
                    var args = Array.prototype.slice.call(arguments);
                    if (args.length === 0) args.push(safeText);
                    else args[0] = safeText;
                    try {
                        var out = _orig.apply(this, args);
                        return out == null ? "" : (typeof out === "string" ? out : String(out));
                    } catch (err) {
                        var msg = err && err.message ? String(err.message) : "";
                        if ((err instanceof TypeError || (err && err.name === "TypeError")) && msg.indexOf("replace") !== -1) {
                            return safeText;
                        }
                        throw err;
                    }
                };
                wrapped.__faptoolEscGuarded = true;
                host[prop] = wrapped;
            };
            if (typeof Window_Base !== "undefined" && Window_Base.prototype) {
                guardFn(Window_Base.prototype, "convertEscapeCharacters");
            }
            var pmx = (typeof PluginManagerEx !== "undefined") ? PluginManagerEx : window.PluginManagerEx;
            if (pmx) {
                guardFn(pmx, "convertEscapeCharactersEx");
                guardFn(pmx, "convertEscapeCharacters");
            }
        } catch (_) {}
        try {
            if (typeof window.__ftInstallAntiWatermarkHooks === "function") window.__ftInstallAntiWatermarkHooks();
        } catch (_) {}
    }
    __ANTI_WATERMARK_SNIPPET__
    installStandaloneEscapeGuards();

    window.__R18_QOL_API__ = {
        ensureHooks: function() { installStandaloneEscapeGuards(); return installEngineHooks(); },
        toggleWalkThrough: function() { toggleWalkThrough(); return walkThrough; },
        cycleSpeed: function() { cycleSpeed(); return SPEEDS[speedIdx]; },
        warpRecollection: function() { warpRecollection(); },
        unlockAllSwitches: function() { unlockAllSwitches(); },
        toggleGodMode: function() { toggleGodMode(); return godMode; },
        instantWinBattle: function() { instantWinBattle(); },
        giveGoldAndHeal: function() { giveGoldAndHeal(); },
        triggerMenu: function() { triggerMenu(); },
        getState: function() { return buildPublicState(); }
    };
})();
`;

export function renderQolPluginJs(gameRoot: string, overrideMapId?: number): {
  code: string;
  analysis: QolGameAnalysis;
} {
  let analysis: QolGameAnalysis = {
    recollectionMaps: [],
    safeRecollectionSwitches: [],
    dangerSwitches: [],
  };
  try {
    analysis = analyzeGameQolMetadata(gameRoot);
  } catch {
    // fallback to empty metadata
  }
  if (overrideMapId !== undefined && overrideMapId > 0) {
    const exists = analysis.recollectionMaps.some((m) => m.id === overrideMapId);
    if (!exists) {
      analysis.recollectionMaps.unshift({
        id: Math.floor(overrideMapId),
        name: `Map ${overrideMapId}`,
        spawnX: 8,
        spawnY: 6,
        spawnDir: 2,
      });
    }
  }
  const safeMetaJson = JSON.stringify(analysis).replace(/<\//g, '<\\/');
  const code = PLUGIN_JS_TEMPLATE.replace('__QOL_META_JSON__', () => safeMetaJson).replace(
    '__ANTI_WATERMARK_SNIPPET__',
    () => renderAntiWatermarkRuntimeSnippet(),
  );
  return { code, analysis };
}

function findJsDir(gameRoot: string): string {
  const dataDir = findDataDir(gameRoot);
  const jsDir = path.join(path.dirname(dataDir), 'js');
  fs.mkdirSync(jsDir, { recursive: true });
  return jsDir;
}

export function installQolPlugin(
  gameRoot: string,
  recollectionMapId?: number,
): {
  plugin_path: string;
  recollection_map_id: number;
  detected_maps: RecollectionMapInfo[];
  safe_switch_count: number;
  excluded_danger_switches: number;
} {
  const jsDir = findJsDir(gameRoot);
  const pluginsDir = path.join(jsDir, 'plugins');
  fs.mkdirSync(pluginsDir, { recursive: true });

  const { code, analysis } = renderQolPluginJs(gameRoot, recollectionMapId);
  const mapId = analysis.recollectionMaps.length > 0 ? analysis.recollectionMaps[0].id : 0;

  const pluginFile = path.join(pluginsDir, 'R18Translator_QoL.js');
  fs.writeFileSync(pluginFile, code, 'utf8');

  upsertFapToolPlugin(jsDir, {
    name: 'R18Translator_QoL',
    status: true,
    description:
      'FapTool QoL: WalkThrough(Ins), Speed(F6), SmartRecollection(F7), SafeSwitches(F8), God(F9), Win(F10), Heal(F11)',
    parameters: {},
  });

  return {
    plugin_path: pluginFile,
    recollection_map_id: mapId,
    detected_maps: analysis.recollectionMaps,
    safe_switch_count: analysis.safeRecollectionSwitches.length,
    excluded_danger_switches: analysis.dangerSwitches.length,
  };
}

export function restoreQolPlugin(gameRoot: string): boolean {
  const jsDir = findJsDir(gameRoot);
  const pluginsJs = path.join(jsDir, 'plugins.js');
  const bak = path.join(jsDir, 'plugins.js.bak');
  const pluginFile = path.join(jsDir, 'plugins', 'R18Translator_QoL.js');

  let restored = false;
  if (fs.existsSync(bak)) {
    fs.copyFileSync(bak, pluginsJs);
    restored = true;
  }
  if (fs.existsSync(pluginFile)) {
    fs.unlinkSync(pluginFile);
    restored = true;
  }
  return restored;
}
