/**
 * High-speed single-pass async game discovery, mtime-fingerprinted entry extraction cache,
 * and drag-and-drop game executable / folder path resolution.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectAdvGame } from './advParser';
import { detectRpgmEngine, type TextEntry } from './rpgmParser';
import { listWindowsDrives } from './runtimePaths';
import { inspectUnityWebGlGame } from './unityParser';
import { inspectWolfGame } from './wolfParser';

export interface DiscoveredGameItem {
  name: string;
  path: string;
  data_dir?: string;
  engine: string;
  is_demo: boolean;
}

export interface SubdirItem {
  name: string;
  path: string;
  is_rpgm: boolean;
  engine: string;
  is_demo: boolean;
}

export interface FastBrowseResult {
  subdirs: SubdirItem[];
  detectedGames: DiscoveredGameItem[];
  currentIsGame: boolean;
  currentEngine: string;
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '.vscode',
  '.idea',
  '.playwright-cli',
  '.aistudio',
  '__pycache__',
  'data_backup',
  'www_backup',
  'adv_backup',
  'wolf_backup',
  'assets',
  'covers',
  'dist',
  'release-build',
  'img',
  'audio',
  'movies',
  'movie',
  'fonts',
  'save',
  'saves',
  'locales',
  'swiftshader',
  'shader_cache',
  'shaders',
  'sound',
  'sounds',
  'bgm',
  'bgs',
  'se',
  'me',
  'voice',
  'voices',
  'cg',
  'picture',
  'pictures',
  'system volume information',
  '$recycle.bin',
  'windows',
  'programdata',
  'program files',
  'program files (x86)',
  'recovery',
  'perflogs',
  'appdata',
  'library',
]);

const GAME_INNER_SUBDIRS = new Set(['www', 'data', 'game', 'js', 'plugins', 'scenario', 'script', 'scripts', 'build']);

/**
 * Strips surrounding quotes, converts file:/// URIs, and if the target path points to
 * a file (e.g. Game.exe, index.html, System.json, Game.rpgproject, .wolf, .xp3),
 * resolves cleanly to its parent game root directory.
 */
export function resolveGameTargetPath(rawInput: string, baseDir?: string): string {
  let cleaned = String(rawInput || '').trim();
  if (!cleaned) return '';

  // Strip surrounding single or double quotes (common when dragging or pasting from Windows Explorer)
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  // Convert file:// URIs (e.g. file:///C:/Games/MyRPG/Game.exe or file:///tmp/demo/Game.exe)
  if (/^file:\/\//i.test(cleaned)) {
    try {
      cleaned = fileURLToPath(cleaned);
    } catch {
      cleaned = decodeURIComponent(cleaned.replace(/^file:\/+/i, process.platform === 'win32' ? '' : '/'));
    }
  }

  if (!cleaned) return '';
  let resolved = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(baseDir || process.cwd(), cleaned);

  // If the path is an existing file (e.g., Game.exe, nw.exe, index.html, Data.wolf, data.xp3), lift to parent folder
  try {
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      resolved = path.dirname(resolved);
    } else if (!fs.existsSync(resolved)) {
      // Even if non-existent (e.g. unit test or synthetic path), strip obvious executable/script filenames
      const ext = path.extname(resolved).toLowerCase();
      if (
        ['.exe', '.bat', '.cmd', '.lnk', '.rpgproject', '.rmmzproject', '.wolf', '.xp3', '.ks', '.rpy', '.ast', '.pfs', '.html'].includes(ext) ||
        /\.pfs\.\d{3,4}$/i.test(resolved)
      ) {
        resolved = path.dirname(resolved);
      }
    }
  } catch {
    // ignore stat errors
  }

  // If user dropped a file inside an inner game folder (e.g. www/index.html or data/System.json), walk up to game root
  if (fs.existsSync(resolved)) {
    for (let step = 0; step < 2; step++) {
      const baseName = path.basename(resolved).toLowerCase();
      if (!GAME_INNER_SUBDIRS.has(baseName)) break;
      const parent = path.dirname(resolved);
      if (!parent || parent === resolved) break;
      if (quickDetectGameEngine(parent).isGame) {
        resolved = parent;
        continue;
      }
      break;
    }
  }

  return resolved;
}

