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
  isArtemisAsbBuffer,
  patchArtemisAsbFontAndScale,
  processArtemisAsbBuffer,
  scanArtemisAsbCgFlags,
  transcodeArtemisAsbToUtf8,
} from './artemisAsb';
import { detectFontBufferKind, isVariableFontBuffer } from './fontManager';
import {
  buildArtemisQolLuaHook,
  buildKiriKiriTcFontOverrideTjs,
  decodeShiftJisLuaSafe,
  hasTopLevelLuaReturn,
  injectArtemisLuaHookSafely,
  isArtemisPureReturnDataLua,
  KIRIKIRI_AFTERINIT_TJS_NAME,
  KIRIKIRI_AFTERINIT2_TJS_NAME,
  KIRIKIRI_OVERRIDE_TJS_NAME,
  KIRIKIRI_OVERRIDE2_TJS_NAME,
  patchArtemisPlainIetFontTags,
  patchArtemisSystemIni,
  patchArtemisTableFontAndScale,
  patchTjsLocaleChecks,
  scanArtemisCgFlagsFromScripts,
  scanKiriKiriCgFlagsFromScripts,
  writeWindowsLocaleSupportFiles,
  type ArtemisCgFlagSpec,
} from './localeFixer';
import {
  buildMergedArtemisPfsMap,
  chooseNextArtemisPatchPfsRelName,
  extractPfsEntryBytes,
  isPfsFile,
  isPfsFileName,
  sortArtemisPfsFiles,
  writePfsArchive,
  type PfsEntry,
  type PfsVersion,
  type PfsWriteFile,
} from './pfsArchive';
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
export const CURRENT_ADV_PATCH_VERSION = 11;
const ADV_MANIFEST_NAME = 'manifest.json';

const KIRIKIRI_HOOK_TJS_NAMES = [
  KIRIKIRI_OVERRIDE_TJS_NAME,
  KIRIKIRI_OVERRIDE2_TJS_NAME,
  KIRIKIRI_AFTERINIT_TJS_NAME,
  KIRIKIRI_AFTERINIT2_TJS_NAME,
] as const;
const KIRIKIRI_HOOK_TJS_LOWER_SET = new Set(KIRIKIRI_HOOK_TJS_NAMES.map((n) => n.toLowerCase()));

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
  pfsFiles?: string[];
  pfsScriptCount?: number;
  patchPfsExists?: boolean;
  pfsFormat?: 'pf8' | 'pf6';
  pfsTotalFiles?: number;
  pfsArchiveVersions?: PfsVersion[];
  pfsScriptFormats?: Record<string, number>;
  pfsTopExtensions?: Array<{ ext: string; count: number }>;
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
  patch_pfs?: string;
  xp3_patched_in_place?: string[];
  encrypted_xp3_files: string[];
  locale_fixed?: boolean;
  override_tjs_applied?: boolean;
  artemis_lua_patched?: boolean;
  artemis_system_ini_patched?: boolean;
  artemis_fonts_replaced?: number;
  artemis_shiftjis_transcoded?: number;
  font_scale_pct?: number;
  tjs_locale_guards_patched?: number;
  locale_launcher?: string;
  le_config?: string;
  cg_unlock_enabled?: boolean;
  cg_flags_detected?: number;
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
  return (
    (manifest.engine === 'KiriKiri' || manifest.engine === 'Artemis') &&
    (manifest.version || 1) < CURRENT_ADV_PATCH_VERSION
  );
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

  const manifest = readBackupManifest(root);
  const fapCreatedSet = new Set(
    (manifest?.createdFiles ?? []).map((rel) => path.resolve(root, rel)),
  );

  // 3. Artemis Engine (*.pfs / *.pfs.NNN archives or loose *.ast / *.asb / *.art scripts)
  const allPfs = sortArtemisPfsFiles(
    listFilesRecursive(root, 1, (full, n) => isPfsFileName(n) && isPfsFile(full)),
  );
  const scanPfs = allPfs.filter((p) => !fapCreatedSet.has(path.resolve(p)));
  const patchPfsExists = Boolean(
    manifest?.createdFiles?.some((rel) => isPfsFileName(rel) && fs.existsSync(path.join(root, rel))),
  );
  const looseArtemisFiles = listFilesRecursive(root, 3, (full, n) => {
    const rel = path.relative(root, full).replace(/\\/g, '/');
    return isArtemisLooseScriptCandidate(rel, n, full);
  }).filter((p) => !fapCreatedSet.has(path.resolve(p)));
  if (looseArtemisFiles.length > 0 || scanPfs.length > 0 || allPfs.length > 0) {
    const mergedPfs = scanPfs.length > 0 ? buildMergedArtemisPfsMap(scanPfs) : null;
    let pfsScriptCount = 0;
    const pfsScriptFormats: Record<string, number> = {};
    if (mergedPfs) {
      for (const hit of mergedPfs.merged.values()) {
        const cls = classifyArtemisPfsCandidate(hit.entry.name, hit.entry.size);
        if (!cls) continue;
        // For ambiguous `.iet`/`.txt`/`.lua`, verify quickly via header/content so non-script files aren't miscounted
        if (cls.needsContentCheck) {
          const bytes = extractPfsEntryBytes(hit.archivePath, hit.entry, hit.xorKey);
          if (!bytes) continue;
          const detected = detectArtemisBufferFormat(hit.entry.name, bytes);
          if (!detected) continue;
        }
        pfsScriptCount++;
        const ext = path.extname(hit.entry.name).toLowerCase() || '(script)';
        pfsScriptFormats[ext] = (pfsScriptFormats[ext] || 0) + 1;
      }
      // Fallback: if 0 scripts matched standard extensions, check extensionless/exotic files under script/ or scenario/
      if (pfsScriptCount === 0) {
        for (const hit of mergedPfs.merged.values()) {
          if (hit.entry.size < 16 || hit.entry.size > 8 * 1024 * 1024) continue;
          if (!/(?:^|\/)(?:script|scripts|scenario|scn|story|text|adv)\//i.test(hit.entry.name)) continue;
          if (ARTEMIS_BINARY_ASSET_EXT_RE.test(hit.entry.name)) continue;
          const bytes = extractPfsEntryBytes(hit.archivePath, hit.entry, hit.xorKey);
          if (!bytes) continue;
          const detected = detectArtemisBufferFormat(hit.entry.name, bytes, true);
          if (!detected) continue;
          pfsScriptCount++;
          const ext = path.extname(hit.entry.name).toLowerCase() || `(${detected})`;
          pfsScriptFormats[ext] = (pfsScriptFormats[ext] || 0) + 1;
        }
      }
    }
    return {
      engine: 'Artemis',
      rootDir: root,
      looseScriptFiles: looseArtemisFiles,
      xp3Files: [],
      unencryptedXp3Files: [],
      encryptedXp3Files: [],
      xp3ScriptCount: 0,
      patchXp3Exists: false,
      pfsFiles: scanPfs,
      pfsScriptCount,
      patchPfsExists,
      pfsFormat: mergedPfs?.detectedVersion ?? 'pf8',
      pfsTotalFiles: mergedPfs?.merged.size ?? 0,
      pfsArchiveVersions: mergedPfs?.archiveVersions ?? [],
      pfsScriptFormats,
      pfsTopExtensions: mergedPfs?.topExtensions ?? [],
    };
  }

  // 4. KiriKiri / KAG3 (.xp3 archives or loose .ks scripts or startup.tjs/Config.tjs)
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

  if (info.engine === 'Artemis') {
    const extractArtemisTitleFromLua = (luaText: string): string | null => {
      const m =
        /\b(?:game_?title|window_?title|caption|title)\s*=\s*(["'])([^"'\r\n]{2,120})\1/i.exec(luaText);
      const val = m?.[2]?.trim();
      if (val && !ASSET_PATH_RE.test(val) && HAS_TRANSLATABLE_CHAR.test(val)) {
        return val;
      }
      return null;
    };
    const titleCandidates = ['system/init.lua', 'system/config.lua', 'system/script.lua', 'config.lua'];
    for (const rel of titleCandidates) {
      const cand = path.join(root, rel);
      if (fs.existsSync(cand)) {
        try {
          const t = extractArtemisTitleFromLua(decodeScriptBuffer(readOriginalLooseBuffer(root, cand)).text);
          if (t) return t;
        } catch {
          // ignore
        }
      }
    }
    if (info.pfsFiles && info.pfsFiles.length > 0) {
      const { merged } = buildMergedArtemisPfsMap(info.pfsFiles);
      for (const rel of titleCandidates) {
        const hit = merged.get(rel.toLowerCase());
        if (!hit) continue;
        const bytes = extractPfsEntryBytes(hit.archivePath, hit.entry, hit.xorKey);
        if (!bytes) continue;
        const t = extractArtemisTitleFromLua(decodeScriptBuffer(bytes).text);
        if (t) return t;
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

/**
 * Inline KAG tags that render directly inside prose/dialogue and must remain attached to `core`
 * when adjacent to human dialogue text (e.g. `[ruby text="せいし"]精子[endruby]`).
 * Note: lines consisting *only* of these tags with zero human text outside tags are still skipped.
 */
const KS_INLINE_CONTENT_TAGS = new Set(['ruby', 'endruby', 'emb', 'ch', 'graph']);

interface KsLineToken {
  type: 'ascii_tag' | 'unclosed_ascii_tag' | 'text';
  raw: string;
  tagName?: string;
  endQuote?: '"' | "'" | null;
}

/**
 * Quote-aware left-to-right KAG3/TyranoScript `.ks` line tokenizer.
 * Cleanly separates `[tag attr="...[inner]..." exp="f.a == ''"]` and unclosed multi-line KAG tags
 * from real human dialogue text without breaking on `]` inside string literals or `\` continuations.
 */
export function tokenizeKsLineSegments(s: string): KsLineToken[] {
  const tokens: KsLineToken[] = [];
  let textBuf = '';
  let i = 0;

  const flushText = () => {
    if (textBuf) {
      tokens.push({ type: 'text', raw: textBuf });
      textBuf = '';
    }
  };

  while (i < s.length) {
    if (s[i] === '[' && s[i + 1] === '[') {
      textBuf += '[[';
      i += 2;
      continue;
    }
    if (s[i] === '[') {
      const rest = s.slice(i + 1);
      const m = /^(\/?[A-Za-z_][A-Za-z0-9_.:-]*)(?=$|[\s\]\/])/.exec(rest);
      if (m) {
        flushText();
        let quote: '"' | "'" | null = null;
        let j = i + 1 + m[1].length;
        let closedAt = -1;
        while (j < s.length) {
          const ch = s[j];
          if (quote) {
            if (ch === '\\' && j + 1 < s.length) {
              j += 2;
              continue;
            }
            if (ch === quote) {
              quote = null;
            }
            j++;
            continue;
          }
          if (ch === '"' || ch === "'") {
            quote = ch;
            j++;
            continue;
          }
          if (ch === ']') {
            closedAt = j;
            break;
          }
          j++;
        }
        const cleanTagName = m[1].replace(/^\//, '').toLowerCase();
        if (closedAt !== -1) {
          tokens.push({
            type: 'ascii_tag',
            raw: s.slice(i, closedAt + 1),
            tagName: cleanTagName,
          });
          i = closedAt + 1;
          continue;
        }
        tokens.push({
          type: 'unclosed_ascii_tag',
          raw: s.slice(i),
          tagName: cleanTagName,
          endQuote: quote,
        });
        i = s.length;
        break;
      }
    }
    textBuf += s[i];
    i++;
  }
  flushText();
  return tokens;
}

/**
 * Detects pure KAG attribute / TJS expression / macro parameter fragments that contain no
 * Japanese/CJK/Hangul prose (e.g. `storage=&f.obi_bmp2 left=0`, `tf.m = 1`, `typeof(global.x) == 'undefined'`).
 */
function looksLikeKsOrTjsCodeFragment(plainText: string): boolean {
  const trimmed = plainText.trim();
  if (!trimmed) return true;
  if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/.test(trimmed)) {
    return false;
  }
  if (/\b[A-Za-z_][A-Za-z0-9_.:-]*\s*=[^=]/.test(trimmed)) return true;
  if (/(?:==|!=|<=|>=|&&|\|\||=>|\+\+|--)/.test(trimmed)) return true;
  if (/(?:^|[\s(])(?:&|%|\$)(?:f|sf|tf|mp|kag|global|[A-Za-z_][A-Za-z0-9_]*)\b/.test(trimmed)) return true;
  if (/\b(?:f|sf|tf|mp|kag|global|System|Scripts|Storages|Plugins|Window|Layer|typeof)\s*[.(]/.test(trimmed)) {
    return true;
  }
  if (/[\]{};\\]$/.test(trimmed)) return true;
  if (/^(?:true|false|null|undefined|void|return|break|continue|if|else|elsif|endif)$/i.test(trimmed)) {
    return true;
  }
  return false;
}

function scanMultilineKsTagClose(
  line: string,
  initialQuote: '"' | "'" | null,
): { closed: boolean; closeIdx: number; endQuote: '"' | "'" | null } {
  let quote = initialQuote;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === ']') {
      return { closed: true, closeIdx: i, endQuote: null };
    }
    i++;
  }
  return { closed: false, closeIdx: -1, endQuote: quote };
}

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

export function splitKsTextLine(rawLine: string): { prefix: string; core: string; suffix: string } | null {
  const trimmedStart = rawLine.match(/^\s*/)?.[0] ?? '';
  const trimmedEnd = rawLine.match(/\s*$/)?.[0] ?? '';
  let body = rawLine.slice(trimmedStart.length, rawLine.length - trimmedEnd.length);
  if (!body) return null;

  // TyranoScript #SpeakerName
  if (body.startsWith('#')) {
    const sp = body.slice(1).trim();
    if (!sp || !HAS_TRANSLATABLE_CHAR.test(sp) || /^[?？\-―—_.\s]+$/.test(sp)) return null;
    return { prefix: `${trimmedStart}#`, core: sp, suffix: trimmedEnd };
  }

  // Skip comment (; or //), label (*), or pure @ command
  if (body.startsWith(';') || body.startsWith('//') || body.startsWith('*') || body.startsWith('@')) {
    return null;
  }

  // Skip standalone single-bracket KAG custom macro calls (including Japanese character macros like `[雪風]`)
  if (/^\[[^\[\]\r\n]+\][ \t]*\\?$/.test(body)) {
    return null;
  }

  let prefix = trimmedStart;
  let suffix = trimmedEnd;

  // Peel trailing KAG line-continuation backslash `\` (e.g. `[if exp="f.al_center==''"]\` or `台詞[p]\`)
  if (body.endsWith('\\') && !body.endsWith('\\\\')) {
    suffix = `\\${suffix}`;
    body = body.slice(0, -1);
    const trailingWs = body.match(/[ \t]+$/);
    if (trailingWs) {
      suffix = `${trailingWs[0]}${suffix}`;
      body = body.slice(0, -trailingWs[0].length);
    }
  }
  if (!body) return null;

  const tokens = tokenizeKsLineSegments(body);
  let startIdx = 0;
  let endIdx = tokens.length;

  // Peel all leading non-inline KAG tags (e.g. `[cm]`, `[if ...]`, `[image ...]`, `[position ...]`, `[layopt ...]`, `[eval ...]`)
  while (startIdx < endIdx) {
    const tok = tokens[startIdx];
    if (
      (tok.type === 'ascii_tag' || tok.type === 'unclosed_ascii_tag') &&
      !KS_INLINE_CONTENT_TAGS.has(tok.tagName || '')
    ) {
      prefix += tok.raw;
      startIdx++;
      while (
        startIdx < endIdx &&
        tokens[startIdx].type === 'text' &&
        /^[ \t]+$/.test(tokens[startIdx].raw) &&
        startIdx + 1 <= endIdx &&
        (startIdx + 1 === endIdx || tokens[startIdx + 1].type !== 'text')
      ) {
        prefix += tokens[startIdx].raw;
        startIdx++;
      }
      continue;
    }
    break;
  }

  // Peel all trailing non-inline KAG tags (e.g. `[l][r]`, `[p]`, `[plc]`, `[endlink]`, `[resetfont]`, `[endif]`)
  while (endIdx > startIdx) {
    const tok = tokens[endIdx - 1];
    if (
      (tok.type === 'ascii_tag' || tok.type === 'unclosed_ascii_tag') &&
      !KS_INLINE_CONTENT_TAGS.has(tok.tagName || '')
    ) {
      suffix = tok.raw + suffix;
      endIdx--;
      while (
        endIdx > startIdx &&
        tokens[endIdx - 1].type === 'text' &&
        /^[ \t]+$/.test(tokens[endIdx - 1].raw) &&
        endIdx - 1 > startIdx &&
        tokens[endIdx - 2].type !== 'text'
      ) {
        suffix = tokens[endIdx - 1].raw + suffix;
        endIdx--;
      }
      continue;
    }
    break;
  }

  if (startIdx >= endIdx) return null;

  const midTokens = tokens.slice(startIdx, endIdx);
  // Require real human text outside KAG tags (prevents pure `[emb exp="f.x"]` or `[if ...][eval ...]` lines from burning tokens)
  const plainHumanText = midTokens
    .filter((t) => t.type === 'text')
    .map((t) => t.raw)
    .join('')
    .trim();
  if (!plainHumanText || looksLikeKsOrTjsCodeFragment(plainHumanText)) {
    return null;
  }

  let core = midTokens.map((t) => t.raw).join('');
  const leadSpace = core.match(/^[ \t]+/)?.[0] ?? '';
  if (leadSpace) {
    prefix += leadSpace;
    core = core.slice(leadSpace.length);
  }
  const tailSpace = core.match(/[ \t]+$/)?.[0] ?? '';
  if (tailSpace) {
    suffix = tailSpace + suffix;
    core = core.slice(0, core.length - tailSpace.length);
  }

  if (!core || !isReasonableAdvText(core)) return null;
  return { prefix, core, suffix };
}

const KS_SPEAKER_TAG_SET = new Set([
  'nm',
  'n',
  'cn',
  'name',
  'chname',
  'ch_name',
  'charaname',
  'chara_name',
  'chara_ptext',
  'chara_new',
  'chara_config',
  'speaker',
  'talk',
  'talker',
  'dispname',
  'disp_name',
  'showname',
  'show_name',
  'setname',
  'set_name',
  'voicename',
  'voice_name',
  'msgname',
  'msg_name',
  'namebox',
  'name_box',
  'nameplate',
  'name_plate',
  'drawname',
  'draw_name',
  'say',
  'who',
  '名前',
  'キャラ名',
  '話者',
  '話者名',
  'キャラ',
]);

const KS_CHARA_DEF_TAG_SET = new Set(['chara_new', 'chara_config']);

const KS_SPEAKER_CMD_ATTR_SET = new Set([
  'jname',
  'disp',
  'dispname',
  'text',
  't',
  'name',
  'n',
  'c',
  'ch',
  'val',
  's',
  'str',
  'speaker',
  'cname',
  'charaname',
  'talker',
  'who',
]);

const KS_CHARA_DEF_ATTR_SET = new Set(['jname', 'disp', 'dispname']);

const KS_GENERIC_SPEAKER_ATTR_SET = new Set([
  'jname',
  'dispname',
  'charaname',
  'speaker',
  'talker',
  'cname',
]);

// Structural / engine KAG tags whose `name` attribute is an internal identifier (NEVER translate!)
const KS_STRUCTURAL_TAG_DENY_SET = new Set([
  'macro',
  'endmacro',
  'eval',
  'if',
  'elsif',
  'else',
  'endif',
  'iscript',
  'endscript',
  'html',
  'endhtml',
  'image',
  'bg',
  'fg',
  'cg',
  'pimage',
  'ptext',
  'freeimage',
  'playse',
  'playbgm',
  'playvideo',
  'openvideo',
  'video',
  'fadeinbgm',
  'fadeoutbgm',
  'fadeinse',
  'fadeoutse',
  'stopbgm',
  'stopse',
  'xchgbgm',
  'pausebgm',
  'resumebgm',
  'seopt',
  'bgmopt',
  'font',
  'deffont',
  'resetfont',
  'style',
  'defstyle',
  'resetstyle',
  'position',
  'layopt',
  'laycount',
  'backlay',
  'forelay',
  'current',
  'button',
  'link',
  'endlink',
  'glink',
  'jump',
  'call',
  'return',
  's',
  'l',
  'p',
  'r',
  'cm',
  'ct',
  'er',
  'wait',
  'trans',
  'wt',
  'move',
  'wm',
  'quake',
  'wq',
  'ws',
  'wb',
  'wv',
  'wa',
  'animstart',
  'animstop',
  'chara_show',
  'chara_mod',
  'chara_hide',
  'chara_move',
  'chara_face',
  'chara_layer',
  'chara_delete',
  'rclick',
  'record',
  'store',
  'locksnapshot',
  'unlocksnapshot',
  'save',
  'load',
  'copybookmark',
  'erasebookmark',
  'tempload',
  'tempsave',
  'emb',
  'ch',
  'ruby',
  'graph',
  'nowait',
  'endnowait',
  'indent',
  'endindent',
  'ignore',
  'endignore',
  'hr',
  'locate',
  'history',
  'showhistory',
  'close',
  'title',
  'cursor',
  'delay',
  'clickskip',
  'nextskip',
  'cancelautomode',
  'cancelskip',
  'startanchor',
  'loadplugin',
  'callscript',
  'exec',
  'camera',
  'reset_camera',
  'mask',
  'mask_off',
]);

function parseGlossaryRawForAdv(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith(';')) continue;
    const m = /^(.+?)\s*(?:=|＝|->|→|:|：|\t)\s*(.+)$/.exec(trimmed);
    if (!m) continue;
    const src = m[1].trim();
    const dst = m[2].trim();
    if (src && dst) out[src] = dst;
  }
  return out;
}

function loadGameGlossaryFallback(gameDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const glossaryTxt = path.join(gameDir, 'glossary.txt');
    if (fs.existsSync(glossaryTxt) && fs.statSync(glossaryTxt).isFile()) {
      Object.assign(out, parseGlossaryRawForAdv(fs.readFileSync(glossaryTxt, 'utf8')));
    }
  } catch {
    // ignore
  }
  try {
    const profilePath = path.join(gameDir, '.faptool_profile.json');
    if (fs.existsSync(profilePath) && fs.statSync(profilePath).isFile()) {
      const parsed = JSON.parse(fs.readFileSync(profilePath, 'utf8')) as { glossary_raw?: string };
      if (parsed && typeof parsed.glossary_raw === 'string' && parsed.glossary_raw.trim()) {
        Object.assign(out, parseGlossaryRawForAdv(parsed.glossary_raw));
      }
    }
  } catch {
    // ignore
  }
  return out;
}

const SPEAKER_OUTER_BRACKET_RE = /^([【［〖])([^】］〗]+)([】］〗])$/;
const SPEAKER_SPLIT_DELIM_RE = /([／/・＆&＋+、,])/;

function resolveSingleSpeakerPart(
  part: string,
  translations?: Map<string, string>,
  glossary?: Record<string, string>,
  sortedGlossaryKeys?: string[],
): string | null {
  const lead = part.match(/^\s*/)?.[0] ?? '';
  const tail = part.match(/\s*$/)?.[0] ?? '';
  const core = part.trim();
  if (!core) return null;

  // 1. Strict exact glossary hit ALWAYS wins over cached AI translations
  if (glossary) {
    const exact = glossary[core];
    if (exact && exact.trim()) {
      return `${lead}${exact.trim()}${tail}`;
    }
    // 2. Partial longest-first glossary replacement (e.g. `ナオミ艦長`, `ナオミ（回想）`, `ナオミさん`)
    const keys = sortedGlossaryKeys || Object.keys(glossary).sort((a, b) => b.length - a.length);
    let replaced = core;
    let changed = false;
    for (const gk of keys) {
      if (gk.length < 2) continue;
      const gv = glossary[gk]?.trim();
      if (!gv || !replaced.includes(gk)) continue;
      replaced = replaced.split(gk).join(gv);
      changed = true;
    }
    if (changed && replaced !== core) {
      // If AI translated the whole phrase (e.g. `ナオミ（回想）` -> `直美（回想）`), check if only suffix was left untranslated
      if (!HAS_JAPANESE_CHAR.test(replaced) || !translations?.has(core)) {
        return `${lead}${replaced}${tail}`;
      }
      // Merge: prefer AI translation if it already contains the glossary target name; otherwise keep glossary-replaced form
      const aiWhole = translations.get(core)?.trim();
      if (aiWhole && keys.some((gk) => core.includes(gk) && glossary[gk] && aiWhole.includes(glossary[gk].trim()))) {
        return `${lead}${aiWhole}${tail}`;
      }
      return `${lead}${replaced}${tail}`;
    }
  }

  // 3. Fallback to translation map
  if (translations) {
    const tr = translations.get(core);
    if (tr && tr.trim() && tr.trim() !== core) {
      return `${lead}${tr.trim()}${tail}`;
    }
  }
  return null;
}

export function resolveKsSpeakerTranslation(
  rawSpeaker: string,
  translations?: Map<string, string>,
  glossary?: Record<string, string>,
  sortedGlossaryKeys?: string[],
): string | null {
  const trimmed = rawSpeaker.trim();
  if (!trimmed) return null;

  // Check exact match including brackets first in glossary
  if (glossary && glossary[trimmed]?.trim()) {
    return glossary[trimmed].trim();
  }

  const bracketMatch = SPEAKER_OUTER_BRACKET_RE.exec(trimmed);
  const openBr = bracketMatch ? bracketMatch[1] : '';
  const closeBr = bracketMatch ? bracketMatch[3] : '';
  const inner = bracketMatch ? bracketMatch[2] : trimmed;

  const keys =
    sortedGlossaryKeys || (glossary ? Object.keys(glossary).sort((a, b) => b.length - a.length) : []);

  // Direct exact match on inner text
  const direct = resolveSingleSpeakerPart(inner, translations, glossary, keys);
  if (direct && direct.trim() !== inner) {
    return `${openBr}${direct.trim()}${closeBr}`;
  }

  // Combined speakers (e.g. `ナオミ／リティ`, `アサギ＆さくら`, `ナオミ・リティ`)
  if (SPEAKER_SPLIT_DELIM_RE.test(inner)) {
    const segs = inner.split(SPEAKER_SPLIT_DELIM_RE);
    let anyChanged = false;
    const rebuilt = segs.map((seg, idx) => {
      if (idx % 2 === 1) return seg;
      const resolved = resolveSingleSpeakerPart(seg, translations, glossary, keys);
      if (resolved && resolved !== seg) {
        anyChanged = true;
        return resolved;
      }
      return seg;
    });
    if (anyChanged) {
      return `${openBr}${rebuilt.join('')}${closeBr}`;
    }
  }

  // Final fallback: exact full string in translation map (e.g. `【ナオミ】` cached as a whole)
  if (translations) {
    const whole = translations.get(trimmed);
    if (whole && whole.trim() && whole.trim() !== trimmed) {
      return whole.trim();
    }
  }

  return null;
}

function enforceGlossaryOnDialogueSpeaker(
  sourceCore: string,
  translated: string,
  glossary?: Record<string, string>,
  sortedGlossaryKeys?: string[],
): string {
  if (!glossary || Object.keys(glossary).length === 0) return translated;
  const keys = sortedGlossaryKeys || Object.keys(glossary).sort((a, b) => b.length - a.length);

  // Case 1: `【ナオミ】「おはよう」` or `［ナオミ］「おはよう」`
  const srcBracketPrefix = /^([【［〖])([^】］〗]{1,40})([】］〗])(.+)$/.exec(sourceCore);
  if (srcBracketPrefix) {
    const expectedSpeaker = resolveKsSpeakerTranslation(srcBracketPrefix[2], undefined, glossary, keys);
    if (expectedSpeaker) {
      const dstBracketPrefix = /^([【［〖])([^】］〗]{1,40})([】］〗])(.*)$/.exec(translated);
      if (dstBracketPrefix && dstBracketPrefix[2].trim() !== expectedSpeaker) {
        return `${dstBracketPrefix[1]}${expectedSpeaker}${dstBracketPrefix[3]}${dstBracketPrefix[4]}`;
      }
    }
  }

  // Case 2: `ナオミ「おはよう」` / `ナオミ『おはよう』`
  const srcQuotePrefix = /^([^\s「『（(【［〖]{1,24})([「『].+)$/.exec(sourceCore);
  if (srcQuotePrefix) {
    const rawSp = srcQuotePrefix[1].trim();
    const expectedSpeaker = glossary[rawSp]?.trim();
    if (expectedSpeaker) {
      const dstQuotePrefix = /^([^\s「『【［〖]{1,32})([「『].*)$/.exec(translated);
      if (dstQuotePrefix && dstQuotePrefix[1].trim() !== expectedSpeaker) {
        return `${expectedSpeaker}${dstQuotePrefix[2]}`;
      }
    }
  }

  return translated;
}

function isReasonableKsSpeakerAttrValue(val: string, requireJapanese: boolean): boolean {
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 60) return false;
  if (/^[&%$]/.test(trimmed)) return false;
  if (ASSET_PATH_RE.test(trimmed)) return false;
  if (/^[a-z0-9_.\-/]+$/i.test(trimmed) && !HAS_JAPANESE_CHAR.test(trimmed)) return false;
  if (/^[?？\-―—_.\s]+$/.test(trimmed)) return false;
  if (looksLikeKsOrTjsCodeFragment(trimmed)) return false;
  if (requireJapanese && !HAS_JAPANESE_CHAR.test(trimmed)) return false;
  return HAS_TRANSLATABLE_CHAR.test(trimmed);
}

function processSingleKsTagAttributes(
  tagNameRaw: string,
  attrsStr: string,
  translations?: Map<string, string>,
  glossary?: Record<string, string>,
  sortedGlossaryKeys?: string[],
  onEntry?: (text: string, category: EntryCategory, isSpeaker: boolean) => void,
): { attrs: string; replacements: number } {
  const tagLow = tagNameRaw.toLowerCase();
  if (KS_STRUCTURAL_TAG_DENY_SET.has(tagLow)) {
    return { attrs: attrsStr, replacements: 0 };
  }
  const isCharaDef = KS_CHARA_DEF_TAG_SET.has(tagLow);
  const isExplicitSpeakerTag = KS_SPEAKER_TAG_SET.has(tagLow);

  let out = '';
  let i = 0;
  let replacements = 0;

  while (i < attrsStr.length) {
    // Copy whitespace
    const wsStart = i;
    while (i < attrsStr.length && /[ \t]/.test(attrsStr[i])) i++;
    out += attrsStr.slice(wsStart, i);
    if (i >= attrsStr.length) break;

    // Parse attribute key
    const keyStart = i;
    while (i < attrsStr.length && !/[\s=\]]/.test(attrsStr[i])) i++;
    const key = attrsStr.slice(keyStart, i);
    const keyLow = key.toLowerCase();

    // Check optional whitespace + `=`
    let eqIdx = i;
    while (eqIdx < attrsStr.length && /[ \t]/.test(attrsStr[eqIdx])) eqIdx++;
    if (eqIdx >= attrsStr.length || attrsStr[eqIdx] !== '=') {
      out += attrsStr.slice(keyStart, i);
      continue;
    }
    let valStart = eqIdx + 1;
    while (valStart < attrsStr.length && /[ \t]/.test(attrsStr[valStart])) valStart++;
    const assignPrefix = attrsStr.slice(keyStart, valStart);

    // Parse value (quoted or unquoted)
    let quote: '"' | "'" | '' = '';
    let rawVal = '';
    let valEnd = valStart;

    if (valStart < attrsStr.length && (attrsStr[valStart] === '"' || attrsStr[valStart] === "'")) {
      quote = attrsStr[valStart] as '"' | "'";
      valEnd = valStart + 1;
      while (valEnd < attrsStr.length) {
        if (attrsStr[valEnd] === '\\' && valEnd + 1 < attrsStr.length) {
          valEnd += 2;
          continue;
        }
        if (attrsStr[valEnd] === quote) {
          break;
        }
        valEnd++;
      }
      rawVal = attrsStr.slice(valStart + 1, valEnd);
      if (valEnd < attrsStr.length && attrsStr[valEnd] === quote) {
        valEnd++;
      }
    } else {
      while (valEnd < attrsStr.length && !/[\s\]]/.test(attrsStr[valEnd])) valEnd++;
      rawVal = attrsStr.slice(valStart, valEnd);
    }

    let shouldInspect = false;
    let requireJapanese = false;
    if (isCharaDef) {
      shouldInspect = KS_CHARA_DEF_ATTR_SET.has(keyLow);
    } else if (isExplicitSpeakerTag) {
      shouldInspect = KS_SPEAKER_CMD_ATTR_SET.has(keyLow);
    } else if (KS_GENERIC_SPEAKER_ATTR_SET.has(keyLow)) {
      shouldInspect = true;
    } else if (keyLow === 'name') {
      shouldInspect = true;
      requireJapanese = true;
    }

    if (shouldInspect && isReasonableKsSpeakerAttrValue(rawVal, requireJapanese)) {
      const cleanSpeaker = rawVal.trim();
      if (onEntry) {
        onEntry(cleanSpeaker, 'ui', true);
      }
      if (translations || (glossary && Object.keys(glossary).length > 0)) {
        const resolved = resolveKsSpeakerTranslation(cleanSpeaker, translations, glossary, sortedGlossaryKeys);
        if (resolved && resolved !== cleanSpeaker) {
          const safeVal = resolved.replace(/\r?\n/g, ' ').replace(/\]/g, '］');
          if (quote) {
            const escaped = safeVal.replace(new RegExp(quote, 'g'), quote === '"' ? '”' : '’');
            out += `${assignPrefix}${quote}${escaped}${quote}`;
          } else if (/[\s"'[\]]/.test(safeVal)) {
            const escaped = safeVal.replace(/"/g, '”');
            out += `${assignPrefix}"${escaped}"`;
          } else {
            out += `${assignPrefix}${safeVal}`;
          }
          replacements++;
          i = valEnd;
          continue;
        }
      }
    }

    out += attrsStr.slice(keyStart, valEnd);
    i = valEnd;
  }

  return { attrs: out, replacements };
}

