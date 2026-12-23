/**
 * ADV (Visual Novel / Nukige) engine detector, script extractor, term collector,
 * patcher, and backup/restore manager.
 *
 * Supported engines:
 * - KiriKiri (KAG3 / TVP / KiriKiri2 / KiriKiri-Z):
 *   - Unencrypted .xp3: lossless in-place XP3 append-patching + multi-path deduplicated patch.xp3
 *     + Override.tjs / afterinit2.tjs AutoPath & Traditional Chinese font hook (UTF-16LE BOM)
 *   - Encrypted .xp3 + unpacked loose .ks: UTF-16LE BOM loose scripts + scenario/ mirror + Override.tjs
 *     / afterinit2.tjs AutoPath registration (avoids cxdec XP3 filter corruption)
 * - TyranoScript / TyranoBuilder: HTML5/NW.js/Electron (tyrano/ + data/scenario/*.ks) -> UTF-8
 * - Ren'Py: game/*.rpy scripts -> UTF-8
 * - Artemis Engine: *.ast Lua-table scripts -> UTF-8
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  buildKiriKiriTcFontOverrideTjs,
  KIRIKIRI_AFTERINIT2_TJS_NAME,
  KIRIKIRI_OVERRIDE_TJS_NAME,
  patchTjsLocaleChecks,
  writeWindowsLocaleSupportFiles,
} from './localeFixer';
import { isR18Text } from './prompts';
import type { EntryCategory, TextEntry } from './rpgmParser';
import {
  appendPatchXp3Archive,
  extractXp3EntryBytes,
  inspectXp3Archive,
  isXp3File,
  restoreAppendedXp3Archive,
  writeXp3Archive,
  type Xp3Entry,
  type Xp3OriginalSnapshot,
} from './xp3Archive';

export type AdvEngine = 'KiriKiri' | 'TyranoScript' | 'RenPy' | 'Artemis';

export const ADV_BACKUP_DIR_NAME = 'faptool_adv_backup';
export const CURRENT_ADV_PATCH_VERSION = 2;
const ADV_MANIFEST_NAME = 'manifest.json';

const HAS_TRANSLATABLE_CHAR =
  /[A-Za-z\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/;
const HAS_JAPANESE_CHAR = /[\u3040-\u30ff\u4e00-\u9fff]/;
const HAS_CJK_TAG_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

const ASSET_PATH_RE =
  /\.(?:png|jpe?g|webp|gif|bmp|tga|svg|ogg|mp3|wav|m4a|opus|flac|aac|mp4|webm|wmv|avi|mpg|mpeg|ttf|otf|woff2?|eot|swf|ico|dll|exe|tjs|ks|asd|rpyc?|ast|xp3|pfs|json|csv|xml|txt)$/i;

const SKIP_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  '.playwright-cli',
  '.aistudio',
  'data_backup',
  'www_backup',
  ADV_BACKUP_DIR_NAME,
  'assets',
  'covers',
  'dist',
  '__pycache__',
  'savedata',
  'save',
  'saves',
]);

export interface AdvXp3BackupEntry {
  relPath: string;
  origSize: number;
  origHeaderHex: string;
}

export interface AdvBackupManifest {
  version: number;
  engine: AdvEngine;
  createdFiles: string[];
  patchedFiles: string[];
  createdDirs?: string[];
  xp3Backups?: AdvXp3BackupEntry[];
}

export interface AdvInspection {
  engine: AdvEngine;
  rootDir: string;
  webRoot?: string;
  looseScriptFiles: string[];
  xp3Files: string[];
  unencryptedXp3Files: string[];
  encryptedXp3Files: string[];
  xp3ScriptCount: number;
  unpackedRpyRequired?: boolean;
  patchXp3Exists: boolean;
}

export interface DiscoveredAdvGame {
  name: string;
  path: string;
  engine: AdvEngine;
  is_demo: boolean;
}

export interface AdvPatchStats {
  engine: AdvEngine;
  files_modified: number;
  strings_replaced: number;
  patch_xp3?: string;
  xp3_patched_in_place?: string[];
  encrypted_xp3_files: string[];
  locale_fixed?: boolean;
  override_tjs_applied?: boolean;
  tjs_locale_guards_patched?: number;
  locale_launcher?: string;
  le_config?: string;
}

export function isAdvEngine(engine: string | undefined | null): boolean {
  return (
    engine === 'KiriKiri' ||
    engine === 'TyranoScript' ||
    engine === 'RenPy' ||
    engine === 'Artemis'
  );
}

/**
 * Decode a raw script buffer cleanly (UTF-16LE/BE BOM, UTF-8 BOM, strict UTF-8, or Shift-JIS fallback).
 */
export function decodeScriptBuffer(buf: Buffer): { text: string; encoding: 'utf16le' | 'utf16be' | 'utf8' | 'shift_jis' } {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: buf.subarray(2).toString('utf16le'), encoding: 'utf16le' };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2));
    body.swap16();
    return { text: body.toString('utf16le'), encoding: 'utf16be' };
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString('utf8'), encoding: 'utf8' };
  }
  // Heuristic UTF-16LE without BOM
  if (buf.length >= 4 && buf.length % 2 === 0 && buf[1] === 0x00 && buf[3] === 0x00 && buf[0] !== 0x00) {
    return { text: buf.toString('utf16le'), encoding: 'utf16le' };
  }
  try {
    const utf8 = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return { text: utf8, encoding: 'utf8' };
  } catch {
    try {
      const sjis = new TextDecoder('shift_jis').decode(buf);
      return { text: sjis, encoding: 'shift_jis' };
    } catch {
      return { text: buf.toString('utf8'), encoding: 'utf8' };
    }
  }
}

export function encodeUtf16LeBom(text: string): Buffer {
  const crlf = text.replace(/\r?\n/g, '\r\n');
  const bom = Buffer.from([0xff, 0xfe]);
  const body = Buffer.from(crlf, 'utf16le');
  return Buffer.concat([bom, body]);
}

function readBackupManifest(rootDir: string): AdvBackupManifest | null {
  const mPath = path.join(rootDir, ADV_BACKUP_DIR_NAME, ADV_MANIFEST_NAME);
  if (!fs.existsSync(mPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(mPath, 'utf8'));
    if (raw && typeof raw === 'object') {
      const xp3Backups: AdvXp3BackupEntry[] = Array.isArray(raw.xp3Backups)
        ? raw.xp3Backups
            .filter(
              (it: unknown): it is AdvXp3BackupEntry =>
                Boolean(
                  it &&
                    typeof it === 'object' &&
                    typeof (it as AdvXp3BackupEntry).relPath === 'string' &&
                    typeof (it as AdvXp3BackupEntry).origSize === 'number' &&
                    typeof (it as AdvXp3BackupEntry).origHeaderHex === 'string',
                ),
            )
            .map((it: AdvXp3BackupEntry) => ({
              relPath: String(it.relPath),
              origSize: Number(it.origSize),
              origHeaderHex: String(it.origHeaderHex),
            }))
        : [];
      return {
        version: Number(raw.version || 1),
        engine: (raw.engine || 'KiriKiri') as AdvEngine,
        createdFiles: Array.isArray(raw.createdFiles) ? raw.createdFiles.map(String) : [],
        patchedFiles: Array.isArray(raw.patchedFiles) ? raw.patchedFiles.map(String) : [],
        createdDirs: Array.isArray(raw.createdDirs) ? raw.createdDirs.map(String) : [],
        xp3Backups,
      };
    }
  } catch {
    // ignore corrupt manifest
  }
  return null;
}