/**
 * Fast, low-syscall game engine detection using pre-read directory entries when available.
 */
export function quickDetectGameEngine(
  dirPath: string,
  dirents?: fs.Dirent[],
): { isGame: boolean; engine: string; isRpgm: boolean; dataDir?: string } {
  let namesLower: Set<string>;
  let dirNamesLower: Set<string>;
  if (dirents) {
    namesLower = new Set();
    dirNamesLower = new Set();
    for (const ent of dirents) {
      const low = ent.name.toLowerCase();
      namesLower.add(low);
      if (ent.isDirectory()) dirNamesLower.add(low);
    }
  } else {
    namesLower = new Set();
    dirNamesLower = new Set();
    try {
      const list = fs.readdirSync(dirPath, { withFileTypes: true });
      for (const ent of list) {
        const low = ent.name.toLowerCase();
        namesLower.add(low);
        if (ent.isDirectory()) dirNamesLower.add(low);
      }
    } catch {
      return { isGame: false, engine: '', isRpgm: false };
    }
  }

  // 1. RPG Maker MZ / MV fast signature check (only 1-2 stat calls when 'data' or 'www' exists)
  if (dirNamesLower.has('www')) {
    const mvSys = path.join(dirPath, 'www', 'data', 'System.json');
    if (fs.existsSync(mvSys)) {
      return { isGame: true, engine: 'MV', isRpgm: true, dataDir: path.join(dirPath, 'www', 'data') };
    }
  }
  if (dirNamesLower.has('data')) {
    const mzSys = path.join(dirPath, 'data', 'System.json');
    if (fs.existsSync(mzSys)) {
      return { isGame: true, engine: detectRpgmEngine(dirPath), isRpgm: true, dataDir: path.join(dirPath, 'data') };
    }
  }

  // 2. WOLF RPG signature pre-filter: requires 'data' dir or '.wolf' file
  let maybeWolf = dirNamesLower.has('data');
  if (!maybeWolf) {
    for (const n of namesLower) {
      if (n.endsWith('.wolf') || n === 'game.exe' || n === 'gamepro.exe') {
        maybeWolf = true;
        break;
      }
    }
  }
  if (maybeWolf) {
    const wolf = inspectWolfGame(dirPath);
    if (wolf) {
      return { isGame: true, engine: wolf.engine, isRpgm: false, dataDir: wolf.dataDir };
    }
  }

  // 3. ADV engines pre-filter (KiriKiri .xp3/.ks, Tyrano data/scenario, Ren'Py game/, Artemis .pfs/.ast/script/)
  let maybeAdv = dirNamesLower.has('data') || dirNamesLower.has('game') || dirNamesLower.has('script') || dirNamesLower.has('scenario');
  if (!maybeAdv) {
    for (const n of namesLower) {
      if (
        n.endsWith('.xp3') ||
        n.endsWith('.ks') ||
        n.endsWith('.rpy') ||
        n.endsWith('.ast') ||
        n.endsWith('.pfs') ||
        /\.pfs\.\d{3,4}$/i.test(n) ||
        n === 'tyrano'
      ) {
        maybeAdv = true;
        break;
      }
    }
  }
  if (maybeAdv) {
    const adv = inspectAdvGame(dirPath);
    if (adv) {
      return { isGame: true, engine: adv.engine, isRpgm: false, dataDir: adv.webRoot || adv.rootDir };
    }
  }

  // 4. Unity WebGL pre-filter: requires index.html + Build/
  if (namesLower.has('index.html') && dirNamesLower.has('build')) {
    const unity = inspectUnityWebGlGame(dirPath);
    if (unity) {
      return { isGame: true, engine: unity.engine, isRpgm: false, dataDir: dirPath };
    }
  }

  return { isGame: false, engine: '', isRpgm: false };
}