function processKsSpeakerTagsInFragment(
  fragment: string,
  translations?: Map<string, string>,
  glossary?: Record<string, string>,
  sortedGlossaryKeys?: string[],
  onEntry?: (text: string, category: EntryCategory, isSpeaker: boolean) => void,
): { patched: string; replacements: number } {
  if (!fragment || (!fragment.includes('[') && !/^\s*@/.test(fragment))) {
    return { patched: fragment, replacements: 0 };
  }

  // Case A: `@cmd attrs...` KAG3 command line
  const atMatch = /^(\s*@)([^\s=\r\n]+)([ \t]+[\s\S]*)$/.exec(fragment);
  if (atMatch) {
    const res = processSingleKsTagAttributes(
      atMatch[2],
      atMatch[3],
      translations,
      glossary,
      sortedGlossaryKeys,
      onEntry,
    );
    if (res.replacements > 0) {
      return { patched: `${atMatch[1]}${atMatch[2]}${res.attrs}`, replacements: res.replacements };
    }
    return { patched: fragment, replacements: 0 };
  }

  // Case B: One or more `[tag attrs...]` tags inside the fragment
  let out = '';
  let i = 0;
  let totalReplacements = 0;

  while (i < fragment.length) {
    if (fragment[i] === '[' && fragment[i + 1] !== '[') {
      // Scan until matching `]` respecting quotes
      let j = i + 1;
      let quote: '"' | "'" | null = null;
      let closedAt = -1;
      while (j < fragment.length) {
        const ch = fragment[j];
        if (quote) {
          if (ch === '\\' && j + 1 < fragment.length) {
            j += 2;
            continue;
          }
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === ']') {
          closedAt = j;
          break;
        }
        j++;
      }
      if (closedAt > i + 1) {
        const inner = fragment.slice(i + 1, closedAt);
        const tagMatch = /^(\s*)([^\s=\]]+)([ \t]+[\s\S]+)$/.exec(inner);
        if (tagMatch) {
          const res = processSingleKsTagAttributes(
            tagMatch[2],
            tagMatch[3],
            translations,
            glossary,
            sortedGlossaryKeys,
            onEntry,
          );
          if (res.replacements > 0) {
            out += `[${tagMatch[1]}${tagMatch[2]}${res.attrs}]`;
            totalReplacements += res.replacements;
            i = closedAt + 1;
            continue;
          }
        }
        out += fragment.slice(i, closedAt + 1);
        i = closedAt + 1;
        continue;
      }
    }
    out += fragment[i];
    i++;
  }

  return { patched: out, replacements: totalReplacements };
}