function writeBackupManifest(rootDir: string, manifest: AdvBackupManifest): void {
  const bDir = path.join(rootDir, ADV_BACKUP_DIR_NAME);
  fs.mkdirSync(bDir, { recursive: true });
  const mPath = path.join(bDir, ADV_MANIFEST_NAME);
  const tmp = `${mPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8');
  fs.renameSync(tmp, mPath);
}

export function hasAdvBackup(gameDir: string): boolean {
  const root = path.resolve(gameDir);
  return fs.existsSync(path.join(root, ADV_BACKUP_DIR_NAME, ADV_MANIFEST_NAME));
}

/**
 * Returns true when an existing KiriKiri patch backup was generated by an older FapTool schema
 * (`version < 2`, prior to in-place XP3 append-patching and multi-path `patch.xp3` mounting) and
 * should be transparently upgraded before launching.
 */
export function needsAdvRepatch(gameDir: string): boolean {
  if (!gameDir) return false;
  const manifest = readBackupManifest(path.resolve(gameDir));
  if (!manifest) return false;
  return manifest.engine === 'KiriKiri' && (manifest.version || 1) < CURRENT_ADV_PATCH_VERSION;
}

function buildXp3SnapshotMap(
  rootDir: string,
  manifest: AdvBackupManifest | null,
): Map<string, Xp3OriginalSnapshot> {
  const map = new Map<string, Xp3OriginalSnapshot>();
  if (!manifest?.xp3Backups) return map;
  for (const item of manifest.xp3Backups) {
    if (!item.relPath || item.origSize < 19 || !item.origHeaderHex) continue;
    map.set(path.resolve(rootDir, item.relPath), {
      origSize: item.origSize,
      origHeaderHex: item.origHeaderHex,
    });
  }
  return map;
}

/**
 * Sorts KiriKiri `.xp3` archives in ascending KAG3 mount order (`data.xp3` -> auxiliary `*.xp3`
 * like `scn.xp3` / `scenario.xp3` -> `patch.xp3` -> `patch2.xp3` -> `patch3.xp3` ...), ensuring
 * official developer patches take precedence over base `data.xp3` / `scn.xp3` archives rather
 * than being clobbered alphabetically (`scn.xp3` > `patch.xp3`).
 */
function sortKiriKiriXp3Files(xp3Files: string[]): string[] {
  const rank = (fullPath: string): { tier: number; patchNum: number; name: string } => {
    const base = path.basename(fullPath).toLowerCase();
    if (base === 'data.xp3') {
      return { tier: 0, patchNum: 0, name: base };
    }
    if (base === 'patch.xp3') {
      return { tier: 2, patchNum: 1, name: base };
    }
    const pm = /^patch(\d+)\.xp3$/i.exec(base);
    if (pm) {
      return { tier: 2, patchNum: Number.parseInt(pm[1], 10) || 2, name: base };
    }
    return { tier: 1, patchNum: 0, name: base };
  };
  return [...xp3Files].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    return ra.tier - rb.tier || ra.patchNum - rb.patchNum || ra.name.localeCompare(rb.name);
  });
}

function readOriginalLooseBuffer(rootDir: string, filePath: string): Buffer {
  const rel = path.relative(rootDir, filePath).replace(/\\/g, '/');
  const bakFile = path.join(rootDir, ADV_BACKUP_DIR_NAME, 'files', rel);
  if (fs.existsSync(bakFile) && fs.statSync(bakFile).isFile()) {
    return fs.readFileSync(bakFile);
  }
  return fs.readFileSync(filePath);
}

function backupLooseFileOnce(rootDir: string, filePath: string, manifest: AdvBackupManifest): void {
  const rel = path.relative(rootDir, filePath).replace(/\\/g, '/');
  const bakFile = path.join(rootDir, ADV_BACKUP_DIR_NAME, 'files', rel);
  if (!fs.existsSync(bakFile)) {
    fs.mkdirSync(path.dirname(bakFile), { recursive: true });
    fs.copyFileSync(filePath, bakFile);
  }
  if (!manifest.patchedFiles.includes(rel)) {
    manifest.patchedFiles.push(rel);
  }
}

function ensureDirTracked(rootDir: string, targetDir: string, manifest: AdvBackupManifest): void {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetDir);
  if (resolvedTarget === resolvedRoot || !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    return;
  }
  const rel = path.relative(resolvedRoot, resolvedTarget).replace(/\\/g, '/');
  const parts = rel.split('/').filter(Boolean);
  let cur = resolvedRoot;
  if (!manifest.createdDirs) manifest.createdDirs = [];
  for (const part of parts) {
    cur = path.join(cur, part);
    if (!fs.existsSync(cur)) {
      fs.mkdirSync(cur, { recursive: true });
      const curRel = path.relative(resolvedRoot, cur).replace(/\\/g, '/');
      if (!manifest.createdDirs.includes(curRel)) {
        manifest.createdDirs.push(curRel);
      }
    }
  }
}

function listFilesRecursive(
  dir: string,
  maxDepth: number,
  predicate: (fullPath: string, name: string) => boolean,
  skipDirNames: Set<string> = SKIP_SCAN_DIRS,
): string[] {
  const results: string[] = [];
  const walk = (cur: string, depth: number) => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        if (depth >= maxDepth) continue;
        if (ent.name.startsWith('.') || skipDirNames.has(ent.name)) continue;
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        if (predicate(full, ent.name)) {
          results.push(full);
        }
      }
    }
  };
  walk(dir, 0);
  results.sort();
  return results;
}

function findTyranoWebRoot(root: string): string | null {
  const candidates = [
    root,
    path.join(root, 'resources', 'app'),
    path.join(root, 'Contents', 'Resources', 'app'),
  ];
  for (const cand of candidates) {
    const tyranoDir = path.join(cand, 'tyrano');
    const scenarioDir = path.join(cand, 'data', 'scenario');
    const indexHtml = path.join(cand, 'index.html');
    if (
      fs.existsSync(tyranoDir) &&
      fs.statSync(tyranoDir).isDirectory() &&
      fs.existsSync(scenarioDir) &&
      fs.statSync(scenarioDir).isDirectory() &&
      fs.existsSync(indexHtml) &&
      fs.statSync(indexHtml).isFile()
    ) {
      return cand;
    }
  }
  return null;
}

function looksLikeBinaryOrGarbledText(text: string): boolean {
  if (!text) return true;
  const sample = text.slice(0, 1024);
  let nullOrCtrl = 0;
  let replacement = 0;
  for (let i = 0; i < sample.length; i++) {
    const cp = sample.charCodeAt(i);
    if (cp === 0xfffd) replacement++;
    else if (cp < 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d) nullOrCtrl++;
  }
  if (nullOrCtrl > 2) return true;
  if (replacement > Math.max(4, sample.length * 0.08)) return true;
  return false;
}

/**
 * Inspect a directory for any supported ADV engine.
 * Note: Callers should check RPG Maker first (`detectRpgmEngine(dir) === 'Unknown'`).
 */
export function inspectAdvGame(gameDir: string): AdvInspection | null {
  if (!gameDir) return null;
  const root = path.resolve(gameDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return null;

  // Exclude RPG Maker MV/MZ directories immediately
  if (
    fs.existsSync(path.join(root, 'data', 'System.json')) ||
    fs.existsSync(path.join(root, 'www', 'data', 'System.json'))
  ) {
    return null;
  }

  // 1. TyranoScript (tyrano/ + data/scenario/ + index.html)
  const tyranoRoot = findTyranoWebRoot(root);
  if (tyranoRoot) {
    const scenarioDir = path.join(tyranoRoot, 'data', 'scenario');
    const ksFiles = listFilesRecursive(scenarioDir, 4, (_p, n) => /\.ks$/i.test(n));
    return {
      engine: 'TyranoScript',
      rootDir: root,
      webRoot: tyranoRoot,
      looseScriptFiles: ksFiles,
      xp3Files: [],
      unencryptedXp3Files: [],
      encryptedXp3Files: [],
      xp3ScriptCount: 0,
      patchXp3Exists: false,
    };
  }

  // 2. Ren'Py (renpy/ folder or game/*.rpy / game/*.rpyc)
  const renpyLibDir = path.join(root, 'renpy');
  const renpyGameDir = path.join(root, 'game');
  const hasRenpyDir = fs.existsSync(renpyLibDir) && fs.statSync(renpyLibDir).isDirectory();
  const hasGameDir = fs.existsSync(renpyGameDir) && fs.statSync(renpyGameDir).isDirectory();
  if (hasRenpyDir || hasGameDir) {
    const searchBase = hasGameDir ? renpyGameDir : root;
    const renpySkip = new Set([...SKIP_SCAN_DIRS, 'tl', 'cache']);
    const rpyFiles = listFilesRecursive(searchBase, 4, (_p, n) => /\.rpy$/i.test(n), renpySkip);
    const rpycFiles =
      rpyFiles.length === 0
        ? listFilesRecursive(searchBase, 4, (_p, n) => /\.rpyc$/i.test(n), renpySkip)
        : [];
    if (rpyFiles.length > 0 || (hasRenpyDir && rpycFiles.length > 0)) {
      return {
        engine: 'RenPy',
        rootDir: root,
        looseScriptFiles: rpyFiles,
        xp3Files: [],
        unencryptedXp3Files: [],
        encryptedXp3Files: [],
        xp3ScriptCount: 0,
        unpackedRpyRequired: rpyFiles.length === 0 && rpycFiles.length > 0,
        patchXp3Exists: false,
      };
    }
  }

  // 3. Artemis Engine (*.ast scripts)
  const astFiles = listFilesRecursive(root, 3, (_p, n) => /\.ast$/i.test(n));
  if (astFiles.length > 0) {
    return {
      engine: 'Artemis',
      rootDir: root,
      looseScriptFiles: astFiles,
      xp3Files: [],
      unencryptedXp3Files: [],
      encryptedXp3Files: [],
      xp3ScriptCount: 0,
      patchXp3Exists: false,
    };
  }

  // 4. KiriKiri / KAG3 (.xp3 archives or loose .ks scripts or startup.tjs/Config.tjs)
  const manifest = readBackupManifest(root);
  const fapCreatedSet = new Set(
    (manifest?.createdFiles ?? []).map((rel) => path.resolve(root, rel)),
  );
  const xp3Snaps = buildXp3SnapshotMap(root, manifest);

  const allXp3 = sortKiriKiriXp3Files(
    listFilesRecursive(root, 1, (full, n) => /\.xp3$/i.test(n) && isXp3File(full)),
  );
  const patchXp3Exists = fs.existsSync(path.join(root, 'patch.xp3'));
  const scanXp3 = allXp3.filter((p) => !fapCreatedSet.has(path.resolve(p)));

  const unencryptedXp3Files: string[] = [];
  const encryptedXp3Files: string[] = [];
  let xp3ScriptCount = 0;

  for (const xp3Path of scanXp3) {
    const snap = xp3Snaps.get(path.resolve(xp3Path));
    const info = inspectXp3Archive(xp3Path, snap);
    if (!info.valid || info.hasEncryptedHeader) {
      encryptedXp3Files.push(xp3Path);
      continue;
    }
    const ksEntries = info.entries.filter((e) => /\.ks$/i.test(e.name));
    let encryptedPayloadDetected = false;
    if (ksEntries.length > 0) {
      const sampleBytes = extractXp3EntryBytes(xp3Path, ksEntries[0], snap);
      if (!sampleBytes) {
        encryptedPayloadDetected = true;
      } else {
        const decoded = decodeScriptBuffer(sampleBytes);
        if (looksLikeBinaryOrGarbledText(decoded.text)) {
          encryptedPayloadDetected = true;
        }
      }
    }
    if (encryptedPayloadDetected) {
      encryptedXp3Files.push(xp3Path);
    } else {
      unencryptedXp3Files.push(xp3Path);
      xp3ScriptCount += ksEntries.length;
    }
  }

  const looseKsFiles = listFilesRecursive(root, 4, (_p, n) => /\.ks$/i.test(n)).filter(
    (p) => !fapCreatedSet.has(path.resolve(p)),
  );
  const hasTjsConfig =
    fs.existsSync(path.join(root, 'startup.tjs')) ||
    fs.existsSync(path.join(root, 'Config.tjs')) ||
    fs.existsSync(path.join(root, 'data', 'system', 'Config.tjs'));

  if (allXp3.length > 0 || looseKsFiles.length > 0 || hasTjsConfig) {
    return {
      engine: 'KiriKiri',
      rootDir: root,
      looseScriptFiles: looseKsFiles,
      xp3Files: allXp3,
      unencryptedXp3Files,
      encryptedXp3Files,
      xp3ScriptCount,
      patchXp3Exists,
    };
  }

  return null;
}

export function detectAdvEngine(gameDir: string): AdvEngine | null {
  return inspectAdvGame(gameDir)?.engine ?? null;
}

export function isAdvGameDir(gameDir: string): boolean {
  return inspectAdvGame(gameDir) !== null;
}

export function readAdvGameTitle(gameDir: string): string {
  const info = inspectAdvGame(gameDir);
  if (!info) return path.basename(path.resolve(gameDir));
  const root = info.rootDir;

  if (info.engine === 'TyranoScript' && info.webRoot) {
    // 1. Check data/system/Config.tjs System.title
    const configPath = path.join(info.webRoot, 'data', 'system', 'Config.tjs');
    if (fs.existsSync(configPath)) {
      try {
        const cfg = decodeScriptBuffer(fs.readFileSync(configPath)).text;
        const m = /^\s*;?System\.title\s*=\s*([^\r\n;]+)/m.exec(cfg);
        if (m && m[1].trim() && m[1].trim().toLowerCase() !== 'tyranoscript') {
          return m[1].trim().replace(/^["']|["']$/g, '');
        }
      } catch {
        // ignore
      }
    }
    const idxPath = path.join(info.webRoot, 'index.html');
    if (fs.existsSync(idxPath)) {
      try {
        const html = fs.readFileSync(idxPath, 'utf8');
        const m = /<title[^>]*>([^<]+)<\/title>/i.exec(html);
        if (m && m[1].trim() && !/tyranoscript/i.test(m[1])) {
          return m[1].trim();
        }
      } catch {
        // ignore
      }
    }
  }

  if (info.engine === 'KiriKiri') {
    for (const rel of ['Config.tjs', 'data/system/Config.tjs', 'system/Config.tjs']) {
      const cand = path.join(root, rel);
      if (fs.existsSync(cand)) {
        try {
          const cfg = decodeScriptBuffer(readOriginalLooseBuffer(root, cand)).text;
          const m = /System\.title\s*=\s*"([^"\r\n]+)"/.exec(cfg);
          if (m && m[1].trim()) return m[1].trim();
        } catch {
          // ignore
        }
      }
    }
    const xp3Snaps = buildXp3SnapshotMap(root, readBackupManifest(root));
    for (const xp3Path of info.unencryptedXp3Files) {
      const snap = xp3Snaps.get(path.resolve(xp3Path));
      const parsed = inspectXp3Archive(xp3Path, snap);
      const cfgEntry = parsed.entries.find((e) => /(?:^|\/)Config\.tjs$/i.test(e.name));
      if (cfgEntry) {
        const bytes = extractXp3EntryBytes(xp3Path, cfgEntry, snap);
        if (bytes) {
          const cfg = decodeScriptBuffer(bytes).text;
          const m = /System\.title\s*=\s*"([^"\r\n]+)"/.exec(cfg);
          if (m && m[1].trim()) return m[1].trim();
        }
      }
    }
  }

  if (info.engine === 'RenPy') {
    for (const file of info.looseScriptFiles) {
      if (path.basename(file).toLowerCase() === 'options.rpy') {
        try {
          const txt = fs.readFileSync(file, 'utf8');
          const m = /define\s+config\.name\s*=\s*_\(\s*(["'])(.+?)\1\s*\)|define\s+config\.name\s*=\s*(["'])(.+?)\3/.exec(txt);
          const found = (m?.[2] || m?.[4] || '').trim();
          if (found) return found;
        } catch {
          // ignore
        }
      }
    }
  }

  return path.basename(root);
}

export function discoverAdvGames(
  rootDirs: string[],
  maxDepth = 3,
  skipDirs: string[] = [],
): DiscoveredAdvGame[] {
  const skipSet = new Set(skipDirs.map((d) => path.resolve(d)));
  const found: DiscoveredAdvGame[] = [];
  const seen = new Set<string>();

  for (const rawRoot of rootDirs) {
    if (!rawRoot || !fs.existsSync(rawRoot)) continue;
    const queue: Array<{ dir: string; depth: number }> = [{ dir: path.resolve(rawRoot), depth: 0 }];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (seen.has(cur.dir) || skipSet.has(cur.dir)) continue;
      seen.add(cur.dir);

      const inspected = inspectAdvGame(cur.dir);
      if (inspected) {
        found.push({
          name: readAdvGameTitle(cur.dir),
          path: cur.dir,
          engine: inspected.engine,
          is_demo: false,
        });
        continue;
      }

      if (cur.depth >= maxDepth) continue;
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(cur.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        if (ent.name.startsWith('.') || SKIP_SCAN_DIRS.has(ent.name)) continue;
        queue.push({ dir: path.join(cur.dir, ent.name), depth: cur.depth + 1 });
      }
    }
  }

  return found.sort((a, b) => a.name.localeCompare(b.name));
}

function classifyAdvText(text: string, hintCategory?: EntryCategory): EntryCategory {
  if (isR18Text(text)) return 'r18';
  if (hintCategory === 'ui') return 'ui';
  return 'dialogue';
}

function isReasonableAdvText(text: string): boolean {
  const cleaned = text
    .replace(/\[(?:ruby|endruby|emb|font|resetfont|ch|wait|wt|cm|er|np|rt|r|l|p)\b[^\]]*\]/gi, '')
    .replace(/\{(?:\/?(?:b|i|u|s|w|p|nw|fast)|(?:color|size|alpha)=[^}]*)\}/gi, '')
    .replace(/__TAG_\d+__/g, '')
    .trim();
  if (!cleaned) return false;
  if (!HAS_TRANSLATABLE_CHAR.test(cleaned)) return false;
  if (ASSET_PATH_RE.test(cleaned)) return false;
  if (/^https?:\/\/\S+$/i.test(cleaned)) return false;
  if (/^#[0-9a-f]{3,8}$/i.test(cleaned)) return false;
  if (/^[*@][A-Za-z0-9_.-]+$/.test(cleaned)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// KiriKiri / TyranoScript (.ks) Parser & Patcher
// ---------------------------------------------------------------------------

const KS_OUTER_CONTROL_TAG_RE =
  /^\[(?:l|r|p|cm|er|ct|np|wt|lr|pcm|plc|resetfont|resetstyle|nowait|endnowait|indent|endindent|endlink|wait\b[^\]]*|font\b[^\]]*|style\b[^\]]*|link\b[^\]]*|ruby\s+text=[^\]]*|endruby|playse\b[^\]]*|stopse\b[^\]]*|voice\b[^\]]*)\]/i;

const KS_GLINK_RE = /^(\s*(?:@glink\b|\[glink\b))([^\r\n]*)/i;
const KS_GLINK_TEXT_ATTR_RE = /(\btext\s*=\s*)(["'])((?:\\.|(?!\2).)*)\2/i;

/**
 * Converts LLM-hallucinated half-width CJK square brackets (e.g. `[雪風]` or `[嘆氣]`) into safe
 * full-width `【雪風】` when `[tagName` was NOT present in the original Japanese `sourceCore`,
 * preventing KAG3 from throwing an unknown-macro fatal error (`タグ [...] は存在しません`) while
 * leaving genuine KAG tags (`[r]`, `[ruby text="..."]`, or custom Japanese macros present in source) intact.
 */
function sanitizeKsTranslatedBrackets(translated: string, sourceCore: string): string {
  if (!translated.includes('[')) return translated;
  return translated.replace(/(?<!\[)\[([^\[\]\r\n]+)\](?!\])/g, (full, inner: string) => {
    const firstToken = inner.trim().split(/[\s=]/, 1)[0] || '';
    if (!firstToken || !HAS_CJK_TAG_CHAR.test(firstToken)) {
      return full;
    }
    if (sourceCore.includes(`[${firstToken}`)) {
      return full;
    }
    return `【${inner}】`;
  });
}

function splitKsTextLine(rawLine: string): { prefix: string; core: string; suffix: string } | null {
  const trimmedStart = rawLine.match(/^\s*/)?.[0] ?? '';
  const trimmedEnd = rawLine.match(/\s*$/)?.[0] ?? '';
  let body = rawLine.slice(trimmedStart.length, rawLine.length - trimmedEnd.length);
  if (!body) return null;

  // TyranoScript #SpeakerName
  if (body.startsWith('#')) {
    const sp = body.slice(1).trim();
    if (!sp || !HAS_TRANSLATABLE_CHAR.test(sp)) return null;
    return { prefix: `${trimmedStart}#`, core: sp, suffix: trimmedEnd };
  }

  // Skip comment (; or //), label (*), or pure command (@)
  if (body.startsWith(';') || body.startsWith('//') || body.startsWith('*') || body.startsWith('@')) {
    return null;
  }

  let prefix = trimmedStart;
  let suffix = trimmedEnd;

  // Peel leading outer structural/wait tags like [cm], [link ...], [font ...]
  while (body.startsWith('[')) {
    const m = KS_OUTER_CONTROL_TAG_RE.exec(body);
    if (!m) break;
    // Never peel [ruby ...] if it wraps inline furigana around kanji
    if (/^\[ruby\b/i.test(m[0])) break;
    prefix += m[0];
    body = body.slice(m[0].length);
  }

  // Peel trailing outer structural/wait tags like [l][r], [p], [endlink], [resetfont]
  while (body.endsWith(']')) {
    const openIdx = body.lastIndexOf('[');
    if (openIdx < 0) break;
    const tail = body.slice(openIdx);
    if (!KS_OUTER_CONTROL_TAG_RE.test(tail) || /^\[endruby\]/i.test(tail)) {
      break;
    }
    suffix = tail + suffix;
    body = body.slice(0, openIdx);
  }

  if (!body || !isReasonableAdvText(body)) return null;
  return { prefix, core: body, suffix };
}

function processKsContent(
  content: string,
  translations?: Map<string, string>,
  onEntry?: (text: string, category: EntryCategory, isSpeaker: boolean) => void,
): { patched: string; replacements: number } {
  const usesCrLf = content.includes('\r\n');
  const lines = content.split(/\r?\n/);
  const outLines: string[] = [];
  let inCodeBlock = false;
  let replacements = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    const low = trimmed.toLowerCase();

    if (/^(?:\[iscript\]|@iscript\b|\[html\]|@html\b)/.test(low)) {
      inCodeBlock = true;
      outLines.push(line);
      continue;
    }
    if (/^(?:\[endscript\]|@endscript\b|\[endhtml\]|@endhtml\b)/.test(low)) {
      inCodeBlock = false;
      outLines.push(line);
      continue;
    }
    if (inCodeBlock) {
      outLines.push(line);
      continue;
    }

    // Choice button: [glink ... text="..."] or @glink ... text="..."
    const gm = KS_GLINK_RE.exec(line);
    if (gm) {
      const tm = KS_GLINK_TEXT_ATTR_RE.exec(gm[2]);
      if (tm && tm[3] && isReasonableAdvText(tm[3])) {
        const choiceText = tm[3];
        if (onEntry) {
          onEntry(choiceText, classifyAdvText(choiceText, 'ui'), false);
        }
        if (translations) {
          const tr = translations.get(choiceText);
          if (tr && tr.trim() && tr !== choiceText) {
            const safeTr = tr.replace(new RegExp(tm[2], 'g'), tm[2] === '"' ? '”' : '’').replace(/\r?\n/g, ' ');
            const newAttrs = gm[2].replace(
              KS_GLINK_TEXT_ATTR_RE,
              (_full, eq, quote) => `${eq}${quote}${safeTr}${quote}`,
            );
            outLines.push(`${gm[1]}${newAttrs}`);
            replacements++;
            continue;
          }
        }
      }
      outLines.push(line);
      continue;
    }

    const parts = splitKsTextLine(line);
    if (!parts) {
      outLines.push(line);
      continue;
    }

    const isSpeaker = parts.prefix.endsWith('#');
    const isChoiceLink = /\[link\b/i.test(parts.prefix);
    if (onEntry) {
      onEntry(
        parts.core,
        classifyAdvText(parts.core, isSpeaker || isChoiceLink ? 'ui' : 'dialogue'),
        isSpeaker,
      );
    }

    if (translations) {
      const tr = translations.get(parts.core);
      if (tr && tr.trim() && tr !== parts.core) {
        let safeTr = sanitizeKsTranslatedBrackets(tr.replace(/\r?\n/g, '[r]'), parts.core);
        // Guard column-0 KiriKiri/TyranoScript directives (comment/label/command/speaker) on plain dialogue lines
        if (!parts.prefix && /^[;*@#]/.test(safeTr)) {
          safeTr = `\u3000${safeTr}`;
        }
        outLines.push(`${parts.prefix}${safeTr}${parts.suffix}`);
        replacements++;
        continue;
      }
    }
    outLines.push(line);
  }

  return {
    patched: outLines.join(usesCrLf ? '\r\n' : '\n'),
    replacements,
  };
}

// ---------------------------------------------------------------------------
// Ren'Py (.rpy) Parser & Patcher
// ---------------------------------------------------------------------------

function unescapeRenpyLiteral(raw: string, quote: string): string {
  return raw.replace(/\\(.)/g, (_m, ch: string) => {
    if (ch === 'n') return '\n';
    if (ch === 't') return '\t';
    if (ch === '\\') return '\\';
    if (ch === quote) return quote;
    return `\\${ch}`;
  });
}

function escapeRenpyLiteral(text: string, quote: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(new RegExp(quote, 'g'), `\\${quote}`);
}

const RENPY_CHAR_DEF_RE =
  /^(\s*(?:define|default)\s+[A-Za-z0-9_.]+\s*=\s*Character\s*\(\s*(?:_\(\s*)?)(["'])((?:\\.|(?!\2).)+)\2/;
const RENPY_UI_GETTEXT_RE = /(_\(\s*)(["'])((?:\\.|(?!\2).)+)\2(\s*\))/g;
const RENPY_DIALOGUE_OR_MENU_RE =
  /^(\s*(?:[A-Za-z_][A-Za-z0-9_.]*\s+)?)(["'])((?:\\.|(?!\2).)+)\2(.*)$/;

function processRenpyContent(
  content: string,
  translations?: Map<string, string>,
  onEntry?: (text: string, category: EntryCategory, isSpeaker: boolean) => void,
): { patched: string; replacements: number } {
  const usesCrLf = content.includes('\r\n');
  const lines = content.split(/\r?\n/);
  const outLines: string[] = [];
  let pythonBlockIndent: number | null = null;
  let inMenuIndent: number | null = null;
  let replacements = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;

    if (pythonBlockIndent !== null) {
      if (trimmed && indent <= pythonBlockIndent && !trimmed.startsWith('#')) {
        pythonBlockIndent = null;
      } else {
        outLines.push(line);
        continue;
      }
    }

    if (inMenuIndent !== null && trimmed && indent <= inMenuIndent && !trimmed.startsWith('#')) {
      inMenuIndent = null;
    }

    if (!trimmed || trimmed.startsWith('#')) {
      outLines.push(line);
      continue;
    }

    if (/^(?:init(?:\s+-?\d+)?\s+)?python(?:\s+[A-Za-z0-9_.]+)?\s*:$/.test(trimmed)) {
      pythonBlockIndent = indent;
      outLines.push(line);
      continue;
    }

    if (/^menu(?:\s+[A-Za-z0-9_.]+)?\s*:$/.test(trimmed)) {
      inMenuIndent = indent;
      outLines.push(line);
      continue;
    }

    // Inline python $ line
    if (trimmed.startsWith('$')) {
      outLines.push(line);
      continue;
    }

    // Character("Name", ...)
    const chMatch = RENPY_CHAR_DEF_RE.exec(line);
    if (chMatch) {
      const quote = chMatch[2];
      const nameVal = unescapeRenpyLiteral(chMatch[3], quote);
      if (isReasonableAdvText(nameVal)) {
        if (onEntry) onEntry(nameVal, classifyAdvText(nameVal, 'ui'), true);
        if (translations) {
          const tr = translations.get(nameVal);
          if (tr && tr.trim() && tr !== nameVal) {
            const esc = escapeRenpyLiteral(tr, quote);
            outLines.push(
              line.slice(0, chMatch[1].length) +
                quote +
                esc +
                quote +
                line.slice(chMatch[0].length),
            );
            replacements++;
            continue;
          }
        }
      }
      outLines.push(line);
      continue;
    }

    // _("...") UI strings anywhere on a non-code line (e.g., textbutton _("Start"))
    if (RENPY_UI_GETTEXT_RE.test(line)) {
      RENPY_UI_GETTEXT_RE.lastIndex = 0;
      let lineRepls = 0;
      const newLine = line.replace(RENPY_UI_GETTEXT_RE, (full, pre, quote, rawBody, post) => {
        const val = unescapeRenpyLiteral(rawBody, quote);
        if (!isReasonableAdvText(val)) return full;
        if (onEntry) onEntry(val, classifyAdvText(val, 'ui'), false);
        if (translations) {
          const tr = translations.get(val);
          if (tr && tr.trim() && tr !== val) {
            lineRepls++;
            return `${pre}${quote}${escapeRenpyLiteral(tr, quote)}${quote}${post}`;
          }
        }
        return full;
      });
      replacements += lineRepls;
      outLines.push(newLine);
      continue;
    }

    // Skip non-dialogue Ren'Py statements that start with known keywords + quoted asset/identifier
    const firstWord = trimmed.split(/\s+/)[0].replace(/:$/, '');
    if (
      new Set([
        'label',
        'jump',
        'call',
        'scene',
        'show',
        'hide',
        'play',
        'queue',
        'stop',
        'voice',
        'image',
        'define',
        'default',
        'screen',
        'style',
        'transform',
        'if',
        'elif',
        'else',
        'while',
        'for',
        'return',
        'pause',
        'with',
        'window',
        'nvl',
        'add',
        'use',
        'key',
        'timer',
        'action',
      ]).has(firstWord)
    ) {
      outLines.push(line);
      continue;
    }

    // Dialogue or Menu Choice line: [speaker] "text" [suffix]
    const dlgMatch = RENPY_DIALOGUE_OR_MENU_RE.exec(line);
    if (dlgMatch) {
      const lead = dlgMatch[1];
      const quote = dlgMatch[2];
      const val = unescapeRenpyLiteral(dlgMatch[3], quote);
      const tail = dlgMatch[4];
      const isMenuChoice = inMenuIndent !== null && tail.trim().endsWith(':');
      if (isReasonableAdvText(val)) {
        if (onEntry) {
          onEntry(val, classifyAdvText(val, isMenuChoice ? 'ui' : 'dialogue'), false);
        }
        if (translations) {
          const tr = translations.get(val);
          if (tr && tr.trim() && tr !== val) {
            outLines.push(`${lead}${quote}${escapeRenpyLiteral(tr, quote)}${quote}${tail}`);
            replacements++;
            continue;
          }
        }
      }
    }

    outLines.push(line);
  }

  return {
    patched: outLines.join(usesCrLf ? '\r\n' : '\n'),
    replacements,
  };
}

// ---------------------------------------------------------------------------
// Artemis (.ast) Lua Table Parser & Patcher
// ---------------------------------------------------------------------------

const AST_ASSET_KEYS = new Set([
  'file',
  'path',
  'id',
  'mode',
  'time',
  'ease',
  'bg',
  'fg',
  'se',
  'bgm',
  'vo',
  'movie',
  'shader',
  'font',
  'face',
  'ch',
  'tag',
  'label',
  'next',
  'jump',
  'link',
]);

const AST_KV_STR_RE = /^(\s*(?:([A-Za-z0-9_]+)\s*=\s*)?\{?\s*)(["'])((?:\\.|(?!\3).)+)\3(.*)$/;

function processArtemisContent(
  content: string,
  translations?: Map<string, string>,
  onEntry?: (text: string, category: EntryCategory, isSpeaker: boolean) => void,
): { patched: string; replacements: number } {
  const usesCrLf = content.includes('\r\n');
  const lines = content.split(/\r?\n/);
  const outLines: string[] = [];
  let replacements = 0;

  let currentTopSection = '';
  for (const line of lines) {
    const trimmed = line.trim();
    const secMatch = /^([A-Za-z0-9_]+)\s*=\s*\{/.exec(trimmed);
    if (secMatch) {
      currentTopSection = secMatch[1].toLowerCase();
    }

    if (!trimmed || trimmed.startsWith('--')) {
      outLines.push(line);
      continue;
    }

    // Match string literal assignments/array elements inside Artemis Lua tables
    const m = AST_KV_STR_RE.exec(line);
    if (m) {
      const lead = m[1];
      const key = (m[2] || '').toLowerCase();
      const quote = m[3];
      const rawVal = m[4];
      const tail = m[5];

      // Skip asset keys and control tag markers like {"rt2"}, {"w"}, {"n"}
      if (!AST_ASSET_KEYS.has(key) && !/^\{[^}]*\}$/.test(trimmed)) {
        const val = unescapeRenpyLiteral(rawVal, quote);
        const isSpeaker = key === 'name' || currentTopSection === 'name';
        const isChoice = currentTopSection === 'select';
        // Require Japanese chars unless explicitly under text/ja/name/select to avoid touching engine tokens
        const explicitlyText =
          key === 'ja' ||
          key === 'text' ||
          key === 'name' ||
          currentTopSection === 'ja' ||
          currentTopSection === 'text' ||
          currentTopSection === 'name' ||
          currentTopSection === 'select';

        if (isReasonableAdvText(val) && (explicitlyText || HAS_JAPANESE_CHAR.test(val))) {
          if (onEntry) {
            onEntry(val, classifyAdvText(val, isSpeaker || isChoice ? 'ui' : 'dialogue'), isSpeaker);
          }
          if (translations) {
            const tr = translations.get(val);
            if (tr && tr.trim() && tr !== val) {
              outLines.push(`${lead}${quote}${escapeRenpyLiteral(tr, quote)}${quote}${tail}`);
              replacements++;
              continue;
            }
          }
        }
      }
    }

    outLines.push(line);
  }

  return {
    patched: outLines.join(usesCrLf ? '\r\n' : '\n'),
    replacements,
  };
}

// ---------------------------------------------------------------------------
// Unified Extract, Term Extraction, Patch, Backup/Restore & ZIP Collector
// ---------------------------------------------------------------------------

function collectAdvScripts(info: AdvInspection): Array<{
  kind: 'loose' | 'xp3';
  filePath: string;
  xp3Path?: string;
  xp3Entry?: Xp3Entry;
  buf: Buffer;
}> {
  const root = info.rootDir;
  const items: Array<{
    kind: 'loose' | 'xp3';
    filePath: string;
    xp3Path?: string;
    xp3Entry?: Xp3Entry;
    buf: Buffer;
  }> = [];

  if (info.engine === 'KiriKiri') {
    const xp3Snaps = buildXp3SnapshotMap(root, readBackupManifest(root));
    for (const xp3Path of info.unencryptedXp3Files) {
      const snap = xp3Snaps.get(path.resolve(xp3Path));
      const parsed = inspectXp3Archive(xp3Path, snap);
      if (!parsed.valid) continue;
      for (const entry of parsed.entries) {
        if (!/\.ks$/i.test(entry.name)) continue;
        const bytes = extractXp3EntryBytes(xp3Path, entry, snap);
        if (!bytes) continue;
        const decoded = decodeScriptBuffer(bytes);
        if (looksLikeBinaryOrGarbledText(decoded.text)) continue;
        items.push({
          kind: 'xp3',
          filePath: entry.name,
          xp3Path,
          xp3Entry: entry,
          buf: bytes,
        });
      }
    }
  }

  for (const fp of info.looseScriptFiles) {
    try {
      items.push({
        kind: 'loose',
        filePath: fp,
        buf: readOriginalLooseBuffer(root, fp),
      });
    } catch {
      // ignore unreadable file
    }
  }

  return items;
}

export function extractAdvEntries(gameDir: string): TextEntry[] {
  const info = inspectAdvGame(gameDir);
  if (!info) {
    throw new Error(`找不到支援的 ADV 遊戲引擎目錄：${gameDir}`);
  }

  const seen = new Set<string>();
  const entries: TextEntry[] = [];
  const pushEntry = (text: string, category: EntryCategory) => {
    if (!text || seen.has(text)) return;
    seen.add(text);
    entries.push({ text, category, engineMode: 'adv' });
  };

  for (const script of collectAdvScripts(info)) {
    const { text } = decodeScriptBuffer(script.buf);
    if (info.engine === 'KiriKiri' || info.engine === 'TyranoScript') {
      processKsContent(text, undefined, (t, cat) => pushEntry(t, cat));
    } else if (info.engine === 'RenPy') {
      processRenpyContent(text, undefined, (t, cat) => pushEntry(t, cat));
    } else if (info.engine === 'Artemis') {
      processArtemisContent(text, undefined, (t, cat) => pushEntry(t, cat));
    }
  }

  return entries;
}

/**
 * Extract speaker names and recurring proper nouns from ADV scripts for AI Glossary generation.
 */
export function extractAdvTerms(gameDir: string, limit = 300): string[] {
  const info = inspectAdvGame(gameDir);
  if (!info) return [];

  const speakerCounts = new Map<string, number>();
  const shortTermCounts = new Map<string, number>();

  for (const script of collectAdvScripts(info)) {
    const { text } = decodeScriptBuffer(script.buf);
    const collector = (val: string, cat: EntryCategory, isSpeaker: boolean) => {
      const clean = val.trim();
      if (!clean || clean.length > 24) return;
      if (isSpeaker) {
        speakerCounts.set(clean, (speakerCounts.get(clean) ?? 0) + 1);
      } else if (cat === 'ui' && !/[。！？「」『』]/.test(clean) && clean.length >= 2 && clean.length <= 16) {
        shortTermCounts.set(clean, (shortTermCounts.get(clean) ?? 0) + 1);
      }
    };

    if (info.engine === 'KiriKiri' || info.engine === 'TyranoScript') {
      processKsContent(text, undefined, collector);
    } else if (info.engine === 'RenPy') {
      processRenpyContent(text, undefined, collector);
    } else if (info.engine === 'Artemis') {
      processArtemisContent(text, undefined, collector);
    }
  }

  const ordered = [
    ...Array.from(speakerCounts.entries()).sort((a, b) => b[1] - a[1]).map(([k]) => k),
    ...Array.from(shortTermCounts.entries()).sort((a, b) => b[1] - a[1]).map(([k]) => k),
  ];

  const unique: string[] = [];
  const seen = new Set<string>();
  for (const t of ordered) {
    if (!seen.has(t)) {
      seen.add(t);
      unique.push(t);
      if (unique.length >= limit) break;
    }
  }
  return unique;
}

function choosePatchXp3RelName(rootDir: string, existingManifest: AdvBackupManifest | null): string {
  // Reuse our own previously generated patch*.xp3 on re-patch
  if (existingManifest?.createdFiles?.length) {
    const prev = existingManifest.createdFiles.find((f) => /\.xp3$/i.test(f));
    if (prev) return prev;
  }
  if (!fs.existsSync(path.join(rootDir, 'patch.xp3'))) {
    return 'patch.xp3';
  }
  for (let n = 2; n <= 99; n++) {
    const cand = `patch${n}.xp3`;
    if (!fs.existsSync(path.join(rootDir, cand))) return cand;
  }
  return 'patch_faptool.xp3';
}

function computeKiriKiriPatchAliases(
  rawRelPath: string,
  uniqueBaseNamesLower: Set<string>,
): { aliases: string[]; subdirs: string[] } {
  const clean = rawRelPath.replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '').trim();
  if (!clean) return { aliases: [], subdirs: [] };

  const aliases: string[] = [];
  const subdirs = new Set<string>();
  const addAlias = (cand: string) => {
    const norm = cand.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!norm) return;
    if (!aliases.some((a) => a.toLowerCase() === norm.toLowerCase())) {
      aliases.push(norm);
    }
    const slashIdx = norm.lastIndexOf('/');
    if (slashIdx > 0) {
      subdirs.add(norm.slice(0, slashIdx));
    }
  };

  addAlias(clean);
  const stripped = clean.replace(/^(?:data|unpacked|extract)\//i, '');
  if (stripped && stripped !== clean) {
    addAlias(stripped);
  }
  const base = path.posix.basename(clean);
  if (base && uniqueBaseNamesLower.has(base.toLowerCase())) {
    addAlias(base);
  }

  return { aliases, subdirs: Array.from(subdirs) };
}

function writeOrAppendLooseOverrideTjs(
  rootDir: string,
  relFilePath: string,
  overrideContent: string,
  createBackup: boolean,
  manifest: AdvBackupManifest,
): void {
  const fullPath = path.join(rootDir, relFilePath);
  const cleanRel = relFilePath.replace(/\\/g, '/');
  const existed = fs.existsSync(fullPath);
  const wasCreatedByUs = manifest.createdFiles.includes(cleanRel);

  if (existed && !wasCreatedByUs) {
    const origBuf = readOriginalLooseBuffer(rootDir, fullPath);
    const origTxt = decodeScriptBuffer(origBuf).text;
    if (createBackup) backupLooseFileOnce(rootDir, fullPath, manifest);
    fs.writeFileSync(fullPath, encodeUtf16LeBom(`${origTxt.trimEnd()}\r\n\r\n${overrideContent}`));
    return;
  }

  ensureDirTracked(rootDir, path.dirname(fullPath), manifest);
  fs.writeFileSync(fullPath, encodeUtf16LeBom(overrideContent));
  if (!wasCreatedByUs) {
    manifest.createdFiles.push(cleanRel);
  }
}

export function patchAdvGame(
  gameDir: string,
  translations: Record<string, string>,
  options: { createBackup?: boolean; applyLocaleFix?: boolean; managedLeProcPath?: string } = {},
): AdvPatchStats {
  const info = inspectAdvGame(gameDir);
  if (!info) {
    throw new Error(`找不到支援的 ADV 遊戲引擎目錄：${gameDir}`);
  }
  const createBackup = options.createBackup !== false;
  const applyLocaleFix = options.applyLocaleFix !== false;
  const root = info.rootDir;
  const transMap = new Map<string, string>(Object.entries(translations));

  const existingManifest = readBackupManifest(root);
  const manifest: AdvBackupManifest = existingManifest
    ? {
        ...existingManifest,
        version: CURRENT_ADV_PATCH_VERSION,
        createdDirs: [...(existingManifest.createdDirs || [])],
        xp3Backups: [...(existingManifest.xp3Backups || [])],
      }
    : {
        version: CURRENT_ADV_PATCH_VERSION,
        engine: info.engine,
        createdFiles: [],
        patchedFiles: [],
        createdDirs: [],
        xp3Backups: [],
      };
  const xp3Snaps = buildXp3SnapshotMap(root, existingManifest);

  let filesModified = 0;
  let stringsReplaced = 0;
  let tjsLocaleGuardsPatched = 0;
  let overrideTjsApplied = false;

  const xp3PatchEntries = new Map<string, Buffer>();
  const perXp3Overrides = new Map<string, Map<string, Buffer>>();
  const patchSubdirs = new Set<string>();
  const looseAutoPathDirs = new Set<string>();
  const hasEncryptedXp3 = info.engine === 'KiriKiri' && info.encryptedXp3Files.length > 0;

  const collectedScripts = collectAdvScripts(info);

  // Determine unique script basenames (case-insensitive) so root-level flat aliases (`01_01.ks`)
  // in patch.xp3 never collide when two folders have identically named files (e.g. `a/01.ks` & `b/01.ks`).
  const baseNameCounts = new Map<string, number>();
  if (info.engine === 'KiriKiri') {
    const distinctRelPaths = new Set<string>();
    for (const s of collectedScripts) {
      const rel =
        s.kind === 'loose'
          ? path.relative(root, s.filePath).replace(/\\/g, '/')
          : s.filePath.replace(/\\/g, '/').replace(/^\/+/, '');
      const stripped = rel.replace(/^(?:data|unpacked|extract)\//i, '').toLowerCase();
      distinctRelPaths.add(stripped);
    }
    for (const relLow of distinctRelPaths) {
      const baseLow = path.posix.basename(relLow);
      baseNameCounts.set(baseLow, (baseNameCounts.get(baseLow) ?? 0) + 1);
    }
  }
  const uniqueBaseNamesLower = new Set<string>(
    Array.from(baseNameCounts.entries())
      .filter(([, count]) => count === 1)
      .map(([name]) => name),
  );

  const registerPatchXp3Aliases = (rawRel: string, encodedBuf: Buffer) => {
    const { aliases, subdirs } = computeKiriKiriPatchAliases(rawRel, uniqueBaseNamesLower);
    for (const al of aliases) {
      xp3PatchEntries.set(al, encodedBuf);
    }
    for (const sd of subdirs) {
      patchSubdirs.add(sd);
    }
  };

  for (const script of collectedScripts) {
    const { text, encoding } = decodeScriptBuffer(script.buf);
    let result: { patched: string; replacements: number };

    if (info.engine === 'KiriKiri' || info.engine === 'TyranoScript') {
      result = processKsContent(text, transMap);
    } else if (info.engine === 'RenPy') {
      result = processRenpyContent(text, transMap);
    } else {
      result = processArtemisContent(text, transMap);
    }

    if (result.replacements <= 0) continue;

    stringsReplaced += result.replacements;
    filesModified++;

    if (script.kind === 'loose') {
      if (createBackup) {
        backupLooseFileOnce(root, script.filePath, manifest);
      }
      if (info.engine === 'KiriKiri') {
        // KiriKiri loose .ks MUST be UTF-16LE with BOM so Traditional Chinese renders without Shift-JIS mojibake
        const encoded = encodeUtf16LeBom(result.patched);
        fs.writeFileSync(script.filePath, encoded);

        const relFromRoot = path.relative(root, script.filePath).replace(/\\/g, '/');
        const relDir = path.posix.dirname(relFromRoot);
        if (relDir && relDir !== '.') {
          looseAutoPathDirs.add(`${relDir}/`);
        }

        if (!hasEncryptedXp3 && info.xp3Files.length > 0) {
          // When data.xp3 exists in <root>, KiriKiri2 mounts data.xp3> as base path and ignores <root>/data/!
          // Packing loose .ks scripts into patch.xp3 guarantees KiriKiri loads them cleanly.
          registerPatchXp3Aliases(relFromRoot, encoded);
        } else if (hasEncryptedXp3) {
          // Encrypted XP3 (e.g. cxdec): do NOT build an unencrypted patch.xp3 (XP3 extraction filter would
          // XOR-corrupt plaintext XP3 bytes). Instead mirror unpacked data/... or scn/... scripts into
          // <root>/scenario/ (which standard KAG3 mounts alongside data.xp3) + register loose AutoPaths.
          const mirrorMatch = /^(?:(?:data|unpacked|extract)\/)?(?:(?:scenario|scn)\/)?(.+\.ks)$/i.exec(relFromRoot);
          if (mirrorMatch && !/^scenario\//i.test(relFromRoot)) {
            const mirrorSub = mirrorMatch[1].replace(/^(?:scenario|scn)\//i, '');
            const mirrorRel = uniqueBaseNamesLower.has(path.posix.basename(mirrorSub).toLowerCase())
              ? `scenario/${path.posix.basename(mirrorSub)}`
              : `scenario/${mirrorSub}`;
            const mirrorFull = path.join(root, mirrorRel);
            if (!fs.existsSync(mirrorFull) || manifest.createdFiles.includes(mirrorRel)) {
              ensureDirTracked(root, path.dirname(mirrorFull), manifest);
              fs.writeFileSync(mirrorFull, encoded);
              if (!manifest.createdFiles.includes(mirrorRel)) {
                manifest.createdFiles.push(mirrorRel);
              }
            }
            looseAutoPathDirs.add('scenario/');
          }
        }
      } else if (encoding === 'utf16le' || encoding === 'utf16be') {
        fs.writeFileSync(script.filePath, encodeUtf16LeBom(result.patched));
      } else {
        fs.writeFileSync(script.filePath, result.patched, 'utf8');
      }
    } else if (script.kind === 'xp3') {
      const encoded = encodeUtf16LeBom(result.patched);
      if (script.xp3Path) {
        let mapForArchive = perXp3Overrides.get(script.xp3Path);
        if (!mapForArchive) {
          mapForArchive = new Map<string, Buffer>();
          perXp3Overrides.set(script.xp3Path, mapForArchive);
        }
        mapForArchive.set(script.filePath, encoded);
      }
      if (!hasEncryptedXp3) {
        registerPatchXp3Aliases(script.filePath, encoded);
      }
    }
  }

  // If encrypted XP3 files exist, clean up any stale unencrypted FapTool patch*.xp3 from v1 manifest
  if (hasEncryptedXp3 && manifest.createdFiles.length > 0) {
    const staleXp3 = manifest.createdFiles.filter((rel) => /\.xp3$/i.test(rel));
    for (const rel of staleXp3) {
      const full = path.join(root, rel);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) fs.unlinkSync(full);
      } catch {
        // ignore
      }
      manifest.createdFiles = manifest.createdFiles.filter((item) => item !== rel);
    }
  }

  // Commercial Japanese KiriKiri (Lilith / Black Lilith / Miel / KAG3) locale, AutoPath & TC font auto-fix
  let patchXp3Rel: string | undefined;
  if (info.engine === 'KiriKiri' && !hasEncryptedXp3 && (xp3PatchEntries.size > 0 || (applyLocaleFix && info.xp3Files.length > 0))) {
    patchXp3Rel = choosePatchXp3RelName(root, existingManifest);
  }

  let overrideBufForXp3: Buffer | null = null;
  if (applyLocaleFix && info.engine === 'KiriKiri') {
    const fapCreatedFullSet = new Set(manifest.createdFiles.map((rel) => path.resolve(root, rel)));

    // 1. Neutralize explicit Japanese-only Windows locale checks in loose .tjs files
    const looseTjsFiles = listFilesRecursive(
      root,
      3,
      (full, n) =>
        /\.tjs$/i.test(n) &&
        n.toLowerCase() !== 'override.tjs' &&
        n.toLowerCase() !== 'afterinit2.tjs' &&
        !fapCreatedFullSet.has(path.resolve(full)),
    );
    for (const tjsFile of looseTjsFiles) {
      try {
        const origBuf = readOriginalLooseBuffer(root, tjsFile);
        const { text } = decodeScriptBuffer(origBuf);
        if (looksLikeBinaryOrGarbledText(text)) continue;
        const tjsRes = patchTjsLocaleChecks(text);
        if (tjsRes.replacements > 0) {
          if (createBackup) backupLooseFileOnce(root, tjsFile, manifest);
          const encoded = encodeUtf16LeBom(tjsRes.patched);
          fs.writeFileSync(tjsFile, encoded);
          if (!hasEncryptedXp3 && info.xp3Files.length > 0) {
            const relTjs = path.relative(root, tjsFile).replace(/\\/g, '/');
            registerPatchXp3Aliases(relTjs, encoded);
          }
          tjsLocaleGuardsPatched += tjsRes.replacements;
        }
      } catch {
        // Non-fatal: skip unreadable .tjs
      }
    }

    // 2. Neutralize explicit Japanese-only Windows locale checks inside unencrypted .xp3 .tjs files
    for (const xp3Path of info.unencryptedXp3Files) {
      const snap = xp3Snaps.get(path.resolve(xp3Path));
      const parsed = inspectXp3Archive(xp3Path, snap);
      if (!parsed.valid) continue;
      for (const entry of parsed.entries) {
        if (!/\.tjs$/i.test(entry.name)) continue;
        const bytes = extractXp3EntryBytes(xp3Path, entry, snap);
        if (!bytes) continue;
        const { text } = decodeScriptBuffer(bytes);
        if (looksLikeBinaryOrGarbledText(text)) continue;
        const tjsRes = patchTjsLocaleChecks(text);
        if (tjsRes.replacements > 0) {
          const encoded = encodeUtf16LeBom(tjsRes.patched);
          let mapForArchive = perXp3Overrides.get(xp3Path);
          if (!mapForArchive) {
            mapForArchive = new Map<string, Buffer>();
            perXp3Overrides.set(xp3Path, mapForArchive);
          }
          mapForArchive.set(entry.name, encoded);
          if (!hasEncryptedXp3) {
            registerPatchXp3Aliases(entry.name, encoded);
          }
          tjsLocaleGuardsPatched += tjsRes.replacements;
        }
      }
    }

    // 3. Build AutoPath mount list (LIFO: later addAutoPath has higher priority in KiriKiri2/Z)
    const autoPathMounts: string[] = [];
    const pushMount = (m: string) => {
      if (m && !autoPathMounts.includes(m)) autoPathMounts.push(m);
    };
    for (const dirRel of Array.from(looseAutoPathDirs).sort()) {
      pushMount(dirRel);
    }
    if (!hasEncryptedXp3 && patchXp3Rel) {
      pushMount(`${patchXp3Rel}>`);
      for (const sub of Array.from(patchSubdirs).sort()) {
        pushMount(`${patchXp3Rel}>${sub}/`);
      }
    }

    const overrideText = buildKiriKiriTcFontOverrideTjs({ autoPathMounts });
    overrideBufForXp3 = encodeUtf16LeBom(overrideText);

    if (!hasEncryptedXp3 && patchXp3Rel) {
      if (!xp3PatchEntries.has(KIRIKIRI_OVERRIDE_TJS_NAME)) {
        xp3PatchEntries.set(KIRIKIRI_OVERRIDE_TJS_NAME, overrideBufForXp3);
      }
      if (!xp3PatchEntries.has(KIRIKIRI_AFTERINIT2_TJS_NAME)) {
        xp3PatchEntries.set(KIRIKIRI_AFTERINIT2_TJS_NAME, overrideBufForXp3);
      }
    }

    // Always write loose <root>/Override.tjs & <root>/afterinit2.tjs so KiriKiri executes AutoPath +
    // Traditional Chinese font hook regardless of whether startup.tjs reads from exePath or archive root.
    writeOrAppendLooseOverrideTjs(root, KIRIKIRI_OVERRIDE_TJS_NAME, overrideText, createBackup, manifest);
    writeOrAppendLooseOverrideTjs(root, KIRIKIRI_AFTERINIT2_TJS_NAME, overrideText, createBackup, manifest);
    if (hasEncryptedXp3) {
      writeOrAppendLooseOverrideTjs(
        root,
        `system/${KIRIKIRI_OVERRIDE_TJS_NAME}`,
        overrideText,
        createBackup,
        manifest,
      );
    }
    overrideTjsApplied = true;
  }

  // 4. Lossless in-place append-patching of unencrypted KiriKiri .xp3 archives (`data.xp3`, `scn.xp3`, etc.)
  //    Guarantees 100% in-game translation loading even in commercial forks (Lilith / Black Lilith `LBK-*`)
  //    whose custom `startup.tjs` / `Initialize.tjs` ignores `patch.xp3` or mounts `scn.xp3` after `patch.xp3`.
  const xp3PatchedInPlace: string[] = [];
  if (info.engine === 'KiriKiri' && createBackup && !hasEncryptedXp3) {
    if (overrideBufForXp3) {
      const dataXp3 = info.unencryptedXp3Files.find(
        (p) => path.basename(p).toLowerCase() === 'data.xp3',
      );
      if (dataXp3 && !perXp3Overrides.has(dataXp3)) {
        perXp3Overrides.set(dataXp3, new Map<string, Buffer>());
      }
    }

    for (const [xp3FullPath, overrides] of perXp3Overrides.entries()) {
      const isDataXp3 = path.basename(xp3FullPath).toLowerCase() === 'data.xp3';
      const extraAdditions =
        isDataXp3 && overrideBufForXp3
          ? new Map<string, Buffer>([
              [KIRIKIRI_OVERRIDE_TJS_NAME, overrideBufForXp3],
              [KIRIKIRI_AFTERINIT2_TJS_NAME, overrideBufForXp3],
            ])
          : undefined;
      if (overrides.size === 0 && (!extraAdditions || extraAdditions.size === 0)) {
        continue;
      }

      const relXp3 = path.relative(root, xp3FullPath).replace(/\\/g, '/');
      const prevSnap = xp3Snaps.get(path.resolve(xp3FullPath));
      const snap = appendPatchXp3Archive(xp3FullPath, overrides, prevSnap, extraAdditions);

      if (!manifest.xp3Backups) manifest.xp3Backups = [];
      const existingIdx = manifest.xp3Backups.findIndex(
        (it) => it.relPath.toLowerCase() === relXp3.toLowerCase(),
      );
      const entryRecord: AdvXp3BackupEntry = {
        relPath: relXp3,
        origSize: snap.origSize,
        origHeaderHex: snap.origHeaderHex,
      };
      if (existingIdx >= 0) {
        manifest.xp3Backups[existingIdx] = entryRecord;
      } else {
        manifest.xp3Backups.push(entryRecord);
      }
      xp3PatchedInPlace.push(path.basename(xp3FullPath));
    }
  }

  // 5. Write deduplicated multi-path patch*.xp3 when unencrypted
  if (info.engine === 'KiriKiri' && !hasEncryptedXp3 && patchXp3Rel && xp3PatchEntries.size > 0) {
    const outXp3 = path.join(root, patchXp3Rel);
    const filesToWrite = Array.from(xp3PatchEntries.entries()).map(([name, data]) => ({
      name,
      data,
      compress: true,
    }));
    writeXp3Archive(outXp3, filesToWrite);
    if (!manifest.createdFiles.includes(patchXp3Rel)) {
      manifest.createdFiles.push(patchXp3Rel);
    }
  } else {
    patchXp3Rel = undefined;
  }

  // 6. Generate Windows Locale Emulator profile (<Game>.exe.le.config) + one-click launcher (FapTool_免轉區啟動.bat)
  //    for commercial Japanese desktop ADV engines (Lilith / Miel / KiriKiri / Artemis).
  let localeLauncherRel: string | undefined;
  let leConfigRel: string | undefined;
  if (applyLocaleFix && (info.engine === 'KiriKiri' || info.engine === 'Artemis')) {
    const winLocale = writeWindowsLocaleSupportFiles(root, {
      managedLeProcPath: options.managedLeProcPath,
    });
    localeLauncherRel = winLocale.launcherBatRel;
    leConfigRel = winLocale.leConfigRel;
    for (const rel of winLocale.createdFiles) {
      if (!manifest.createdFiles.includes(rel)) {
        manifest.createdFiles.push(rel);
      }
    }
  }

  if (
    createBackup &&
    (filesModified > 0 ||
      manifest.createdFiles.length > 0 ||
      manifest.patchedFiles.length > 0 ||
      (manifest.xp3Backups && manifest.xp3Backups.length > 0))
  ) {
    writeBackupManifest(root, manifest);
  }

  const localeFixed = Boolean(overrideTjsApplied || tjsLocaleGuardsPatched > 0 || localeLauncherRel);

  return {
    engine: info.engine,
    files_modified: filesModified,
    strings_replaced: stringsReplaced,
    ...(patchXp3Rel ? { patch_xp3: patchXp3Rel } : {}),
    ...(xp3PatchedInPlace.length > 0 ? { xp3_patched_in_place: xp3PatchedInPlace } : {}),
    encrypted_xp3_files: info.encryptedXp3Files.map((p) => path.basename(p)),
    ...(localeFixed ? { locale_fixed: true } : {}),
    ...(overrideTjsApplied ? { override_tjs_applied: true } : {}),
    ...(tjsLocaleGuardsPatched > 0 ? { tjs_locale_guards_patched: tjsLocaleGuardsPatched } : {}),
    ...(localeLauncherRel ? { locale_launcher: localeLauncherRel } : {}),
    ...(leConfigRel ? { le_config: leConfigRel } : {}),
  };
}

export function restoreAdvGame(gameDir: string): {
  ok: boolean;
  files_restored: number;
  removed_archives: number;
} {
  const root = path.resolve(gameDir);
  const manifest = readBackupManifest(root);
  if (!manifest) {
    return { ok: false, files_restored: 0, removed_archives: 0 };
  }

  let filesRestored = 0;
  let removedArchives = 0;
  const bakFilesDir = path.join(root, ADV_BACKUP_DIR_NAME, 'files');

  const isInside = (baseDir: string, targetPath: string): boolean => {
    const relPath = path.relative(baseDir, targetPath);
    return relPath !== '' && !relPath.startsWith('..') && !path.isAbsolute(relPath);
  };

  // 1. Truncate & restore any in-place append-patched .xp3 archives bit-for-bit
  for (const xp3Bak of manifest.xp3Backups || []) {
    const dstXp3 = path.resolve(root, xp3Bak.relPath);
    if (!isInside(root, dstXp3)) continue;
    if (
      restoreAppendedXp3Archive(dstXp3, {
        origSize: xp3Bak.origSize,
        origHeaderHex: xp3Bak.origHeaderHex,
      })
    ) {
      filesRestored++;
    }
  }

  // 2. Restore backed-up loose files
  for (const rel of manifest.patchedFiles) {
    const srcBak = path.resolve(bakFilesDir, rel);
    const dstGame = path.resolve(root, rel);
    if (!isInside(bakFilesDir, srcBak) || !isInside(root, dstGame)) {
      continue;
    }
    if (fs.existsSync(srcBak) && fs.statSync(srcBak).isFile()) {
      fs.mkdirSync(path.dirname(dstGame), { recursive: true });
      fs.copyFileSync(srcBak, dstGame);
      filesRestored++;
    }
  }

  // 3. Delete FapTool-created patch archives / overrides / mirrors
  for (const rel of manifest.createdFiles) {
    const createdPath = path.resolve(root, rel);
    if (!isInside(root, createdPath)) {
      continue;
    }
    if (fs.existsSync(createdPath) && fs.statSync(createdPath).isFile()) {
      fs.unlinkSync(createdPath);
      removedArchives++;
    }
  }

  // 4. Clean up empty directories created during mirroring (deepest first, never touches non-empty dirs)
  const createdDirs = [...(manifest.createdDirs || [])].sort((a, b) => b.length - a.length);
  for (const relDir of createdDirs) {
    const fullDir = path.resolve(root, relDir);
    if (!isInside(root, fullDir)) continue;
    try {
      if (fs.existsSync(fullDir) && fs.statSync(fullDir).isDirectory() && fs.readdirSync(fullDir).length === 0) {
        fs.rmdirSync(fullDir);
      }
    } catch {
      // ignore non-empty or locked dir
    }
  }

  try {
    fs.rmSync(path.join(root, ADV_BACKUP_DIR_NAME), { recursive: true, force: true });
  } catch {
    // ignore cleanup failure
  }

  return {
    ok: true,
    files_restored: filesRestored,
    removed_archives: removedArchives,
  };
}

export function collectAdvPatchFilesForZip(gameDir: string): Array<{ relPath: string; filePath: string }> {
  const root = path.resolve(gameDir);
  const manifest = readBackupManifest(root);
  const out: Array<{ relPath: string; filePath: string }> = [];
  const seen = new Set<string>();

  if (manifest) {
    for (const rel of [...manifest.createdFiles, ...manifest.patchedFiles]) {
      const cleanRel = rel.replace(/\\/g, '/');
      const full = path.join(root, cleanRel);
      if (!seen.has(cleanRel) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        seen.add(cleanRel);
        out.push({ relPath: cleanRel, filePath: full });
      }
    }
  }

  if (out.length === 0) {
    const info = inspectAdvGame(root);
    if (info) {
      if (fs.existsSync(path.join(root, 'patch.xp3'))) {
        out.push({ relPath: 'patch.xp3', filePath: path.join(root, 'patch.xp3') });
      }
      for (const fp of info.looseScriptFiles) {
        const cleanRel = path.relative(root, fp).replace(/\\/g, '/');
        if (!seen.has(cleanRel)) {
          seen.add(cleanRel);
          out.push({ relPath: cleanRel, filePath: fp });
        }
      }
    }
  }

  return out;
}