function shouldSkipDirName(name: string): boolean {
  if (!name || name.startsWith('.')) return true;
  const low = name.toLowerCase();
  if (SKIP_DIRS.has(low)) return true;
  if (low.endsWith('_backup') || low.endsWith('.bak')) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Single-Pass Async Directory Browse & Game Discovery with TTL Cache
// ---------------------------------------------------------------------------

interface BrowseCacheEntry {
  createdAt: number;
  result: FastBrowseResult;
}

const BROWSE_CACHE = new Map<string, BrowseCacheEntry>();
const BROWSE_CACHE_TTL_MS = 15_000;

export function invalidateBrowseCache(dirPath?: string): void {
  if (!dirPath) {
    BROWSE_CACHE.clear();
    return;
  }
  const resolved = path.resolve(dirPath);
  BROWSE_CACHE.delete(resolved);
  BROWSE_CACHE.delete(path.dirname(resolved));
}

export async function fastBrowseDirectory(
  targetDir: string,
  opts: {
    demoGameDir?: string;
    appRoot?: string;
    maxDepth?: number;
    maxVisitedDirs?: number;
    forceRefresh?: boolean;
  } = {},
): Promise<FastBrowseResult> {
  const resolvedTarget = path.resolve(targetDir);
  const now = Date.now();
  if (!opts.forceRefresh) {
    const cached = BROWSE_CACHE.get(resolvedTarget);
    if (cached && now - cached.createdAt < BROWSE_CACHE_TTL_MS) {
      return cached.result;
    }
  }

  const maxDepth = opts.maxDepth ?? 3;
  const maxVisitedDirs = opts.maxVisitedDirs ?? 800;
  const resolvedDemo = opts.demoGameDir ? path.resolve(opts.demoGameDir) : '';

  let rootDirents: fs.Dirent[] = [];
  try {
    rootDirents = await fsp.readdir(resolvedTarget, { withFileTypes: true });
  } catch {
    rootDirents = [];
  }

  const curDetect = quickDetectGameEngine(resolvedTarget, rootDirents);
  const detectedGames: DiscoveredGameItem[] = [];
  const seenGamePaths = new Set<string>();
  const subdirs: SubdirItem[] = [];

  const pushGame = (dir: string, engine: string, dataDir?: string) => {
    const rp = path.resolve(dir);
    if (seenGamePaths.has(rp)) return;
    seenGamePaths.add(rp);
    detectedGames.push({
      name: path.basename(rp),
      path: rp,
      data_dir: dataDir || rp,
      engine,
      is_demo: Boolean(resolvedDemo && rp === resolvedDemo),
    });
  };

  if (curDetect.isGame) {
    pushGame(resolvedTarget, curDetect.engine, curDetect.dataDir);
  }

  // BFS queue with bounded async concurrency (12 concurrent readdir calls)
  const queue: Array<{ dir: string; depth: number; isDirectChild: boolean; name: string }> = [];
  for (const ent of rootDirents) {
    if (!ent.isDirectory()) continue;
    if (shouldSkipDirName(ent.name)) continue;
    queue.push({
      dir: path.join(resolvedTarget, ent.name),
      depth: 1,
      isDirectChild: true,
      name: ent.name,
    });
  }

  let visited = 0;
  let cursor = 0;
  const concurrency = 12;

  const worker = async () => {
    while (cursor < queue.length && visited < maxVisitedDirs) {
      const item = queue[cursor++];
      visited++;
      let dirents: fs.Dirent[];
      try {
        dirents = await fsp.readdir(item.dir, { withFileTypes: true });
      } catch {
        if (item.isDirectChild) {
          subdirs.push({
            name: item.name,
            path: item.dir,
            is_rpgm: false,
            engine: '',
            is_demo: Boolean(resolvedDemo && path.resolve(item.dir) === resolvedDemo),
          });
        }
        continue;
      }

      const detected = quickDetectGameEngine(item.dir, dirents);
      if (item.isDirectChild) {
        subdirs.push({
          name: item.name,
          path: item.dir,
          is_rpgm: detected.isGame,
          engine: detected.engine,
          is_demo: Boolean(resolvedDemo && path.resolve(item.dir) === resolvedDemo),
        });
      }

      if (detected.isGame) {
        pushGame(item.dir, detected.engine, detected.dataDir);
        // Prune: do NOT recurse inside a recognized game folder (saves thousands of img/audio/data reads!)
        continue;
      }

      if (item.depth < maxDepth && visited + queue.length - cursor < maxVisitedDirs) {
        for (const sub of dirents) {
          if (!sub.isDirectory()) continue;
          if (shouldSkipDirName(sub.name)) continue;
          queue.push({
            dir: path.join(item.dir, sub.name),
            depth: item.depth + 1,
            isDirectChild: false,
            name: sub.name,
          });
        }
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () => worker()));

  // Include bundled demo game if present and valid
  if (resolvedDemo && fs.existsSync(path.join(resolvedDemo, 'data', 'System.json'))) {
    pushGame(resolvedDemo, detectRpgmEngine(resolvedDemo), path.join(resolvedDemo, 'data'));
  }

  subdirs.sort((a, b) => Number(b.is_rpgm) - Number(a.is_rpgm) || a.name.localeCompare(b.name));
  detectedGames.sort((a, b) => Number(b.is_demo) - Number(a.is_demo) || a.name.localeCompare(b.name));

  const result: FastBrowseResult = {
    subdirs,
    detectedGames,
    currentIsGame: curDetect.isGame,
    currentEngine: curDetect.engine,
  };

  // Bound cache size
  if (BROWSE_CACHE.size > 40) {
    const oldestKey = BROWSE_CACHE.keys().next().value;
    if (oldestKey) BROWSE_CACHE.delete(oldestKey);
  }
  BROWSE_CACHE.set(resolvedTarget, { createdAt: now, result });
  return result;
}

// ---------------------------------------------------------------------------
// Mtime-Fingerprinted Game Entry Extraction Cache
// ---------------------------------------------------------------------------

interface EntryCacheRecord {
  fingerprint: string;
  entries: TextEntry[];
  cachedAt: number;
}

const ENTRY_CACHE = new Map<string, EntryCacheRecord>();

function computeGameDataFingerprint(gameDir: string, scanJs: boolean): string {
  const parts: string[] = [`parserVer:4`, `scanJs:${scanJs ? 1 : 0}`];
  const candidateDirs = [
    path.join(gameDir, 'data'),
    path.join(gameDir, 'www', 'data'),
    path.join(gameDir, 'Data'),
    path.join(gameDir, 'Data', 'BasicData'),
    path.join(gameDir, 'Data', 'MapData'),
    path.join(gameDir, 'game'),
    path.join(gameDir, 'script'),
    gameDir,
  ];
  // Dynamically include non-media subdirectories (up to 2 levels under gameDir / www) so custom extra-doc folders
  // (e.g. events/, scenes/, quest/, csv/, text/) are accurately fingerprinted on edit/patch/restore.
  const dynamicParents = [
    gameDir,
    path.join(gameDir, 'www'),
    path.join(gameDir, 'data'),
    path.join(gameDir, 'www', 'data'),
  ];
  for (const pDir of dynamicParents) {
    try {
      const subEnts = fs.readdirSync(pDir, { withFileTypes: true });
      for (const ent of subEnts) {
        if (!ent.isDirectory() || shouldSkipDirName(ent.name)) continue;
        if (ent.name.toLowerCase() === 'js') continue;
        candidateDirs.push(path.join(pDir, ent.name));
      }
    } catch {
      // ignore missing parent
    }
  }
  if (scanJs) {
    candidateDirs.push(
      path.join(gameDir, 'js'),
      path.join(gameDir, 'js', 'plugins'),
      path.join(gameDir, 'www', 'js'),
      path.join(gameDir, 'www', 'js', 'plugins'),
    );
  }

  const seenDirs = new Set<string>();
  for (const dir of candidateDirs) {
    const rp = path.resolve(dir);
    if (seenDirs.has(rp)) continue;
    seenDirs.add(rp);
    try {
      const st = fs.statSync(rp);
      if (!st.isDirectory()) continue;
      parts.push(`D:${path.relative(gameDir, rp)}:${Math.trunc(st.mtimeMs)}`);
      const ents = fs.readdirSync(rp, { withFileTypes: true });
      for (const ent of ents) {
        if (!ent.isFile()) continue;
        const low = ent.name.toLowerCase();
        if (
          low.endsWith('.json') ||
          low.endsWith('.csv') ||
          low.endsWith('.tsv') ||
          low.endsWith('.txt') ||
          low.endsWith('.mps') ||
          low.endsWith('.dat') ||
          low.endsWith('.project') ||
          low.endsWith('.ks') ||
          low.endsWith('.rpy') ||
          low.endsWith('.ast') ||
          low.endsWith('.xp3') ||
          low.endsWith('.pfs') ||
          /\.pfs\.\d{3,4}$/i.test(low) ||
          low === 'plugins.js'
        ) {
          try {
            const fst = fs.statSync(path.join(rp, ent.name));
            parts.push(`F:${ent.name}:${fst.size}:${Math.trunc(fst.mtimeMs)}`);
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore missing subdir
    }
  }
  return parts.join('|');
}

export function invalidateEntryCache(gameDir?: string): void {
  if (!gameDir) {
    ENTRY_CACHE.clear();
    return;
  }
  const prefix = `${path.resolve(gameDir)}::`;
  for (const k of ENTRY_CACHE.keys()) {
    if (k.startsWith(prefix)) {
      ENTRY_CACHE.delete(k);
    }
  }
}

export function getCachedGameEntries(
  gameDir: string,
  scanJs: boolean,
  extractor: (dir: string, scanPluginsJs: boolean) => TextEntry[],
  forceRefresh = false,
): TextEntry[] {
  const resolved = path.resolve(gameDir);
  const key = `${resolved}::${scanJs ? '1' : '0'}`;
  const fp = computeGameDataFingerprint(resolved, scanJs);

  if (!forceRefresh) {
    const existing = ENTRY_CACHE.get(key);
    if (existing && existing.fingerprint === fp) {
      return existing.entries;
    }
  }

  const entries = extractor(resolved, scanJs);
  if (ENTRY_CACHE.size > 16) {
    const oldestKey = ENTRY_CACHE.keys().next().value;
    if (oldestKey) ENTRY_CACHE.delete(oldestKey);
  }
  ENTRY_CACHE.set(key, { fingerprint: fp, entries, cachedAt: Date.now() });
  return entries;
}

// ---------------------------------------------------------------------------
// Drag-and-Drop Game Executable / Folder Resolver
// ---------------------------------------------------------------------------

export interface DropResolveInput {
  raw_path?: string;
  file_name?: string;
  file_size?: number;
  last_modified?: number;
  folder_name?: string;
  child_names?: string[];
}

export interface DropCandidate {
  path: string;
  name: string;
  engine: string;
  matched_by: string;
}

export interface DropResolveResult {
  ok: boolean;
  resolved_dir: string;
  engine: string;
  mode: 'direct' | 'exact_match' | 'candidates' | 'not_found';
  candidates: DropCandidate[];
  message: string;
}

function buildPrioritySearchRoots(extraRoots: string[]): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (p: string) => {
    if (!p) return;
    try {
      const rp = path.resolve(p);
      if (seen.has(rp)) return;
      if (fs.existsSync(rp) && fs.statSync(rp).isDirectory()) {
        seen.add(rp);
        candidates.push(rp);
      }
    } catch {
      // ignore inaccessible roots
    }
  };

  for (const r of extraRoots) add(r);

  const home = os.homedir();
  add(path.join(home, 'Desktop'));
  add(path.join(home, 'Downloads'));
  add(path.join(home, 'Documents'));
  add(path.join(home, 'Games'));
  add(home);

  for (const drv of listWindowsDrives()) {
    add(path.join(drv, 'Games'));
    add(path.join(drv, 'Game'));
    add(path.join(drv, 'DLsite'));
    add(drv);
  }
  return candidates;
}

export async function resolveDroppedGameTarget(
  input: DropResolveInput,
  searchContext: { appRoot: string; extraRoots?: string[]; timeoutMs?: number },
): Promise<DropResolveResult> {
  // Mode 1: Direct full OS path or file:// URI available
  if (input.raw_path && input.raw_path.trim()) {
    const resolvedDir = resolveGameTargetPath(input.raw_path, searchContext.appRoot);
    if (resolvedDir && fs.existsSync(resolvedDir) && fs.statSync(resolvedDir).isDirectory()) {
      const det = quickDetectGameEngine(resolvedDir);
      return {
        ok: true,
        resolved_dir: resolvedDir,
        engine: det.engine || '',
        mode: 'direct',
        candidates: [{ path: resolvedDir, name: path.basename(resolvedDir), engine: det.engine, matched_by: 'path' }],
        message: det.isGame
          ? `已解析遊戲目錄（${det.engine}）：${path.basename(resolvedDir)}`
          : `已解析目錄：${resolvedDir}`,
      };
    }
  }

  const fileName = String(input.file_name || '').trim();
  const folderName = String(input.folder_name || '').trim();
  const fileSize = typeof input.file_size === 'number' && Number.isFinite(input.file_size) ? input.file_size : -1;
  const lastMod = typeof input.last_modified === 'number' && Number.isFinite(input.last_modified) ? input.last_modified : -1;
  const childNames = Array.isArray(input.child_names)
    ? input.child_names.map((n) => String(n || '').toLowerCase()).filter(Boolean)
    : [];

  if (!fileName && !folderName) {
    return {
      ok: false,
      resolved_dir: '',
      engine: '',
      mode: 'not_found',
      candidates: [],
      message: '未收到有效的檔案或資料夾資訊',
    };
  }

  const targetFileLower = fileName.toLowerCase();
  const targetFolderLower = folderName.toLowerCase();
  const roots = buildPrioritySearchRoots([
    ...(searchContext.extraRoots || []),
    searchContext.appRoot,
  ]);

  const deadline = Date.now() + Math.max(800, searchContext.timeoutMs ?? 2600);
  const visited = new Set<string>();
  const matches: Array<DropCandidate & { score: number }> = [];
  const seenMatches = new Set<string>();

  const queue: Array<{ dir: string; depth: number }> = roots.map((dir) => ({ dir, depth: 0 }));
  let cursor = 0;
  const maxDirs = 1800;
  let scannedDirs = 0;

  const worker = async () => {
    while (cursor < queue.length && scannedDirs < maxDirs && Date.now() < deadline) {
      const item = queue[cursor++];
      const rp = path.resolve(item.dir);
      if (visited.has(rp)) continue;
      visited.add(rp);
      scannedDirs++;

      let dirents: fs.Dirent[];
      try {
        dirents = await fsp.readdir(rp, { withFileTypes: true });
      } catch {
        continue;
      }

      // Check folder name match (for dropped folder)
      if (targetFolderLower && path.basename(rp).toLowerCase() === targetFolderLower) {
        const det = quickDetectGameEngine(rp, dirents);
        if (det.isGame || childNames.length > 0) {
          const entrySet = new Set(dirents.map((d) => d.name.toLowerCase()));
          const overlap = childNames.filter((c) => entrySet.has(c)).length;
          if (det.isGame || overlap >= Math.min(2, childNames.length)) {
            if (!seenMatches.has(rp)) {
              seenMatches.add(rp);
              matches.push({
                path: rp,
                name: path.basename(rp),
                engine: det.engine,
                matched_by: 'folder',
                score: (det.isGame ? 100 : 20) + overlap * 10,
              });
            }
            continue;
          }
        }
      }

      // Check executable / file match inside this directory
      if (targetFileLower) {
        const matchedFile = dirents.find((d) => d.isFile() && d.name.toLowerCase() === targetFileLower);
        if (matchedFile) {
          try {
            const st = await fsp.stat(path.join(rp, matchedFile.name));
            const sizeMatches = fileSize < 0 || st.size === fileSize;
            const mtimeClose = lastMod < 0 || Math.abs(st.mtimeMs - lastMod) <= 5000;
            if (sizeMatches) {
              const targetRoot = resolveGameTargetPath(path.join(rp, matchedFile.name));
              const det = quickDetectGameEngine(targetRoot);
              if (det.isGame || mtimeClose) {
                if (!seenMatches.has(targetRoot)) {
                  seenMatches.add(targetRoot);
                  const score =
                    (det.isGame ? 100 : 20) +
                    (fileSize >= 0 && st.size === fileSize ? 50 : 0) +
                    (mtimeClose ? 40 : 0);
                  matches.push({
                    path: targetRoot,
                    name: path.basename(targetRoot),
                    engine: det.engine,
                    matched_by: mtimeClose ? 'exe_exact' : 'exe_size',
                    score,
                  });
                }
              }
            }
          } catch {
            // ignore stat errors
          }
        }
      }

      // Do not recurse deeper into already-recognized game folders unless depth == 0
      if (item.depth > 0 && quickDetectGameEngine(rp, dirents).isGame) {
        continue;
      }

      const maxDepthForRoot = item.depth === 0 ? 3 : 3;
      if (item.depth < maxDepthForRoot) {
        for (const sub of dirents) {
          if (!sub.isDirectory()) continue;
          if (shouldSkipDirName(sub.name)) continue;
          queue.push({ dir: path.join(rp, sub.name), depth: item.depth + 1 });
        }
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(12, Math.max(1, queue.length)) }, () => worker()));

  matches.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const cleanCandidates: DropCandidate[] = matches.slice(0, 12).map(({ path: p, name, engine, matched_by }) => ({
    path: p,
    name,
    engine,
    matched_by,
  }));

  if (cleanCandidates.length === 1) {
    const only = cleanCandidates[0];
    return {
      ok: true,
      resolved_dir: only.path,
      engine: only.engine,
      mode: 'exact_match',
      candidates: cleanCandidates,
      message: `已自動定位遊戲資料夾（${only.engine || '已識別'}）：${only.name}`,
    };
  }

  if (cleanCandidates.length > 1) {
    // If top candidate has a decisive exact mtime+size+engine match while others don't, pick it directly
    if (matches[0].score >= 190 && matches[1].score < 160) {
      const top = cleanCandidates[0];
      return {
        ok: true,
        resolved_dir: top.path,
        engine: top.engine,
        mode: 'exact_match',
        candidates: cleanCandidates,
        message: `已精準比對並定位遊戲資料夾（${top.engine || '已識別'}）：${top.name}`,
      };
    }
    return {
      ok: true,
      resolved_dir: '',
      engine: '',
      mode: 'candidates',
      candidates: cleanCandidates,
      message: `找到 ${cleanCandidates.length} 個相符的遊戲資料夾，請點擊要掃描的項目。`,
    };
  }

  return {
    ok: false,
    resolved_dir: '',
    engine: '',
    mode: 'not_found',
    candidates: [],
    message: `瀏覽器安全限制隱藏了「${fileName || folderName}」的完整路徑，且在常用路徑中未自動找到相符目錄。可點擊「原生選取執行檔」直接定位。`,
  };
}