function processKsContent(
  content: string,
  translations?: Map<string, string>,
  onEntry?: (text: string, category: EntryCategory, isSpeaker: boolean) => void,
  glossary?: Record<string, string>,
): { patched: string; replacements: number } {
  const usesCrLf = content.includes('\r\n');
  const lines = content.split(/\r?\n/);
  const outLines: string[] = [];
  const hasGlossary = Boolean(glossary && Object.keys(glossary).length > 0);
  const sortedGlossaryKeys = hasGlossary
    ? Object.keys(glossary!).sort((a, b) => b.length - a.length)
    : [];
  let inCodeBlock = false;
  let inMultilineTag = false;
  let multilineQuote: '"' | "'" | null = null;
  let multilineLineCount = 0;
  let replacements = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    const low = trimmed.toLowerCase();

    if (/^(?:\[iscript\b|@iscript\b|\[html\b|@html\b)/.test(low)) {
      if (!/(?:\[endscript\b|@endscript\b|\[endhtml\b|@endhtml\b)/.test(low)) {
        inCodeBlock = true;
      }
      outLines.push(line);
      continue;
    }
    if (/^(?:\[endscript\b|@endscript\b|\[endhtml\b|@endhtml\b)/.test(low)) {
      inCodeBlock = false;
      outLines.push(line);
      continue;
    }
    if (inCodeBlock) {
      outLines.push(line);
      continue;
    }

    // Track continuation lines of multi-line KAG tags (e.g. `[position layer=message1\n left=80 top=200]`)
    if (inMultilineTag) {
      if (trimmed.startsWith('*') && multilineQuote === null) {
        inMultilineTag = false;
        multilineLineCount = 0;
      } else {
        const closed = scanMultilineKsTagClose(line, multilineQuote);
        if (!closed.closed) {
          multilineQuote = closed.endQuote;
          multilineLineCount++;
          if (multilineLineCount > 50) {
            inMultilineTag = false;
            multilineQuote = null;
            multilineLineCount = 0;
          }
          outLines.push(line);
          continue;
        }
        inMultilineTag = false;
        multilineQuote = null;
        multilineLineCount = 0;
        const head = line.slice(0, closed.closeIdx + 1);
        const rest = line.slice(closed.closeIdx + 1);
        const restParts = splitKsTextLine(rest);
        if (!restParts) {
          outLines.push(line);
          continue;
        }
        if (onEntry) {
          onEntry(restParts.core, classifyAdvText(restParts.core, 'dialogue'), false);
        }
        if (translations || hasGlossary) {
          let tr = translations?.get(restParts.core);
          if (tr && hasGlossary) {
            tr = enforceGlossaryOnDialogueSpeaker(restParts.core, tr, glossary, sortedGlossaryKeys);
          }
          if (tr && tr.trim() && tr !== restParts.core) {
            const safeTr = sanitizeKsTranslatedBrackets(tr.replace(/\r?\n/g, '[r]'), restParts.core);
            outLines.push(`${head}${restParts.prefix}${safeTr}${restParts.suffix}`);
            replacements++;
            continue;
          }
        }
        outLines.push(line);
        continue;
      }
    }

    // Choice button: [glink ... text="..."] or @glink ... text="..."
    const gm = KS_GLINK_RE.exec(line);
    if (gm) {
      const tm = KS_GLINK_TEXT_ATTR_RE.exec(gm[2]);
      const rawChoice = tm?.[3]?.trim() ?? '';
      if (
        tm &&
        rawChoice &&
        !rawChoice.startsWith('&') &&
        !rawChoice.startsWith('%') &&
        !looksLikeKsOrTjsCodeFragment(rawChoice) &&
        isReasonableAdvText(tm[3])
      ) {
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

    // Detect start of an unclosed multi-line KAG tag (e.g. `[position layer=message1\n frame="me_sel.bmp"...]`)
    if (trimmed.startsWith('[') && !trimmed.startsWith('[[')) {
      const checkBody = trimmed.endsWith('\\') && !trimmed.endsWith('\\\\') ? trimmed.slice(0, -1) : trimmed;
      const lineToks = tokenizeKsLineSegments(checkBody);
      const lastTok = lineToks[lineToks.length - 1];
      const hasHumanBefore = lineToks.some(
        (t) => t.type === 'text' && HAS_JAPANESE_CHAR.test(t.raw),
      );
      if (lastTok && lastTok.type === 'unclosed_ascii_tag' && !hasHumanBefore) {
        inMultilineTag = true;
        multilineQuote = lastTok.endQuote ?? null;
        multilineLineCount = 1;
        outLines.push(line);
        continue;
      }
    }

    const parts = splitKsTextLine(line);
    if (!parts) {
      // Inspect standalone KAG speaker macro lines (`@nm t="ナオミ"`, `[name text="秋山凛子"]`, `[chara_new name="arisa" jname="アリサ"]`, `[v storage="v01.ogg" name="ナオミ"]`)
      if (!trimmed.startsWith(';') && !trimmed.startsWith('//') && !trimmed.startsWith('*')) {
        const tagRes = processKsSpeakerTagsInFragment(
          line,
          translations,
          glossary,
          sortedGlossaryKeys,
          onEntry,
        );
        if (tagRes.replacements > 0) {
          outLines.push(tagRes.patched);
          replacements += tagRes.replacements;
          continue;
        }
      }
      outLines.push(line);
      continue;
    }

    // Also inspect inline KAG speaker tags inside `parts.prefix` (e.g. `[nm t="ナオミ"]「おはよう」[p]`)
    let effectivePrefix = parts.prefix;
    let prefixReplacements = 0;
    if (effectivePrefix && effectivePrefix.includes('[')) {
      const pfxRes = processKsSpeakerTagsInFragment(
        effectivePrefix,
        translations,
        glossary,
        sortedGlossaryKeys,
        onEntry,
      );
      if (pfxRes.replacements > 0) {
        effectivePrefix = pfxRes.patched;
        prefixReplacements = pfxRes.replacements;
      }
    }

    const isSpeaker =
      parts.prefix.endsWith('#') ||
      SPEAKER_OUTER_BRACKET_RE.test(parts.core) ||
      Boolean(hasGlossary && glossary![parts.core.trim()]);
    const isChoiceLink = /\[link\b/i.test(parts.prefix);
    if (onEntry) {
      onEntry(
        parts.core,
        classifyAdvText(parts.core, isSpeaker || isChoiceLink ? 'ui' : 'dialogue'),
        isSpeaker,
      );
    }

    let coreOut = parts.core;
    let coreReplaced = false;

    if (translations || hasGlossary) {
      let tr: string | null | undefined = isSpeaker
        ? resolveKsSpeakerTranslation(parts.core, translations, glossary, sortedGlossaryKeys)
        : translations?.get(parts.core);

      if (!isSpeaker && tr && hasGlossary) {
        tr = enforceGlossaryOnDialogueSpeaker(parts.core, tr, glossary, sortedGlossaryKeys);
      }

      if (tr && tr.trim() && tr !== parts.core) {
        let safeTr = sanitizeKsTranslatedBrackets(tr.replace(/\r?\n/g, '[r]'), parts.core);
        // Guard column-0 KiriKiri/TyranoScript directives (comment/label/command/speaker) on plain dialogue lines
        if (!effectivePrefix && /^[;*@#]/.test(safeTr)) {
          safeTr = `\u3000${safeTr}`;
        }
        coreOut = safeTr;
        coreReplaced = true;
      }
    }

    if (prefixReplacements > 0 || coreReplaced) {
      outLines.push(`${effectivePrefix}${coreOut}${parts.suffix}`);
      replacements += prefixReplacements + (coreReplaced ? 1 : 0);
      continue;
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
// Artemis (.ast) Lua Table Parser & Patcher (Full Speaker + Multi-Segment + Strict Glossary)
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
  'voice',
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
  'ex',
  'excall',
  'sync',
  'loop',
  'vol',
  'pan',
  'x',
  'y',
  'z',
  'ax',
  'ay',
  'mx',
  'my',
  'zoom',
  'alpha',
  'cond',
  'exp',
  'eval',
  'key',
  'size',
  'color',
  'style',
  'align',
  'type',
  'ver',
  'astver',
  'astname',
  'chara',
  'character',
  'pose',
  'dress',
  'cloth',
  'clothes',
  'body',
  'head',
  'hair',
  'eye',
  'mouth',
  'brow',
  'cheek',
  'effect',
  'anim',
  'part',
  'parts',
  'group',
  'layer',
  'scene',
  'script',
  'scenario',
  'ev',
  'cg',
]);

const AST_INLINE_TAG_NAMES = new Set([
  'rt2',
  'rt',
  'r',
  'n',
  'w',
  'wt',
  'p',
  'l',
  'cm',
  'er',
  'ruby',
  '/ruby',
  'endruby',
  'txruby',
  'txkey',
  'excall',
  'ex',
  'vo',
  'voice',
  'se',
  'bgm',
  'bg',
  'fg',
  'cg',
  'ev',
  'evset',
  'cgset',
  'sceneset',
  'movieset',
  'bgmset',
  'movie',
  'quake',
  'flash',
  'fade',
  'wait',
  'font',
  '/font',
  'color',
  '/color',
  'size',
  '/size',
  'speed',
  'indent',
  'del',
  'line',
  'savetitle',
  'select',
  'goto',
  'jump',
  'call',
  'return',
  'eval',
  'if',
  'else',
  'endif',
]);

const AST_TEXT_SECTION_NAMES = new Set(['ja', 'text', 'jp', 'zh', 'en', 'select', 'name', 'savetitle']);
const AST_NON_TEXT_SUBSECTIONS = new Set([
  'vo',
  'voice',
  'se',
  'bgm',
  'bg',
  'fg',
  'fga',
  'cg',
  'ev',
  'movie',
  'ex',
  'excall',
  'sync',
  'crc',
  'label',
  'link',
  'cond',
  'eval',
  'flag',
  'var',
  'lua',
  'script',
]);
const AST_KV_STR_RE = /^(\s*(?:([A-Za-z0-9_]+)\s*=\s*)?\{?\s*)(["'])((?:\\.|(?!\3).)+)\3(.*)$/;
const AST_INLINE_NAME_TABLE_RE =
  /^(\s*(?:name\s*=\s*)?\{\s*(?:["']name["']\s*,\s*)?)(["'])((?:\\.|(?!\2).)+)\2(?:\s*,\s*(["'])((?:\\.|(?!\4).)+)\4)?(\s*,?\s*\}\s*,?\s*(?:--.*)?)$/;

interface LuaStringToken {
  start: number;
  end: number;
  quote: '"' | "'";
  raw: string;
  value: string;
  keyName: string;
  braceDepth: number;
  isFirstInBrace: boolean;
  enclosingTagName: string;
}

function scanLuaLineStrings(line: string): LuaStringToken[] {
  const tokens: LuaStringToken[] = [];
  const braceFirstTag: Array<string | null> = [];
  let i = 0;

  while (i < line.length) {
    const ch = line[i];
    // Lua single-line comment `--`
    if (ch === '-' && line[i + 1] === '-') break;
    if (ch === '{') {
      braceFirstTag.push(null);
      i++;
      continue;
    }
    if (ch === '}') {
      if (braceFirstTag.length > 0) braceFirstTag.pop();
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\' && j + 1 < line.length) {
          j += 2;
          continue;
        }
        if (line[j] === quote) break;
        j++;
      }
      if (j >= line.length) break; // unclosed string on this line
      const raw = line.slice(start + 1, j);
      const value = unescapeRenpyLiteral(raw, quote);

      // Inspect preceding text before `start` to determine `key = "..."` or `{ "..."`
      const before = line.slice(0, start);
      const kvMatch = /(?:^|[{,;\s])([A-Za-z0-9_]+)\s*=\s*$/.exec(before);
      const keyName = kvMatch ? kvMatch[1].toLowerCase() : '';
      const isFirstInBrace = /\{\s*$/.test(before);
      const braceDepth = braceFirstTag.length;

      let enclosingTagName = '';
      if (braceDepth > 0) {
        if (isFirstInBrace && !keyName) {
          braceFirstTag[braceDepth - 1] = value.toLowerCase();
          enclosingTagName = value.toLowerCase();
        } else {
          enclosingTagName = braceFirstTag[braceDepth - 1] || '';
        }
      }

      tokens.push({
        start,
        end: j + 1,
        quote,
        raw,
        value,
        keyName,
        braceDepth,
        isFirstInBrace,
        enclosingTagName,
      });

      i = j + 1;
      continue;
    }
    i++;
  }

  return tokens;
}

function countLuaLineBracesOutsideStrings(line: string): number {
  let delta = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '-' && line[i + 1] === '-') break;
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{') {
      delta++;
    } else if (ch === '}') {
      delta--;
    }
  }
  return delta;
}

export function processArtemisContent(
  content: string,
  translations?: Map<string, string>,
  onEntry?: (text: string, category: EntryCategory, isSpeaker: boolean) => void,
  glossary?: Record<string, string>,
): { patched: string; replacements: number } {
  const usesCrLf = content.includes('\r\n');
  const lines = content.split(/\r?\n/);
  const outLines: string[] = [];
  let replacements = 0;

  const hasGlossary = Boolean(glossary && Object.keys(glossary).length > 0);
  const sortedGlossaryKeys = hasGlossary
    ? Object.keys(glossary!).sort((a, b) => b.length - a.length)
    : [];

  // Track active named section + its brace depth so nested blocks pop cleanly
  const sectionStack: Array<{ name: string; depth: number }> = [];
  let braceDepth = 0;

  const getActiveSection = (): string => {
    for (let idx = sectionStack.length - 1; idx >= 0; idx--) {
      const nm = sectionStack[idx].name;
      if (AST_NON_TEXT_SUBSECTIONS.has(nm)) return nm;
      if (AST_TEXT_SECTION_NAMES.has(nm)) return nm;
    }
    return sectionStack.length > 0 ? sectionStack[sectionStack.length - 1].name : '';
  };

  for (const line of lines) {
    const trimmed = line.trim();
    const secMatch = /^([A-Za-z0-9_]+)\s*=\s*\{/.exec(trimmed);
    const lineBraceDelta = countLuaLineBracesOutsideStrings(line);
    if (secMatch && lineBraceDelta > 0) {
      sectionStack.push({ name: secMatch[1].toLowerCase(), depth: braceDepth });
    }

    const currentSection = secMatch ? secMatch[1].toLowerCase() : getActiveSection();

    if (!trimmed || trimmed.startsWith('--')) {
      outLines.push(line);
      braceDepth = Math.max(0, braceDepth + lineBraceDelta);
      while (sectionStack.length > 0 && braceDepth <= sectionStack[sectionStack.length - 1].depth) {
        sectionStack.pop();
      }
      continue;
    }

    // 1. Dedicated Artemis speaker table lines:
    //    `name = { "エリザ", "表示名" },` | `name = { "エリザ" },` | `{"name", "エリザ"},`
    const isNameTableLine =
      /^(?:name\s*=\s*\{|\{\s*["']name["']\s*,)/i.test(trimmed) && AST_INLINE_NAME_TABLE_RE.test(line);
    if (isNameTableLine) {
      const nmMatch = AST_INLINE_NAME_TABLE_RE.exec(line);
      if (nmMatch) {
        const prefix = nmMatch[1];
        const q1 = nmMatch[2];
        const raw1 = nmMatch[3];
        const q2 = nmMatch[4];
        const raw2 = nmMatch[5];
        const suffix = nmMatch[6];
        const val1 = unescapeRenpyLiteral(raw1, q1);
        const val2 = raw2 !== undefined && q2 ? unescapeRenpyLiteral(raw2, q2) : null;
        const displayOrig = val2 !== null ? val2 : val1;

        if (isReasonableAdvText(displayOrig)) {
          if (onEntry) {
            onEntry(displayOrig, classifyAdvText(displayOrig, 'ui'), true);
          }
          if (translations || hasGlossary) {
            const resolved = resolveKsSpeakerTranslation(
              displayOrig,
              translations,
              glossary,
              sortedGlossaryKeys,
            );
            if (resolved && resolved.trim() && resolved !== displayOrig) {
              const trEsc = escapeRenpyLiteral(resolved.trim(), q2 || q1);
              if (val2 !== null && q2) {
                // Keep element 1 (internal character/voice ID) intact; translate element 2 (display name)
                outLines.push(`${prefix}${q1}${raw1}${q1}, ${q2}${trEsc}${q2}${suffix}`);
              } else if (/^name\s*=\s*\{/i.test(trimmed)) {
                // Single-element `name = { "エリザ" }` -> `name = { "エリザ", "伊莉莎" }`
                // Preserves name[1] for Artemis voice/chara lookup while displaying name[2] in namebox!
                outLines.push(`${prefix}${q1}${raw1}${q1}, ${q1}${trEsc}${q1}${suffix}`);
              } else {
                // `{"name", "エリザ"}` -> `{"name", "エリザ", "伊莉莎"}`
                outLines.push(`${prefix}${q1}${raw1}${q1}, ${q1}${trEsc}${q1}${suffix}`);
              }
              replacements++;
              braceDepth = Math.max(0, braceDepth + lineBraceDelta);
              while (sectionStack.length > 0 && braceDepth <= sectionStack[sectionStack.length - 1].depth) {
                sectionStack.pop();
              }
              continue;
            }
          }
        }
        outLines.push(line);
        braceDepth = Math.max(0, braceDepth + lineBraceDelta);
        while (sectionStack.length > 0 && braceDepth <= sectionStack[sectionStack.length - 1].depth) {
          sectionStack.pop();
        }
        continue;
      }
    }

    // 2. Multi-segment Lua string scan (handles both multi-line & single-line `ja = { { "「台詞」", {"rt2"} } }`,
    //    `select = { "選項A", "選項B" }`, `savetitle = "..."`, `name = "..."`, etc.)
    const tokens = scanLuaLineStrings(line);
    if (tokens.length > 0) {
      const isNameSection = currentSection === 'name';
      const isSelectSection = currentSection === 'select';
      const isTextSection =
        currentSection === 'ja' ||
        currentSection === 'text' ||
        currentSection === 'jp' ||
        currentSection === 'savetitle' ||
        isNameSection ||
        isSelectSection;

      let rebuilt = '';
      let lastIdx = 0;
      let lineChanged = false;

      for (const tok of tokens) {
        if (AST_ASSET_KEYS.has(tok.keyName)) continue;

        // Skip inline engine tag name markers like `{"rt2"}`, `{"ruby", text="..."}`, `{"vo", file="..."}`
        if (tok.isFirstInBrace && AST_INLINE_TAG_NAMES.has(tok.value.toLowerCase())) continue;
        // Skip all attributes inside non-text inline tags (e.g. `{"vo", file="v001"}`, `{"ruby", text="ふりがな"}`)
        if (tok.enclosingTagName && AST_INLINE_TAG_NAMES.has(tok.enclosingTagName)) {
          // Only allow `"text"` inside `savetitle` / `select` if ever tagged, never ruby furigana or audio tags
          if (tok.enclosingTagName !== 'savetitle' && tok.enclosingTagName !== 'select') {
            continue;
          }
        }
        // Skip standalone tag lines like `{"rt2"},` or `{"w"},`
        if (tok.isFirstInBrace && /^[a-z0-9_/:.-]+$/i.test(tok.value) && !HAS_JAPANESE_CHAR.test(tok.value)) {
          continue;
        }

        const isNameKeyAllowed =
          tok.keyName === 'name' &&
          (isTextSection || !tok.enclosingTagName || tok.enclosingTagName === 'name');
        const isSpeaker = isNameKeyAllowed || isNameSection;
        const isChoice = isSelectSection || tok.keyName === 'select';
        const isSaveTitle = tok.keyName === 'savetitle' || currentSection === 'savetitle';
        const explicitlyText =
          isTextSection ||
          tok.keyName === 'ja' ||
          tok.keyName === 'text' ||
          isNameKeyAllowed ||
          tok.keyName === 'savetitle';

        if (!explicitlyText) continue;
        if (!isReasonableAdvText(tok.value)) continue;

        if (onEntry) {
          onEntry(
            tok.value,
            classifyAdvText(tok.value, isSpeaker || isChoice || isSaveTitle ? 'ui' : 'dialogue'),
            isSpeaker,
          );
        }

        let tr: string | null = null;
        if (isSpeaker && (translations || hasGlossary)) {
          tr = resolveKsSpeakerTranslation(tok.value, translations, glossary, sortedGlossaryKeys);
        } else if (translations) {
          const direct = translations.get(tok.value);
          if (direct && direct.trim() && direct !== tok.value) {
            tr = enforceGlossaryOnDialogueSpeaker(tok.value, direct, glossary, sortedGlossaryKeys);
          }
        }

        if (tr && tr.trim() && tr !== tok.value) {
          rebuilt += line.slice(lastIdx, tok.start);
          rebuilt += `${tok.quote}${escapeRenpyLiteral(tr, tok.quote)}${tok.quote}`;
          lastIdx = tok.end;
          lineChanged = true;
          replacements++;
        }
      }

      if (lineChanged) {
        rebuilt += line.slice(lastIdx);
        outLines.push(rebuilt);
        braceDepth = Math.max(0, braceDepth + lineBraceDelta);
        while (sectionStack.length > 0 && braceDepth <= sectionStack[sectionStack.length - 1].depth) {
          sectionStack.pop();
        }
        continue;
      }
    } else {
      // Fallback single-string regex for any exotic formatting
      const m = AST_KV_STR_RE.exec(line);
      if (m) {
        const lead = m[1];
        const key = (m[2] || '').toLowerCase();
        const quote = m[3];
        const rawVal = m[4];
        const tail = m[5];

        if (!AST_ASSET_KEYS.has(key) && !/^\{[^}]*\}$/.test(trimmed)) {
          const val = unescapeRenpyLiteral(rawVal, quote);
          const isSpeaker = key === 'name' || currentSection === 'name';
          const isChoice = currentSection === 'select';
          const explicitlyText =
            key === 'ja' ||
            key === 'text' ||
            key === 'name' ||
            key === 'savetitle' ||
            currentSection === 'ja' ||
            currentSection === 'text' ||
            currentSection === 'name' ||
            currentSection === 'select' ||
            currentSection === 'savetitle';

          if (explicitlyText && isReasonableAdvText(val)) {
            if (onEntry) {
              onEntry(val, classifyAdvText(val, isSpeaker || isChoice ? 'ui' : 'dialogue'), isSpeaker);
            }
            const tr = isSpeaker
              ? resolveKsSpeakerTranslation(val, translations, glossary, sortedGlossaryKeys)
              : translations?.get(val)
                ? enforceGlossaryOnDialogueSpeaker(val, translations.get(val)!, glossary, sortedGlossaryKeys)
                : null;
            if (tr && tr.trim() && tr !== val) {
              outLines.push(`${lead}${quote}${escapeRenpyLiteral(tr, quote)}${quote}${tail}`);
              replacements++;
              braceDepth = Math.max(0, braceDepth + lineBraceDelta);
              while (sectionStack.length > 0 && braceDepth <= sectionStack[sectionStack.length - 1].depth) {
                sectionStack.pop();
              }
              continue;
            }
          }
        }
      }
    }

    outLines.push(line);
    braceDepth = Math.max(0, braceDepth + lineBraceDelta);
    while (sectionStack.length > 0 && braceDepth <= sectionStack[sectionStack.length - 1].depth) {
      sectionStack.pop();
    }
  }

  return {
    patched: outLines.join(usesCrLf ? '\r\n' : '\n'),
    replacements,
  };
}

// ---------------------------------------------------------------------------
// Artemis Engine Multi-Format Script Detection (.ast / .asb / .iet / .txt / .art / .scr)
// ---------------------------------------------------------------------------

export type ArtemisScriptFormat = 'ast' | 'asb' | 'txt';

const ARTEMIS_BINARY_ASSET_EXT_RE =
  /\.(?:png|jpe?g|bmp|webp|tga|gif|ipt|ico|ogg|wav|mp3|opus|flac|m4a|mp4|mpe?g|wmv|avi|ogv|flv|mkv|ttf|otf|ttc|woff2?|dat|sav|dll|exe|so|dylib|pfs|zip|7z|rar|pdf|css|js|html?|xml|svg|psd)$/i;

const ARTEMIS_NON_SCRIPT_TXT_BASE_RE =
  /^(?:readme|read_me|license|licence|copying|credits?|staff|history|changelog|manual|guide|howto|version|filelist|list|config|setting|settings|system|font|fonts|macro|macros|init|startup|log|debug|error|note|notes|todo|build)\b/i;

const ARTEMIS_SCRIPT_DIR_RE =
  /(?:^|\/)(?:script|scripts|scenario|scenarios|scn|story|event|events|text|texts|adv|chapter|chapters)\//i;

function classifyArtemisPfsCandidate(
  entryName: string,
  entrySize: number,
): { needsContentCheck: boolean } | null {
  if (entrySize < 9 || entrySize > 16 * 1024 * 1024) return null;
  if (ARTEMIS_BINARY_ASSET_EXT_RE.test(entryName)) return null;
  const lower = entryName.toLowerCase();
  const ext = path.posix.extname(lower);
  const base = path.posix.basename(lower, ext);

  if (ext === '.ast' || ext === '.asb') {
    return { needsContentCheck: false };
  }
  if (ext === '.art' || ext === '.scr' || ext === '.scn' || ext === '.ks') {
    return { needsContentCheck: false };
  }
  if (ext === '.iet') {
    return { needsContentCheck: true };
  }
  if (ext === '.txt') {
    if (/(?:^|\/)system\//i.test(lower)) return null;
    if (ARTEMIS_NON_SCRIPT_TXT_BASE_RE.test(base) && !ARTEMIS_SCRIPT_DIR_RE.test(lower)) {
      return null;
    }
    return { needsContentCheck: true };
  }
  if (ext === '.lua') {
    // Only check `.lua` inside script/scenario folders (NEVER engine `system/*.lua`)
    if (!ARTEMIS_SCRIPT_DIR_RE.test(lower) || /(?:^|\/)system\//i.test(lower)) return null;
    return { needsContentCheck: true };
  }
  return null;
}

function isArtemisLooseScriptCandidate(relPosix: string, fileName: string, fullPath: string): boolean {
  const lower = fileName.toLowerCase();
  if (/\.ast$|\.asb$|\.art$/i.test(lower)) return true;
  if (/\.iet$/i.test(lower)) {
    try {
      const fd = fs.openSync(fullPath, 'r');
      const hdr = Buffer.alloc(5);
      const n = fs.readSync(fd, hdr, 0, 5, 0);
      fs.closeSync(fd);
      return n === 5 && isArtemisAsbBuffer(Buffer.concat([hdr, Buffer.alloc(4)]));
    } catch {
      return false;
    }
  }
  if (/\.txt$|\.scr$/i.test(lower) && ARTEMIS_SCRIPT_DIR_RE.test(relPosix)) {
    const base = path.basename(lower, path.extname(lower));
    if (ARTEMIS_NON_SCRIPT_TXT_BASE_RE.test(base)) return false;
    try {
      const st = fs.statSync(fullPath);
      if (st.size < 16 || st.size > 16 * 1024 * 1024) return false;
      const buf = fs.readFileSync(fullPath);
      return detectArtemisBufferFormat(relPosix, buf) !== null;
    } catch {
      return false;
    }
  }
  return false;
}

export function detectArtemisBufferFormat(
  filePath: string,
  buf: Buffer,
  allowMagicFallback = false,
): ArtemisScriptFormat | null {
  if (buf.length < 9) return null;
  // 1. Binary Artemis ASB (`ASB\0\0`) — always detected by exact magic regardless of extension
  if (isArtemisAsbBuffer(buf)) return 'asb';

  const ext = path.extname(filePath).toLowerCase();
  // `.iet` files that are NOT `ASB\0\0` are typically non-script layout/image tables
  if (ext === '.iet') return null;

  const decoded = decodeScriptBuffer(buf);
  if (looksLikeBinaryOrGarbledText(decoded.text)) return null;
  const sample = decoded.text.slice(0, 8192);

  // 2. Artemis `.ast` Lua-table script (`astver =` or `ast = {`)
  if (/(?:^|\n)\s*astver\s*=|(?:^|\n)\s*ast\s*=\s*\{/i.test(sample)) {
    return 'ast';
  }
  if (ext === '.ast') {
    return 'ast';
  }
  if (ext === '.lua') {
    // Only treat `.lua` as script when it literally declares `astver` / `ast = {`
    return null;
  }

  // 3. Artemis plain-text script (`.art`, `.scr`, `.scn`, `.ks`, `.txt`)
  if (ext === '.art' || ext === '.scr' || ext === '.scn' || ext === '.ks' || ext === '.txt') {
    const looksLikeArtemisTxt =
      /(?:^|\n)\s*\[(?:name|sel_text|select|text|msgon|print|savetitle|bg|fg|bgm|vo|se|rt|r|p|cm|er)\b/im.test(sample) ||
      /(?:^|\n)\s*#[^\s#]{1,20}\s*(?:\n|$)/m.test(sample) ||
      (/[「『]/.test(sample) && HAS_JAPANESE_CHAR.test(sample));
    if (looksLikeArtemisTxt) return 'txt';
    if (ext === '.art' || ext === '.scr') return 'txt';
    return null;
  }

  if (allowMagicFallback) {
    if (
      /(?:^|\n)\s*\[(?:name|sel_text|select|msgon|print|savetitle)\b/im.test(sample) &&
      HAS_JAPANESE_CHAR.test(sample)
    ) {
      return 'txt';
    }
  }
  return null;
}

const ARTEMIS_TXT_HASH_NON_SPEAKER_RE =
  /^(?:BGM|SE|FG|FGA|BG|CG|EV|MOVIE|WAIT|FADE|QUAKE|FLASH|VOICE|VO|SYS|SYSTEM|VAR|FLAG|IF|ELSE|ENDIF|GOTO|CALL|JUMP|RETURN|END|LABEL|SCRIPT|SCENE|CHAPTER|服装)$/i;

const ARTEMIS_TXT_TAG_LINE_RE =
  /^(\s*)\[([A-Za-z0-9_/-]+)((?:\s+[^\]]*)?)\](\s*(?:(?:\/\/|;).*)?)$/;

/**
 * Extracts or patches Artemis plain-text scripts (`.art`, `.txt`, `.scr`, `.scn`, `.ks`),
 * covering VNTextPatch (`[name ...]` / `[sel_text text="..."]`), msg-tool `artemis-txt`
 * (`#Speaker` + dialogue), and Panmimisoft tag scripts with strict glossary enforcement.
 */
export function processArtemisTxtContent(
  content: string,
  translations?: Map<string, string>,
  onEntry?: (text: string, category: EntryCategory, isSpeaker: boolean) => void,
  glossary?: Record<string, string>,
): { patched: string; replacements: number } {
  const usesCrLf = content.includes('\r\n');
  const lines = content.split(/\r?\n/);
  const outLines: string[] = [];
  let replacements = 0;

  const hasGlossary = Boolean(glossary && Object.keys(glossary).length > 0);
  const sortedGlossaryKeys = hasGlossary
    ? Object.keys(glossary!).sort((a, b) => b.length - a.length)
    : [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith(';') || trimmed.startsWith('*')) {
      outLines.push(line);
      continue;
    }

    // 1. `#Speaker` lines (msg-tool `artemis-txt` format)
    if (trimmed.startsWith('#')) {
      const hashMatch = /^(\s*#\s*)(\S+)([\s\S]*)$/.exec(line);
      if (hashMatch) {
        const prefix = hashMatch[1];
        const token = hashMatch[2];
        const rest = hashMatch[3];
        if (!ARTEMIS_TXT_HASH_NON_SPEAKER_RE.test(token) && isReasonableAdvText(token)) {
          if (onEntry) onEntry(token, classifyAdvText(token, 'ui'), true);
          if (translations || hasGlossary) {
            const resolved = resolveKsSpeakerTranslation(token, translations, glossary, sortedGlossaryKeys);
            if (resolved && resolved.trim() && resolved !== token) {
              outLines.push(`${prefix}${resolved.trim()}${rest}`);
              replacements++;
              continue;
            }
          }
        }
      }
      outLines.push(line);
      continue;
    }

    // 2. Standalone `[tag ...]` lines (`[name エリザ]`, `[sel_text text="..."]`, `[savetitle text="..."]`)
    const tagMatch = ARTEMIS_TXT_TAG_LINE_RE.exec(line);
    if (tagMatch) {
      const lead = tagMatch[1];
      const cmdName = tagMatch[2];
      const cmdLower = cmdName.toLowerCase();
      const rawAttrs = tagMatch[3] || '';
      const tail = tagMatch[4] || '';

      if (cmdLower === 'name') {
        // `[name text="エリザ"]` or `[name エリザ]` or `[name エリザ 表示名]`
        const quotedAttrRe = /\b(text|disp|name)\s*=\s*(["'])((?:\\.|(?!\2).)+)\2/i;
        const qa = quotedAttrRe.exec(rawAttrs);
        if (qa) {
          const val = unescapeRenpyLiteral(qa[3], qa[2]);
          if (isReasonableAdvText(val)) {
            if (onEntry) onEntry(val, classifyAdvText(val, 'ui'), true);
            if (translations || hasGlossary) {
              const resolved = resolveKsSpeakerTranslation(val, translations, glossary, sortedGlossaryKeys);
              if (resolved && resolved.trim() && resolved !== val) {
                const esc = escapeRenpyLiteral(resolved.trim(), qa[2]);
                const patchedAttrs =
                  rawAttrs.slice(0, qa.index) +
                  `${qa[1]}=${qa[2]}${esc}${qa[2]}` +
                  rawAttrs.slice(qa.index + qa[0].length);
                outLines.push(`${lead}[${cmdName}${patchedAttrs}]${tail}`);
                replacements++;
                continue;
              }
            }
          }
        } else {
          // Positional tokens: `[name エリザ]` or `[name エリザ 表示名]` or `[name "エリザ"]`
          const posTokens: Array<{ start: number; end: number; quote: string; val: string }> = [];
          const tokRe = /(?:"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|([^\s\]=]+))/g;
          let tm: RegExpExecArray | null;
          while ((tm = tokRe.exec(rawAttrs)) !== null) {
            // Skip `key=val` attributes
            const after = rawAttrs.slice(tm.index + tm[0].length);
            if (/^\s*=/.test(after)) continue;
            const quote = tm[1] !== undefined ? '"' : tm[2] !== undefined ? "'" : '';
            const val = tm[1] ?? tm[2] ?? tm[3] ?? '';
            posTokens.push({ start: tm.index, end: tm.index + tm[0].length, quote, val });
          }
          if (posTokens.length > 0) {
            const targetTok = posTokens[posTokens.length - 1];
            if (isReasonableAdvText(targetTok.val)) {
              if (onEntry) onEntry(targetTok.val, classifyAdvText(targetTok.val, 'ui'), true);
              if (translations || hasGlossary) {
                const resolved = resolveKsSpeakerTranslation(
                  targetTok.val,
                  translations,
                  glossary,
                  sortedGlossaryKeys,
                );
                if (resolved && resolved.trim() && resolved !== targetTok.val) {
                  const cleanTr = resolved.trim();
                  const formatted =
                    targetTok.quote || /\s/.test(cleanTr)
                      ? `"${escapeRenpyLiteral(cleanTr, '"')}"`
                      : cleanTr;
                  const patchedAttrs =
                    posTokens.length === 1
                      ? `${rawAttrs.slice(0, targetTok.end)} ${formatted}${rawAttrs.slice(targetTok.end)}`
                      : `${rawAttrs.slice(0, targetTok.start)}${formatted}${rawAttrs.slice(targetTok.end)}`;
                  outLines.push(`${lead}[${cmdName}${patchedAttrs}]${tail}`);
                  replacements++;
                  continue;
                }
              }
            }
          }
        }
        outLines.push(line);
        continue;
      }

      if (cmdLower === 'sel_text' || cmdLower === 'select' || cmdLower === 'savetitle' || cmdLower === 'title') {
        const textAttrRe = /\b(text|title)\s*=\s*(?:(["'])((?:\\.|(?!\2).)+)\2|([^\s\]]+))/i;
        const ta = textAttrRe.exec(rawAttrs);
        if (ta) {
          const quote = ta[2] || '';
          const val = quote ? unescapeRenpyLiteral(ta[3], quote) : ta[4];
          if (isReasonableAdvText(val)) {
            if (onEntry) onEntry(val, classifyAdvText(val, 'ui'), false);
            if (translations) {
              const direct = translations.get(val);
              if (direct && direct.trim() && direct !== val) {
                const tr = enforceGlossaryOnDialogueSpeaker(val, direct.trim(), glossary, sortedGlossaryKeys);
                const outQ = quote || (/\s/.test(tr) ? '"' : '');
                const formatted = outQ ? `${outQ}${escapeRenpyLiteral(tr, outQ)}${outQ}` : tr;
                const patchedAttrs =
                  rawAttrs.slice(0, ta.index) +
                  `${ta[1]}=${formatted}` +
                  rawAttrs.slice(ta.index + ta[0].length);
                outLines.push(`${lead}[${cmdName}${patchedAttrs}]${tail}`);
                replacements++;
                continue;
              }
            }
          }
        }
      }

      outLines.push(line);
      continue;
    }

    // 3. Plain dialogue / narration text line (strip trailing comment only for non-dialogue)
    const leadWs = /^(\s*)/.exec(line)?.[1] ?? '';
    const trailWs = /(\s*)$/.exec(line)?.[1] ?? '';
    const core = trimmed;
    if (isReasonableAdvText(core) && (HAS_JAPANESE_CHAR.test(core) || /^[「『（]/.test(core))) {
      if (onEntry) onEntry(core, classifyAdvText(core, 'dialogue'), false);
      if (translations) {
        const direct = translations.get(core);
        if (direct && direct.trim() && direct !== core) {
          const tr = enforceGlossaryOnDialogueSpeaker(core, direct.trim(), glossary, sortedGlossaryKeys);
          outLines.push(`${leadWs}${tr}${trailWs}`);
          replacements++;
          continue;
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

export interface AdvCollectedScript {
  kind: 'loose' | 'xp3' | 'pfs';
  filePath: string;
  xp3Path?: string;
  xp3Entry?: Xp3Entry;
  pfsPath?: string;
  pfsEntry?: PfsEntry;
  pfsXorKey?: Buffer | null;
  artemisFormat?: ArtemisScriptFormat;
  buf: Buffer;
}

export function collectAdvScripts(info: AdvInspection): AdvCollectedScript[] {
  const root = info.rootDir;
  const items: AdvCollectedScript[] = [];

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

  if (info.engine === 'Artemis' && info.pfsFiles && info.pfsFiles.length > 0) {
    // Loose files override PFS in Artemis; avoid duplicate extraction of shadowed script files
    const looseRelLowerSet = new Set(
      info.looseScriptFiles.map((fp) => path.relative(root, fp).replace(/\\/g, '/').toLowerCase()),
    );
    const { merged } = buildMergedArtemisPfsMap(info.pfsFiles);
    const sortedKeys = Array.from(merged.keys()).sort();
    let pfsFoundCount = 0;

    for (const key of sortedKeys) {
      const hit = merged.get(key)!;
      if (looseRelLowerSet.has(key)) continue;
      const cls = classifyArtemisPfsCandidate(hit.entry.name, hit.entry.size);
      if (!cls) continue;
      const bytes = extractPfsEntryBytes(hit.archivePath, hit.entry, hit.xorKey);
      if (!bytes) continue;
      const fmt = detectArtemisBufferFormat(hit.entry.name, bytes);
      if (!fmt) continue;
      pfsFoundCount++;
      items.push({
        kind: 'pfs',
        filePath: hit.entry.name,
        pfsPath: hit.archivePath,
        pfsEntry: hit.entry,
        pfsXorKey: hit.xorKey,
        artemisFormat: fmt,
        buf: bytes,
      });
    }

    // Fallback: extensionless or custom-extension scripts inside script/ or scenario/
    if (pfsFoundCount === 0) {
      for (const key of sortedKeys) {
        const hit = merged.get(key)!;
        if (looseRelLowerSet.has(key)) continue;
        if (hit.entry.size < 16 || hit.entry.size > 8 * 1024 * 1024) continue;
        if (!ARTEMIS_SCRIPT_DIR_RE.test(hit.entry.name) || ARTEMIS_BINARY_ASSET_EXT_RE.test(hit.entry.name)) {
          continue;
        }
        const bytes = extractPfsEntryBytes(hit.archivePath, hit.entry, hit.xorKey);
        if (!bytes) continue;
        const fmt = detectArtemisBufferFormat(hit.entry.name, bytes, true);
        if (!fmt) continue;
        items.push({
          kind: 'pfs',
          filePath: hit.entry.name,
          pfsPath: hit.archivePath,
          pfsEntry: hit.entry,
          pfsXorKey: hit.xorKey,
          artemisFormat: fmt,
          buf: bytes,
        });
      }
    }
  }

  for (const fp of info.looseScriptFiles) {
    try {
      const buf = readOriginalLooseBuffer(root, fp);
      const artemisFormat =
        info.engine === 'Artemis'
          ? (detectArtemisBufferFormat(fp, buf, true) ?? 'ast')
          : undefined;
      items.push({
        kind: 'loose',
        filePath: fp,
        artemisFormat,
        buf,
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
    if (info.engine === 'Artemis' && (script.artemisFormat === 'asb' || isArtemisAsbBuffer(script.buf))) {
      const asbRes = processArtemisAsbBuffer(script.buf, 'extract');
      for (const item of asbRes.entries) {
        const defaultCat: EntryCategory =
          item.isSpeaker || item.context === 'choice' || item.context === 'title' ? 'ui' : 'dialogue';
        pushEntry(item.text, classifyAdvText(item.text, defaultCat));
      }
      continue;
    }

    const decoded = decodeScriptBuffer(script.buf);
    const text =
      info.engine === 'Artemis' && decoded.encoding === 'shift_jis'
        ? decodeShiftJisLuaSafe(script.buf)
        : decoded.text;
    if (info.engine === 'KiriKiri' || info.engine === 'TyranoScript') {
      processKsContent(text, undefined, (t, cat) => pushEntry(t, cat));
    } else if (info.engine === 'RenPy') {
      processRenpyContent(text, undefined, (t, cat) => pushEntry(t, cat));
    } else if (info.engine === 'Artemis') {
      if (script.artemisFormat === 'txt') {
        processArtemisTxtContent(text, undefined, (t, cat) => pushEntry(t, cat));
      } else {
        processArtemisContent(text, undefined, (t, cat) => pushEntry(t, cat));
      }
    }
  }

  return entries;
}

const KS_SPEAKER_CMD_RE =
  /^(?:@|\[)(nm|name|chname|charaname|chara_name|chara_ptext|chara_new|cn|speaker|talk|dispname|voicename)\b([^\r\n\]]*)/i;

const KS_NON_SPEAKER_CJK_MACROS = new Set([
  '背景',
  '暗転',
  '白転',
  '消去',
  '効果音',
  '振動',
  '画面揺れ',
  '揺れ',
  '回想',
  '選択肢',
  '改頁',
  '改行',
  '待機',
  '演出',
  '立ち絵',
  'イベント',
]);

const JP_NON_NAME_PREFIX_WORDS = new Set([
  'すると',
  'そして',
  'しかし',
  'だが',
  'けれど',
  'けれども',
  '突然',
  '一方',
  'やがて',
  'だから',
  'それに',
  'ただ',
  'また',
  'なお',
  'ちなみに',
  'もっとも',
  'つまり',
  '結局',
  '翌日',
  '翌朝',
  'その時',
  'そのとき',
  '俺',
  '私',
  '僕',
  'あたし',
  'わたし',
  'わし',
  'うち',
  '自分',
  '彼女',
  '彼',
  '男',
  '女',
  '少女',
  '少年',
  '声',
  '誰か',
  '全員',
  '二人',
]);

const JP_GENERIC_HONORIFIC_BASES = new Set([
  '皆',
  'みな',
  'お客',
  '奥',
  '旦那',
  'お父',
  'お母',
  'お兄',
  'お姉',
  'おじ',
  'おば',
  'お嬢',
  'ご主人',
  '主人',
  '神',
  '王',
  '姫',
  '王子',
  '先生',
  '先輩',
  'あんた',
  'あなた',
  'お前',
  '貴様',
  '彼氏',
  '彼女',
  '誰か',
  '皆様',
  '姉',
  '兄',
  '父',
  '母',
  '妹',
  '弟',
]);

const JP_COMMON_KATAKANA_STOPWORDS = new Set([
  'システム',
  'セーブ',
  'ロード',
  'コンフィグ',
  'オプション',
  'メニュー',
  'タイトル',
  'バックログ',
  'スキップ',
  'オート',
  'メッセージ',
  'ウィンドウ',
  'ボリューム',
  'ボイス',
  'テキスト',
  'スタート',
  'コンティニュー',
  'ギャラリー',
  'シーン',
  'エンディング',
  'ノーマル',
  'ハード',
  'イージー',
  'ベッド',
  'ソファ',
  'テーブル',
  'シャワー',
  'トイレ',
  'バスルーム',
  'リビング',
  'キッチン',
  'ドア',
  'カーテン',
  'スマホ',
  'パソコン',
  'テレビ',
  'カメラ',
  'ビデオ',
  'クラス',
  'テスト',
  'スカート',
  'パンツ',
  'パンティ',
  'ブラジャー',
  'シャツ',
  'ボタン',
  'ホテル',
  'マンション',
  'アパート',
  'コンビニ',
  'カフェ',
  'レストラン',
  'ビール',
  'ワイン',
  'コーヒー',
  'ジュース',
  'ガラス',
  'ナイフ',
  'ソード',
  'シールド',
  'マジック',
  'スキル',
  'ステータス',
  'レベル',
  'ポイント',
  'ダメージ',
  'モンスター',
  'ゴブリン',
  'オーク',
  'スライム',
  'セックス',
  'フェラ',
  'フェラチオ',
  'パイズリ',
  'オナニー',
  'コンドーム',
  'バイブ',
  'ローター',
  'アナル',
  'クリトリス',
  'オルガズム',
  'キス',
  'デート',
  'プレゼント',
  'イメージ',
  'タイミング',
  'チャンス',
  'ショック',
  'パターン',
  'タイプ',
  'グループ',
  'メンバー',
  'リーダー',
  'センター',
  'トップ',
  'ラスト',
  'サービス',
  'エネルギー',
  'データ',
  'プログラム',
  'ネットワーク',
  'アニメーション',
]);

function normalizeAdvCandidateName(raw: string): string[] {
  const stripped = raw
    .replace(/\[(?:ruby\b[^\]]*|endruby|r|l|p|cm)\]/gi, '')
    .replace(/^[\s【〖［「『（(]+|[\s】〗］」』）)]+$/g, '')
    .trim();
  if (!stripped) return [];
  // Split combined simultaneous speaker tags like `ユキカゼ／凛子` or `アサギ＆さくら`
  const parts = stripped.split(/[／/&＆]+/).map((p) => p.trim()).filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    if (part.length < 1 || part.length > 16) continue;
    if (/^[?？\-―—_.0-9\s]+$/.test(part)) continue;
    if (part.startsWith('&') || part.startsWith('%') || part.startsWith('$')) continue;
    if (ASSET_PATH_RE.test(part)) continue;
    if (/^[a-z0-9_.-]+$/.test(part)) continue; // skip internal lowercase ASCII IDs like `chara_01`
    if (!HAS_TRANSLATABLE_CHAR.test(part)) continue;
    out.push(part);
  }
  return out;
}

function extractKsSpeakerTagCandidates(rawLine: string): string[] {
  const trimmed = rawLine.trim();
  if (!trimmed) return [];

  // 1. Explicit KAG / TyranoScript speaker macros: @nm t="ユキカゼ", [name text="秋山凛子"], [chara_new jname="アリサ"]
  const cmdMatch = KS_SPEAKER_CMD_RE.exec(trimmed);
  if (cmdMatch) {
    const cmdName = cmdMatch[1].toLowerCase();
    const attrs = cmdMatch[2] || '';
    const attrNames =
      cmdName === 'chara_new'
        ? ['jname', 'disp']
        : ['jname', 't', 'text', 'disp', 'name', 'ch', 'val'];
    for (const attr of attrNames) {
      const re = new RegExp(
        `(?:^|\\s)${attr}\\s*=\\s*(?:"([^"\\r\\n]+)"|'([^'\\r\\n]+)'|([^\\s\\]"'\\\\]+))`,
        'i',
      );
      const m = re.exec(attrs);
      const val = (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
      if (val) {
        const names = normalizeAdvCandidateName(val);
        if (names.length > 0) return names;
      }
    }
  }

  // 2. Standalone CJK character macro on its own line: `[雪風]` or `[ゆきかぜ 顔="怒"]`
  const cjkMacro = /^\[([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]{1,10})(?:\s+[^\[\]\r\n]*)?\]\\?$/.exec(
    trimmed,
  );
  if (cjkMacro && !KS_NON_SPEAKER_CJK_MACROS.has(cjkMacro[1])) {
    return normalizeAdvCandidateName(cjkMacro[1]);
  }

  return [];
}

/**
 * Extract speaker names and recurring proper nouns from ADV scripts for AI Glossary generation.
 * Supports KiriKiri (`.ks` / `.xp3`), TyranoScript, Ren'Py, and Artemis even when the game has no manual glossary.
 */
export function extractAdvTerms(gameDir: string, limit = 300): string[] {
  const info = inspectAdvGame(gameDir);
  if (!info) return [];

  const speakerCounts = new Map<string, number>();
  const prefixSpeakerCounts = new Map<string, number>();
  const honorificNameCounts = new Map<string, number>();
  const katakanaNounCounts = new Map<string, number>();
  const shortTermCounts = new Map<string, number>();

  const bump = (map: Map<string, number>, key: string, delta = 1) => {
    map.set(key, (map.get(key) ?? 0) + delta);
  };

  const scanDialogueForProperNouns = (rawText: string) => {
    const clean = rawText
      .replace(/\[(?:ruby\b[^\]]*|endruby|[A-Za-z_][A-Za-z0-9_.:-]*\b[^\]]*)\]/gi, '')
      .replace(/\{[^}]*\}/g, '')
      .trim();
    if (!clean) return;

    // 1. Bracketed speaker header on standalone line or inline before quote: `【ユキカゼ】` or `【ユキカゼ】「……」`
    const bracketSpeaker = /^【([^【】\r\n]{1,18})】(?:\s*$|(?:\s*(?:[「『（]|$)))/.exec(clean);
    if (bracketSpeaker) {
      for (const nm of normalizeAdvCandidateName(bracketSpeaker[1])) {
        bump(speakerCounts, nm, 2);
      }
    } else {
      // 2. Unbracketed speaker prefix right before opening quote: `ユキカゼ「……」` / `秋山凛子『……』`
      const prefixMatch = /^([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]{1,10})[ \t]*[「『（]/.exec(clean);
      if (prefixMatch) {
        const cand = prefixMatch[1].trim();
        const endsWithGrammarParticle =
          cand.length >= 2 && /[はがをにへとでものやかねよわぞぜなだてしば]$/.test(cand) && !/^[ァ-ヶー]+$/.test(cand);
        if (!JP_NON_NAME_PREFIX_WORDS.has(cand) && !endsWithGrammarParticle) {
          for (const nm of normalizeAdvCandidateName(cand)) {
            bump(prefixSpeakerCounts, nm, 1);
          }
        }
      }
    }

    // 3. Honorific-suffixed character names inside dialogue (`ユキカゼさん`, `凛子先輩`, `アサギ姉さん`)
    const honorificRe =
      /([一-龥々ヶ]{1,6}|[ァ-ヶー]{2,10})(?:さん|ちゃん|くん|君|様|さま|先輩|先生|姉さん|兄さん|お姉ちゃん|お兄ちゃん|姉貴|兄貴|殿|姫|嬢|隊長|部長|会長|学園長|司令|教官)/g;
    let hm: RegExpExecArray | null;
    while ((hm = honorificRe.exec(clean)) !== null) {
      const base = hm[1].trim();
      if (base.length >= 2 && !JP_GENERIC_HONORIFIC_BASES.has(base) && !JP_COMMON_KATAKANA_STOPWORDS.has(base)) {
        bump(honorificNameCounts, base, 1);
      }
    }

    // 4. Recurring Katakana proper names (`ユキカゼ`, `イングリッド`, etc.)
    const kataRe = /[ァ-ヶー]{3,12}/g;
    let km: RegExpExecArray | null;
    while ((km = kataRe.exec(clean)) !== null) {
      const kw = km[0];
      if (JP_COMMON_KATAKANA_STOPWORDS.has(kw)) continue;
      if (kw.endsWith('ッ') || /^ー|ーー/.test(kw)) continue;
      // Skip repetitive SFX like ドキドキ, ビクビク, パンパン, グチュグチュ
      if (/^(.{2,3})\1+$/.test(kw)) continue;
      bump(katakanaNounCounts, kw, 1);
    }
  };

  for (const script of collectAdvScripts(info)) {
    const collector = (val: string, cat: EntryCategory, isSpeaker: boolean) => {
      const clean = val.trim();
      if (!clean) return;
      if (isSpeaker) {
        for (const nm of normalizeAdvCandidateName(clean)) {
          bump(speakerCounts, nm, 2);
        }
        return;
      }
      scanDialogueForProperNouns(clean);
      if (
        cat === 'ui' &&
        !/[。！？「」『』]/.test(clean) &&
        clean.length >= 2 &&
        clean.length <= 16
      ) {
        bump(shortTermCounts, clean, 1);
      }
    };

    if (info.engine === 'Artemis' && (script.artemisFormat === 'asb' || isArtemisAsbBuffer(script.buf))) {
      const asbRes = processArtemisAsbBuffer(script.buf, 'extract');
      for (const sp of asbRes.speakers) {
        collector(sp, 'ui', true);
      }
      for (const item of asbRes.entries) {
        if (item.isSpeaker) {
          collector(item.text, 'ui', true);
        } else {
          const cat: EntryCategory = item.context === 'choice' || item.context === 'title' ? 'ui' : 'dialogue';
          collector(item.text, classifyAdvText(item.text, cat), false);
        }
      }
      continue;
    }

    const decoded = decodeScriptBuffer(script.buf);
    const text =
      info.engine === 'Artemis' && decoded.encoding === 'shift_jis'
        ? decodeShiftJisLuaSafe(script.buf)
        : decoded.text;

    if (info.engine === 'KiriKiri' || info.engine === 'TyranoScript') {
      let inCode = false;
      for (const line of text.split(/\r?\n/)) {
        const low = line.trim().toLowerCase();
        if (/^(?:\[iscript\b|@iscript\b|\[html\b|@html\b)/.test(low)) {
          if (!/(?:\[endscript\b|@endscript\b|\[endhtml\b|@endhtml\b)/.test(low)) inCode = true;
          continue;
        }
        if (/^(?:\[endscript\b|@endscript\b|\[endhtml\b|@endhtml\b)/.test(low)) {
          inCode = false;
          continue;
        }
        if (inCode) continue;
        for (const sp of extractKsSpeakerTagCandidates(line)) {
          bump(speakerCounts, sp, 2);
        }
      }
    }

    if (info.engine === 'KiriKiri' || info.engine === 'TyranoScript') {
      processKsContent(text, undefined, collector);
    } else if (info.engine === 'RenPy') {
      processRenpyContent(text, undefined, collector);
    } else if (info.engine === 'Artemis') {
      if (script.artemisFormat === 'txt') {
        processArtemisTxtContent(text, undefined, collector);
      } else {
        processArtemisContent(text, undefined, collector);
      }
    }
  }

  // Promote unbracketed `Name「...」` prefixes that appear >= 2 times (or pure Katakana names) into verified speakers
  for (const [nm, cnt] of prefixSpeakerCounts.entries()) {
    if (cnt >= 2 || (/^[ァ-ヶー・]{2,12}$/.test(nm) && !JP_COMMON_KATAKANA_STOPWORDS.has(nm))) {
      bump(speakerCounts, nm, cnt);
    }
  }

  const verifiedSpeakerList = Array.from(speakerCounts.keys());

  const ordered = [
    ...Array.from(speakerCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([k]) => k),
    ...Array.from(honorificNameCounts.entries())
      .filter(
        ([k, cnt]) =>
          cnt >= 2 || verifiedSpeakerList.some((sp) => sp !== k && sp.length >= 3 && sp.includes(k)),
      )
      .sort((a, b) => b[1] - a[1])
      .map(([k]) => k),
    ...Array.from(katakanaNounCounts.entries())
      .filter(([, cnt]) => cnt >= 3)
      .sort((a, b) => b[1] - a[1])
      .map(([k]) => k),
    ...Array.from(shortTermCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([k]) => k),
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

const FAPTOOL_TJS_HOOK_MARKER = '// FapTool Traditional Chinese Font, AutoPath Priority';

function stripPreviousFapToolTjsHook(scriptText: string): string {
  const idx = scriptText.indexOf(FAPTOOL_TJS_HOOK_MARKER);
  if (idx < 0) return scriptText;
  return scriptText.slice(0, idx).trimEnd();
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
    const origTxt = stripPreviousFapToolTjsHook(decodeScriptBuffer(origBuf).text);
    if (createBackup) backupLooseFileOnce(rootDir, fullPath, manifest);
    const combined = origTxt ? `${origTxt}\r\n\r\n${overrideContent}` : overrideContent;
    fs.writeFileSync(fullPath, encodeUtf16LeBom(combined));
    return;
  }

  ensureDirTracked(rootDir, path.dirname(fullPath), manifest);
  fs.writeFileSync(fullPath, encodeUtf16LeBom(overrideContent));
  if (!wasCreatedByUs) {
    manifest.createdFiles.push(cleanRel);
  }
}

const ARTEMIS_ICON_FONT_RE =
  /(?:icon|symbol|emoji|dingbat|awesome|icomoon|material|glyph|ui_icon)/i;

function scaleTyranoConfigTjs(rawConfig: string, fontScalePct: number): string {
  if (fontScalePct === 100) return rawConfig;
  const factor = fontScalePct / 100;
  let out = rawConfig.replace(
    /^([ \t]*;?defaultFontSize[ \t]*=[ \t]*)(\d{1,3})([ \t]*;.*)$/gm,
    (full, pfx: string, numStr: string, sfx: string) => {
      const orig = Number.parseInt(numStr, 10);
      if (!Number.isFinite(orig) || orig < 10 || orig > 72) return full;
      const next = Math.max(12, Math.min(96, Math.round(orig * factor)));
      return `${pfx}${next}${sfx}`;
    },
  );
  out = out.replace(
    /^([ \t]*;?defaultLineSpacing[ \t]*=[ \t]*)(\d{1,3})([ \t]*;.*)$/gm,
    (full, pfx: string, numStr: string, sfx: string) => {
      const orig = Number.parseInt(numStr, 10);
      if (!Number.isFinite(orig) || orig < 1 || orig > 60) return full;
      const next = Math.max(2, Math.min(80, Math.round(orig * factor)));
      return `${pfx}${next}${sfx}`;
    },
  );
  return out;
}

function buildRenpyFontScaleRpy(fontScalePct: number): string {
  const factor = (fontScalePct / 100).toFixed(2);
  return [
    `# FapTool ADV Font Size Override (${fontScalePct}% for mobile remote play)`,
    'init 999 python:',
    `    _ft_scale = ${factor}`,
    '    def _ft_scale_px(v, lo=12, hi=96):',
    '        try:',
    '            n = float(v)',
    '            if n < 10 or n > 72:',
    '                return v',
    '            out = int(round(n * _ft_scale))',
    '            return max(lo, min(hi, out))',
    '        except Exception:',
    '            return v',
    '    for _ft_attr in ("text_size", "dialogue_text_size", "name_text_size", "choice_button_text_size", "interface_text_size"):',
    '        if hasattr(gui, _ft_attr):',
    '            setattr(gui, _ft_attr, _ft_scale_px(getattr(gui, _ft_attr)))',
    '    for _ft_st_name in ("say_dialogue", "say_label", "choice_button_text", "default"):',
    '        try:',
    '            _ft_st = getattr(style, _ft_st_name, None)',
    '            if _ft_st is not None and getattr(_ft_st, "size", None) is not None:',
    '                _ft_st.size = _ft_scale_px(_ft_st.size)',
    '        except Exception:',
    '            pass',
    '',
  ].join('\n');
}

export function patchAdvGame(
  gameDir: string,
  translations: Record<string, string>,
  options: {
    createBackup?: boolean;
    applyLocaleFix?: boolean;
    enableCgUnlock?: boolean;
    managedLeProcPath?: string;
    glossary?: Record<string, string>;
    fontScalePct?: number;
    tcFontPath?: string;
  } = {},
): AdvPatchStats {
  const info = inspectAdvGame(gameDir);
  if (!info) {
    throw new Error(`找不到支援的 ADV 遊戲引擎目錄：${gameDir}`);
  }
  const createBackup = options.createBackup !== false;
  const applyLocaleFix = options.applyLocaleFix !== false;
  const enableCgUnlock = options.enableCgUnlock !== false;
  const fontScalePct = Math.max(75, Math.min(180, Math.round(options.fontScalePct ?? 100)));
  const root = info.rootDir;
  const transMap = new Map<string, string>(Object.entries(translations));
  const effectiveGlossary: Record<string, string> = {
    ...loadGameGlossaryFallback(root),
    ...(options.glossary || {}),
  };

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
  let artemisLuaPatched = false;
  let artemisSystemIniPatched = false;
  let artemisFontsReplaced = 0;
  let artemisShiftJisTranscoded = 0;
  let artemisSawShiftJis = false;
  let cgFlagsDetected = 0;

  const xp3PatchEntries = new Map<string, Buffer>();
  const pfsPatchEntries = new Map<string, Buffer>();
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
    // Artemis binary `.asb` / `.iet` scripts: zero-drift binary patch (never shifts `\x0bindex`!)
    if (info.engine === 'Artemis' && (script.artemisFormat === 'asb' || isArtemisAsbBuffer(script.buf))) {
      const asbRes = processArtemisAsbBuffer(script.buf, 'patch', translations, effectiveGlossary);
      if (asbRes.detectedEncoding === 'shift_jis') {
        artemisSawShiftJis = true;
      }
      if (!asbRes.valid) continue;
      let outBuf = asbRes.patchedBuffer;
      let bufChanged = asbRes.replaced > 0;
      if (fontScalePct !== 100) {
        const scaled = patchArtemisAsbFontAndScale(outBuf, {
          fontScalePct,
          tcFontFace: 'Microsoft JhengHei',
          forceUtf8: bufChanged,
        });
        if (scaled.changed) {
          outBuf = scaled.buffer;
          bufChanged = true;
        }
      }
      if (!bufChanged) continue;
      if (asbRes.replaced > 0) {
        stringsReplaced += asbRes.replaced;
        filesModified++;
      }
      if (script.kind === 'loose') {
        if (createBackup) backupLooseFileOnce(root, script.filePath, manifest);
        fs.writeFileSync(script.filePath, outBuf);
      } else if (script.kind === 'pfs') {
        pfsPatchEntries.set(script.filePath, outBuf);
      }
      continue;
    }

    const decoded = decodeScriptBuffer(script.buf);
    const encoding = decoded.encoding;
    const text =
      info.engine === 'Artemis' && encoding === 'shift_jis'
        ? decodeShiftJisLuaSafe(script.buf)
        : decoded.text;
    if (info.engine === 'Artemis' && encoding === 'shift_jis') {
      artemisSawShiftJis = true;
    }
    let result: { patched: string; replacements: number };

    if (info.engine === 'KiriKiri' || info.engine === 'TyranoScript') {
      result = processKsContent(text, transMap, undefined, effectiveGlossary);
    } else if (info.engine === 'RenPy') {
      result = processRenpyContent(text, transMap);
    } else if (script.artemisFormat === 'txt') {
      result = processArtemisTxtContent(text, transMap, undefined, effectiveGlossary);
    } else {
      result = processArtemisContent(text, transMap, undefined, effectiveGlossary);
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
    } else if (script.kind === 'pfs') {
      // Artemis scripts inside `.pfs` are packed non-destructively into the next sequential `root.pfs.NNN`
      const encoded = Buffer.from(result.patched, 'utf8');
      pfsPatchEntries.set(script.filePath, encoded);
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

  let hookBuffersForXp3: Map<string, Buffer> | null = null;
  if (applyLocaleFix && info.engine === 'KiriKiri') {
    const fapCreatedFullSet = new Set(manifest.createdFiles.map((rel) => path.resolve(root, rel)));
    const cgScanSources: Array<{ name: string; content: string }> = [];
    const cgAssetNames: string[] = [];
    const seenCgSourceNames = new Set<string>();
    // Track any original Override/Override2/afterinit/afterinit2.tjs inside unencrypted XP3s (by lowercase basename & entry path)
    const existingXp3HookTextsByBase = new Map<string, string>();
    const existingXp3HookEntriesByArchive = new Map<string, Array<{ entryName: string; origText: string }>>();

    const pushCgSource = (name: string, content: string) => {
      const norm = name.replace(/\\/g, '/').toLowerCase();
      if (seenCgSourceNames.has(norm)) return;
      seenCgSourceNames.add(norm);
      cgScanSources.push({ name, content });
    };

    if (enableCgUnlock) {
      for (const sc of collectedScripts) {
        try {
          const decoded = decodeScriptBuffer(sc.buf).text;
          if (!looksLikeBinaryOrGarbledText(decoded)) {
            pushCgSource(sc.filePath, decoded);
          }
        } catch {
          // ignore unreadable script
        }
      }
      // Also include loose .ks files skipped by dialogue extraction (e.g. data/system/cgmode.ks, replay.ks, omake.ks)
      const allLooseKs = listFilesRecursive(
        root,
        4,
        (full, n) => /\.ks$/i.test(n) && !fapCreatedFullSet.has(path.resolve(full)),
      );
      for (const ksFile of allLooseKs) {
        try {
          const relKs = path.relative(root, ksFile).replace(/\\/g, '/');
          if (seenCgSourceNames.has(relKs.toLowerCase())) continue;
          const origBuf = readOriginalLooseBuffer(root, ksFile);
          const decoded = decodeScriptBuffer(origBuf).text;
          if (!looksLikeBinaryOrGarbledText(decoded)) {
            pushCgSource(relKs, decoded);
          }
        } catch {
          // ignore unreadable .ks
        }
      }
      const looseImages = listFilesRecursive(
        root,
        4,
        (_full, n) => /\.(?:png|jpg|jpeg|bmp|tlg|webp|mpg|mpeg|wmv|mp4|webm|avi|ogv|swf|asd)$/i.test(n),
      );
      for (const imgPath of looseImages) {
        if (cgAssetNames.length >= 2500) break;
        cgAssetNames.push(path.relative(root, imgPath).replace(/\\/g, '/'));
      }
    }

    // 1. Neutralize explicit Japanese-only Windows locale checks in loose .tjs files
    const looseTjsFiles = listFilesRecursive(
      root,
      4,
      (full, n) =>
        /\.tjs$/i.test(n) &&
        !KIRIKIRI_HOOK_TJS_LOWER_SET.has(n.toLowerCase()) &&
        !fapCreatedFullSet.has(path.resolve(full)),
    );
    for (const tjsFile of looseTjsFiles) {
      try {
        const origBuf = readOriginalLooseBuffer(root, tjsFile);
        const { text } = decodeScriptBuffer(origBuf);
        if (looksLikeBinaryOrGarbledText(text)) continue;
        if (enableCgUnlock) {
          pushCgSource(path.relative(root, tjsFile), text);
        }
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
    //    (and scan unencrypted .xp3 .ks/.tjs/image entries for CG/gallery flags, plus preserve existing Override/afterinit.tjs!)
    for (const xp3Path of info.unencryptedXp3Files) {
      const snap = xp3Snaps.get(path.resolve(xp3Path));
      const parsed = inspectXp3Archive(xp3Path, snap);
      if (!parsed.valid) continue;
      for (const entry of parsed.entries) {
        if (
          enableCgUnlock &&
          /\.(?:png|jpg|jpeg|bmp|tlg|webp|mpg|mpeg|wmv|mp4|webm|avi|ogv|swf|asd)$/i.test(entry.name) &&
          cgAssetNames.length < 2500
        ) {
          cgAssetNames.push(entry.name);
        }
        const isTjs = /\.tjs$/i.test(entry.name);
        const isKs = /\.ks$/i.test(entry.name);
        if (!isTjs && !(enableCgUnlock && isKs)) continue;
        if (isKs && !isTjs && seenCgSourceNames.has(entry.name.replace(/\\/g, '/').toLowerCase())) continue;
        const bytes = extractXp3EntryBytes(xp3Path, entry, snap);
        if (!bytes) continue;
        const { text } = decodeScriptBuffer(bytes);
        if (looksLikeBinaryOrGarbledText(text)) continue;
        if (enableCgUnlock) {
          pushCgSource(entry.name, text);
        }
        if (!isTjs) continue;

        const tjsRes = patchTjsLocaleChecks(text);
        const baseLower = path.posix.basename(entry.name.replace(/\\/g, '/')).toLowerCase();
        if (KIRIKIRI_HOOK_TJS_LOWER_SET.has(baseLower)) {
          const cleanOrig = stripPreviousFapToolTjsHook(tjsRes.replacements > 0 ? tjsRes.patched : text);
          if (cleanOrig && !existingXp3HookTextsByBase.has(baseLower)) {
            existingXp3HookTextsByBase.set(baseLower, cleanOrig);
          }
          let listForXp3 = existingXp3HookEntriesByArchive.get(xp3Path);
          if (!listForXp3) {
            listForXp3 = [];
            existingXp3HookEntriesByArchive.set(xp3Path, listForXp3);
          }
          listForXp3.push({ entryName: entry.name, origText: cleanOrig });
          if (tjsRes.replacements > 0) {
            tjsLocaleGuardsPatched += tjsRes.replacements;
          }
          continue;
        }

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

    const scannedCgFlags = enableCgUnlock
      ? scanKiriKiriCgFlagsFromScripts(cgScanSources, 1800, cgAssetNames)
      : [];
    cgFlagsDetected = scannedCgFlags.length;
    const overrideText = buildKiriKiriTcFontOverrideTjs({
      autoPathMounts,
      enableCgUnlock,
      cgFlags: scannedCgFlags,
      nameGlossary: effectiveGlossary,
      fontScalePct,
    });

    const composeHookBuf = (hookFileName: string, explicitOrig?: string): Buffer => {
      const orig =
        explicitOrig !== undefined
          ? explicitOrig
          : existingXp3HookTextsByBase.get(hookFileName.toLowerCase()) || '';
      const combined = orig ? `${orig}\r\n\r\n${overrideText}` : overrideText;
      return encodeUtf16LeBom(combined);
    };

    hookBuffersForXp3 = new Map<string, Buffer>();
    for (const hookName of KIRIKIRI_HOOK_TJS_NAMES) {
      hookBuffersForXp3.set(hookName, composeHookBuf(hookName));
    }

    // Also update any pre-existing Override/afterinit.tjs entry at its exact archive path (e.g. system/afterinit.tjs)
    for (const [xp3Path, hookEntries] of existingXp3HookEntriesByArchive.entries()) {
      let mapForArchive = perXp3Overrides.get(xp3Path);
      if (!mapForArchive) {
        mapForArchive = new Map<string, Buffer>();
        perXp3Overrides.set(xp3Path, mapForArchive);
      }
      for (const h of hookEntries) {
        const buf = composeHookBuf(path.posix.basename(h.entryName.replace(/\\/g, '/')), h.origText);
        mapForArchive.set(h.entryName, buf);
        if (!hasEncryptedXp3) {
          registerPatchXp3Aliases(h.entryName, buf);
        }
      }
    }

    if (!hasEncryptedXp3 && patchXp3Rel) {
      for (const [hookName, buf] of hookBuffersForXp3.entries()) {
        if (!xp3PatchEntries.has(hookName)) {
          xp3PatchEntries.set(hookName, buf);
        }
      }
    }

    // Write loose <root>/Override.tjs, Override2.tjs, afterinit.tjs, afterinit2.tjs (preserving any original loose file
    // OR pre-existing XP3 hook script so loose files on exePath never shadow an unencrypted XP3's original afterinit.tjs!)
    for (const hookName of KIRIKIRI_HOOK_TJS_NAMES) {
      const xp3Orig = existingXp3HookTextsByBase.get(hookName.toLowerCase());
      const looseFull = path.join(root, hookName);
      const hasOrigLoose = fs.existsSync(looseFull) && !manifest.createdFiles.includes(hookName);
      const contentForLoose =
        !hasOrigLoose && xp3Orig ? `${xp3Orig}\r\n\r\n${overrideText}` : overrideText;
      writeOrAppendLooseOverrideTjs(root, hookName, contentForLoose, createBackup, manifest);
    }
    if (hasEncryptedXp3) {
      for (const hookName of KIRIKIRI_HOOK_TJS_NAMES) {
        writeOrAppendLooseOverrideTjs(
          root,
          `system/${hookName}`,
          overrideText,
          createBackup,
          manifest,
        );
      }
    }
    overrideTjsApplied = true;
  }

  // 4. Lossless in-place append-patching of unencrypted KiriKiri .xp3 archives (`data.xp3`, `scn.xp3`, etc.)
  //    Guarantees 100% in-game translation & F8 CG unlock loading even in commercial forks (Lilith / Black Lilith `LBK-*`)
  //    whose custom `startup.tjs` / `Initialize.tjs` ignores `patch.xp3` or mounts `scn.xp3` after `patch.xp3`.
  const xp3PatchedInPlace: string[] = [];
  if (info.engine === 'KiriKiri' && createBackup && !hasEncryptedXp3) {
    if (hookBuffersForXp3) {
      const dataXp3 = info.unencryptedXp3Files.find(
        (p) => path.basename(p).toLowerCase() === 'data.xp3',
      );
      if (dataXp3 && !perXp3Overrides.has(dataXp3)) {
        perXp3Overrides.set(dataXp3, new Map<string, Buffer>());
      }
    }

    for (const [xp3FullPath, overrides] of perXp3Overrides.entries()) {
      const isDataXp3 = path.basename(xp3FullPath).toLowerCase() === 'data.xp3';
      let extraAdditions: Map<string, Buffer> | undefined;
      if (isDataXp3 && hookBuffersForXp3) {
        extraAdditions = new Map<string, Buffer>();
        const existingLower = new Set(Array.from(overrides.keys()).map((k) => k.replace(/\\/g, '/').toLowerCase()));
        for (const [hookName, buf] of hookBuffersForXp3.entries()) {
          if (!existingLower.has(hookName.toLowerCase()) && !existingLower.has(`system/${hookName.toLowerCase()}`)) {
            extraAdditions.set(hookName, buf);
          }
        }
      }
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

  // 5b. Artemis Engine: UTF-8 system.ini / Shift-JIS Safety Transcoding / Bundled TC Font Replacement /
  //     Font Size Scaling / Runtime Glossary Speaker Hook / Safe F8 CG Unlock
  //     + Non-destructive sequential patch archive (`root.pfs.003` / `root.pfs.000`, never modifies original `.pfs`!)
  let patchPfsRel: string | undefined;
  if (info.engine === 'Artemis') {
    const hasPfsArchives = Boolean(info.pfsFiles && info.pfsFiles.length > 0);
    const mergedPfs = hasPfsArchives ? buildMergedArtemisPfsMap(info.pfsFiles!) : null;
    const fapCreatedFullSet = new Set(manifest.createdFiles.map((rel) => path.resolve(root, rel)));

    const writeLooseTracked = (relPath: string, data: Buffer) => {
      const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!cleanRel || cleanRel.includes('..')) return;
      const full = path.resolve(root, cleanRel);
      const relCheck = path.relative(root, full);
      if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) return;
      const existed = fs.existsSync(full);
      const wasCreatedByUs = manifest.createdFiles.includes(cleanRel);
      if (existed && !wasCreatedByUs) {
        if (createBackup) backupLooseFileOnce(root, full, manifest);
      } else {
        ensureDirTracked(root, path.dirname(full), manifest);
        if (!wasCreatedByUs) manifest.createdFiles.push(cleanRel);
      }
      fs.writeFileSync(full, data);
    };

    // 5b-1. Enforce `[WINDOWS] CHARSET = UTF-8` (without BOM) in `system.ini` (both archive & loose root)
    //       so 2017 PC Artemis builds decode UTF-8 `.asb`/`.ast`/`.txt` Traditional Chinese instead of Shift-JIS mojibake!
    if (applyLocaleFix) {
      let foundAnySystemIni = false;
      const handledIniLower = new Set<string>();

      for (const iniRel of ['system.ini', 'system/system.ini']) {
        const looseIni = path.join(root, iniRel);
        const looseIsOrig = fs.existsSync(looseIni) && !manifest.createdFiles.includes(iniRel);
        if (looseIsOrig) {
          foundAnySystemIni = true;
          handledIniLower.add(iniRel.toLowerCase());
          try {
            const origBuf = readOriginalLooseBuffer(root, looseIni);
            const { text } = decodeScriptBuffer(origBuf);
            const iniRes = patchArtemisSystemIni(text);
            const iniBuf = Buffer.from(iniRes.patched.replace(/^\uFEFF/, ''), 'utf8');
            writeLooseTracked(iniRel, iniBuf);
            if (hasPfsArchives) pfsPatchEntries.set(iniRel, iniBuf);
            artemisSystemIniPatched = true;
          } catch {
            // ignore unreadable ini
          }
        }
      }

      if (mergedPfs) {
        for (const [keyLower, hit] of mergedPfs.merged.entries()) {
          if (!/(?:^|\/)system\.ini$/i.test(keyLower)) continue;
          foundAnySystemIni = true;
          const bytes = extractPfsEntryBytes(hit.archivePath, hit.entry, hit.xorKey);
          if (!bytes) continue;
          const { text } = decodeScriptBuffer(bytes);
          const iniRes = patchArtemisSystemIni(text);
          const iniBuf = Buffer.from(iniRes.patched.replace(/^\uFEFF/, ''), 'utf8');
          pfsPatchEntries.set(hit.entry.name, iniBuf);
          // Also mirror to loose path so older Artemis EXEs read UTF-8 before mounting `root.pfs.NNN`
          if (!handledIniLower.has(keyLower)) {
            writeLooseTracked(hit.entry.name, iniBuf);
          }
          handledIniLower.add(keyLower);
          artemisSystemIniPatched = true;
        }
      }

      if (!foundAnySystemIni) {
        const defaultIniBuf = Buffer.from('[WINDOWS]\r\nCHARSET = UTF-8\r\n', 'utf8');
        if (hasPfsArchives) {
          pfsPatchEntries.set('system.ini', defaultIniBuf);
        }
        writeLooseTracked('system.ini', defaultIniBuf);
        artemisSystemIniPatched = true;
      }
    }

    // 5b-2. Replace bundled Japanese `.ttf`/`.otf` fonts inside `root.pfs` & loose `font/` with a
    //       STRICT format-matched STATIC (non-variable) Traditional Chinese font.
    //       NEVER inject OpenType Variable Fonts (`fvar`, e.g. NotoSansTC[wght].ttf) or stuff `.ttf`
    //       into `.otf` (or `.otf` into `.ttf`) — 2015–2018 Windows Artemis FreeType/GDI rasterizers
    //       crash on the first ADV dialogue glyph render when given variable or format-mismatched fonts!
    const tcFontRelPath = '';
    const writtenLooseFontRelLower = new Set<string>();
    if (applyLocaleFix && options.tcFontPath && fs.existsSync(options.tcFontPath)) {
      try {
        let staticTtfBytes: Buffer | null = null;
        let staticOtfBytes: Buffer | null = null;
        const primaryBytes = fs.readFileSync(options.tcFontPath);
        const primaryKind = detectFontBufferKind(primaryBytes);
        if (!isVariableFontBuffer(primaryBytes)) {
          if (primaryKind === 'ttf') staticTtfBytes = primaryBytes;
          else if (primaryKind === 'otf') staticOtfBytes = primaryBytes;
        }
        // Optionally discover a sibling static `.otf` / `.ttf` in the same font cache directory
        const fontCacheDir = path.dirname(options.tcFontPath);
        if (!staticOtfBytes) {
          for (const otfName of ['NotoSansTC-Regular.otf', 'NotoSansCJKtc-Regular.otf']) {
            const cand = path.join(fontCacheDir, otfName);
            if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
              const b = fs.readFileSync(cand);
              if (detectFontBufferKind(b) === 'otf' && !isVariableFontBuffer(b)) {
                staticOtfBytes = b;
                break;
              }
            }
          }
        }
        if (!staticTtfBytes) {
          for (const ttfName of ['NotoSansTC-Regular.ttf', 'msjh-static.ttf']) {
            const cand = path.join(fontCacheDir, ttfName);
            if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
              const b = fs.readFileSync(cand);
              if (detectFontBufferKind(b) === 'ttf' && !isVariableFontBuffer(b)) {
                staticTtfBytes = b;
                break;
              }
            }
          }
        }

        const pickMatchingFontBytes = (filePath: string): Buffer | null => {
          const extLow = path.extname(filePath).toLowerCase();
          if (extLow === '.ttf') return staticTtfBytes;
          if (extLow === '.otf') return staticOtfBytes;
          return null;
        };
        const replacedFontLower = new Set<string>();

        if (mergedPfs && (staticTtfBytes || staticOtfBytes)) {
          for (const hit of mergedPfs.merged.values()) {
            const nameNorm = hit.entry.name.replace(/\\/g, '/');
            if (!/\.(?:ttf|otf)$/i.test(nameNorm)) continue;
            if (ARTEMIS_ICON_FONT_RE.test(path.posix.basename(nameNorm))) continue;
            const replacementBytes = pickMatchingFontBytes(nameNorm);
            if (!replacementBytes) continue;
            pfsPatchEntries.set(hit.entry.name, replacementBytes);
            replacedFontLower.add(nameNorm.toLowerCase());
            if (/^(?:font|fonts|image\/font|system\/font)\//i.test(nameNorm) || !nameNorm.includes('/')) {
              writeLooseTracked(nameNorm, replacementBytes);
              writtenLooseFontRelLower.add(nameNorm.toLowerCase());
            }
            artemisFontsReplaced++;
          }
        }

        if (staticTtfBytes || staticOtfBytes) {
          const looseFontFiles = listFilesRecursive(
            root,
            3,
            (full, n) =>
              /\.(?:ttf|otf)$/i.test(n) &&
              !ARTEMIS_ICON_FONT_RE.test(n) &&
              !fapCreatedFullSet.has(path.resolve(full)),
          );
          for (const fontFile of looseFontFiles) {
            const relFont = path.relative(root, fontFile).replace(/\\/g, '/');
            if (replacedFontLower.has(relFont.toLowerCase())) continue;
            const replacementBytes = pickMatchingFontBytes(relFont);
            if (!replacementBytes) continue;
            if (createBackup) backupLooseFileOnce(root, fontFile, manifest);
            fs.writeFileSync(fontFile, replacementBytes);
            if (hasPfsArchives) pfsPatchEntries.set(relFont, replacementBytes);
            replacedFontLower.add(relFont.toLowerCase());
            artemisFontsReplaced++;
          }
        }
      } catch {
        // Non-fatal: fall back to Windows Microsoft JhengHei in tables & Lua hook
      }
    }

    // Clean up any stale FapTool-created loose `.ttf`/`.otf` files from earlier versions (e.g.
    // v3.0.9/v3.0.10 CFF `.otf` copied into `.ttf` slots or `font/faptool_tc.otf`) so re-patching
    // repairs previously broken Artemis directories automatically without requiring manual restore.
    const staleLooseFonts = manifest.createdFiles.filter(
      (rel) => /\.(?:ttf|otf)$/i.test(rel) && !writtenLooseFontRelLower.has(rel.replace(/\\/g, '/').toLowerCase()),
    );
    for (const staleRel of staleLooseFonts) {
      try {
        const staleFull = path.resolve(root, staleRel);
        if (fs.existsSync(staleFull) && fs.statSync(staleFull).isFile()) {
          fs.unlinkSync(staleFull);
        }
      } catch {
        // ignore
      }
      manifest.createdFiles = manifest.createdFiles.filter((f) => f !== staleRel);
    }

    // 5b-3. Patch Artemis UI/font tables (`*.tbl`), system `.iet`/`.asb`, Shift-JIS safety transcoding, and QoL Lua hook
    if (applyLocaleFix || enableCgUnlock || fontScalePct !== 100 || Object.keys(effectiveGlossary).length > 0) {
      const artemisScanSources: Array<{ name: string; content: string }> = [];
      const artemisAssetNames: string[] = [];
      const seenArtSources = new Set<string>();
      const pushArtSource = (name: string, content: string) => {
        const norm = name.replace(/\\/g, '/').toLowerCase();
        if (seenArtSources.has(norm)) return;
        seenArtSources.add(norm);
        artemisScanSources.push({ name, content });
      };

      const asbCgFlags: ArtemisCgFlagSpec[] = [];
      if (enableCgUnlock) {
        for (const sc of collectedScripts) {
          try {
            if (sc.artemisFormat === 'asb' || isArtemisAsbBuffer(sc.buf)) {
              for (const flg of scanArtemisAsbCgFlags(sc.filePath, sc.buf)) {
                asbCgFlags.push(flg);
              }
              continue;
            }
            const decoded = decodeScriptBuffer(sc.buf).text;
            if (!looksLikeBinaryOrGarbledText(decoded)) {
              pushArtSource(sc.filePath, decoded);
            }
          } catch {
            // ignore
          }
        }
      }

      const isBinaryNonTextPayload = (buf: Buffer): boolean => {
        if (buf.length === 0) return true;
        if (isArtemisAsbBuffer(buf)) return true;
        // Compiled Lua bytecode (`\x1bLua` — e.g. `.lub` or precompiled `.lua`) must NEVER be touched
        if (buf.length >= 4 && buf[0] === 0x1b && buf[1] === 0x4c && buf[2] === 0x75 && buf[3] === 0x61) return true;
        // Common binary asset headers (PNG, JPEG, GIF, RIFF/WAV/WebP, OGG, ZIP, TTF/OTF/TTC)
        if (buf.length >= 4) {
          if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
          if (buf[0] === 0xff && buf[1] === 0xd8) return true;
          if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true;
          if (buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53) return true;
          if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) return true;
          if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return true;
          if (
            (buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00) ||
            (buf[0] === 0x4f && buf[1] === 0x54 && buf[2] === 0x54 && buf[3] === 0x4f) ||
            (buf[0] === 0x74 && buf[1] === 0x74 && buf[2] === 0x63 && buf[3] === 0x66)
          ) {
            return true;
          }
        }
        const hasUtf16Bom =
          buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff));
        if (!hasUtf16Bom && buf.includes(0x00)) return true;
        return false;
      };

      // Narrow to genuine Artemis script/Lua/table files — NEVER blindly transcode `.csv`, `.tsv`,
      // `.xml`, `.json`, non-script `.txt`, or extensionless data files so compiled `csv.lub`
      // Shift-JIS table lookups and proprietary binary/data parsers stay 100% intact.
      const ARTEMIS_TRANSCODE_TEXT_EXT_RE = /\.(?:iet|ast|art|asb|lua|tbl|ipt)$/i;

      const decodeArtemisLuaOrText = (buf: Buffer): { text: string; encoding: 'utf16le' | 'utf16be' | 'utf8' | 'shift_jis' } => {
        const res = decodeScriptBuffer(buf);
        if (res.encoding === 'shift_jis') {
          return { text: decodeShiftJisLuaSafe(buf), encoding: 'shift_jis' };
        }
        return res;
      };

      // Collect `.lua` system/gallery scripts and image/movie assets from merged PFS & loose dirs
      const luaEntryCandidates = new Map<
        string,
        { relPath: string; source: 'pfs' | 'loose'; fullPath?: string; text: string; encoding: string }
      >();

      const looseLuaFiles = listFilesRecursive(
        root,
        4,
        (full, n) => /\.lua$/i.test(n) && !fapCreatedFullSet.has(path.resolve(full)),
      );
      for (const luaFile of looseLuaFiles) {
        try {
          const relLua = path.relative(root, luaFile).replace(/\\/g, '/');
          const origBuf = readOriginalLooseBuffer(root, luaFile);
          if (isBinaryNonTextPayload(origBuf)) continue;
          const { text: decoded, encoding: luaEnc } = decodeArtemisLuaOrText(origBuf);
          if (looksLikeBinaryOrGarbledText(decoded)) continue;
          if (luaEnc === 'shift_jis') artemisSawShiftJis = true;
          if (enableCgUnlock) pushArtSource(relLua, decoded);
          luaEntryCandidates.set(relLua.toLowerCase(), {
            relPath: relLua,
            source: 'loose',
            fullPath: luaFile,
            text: decoded.replace(/^\uFEFF/, ''),
            encoding: luaEnc,
          });
        } catch {
          // ignore
        }
      }

      // Also collect & patch loose `*.tbl` font/UI tables
      const looseTblFiles = listFilesRecursive(
        root,
        4,
        (full, n) => /\.tbl$/i.test(n) && !fapCreatedFullSet.has(path.resolve(full)),
      );
      const patchedTblLower = new Set<string>();
      for (const tblFile of looseTblFiles) {
        try {
          const relTbl = path.relative(root, tblFile).replace(/\\/g, '/');
          const origBuf = readOriginalLooseBuffer(root, tblFile);
          if (isBinaryNonTextPayload(origBuf)) continue;
          const { text: decoded, encoding: tblEnc } = decodeArtemisLuaOrText(origBuf);
          if (looksLikeBinaryOrGarbledText(decoded)) continue;
          if (tblEnc === 'shift_jis') artemisSawShiftJis = true;
          const tblBase = path.posix.basename(relTbl).toLowerCase();
          const isFontTbl = /(?:font|list_windows|msg|mw|backlog)/i.test(tblBase);
          const tblRes = patchArtemisTableFontAndScale(decoded.replace(/^\uFEFF/, ''), {
            fontScalePct,
            tcFontFace: 'Microsoft JhengHei',
            isFontTableFile: isFontTbl,
          });
          if (tblRes.changed || (artemisSystemIniPatched && tblEnc === 'shift_jis')) {
            if (createBackup) backupLooseFileOnce(root, tblFile, manifest);
            const outBuf = Buffer.from(tblRes.patched.replace(/^\uFEFF/, ''), 'utf8');
            fs.writeFileSync(tblFile, outBuf);
            if (hasPfsArchives) pfsPatchEntries.set(relTbl, outBuf);
            patchedTblLower.add(relTbl.toLowerCase());
            if (tblEnc === 'shift_jis') artemisShiftJisTranscoded++;
          }
        } catch {
          // ignore
        }
      }

      // Transcode loose plain-text Shift-JIS `.iet` / `.ipt` / `.ast` / `.art` inside game subdirs
      if (artemisSystemIniPatched) {
        const looseSysTextFiles = listFilesRecursive(
          root,
          4,
          (full, n) => {
            if (fapCreatedFullSet.has(path.resolve(full))) return false;
            if (!ARTEMIS_TRANSCODE_TEXT_EXT_RE.test(n) || /\.(?:lua|tbl|asb)$/i.test(n)) return false;
            return true;
          },
        );
        for (const looseFile of looseSysTextFiles) {
          try {
            const relFile = path.relative(root, looseFile).replace(/\\/g, '/');
            const origBuf = readOriginalLooseBuffer(root, looseFile);
            if (isBinaryNonTextPayload(origBuf)) continue;
            const { text: decoded, encoding: fEnc } = decodeArtemisLuaOrText(origBuf);
            if (looksLikeBinaryOrGarbledText(decoded)) continue;
            let textOut = decoded.replace(/^\uFEFF/, '');
            let changed = fEnc === 'shift_jis';
            if (fEnc === 'shift_jis') artemisSawShiftJis = true;
            if (/\.iet$/i.test(relFile)) {
              const ietRes = patchArtemisPlainIetFontTags(textOut, {
                fontScalePct,
                tcFontFace: 'Microsoft JhengHei',
              });
              if (ietRes.changed) {
                textOut = ietRes.patched;
                changed = true;
              }
            }
            if (changed) {
              if (createBackup) backupLooseFileOnce(root, looseFile, manifest);
              const outBuf = Buffer.from(textOut, 'utf8');
              fs.writeFileSync(looseFile, outBuf);
              if (hasPfsArchives) pfsPatchEntries.set(relFile, outBuf);
              if (fEnc === 'shift_jis') artemisShiftJisTranscoded++;
            }
          } catch {
            // ignore
          }
        }
      }

      if (mergedPfs) {
        const pfsPatchedLower = new Set<string>(
          Array.from(pfsPatchEntries.keys()).map((k) => k.replace(/\\/g, '/').toLowerCase()),
        );

        for (const [keyLower, hit] of mergedPfs.merged.entries()) {
          if (
            enableCgUnlock &&
            /\.(?:png|jpg|jpeg|bmp|webp|ipt|mp4|mpg|mpeg|wmv|ogv|flv|ogg|wav)$/i.test(hit.entry.name) &&
            artemisAssetNames.length < 2500
          ) {
            artemisAssetNames.push(hit.entry.name);
          }

          if (/\.tbl$/i.test(hit.entry.name) && !patchedTblLower.has(keyLower)) {
            const bytes = extractPfsEntryBytes(hit.archivePath, hit.entry, hit.xorKey);
            if (bytes && !isBinaryNonTextPayload(bytes)) {
              const { text: decoded, encoding: tblEnc } = decodeArtemisLuaOrText(bytes);
              if (!looksLikeBinaryOrGarbledText(decoded)) {
                if (tblEnc === 'shift_jis') artemisSawShiftJis = true;
                const tblBase = path.posix.basename(hit.entry.name).toLowerCase();
                const isFontTbl = /(?:font|list_windows|msg|mw|backlog)/i.test(tblBase);
                const tblRes = patchArtemisTableFontAndScale(decoded.replace(/^\uFEFF/, ''), {
                  fontScalePct,
                  tcFontFace: 'Microsoft JhengHei',
                  isFontTableFile: isFontTbl,
                });
                if (tblRes.changed || (artemisSystemIniPatched && tblEnc === 'shift_jis')) {
                  pfsPatchEntries.set(hit.entry.name, Buffer.from(tblRes.patched.replace(/^\uFEFF/, ''), 'utf8'));
                  pfsPatchedLower.add(keyLower);
                  if (tblEnc === 'shift_jis') artemisShiftJisTranscoded++;
                }
              }
            }
            continue;
          }

          if (!/\.lua$/i.test(hit.entry.name)) continue;
          if (luaEntryCandidates.has(keyLower)) continue;
          const bytes = extractPfsEntryBytes(hit.archivePath, hit.entry, hit.xorKey);
          if (!bytes || isBinaryNonTextPayload(bytes)) continue;
          const { text: decoded, encoding: luaEnc } = decodeArtemisLuaOrText(bytes);
          if (looksLikeBinaryOrGarbledText(decoded)) continue;
          if (luaEnc === 'shift_jis') artemisSawShiftJis = true;
          if (enableCgUnlock) pushArtSource(hit.entry.name, decoded);
          luaEntryCandidates.set(keyLower, {
            relPath: hit.entry.name,
            source: 'pfs',
            text: decoded.replace(/^\uFEFF/, ''),
            encoding: luaEnc,
          });
        }

        // Targeted Shift-JIS -> UTF-8 transcoding for remaining Artemis script/table PFS files:
        //  1) Binary `ASB\0\0` `.asb` / `.iet` scripts (plus font scaling on `system/*.iet`/`.asb`)
        //  2) Plain-text `.iet` bootstrap/system scripts (CRITICAL: e.g. `system/first.iet` / `main.iet`,
        //     where Shift-JIS `ー` = `0x81 0x5B` (`[`) otherwise corrupts `[lua]` under `CHARSET = UTF-8`,
        //     and Shift-JIS `0x5C` `ダメ文字` escapes are safely normalized via `decodeShiftJisLuaSafe`!)
        //  3) Plain-text `.ast` / `.art` / `.ipt` scripts & image tables (never touching `.lub`, `.csv`, or binary assets)
        if (artemisSawShiftJis || fontScalePct !== 100 || artemisSystemIniPatched) {
          for (const [keyLower, hit] of mergedPfs.merged.entries()) {
            if (pfsPatchedLower.has(keyLower) || pfsPatchEntries.has(hit.entry.name)) continue;
            if (/\.lua$/i.test(hit.entry.name) || /\.lub$/i.test(hit.entry.name)) continue;
            if (hit.entry.size === 0 || hit.entry.size > 16 * 1024 * 1024) continue;

            const isAsbOrIetExt = /\.(?:asb|iet)$/i.test(hit.entry.name);
            const isSystemPath = /^system\//i.test(hit.entry.name);
            const isTranscodableTextExt = ARTEMIS_TRANSCODE_TEXT_EXT_RE.test(hit.entry.name);

            if (!isAsbOrIetExt && !isTranscodableTextExt) continue;
            if (!artemisSawShiftJis && !artemisSystemIniPatched && !isSystemPath && fontScalePct === 100) continue;

            const bytes = extractPfsEntryBytes(hit.archivePath, hit.entry, hit.xorKey);
            if (!bytes || bytes.length === 0) continue;

            // Case A: Binary `ASB\0\0` (`.asb` or compiled `.iet`)
            if (isArtemisAsbBuffer(bytes)) {
              if (fontScalePct !== 100 || isSystemPath) {
                const res = patchArtemisAsbFontAndScale(bytes, {
                  fontScalePct,
                  tcFontFace: 'Microsoft JhengHei',
                  forceUtf8: artemisSawShiftJis || artemisSystemIniPatched,
                });
                if (res.changed) {
                  pfsPatchEntries.set(hit.entry.name, res.buffer);
                  pfsPatchedLower.add(keyLower);
                  if (artemisSawShiftJis || artemisSystemIniPatched) artemisShiftJisTranscoded++;
                }
              } else if (artemisSawShiftJis || artemisSystemIniPatched) {
                const transcoded = transcodeArtemisAsbToUtf8(bytes);
                if (transcoded.changed) {
                  pfsPatchEntries.set(hit.entry.name, transcoded.buffer);
                  pfsPatchedLower.add(keyLower);
                  artemisShiftJisTranscoded++;
                }
              }
              continue;
            }

            // Case B: Plain-text `.iet` / `.ast` / `.art` / `.ipt`
            if (isBinaryNonTextPayload(bytes)) continue;
            const { text: decoded, encoding: txtEnc } = decodeArtemisLuaOrText(bytes);
            if (looksLikeBinaryOrGarbledText(decoded)) continue;

            let textOut = decoded.replace(/^\uFEFF/, '');
            let changed = false;
            if (txtEnc === 'shift_jis') {
              artemisSawShiftJis = true;
              if (artemisSystemIniPatched || artemisSawShiftJis) {
                changed = true;
              }
            }

            if (/\.iet$/i.test(hit.entry.name)) {
              const ietRes = patchArtemisPlainIetFontTags(textOut, {
                fontScalePct,
                tcFontFace: 'Microsoft JhengHei',
              });
              if (ietRes.changed) {
                textOut = ietRes.patched;
                changed = true;
              }
            }

            if (changed) {
              pfsPatchEntries.set(hit.entry.name, Buffer.from(textOut, 'utf8'));
              pfsPatchedLower.add(keyLower);
              if (txtEnc === 'shift_jis') artemisShiftJisTranscoded++;
            }
          }
        }
      }

      // Apply font face/size patching & Shift-JIS -> UTF-8 transcoding to system `.lua` config files
      const chosenLuaKeys = new Set<string>();
      const scannedArtFlagsRaw = enableCgUnlock
        ? scanArtemisCgFlagsFromScripts(artemisScanSources, 1600, artemisAssetNames)
        : [];
      const mergedArtFlagsMap = new Map<string, ArtemisCgFlagSpec>();
      for (const f of [...scannedArtFlagsRaw, ...asbCgFlags]) {
        const k = `${f.table}:${f.key}:${f.subKey || ''}`;
        if (!mergedArtFlagsMap.has(k)) mergedArtFlagsMap.set(k, f);
      }
      const scannedArtFlags = Array.from(mergedArtFlagsMap.values()).slice(0, 1600);
      cgFlagsDetected = scannedArtFlags.length;

      const artemisHookLua = buildArtemisQolLuaHook({
        enableCgUnlock,
        cgFlags: scannedArtFlags,
        nameGlossary: effectiveGlossary,
        fontScalePct,
        tcFontRelPath,
      });

      // Pick ONE verified safe Artemis Lua bootstrap script (preferring late-boot modules with NO
      // top-level `return` statement so Lua 5.1 never hits syntax errors and `_G.init`/`_G.csv` are ready)
      const bootstrapPriority = [
        'system/extend/script.lua',
        'system/adv/main.lua',
        'system/adv/mw.lua',
        'system/macro.lua',
        'system/adv/adv.lua',
        'system/adv/system.lua',
        'system/adv/extra.lua',
        'system/script.lua',
        'system/init.lua',
        'script/init.lua',
      ];
      const chosenLuaTargets: Array<{
        relPath: string;
        source: 'pfs' | 'loose';
        fullPath?: string;
        text: string;
        encoding: string;
      }> = [];
      // Pass 1: priority target with NO top-level `return`
      for (const cand of bootstrapPriority) {
        const hit = luaEntryCandidates.get(cand);
        if (hit && !isArtemisPureReturnDataLua(hit.text) && !hasTopLevelLuaReturn(hit.text)) {
          chosenLuaTargets.push(hit);
          chosenLuaKeys.add(cand);
          break;
        }
      }
      // Pass 2: priority target with safe top-level return (insert before return)
      if (chosenLuaTargets.length === 0) {
        for (const cand of bootstrapPriority) {
          const hit = luaEntryCandidates.get(cand);
          if (hit && !isArtemisPureReturnDataLua(hit.text)) {
            chosenLuaTargets.push(hit);
            chosenLuaKeys.add(cand);
            break;
          }
        }
      }
      // Pass 3: fallback to a clean non-returning executable `.lua` under system/ or script/
      if (chosenLuaTargets.length === 0) {
        const fallbackHit =
          Array.from(luaEntryCandidates.values()).find(
            (it) =>
              /^(?:system|script)\//i.test(it.relPath) &&
              !isArtemisPureReturnDataLua(it.text) &&
              !hasTopLevelLuaReturn(it.text),
          ) ||
          Array.from(luaEntryCandidates.values()).find(
            (it) => /^(?:system|script)\//i.test(it.relPath) && !isArtemisPureReturnDataLua(it.text),
          );
        if (fallbackHit) {
          chosenLuaTargets.push(fallbackHit);
          chosenLuaKeys.add(fallbackHit.relPath.toLowerCase());
        }
      }

      // Patch font configs & Shift-JIS encoding across Lua files cleanly:
      // Narrow font-config matching so generic engine logic Lua files (`system/adv/var.lua`, `files.lua`,
      // `system.lua`, `grph.lua`, `sound.lua`, etc.) are ONLY transcoded to UTF-8 without touching logic variables.
      for (const [luaKeyLower, cand] of luaEntryCandidates.entries()) {
        const baseName = path.posix.basename(cand.relPath).toLowerCase();
        const isConfigLua = /(?:font|list_windows|msg|mw|backlog|init|conf|config)/i.test(baseName);
        const luaPatchRes = isConfigLua
          ? patchArtemisTableFontAndScale(cand.text, {
              fontScalePct,
              tcFontFace: 'Microsoft JhengHei',
              // Never set `isFontTableFile: true` on executable `.lua` logic files (like `mw.lua`),
              // so bare `size = <num>` code variables are never accidentally altered.
              isFontTableFile: false,
            })
          : { patched: cand.text, changed: false, scaledCount: 0, fontReplaced: 0 };
        const needsUtf8Transcode = artemisSystemIniPatched && cand.encoding === 'shift_jis';
        if (luaPatchRes.changed) {
          cand.text = luaPatchRes.patched;
        }
        if ((luaPatchRes.changed || needsUtf8Transcode) && !chosenLuaKeys.has(luaKeyLower)) {
          const cleanOut = cand.text.replace(/^\uFEFF/, '');
          if (cand.source === 'pfs' && hasPfsArchives) {
            pfsPatchEntries.set(cand.relPath, Buffer.from(cleanOut, 'utf8'));
          } else if (cand.source === 'loose' && cand.fullPath) {
            if (createBackup) backupLooseFileOnce(root, cand.fullPath, manifest);
            fs.writeFileSync(cand.fullPath, cleanOut, 'utf8');
          }
          if (needsUtf8Transcode) artemisShiftJisTranscoded++;
        }
      }

      for (const target of chosenLuaTargets) {
        const combined = injectArtemisLuaHookSafely(target.text, artemisHookLua);
        if (target.source === 'pfs' && hasPfsArchives) {
          pfsPatchEntries.set(target.relPath, Buffer.from(combined, 'utf8'));
          artemisLuaPatched = true;
        } else if (target.source === 'loose' && target.fullPath) {
          if (createBackup) backupLooseFileOnce(root, target.fullPath, manifest);
          fs.writeFileSync(target.fullPath, combined, 'utf8');
          artemisLuaPatched = true;
        }
        if (artemisSystemIniPatched && target.encoding === 'shift_jis') {
          artemisShiftJisTranscoded++;
        }
      }

      // If no Lua entry was found at all (minimal test/unpacked folder), provide standalone hook file cleanly
      if (!artemisLuaPatched) {
        if (hasPfsArchives) {
          pfsPatchEntries.set('system/faptool_qol.lua', Buffer.from(artemisHookLua, 'utf8'));
          artemisLuaPatched = true;
        } else {
          const fallbackRel = 'system/faptool_qol.lua';
          const fallbackFull = path.join(root, fallbackRel);
          ensureDirTracked(root, path.dirname(fallbackFull), manifest);
          fs.writeFileSync(fallbackFull, artemisHookLua, 'utf8');
          if (!manifest.createdFiles.includes(fallbackRel)) {
            manifest.createdFiles.push(fallbackRel);
          }
          artemisLuaPatched = true;
        }
      }
    }

    if (hasPfsArchives && pfsPatchEntries.size > 0) {
      patchPfsRel = chooseNextArtemisPatchPfsRelName(
        root,
        info.pfsFiles!,
        existingManifest?.createdFiles,
      );
      const outPfs = path.join(root, patchPfsRel);
      const filesToWrite: PfsWriteFile[] = Array.from(pfsPatchEntries.entries()).map(
        ([name, data]) => ({ name, data }),
      );
      writePfsArchive(outPfs, filesToWrite, info.pfsFormat || 'pf8');
      if (!manifest.createdFiles.includes(patchPfsRel)) {
        manifest.createdFiles.push(patchPfsRel);
      }
    }
  }

  // 5c. TyranoScript: Font Size Scaling in `data/system/Config.tjs` (idempotent via original backup)
  if (info.engine === 'TyranoScript' && info.webRoot) {
    const cfgPath = path.join(info.webRoot, 'data', 'system', 'Config.tjs');
    if (fs.existsSync(cfgPath) && fs.statSync(cfgPath).isFile()) {
      const relCfg = path.relative(root, cfgPath).replace(/\\/g, '/');
      const wasPatched = manifest.patchedFiles.includes(relCfg);
      if (fontScalePct !== 100 || wasPatched) {
        const origBuf = readOriginalLooseBuffer(root, cfgPath);
        const { text: origText } = decodeScriptBuffer(origBuf);
        const scaledText = scaleTyranoConfigTjs(origText, fontScalePct);
        if (scaledText !== origText || wasPatched) {
          if (createBackup) backupLooseFileOnce(root, cfgPath, manifest);
          fs.writeFileSync(cfgPath, scaledText, 'utf8');
        }
      }
    }
  }

  // 5d. Ren'Py: Font Size Scaling via `game/z_faptool_font_scale.rpy` (cleanly removed on restore or 100%)
  if (info.engine === 'RenPy') {
    const hasGameSub =
      fs.existsSync(path.join(root, 'game')) && fs.statSync(path.join(root, 'game')).isDirectory();
    const scaleRel = hasGameSub ? 'game/z_faptool_font_scale.rpy' : 'z_faptool_font_scale.rpy';
    const scaleFull = path.join(root, scaleRel);
    if (fontScalePct !== 100) {
      ensureDirTracked(root, path.dirname(scaleFull), manifest);
      fs.writeFileSync(scaleFull, buildRenpyFontScaleRpy(fontScalePct), 'utf8');
      if (!manifest.createdFiles.includes(scaleRel)) {
        manifest.createdFiles.push(scaleRel);
      }
    } else if (manifest.createdFiles.includes(scaleRel)) {
      try {
        if (fs.existsSync(scaleFull)) fs.unlinkSync(scaleFull);
      } catch {
        // ignore
      }
      manifest.createdFiles = manifest.createdFiles.filter((f) => f !== scaleRel);
    }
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

  const localeFixed = Boolean(
    overrideTjsApplied ||
      artemisLuaPatched ||
      artemisSystemIniPatched ||
      tjsLocaleGuardsPatched > 0 ||
      localeLauncherRel,
  );

  return {
    engine: info.engine,
    files_modified: filesModified,
    strings_replaced: stringsReplaced,
    ...(patchXp3Rel ? { patch_xp3: patchXp3Rel } : {}),
    ...(patchPfsRel ? { patch_pfs: patchPfsRel } : {}),
    ...(xp3PatchedInPlace.length > 0 ? { xp3_patched_in_place: xp3PatchedInPlace } : {}),
    encrypted_xp3_files: info.encryptedXp3Files.map((p) => path.basename(p)),
    ...(localeFixed ? { locale_fixed: true } : {}),
    ...(overrideTjsApplied ? { override_tjs_applied: true } : {}),
    ...(artemisLuaPatched ? { artemis_lua_patched: true } : {}),
    ...(artemisSystemIniPatched ? { artemis_system_ini_patched: true } : {}),
    ...(artemisFontsReplaced > 0 ? { artemis_fonts_replaced: artemisFontsReplaced } : {}),
    ...(artemisShiftJisTranscoded > 0 ? { artemis_shiftjis_transcoded: artemisShiftJisTranscoded } : {}),
    ...(fontScalePct !== 100 ? { font_scale_pct: fontScalePct } : {}),
    ...(tjsLocaleGuardsPatched > 0 ? { tjs_locale_guards_patched: tjsLocaleGuardsPatched } : {}),
    ...(localeLauncherRel ? { locale_launcher: localeLauncherRel } : {}),
    ...(leConfigRel ? { le_config: leConfigRel } : {}),
    ...((info.engine === 'KiriKiri' && overrideTjsApplied) || (info.engine === 'Artemis' && artemisLuaPatched)
      ? { cg_unlock_enabled: enableCgUnlock, cg_flags_detected: cgFlagsDetected }
      : {}),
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
