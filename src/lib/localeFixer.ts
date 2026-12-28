/**
 * Commercial Japanese ADV / RPG Locale ("區碼") & Traditional Chinese Font Fixer.
 *
 * Solves the two root causes of crashes, "日本語版Windows以外では動作しません" popups,
 * mojibake menus/filenames, and missing Traditional Chinese glyphs ("□□□") in commercial
 * Japanese games (Lilith, Black Lilith, Miel, KiriKiri2/KiriKiri-Z, Artemis, WOLF RPG):
 *
 * 1. Engine-level fix (KiriKiri / KAG3 / TVP):
 *    - Generates a defensive UTF-16LE BOM `Override.tjs` that switches KAG message layers
 *      to Traditional Chinese Unicode fonts (`Microsoft JhengHei` / `Noto Sans TC` / `PMingLiU`)
 *      so Traditional Chinese renders crisply even when the executable runs under Japanese CP932.
 *    - Surgically neutralizes explicit Japanese-only Windows locale guards in `.tjs` scripts
 *      (e.g. `System.getUserDefaultLCID()`, `System.getSystemDefaultLCID()`, registry locale
 *      checks comparing against `0411` / `1041` / `932`, or `"日本語版Windows"` exit guards).
 *
 * 2. Windows OS-level Locale Emulator integration (zero-manual-config):
 *    - Auto-detects the game's primary `.exe` (excluding uninstallers/configs/updaters).
 *    - Generates `<Game>.exe.le.config` (Japanese `ja-JP`, Tokyo timezone, `RedirectRegistry`,
 *      `HookUILanguageAPI`) so Locale Emulator runs the game in full Japanese CP932 environment.
 *    - Generates a one-click `FapTool_免轉區啟動.bat` launcher inside the game folder that
 *      auto-discovers `LEProc.exe` (both FapTool-managed and system-installed).
 *    - Supports one-click official Locale Emulator (`xupefei/Locale-Emulator`) download &
 *      direct game launch from FapTool on Windows.
 */

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';

export const LOCALE_LAUNCHER_BAT_NAME = 'FapTool_免轉區啟動.bat';
export const KIRIKIRI_OVERRIDE_TJS_NAME = 'Override.tjs';

const EXCLUDED_EXE_RE =
  /^(?:unins\d*|uninstall|setup|install|config|cfg|setting|settings|option|options|crash|unitycrashhandler\d*|reporter|notification_helper|update|updater|patch|patcher|faptool|dxsetup|dxwebsetup|vcredist|vc_redist|redist|check|envcheck|savedata|manual|readme|leproc|leinstaller|legui|leupdater|nw_elf).*\.exe$/i;

export type PeArchitecture = 'x86' | 'x64' | 'unknown';

export interface LocaleEmulatorStatus {
  installed: boolean;
  le_proc_path: string;
  source: 'managed' | 'system' | 'none';
  platform_supported: boolean;
  missing_core_dlls?: string[];
  remulator_installed?: boolean;
  lr_proc_path?: string;
  system_acp?: number | null;
  utf8_beta_enabled?: boolean;
}

const LE_CORE_FILES = [
  'LEProc.exe',
  'LECommonLibrary.dll',
  'LoaderDll.dll',
  'LocaleEmulator.dll',
] as const;
const LR_CORE_FILES = [
  'LRProc.exe',
  'LRHookx32.dll',
  'LRHookx64.dll',
  'LRSubMenus.dll',
] as const;
const DOTNET_CLR_UNHANDLED_EXIT_CODES = new Set([3762504530, -532462766]);
export const LE_PROFILE_GUID = '8f3c6a21-9b7e-4d52-a10f-3e8c4b7a2d19';
const ALLOWED_LE_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

function isAllowedLeDownloadUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return ALLOWED_LE_DOWNLOAD_HOSTS.has(host) || host.endsWith('.githubusercontent.com');
  } catch {
    return false;
  }
}

/**
 * Inspects a Windows PE executable header to determine whether it is 32-bit (x86) or 64-bit (x64).
 * Locale Emulator v2.5.0.1 (`LoaderDll.dll` / `LocaleEmulator.dll`) only injects into 32-bit (x86)
 * processes; attempting to run LEProc against a 64-bit PE32+ executable fails on Windows.
 */
export function detectPeArchitecture(exePath: string): PeArchitecture {
  try {
    if (!fs.existsSync(exePath) || !fs.statSync(exePath).isFile()) return 'unknown';
    const fd = fs.openSync(exePath, 'r');
    try {
      const dos = Buffer.alloc(64);
      const nDos = fs.readSync(fd, dos, 0, 64, 0);
      if (nDos < 64 || dos[0] !== 0x4d || dos[1] !== 0x5a) return 'unknown'; // 'MZ'
      const peOffset = dos.readUInt32LE(0x3c);
      if (peOffset < 64 || peOffset > 16 * 1024 * 1024) return 'unknown';
      const peHead = Buffer.alloc(26);
      const nPe = fs.readSync(fd, peHead, 0, 26, peOffset);
      if (nPe < 26) return 'unknown';
      // Signature "PE\0\0"
      if (peHead[0] !== 0x50 || peHead[1] !== 0x45 || peHead[2] !== 0x00 || peHead[3] !== 0x00) {
        return 'unknown';
      }
      const machine = peHead.readUInt16LE(4);
      const optMagic = peHead.readUInt16LE(24);
      if (machine === 0x8664 || machine === 0xaa64 || optMagic === 0x020b) return 'x64';
      if (machine === 0x014c || optMagic === 0x010b) return 'x86';
      return 'unknown';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return 'unknown';
  }
}

function getMissingFilesInDir(dir: string, files: readonly string[]): string[] {
  const missing: string[] = [];
  for (const name of files) {
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile() || st.size <= 0) {
        missing.push(name);
      }
    } catch {
      missing.push(name);
    }
  }
  return missing;
}

function getMissingLeCoreDlls(leProcPath: string): string[] {
  return getMissingFilesInDir(path.dirname(leProcPath), LE_CORE_FILES);
}

let cachedShiftJisCharSet: Set<string> | null = null;

function getShiftJisCharSet(): Set<string> {
  if (cachedShiftJisCharSet) return cachedShiftJisCharSet;
  const set = new Set<string>();
  const dec = new TextDecoder('shift_jis');
  for (let b = 0x00; b <= 0x7e; b++) set.add(String.fromCharCode(b));
  for (let b = 0xa1; b <= 0xdf; b++) set.add(dec.decode(Uint8Array.of(b)));
  for (let lead = 0x81; lead <= 0xfc; lead++) {
    if (lead >= 0xa0 && lead <= 0xdf) continue;
    for (let trail = 0x40; trail <= 0xfc; trail++) {
      if (trail === 0x7f) continue;
      const ch = dec.decode(Uint8Array.of(lead, trail));
      if (ch.length === 1 && ch !== '\uFFFD') set.add(ch);
    }
  }
  cachedShiftJisCharSet = set;
  return set;
}

/**
 * Returns unique characters in `text` that cannot be represented in Japanese Shift-JIS (CP932)
 * — e.g. Simplified Chinese `风` (U+98CE) or Traditional Chinese chars absent from JIS X 0208.
 * Legacy KiriKiri2 / WOLF RPG executables convert file paths via CP932 and fail when these appear.
 */
export function findNonShiftJisChars(text: string): string[] {
  if (!text) return [];
  const sjis = getShiftJisCharSet();
  const seen = new Set<string>();
  const bad: string[] = [];
  for (const ch of text) {
    if (!sjis.has(ch) && !seen.has(ch)) {
      seen.add(ch);
      bad.push(ch);
    }
  }
  return bad;
}

export function isPureAsciiPath(p: string): boolean {
  return /^[\x20-\x7e]+$/.test(p);
}

let cachedWindowsAcp: { checked: boolean; acp: number | null } = { checked: false, acp: null };

/**
 * Reads Windows' global ANSI Code Page (`HKLM\SYSTEM\CurrentControlSet\Control\Nls\CodePage\ACP`).
 * Returns `acp = 65001` (`utf8_beta_enabled = true`) when Windows 10/11 "Beta: Use Unicode UTF-8
 * for worldwide language support" is turned on — a configuration that breaks classic Locale Emulator's
 * PEB NLS swap and requires `Locale Remulator` (`MultiByteToWideChar` hooking) or disabling UTF-8 Beta.
 */
export function detectWindowsSystemCodePage(
  platform: NodeJS.Platform = process.platform,
  options: { bypassCache?: boolean } = {},
): { acp: number | null; utf8_beta_enabled: boolean } {
  if (platform !== 'win32') {
    return { acp: null, utf8_beta_enabled: false };
  }
  if (!options.bypassCache && cachedWindowsAcp.checked) {
    return { acp: cachedWindowsAcp.acp, utf8_beta_enabled: cachedWindowsAcp.acp === 65001 };
  }
  let acp: number | null = null;
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'ACP'],
      { encoding: 'utf8', timeout: 3000, windowsHide: true },
    );
    const m = out.match(/\bACP\s+REG_\w+\s+(\d+)/i);
    if (m) {
      const parsed = Number.parseInt(m[1], 10);
      if (Number.isFinite(parsed) && parsed > 0) acp = parsed;
    }
  } catch {
    acp = null;
  }
  cachedWindowsAcp = { checked: true, acp };
  return { acp, utf8_beta_enabled: acp === 65001 };
}

/**
 * Checks whether a PE executable already contains an embedded Win32 application manifest.
 */
export function hasEmbeddedPeManifest(exePath: string): boolean {
  try {
    const buf = fs.readFileSync(exePath);
    return buf.includes('urn:schemas-microsoft-com:asm.v1');
  } catch {
    return false;
  }
}

/**
 * Builds a Windows 11 side-by-side manifest (`<Game>.exe.manifest`) declaring
 * `<activeCodePage>ja-JP</activeCodePage>` so Windows 11 natively grants the process
 * Shift-JIS (CP932) even when global UTF-8 Beta (CP65001) is active.
 */
export function buildJapaneseActiveCodePageManifest(exeName: string): string {
  const safeName = exeName
    .replace(/\.exe$/i, '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 48) || 'JapaneseGame';
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<assembly manifestVersion="1.0" xmlns="urn:schemas-microsoft-com:asm.v1">',
    `  <assemblyIdentity type="win32" name="FapTool.${safeName}" version="1.0.0.0" />`,
    '  <application>',
    '    <windowsSettings>',
    '      <activeCodePage xmlns="http://schemas.microsoft.com/SMI/2019/WindowsSettings">ja-JP</activeCodePage>',
    '    </windowsSettings>',
    '  </application>',
    '</assembly>',
    '',
  ].join('\r\n');
}

/**
 * Creates a zero-copy, zero-admin pure-ASCII directory link (NTFS junction on Windows,
 * symlink on POSIX tests) pointing to `targetDir`, allowing legacy Japanese engines to launch
 * cleanly when the real folder path contains non-Shift-JIS characters (e.g. `风` U+98CE) or spaces.
 */
export function ensureAsciiLaunchDir(
  targetDir: string,
  toolsDir: string,
  options: { platform?: NodeJS.Platform; prefix?: string } = {},
): { launchDir: string; usedJunction: boolean } {
  const root = path.resolve(targetDir);
  const platform = options.platform ?? process.platform;
  const prefix = options.prefix || 'g_';
  const hash = crypto.createHash('sha1').update(root.toLowerCase()).digest('hex').slice(0, 10);

  const candidateBases: string[] = [];
  const toolsLinkBase = path.join(path.resolve(toolsDir), 'locale_links');
  if (isPureAsciiPath(toolsLinkBase) && !/\s/.test(toolsLinkBase)) {
    candidateBases.push(toolsLinkBase);
  }
  const tmpLinkBase = path.join(os.tmpdir(), 'faptool_le_links');
  if (isPureAsciiPath(tmpLinkBase) && !/\s/.test(tmpLinkBase)) {
    candidateBases.push(tmpLinkBase);
  }
  if (platform === 'win32') {
    const driveRoot = path.parse(root).root;
    if (driveRoot && isPureAsciiPath(driveRoot)) {
      candidateBases.push(path.join(driveRoot, '.faptool_run'));
    }
  }
  if (candidateBases.length === 0) {
    candidateBases.push(toolsLinkBase);
  }

  for (const base of candidateBases) {
    try {
      fs.mkdirSync(base, { recursive: true });
      const linkPath = path.join(base, `${prefix}${hash}`);
      if (fs.existsSync(linkPath)) {
        try {
          const resolvedExisting = fs.realpathSync(linkPath);
          const resolvedTarget = fs.realpathSync(root);
          if (resolvedExisting.toLowerCase() === resolvedTarget.toLowerCase()) {
            return { launchDir: linkPath, usedJunction: true };
          }
        } catch {
          // stale link — recreate below
        }
        try {
          fs.rmSync(linkPath, { recursive: true, force: true });
        } catch {
          try {
            fs.unlinkSync(linkPath);
          } catch {
            continue;
          }
        }
      }
      fs.symlinkSync(root, linkPath, platform === 'win32' ? 'junction' : 'dir');
      return { launchDir: linkPath, usedJunction: true };
    } catch {
      // try next base (e.g. exFAT/FAT32 or read-only drive root)
    }
  }
  return { launchDir: root, usedJunction: false };
}

/**
 * Opens Windows Region Settings directly on the Administrative tab (`intl.cpl,,2`) where users can
 * toggle "Beta: Use Unicode UTF-8 for worldwide language support".
 */
export function openWindowsRegionSettings(
  platform: NodeJS.Platform = process.platform,
): { ok: boolean } {
  if (platform !== 'win32') {
    throw new Error('開啟 Windows 地區設定僅支援 Windows 電腦');
  }
  const child = spawn('rundll32.exe', ['shell32.dll,Control_RunDLL', 'intl.cpl,,2'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
  return { ok: true };
}

function read7BitEncodedInt(buf: Buffer, ref: { pos: number }): number | null {
  let result = 0;
  let shift = 0;
  while (true) {
    if (ref.pos >= buf.length) return null;
    const b = buf[ref.pos++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return result;
    shift += 7;
    if (shift > 35) return null;
  }
}

/**
 * Parses a .NET `System.Resources.ResourceReader` (`.resources`) binary stream starting at `base`
 * and extracts named ByteArray / Stream payloads.
 *
 * Official `Locale.Emulator.2.5.0.1.zip` does NOT ship `LECommonLibrary.dll` as a top-level file;
 * instead, `LEInstaller.exe` embeds `LECommonLibrary.dll` and `LEContextMenuHandler.dll` as .NET
 * WinForms ByteArray resources and writes them beside `LEProc.exe` on startup (`ReplaceDll()`).
 * Extracting them directly in pure TypeScript avoids launching GUI installers / UAC prompts and
 * prevents `LEProc.exe` from crashing with .NET CLR exit code `3762504530` (`0xE0434352`).
 */
export function parseDotNetByteArrayResourcesAt(
  buf: Buffer,
  base: number,
): Record<string, Buffer> | null {
  if (base < 0 || base + 24 > buf.length) return null;
  if (buf.readUInt32LE(base) !== 0xbeefcace) return null;

  const ref = { pos: base + 4 };
  const resMgrHeaderVer = buf.readInt32LE(ref.pos);
  ref.pos += 4;
  const headerSize = buf.readInt32LE(ref.pos);
  ref.pos += 4;
  if (resMgrHeaderVer <= 0 || headerSize <= 0 || headerSize > 8192) return null;
  ref.pos += headerSize;
  if (ref.pos + 12 > buf.length) return null;

  const version = buf.readInt32LE(ref.pos);
  ref.pos += 4;
  if (version !== 1 && version !== 2) return null;

  const numResources = buf.readInt32LE(ref.pos);
  ref.pos += 4;
  const numTypes = buf.readInt32LE(ref.pos);
  ref.pos += 4;
  if (numResources <= 0 || numResources > 10000 || numTypes < 0 || numTypes > 1000) return null;

  for (let i = 0; i < numTypes; i++) {
    const typeLen = read7BitEncodedInt(buf, ref);
    if (typeLen === null || typeLen < 0 || ref.pos + typeLen > buf.length) return null;
    ref.pos += typeLen;
  }

  // Align to 8-byte boundary relative to the start of the `.resources` stream
  const rel = ref.pos - base;
  const pad = (8 - (rel % 8)) % 8;
  ref.pos += pad;

  // Skip name hashes (int32 * numResources)
  ref.pos += 4 * numResources;
  if (ref.pos + 4 * numResources + 4 > buf.length) return null;

  const namePositions: number[] = [];
  for (let i = 0; i < numResources; i++) {
    namePositions.push(buf.readInt32LE(ref.pos));
    ref.pos += 4;
  }

  const dataSectionOffset = buf.readInt32LE(ref.pos);
  ref.pos += 4;
  if (dataSectionOffset < 0 || base + dataSectionOffset >= buf.length) return null;
  const nameSectionBase = ref.pos;

  const out: Record<string, Buffer> = {};
  for (let i = 0; i < numResources; i++) {
    const namePos = namePositions[i];
    if (namePos < 0 || nameSectionBase + namePos >= buf.length) return null;
    const nref = { pos: nameSectionBase + namePos };
    const nameByteLen = read7BitEncodedInt(buf, nref);
    if (nameByteLen === null || nameByteLen < 0 || nref.pos + nameByteLen + 4 > buf.length) return null;
    const name = buf.subarray(nref.pos, nref.pos + nameByteLen).toString('utf16le');
    nref.pos += nameByteLen;
    const dataOffset = buf.readInt32LE(nref.pos);
    if (dataOffset < 0 || base + dataSectionOffset + dataOffset >= buf.length) return null;

    const dref = { pos: base + dataSectionOffset + dataOffset };
    const typeCode = read7BitEncodedInt(buf, dref);
    if (typeCode === null) return null;
    // ResourceTypeCode.ByteArray = 32 (0x20), Stream = 33 (0x21)
    if (typeCode === 32 || typeCode === 33) {
      if (dref.pos + 4 > buf.length) return null;
      const byteLen = buf.readInt32LE(dref.pos);
      dref.pos += 4;
      if (byteLen <= 0 || dref.pos + byteLen > buf.length) return null;
      out[name] = Buffer.from(buf.subarray(dref.pos, dref.pos + byteLen));
    }
  }
  return out;
}

/**
 * Extracts `LECommonLibrary.dll` (and `LEContextMenuHandler.dll` when present) embedded inside
 * `LEInstaller.exe` into `leDir`, mirroring `LEInstaller`'s `ReplaceDll()` without launching a GUI.
 */
export function extractEmbeddedLeDllsFromInstaller(leDir: string): { extracted: string[] } {
  const extracted: string[] = [];
  const installerPath = path.join(path.resolve(leDir), 'LEInstaller.exe');
  if (!fs.existsSync(installerPath)) return { extracted };

  let buf: Buffer;
  try {
    buf = fs.readFileSync(installerPath);
  } catch {
    return { extracted };
  }

  const magic = Buffer.from([0xce, 0xca, 0xef, 0xbe]);
  const targets: Array<{ resName: string; fileName: string }> = [
    { resName: 'LECommonLibrary', fileName: 'LECommonLibrary.dll' },
    { resName: 'LEContextMenuHandler', fileName: 'LEContextMenuHandler.dll' },
  ];

  let pos = 0;
  while ((pos = buf.indexOf(magic, pos)) !== -1) {
    const res = parseDotNetByteArrayResourcesAt(buf, pos);
    if (res) {
      for (const { resName, fileName } of targets) {
        const payload = res[resName];
        if (!payload || payload.length < 64) continue;
        // Verify Windows PE header ('MZ')
        if (payload[0] !== 0x4d || payload[1] !== 0x5a) continue;
        const outPath = path.join(path.resolve(leDir), fileName);
        try {
          fs.writeFileSync(outPath, payload);
          if (!extracted.includes(fileName)) extracted.push(fileName);
        } catch {
          // ignore read-only system directories
        }
      }
      if (extracted.includes('LECommonLibrary.dll')) break;
    }
    pos += 4;
  }

  return { extracted };
}

export interface CommercialLocaleFixResult {
  exe_name?: string;
  le_config_rel?: string;
  launcher_bat_rel?: string;
  override_tjs_generated: boolean;
  tjs_locale_guards_patched: number;
  mojibake_filenames: string[];
  created_files: string[];
}

export const KIRIKIRI_OVERRIDE2_TJS_NAME = 'Override2.tjs';
export const KIRIKIRI_AFTERINIT_TJS_NAME = 'afterinit.tjs';
export const KIRIKIRI_AFTERINIT2_TJS_NAME = 'afterinit2.tjs';

export interface KiriKiriCgFlagSpec {
  key: string;
  value: number;
  isBitmask?: boolean;
  isArray?: boolean;
  isArray2d?: boolean;
  arrayLen?: number;
  innerLen?: number;
  subKeys?: string[];
}

export interface KiriKiriOverrideTjsOptions {
  /**
   * Relative storage mount paths (relative to `System.exePath`) to push to the top of
   * KiriKiri's LIFO `Storages.addAutoPath` search list (e.g. `["patch.xp3>", "patch.xp3>scenario/", "scenario/"]`).
   */
  autoPathMounts?: string[];
  /**
   * Injects FapTool's non-destructive KiriKiri CG / Recollection unlock toggle (hotkey `F8`,
   * press again to restore original `kag.sflags` / `global.sf` backup). Defaults to true.
   */
  enableCgUnlock?: boolean;
  /**
   * Statically scanned CG / replay / scene / clear `sf.*` flag specifications from game scripts.
   */
  cgFlags?: KiriKiriCgFlagSpec[];
  /**
   * Strict character/speaker name glossary (`source -> target`) injected into Override.tjs so dynamically
   * evaluated KAG3 speaker names (`[emb exp="f.name"]`, `[ch text="..."]`, `MessageLayer.drawText`) also obey the glossary.
   */
  nameGlossary?: Record<string, string>;
  /**
   * Dialogue & UI font size scale percentage (75–180, default 100). Designed for mobile remote play
   * (e.g. 125%–140% enlarges text & proportional line spacing; F9 cycles live in-game).
   */
  fontScalePct?: number;
}

const KIRIKIRI_GALLERY_FILE_RE =
  /(?:cg|gallery|album|replay|kaiso|kaisou|recollect|scene|hscene|h_scene|movie|anime|anim|anm|video|motion|omake|extra|bonus|memory|still|episode|chapter|theater|theatre|cinema|special|viewer|archive|(?:^|[_/-])ev(?:[_/-]|\d|\.)|cgmode|scenemode|kaisoumode|moviemode|animemode)/i;

const KIRIKIRI_STRICT_GALLERY_FILE_RE =
  /(?:cg|gallery|album|replay|kaiso|kaisou|recollect|scene|hscene|h_scene|movie|anime|anim|anm|video|motion|omake|extra|bonus|memory|still|theater|theatre|cinema|viewer|(?:^|[_/-])ev(?:[_/-]|\d|\.))/i;

// Audio/voice/config/saveload/boot files are ALWAYS denied even if they contain other tokens
// (prevents e.g. Black Lilith `sys_voice_ti.ks` `[playse storage=""]` errors).
const KIRIKIRI_ALWAYS_DENIED_FILE_RE =
  /(?:^|\/)(?:(?:sys_?|system_?)?(?:voice|sound|bgm|se|config|option|saveload|save|load)|first|macro|init)[A-Za-z0-9_-]*\.(?:ks|tjs)$/i;

// Generic sys_*/system_*/title_* files are only denied when they do NOT match gallery/replay/scene/anime/movie keywords
// (so `sys_kaisou.ks`, `sys_cg.ks`, `sys_scene.ks`, `sys_anime.ks`, `sys_movie.ks`, `sys_omake.ks` ARE scanned!).
const KIRIKIRI_DENIED_SYSTEM_FILE_RE =
  /(?:^|\/)(?:sys|system|title)[A-Za-z0-9_-]*\.(?:ks|tjs)$/i;

const KIRIKIRI_H_OR_EVENT_SCRIPT_RE =
  /(?:^|\/)(?:h|ev|event|cg|scene|scn|ero|sex|replay|kaiso|kaisou|recollect|movie|mov|mv|anime|anim|anm|video|motion|omake|extra|end|ending|ep|episode|chapter|story|route|special)[A-Za-z0-9_-]*/i;

const KIRIKIRI_CG_KEY_POSITIVE_RE =
  /(?:^|_|-)(?:cg|ev|event|still|pic|img|scene|scn|replay|rep|rec|kaiso|kaisou|recollect|recollection|movie|mov|hmovie|anime|anim|anm|ani|animation|hanime|video|vid|motion|mot|emote|live2d|spine|cutin|cut_in|clip|reel|omake|extra|clear|end|ending|true|good|bad|normal|route|hscene|h_scene|hscn|h_scn|hevent|h_ev|hev|erocg|hcg|eroscene|ero|gallery|album|memory|mem|episode|chapter|chap|scenario|story|theater|theatre|cinema|special|complete|allclear|comp|bonus|unlock|open|seen|viewed|flag_cg|flag_ev|flag_h|flag_sc|flag_mv|flag_anm|trail_)|^(?:trail_|cg|ev|still|scene|scn|replay|kaiso|kaisou|recollect|movie|mov|hmovie|anime|anim|anm|ani|hanime|video|motion|emote|live2d|spine|omake|clear|end|hscene|erocg|hcg)|^(?:ani|an|rec|sc|scn|hs|h|ep|ch|mv|mov|anm|sp|ex|op|ed)_?\d/i;

const KIRIKIRI_SF_DENY_RE =
  /^(?:bgm|se|voice|vo|sv|sound|audio|music|vol|volume|mute|master|system|sys|title|ti|text|msg|message|font|face|win|window|screen|full|fullscreen|skip|auto|autospeed|chspeed|speed|wait|cursor|mouse|pad|key|hotkey|page|tab|mode|slot|save|load|quicksave|quickload|bookmark|lang|locale|alpha|opacity|trans|effect|shake|confirm|dialog|history|backlog|version|ver|init|setup|config|cfg|opt|option|setting|aspect|zoom|scale|width|height|left|top|pos|x|y|color|size|bgmvol|sevol|voicevol|movievol|videovol|read|unread|last|prev|next|current|cur|now|select|focus|hover|btn|button|layer|index|idx|count|num|max|min|tmp|temp|debug|test|file|path|dir|storage|ext|name|play|stop|fade|loop|buf|pan|__ft_.*)$/i;

// Hard deny: audio/voice/UI/config keys and media-player config keys (e.g. movie_vol, movie_skip,
// movie_storage) must NEVER be mutated by F8 unlock — even inside gallery/scene/movie scripts
// (prevents e.g. Lilith `sys_voice_ti.ks` `[playse storage=""]` errors).
const KIRIKIRI_SF_HARD_DENY_PART_RE =
  /(?:voice|bgm|sound|audio|music|volume|mute|font|window|fullscreen|speed|cursor|mouse|hotkey|config|setting|option|quicksave|bookmark|backlog|history|storage|sys_voice|title_voice|(?:title|bg|back)_?(?:bg|img|image|cg|num|no|idx|id|type|ver|kind|pat|pattern|change|chg|sel|select)|(?:movie|video|anime|anim)_?(?:vol|mute|skip|stop|loop|file|path|dir|ext|buf|size|width|height|quality|enable|disable|off|on)|(?:no|skip|disable|mute)_?(?:movie|video|anime|anim))|(?:^|_|-)(?:vo|sv|se|vol|ti|save|load|slot|page|tab|lang|locale|text|msg|auto|skip|wait|stop|fade|loop|buf|pan|file|path|dir|ext|name|btn|button|layer|index|idx|select|focus|hover|last|prev|next|cur|now|tmp|temp|debug|test|alpha|opacity|confirm|width|height|margin|padding|color|size|init|setup|ver|version|screen|scale|zoom|aspect|pos|left|top)(?:$|_|-)/i;

// Context-sensitive system tokens: blocked unless paired with an explicit CG/scene/kaisou/anime/movie/omake/clear token
// (allows `sf.kaisou_mode`, `sf.scene_mode`, `sf.anime_mode`, `sf.sys_clear`, `sf.sys_cg_01`, `sf.title_clear`, `sf.scene_play_01`
// while still blocking `sf.screen_mode`, `sf.skip_mode`, `sf.sys_init`, `sf.title_bgm`, `sf.play_count`).
const KIRIKIRI_SF_CONTEXT_SYS_PART_RE = /(?:^|_|-)(?:sys|system|title|mode|play)(?:$|_|-)/i;

function isSafeKiriKiriCgFlagKey(key: string, fromGalleryFile: boolean): boolean {
  const k = key.trim();
  if (!k || k.length < 2 || k.length > 96) return false;
  if (!/^[A-Za-z0-9_.\-/]+$/.test(k)) return false;
  if (KIRIKIRI_SF_DENY_RE.test(k)) return false;
  if (KIRIKIRI_SF_HARD_DENY_PART_RE.test(k)) return false;
  const isPositive = KIRIKIRI_CG_KEY_POSITIVE_RE.test(k);
  if (KIRIKIRI_SF_CONTEXT_SYS_PART_RE.test(k) && !isPositive) return false;
  if (fromGalleryFile) {
    // Inside explicit gallery/kaisou/scene/anime/movie/omake scripts, also allow character-named
    // or short custom flags (e.g. `sf.naomi_h1`, `sf.lity_01`, `sf.s01`, `sf.a01`, `sf.m01`).
    return true;
  }
  return isPositive;
}

function isSafeKiriKiriSubDictKey(subKey: string): boolean {
  const k = subKey.trim();
  if (!k || k.length < 2 || k.length > 96) return false;
  if (!/^[A-Za-z0-9_.\-/]+$/.test(k)) return false;
  if (KIRIKIRI_SF_DENY_RE.test(k)) return false;
  if (KIRIKIRI_SF_HARD_DENY_PART_RE.test(k)) return false;
  return true;
}

function isStringOrMediaSfContext(text: string, matchIndex: number, matchLen: number): boolean {
  const head = text.slice(Math.max(0, matchIndex - 64), matchIndex);
  const tail = text.slice(matchIndex + matchLen, Math.min(text.length, matchIndex + matchLen + 32));
  if (/^\s*(?:=|===|==|!==|!=|\+=|\+)\s*["']/.test(tail)) return true;
  if (/["']\s*\+\s*[\(\s]*(?:string\s*\(\s*)?$/.test(head)) return true;
  if (/\b(?:storage|file|graphic|voice|bgm|se|video|movie)\s*=\s*["']?&[^"'\]\r\n]*$/i.test(head)) return true;
  return false;
}

function parseComparisonTargetValue(tail: string): { value: number; isBitmask?: boolean } {
  // Bitmask checks / assignments: `sf.scene_bits & (1 << 5)`, `sf.movie_flag |= 0x10`, `sf.cg_mask & 8`
  const shiftM = /^\s*(?:&|\|=)\s*\(?\s*1\s*<<\s*(\d{1,2})\s*\)?/.exec(tail);
  if (shiftM) {
    const bit = Number.parseInt(shiftM[1], 10);
    if (bit >= 0 && bit <= 30) {
      return { value: 1 << bit, isBitmask: true };
    }
  }
  const maskM = /^\s*(?:&|\|=)\s*(0x[0-9a-fA-F]{1,8}|\d{1,10})\b/.exec(tail);
  if (maskM) {
    const raw = maskM[1];
    const n = raw.startsWith('0x') || raw.startsWith('0X') ? Number.parseInt(raw.slice(2), 16) : Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0 && n <= 0x7fffffff) {
      return { value: n, isBitmask: true };
    }
  }
  const m = /^\s*(===|==|>=|>)\s*(\d+)/.exec(tail);
  if (!m) return { value: 1 };
  const op = m[1];
  const n = Number.parseInt(m[2], 10);
  if (!Number.isFinite(n) || n < 0 || n > 999) return { value: 1 };
  if (op === '>') return { value: Math.min(999, n + 1) };
  return { value: Math.max(1, n) };
}

/**
 * Scans KiriKiri `.ks` / `.tjs` scripts (plus optional asset filenames from XP3/folders) to extract
 * CG, gallery, replay, scene, KAG3 `trail_*`, and clear flags stored under `sf` (`kag.sflags`)
 * while strictly excluding system settings (volume, font, window, speed, etc.).
 */
export function scanKiriKiriCgFlagsFromScripts(
  scripts: Array<{ name: string; content: string }>,
  maxFlags = 1800,
  assetFileNames: string[] = [],
): KiriKiriCgFlagSpec[] {
  const flagMap = new Map<string, KiriKiriCgFlagSpec>();
  const poisonedNonFlagKeys = new Set<string>();
  const dynamicPrefixes = new Set<string>();
  const dynamicDictNames = new Set<string>();
  const galleryAssetBases = new Set<string>();
  const priorityTrailCandidates: string[] = [];
  const generalTrailCandidates: string[] = [];

  const recordScalar = (
    key: string,
    parsed: number | { value: number; isBitmask?: boolean },
    fromGallery: boolean,
  ) => {
    if (!isSafeKiriKiriCgFlagKey(key, fromGallery)) return;
    if (flagMap.size >= maxFlags && !flagMap.has(key)) return;
    const prev = flagMap.get(key);
    if (prev && (prev.isArray || (prev.subKeys && prev.subKeys.length > 0))) return;
    const isBitmask = typeof parsed === 'object' && Boolean(parsed.isBitmask);
    const rawVal = typeof parsed === 'object' ? parsed.value : parsed;
    const nextVal = isBitmask
      ? Math.max(1, Math.min(0x7fffffff, Math.round(rawVal || 1)))
      : Math.max(1, Math.min(999, Math.round(rawVal || 1)));
    if (!prev) {
      flagMap.set(key, { key, value: nextVal, ...(isBitmask ? { isBitmask: true } : {}) });
    } else if (isBitmask) {
      flagMap.set(key, { key, value: (prev.value | nextVal) >>> 0, isBitmask: true });
    } else if (nextVal > prev.value) {
      flagMap.set(key, { key, value: nextVal, ...(prev.isBitmask ? { isBitmask: true } : {}) });
    }
  };

  const recordArray = (
    key: string,
    index: number,
    parsed: number | { value: number; isBitmask?: boolean },
    fromGallery: boolean,
  ) => {
    if (!isSafeKiriKiriCgFlagKey(key, fromGallery)) return;
    if (!Number.isFinite(index) || index < 0 || index > 511) return;
    if (flagMap.size >= maxFlags && !flagMap.has(key)) return;
    const prev = flagMap.get(key);
    if (prev && prev.isArray2d) return;
    const neededLen = Math.min(512, index + 1);
    const isBitmask = typeof parsed === 'object' && Boolean(parsed.isBitmask);
    const rawVal = typeof parsed === 'object' ? parsed.value : parsed;
    const nextVal = isBitmask
      ? Math.max(1, Math.min(0x7fffffff, Math.round(rawVal || 1)))
      : Math.max(1, Math.min(999, Math.round(rawVal || 1)));
    flagMap.set(key, {
      key,
      value: isBitmask && prev ? ((prev.value | nextVal) >>> 0) : Math.max(prev?.value || 1, nextVal),
      ...(isBitmask || prev?.isBitmask ? { isBitmask: true } : {}),
      isArray: true,
      arrayLen: Math.max(prev?.arrayLen || 0, neededLen),
    });
  };

  const recordArray2d = (
    key: string,
    outerIdx: number,
    innerIdx: number,
    parsed: number | { value: number; isBitmask?: boolean },
    fromGallery: boolean,
  ) => {
    if (!isSafeKiriKiriCgFlagKey(key, fromGallery)) return;
    if (!Number.isFinite(outerIdx) || outerIdx < 0 || outerIdx > 255) return;
    if (!Number.isFinite(innerIdx) || innerIdx < 0 || innerIdx > 255) return;
    if (flagMap.size >= maxFlags && !flagMap.has(key)) return;
    const prev = flagMap.get(key);
    const neededOuter = Math.min(256, outerIdx + 1);
    const neededInner = Math.min(256, innerIdx + 1);
    const isBitmask = typeof parsed === 'object' && Boolean(parsed.isBitmask);
    const rawVal = typeof parsed === 'object' ? parsed.value : parsed;
    const nextVal = isBitmask
      ? Math.max(1, Math.min(0x7fffffff, Math.round(rawVal || 1)))
      : Math.max(1, Math.min(999, Math.round(rawVal || 1)));
    flagMap.set(key, {
      key,
      value: isBitmask && prev ? ((prev.value | nextVal) >>> 0) : Math.max(prev?.value || 1, nextVal),
      ...(isBitmask || prev?.isBitmask ? { isBitmask: true } : {}),
      isArray: true,
      isArray2d: true,
      arrayLen: Math.max(prev?.arrayLen || 0, neededOuter),
      innerLen: Math.max(prev?.innerLen || 0, neededInner),
    });
  };

  const recordDictSubKey = (
    dictKey: string,
    subKey: string,
    parsed: number | { value: number; isBitmask?: boolean },
    fromGallery: boolean,
  ) => {
    if (!isSafeKiriKiriCgFlagKey(dictKey, fromGallery)) return;
    if (!isSafeKiriKiriSubDictKey(subKey)) return;
    if (flagMap.size >= maxFlags && !flagMap.has(dictKey)) return;
    const prev = flagMap.get(dictKey);
    if (prev && prev.isArray) return;
    const nextSubs = prev?.subKeys ? [...prev.subKeys] : [];
    if (nextSubs.length >= 600) return;
    if (!nextSubs.includes(subKey)) nextSubs.push(subKey);
    const isBitmask = typeof parsed === 'object' && Boolean(parsed.isBitmask);
    const rawVal = typeof parsed === 'object' ? parsed.value : parsed;
    const nextVal = isBitmask
      ? Math.max(1, Math.min(0x7fffffff, Math.round(rawVal || 1)))
      : Math.max(1, Math.min(999, Math.round(rawVal || 1)));
    flagMap.set(dictKey, {
      key: dictKey,
      value: isBitmask && prev ? ((prev.value | nextVal) >>> 0) : Math.max(prev?.value || 1, nextVal),
      ...(isBitmask || prev?.isBitmask ? { isBitmask: true } : {}),
      subKeys: nextSubs,
    });
  };

  let usesKagTrail = false;

  for (const sc of scripts) {
    const text = sc.content || '';
    if (!text || text.length > 2_000_000) continue;
    const normName = (sc.name || '').replace(/\\/g, '/');
    const isAlwaysDenied = KIRIKIRI_ALWAYS_DENIED_FILE_RE.test(normName);
    const fromGallery = !isAlwaysDenied && KIRIKIRI_GALLERY_FILE_RE.test(normName);
    const fromStrictGallery = !isAlwaysDenied && KIRIKIRI_STRICT_GALLERY_FILE_RE.test(normName);
    const isDeniedSysFile = isAlwaysDenied || (!fromGallery && KIRIKIRI_DENIED_SYSTEM_FILE_RE.test(normName));
    const isKsFile = /\.ks$/i.test(normName);

    if (/\btrail_|\bautoRecordPageShowing\s*=\s*true\b/.test(text)) {
      usesKagTrail = true;
    }

    let m: RegExpExecArray | null;

    // 1. Sub-dictionary string-key form: sf.cg["ev01a"], kag.sflags.movie['op01'], sf["scene"]["h01"]
    const subDictDotRe =
      /\b(?:sf|kag\.sflags)\.([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*(["'])([^"'\r\n]{2,96})\2\s*\]/g;
    while ((m = subDictDotRe.exec(text)) !== null) {
      const dictKey = m[1];
      const subKey = m[3];
      const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 28);
      recordDictSubKey(dictKey, subKey, parseComparisonTargetValue(tail), fromGallery);
    }

    const subDictBrRe =
      /\b(?:sf|kag\.sflags)\[\s*(["'])([A-Za-z_][A-Za-z0-9_]*)\1\s*\]\s*\[\s*(["'])([^"'\r\n]{2,96})\3\s*\]/g;
    while ((m = subDictBrRe.exec(text)) !== null) {
      const dictKey = m[2];
      const subKey = m[4];
      const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 28);
      recordDictSubKey(dictKey, subKey, parseComparisonTargetValue(tail), fromGallery);
    }

    // 2a. 2D Integer Array form: sf.cg[0][1], sf.scene[2][0], sf.anime[1][3]
    const arr2dRe = /\b(?:sf|kag\.sflags)\.([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*(\d{1,3})\s*\]\s*\[\s*(\d{1,3})\s*\]/g;
    while ((m = arr2dRe.exec(text)) !== null) {
      const key = m[1];
      const outerIdx = Number.parseInt(m[2], 10);
      const innerIdx = Number.parseInt(m[3], 10);
      const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 28);
      recordArray2d(key, outerIdx, innerIdx, parseComparisonTargetValue(tail), fromGallery);
    }

    // 2b. 1D Integer Array form: sf.cg[12], sf.kaisou[3], sf.movie[2], kag.sflags.ev[3] == 1
    const arrRe = /\b(?:sf|kag\.sflags)\.([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*(\d{1,3})\s*\]/g;
    while ((m = arrRe.exec(text)) !== null) {
      const key = m[1];
      const idx = Number.parseInt(m[2], 10);
      const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 28);
      if (/^\s*\[/.test(tail)) continue; // handled as 2D array above
      recordArray(key, idx, parseComparisonTargetValue(tail), fromGallery);
    }

    // 3. Dot scalar form: sf.cg_01, sf.scene_01, sf.movie_01, sf.anime_01, sf.clear, sf.scene_bits & 0x04
    const dotRe = /\b(?:sf|kag\.sflags)\.([A-Za-z_][A-Za-z0-9_]*)(?!\s*\()/g;
    while ((m = dotRe.exec(text)) !== null) {
      const key = m[1];
      const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 28);
      if (/^\s*\[/.test(tail)) continue; // handled as array or sub-dictionary above
      if (isStringOrMediaSfContext(text, m.index, m[0].length)) {
        poisonedNonFlagKeys.add(key);
        continue;
      }
      recordScalar(key, parseComparisonTargetValue(tail), fromGallery);
    }

    // 4. Bracket string key form: sf["cg_01"], sf['trail_ep01_start'], sf["movie_01"], kag.sflags["anime01"]
    const brRe = /\b(?:sf|kag\.sflags)\[\s*(["'])([^"'\r\n]{2,96})\1\s*\]/g;
    while ((m = brRe.exec(text)) !== null) {
      const key = m[2];
      const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 28);
      if (/^\s*\[/.test(tail)) continue; // handled as sub-dictionary above
      if (isStringOrMediaSfContext(text, m.index, m[0].length)) {
        poisonedNonFlagKeys.add(key);
        continue;
      }
      recordScalar(key, parseComparisonTargetValue(tail), fromGallery);
    }

    // 5. Dynamic prefix / dynamic sub-dictionary templates inside macros (e.g. sf['cg_' + mp.storage] = 1, sf.movie[mp.file] = 1)
    const dynPrefixRe = /\b(?:sf|kag\.sflags)\[\s*(["'])([A-Za-z0-9_]{2,24})\1\s*\+/g;
    while ((m = dynPrefixRe.exec(text)) !== null) {
      const pfx = m[2];
      if (!KIRIKIRI_SF_HARD_DENY_PART_RE.test(pfx)) {
        dynamicPrefixes.add(pfx);
      }
    }
    const dynDictRe =
      /\b(?:sf|kag\.sflags)\.([A-Za-z_][A-Za-z0-9_]*)\[\s*(?:mp\.|f\.|tf\.)?[A-Za-z_][A-Za-z0-9_.]*\s*\]/g;
    while ((m = dynDictRe.exec(text)) !== null) {
      if (isSafeKiriKiriCgFlagKey(m[1], true)) {
        dynamicDictNames.add(m[1]);
      }
    }

    // 6. Gallery / Scene Replay / Animation Replay macro attributes:
    //    flag="cg_01", storage="ev01a.png", storage="mv01.mpg", storage="h01.ks" target="*scene1"
    if (fromStrictGallery) {
      const attrFlagRe = /\b(?:flag|sflag|cond_flag|unlock_flag)\s*=\s*(["']?)([A-Za-z0-9_]{2,64})\1/gi;
      while ((m = attrFlagRe.exec(text)) !== null) {
        const cleaned = m[2].replace(/^sf\./i, '');
        recordScalar(cleaned, 1, true);
      }
      const attrStorageRe =
        /\b(?:storage|file|graphic|cg|ev|image|img|pic|still|movie|video|anime|scene)\s*=\s*(["'])([A-Za-z0-9_-]{3,48})(?:\.(?:png|jpg|jpeg|bmp|tlg|webp|mpg|mpeg|wmv|mp4|webm|avi|ogv|swf|asd|ks))?\1/gi;
      while ((m = attrStorageRe.exec(text)) !== null) {
        const base = m[2];
        if (/^(?:cg|ev|still|h|ero|scene|scn|kaisou|replay|pic|img|mv|mov|movie|anm|anim|anime|vid|video|op|ed)[A-Za-z0-9_-]*\d/i.test(base)) {
          galleryAssetBases.add(base);
        }
      }
      // Capture direct scene replay jumps in kaisou/replay menus: storage="h01.ks" target="*scene1"
      const replayJumpRe =
        /\bstorage\s*=\s*(["'])([A-Za-z0-9_-]{2,48})(?:\.ks)?\1[^\r\n\]]{0,120}\btarget\s*=\s*(["'])\*([A-Za-z0-9_]{1,48})\3/gi;
      while ((m = replayJumpRe.exec(text)) !== null) {
        const scBase = m[2].toLowerCase();
        const lbl = m[4];
        if (!KIRIKIRI_SF_HARD_DENY_PART_RE.test(scBase)) {
          priorityTrailCandidates.push(`trail_${scBase}_${lbl}`);
        }
      }
    }

    // 7. KAG3 autoRecordPageShowing label trails (`sf.trail_<storageBase>_<label>`)
    if (isKsFile && !isDeniedSysFile) {
      const baseRaw = path.posix.basename(normName).replace(/\.ks$/i, '').toLowerCase();
      if (
        baseRaw &&
        /^[a-z0-9_-]+$/.test(baseRaw) &&
        !/^(?:first|macro|sub|init|config|option|saveload|sys|title|menu|voice|sound|bgm|se|save|load)/i.test(baseRaw) &&
        !KIRIKIRI_SF_HARD_DENY_PART_RE.test(baseRaw)
      ) {
        const isPriorityScene = KIRIKIRI_H_OR_EVENT_SCRIPT_RE.test(normName) || fromGallery;
        const labelRe = /^\*([A-Za-z0-9_]{1,48})/gm;
        while ((m = labelRe.exec(text)) !== null) {
          const trailKey = `trail_${baseRaw}_${m[1]}`;
          if (isPriorityScene) {
            if (priorityTrailCandidates.length < 600) priorityTrailCandidates.push(trailKey);
          } else if (generalTrailCandidates.length < 800) {
            generalTrailCandidates.push(trailKey);
          }
        }
      }
    }
  }

  // Incorporate CG/event image AND animation/movie/asd basenames from archive/folder listings
  for (const rawAsset of assetFileNames) {
    const norm = rawAsset.replace(/\\/g, '/');
    const isImg = /\.(?:png|jpg|jpeg|bmp|tlg|webp)$/i.test(norm);
    const isAnimOrVideo = /\.(?:mpg|mpeg|wmv|mp4|webm|avi|ogv|swf|asd)$/i.test(norm);
    if (!isImg && !isAnimOrVideo) continue;
    const base = path.posix.basename(norm).replace(/\.[^.]+$/, '');
    if (
      /(?:^|\/)(?:evimage|cg|cgimage|event|still|movie|video|anime|anim|anm|motion|scene|hscene|kaisou|replay)\//i.test(norm) ||
      /^(?:ev|cg|still|hcg|erocg|mv|mov|movie|anm|anim|anime|hanime|vid|video|hscene|scene|scn|kaisou|replay)[_-]?\d{1,4}/i.test(base) ||
      (isAnimOrVideo && /^[A-Za-z0-9_-]{3,48}$/.test(base) && !KIRIKIRI_SF_HARD_DENY_PART_RE.test(base))
    ) {
      if (galleryAssetBases.size < 550 && /^[A-Za-z0-9_-]{3,48}$/.test(base)) {
        galleryAssetBases.add(base);
      }
    }
  }

  // Materialize gallery/scene/movie/animation asset basename flags into detected prefixes, sub-dictionaries, and direct keys
  for (const base of galleryAssetBases) {
    for (const baseVariant of new Set([base, base.toLowerCase(), base.toUpperCase()])) {
      if (dynamicPrefixes.size > 0) {
        for (const pfx of dynamicPrefixes) {
          recordScalar(`${pfx}${baseVariant}`, 1, true);
        }
      }
      if (dynamicDictNames.size > 0) {
        for (const dk of dynamicDictNames) {
          recordDictSubKey(dk, baseVariant, 1, true);
        }
      }
      // Many KiriKiri games directly check `sf[storage]` (e.g. `sf["ev01a"] = 1`, `sf["mv01"] = 1`, `sf["anime01"] = 1`)
      if (/^(?:ev|cg|still|hcg|erocg|scene|scn|hscene|kaisou|replay|mv|mov|movie|anm|anim|anime|hanime|vid|video)[A-Za-z0-9_-]*\d/i.test(baseVariant)) {
        recordScalar(baseVariant, 1, true);
      }
    }
  }

  // Materialize KAG3 label trail flags (`sf.trail_<script>_<label>`):
  // Always include priority H/scene/replay/movie trails so scene replays unlock even when >= 40 CG flags exist.
  let addedTrails = 0;
  for (const tk of priorityTrailCandidates) {
    if (addedTrails >= 450 || flagMap.size >= maxFlags) break;
    if (!flagMap.has(tk)) {
      recordScalar(tk, 1, false);
      addedTrails++;
    }
  }
  if (usesKagTrail || flagMap.size < 40) {
    for (const tk of generalTrailCandidates) {
      if (addedTrails >= 450 || flagMap.size >= maxFlags) break;
      if (!flagMap.has(tk)) {
        recordScalar(tk, 1, false);
        addedTrails++;
      }
    }
  }

  // Purge any key observed in a string/media/audio expression anywhere across the game scripts
  for (const pk of poisonedNonFlagKeys) {
    flagMap.delete(pk);
  }

  return Array.from(flagMap.values()).sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Generates a 100% pure-TJS2 KiriKiri2 / KiriKiri-Z `Override.tjs` / `Override2.tjs` / `afterinit.tjs` / `afterinit2.tjs`:
 *
 * CRITICAL TJS2 Engine Rules Enforced Here:
 * 1. TJS2 has NO lexical closures over local `var` variables — ALL state & functions referenced across callbacks
 *    MUST reside on `global.__ft_*` (or `this.*` via `incontextof`), never on enclosing local `var`s.
 * 2. TJS2 `typeof` returns capitalized `"String"`, `"Integer"`, `"Real"`, `"Object"`, and lowercase `"void"` / `"undefined"`;
 *    missing `Dictionary` (`%[]`) keys evaluate to `void` (`dic[k] === void`, `typeof dic[k] == "void"`).
 * 3. TJS2 `instanceof` requires a quoted class-name string (`x instanceof "Array"`, `x instanceof "Dictionary"`).
 * 4. `System.addContinuousHandler` runs at Win32 message-pump idle speed (thousands of ticks/sec), so deferred
 *    KAG startup checks use wall-clock `System.getTickCount()`, while persistent `System.getKeyState(0x77)` (`VK_F8`)
 *    + `Window.onKeyDown` (with 300ms debounce) guarantee `F8` works in KAG3, KiriKiri-Z, custom `Window` games,
 *    and mobile remote desktop streaming alike.
 */
export function buildKiriKiriTcFontOverrideTjs(options: KiriKiriOverrideTjsOptions = {}): string {
  const mounts = (options.autoPathMounts || [])
    .map((m) => m.replace(/\\/g, '/').replace(/^\/+/, '').trim())
    .filter((m) => m.length > 0 && !/["\r\n]/.test(m));

  const autoPathLines: string[] = [];
  if (mounts.length > 0) {
    autoPathLines.push(
      '  if (typeof global.__ft_autoPathMounted == "undefined") {',
      '    global.__ft_autoPathMounted = 1;',
      '    if (typeof Storages != "undefined" && typeof System != "undefined" && typeof Storages.addAutoPath != "undefined") {',
    );
    for (const m of mounts) {
      const archiveName = m.includes('>') ? m.slice(0, m.indexOf('>')) : '';
      if (archiveName) {
        autoPathLines.push(
          `      try { if (Storages.isExistentStorage(System.exePath + "${archiveName}")) Storages.addAutoPath(System.exePath + "${m}"); } catch (e) {}`,
        );
      } else {
        autoPathLines.push(
          `      try { Storages.addAutoPath(System.exePath + "${m}"); } catch (e) {}`,
        );
      }
    }
    autoPathLines.push('    }', '  }');
  }

  const escTjsStr = (s: string) =>
    s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n');

  const nameGlossaryLines: string[] = [];
  const rawGlossaryEntries = Object.entries(options.nameGlossary || {})
    .map(([k, v]) => [k.trim(), v.trim()] as [string, string])
    .filter(([k, v]) => k.length >= 1 && v.length >= 1 && k !== v && k.length <= 60 && v.length <= 80);

  if (rawGlossaryEntries.length > 0) {
    const dicEntries: string[] = [];
    const seenKeys = new Set<string>();
    const pushPair = (k: string, v: string) => {
      if (seenKeys.has(k) || seenKeys.size >= 1200) return;
      seenKeys.add(k);
      dicEntries.push(`"${escTjsStr(k)}"=>"${escTjsStr(v)}"`);
    };
    for (const [k, v] of rawGlossaryEntries.slice(0, 400)) {
      pushPair(k, v);
      if (!/^[【［〖]/.test(k) && !/^[【［〖]/.test(v)) {
        pushPair(`【${k}】`, `【${v}】`);
        pushPair(`［${k}］`, `［${v}］`);
      }
    }
    nameGlossaryLines.push(
      '  // ---- FapTool KiriKiri Runtime Glossary Name Hook (Pure TJS2) ----',
      '  if (typeof global.__ft_nameGlossary == "undefined") {',
      `    global.__ft_nameGlossary = %[${dicEntries.join(',')}];`,
      '    global.__ft_embTmp = "";',
      '    global.__ft_trName = function(s) {',
      '      if (typeof s != "String" || s.length < 1 || s.length > 80) return s;',
      '      var direct = global.__ft_nameGlossary[s];',
      '      if (direct !== void) return direct;',
      '      return s;',
      '    };',
      '    global.__ft_hookLayerDrawText = function(layers) {',
      '      if (layers === void || layers === null || typeof layers != "Object") return;',
      '      for (var i = 0; i < layers.count; i++) {',
      '        try {',
      '          var ml = layers[i];',
      '          if (ml === void || ml === null || typeof ml.drawText == "undefined" || ml.drawText === void) continue;',
      '          if (typeof ml.__ft_drawTextHooked != "undefined" && ml.__ft_drawTextHooked == 1) continue;',
      '          ml.__ft_origDrawText = ml.drawText;',
      '          ml.__ft_drawTextHooked = 1;',
      '          ml.drawText = function(args*) {',
      '            if (args.count >= 3 && typeof args[2] == "String" && args[2].length >= 2) {',
      '              var tr = global.__ft_trName(args[2]);',
      '              if (tr !== void && tr != args[2]) args[2] = tr;',
      '            }',
      '            return this.__ft_origDrawText(args*);',
      '          } incontextof ml;',
      '        } catch (e) {}',
      '      }',
      '    };',
      '    global.__ft_hookNameGlossary = function(k) {',
      '      try {',
      '        if (k === void || k === null || typeof k != "Object") return;',
      '        if (typeof k.fore != "undefined" && k.fore !== void && k.fore !== null && typeof k.fore.messages != "undefined") {',
      '          global.__ft_hookLayerDrawText(k.fore.messages);',
      '        }',
      '        if (typeof k.back != "undefined" && k.back !== void && k.back !== null && typeof k.back.messages != "undefined") {',
      '          global.__ft_hookLayerDrawText(k.back.messages);',
      '        }',
      '        if (typeof k.tagHandlers == "undefined" || k.tagHandlers === void || k.tagHandlers === null) return;',
      '        if (typeof k.__ft_nameTagsHooked != "undefined" && k.__ft_nameTagsHooked == 1) return;',
      '        k.__ft_nameTagsHooked = 1;',
      '        var th = k.tagHandlers;',
      '        if (typeof th.emb != "undefined" && th.emb !== void) {',
      '          global.__ft_origTagEmb = th.emb;',
      '          th.emb = function(elm) {',
      '            if (elm !== void && elm !== null && elm.exp !== void && typeof elm.exp == "String") {',
      '              try {',
      '                var v = Scripts.eval(elm.exp);',
      '                if (typeof v == "String" && v.length >= 1) {',
      '                  var tr = global.__ft_trName(v);',
      '                  if (tr !== void && tr != v) {',
      '                    global.__ft_embTmp = tr;',
      '                    var ne = %[];',
      '                    var ep = [];',
      '                    ep.assign(elm);',
      '                    for (var ei = 0; ei < ep.count; ei += 2) ne[ep[ei]] = ep[ei + 1];',
      '                    ne.exp = "global.__ft_embTmp";',
      '                    return global.__ft_origTagEmb(ne);',
      '                  }',
      '                }',
      '              } catch (e) {}',
      '            }',
      '            return global.__ft_origTagEmb(elm);',
      '          };',
      '        }',
      '        if (typeof th.ch != "undefined" && th.ch !== void) {',
      '          global.__ft_origTagCh = th.ch;',
      '          th.ch = function(elm) {',
      '            if (elm !== void && elm !== null && elm.text !== void && typeof elm.text == "String" && elm.text.length >= 2) {',
      '              var tr = global.__ft_trName(elm.text);',
      '              if (tr !== void && tr != elm.text) {',
      '                var ne = %[];',
      '                var ep = [];',
      '                ep.assign(elm);',
      '                for (var ei = 0; ei < ep.count; ei += 2) ne[ep[ei]] = ep[ei + 1];',
      '                ne.text = tr;',
      '                return global.__ft_origTagCh(ne);',
      '              }',
      '            }',
      '            return global.__ft_origTagCh(elm);',
      '          };',
      '        }',
      '      } catch (e) {}',
      '    };',
      '  }',
    );
  }

  const enableCgUnlock = options.enableCgUnlock !== false;
  const cgFlags = Array.isArray(options.cgFlags) ? options.cgFlags : [];
  const cgUnlockLines: string[] = [];

  if (enableCgUnlock) {
    const scalarSpecs = cgFlags
      .filter((f) => !f.isArray && !f.isArray2d && (!f.subKeys || f.subKeys.length === 0))
      .slice(0, 1400)
      .map((f) => `["${escTjsStr(f.key)}",${Math.max(1, Math.round(f.value || 1))},${f.isBitmask ? 1 : 0}]`);
    const arraySpecs = cgFlags
      .filter((f) => f.isArray && !f.isArray2d && (f.arrayLen || 0) > 0)
      .slice(0, 150)
      .map(
        (f) =>
          `["${escTjsStr(f.key)}",${Math.min(512, Math.max(1, Math.round(f.arrayLen || 1)))},${Math.max(1, Math.round(f.value || 1))},${f.isBitmask ? 1 : 0}]`,
      );
    const array2dSpecs = cgFlags
      .filter((f) => f.isArray2d && (f.arrayLen || 0) > 0 && (f.innerLen || 0) > 0)
      .slice(0, 100)
      .map(
        (f) =>
          `["${escTjsStr(f.key)}",${Math.min(256, Math.max(1, Math.round(f.arrayLen || 1)))},${Math.min(256, Math.max(1, Math.round(f.innerLen || 1)))},${Math.max(1, Math.round(f.value || 1))},${f.isBitmask ? 1 : 0}]`,
      );
    const dictSpecs: string[] = [];
    for (const f of cgFlags) {
      if (!f.subKeys || f.subKeys.length === 0) continue;
      if (dictSpecs.length >= 120) break;
      const subArr = f.subKeys
        .slice(0, 500)
        .map((sk) => `"${escTjsStr(sk)}"`)
        .join(',');
      dictSpecs.push(`["${escTjsStr(f.key)}",[${subArr}],${Math.max(1, Math.round(f.value || 1))}]`);
    }

    cgUnlockLines.push(
      '  // ---- FapTool KiriKiri Safe CG / Scene / Animation Unlock (Pure TJS2, Hotkey F8 toggle & restore) ----',
      '  if (typeof global.__ft_cgHookInstalled == "undefined") {',
      '    global.__ft_cgHookInstalled = 1;',
      `    global.__ft_cgScalarFlags = [${scalarSpecs.join(',')}];`,
      `    global.__ft_cgArrayFlags = [${arraySpecs.join(',')}];`,
      `    global.__ft_cgArray2dFlags = [${array2dSpecs.join(',')}];`,
      `    global.__ft_cgDictFlags = [${dictSpecs.join(',')}];`,
      '    global.__ft_cgBackup = %[];',
      '    global.__ft_cgExisted = %[];',
      '    global.__ft_cgOrigCaption = "";',
      '    global.__ft_lastToggleTick = 0;',
      '    global.__ft_f8PrevDown = 0;',
      '    global.__ft_toastLayer = void;',
      '    global.__ft_toastExpireTick = 0;',
      '',
      '    global.__ft_getMainWin = function() {',
      '      try { if (typeof kag !== "undefined" && kag !== void && kag !== null && typeof kag == "Object") return kag; } catch (e) {}',
      '      try { if (typeof global.kag != "undefined" && global.kag !== void && global.kag !== null && typeof global.kag == "Object") return global.kag; } catch (e) {}',
      '      try { if (typeof Window != "undefined" && typeof Window.mainWindow != "undefined" && Window.mainWindow !== void && Window.mainWindow !== null) return Window.mainWindow; } catch (e) {}',
      '      try { if (typeof global.win != "undefined" && global.win !== void && global.win !== null && typeof global.win == "Object") return global.win; } catch (e) {}',
      '      try { if (typeof global.mainWin != "undefined" && global.mainWin !== void && global.mainWin !== null && typeof global.mainWin == "Object") return global.mainWin; } catch (e) {}',
      '      return null;',
      '    };',
      '',
      '    global.__ft_getSfDict = function() {',
      '      try { if (typeof global.kag != "undefined" && global.kag !== void && global.kag !== null && typeof global.kag.sflags == "Object" && global.kag.sflags !== null) return global.kag.sflags; } catch (e) {}',
      '      try { if (typeof global.sf != "undefined" && global.sf !== void && global.sf !== null && typeof global.sf == "Object") return global.sf; } catch (e) {}',
      '      try { if (typeof global.sflags != "undefined" && global.sflags !== void && global.sflags !== null && typeof global.sflags == "Object") return global.sflags; } catch (e) {}',
      '      try { if (typeof global.sysvar != "undefined" && global.sysvar !== void && global.sysvar !== null && typeof global.sysvar == "Object") return global.sysvar; } catch (e) {}',
      '      return null;',
      '    };',
      '',
      '    global.__ft_saveSysVars = function() {',
      '      try { if (typeof global.kag != "undefined" && global.kag !== void && global.kag !== null && typeof global.kag.saveSystemVariables != "undefined") { global.kag.saveSystemVariables(); return; } } catch (e) {}',
      '      try { if (typeof global.saveSystemVariables != "undefined" && global.saveSystemVariables !== void) { global.saveSystemVariables(); return; } } catch (e) {}',
      '      try { var mw = global.__ft_getMainWin(); if (mw !== null && typeof mw.saveSystemVariables != "undefined") mw.saveSystemVariables(); } catch (e) {}',
      '    };',
      '',
      '    global.__ft_dismissToast = function() {',
      '      try {',
      '        if (global.__ft_toastLayer !== void && global.__ft_toastLayer !== null) {',
      '          global.__ft_toastLayer.visible = false;',
      '          invalidate global.__ft_toastLayer;',
      '        }',
      '      } catch (e) {}',
      '      global.__ft_toastLayer = void;',
      '      global.__ft_toastExpireTick = 0;',
      '    };',
      '',
      '    global.__ft_showToast = function(msg, isRestore) {',
      '      global.__ft_dismissToast();',
      '      try {',
      '        var mw = global.__ft_getMainWin();',
      '        if (mw === null || typeof Layer == "undefined" || typeof mw.primaryLayer == "undefined" || mw.primaryLayer === void || mw.primaryLayer === null) return;',
      '        var lay = new Layer(mw, mw.primaryLayer);',
      '        lay.font.face = "Microsoft JhengHei";',
      '        lay.font.height = 18;',
      '        lay.font.bold = true;',
      '        var tw = 460;',
      '        try { var mwText = lay.font.getTextWidth(msg) + 36; if (mwText > tw) tw = mwText; } catch (e) {}',
      '        if (tw > mw.primaryLayer.width - 24 && mw.primaryLayer.width > 160) tw = mw.primaryLayer.width - 24;',
      '        var th = 42;',
      '        lay.setImageSize(tw, th);',
      '        lay.setSizeToImageSize();',
      '        lay.setPos(12, 12);',
      '        lay.fillRect(0, 0, tw, th, 0xDF111827);',
      '        lay.fillRect(0, 0, 5, th, isRestore ? 0xFFF59E0B : 0xFF10B981);',
      '        lay.drawText(16, 11, msg, 0xFFFFFF, 255, true, 2048, 0x000000, 2, 1, 1);',
      '        lay.hitThreshold = 256;',
      '        lay.absolute = 20000000;',
      '        lay.visible = true;',
      '        global.__ft_toastLayer = lay;',
      '        if (typeof System != "undefined" && typeof System.getTickCount != "undefined") {',
      '          global.__ft_toastExpireTick = System.getTickCount() + 3000;',
      '        }',
      '      } catch (e) {}',
      '    };',
      '',
      '    global.__ft_cgKeyOk = function(k) {',
      '      if (typeof k != "String" || k.length < 2) return false;',
      '      var lk = k.toLowerCase();',
      '      if (lk.indexOf("__ft_") == 0) return false;',
      '      if (/voice|bgm|sound|audio|music|vol|mute|speed|font|window|fullscreen|opacity|alpha|confirm|cursor|mouse|hotkey|config|setting|option|quicksave|bookmark|version|backlog|history|storage|(title|bg|back)_?(bg|img|image|cg|num|no|idx|id|type|ver|kind|pat|pattern|change|chg|sel|select)|(movie|video|anime|anim)_?(vol|mute|skip|stop|loop|file|path|dir|ext|buf|size|width|height|quality|enable|disable|off|on)|(no|skip|disable|mute)_?(movie|video|anime|anim)/.test(lk)) return false;',
      '      if (/(^|_|-)(vo|sv|se|ti|save|load|slot|page|tab|lang|locale|text|msg|auto|skip|wait|stop|fade|loop|buf|pan|file|path|dir|ext|name|btn|button|layer|index|idx|select|tmp|temp|debug|test|init|setup|screen|scale|zoom)($|_|-)/.test(lk)) return false;',
      '      return /(^|_|-)(cg|ev|event|still|pic|img|scene|scn|replay|rep|rec|kaiso|kaisou|recollect|recollection|movie|mov|hmovie|anime|anim|anm|ani|animation|hanime|video|vid|motion|mot|emote|live2d|spine|cutin|cut_in|clip|reel|omake|extra|clear|end|ending|true|good|bad|normal|route|hscene|h_scene|hscn|h_scn|hevent|h_ev|hev|erocg|hcg|eroscene|ero|gallery|album|memory|mem|episode|chapter|chap|scenario|story|theater|theatre|cinema|special|complete|allclear|comp|bonus|unlock|open|seen|viewed|trail_)|^(trail_|cg|ev|still|scene|scn|replay|kaiso|kaisou|recollect|movie|mov|hmovie|anime|anim|anm|ani|hanime|video|motion|emote|live2d|spine|omake|clear|end|hscene|erocg|hcg)|^(ani|an|rec|sc|scn|hs|h|ep|ch|mv|mov|anm|sp|ex|op|ed)_?[0-9]/.test(lk);',
      '    };',
      '',
      '    global.__ft_guardEmptyMediaTags = function(mw) {',
      '      try {',
      '        if (mw === null || typeof mw.tagHandlers == "undefined" || mw.tagHandlers === void || mw.tagHandlers === null) return;',
      '        if (typeof mw.__ft_mediaTagGuarded != "undefined" && mw.__ft_mediaTagGuarded == 1) return;',
      '        mw.__ft_mediaTagGuarded = 1;',
      '        var th = mw.tagHandlers;',
      '        if (typeof th.playse != "undefined" && th.playse !== void) {',
      '          global.__ft_origTagPlaySe = th.playse;',
      '          th.playse = function(elm) {',
      '            if (elm !== void && elm !== null && typeof elm.storage == "String" && elm.storage == "") return 0;',
      '            try { return global.__ft_origTagPlaySe(elm); } catch (e) { var s = global.__ft_getSfDict(); if (s !== null && s.__ft_cg_unlocked == 1) return 0; throw e; }',
      '          };',
      '        }',
      '        if (typeof th.fadeinse != "undefined" && th.fadeinse !== void) {',
      '          global.__ft_origTagFadeInSe = th.fadeinse;',
      '          th.fadeinse = function(elm) {',
      '            if (elm !== void && elm !== null && typeof elm.storage == "String" && elm.storage == "") return 0;',
      '            try { return global.__ft_origTagFadeInSe(elm); } catch (e) { var s = global.__ft_getSfDict(); if (s !== null && s.__ft_cg_unlocked == 1) return 0; throw e; }',
      '          };',
      '        }',
      '        if (typeof th.playbgm != "undefined" && th.playbgm !== void) {',
      '          global.__ft_origTagPlayBgm = th.playbgm;',
      '          th.playbgm = function(elm) {',
      '            if (elm !== void && elm !== null && typeof elm.storage == "String" && elm.storage == "") return 0;',
      '            try { return global.__ft_origTagPlayBgm(elm); } catch (e) { var s = global.__ft_getSfDict(); if (s !== null && s.__ft_cg_unlocked == 1) return 0; throw e; }',
      '          };',
      '        }',
      '        if (typeof th.fadeinbgm != "undefined" && th.fadeinbgm !== void) {',
      '          global.__ft_origTagFadeInBgm = th.fadeinbgm;',
      '          th.fadeinbgm = function(elm) {',
      '            if (elm !== void && elm !== null && typeof elm.storage == "String" && elm.storage == "") return 0;',
      '            try { return global.__ft_origTagFadeInBgm(elm); } catch (e) { var s = global.__ft_getSfDict(); if (s !== null && s.__ft_cg_unlocked == 1) return 0; throw e; }',
      '          };',
      '        }',
      '        // CRITICAL: KAG3 `[openvideo storage="..."]` + `[playvideo]` calls `[playvideo]` WITHOUT `storage` (`elm.storage === void`)!',
      '        // Never block `[playvideo]` when `elm.storage === void` (that left animated scenes black while text kept playing).',
      '        if (typeof th.playvideo != "undefined" && th.playvideo !== void) {',
      '          global.__ft_origTagPlayVideo = th.playvideo;',
      '          th.playvideo = function(elm) {',
      '            if (elm !== void && elm !== null && typeof elm.storage == "String" && elm.storage == "") return 0;',
      '            try { return global.__ft_origTagPlayVideo(elm); } catch (e) { var s = global.__ft_getSfDict(); if (s !== null && s.__ft_cg_unlocked == 1) return 0; throw e; }',
      '          };',
      '        }',
      '        if (typeof th.openvideo != "undefined" && th.openvideo !== void) {',
      '          global.__ft_origTagOpenVideo = th.openvideo;',
      '          th.openvideo = function(elm) {',
      '            if (elm !== void && elm !== null && typeof elm.storage == "String" && elm.storage == "") return 0;',
      '            try { return global.__ft_origTagOpenVideo(elm); } catch (e) { var s = global.__ft_getSfDict(); if (s !== null && s.__ft_cg_unlocked == 1) return 0; throw e; }',
      '          };',
      '        }',
      '      } catch (e) {}',
      '    };',
      '',
      '    global.__ft_cloneVal = function(val, depth) {',
      '      if (val === void || val === null || typeof val != "Object" || depth >= 3) return val;',
      '      if (val instanceof "Array") {',
      '        var cpA = [];',
      '        for (var i = 0; i < val.count; i++) cpA[i] = global.__ft_cloneVal(val[i], depth + 1);',
      '        return cpA;',
      '      }',
      '      if (val instanceof "Dictionary") {',
      '        var cpD = %[];',
      '        var dp = [];',
      '        dp.assign(val);',
      '        for (var di = 0; di < dp.count; di += 2) cpD[dp[di]] = global.__ft_cloneVal(dp[di + 1], depth + 1);',
      '        return cpD;',
      '      }',
      '      return val;',
      '    };',
      '',
      '    global.__ft_unlockNestedVal = function(val, depth) {',
      '      if (depth >= 3) return val;',
      '      if (val === void || ((typeof val == "Integer" || typeof val == "Real") && val == 0)) return 1;',
      '      if (typeof val == "Object" && val !== null) {',
      '        if ((val instanceof "Array") && val.count > 0 && val.count <= 1024) {',
      '          var ca = [];',
      '          for (var i = 0; i < val.count; i++) ca[i] = global.__ft_unlockNestedVal(val[i], depth + 1);',
      '          return ca;',
      '        }',
      '        if (val instanceof "Dictionary") {',
      '          var cd = %[];',
      '          var dp = [];',
      '          dp.assign(val);',
      '          for (var di = 0; di < dp.count; di += 2) {',
      '            var dk = dp[di];',
      '            var dv = dp[di + 1];',
      '            if (typeof dk == "String") cd[dk] = global.__ft_unlockNestedVal(dv, depth + 1);',
      '            else cd[dk] = dv;',
      '          }',
      '          return cd;',
      '        }',
      '      }',
      '      return val;',
      '    };',
      '',
      '    global.__ft_saveSfKey = function(sfObj, k) {',
      '      if (global.__ft_cgExisted[k] !== void) return;',
      '      var cur = sfObj[k];',
      '      if (cur !== void) {',
      '        global.__ft_cgExisted[k] = 1;',
      '        global.__ft_cgBackup[k] = global.__ft_cloneVal(cur, 0);',
      '      } else {',
      '        global.__ft_cgExisted[k] = 0;',
      '      }',
      '    };',
      '',
      '    global.__ft_scanTableHost = function(host, sfObj, tblNames) {',
      '      var added = 0;',
      '      if (host === void || host === null || typeof host != "Object") return 0;',
      '      for (var ti = 0; ti < tblNames.count; ti++) {',
      '        try {',
      '          var tn = tblNames[ti];',
      '          if (host[tn] !== void && typeof host[tn] == "Object" && host[tn] !== null) {',
      '            var tbl = host[tn];',
      '            if (tbl instanceof "Array") {',
      '              for (var bi = 0; bi < tbl.count && bi < 1024; bi++) {',
      '                var ent = tbl[bi];',
      '                if (typeof ent == "String" && ent.length >= 2 && global.__ft_cgKeyOk(ent)) {',
      '                  global.__ft_saveSfKey(sfObj, ent);',
      '                  sfObj[ent] = 1;',
      '                  added++;',
      '                } else if (typeof ent == "Object" && ent !== null) {',
      '                  var candFlag = void;',
      '                  if (ent.flag !== void && typeof ent.flag == "String") candFlag = ent.flag;',
      '                  else if (ent.sflag !== void && typeof ent.sflag == "String") candFlag = ent.sflag;',
      '                  else if (ent.flagName !== void && typeof ent.flagName == "String") candFlag = ent.flagName;',
      '                  else if (ent.key !== void && typeof ent.key == "String") candFlag = ent.key;',
      '                  else if (ent.id !== void && typeof ent.id == "String") candFlag = ent.id;',
      '                  if (candFlag !== void && global.__ft_cgKeyOk(candFlag)) {',
      '                    global.__ft_saveSfKey(sfObj, candFlag);',
      '                    sfObj[candFlag] = 1;',
      '                    added++;',
      '                  }',
      '                }',
      '              }',
      '            } else if (tbl instanceof "Dictionary") {',
      '              var tp = [];',
      '              tp.assign(tbl);',
      '              for (var tpi = 0; tpi < tp.count && tpi < 2048; tpi += 2) {',
      '                var tk = tp[tpi];',
      '                if (typeof tk == "String" && tk.length >= 2 && global.__ft_cgKeyOk(tk)) {',
      '                  global.__ft_saveSfKey(sfObj, tk);',
      '                  sfObj[tk] = 1;',
      '                  added++;',
      '                }',
      '              }',
      '            }',
      '          }',
      '        } catch (e) {}',
      '      }',
      '      return added;',
      '    };',
      '',
      '    global.__ft_toggleKiriKiriCgUnlock = function() {',
      '      if (typeof System != "undefined" && typeof System.getTickCount != "undefined") {',
      '        var nowTick = System.getTickCount();',
      '        if (global.__ft_lastToggleTick > 0 && (nowTick - global.__ft_lastToggleTick) < 300 && nowTick >= global.__ft_lastToggleTick) return false;',
      '        global.__ft_lastToggleTick = nowTick;',
      '      }',
      '      var sfObj = global.__ft_getSfDict();',
      '      if (sfObj === null) return false;',
      '      var mw = global.__ft_getMainWin();',
      '      if (mw !== null) global.__ft_guardEmptyMediaTags(mw);',
      '      if (global.__ft_cgOrigCaption == "" && mw !== null && typeof mw.caption == "String") {',
      '        global.__ft_cgOrigCaption = mw.caption;',
      '      }',
      '      var isUnlocked = (sfObj.__ft_cg_unlocked !== void && sfObj.__ft_cg_unlocked == 1);',
      '      if (!isUnlocked) {',
      '        global.__ft_cgBackup = %[];',
      '        global.__ft_cgExisted = %[];',
      '        var appliedCount = 0;',
      '        // 1. Apply statically scanned scalar CG / gallery / replay / trail / clear / bitmask flags',
      '        for (var i = 0; i < global.__ft_cgScalarFlags.count; i++) {',
      '          try {',
      '            var item = global.__ft_cgScalarFlags[i];',
      '            var k = item[0];',
      '            var v = item[1];',
      '            var isBm = item.count > 2 ? item[2] : 0;',
      '            var cur = sfObj[k];',
      '            if (typeof cur == "String" || (typeof cur == "Object" && cur !== null)) continue;',
      '            if (isBm == 1) {',
      '              var nextBm = (cur !== void && (typeof cur == "Integer" || typeof cur == "Real")) ? (cur | v) : v;',
      '              if (cur !== void && cur == nextBm) continue;',
      '              global.__ft_saveSfKey(sfObj, k);',
      '              sfObj[k] = nextBm;',
      '              appliedCount++;',
      '            } else {',
      '              if (cur !== void && (typeof cur == "Integer" || typeof cur == "Real") && cur >= v) continue;',
      '              global.__ft_saveSfKey(sfObj, k);',
      '              sfObj[k] = v;',
      '              appliedCount++;',
      '            }',
      '          } catch (e) {}',
      '        }',
      '        // 2a. Apply statically scanned 1D integer-indexed array flags',
      '        for (var a = 0; a < global.__ft_cgArrayFlags.count; a++) {',
      '          try {',
      '            var aItem = global.__ft_cgArrayFlags[a];',
      '            var ak = aItem[0];',
      '            var alen = aItem[1];',
      '            var aval = aItem[2];',
      '            var aBm = aItem.count > 3 ? aItem[3] : 0;',
      '            global.__ft_saveSfKey(sfObj, ak);',
      '            var arr = [];',
      '            if (sfObj[ak] !== void && typeof sfObj[ak] == "Object" && sfObj[ak] !== null && (sfObj[ak] instanceof "Array")) {',
      '              for (var p = 0; p < sfObj[ak].count; p++) arr[p] = global.__ft_cloneVal(sfObj[ak][p], 1);',
      '            }',
      '            for (var j = 0; j < alen; j++) {',
      '              if (aBm == 1 && arr[j] !== void && (typeof arr[j] == "Integer" || typeof arr[j] == "Real")) arr[j] = (arr[j] | aval);',
      '              else if (arr[j] === void || arr[j] == 0) arr[j] = aval;',
      '            }',
      '            sfObj[ak] = arr;',
      '            appliedCount++;',
      '          } catch (e) {}',
      '        }',
      '        // 2b. Apply statically scanned 2D integer-indexed array flags (e.g. sf.scene[0][1], sf.anime[1][2])',
      '        for (var a2 = 0; a2 < global.__ft_cgArray2dFlags.count; a2++) {',
      '          try {',
      '            var a2Item = global.__ft_cgArray2dFlags[a2];',
      '            var a2k = a2Item[0];',
      '            var oLen = a2Item[1];',
      '            var iLen = a2Item[2];',
      '            var a2Val = a2Item[3];',
      '            var a2Bm = a2Item.count > 4 ? a2Item[4] : 0;',
      '            global.__ft_saveSfKey(sfObj, a2k);',
      '            var arr2 = [];',
      '            if (sfObj[a2k] !== void && typeof sfObj[a2k] == "Object" && sfObj[a2k] !== null && (sfObj[a2k] instanceof "Array")) {',
      '              for (var p2 = 0; p2 < sfObj[a2k].count; p2++) arr2[p2] = global.__ft_cloneVal(sfObj[a2k][p2], 1);',
      '            }',
      '            for (var oi = 0; oi < oLen; oi++) {',
      '              var row = (arr2[oi] !== void && typeof arr2[oi] == "Object" && arr2[oi] !== null && (arr2[oi] instanceof "Array")) ? arr2[oi] : [];',
      '              for (var ii = 0; ii < iLen; ii++) {',
      '                if (a2Bm == 1 && row[ii] !== void && (typeof row[ii] == "Integer" || typeof row[ii] == "Real")) row[ii] = (row[ii] | a2Val);',
      '                else if (row[ii] === void || row[ii] == 0) row[ii] = a2Val;',
      '              }',
      '              arr2[oi] = row;',
      '            }',
      '            sfObj[a2k] = arr2;',
      '            appliedCount++;',
      '          } catch (e) {}',
      '        }',
      '        // 3. Apply statically scanned string-keyed sub-dictionary flags (e.g. sf.cg["ev01a"] = 1)',
      '        for (var d = 0; d < global.__ft_cgDictFlags.count; d++) {',
      '          try {',
      '            var dItem = global.__ft_cgDictFlags[d];',
      '            var dk = dItem[0];',
      '            var dSubs = dItem[1];',
      '            var dVal = dItem[2];',
      '            global.__ft_saveSfKey(sfObj, dk);',
      '            var subDic = %[];',
      '            if (sfObj[dk] !== void && typeof sfObj[dk] == "Object" && sfObj[dk] !== null && (sfObj[dk] instanceof "Dictionary")) {',
      '              var curPairs = [];',
      '              curPairs.assign(sfObj[dk]);',
      '              for (var cpi = 0; cpi < curPairs.count; cpi += 2) subDic[curPairs[cpi]] = global.__ft_cloneVal(curPairs[cpi + 1], 1);',
      '            }',
      '            for (var sbi = 0; sbi < dSubs.count; sbi++) {',
      '              var skey = dSubs[sbi];',
      '              if (subDic[skey] === void || subDic[skey] == 0) subDic[skey] = dVal;',
      '            }',
      '            sfObj[dk] = subDic;',
      '            appliedCount++;',
      '          } catch (e) {}',
      '        }',
      '        // 4. Runtime dynamic scan of existing sf keys, 1D/2D arrays, & nested sub-dictionaries (covers encrypted XP3 games)',
      '        try {',
      '          var sfPairs = [];',
      '          sfPairs.assign(sfObj);',
      '          for (var si = 0; si < sfPairs.count; si += 2) {',
      '            var sk = sfPairs[si];',
      '            var sv = sfPairs[si + 1];',
      '            if (!global.__ft_cgKeyOk(sk)) continue;',
      '            if (sv === void || typeof sv == "Integer" || typeof sv == "Real") {',
      '              if (sv === void || sv == 0) {',
      '                global.__ft_saveSfKey(sfObj, sk);',
      '                sfObj[sk] = 1;',
      '                appliedCount++;',
      '              }',
      '            } else if (typeof sv == "Object" && sv !== null && ((sv instanceof "Array") || (sv instanceof "Dictionary"))) {',
      '              global.__ft_saveSfKey(sfObj, sk);',
      '              sfObj[sk] = global.__ft_unlockNestedVal(sv, 0);',
      '              appliedCount++;',
      '            }',
      '          }',
      '        } catch (e) {}',
      '        // 5. Runtime global & kag CG / scene replay / animation replay list discovery (encrypted XP3 custom tables)',
      '        var tblNames = ["cgList","evList","galleryList","replayList","sceneList","kaisouList","kaisoList","movieList","animeList","anmList","videoList","hsceneList","cgTable","evTable","sceneTable","replayTable","movieTable","animeTable","cgdata","evdata","scenedata","replaydata","moviedata","animedata","cg_list","ev_list","scene_list","replay_list","kaisou_list","movie_list","anime_list","h_list","hscene_list"];',
      '        appliedCount += global.__ft_scanTableHost(global, sfObj, tblNames);',
      '        if (mw !== null) appliedCount += global.__ft_scanTableHost(mw, sfObj, tblNames);',
      '        sfObj.__ft_cg_unlocked = 1;',
      '        global.__ft_saveSysVars();',
      '        try { if (mw !== null && global.__ft_cgOrigCaption != "") mw.caption = global.__ft_cgOrigCaption + " [FapTool: 全CG/場景/動畫已開啟 / 再按F8還原]"; } catch (e) {}',
      '        global.__ft_showToast("FapTool: 已開啟全 CG／場景／動畫回想（請重進鑑賞選單刷新，再按 F8 還原）", false);',
      '        return true;',
      '      } else {',
      '        // Restore exact pre-unlock sf backup',
      '        try {',
      '          var exPairs = [];',
      '          exPairs.assign(global.__ft_cgExisted);',
      '          for (var ri = 0; ri < exPairs.count; ri += 2) {',
      '            var rk = exPairs[ri];',
      '            var existed = exPairs[ri + 1];',
      '            if (existed == 1) sfObj[rk] = global.__ft_cgBackup[rk];',
      '            else delete sfObj[rk];',
      '          }',
      '        } catch (e) {}',
      '        try { delete sfObj.__ft_cg_unlocked; } catch (e) { sfObj.__ft_cg_unlocked = 0; }',
      '        global.__ft_saveSysVars();',
      '        try { if (mw !== null && global.__ft_cgOrigCaption != "") mw.caption = global.__ft_cgOrigCaption; } catch (e) {}',
      '        global.__ft_showToast("FapTool: 已還原原本 CG／場景／動畫回想存檔狀態", true);',
      '        return false;',
      '      }',
      '    };',
      '',
      '    global.__ft_bindWinCgHotkey = function() {',
      '      var mw = global.__ft_getMainWin();',
      '      if (mw === null) return false;',
      '      global.__ft_guardEmptyMediaTags(mw);',
      '      if (typeof mw.__ft_cgKeyHooked != "undefined" && mw.__ft_cgKeyHooked == 1) return true;',
      '      try {',
      '        mw.__ft_origOnKeyDown = mw.onKeyDown;',
      '        mw.__ft_cgKeyHooked = 1;',
      '        mw.onKeyDown = function(key, shift) {',
      '          if (key == 119 || (typeof VK_F8 != "undefined" && key == VK_F8)) {',
      '            try { global.__ft_toggleKiriKiriCgUnlock(); } catch (e) {}',
      '            return;',
      '          }',
      '          if (typeof this.__ft_origOnKeyDown != "undefined" && this.__ft_origOnKeyDown !== void && this.__ft_origOnKeyDown !== null) {',
      '            this.__ft_origOnKeyDown(key, shift);',
      '          }',
      '        } incontextof mw;',
      '        return true;',
      '      } catch (e) { return false; }',
      '    };',
      '  }',
    );
  }

  const clampedFontScale = Math.max(75, Math.min(180, Math.round(options.fontScalePct ?? 100)));

  return [
    '// FapTool Traditional Chinese Font, AutoPath Priority, Font Scale (F9), CG Unlock (F8) & Locale Compatibility Override (UTF-16LE BOM)',
    '// 100% Pure TJS2 (no JS-only closures or lowercase typeof) — safe for KiriKiri2 / KiriKiri-Z / KAG3 / custom engines.',
    'try {',
    ...autoPathLines,
    ...nameGlossaryLines,
    ...cgUnlockLines,
    '  if (typeof global.__ft_tcFont == "undefined") {',
    '    global.__ft_tcFont = "Microsoft JhengHei";',
    `    global.__ft_fontScalePct = ${clampedFontScale};`,
    '    global.__ft_f9PrevDown = 0;',
    '    global.__ft_lastFontTick = 0;',
    '    global.__ft_fontsApplied = 0;',
    '    global.__ft_bootStartTick = (typeof System != "undefined" && typeof System.getTickCount != "undefined") ? System.getTickCount() : 0;',
    '    global.__ft_scaleInt = function(val, minV, maxV) {',
    '      var pct = (typeof global.__ft_fontScalePct == "Integer" || typeof global.__ft_fontScalePct == "Real") ? global.__ft_fontScalePct : 100;',
    '      var out = Math.round(val * pct / 100.0);',
    '      if (out < minV) out = minV;',
    '      if (out > maxV) out = maxV;',
    '      return out;',
    '    };',
    '    global.__ft_applyLayerFontList = function(layers) {',
    '      if (layers === void || layers === null || typeof layers != "Object") return;',
    '      var pct = global.__ft_fontScalePct;',
    '      for (var i = 0; i < layers.count; i++) {',
    '        try {',
    '          var ml = layers[i];',
    '          if (ml === void || ml === null) continue;',
    '          if (typeof ml.userFace != "undefined") ml.userFace = global.__ft_tcFont;',
    '          if (typeof ml.defaultFace != "undefined") ml.defaultFace = global.__ft_tcFont;',
    '          if (typeof ml.font != "undefined" && ml.font !== void && ml.font !== null) {',
    '            try { if (typeof ml.font.unmapPrerenderedFont != "undefined") ml.font.unmapPrerenderedFont(); } catch (e) {}',
    '            ml.font.face = global.__ft_tcFont;',
    '          }',
    '          if (typeof ml.defaultFontSize != "undefined" && (typeof ml.defaultFontSize == "Integer" || typeof ml.defaultFontSize == "Real") && ml.defaultFontSize >= 10) {',
    '            if (typeof ml.__ft_baseFontSize == "undefined") ml.__ft_baseFontSize = ml.defaultFontSize;',
    '            if (pct != 100 || ml.defaultFontSize != ml.__ft_baseFontSize) {',
    '              var nextSz = global.__ft_scaleInt(ml.__ft_baseFontSize, 12, 72);',
    '              ml.defaultFontSize = nextSz;',
    '              if (typeof ml.userFontSize != "undefined") ml.userFontSize = nextSz;',
    '              if (typeof ml.fontSize != "undefined") ml.fontSize = nextSz;',
    '              if (typeof ml.font != "undefined" && ml.font !== void && ml.font !== null) ml.font.height = nextSz;',
    '            }',
    '          } else if (typeof ml.font != "undefined" && ml.font !== void && ml.font !== null && (typeof ml.font.height == "Integer" || typeof ml.font.height == "Real") && ml.font.height >= 10) {',
    '            if (typeof ml.__ft_baseFontHeight == "undefined") ml.__ft_baseFontHeight = ml.font.height;',
    '            if (pct != 100 || ml.font.height != ml.__ft_baseFontHeight) {',
    '              ml.font.height = global.__ft_scaleInt(ml.__ft_baseFontHeight, 12, 72);',
    '            }',
    '          }',
    '          if (typeof ml.defaultLineSpacing != "undefined" && (typeof ml.defaultLineSpacing == "Integer" || typeof ml.defaultLineSpacing == "Real") && ml.defaultLineSpacing >= 0) {',
    '            if (typeof ml.__ft_baseLineSpacing == "undefined") ml.__ft_baseLineSpacing = ml.defaultLineSpacing;',
    '            if (pct != 100 || ml.defaultLineSpacing != ml.__ft_baseLineSpacing) {',
    '              ml.defaultLineSpacing = global.__ft_scaleInt(ml.__ft_baseLineSpacing, 2, 48);',
    '            }',
    '          }',
    '          if (typeof ml.defaultLineSize != "undefined" && (typeof ml.defaultLineSize == "Integer" || typeof ml.defaultLineSize == "Real") && ml.defaultLineSize > 0) {',
    '            if (typeof ml.__ft_baseLineSize == "undefined") ml.__ft_baseLineSize = ml.defaultLineSize;',
    '            if (pct != 100 || ml.defaultLineSize != ml.__ft_baseLineSize) {',
    '              ml.defaultLineSize = global.__ft_scaleInt(ml.__ft_baseLineSize, 14, 96);',
    '            }',
    '          }',
    '        } catch (e) {}',
    '      }',
    '    };',
    '    global.__ft_hookFontSizeTags = function(k) {',
    '      try {',
    '        if (k === void || k === null || typeof k.tagHandlers == "undefined" || k.tagHandlers === void || k.tagHandlers === null) return;',
    '        if (typeof k.__ft_fontTagHooked != "undefined" && k.__ft_fontTagHooked == 1) return;',
    '        k.__ft_fontTagHooked = 1;',
    '        var th = k.tagHandlers;',
    '        if (typeof th.font != "undefined" && th.font !== void) {',
    '          global.__ft_origTagFont = th.font;',
    '          th.font = function(elm) {',
    '            if (elm !== void && elm !== null) {',
    '              var ne = %[];',
    '              var ep = [];',
    '              ep.assign(elm);',
    '              for (var ei = 0; ei < ep.count; ei += 2) ne[ep[ei]] = ep[ei + 1];',
    '              if (ne.face !== void && typeof ne.face == "String" && ne.face != "" && ne.face != "default" && ne.face != "user") {',
    '                ne.face = global.__ft_tcFont;',
    '              }',
    '              if (global.__ft_fontScalePct != 100 && ne.size !== void && ne.size != "default") {',
    '                var szNum = +ne.size;',
    '                if (szNum >= 10 && szNum <= 72) ne.size = "" + global.__ft_scaleInt(szNum, 12, 72);',
    '              }',
    '              return global.__ft_origTagFont(ne);',
    '            }',
    '            return global.__ft_origTagFont(elm);',
    '          };',
    '        }',
    '        if (typeof th.deffont != "undefined" && th.deffont !== void) {',
    '          global.__ft_origTagDefFont = th.deffont;',
    '          th.deffont = function(elm) {',
    '            if (elm !== void && elm !== null) {',
    '              var ne = %[];',
    '              var ep = [];',
    '              ep.assign(elm);',
    '              for (var ei = 0; ei < ep.count; ei += 2) ne[ep[ei]] = ep[ei + 1];',
    '              if (ne.face !== void && typeof ne.face == "String" && ne.face != "") ne.face = global.__ft_tcFont;',
    '              if (global.__ft_fontScalePct != 100 && ne.size !== void && ne.size != "default") {',
    '                var szNum = +ne.size;',
    '                if (szNum >= 10 && szNum <= 72) ne.size = "" + global.__ft_scaleInt(szNum, 12, 72);',
    '              }',
    '              return global.__ft_origTagDefFont(ne);',
    '            }',
    '            return global.__ft_origTagDefFont(elm);',
    '          };',
    '        }',
    '      } catch (e) {}',
    '    };',
    '    global.__ft_storageImageExists = function(cand) {',
    '      if (typeof cand != "String" || cand == "") return false;',
    '      if (typeof Storages == "undefined" || typeof Storages.isExistentStorage == "undefined") return false;',
    '      var exts = ["", ".png", ".tlg", ".jpg", ".jpeg", ".bmp", ".eri", ".webp"];',
    '      for (var xi = 0; xi < exts.count; xi++) {',
    '        try { if (Storages.isExistentStorage(cand + exts[xi])) return true; } catch (e) {}',
    '      }',
    '      return false;',
    '    };',
    '    global.__ft_tryImageFallback = function(elm, origFn) {',
    '      if (elm === void || elm === null || typeof elm.storage != "String" || elm.storage == "") return false;',
    '      var origSt = elm.storage;',
    '      var cands = [];',
    '      var work = origSt;',
    '      var slashIdx = -1;',
    '      for (var si = 0; si < work.length; si++) {',
    '        var sc = work.charAt(si);',
    '        if (sc == "/" || sc == ">" || sc == "\\\\") slashIdx = si;',
    '      }',
    '      if (slashIdx >= 0 && slashIdx + 1 < work.length) {',
    '        var baseOnly = work.substring(slashIdx + 1);',
    '        cands[cands.count] = baseOnly;',
    '        work = baseOnly;',
    '      }',
    '      // Strip trailing digits (e.g. `title2` -> `title`, `title1`, `title0`, `title_1`, `title_0`, `title01`)',
    '      var numTail = work;',
    '      while (numTail.length > 1) {',
    '        var lastCh = numTail.charAt(numTail.length - 1);',
    '        if (lastCh >= "0" && lastCh <= "9") numTail = numTail.substring(0, numTail.length - 1);',
    '        else break;',
    '      }',
    '      if (numTail != work && numTail.length >= 1) {',
    '        var noSep = numTail;',
    '        while (noSep.length > 1 && (noSep.charAt(noSep.length - 1) == "_" || noSep.charAt(noSep.length - 1) == "-")) {',
    '          noSep = noSep.substring(0, noSep.length - 1);',
    '        }',
    '        cands[cands.count] = noSep;',
    '        cands[cands.count] = numTail + "1";',
    '        cands[cands.count] = numTail + "0";',
    '        cands[cands.count] = noSep + "1";',
    '        cands[cands.count] = noSep + "0";',
    '        cands[cands.count] = noSep + "_1";',
    '        cands[cands.count] = noSep + "_0";',
    '        cands[cands.count] = noSep + "01";',
    '        cands[cands.count] = noSep + "00";',
    '      }',
    '      var lowSt = origSt.toLowerCase();',
    '      if (lowSt != origSt) cands[cands.count] = lowSt;',
    '      for (var ci = 0; ci < cands.count; ci++) {',
    '        var cand = cands[ci];',
    '        if (cand == "" || cand == origSt) continue;',
    '        if (global.__ft_storageImageExists(cand)) {',
    '          try {',
    '            var ne = %[];',
    '            var ep = [];',
    '            ep.assign(elm);',
    '            for (var ei = 0; ei < ep.count; ei += 2) ne[ep[ei]] = ep[ei + 1];',
    '            ne.storage = cand;',
    '            origFn(ne);',
    '            return true;',
    '          } catch (e2) {}',
    '        }',
    '      }',
    '      return false;',
    '    };',
    '    global.__ft_guardImageTag = function(k) {',
    '      try {',
    '        if (k === void || k === null || typeof k.tagHandlers == "undefined" || k.tagHandlers === void || k.tagHandlers === null) return;',
    '        if (typeof k.__ft_imgTagGuarded != "undefined" && k.__ft_imgTagGuarded == 1) return;',
    '        k.__ft_imgTagGuarded = 1;',
    '        var th = k.tagHandlers;',
    '        if (typeof th.image != "undefined" && th.image !== void) {',
    '          global.__ft_origTagImage = th.image;',
    '          th.image = function(elm) {',
    '            try {',
    '              return global.__ft_origTagImage(elm);',
    '            } catch (e) {',
    '              var msg = (e !== void && e !== null && typeof e.message == "String") ? e.message : "";',
    '              if (msg.indexOf("拡張子") >= 0 || msg.indexOf("見つ") >= 0 || msg.indexOf("found") >= 0 || msg.indexOf("open") >= 0 || msg.indexOf("存在") >= 0) {',
    '                if (global.__ft_tryImageFallback(elm, global.__ft_origTagImage)) return 0;',
    '                if (typeof global.__ft_getSfDict != "undefined") {',
    '                  var sf = global.__ft_getSfDict();',
    '                  if (sf !== null && sf.__ft_cg_unlocked == 1) return 0;',
    '                }',
    '              }',
    '              throw e;',
    '            }',
    '          };',
    '        }',
    '        if (typeof th.pimage != "undefined" && th.pimage !== void) {',
    '          global.__ft_origTagPImage = th.pimage;',
    '          th.pimage = function(elm) {',
    '            try {',
    '              return global.__ft_origTagPImage(elm);',
    '            } catch (e) {',
    '              var msg = (e !== void && e !== null && typeof e.message == "String") ? e.message : "";',
    '              if (msg.indexOf("拡張子") >= 0 || msg.indexOf("見つ") >= 0 || msg.indexOf("found") >= 0 || msg.indexOf("open") >= 0 || msg.indexOf("存在") >= 0) {',
    '                if (global.__ft_tryImageFallback(elm, global.__ft_origTagPImage)) return 0;',
    '                if (typeof global.__ft_getSfDict != "undefined") {',
    '                  var sf = global.__ft_getSfDict();',
    '                  if (sf !== null && sf.__ft_cg_unlocked == 1) return 0;',
    '                }',
    '              }',
    '              throw e;',
    '            }',
    '          };',
    '        }',
    '      } catch (e) {}',
    '    };',
    '    global.__ft_applyKagTcFonts = function() {',
    '      if (!(typeof global.kag != "undefined" && global.kag !== void && global.kag !== null && typeof global.kag == "Object")) return false;',
    '      var k = global.kag;',
    '      if (typeof k.chDefaultFace != "undefined") k.chDefaultFace = global.__ft_tcFont;',
    '      if (typeof k.defaultFace != "undefined") k.defaultFace = global.__ft_tcFont;',
    '      if (typeof k.chDefaultSize != "undefined" && (typeof k.chDefaultSize == "Integer" || typeof k.chDefaultSize == "Real") && k.chDefaultSize >= 10) {',
    '        if (typeof k.__ft_baseChDefaultSize == "undefined") k.__ft_baseChDefaultSize = k.chDefaultSize;',
    '        if (global.__ft_fontScalePct != 100 || k.chDefaultSize != k.__ft_baseChDefaultSize) {',
    '          k.chDefaultSize = global.__ft_scaleInt(k.__ft_baseChDefaultSize, 12, 72);',
    '        }',
    '      }',
    '      try { global.__ft_guardImageTag(k); } catch (e) {}',
    '      if (typeof k.fore != "undefined" && k.fore !== void && k.fore !== null && typeof k.fore.messages != "undefined") {',
    '        global.__ft_applyLayerFontList(k.fore.messages);',
    '      } else {',
    '        return false;',
    '      }',
    '      if (typeof k.back != "undefined" && k.back !== void && k.back !== null && typeof k.back.messages != "undefined") {',
    '        global.__ft_applyLayerFontList(k.back.messages);',
    '      }',
    '      if (typeof k.historyLayer != "undefined" && k.historyLayer !== void && k.historyLayer !== null) {',
    '        try {',
    '          if (typeof k.historyLayer.fontName != "undefined") k.historyLayer.fontName = global.__ft_tcFont;',
    '          if (typeof k.historyLayer.font != "undefined" && k.historyLayer.font !== void && k.historyLayer.font !== null) {',
    '            k.historyLayer.font.face = global.__ft_tcFont;',
    '            if (typeof k.historyLayer.__ft_baseFontH == "undefined" && (typeof k.historyLayer.fontHeight == "Integer" || typeof k.historyLayer.fontHeight == "Real") && k.historyLayer.fontHeight >= 10) {',
    '              k.historyLayer.__ft_baseFontH = k.historyLayer.fontHeight;',
    '            }',
    '            if (typeof k.historyLayer.__ft_baseFontH != "undefined" && (global.__ft_fontScalePct != 100 || k.historyLayer.fontHeight != k.historyLayer.__ft_baseFontH)) {',
    '              var nh = global.__ft_scaleInt(k.historyLayer.__ft_baseFontH, 12, 56);',
    '              k.historyLayer.fontHeight = nh;',
    '              k.historyLayer.font.height = nh;',
    '            }',
    '          }',
    '        } catch (e) {}',
    '      }',
    '      try { global.__ft_hookFontSizeTags(k); } catch (e) {}',
    '      try { if (typeof global.__ft_hookNameGlossary != "undefined") global.__ft_hookNameGlossary(k); } catch (e) {}',
    '      global.__ft_fontsApplied = 1;',
    '      return true;',
    '    };',
    '    global.__ft_cycleFontScale = function() {',
    '      if (typeof System != "undefined" && typeof System.getTickCount != "undefined") {',
    '        var nowT = System.getTickCount();',
    '        if (global.__ft_lastFontTick > 0 && (nowT - global.__ft_lastFontTick) < 300 && nowT >= global.__ft_lastFontTick) return;',
    '        global.__ft_lastFontTick = nowT;',
    '      }',
    '      var presets = [100, 115, 125, 140, 155];',
    '      var nextPct = 125;',
    '      for (var pi = 0; pi < presets.count; pi++) {',
    '        if (global.__ft_fontScalePct < presets[pi]) { nextPct = presets[pi]; break; }',
    '        if (pi == presets.count - 1) nextPct = presets[0];',
    '      }',
    '      global.__ft_fontScalePct = nextPct;',
    '      try { global.__ft_applyKagTcFonts(); } catch (e) {}',
    '      try {',
    '        if (typeof global.__ft_showToast != "undefined") {',
    '          global.__ft_showToast("FapTool: 對話字體大小已切換為 " + nextPct + "%（下一句生效，按 F9 循環切換）", nextPct == 100);',
    '        }',
    '      } catch (e) {}',
    '    };',
    '  }',
    '  try { global.__ft_applyKagTcFonts(); } catch (e) {}',
    enableCgUnlock
      ? '  try { if (typeof global.__ft_bindWinCgHotkey != "undefined") global.__ft_bindWinCgHotkey(); } catch (e) {}'
      : '',
    '  if (typeof global.__ft_continuousRegistered == "undefined" && typeof System != "undefined" && typeof System.addContinuousHandler != "undefined") {',
    '    global.__ft_continuousRegistered = 1;',
    '    global.__ft_continuousTick = function() {',
    '      var now = (typeof System.getTickCount != "undefined") ? System.getTickCount() : 0;',
    '      if (global.__ft_fontsApplied == 0 && (now == 0 || (now - global.__ft_bootStartTick) < 30000)) {',
    '        try { global.__ft_applyKagTcFonts(); } catch (e) {}',
    '      }',
    ...(enableCgUnlock
      ? [
          '      try { global.__ft_bindWinCgHotkey(); } catch (e) {}',
          '      if (global.__ft_toastExpireTick > 0 && now >= global.__ft_toastExpireTick) {',
          '        global.__ft_dismissToast();',
          '      }',
          '      if (typeof System.getKeyState != "undefined") {',
          '        try {',
          '          var mw = global.__ft_getMainWin();',
          '          var activeOk = (mw === null || typeof mw.focused == "undefined" || mw.focused);',
          '          var f8Down = (activeOk && System.getKeyState(0x77)) ? 1 : 0;',
          '          if (f8Down == 1 && global.__ft_f8PrevDown == 0) {',
          '            global.__ft_toggleKiriKiriCgUnlock();',
          '          }',
          '          global.__ft_f8PrevDown = f8Down;',
          '          var f9Down = (activeOk && System.getKeyState(0x78)) ? 1 : 0;',
          '          if (f9Down == 1 && global.__ft_f9PrevDown == 0) {',
          '            global.__ft_cycleFontScale();',
          '          }',
          '          global.__ft_f9PrevDown = f9Down;',
          '        } catch (e) {}',
          '      }',
        ]
      : [
          '      if (typeof System.getKeyState != "undefined") {',
          '        try {',
          '          var f9Down = System.getKeyState(0x78) ? 1 : 0;',
          '          if (f9Down == 1 && global.__ft_f9PrevDown == 0) {',
          '            global.__ft_cycleFontScale();',
          '          }',
          '          global.__ft_f9PrevDown = f9Down;',
          '        } catch (e) {}',
          '      }',
        ]),
    '    };',
    '    try { System.addContinuousHandler(global.__ft_continuousTick); } catch (e) {}',
    '  }',
    '} catch (e) {}',
    '',
  ].join('\r\n');
}

/**
 * Surgically neutralizes explicit Japanese-only Windows locale checks inside KiriKiri `.tjs` scripts
 * (commonly found in commercial Lilith / Miel / Japanese eroge `startup.tjs`, `Initialize.tjs`, `Config.tjs`).
 * Never alters unrelated game logic.
 */
export function patchTjsLocaleChecks(tjsSource: string): { patched: string; replacements: number } {
  if (!tjsSource) return { patched: tjsSource, replacements: 0 };
  let out = tjsSource;
  let replacements = 0;

  const replaceWithCount = (re: RegExp, replacement: string | ((m: string, ...args: string[]) => string)) => {
    out = out.replace(re, (...args) => {
      replacements++;
      if (typeof replacement === 'function') {
        return replacement(args[0], ...args.slice(1));
      }
      return replacement;
    });
  };

  // 1. Direct LCID / CodePage API calls used in KiriKiri locale plugins / system checks
  replaceWithCount(/\bSystem\.(?:getUserDefaultLCID|getSystemDefaultLCID)\s*\(\s*\)/g, '0x0411 /* FapTool ja-JP */');
  replaceWithCount(/\bSystem\.getLocaleName\s*\(\s*\)/g, '"ja_JP" /* FapTool ja-JP */');
  replaceWithCount(/\bSystem\.getACP\s*\(\s*\)/g, '932 /* FapTool CP932 */');

  // 2. Registry locale checks (HKLM\SYSTEM\CurrentControlSet\Control\Nls\Language\Default / InstallLanguage)
  replaceWithCount(
    /\bSystem\.readRegValue\s*\(\s*(["'])[^"']*\\+Nls\\+Language\\+(?:Default|InstallLanguage)\1\s*\)/gi,
    '"0411" /* FapTool ja-JP */',
  );
  replaceWithCount(
    /\bSystem\.readRegValue\s*\(\s*(["'])[^"']*\\+Nls\\+CodePage\\+ACP\1\s*\)/gi,
    '"932" /* FapTool CP932 */',
  );

  // 3. Explicit "Japanese Windows only" abort blocks:
  //    e.g. if (...) { System.inform("日本語版Windows以外では動作しません..."); System.exit(); }
  //    Neutralize the inform+exit guard line safely without breaking braces.
  replaceWithCount(
    /^([ \t]*)(System\.inform\s*\([^;\r\n]*(?:日本語版?\s*Windows|日本語環境|Japanese\s+Windows|日本語OS)[^;\r\n]*\)\s*;?[ \t]*(?:System\.exit\s*\([^)]*\)\s*;?|throw\s+[^;\r\n]+;?)?)/gim,
    (_m, indent: string, stmt: string) => `${indent}/* FapTool locale-guard bypassed: ${stmt.replace(/\*\//g, '* /')} */`,
  );

  return { patched: out, replacements };
}

/**
 * Finds the primary game executable inside `gameDir`, preferring executables matching
 * the folder name or `Game.exe` and excluding uninstallers, setup wizards, configs, and tools.
 */
export function findPrimaryGameExe(gameDir: string): string | null {
  const root = path.resolve(gameDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return null;

  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }

  const folderLow = path.basename(root).toLowerCase();
  const candidates: Array<{ name: string; full: string; score: number; size: number }> = [];

  for (const ent of entries) {
    if (!ent.isFile() || !/\.exe$/i.test(ent.name)) continue;
    if (EXCLUDED_EXE_RE.test(ent.name)) continue;
    const full = path.join(root, ent.name);
    let size = 0;
    try {
      size = fs.statSync(full).size;
    } catch {
      continue;
    }
    const baseLow = ent.name.slice(0, -4).toLowerCase();
    let score = 0;
    if (baseLow === folderLow) score += 50;
    if (baseLow === 'game' || baseLow === 'gamepro') score += 38;
    if (/krkr|tvp|kirikiri|adv|start|play/i.test(baseLow)) score += 20;
    if (/debug|editor|tool|unpack/i.test(baseLow)) score -= 40;
    candidates.push({ name: ent.name, full, score, size });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score || b.size - a.size || a.name.localeCompare(b.name));
  return candidates[0].full;
}

/**
 * Builds a Locale Emulator XML configuration (`<Game>.exe.le.config` or global `LEConfig.xml`)
 * targeting Japanese (ja-JP / Shift-JIS CP932 / Tokyo Standard Time) with registry redirection
 * and `IsAdvancedRedirection=true` (which is the actual field LEProc.exe reads to enable
 * `HookUILanguageAPI = 1` + full Japanese registry hooks).
 */
export function buildLocaleEmulatorConfigXml(exeName: string): string {
  const safeName = exeName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<LEConfig>',
    '  <Profiles>',
    `    <Profile Name="${safeName} (FapTool Japanese Locale)" Guid="${LE_PROFILE_GUID}" MainMenu="false">`,
    '      <Parameter></Parameter>',
    '      <Location>ja-JP</Location>',
    '      <Timezone>Tokyo Standard Time</Timezone>',
    '      <RunAsAdmin>false</RunAsAdmin>',
    '      <RedirectRegistry>true</RedirectRegistry>',
    '      <IsAdvancedRedirection>true</IsAdvancedRedirection>',
    '      <RunWithSuspend>false</RunWithSuspend>',
    '      <HookUILanguageAPI>true</HookUILanguageAPI>',
    '    </Profile>',
    '  </Profiles>',
    '</LEConfig>',
    '',
  ].join('\r\n');
}

/**
 * Builds a portable, zero-config Windows batch launcher (`FapTool_免轉區啟動.bat`)
 * that auto-locates Locale Emulator (`LEProc.exe` + `LoaderDll.dll`) and launches the game
 * in Japanese locale with explicit working directory `/D "%~dp0"`.
 */
export function buildLocaleLauncherBat(exeName: string, managedLeProcPath?: string): string {
  const safeExe = exeName.replace(/["%\r\n]/g, '');
  const cleanManaged = managedLeProcPath ? managedLeProcPath.replace(/["\r\n]/g, '') : '';
  const managedLine = cleanManaged
    ? `if not defined LEPROC if exist "${cleanManaged}" set "LEPROC=${cleanManaged}"`
    : '';
  const lines = [
    '@echo off',
    'chcp 65001 >nul',
    'setlocal EnableExtensions',
    'cd /d "%~dp0"',
    `set "GAME_EXE=%~dp0${safeExe}"`,
    'if not exist "%GAME_EXE%" (',
    `  echo [FapTool] 找不到遊戲主程式：${safeExe}`,
    '  pause',
    '  exit /b 1',
    ')',
    'set "LEPROC="',
    ...(managedLine ? [managedLine] : []),
    'if not defined LEPROC if exist "%~dp0LocaleEmulator\\LEProc.exe" set "LEPROC=%~dp0LocaleEmulator\\LEProc.exe"',
    'if not defined LEPROC if exist "%APPDATA%\\FapTool\\tools\\LocaleEmulator\\LEProc.exe" set "LEPROC=%APPDATA%\\FapTool\\tools\\LocaleEmulator\\LEProc.exe"',
    'if not defined LEPROC if exist "%LOCALAPPDATA%\\LocaleEmulator\\LEProc.exe" set "LEPROC=%LOCALAPPDATA%\\LocaleEmulator\\LEProc.exe"',
    'if not defined LEPROC if exist "%ProgramFiles%\\Locale Emulator\\LEProc.exe" set "LEPROC=%ProgramFiles%\\Locale Emulator\\LEProc.exe"',
    'if not defined LEPROC if exist "%ProgramFiles(x86)%\\Locale Emulator\\LEProc.exe" set "LEPROC=%ProgramFiles(x86)%\\Locale Emulator\\LEProc.exe"',
    'if not defined LEPROC if exist "C:\\LocaleEmulator\\LEProc.exe" set "LEPROC=C:\\LocaleEmulator\\LEProc.exe"',
    'if not defined LEPROC if exist "D:\\LocaleEmulator\\LEProc.exe" set "LEPROC=D:\\LocaleEmulator\\LEProc.exe"',
    'if not defined LEPROC (',
    '  for /f "delims=" %%I in (\'where LEProc.exe 2^>nul\') do if not defined LEPROC set "LEPROC=%%I"',
    ')',
    'if defined LEPROC (',
    '  for %%D in ("%LEPROC%") do set "LEDIR=%%~dpD"',
    '  if not exist "%LEDIR%LoaderDll.dll" (',
    '    echo [FapTool] 偵測到 Locale Emulator 核心檔案 LoaderDll.dll 遺失（可能被防毒軟體隔離），請將 tools\\LocaleEmulator 加入防毒白名單後於 FapTool 重新安裝。',
    '    pause',
    '    exit /b 1',
    '  )',
    '  if not exist "%LEDIR%LECommonLibrary.dll" (',
    '    echo [FapTool] 偵測到 Locale Emulator 核心檔案 LECommonLibrary.dll 遺失，請於 FapTool 重新點擊「免轉區啟動」或「安裝轉區元件 (LE)」自動補齊。',
    '    pause',
    '    exit /b 1',
    '  )',
    '  echo [FapTool] 正在以日本區碼 (ja-JP / CP932) 啟動遊戲...',
    '  start "" /D "%~dp0" "%LEPROC%" "%GAME_EXE%"',
    '  exit /b 0',
    ')',
    'echo [FapTool] 尚未在本機偵測到 Locale Emulator (LEProc.exe)。',
    'echo 請在 FapTool 工作台點擊「免轉區啟動」或「安裝轉區元件 (LE)」自動下載安裝後再執行本批次檔。',
    'echo 目前將嘗試直接啟動原主程式...',
    'start "" /D "%~dp0" "%GAME_EXE%"',
    'exit /b 0',
    '',
  ];
  return lines.join('\r\n');
}

/**
 * Detects if a game directory has obvious Shift-JIS-unzipped-on-Big5-Windows mojibake filenames
 * (e.g., high concentration of rare Big5/CJK compatibility chars like `偵`, `僀`, `儐`, `乽`, `乿`, `긚`
 * or replacement char ``).
 */
export function detectMojibakeFilenames(gameDir: string): string[] {
  const root = path.resolve(gameDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return [];

  const MOJIBAKE_RE =
    /[\uFFFD]|(?:[僀-儾抣-揯乽乿墶峀恖捈敾椵樀檍沀浤煶瑓璲聧膤臙錺鑢陚隵韙頊颭駧騂鬮鯢]{2,})|(?:[\u00C0-\u00FF][^\sA-Za-z0-9]{0,2}){2,}/;
  const bad: string[] = [];
  try {
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (MOJIBAKE_RE.test(ent.name)) {
        bad.push(ent.name);
        if (bad.length >= 10) break;
      }
    }
  } catch {
    // ignore
  }
  return bad;
}

/**
 * Detects whether Locale Remulator (`LRProc.exe` + `LRHookx32.dll` + `LRHookx64.dll` + `LRSubMenus.dll`)
 * is intact inside `<toolsDir>/LocaleRemulator/`.
 */
export function detectLocaleRemulator(
  toolsDir: string,
  platform: NodeJS.Platform = process.platform,
): { installed: boolean; lr_proc_path: string; missing_core_dlls: string[]; platform_supported: boolean } {
  const platformSupported = platform === 'win32';
  const lrDir = path.join(path.resolve(toolsDir), 'LocaleRemulator');
  const lrExe = path.join(lrDir, 'LRProc.exe');
  if (fs.existsSync(lrExe) && fs.statSync(lrExe).isFile()) {
    const missing = getMissingFilesInDir(lrDir, LR_CORE_FILES);
    return {
      installed: missing.length === 0,
      lr_proc_path: missing.length === 0 ? lrExe : '',
      missing_core_dlls: missing,
      platform_supported: platformSupported,
    };
  }
  return {
    installed: false,
    lr_proc_path: '',
    missing_core_dlls: [],
    platform_supported: platformSupported,
  };
}

/**
 * Builds an official `LRConfig.xml` targeting Japanese Shift-JIS (CP932 / LCID 1041 / Tokyo Time)
 * compatible with `InWILL/Locale_Remulator` (`LRProc.exe` + `LRSubMenus.dll`).
 */
export function buildLocaleRemulatorConfigXml(): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<LRConfig>',
    '  <Profiles Type="exe">',
    `    <Profile Name="Run in Japanese (FapTool)" Guid="${LE_PROFILE_GUID}">`,
    '      <Location>ja-JP</Location>',
    '      <CodePage>932</CodePage>',
    '      <LCID>1041</LCID>',
    '      <TimeZone>Tokyo Standard Time</TimeZone>',
    '      <Bias>540</Bias>',
    '      <RunAsAdmin>false</RunAsAdmin>',
    '      <HookIME>false</HookIME>',
    '      <HookLCID>true</HookLCID>',
    '    </Profile>',
    '  </Profiles>',
    '</LRConfig>',
    '',
  ].join('\r\n');
}

/**
 * Downloads and installs official `InWILL/Locale_Remulator` into `<toolsDir>/LocaleRemulator/`.
 * Unlike classic Locale Emulator, Locale Remulator directly detours `MultiByteToWideChar` &
 * `WideCharToMultiByte` (forcing CP932 even when Windows 10/11 global UTF-8 Beta `CP65001` is on)
 * and supports both x86 and x64 executables.
 */
export async function installLocaleRemulator(
  toolsDir: string,
  fetchFn: typeof fetch = fetch,
  options: { forceReinstall?: boolean } = {},
): Promise<{ ok: boolean; lr_proc_path: string; version: string }> {
  const destDir = path.resolve(toolsDir, 'LocaleRemulator');
  const existing = detectLocaleRemulator(toolsDir);
  if (!options.forceReinstall && existing.installed && existing.lr_proc_path) {
    const cfgPath = path.join(destDir, 'LRConfig.xml');
    if (!fs.existsSync(cfgPath) || !fs.readFileSync(cfgPath, 'utf8').includes(LE_PROFILE_GUID)) {
      fs.writeFileSync(cfgPath, buildLocaleRemulatorConfigXml(), 'utf8');
    }
    return { ok: true, lr_proc_path: existing.lr_proc_path, version: 'existing' };
  }

  const headers = {
    'User-Agent': 'FapTool-LocaleHelper/2.10',
    Accept: 'application/vnd.github+json',
  };
  const relResp = await fetchFn('https://api.github.com/repos/InWILL/Locale_Remulator/releases/latest', {
    headers,
    signal: AbortSignal.timeout(15000),
  });
  if (!relResp.ok) {
    throw new Error(`無法取得官方 Locale Remulator 發行資訊 (HTTP ${relResp.status})`);
  }
  const relJson = (await relResp.json()) as {
    tag_name?: string;
    assets?: Array<{ name?: string; browser_download_url?: string }>;
  };
  const version = String(relJson.tag_name || 'latest');
  const zipAsset = (relJson.assets || []).find(
    (a) => typeof a.name === 'string' && /\.zip$/i.test(a.name) && typeof a.browser_download_url === 'string',
  );
  if (!zipAsset?.browser_download_url) {
    throw new Error('找不到官方 Locale Remulator ZIP 下載檔案');
  }
  if (!isAllowedLeDownloadUrl(zipAsset.browser_download_url)) {
    throw new Error(`拒絕非官方 GitHub 下載來源：${zipAsset.browser_download_url}`);
  }

  const zipResp = await fetchFn(zipAsset.browser_download_url, {
    headers: { 'User-Agent': 'FapTool-LocaleHelper/2.10' },
    signal: AbortSignal.timeout(45000),
  });
  if (!zipResp.ok) {
    throw new Error(`下載 Locale Remulator 失敗 (HTTP ${zipResp.status})`);
  }
  const zipBuf = Buffer.from(await zipResp.arrayBuffer());
  const zip = await JSZip.loadAsync(zipBuf);

  fs.mkdirSync(destDir, { recursive: true });
  for (const [entryName, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const cleanRel = entryName.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..')) continue;
    const outPath = path.resolve(destDir, cleanRel);
    if (outPath !== destDir && !outPath.startsWith(destDir + path.sep)) {
      throw new Error(`偵測到不安全的 ZIP 路徑：${entryName}`);
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const bytes = await entry.async('nodebuffer');
    fs.writeFileSync(outPath, bytes);
  }

  const foundProc = path.join(destDir, 'LRProc.exe');
  if (!fs.existsSync(foundProc)) {
    for (const ent of fs.readdirSync(destDir, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        const sub = path.join(destDir, ent.name, 'LRProc.exe');
        if (fs.existsSync(sub)) {
          const subDir = path.join(destDir, ent.name);
          for (const f of fs.readdirSync(subDir)) {
            const target = path.join(destDir, f);
            try {
              if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
            } catch {
              // ignore
            }
            fs.renameSync(path.join(subDir, f), target);
          }
          try {
            fs.rmdirSync(subDir);
          } catch {
            // ignore
          }
          break;
        }
      }
    }
  }

  const missingCore = getMissingFilesInDir(destDir, LR_CORE_FILES);
  if (missingCore.length > 0) {
    throw new Error(
      `Locale Remulator 核心檔案不完整（缺少 ${missingCore.join(', ')}；若遭防毒軟體隔離，請將 ${destDir} 加入白名單後再試）`,
    );
  }

  fs.writeFileSync(path.join(destDir, 'LRConfig.xml'), buildLocaleRemulatorConfigXml(), 'utf8');
  return { ok: true, lr_proc_path: foundProc, version };
}

/**
 * Detects whether Locale Emulator (`LEProc.exe` + required core DLLs `LECommonLibrary.dll`,
 * `LoaderDll.dll` & `LocaleEmulator.dll`) and Locale Remulator are intact, along with Windows'
 * global ANSI Code Page (`ACP = 65001` UTF-8 Beta check).
 */
export function detectLocaleEmulator(
  toolsDir: string,
  platform: NodeJS.Platform = process.platform,
): LocaleEmulatorStatus {
  const platformSupported = platform === 'win32';
  const lr = detectLocaleRemulator(toolsDir, platform);
  const cpInfo = detectWindowsSystemCodePage(platform);
  const extraStatus = {
    remulator_installed: lr.installed,
    lr_proc_path: lr.lr_proc_path,
    system_acp: cpInfo.acp,
    utf8_beta_enabled: cpInfo.utf8_beta_enabled,
  };

  let partialMissing: string[] = [];
  const managedExe = path.join(path.resolve(toolsDir), 'LocaleEmulator', 'LEProc.exe');
  if (fs.existsSync(managedExe) && fs.statSync(managedExe).isFile()) {
    const missing = getMissingLeCoreDlls(managedExe);
    if (missing.length === 0) {
      return {
        installed: true,
        le_proc_path: managedExe,
        source: 'managed',
        platform_supported: platformSupported,
        missing_core_dlls: [],
        ...extraStatus,
      };
    }
    partialMissing = missing;
  }

  const sysCandidates: string[] = [];
  const env = process.env;
  if (env.LOCALAPPDATA) {
    sysCandidates.push(
      path.join(env.LOCALAPPDATA, 'LocaleEmulator', 'LEProc.exe'),
      path.join(env.LOCALAPPDATA, 'Locale Emulator', 'LEProc.exe'),
    );
  }
  if (env.APPDATA) {
    sysCandidates.push(path.join(env.APPDATA, 'LocaleEmulator', 'LEProc.exe'));
  }
  if (env.ProgramFiles) {
    sysCandidates.push(
      path.join(env.ProgramFiles, 'Locale Emulator', 'LEProc.exe'),
      path.join(env.ProgramFiles, 'LocaleEmulator', 'LEProc.exe'),
    );
  }
  if (env['ProgramFiles(x86)']) {
    sysCandidates.push(
      path.join(env['ProgramFiles(x86)'], 'Locale Emulator', 'LEProc.exe'),
      path.join(env['ProgramFiles(x86)'], 'LocaleEmulator', 'LEProc.exe'),
    );
  }
  if (platformSupported) {
    sysCandidates.push('C:\\LocaleEmulator\\LEProc.exe', 'D:\\LocaleEmulator\\LEProc.exe');
  }
  if (env.PATH) {
    for (const dir of env.PATH.split(path.delimiter)) {
      if (dir.trim()) sysCandidates.push(path.join(dir.trim(), 'LEProc.exe'));
    }
  }

  for (const cand of sysCandidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        const missing = getMissingLeCoreDlls(cand);
        if (missing.length === 0) {
          return {
            installed: true,
            le_proc_path: cand,
            source: 'system',
            platform_supported: platformSupported,
            missing_core_dlls: [],
            ...extraStatus,
          };
        }
        if (partialMissing.length === 0) partialMissing = missing;
      }
    } catch {
      // ignore permission errors
    }
  }

  return {
    installed: false,
    le_proc_path: '',
    source: 'none',
    platform_supported: platformSupported,
    ...(partialMissing.length > 0 ? { missing_core_dlls: partialMissing } : {}),
    ...extraStatus,
  };
}

/**
 * Generates `<Game>.exe.le.config`, `FapTool_免轉區啟動.bat`, and (when the executable has no
 * embedded Win32 manifest) a Windows 11 `<activeCodePage>ja-JP</activeCodePage>` side-by-side
 * manifest inside `gameDir` for commercial Japanese Windows executables.
 */
export function writeWindowsLocaleSupportFiles(
  gameDir: string,
  options: { managedLeProcPath?: string } = {},
): { exeName?: string; leConfigRel?: string; launcherBatRel?: string; manifestRel?: string; createdFiles: string[] } {
  const root = path.resolve(gameDir);
  const createdFiles: string[] = [];
  const exePath = findPrimaryGameExe(root);
  if (!exePath) {
    return { createdFiles };
  }

  const exeName = path.basename(exePath);
  const leConfigRel = `${exeName}.le.config`;
  const leConfigPath = path.join(root, leConfigRel);
  const launcherBatPath = path.join(root, LOCALE_LAUNCHER_BAT_NAME);

  const leConfigExisted = fs.existsSync(leConfigPath);
  const batExisted = fs.existsSync(launcherBatPath);

  fs.writeFileSync(leConfigPath, buildLocaleEmulatorConfigXml(exeName), 'utf8');
  if (!leConfigExisted) createdFiles.push(leConfigRel);

  fs.writeFileSync(launcherBatPath, buildLocaleLauncherBat(exeName, options.managedLeProcPath), 'utf8');
  if (!batExisted) createdFiles.push(LOCALE_LAUNCHER_BAT_NAME);

  let manifestRel: string | undefined;
  const candidateManifestRel = `${exeName}.manifest`;
  const manifestPath = path.join(root, candidateManifestRel);
  if (!fs.existsSync(manifestPath) && !hasEmbeddedPeManifest(exePath)) {
    try {
      fs.writeFileSync(manifestPath, buildJapaneseActiveCodePageManifest(exeName), 'utf8');
      manifestRel = candidateManifestRel;
      createdFiles.push(candidateManifestRel);
    } catch {
      // ignore
    }
  }

  return {
    exeName,
    leConfigRel,
    launcherBatRel: LOCALE_LAUNCHER_BAT_NAME,
    ...(manifestRel ? { manifestRel } : {}),
    createdFiles,
  };
}

/**
 * Downloads and installs the official open-source Locale Emulator (`xupefei/Locale-Emulator`)
 * into `<toolsDir>/LocaleEmulator/` with strict HTTPS host allowlist, Zip-Slip confinement,
 * automatic extraction of `LECommonLibrary.dll` from `LEInstaller.exe`, core-DLL verification
 * (`LECommonLibrary.dll`, `LoaderDll.dll`, `LocaleEmulator.dll`), and pre-seeded `LEConfig.xml`.
 */
export async function installLocaleEmulator(
  toolsDir: string,
  fetchFn: typeof fetch = fetch,
  options: { forceReinstall?: boolean; preferManaged?: boolean } = {},
): Promise<{ ok: boolean; le_proc_path: string; version: string }> {
  const destDir = path.resolve(toolsDir, 'LocaleEmulator');
  const managedProc = path.join(destDir, 'LEProc.exe');

  // Self-heal an existing managed folder that was unzipped before LECommonLibrary.dll extraction existed
  if (!options.forceReinstall && fs.existsSync(managedProc) && getMissingLeCoreDlls(managedProc).length > 0) {
    extractEmbeddedLeDllsFromInstaller(destDir);
    if (getMissingLeCoreDlls(managedProc).length === 0) {
      const globalCfgPath = path.join(destDir, 'LEConfig.xml');
      if (!fs.existsSync(globalCfgPath)) {
        fs.writeFileSync(globalCfgPath, buildLocaleEmulatorConfigXml('Run in Japanese'), 'utf8');
      }
      return { ok: true, le_proc_path: managedProc, version: 'repaired' };
    }
  }

  if (!options.forceReinstall) {
    const existing = detectLocaleEmulator(toolsDir);
    if (existing.installed && (!options.preferManaged || existing.source === 'managed')) {
      return { ok: true, le_proc_path: existing.le_proc_path, version: 'existing' };
    }
  }

  const headers = {
    'User-Agent': 'FapTool-LocaleHelper/2.10',
    Accept: 'application/vnd.github+json',
  };

  let downloadUrl = '';
  let version = 'latest';

  const relResp = await fetchFn('https://api.github.com/repos/xupefei/Locale-Emulator/releases/latest', {
    headers,
    signal: AbortSignal.timeout(15000),
  });
  if (!relResp.ok) {
    throw new Error(`無法取得官方 Locale Emulator 發行資訊 (HTTP ${relResp.status})`);
  }
  const relJson = (await relResp.json()) as {
    tag_name?: string;
    assets?: Array<{ name?: string; browser_download_url?: string }>;
  };
  version = String(relJson.tag_name || 'latest');
  const zipAsset = (relJson.assets || []).find(
    (a) => typeof a.name === 'string' && /\.zip$/i.test(a.name) && typeof a.browser_download_url === 'string',
  );
  if (!zipAsset?.browser_download_url) {
    throw new Error('找不到官方 Locale Emulator ZIP 下載檔案');
  }
  if (!isAllowedLeDownloadUrl(zipAsset.browser_download_url)) {
    throw new Error(`拒絕非官方 GitHub 下載來源：${zipAsset.browser_download_url}`);
  }
  downloadUrl = zipAsset.browser_download_url;

  const zipResp = await fetchFn(downloadUrl, {
    headers: { 'User-Agent': 'FapTool-LocaleHelper/2.10' },
    signal: AbortSignal.timeout(45000),
  });
  if (!zipResp.ok) {
    throw new Error(`下載 Locale Emulator 失敗 (HTTP ${zipResp.status})`);
  }
  const zipBuf = Buffer.from(await zipResp.arrayBuffer());
  const zip = await JSZip.loadAsync(zipBuf);

  fs.mkdirSync(destDir, { recursive: true });

  for (const [entryName, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const cleanRel = entryName.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanRel || cleanRel.includes('..')) continue;
    const outPath = path.resolve(destDir, cleanRel);
    if (outPath !== destDir && !outPath.startsWith(destDir + path.sep)) {
      throw new Error(`偵測到不安全的 ZIP 路徑：${entryName}`);
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const bytes = await entry.async('nodebuffer');
    fs.writeFileSync(outPath, bytes);
  }

  // Locate LEProc.exe (either at destDir root or inside a single versioned subfolder)
  const foundProc = path.join(destDir, 'LEProc.exe');
  if (!fs.existsSync(foundProc)) {
    for (const ent of fs.readdirSync(destDir, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        const sub = path.join(destDir, ent.name, 'LEProc.exe');
        if (fs.existsSync(sub)) {
          const subDir = path.join(destDir, ent.name);
          for (const f of fs.readdirSync(subDir)) {
            const target = path.join(destDir, f);
            try {
              if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
            } catch {
              // ignore
            }
            fs.renameSync(path.join(subDir, f), target);
          }
          try {
            fs.rmdirSync(subDir);
          } catch {
            // ignore
          }
          break;
        }
      }
    }
  }

  // Extract LECommonLibrary.dll & LEContextMenuHandler.dll embedded inside LEInstaller.exe
  extractEmbeddedLeDllsFromInstaller(destDir);

  const missingCore = getMissingLeCoreDlls(foundProc);
  if (missingCore.length > 0) {
    throw new Error(
      `Locale Emulator 核心檔案不完整（缺少 ${missingCore.join(', ')}；若遭 Windows Defender / 防毒軟體隔離，請將 ${destDir} 加入白名單後再試）`,
    );
  }

  // Pre-seed global LEConfig.xml with Japanese profile so LEProc.exe never prompts or fails on read-only paths
  const globalCfgPath = path.join(destDir, 'LEConfig.xml');
  if (!fs.existsSync(globalCfgPath)) {
    fs.writeFileSync(globalCfgPath, buildLocaleEmulatorConfigXml('Run in Japanese'), 'utf8');
  }

  return { ok: true, le_proc_path: foundProc, version };
}

export type LaunchMode = 'locale_emulator' | 'locale_remulator' | 'direct_x64';

export type SpawnDetachedFn = (
  exePath: string,
  args: string[],
  cwd: string,
  mode?: LaunchMode,
) => Promise<void>;

export function formatLaunchExitError(
  code: number,
  mode: LaunchMode = 'locale_emulator',
  stderrText = '',
): string {
  const cleanStderr = stderrText
    .replace(/\r/g, ' ')
    .replace(/\n+/g, ' | ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 260);
  const stderrHint = cleanStderr ? `（${cleanStderr}）` : '';
  if (mode === 'direct_x64') {
    return `遊戲主程式異常結束 (exit code ${code})${stderrHint}`;
  }
  if (mode === 'locale_remulator') {
    if (code === 3221225781 || code === -1073741515) {
      return `Locale Remulator 缺少系統執行元件 VCRUNTIME140.dll (exit code ${code})${stderrHint}，請安裝 Microsoft Visual C++ 2015–2022 轉散發套件`;
    }
    return `Locale Remulator 啟動異常 (exit code ${code})${stderrHint}，請確認 LRHookx32.dll / LRHookx64.dll 未被防毒軟體隔離`;
  }
  if (DOTNET_CLR_UNHANDLED_EXIT_CODES.has(code)) {
    return `Locale Emulator 啟動元件發生 .NET 執行期異常 (exit code ${code} / 0xE0434352)${stderrHint}，請確認 LECommonLibrary.dll 與 LoaderDll.dll 完整且未被防毒軟體隔離，或重新安裝轉區元件`;
  }
  return `啟動程式異常結束 (exit code ${code})${stderrHint}，請確認 Locale Emulator 核心 DLL (LECommonLibrary.dll / LoaderDll.dll / LocaleEmulator.dll) 未被防毒軟體隔離`;
}

function isDotNetClrCrashError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /\b3762504530\b|-532462766|0xE0434352|LECommonLibrary/i.test(msg);
}

function defaultSpawnDetached(
  exePath: string,
  args: string[],
  cwd: string,
  mode: LaunchMode = 'locale_emulator',
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stderrBuf = '';
    const child = spawn(exePath, args, {
      cwd,
      detached: true,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: false,
    });

    if (child.stderr) {
      child.stderr.on('data', (chunk: Buffer | string) => {
        if (stderrBuf.length < 2048) {
          stderrBuf += String(chunk);
        }
      });
    }

    const detachStderr = () => {
      if (child.stderr) {
        child.stderr.removeAllListeners();
        try {
          child.stderr.destroy();
        } catch {
          // ignore
        }
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      detachStderr();
      child.unref();
      resolve();
    }, 450);

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detachStderr();
      reject(err);
    });

    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const captured = stderrBuf;
      detachStderr();
      if (typeof code === 'number' && code !== 0) {
        reject(new Error(formatLaunchExitError(code, mode, captured)));
      } else {
        // LEProc.exe / LRProc.exe exits with code 0 after spawning the target game process
        resolve();
      }
    });
  });
}

/**
 * Launches a desktop Japanese game executable on Windows under Japanese CP932 / ja-JP locale:
 * - Automatically detects non-Shift-JIS characters in the folder path (e.g. `风` U+98CE) and
 *   mounts a zero-copy pure-ASCII NTFS junction so legacy KiriKiri2 / WOLF engines never fail on paths.
 * - Automatically detects Windows 10/11 global UTF-8 Beta (`ACP = 65001`), which breaks classic
 *   Locale Emulator's PEB swap, and automatically switches to `Locale Remulator` (`LRProc.exe` with
 *   direct `MultiByteToWideChar`/`WideCharToMultiByte` CP932 detours + x86/x64 support).
 * - Self-heals missing `LECommonLibrary.dll` from `LEInstaller.exe` and auto-retries on `.NET`
 *   `0xE0434352` crashes.
 */
export async function launchGameWithLocaleEmulator(
  gameDir: string,
  toolsDir: string,
  options: {
    autoInstall?: boolean;
    platform?: NodeJS.Platform;
    systemAcp?: number | null;
    fetchFn?: typeof fetch;
    spawnFn?: SpawnDetachedFn;
  } = {},
): Promise<{
  ok: boolean;
  exe_name: string;
  arch: PeArchitecture;
  mode: LaunchMode;
  le_proc_path: string;
  le_config_rel?: string;
  used_ascii_junction?: boolean;
  non_sjis_chars?: string[];
  utf8_beta_enabled?: boolean;
  utf8_beta_warning?: string;
  note?: string;
}> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    throw new Error(
      '一鍵免轉區啟動僅支援 Windows 電腦本機執行（已為您生成 FapTool_免轉區啟動.bat 與 .le.config 供 Windows 直接雙擊使用）',
    );
  }
  const root = path.resolve(gameDir);
  const exePath = findPrimaryGameExe(root);
  if (!exePath) {
    throw new Error('在此遊戲資料夾找不到可執行的遊戲主程式 (.exe)');
  }

  const exeName = path.basename(exePath);
  const arch = detectPeArchitecture(exePath);
  const spawnFn = options.spawnFn ?? defaultSpawnDetached;
  const fetchFn = options.fetchFn ?? fetch;

  const systemAcp =
    options.systemAcp !== undefined ? options.systemAcp : detectWindowsSystemCodePage(platform).acp;
  const utf8Beta = systemAcp === 65001;
  const nonSjisChars = findNonShiftJisChars(exePath);

  // If the folder path has characters unrepresentable in Shift-JIS (e.g. Simplified Chinese `风`)
  // or spaces/non-ASCII under UTF-8 Beta, create a zero-copy pure-ASCII NTFS junction.
  const needsAsciiJunction =
    nonSjisChars.length > 0 || (utf8Beta && (!isPureAsciiPath(exePath) || /\s/.test(exePath)));
  let launchDir = root;
  let usedAsciiJunction = false;
  if (needsAsciiJunction) {
    const j = ensureAsciiLaunchDir(root, toolsDir, { platform });
    launchDir = j.launchDir;
    usedAsciiJunction = j.usedJunction;
  }
  const launchExePath = path.join(launchDir, exeName);

  const junctionNote = usedAsciiJunction
    ? nonSjisChars.length > 0
      ? `（偵測到路徑含非日文字元「${nonSjisChars.slice(0, 4).join('')}」，已自動透過純英文路徑連結啟動）`
      : '（已自動透過純英文路徑連結啟動）'
    : '';

  const utf8WarningText = utf8Beta
    ? '偵測到您的 Windows 已勾選「Beta：使用 Unicode UTF-8 提供全球語言支援 (CP65001)」，該選項會與舊版日文遊戲（特別是 KiriKiri2）衝突並造成「ANSI 文字列を UNICODE に変換できません」亂碼錯誤。若遊戲仍跳出字碼錯誤，請點擊「開啟 Windows 地區設定」→「變更系統地區設定」取消勾選 UTF-8 Beta 後重新開機。'
    : undefined;

  // When Windows global UTF-8 Beta (CP65001) is enabled, classic Locale Emulator cannot override
  // MultiByteToWideChar(CP_ACP); prefer Locale Remulator (direct CP932 API detours, supports x86 & x64).
  if (utf8Beta) {
    let lrStatus = detectLocaleRemulator(toolsDir, platform);
    if (!lrStatus.installed && options.autoInstall !== false) {
      try {
        await installLocaleRemulator(toolsDir, fetchFn);
        lrStatus = detectLocaleRemulator(toolsDir, platform);
      } catch {
        // fall through to classic LE / direct launch with clear UTF-8 warning
      }
    }
    if (lrStatus.installed && lrStatus.lr_proc_path) {
      const lrDir = path.dirname(lrStatus.lr_proc_path);
      const lrCfg = path.join(lrDir, 'LRConfig.xml');
      try {
        if (!fs.existsSync(lrCfg) || !fs.readFileSync(lrCfg, 'utf8').includes(LE_PROFILE_GUID)) {
          fs.writeFileSync(lrCfg, buildLocaleRemulatorConfigXml(), 'utf8');
        }
      } catch {
        // ignore
      }
      // Guard against Locale Remulator Issue #89 (non-ASCII path to LRHookx64.dll under UTF-8)
      let effectiveLrProc = lrStatus.lr_proc_path;
      if (!isPureAsciiPath(lrDir) || /\s/.test(lrDir)) {
        const jLr = ensureAsciiLaunchDir(lrDir, toolsDir, { platform, prefix: 'lr_' });
        if (jLr.usedJunction) {
          effectiveLrProc = path.join(jLr.launchDir, 'LRProc.exe');
        }
      }
      const support = writeWindowsLocaleSupportFiles(root);
      try {
        await spawnFn(effectiveLrProc, [LE_PROFILE_GUID, launchExePath], launchDir, 'locale_remulator');
        return {
          ok: true,
          exe_name: exeName,
          arch,
          mode: 'locale_remulator',
          le_proc_path: effectiveLrProc,
          ...(support.leConfigRel ? { le_config_rel: support.leConfigRel } : {}),
          used_ascii_junction: usedAsciiJunction,
          ...(nonSjisChars.length > 0 ? { non_sjis_chars: nonSjisChars } : {}),
          utf8_beta_enabled: true,
          utf8_beta_warning: utf8WarningText,
          note: `偵測到 Windows UTF-8 Beta (CP65001)，已自動改用 Locale Remulator (CP932) 啟動 ${exeName}${junctionNote}`,
        };
      } catch {
        // If LRProc failed (e.g. missing VCRUNTIME140.dll), fall through to LE / direct with warning
      }
    }
  }

  // 64-bit Windows executables cannot be injected by 32-bit Locale Emulator v2.5.0.1
  if (arch === 'x64') {
    await spawnFn(launchExePath, [], launchDir, 'direct_x64');
    return {
      ok: true,
      exe_name: exeName,
      arch,
      mode: 'direct_x64',
      le_proc_path: '',
      used_ascii_junction: usedAsciiJunction,
      ...(nonSjisChars.length > 0 ? { non_sjis_chars: nonSjisChars } : {}),
      ...(utf8Beta ? { utf8_beta_enabled: true, utf8_beta_warning: utf8WarningText } : {}),
      note: `此遊戲主程式為 64 位元原生 Unicode 執行檔，已直接啟動（不需 32 位元 Locale Emulator 注入）${junctionNote}`,
    };
  }

  // Self-heal existing managed LocaleEmulator dir if LECommonLibrary.dll was never extracted
  const managedDir = path.resolve(toolsDir, 'LocaleEmulator');
  const managedProc = path.join(managedDir, 'LEProc.exe');
  if (fs.existsSync(managedProc) && getMissingLeCoreDlls(managedProc).length > 0) {
    extractEmbeddedLeDllsFromInstaller(managedDir);
  }

  let status = detectLocaleEmulator(toolsDir, platform);
  if (!status.installed && options.autoInstall !== false) {
    await installLocaleEmulator(toolsDir, fetchFn);
    status = detectLocaleEmulator(toolsDir, platform);
  }
  if (!status.installed || !status.le_proc_path) {
    const missHint =
      status.missing_core_dlls && status.missing_core_dlls.length > 0
        ? `（缺少 ${status.missing_core_dlls.join(', ')}，請檢查防毒軟體是否隔離）`
        : '';
    throw new Error(`尚未完整安裝 Locale Emulator (LEProc.exe)${missHint}，請先點擊「安裝轉區元件 (LE)」後再試`);
  }

  const prepareAndLaunch = async (leProcPath: string) => {
    const leDir = path.dirname(leProcPath);
    try {
      const globalCfg = path.join(leDir, 'LEConfig.xml');
      if (!fs.existsSync(globalCfg)) {
        fs.writeFileSync(globalCfg, buildLocaleEmulatorConfigXml('Run in Japanese'), 'utf8');
      }
    } catch {
      // ignore read-only Program Files install
    }
    const support = writeWindowsLocaleSupportFiles(root, { managedLeProcPath: leProcPath });
    await spawnFn(leProcPath, [launchExePath], leDir, 'locale_emulator');
    return support;
  };

  let support: ReturnType<typeof writeWindowsLocaleSupportFiles>;
  try {
    support = await prepareAndLaunch(status.le_proc_path);
  } catch (err) {
    if (options.autoInstall !== false && isDotNetClrCrashError(err)) {
      const repaired = await installLocaleEmulator(toolsDir, fetchFn, {
        forceReinstall: status.source === 'managed',
        preferManaged: true,
      });
      status = detectLocaleEmulator(toolsDir, platform);
      const retryProc = repaired.le_proc_path || status.le_proc_path;
      support = await prepareAndLaunch(retryProc);
      status = { ...status, le_proc_path: retryProc };
    } else {
      throw err;
    }
  }

  return {
    ok: true,
    exe_name: exeName,
    arch,
    mode: 'locale_emulator',
    le_proc_path: status.le_proc_path,
    ...(support.leConfigRel ? { le_config_rel: support.leConfigRel } : {}),
    used_ascii_junction: usedAsciiJunction,
    ...(nonSjisChars.length > 0 ? { non_sjis_chars: nonSjisChars } : {}),
    ...(utf8Beta ? { utf8_beta_enabled: true, utf8_beta_warning: utf8WarningText } : {}),
    ...(junctionNote ? { note: `已透過日本區碼 (ja-JP / CP932) 啟動 ${exeName}${junctionNote}` } : {}),
  };
}

// ---------------------------------------------------------------------------
// Artemis Engine Safe CG/Scene/Movie Unlock Scanner & Lua 5.1 QoL/Font/Glossary Hook
// ---------------------------------------------------------------------------

export const ARTEMIS_FAPTOOL_LUA_MARKER = '-- FapTool Artemis Traditional Chinese Font, Glossary & Safe CG Unlock Hook';
export const ARTEMIS_FAPTOOL_LUA_END_MARKER = '-- [/FapTool Artemis Hook]';

export interface ArtemisCgFlagSpec {
  table: 'gscr' | 'sys' | 'flg';
  key: string;
  subKey?: string;
}

export interface ArtemisQolLuaOptions {
  enableCgUnlock?: boolean;
  cgFlags?: ArtemisCgFlagSpec[];
  nameGlossary?: Record<string, string>;
  /** Dialogue & UI font scale percentage (75–180, default 100). */
  fontScalePct?: number;
  /** Optional relative path to bundled Traditional Chinese font inside archive (e.g. `font/faptool_tc.otf`). */
  tcFontRelPath?: string;
}

/**
 * Ensures Artemis `system.ini` declares `CHARSET = UTF-8` under `[WINDOWS]` (and updates any
 * legacy `CHARSET = Shift_JIS` / `SJIS` / `CP932` entry to `UTF-8`) while preserving all other
 * platform sections, resolution settings, and comments. Always returns UTF-8 without BOM.
 */
export function patchArtemisSystemIni(rawIni: string): { patched: string; changed: boolean } {
  const cleaned = rawIni.replace(/^\uFEFF/, '');
  const eol = cleaned.includes('\r\n') ? '\r\n' : '\n';

  if (!cleaned.trim()) {
    return {
      patched: `[WINDOWS]${eol}CHARSET = UTF-8${eol}`,
      changed: true,
    };
  }

  const lines = cleaned.split(/\r?\n/);
  let currentSection = '';
  let hasWindowsSection = false;
  let windowsHasCharset = false;
  let windowsSectionEndIdx = -1;
  let changed = rawIni.startsWith('\uFEFF');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const secMatch = /^\[([^\]]+)\]/.exec(trimmed);
    if (secMatch) {
      if (currentSection === 'WINDOWS' && windowsSectionEndIdx < 0) {
        windowsSectionEndIdx = i;
      }
      currentSection = secMatch[1].trim().toUpperCase();
      if (currentSection === 'WINDOWS') {
        hasWindowsSection = true;
      }
      continue;
    }

    if (trimmed.startsWith(';') || trimmed.startsWith('#') || trimmed.startsWith('//')) {
      continue;
    }

    const kvMatch = /^(\s*CHARSET\s*=\s*)([^;#\r\n]*)(.*)$/i.exec(line);
    if (kvMatch) {
      const curVal = kvMatch[2].trim();
      if (currentSection === 'WINDOWS') windowsHasCharset = true;
      if (curVal.toUpperCase() !== 'UTF-8') {
        lines[i] = `${kvMatch[1]}UTF-8${kvMatch[3]}`;
        changed = true;
      }
    }
  }

  if (currentSection === 'WINDOWS' && windowsSectionEndIdx < 0) {
    windowsSectionEndIdx = lines.length;
  }

  if (!hasWindowsSection) {
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
    lines.push('', '[WINDOWS]', 'CHARSET = UTF-8', '');
    changed = true;
  } else if (!windowsHasCharset) {
    let insertAt = windowsSectionEndIdx >= 0 ? windowsSectionEndIdx : lines.length;
    while (insertAt > 0 && lines[insertAt - 1].trim() === '') insertAt--;
    lines.splice(insertAt, 0, 'CHARSET = UTF-8');
    changed = true;
  }

  return {
    patched: lines.join(eol),
    changed,
  };
}

const ARTEMIS_JP_FONT_FACE_RE =
  /(?:ms\s*p?\s*(?:gothic|mincho|ui\s*gothic)|msgothic|msmincho|meiryo|yu\s*(?:gothic|mincho)|yugoth|hiragino|kozuka|fot-[a-z0-9_-]+|source\s*han\s*(?:sans|serif)\s*jp|noto\s*(?:sans|serif)\s*(?:jp|cjk\s*jp)|ipa\s*p?\s*(?:gothic|mincho)|vl\s*gothic|motoya|migmix|mplus|ＭＳ\s*Ｐ?(?:ゴシック|明朝)|メイリオ|游(?:ゴシック|明朝)|ヒラギノ|小塚|源ノ(?:角|明))/i;

/**
 * Patches Artemis `.tbl` / `.lua` UI & font tables (such as `system/table/list_windows.tbl` and
 * `list_windows_ja.tbl`) to:
 * 1. Replace Japanese-only font faces (`MS Gothic`, `Meiryo`, `Yu Gothic`, `FOT-Rodin`, etc.)
 *    with a Traditional Chinese font face (`Microsoft JhengHei`) or bundled TC font file path.
 * 2. Scale dialogue/backlog/name font sizes (`size`, `fontsize`, `spacemiddle`, `linespace`, `lineheight`)
 *    proportionally when `fontScalePct !== 100` (for comfortable mobile remote play).
 */
export function patchArtemisTableFontAndScale(
  rawText: string,
  options: {
    fontScalePct?: number;
    tcFontFace?: string;
    tcFontRelPath?: string;
    isFontTableFile?: boolean;
  } = {},
): { patched: string; changed: boolean; scaledCount: number; fontReplaced: number } {
  const scalePct = Math.max(75, Math.min(180, Math.round(options.fontScalePct ?? 100)));
  const factor = scalePct / 100;
  const tcFace = options.tcFontFace || 'Microsoft JhengHei';
  const tcRelPath = options.tcFontRelPath || '';
  let fontReplaced = 0;
  let scaledCount = 0;

  let out = rawText;

  // 1. Replace Japanese system font names inside font/face/ttf/otf string literals
  out = out.replace(
    /(\b(?:face|font|fontname|font_name|font\d+|ttf|otf)\s*=\s*)(["'])([^"'\r\n]+)\2/gi,
    (full, prefix: string, quote: string, val: string) => {
      const trimmed = val.trim();
      if (!trimmed) return full;
      // Preserve relative .ttf/.otf paths if we already replaced those exact files inside root.pfs,
      // UNLESS tcFontRelPath was explicitly provided for a fallback replacement
      if (/\.(?:ttf|otf|ttc)$/i.test(trimmed)) {
        if (tcRelPath && trimmed.toLowerCase() !== tcRelPath.toLowerCase()) {
          fontReplaced++;
          return `${prefix}${quote}${tcRelPath}${quote}`;
        }
        return full;
      }
      if (ARTEMIS_JP_FONT_FACE_RE.test(trimmed)) {
        fontReplaced++;
        return `${prefix}${quote}${tcFace}${quote}`;
      }
      return full;
    },
  );

  // Also catch Lua-table / CSV positional font face strings in font tables (`{"font01", "ＭＳ ゴシック"}`)
  if (options.isFontTableFile) {
    out = out.replace(/(["'])([^"'\r\n]{2,64})\1/g, (full, quote: string, val: string) => {
      if (/\.(?:ttf|otf|ttc)$/i.test(val.trim())) return full;
      if (ARTEMIS_JP_FONT_FACE_RE.test(val)) {
        fontReplaced++;
        return `${quote}${tcFace}${quote}`;
      }
      return full;
    });
  }

  // 2. Scale font size & line spacing attributes when fontScalePct !== 100
  if (scalePct !== 100) {
    // In non-font-table files (e.g. general init/config Lua), only scale explicit font/line-space keys
    // (`fontsize`, `font_size`, `linespace`, `spacemiddle`, `lineheight`) so generic `size = 16` logic
    // variables are never accidentally altered.
    const sizeKeyRe = options.isFontTableFile
      ? /(\b(?:size|fontsize|font_size|spacemiddle|linespace|line_space|lineheight|line_height)\s*=\s*)(["']?)(\d{1,3})\2(?=\s*[,}\r\n;]|$)/gi
      : /(\b(?:fontsize|font_size|spacemiddle|linespace|line_space|lineheight|line_height)\s*=\s*)(["']?)(\d{1,3})\2(?=\s*[,}\r\n;]|$)/gi;
    out = out.replace(
      sizeKeyRe,
      (full, prefix: string, quote: string, numStr: string) => {
        const keyLower = prefix.toLowerCase();
        const orig = Number.parseInt(numStr, 10);
        if (!Number.isFinite(orig)) return full;
        const isLineSpace =
          keyLower.includes('space') || keyLower.includes('lineheight') || keyLower.includes('line_height');
        // Avoid scaling screen/window dimensions or ruby=0 (hidden furigana)
        if (isLineSpace) {
          if (orig < 2 || orig > 72) return full;
          const next = Math.max(2, Math.min(96, Math.round(orig * factor)));
          if (next === orig) return full;
          scaledCount++;
          return `${prefix}${quote}${next}${quote}`;
        }
        if (orig < 10 || orig > 72) return full;
        const next = Math.max(12, Math.min(96, Math.round(orig * factor)));
        if (next === orig) return full;
        scaledCount++;
        return `${prefix}${quote}${next}${quote}`;
      },
    );
  }

  return {
    patched: out,
    changed: out !== rawText,
    scaledCount,
    fontReplaced,
  };
}

/**
 * Safely patches ONLY explicit `[font ...]` / `[deffont ...]` tags inside plain-text Artemis
 * `.iet` scripts (never modifying `[lua]...[/lua]` code blocks or any non-font tags).
 */
export function patchArtemisPlainIetFontTags(
  rawIet: string,
  options: { fontScalePct?: number; tcFontFace?: string } = {},
): { patched: string; changed: boolean } {
  const scalePct = Math.max(75, Math.min(180, Math.round(options.fontScalePct ?? 100)));
  const factor = scalePct / 100;
  const tcFace = options.tcFontFace || 'Microsoft JhengHei';

  // Split around `[lua]...[/lua]` blocks so embedded Lua code is never modified
  const segments = rawIet.split(/(\[lua\b[^\]]*\][\s\S]*?\[\/lua\])/gi);
  let changed = false;

  const patchedSegments = segments.map((seg, idx) => {
    if (idx % 2 === 1) return seg; // preserve `[lua]...[/lua]` untouched
    return seg.replace(/\[(def)?font\b([^\]]*)\]/gi, (fullTag, defPart: string | undefined, attrsRaw: string) => {
      let attrs = attrsRaw;
      let tagChanged = false;
      attrs = attrs.replace(
        /(\b(?:face|font)\s*=\s*)(["'])([^"'\r\n]+)\2/gi,
        (m, prefix: string, quote: string, val: string) => {
          if (/\.(?:ttf|otf|ttc)$/i.test(val.trim())) return m;
          if (ARTEMIS_JP_FONT_FACE_RE.test(val)) {
            tagChanged = true;
            return `${prefix}${quote}${tcFace}${quote}`;
          }
          return m;
        },
      );
      if (scalePct !== 100) {
        attrs = attrs.replace(
          /(\b(?:size|fontsize|linespace|lineheight|spacemiddle)\s*=\s*)(["']?)(\d{1,3})\2/gi,
          (m, prefix: string, quote: string, numStr: string) => {
            const orig = Number.parseInt(numStr, 10);
            if (!Number.isFinite(orig)) return m;
            const isSpace = /space|height/i.test(prefix);
            if (isSpace) {
              if (orig < 2 || orig > 72) return m;
              const next = Math.max(2, Math.min(96, Math.round(orig * factor)));
              if (next === orig) return m;
              tagChanged = true;
              return `${prefix}${quote}${next}${quote}`;
            }
            if (orig < 10 || orig > 72) return m;
            const next = Math.max(12, Math.min(96, Math.round(orig * factor)));
            if (next === orig) return m;
            tagChanged = true;
            return `${prefix}${quote}${next}${quote}`;
          },
        );
      }
      if (!tagChanged) return fullTag;
      changed = true;
      return `[${defPart || ''}font${attrs}]`;
    });
  });

  return {
    patched: changed ? patchedSegments.join('') : rawIet,
    changed,
  };
}

/**
 * Decodes a Shift-JIS (CP932) Lua / Artemis table / IET script buffer to UTF-8 text WITHOUT
 * breaking Shift-JIS `0x5C` (`\` / ダメ文字) string escapes!
 *
 * In Shift-JIS Lua 5.1 scripts, characters whose second byte is `0x5C` (`表`=0x955C, `能`=0x945C,
 * `ソ`=0x835C, `構`=0x8D5C, `十`=0x8F5C, `申`=0x905C, `予`=0x975C, `暴`=0x965C, `貼`=0x935C, etc.)
 * are escaped with a doubled backslash inside `"..."` / `'...'` literals (e.g. `"機能\"` =
 * `22 8B 40 94 5C 5C 22`). Naive `TextDecoder('shift_jis')` turns `94 5C` into `能` while leaving
 * the extra `\` behind (`"機能\"`), producing an unterminated Lua string syntax error that aborts
 * Artemis engine startup into a black, unresponsive window!
 *
 * Walking raw bytes inside quoted strings (skipping `--` line comments and `[=[...]=]` long
 * strings/comments) and dropping the single redundant `0x5C` immediately after a `[lead, 0x5C]`
 * Shift-JIS pair preserves `\\` after ASCII, preserves `表\n` (`95 5C 5C 5C 6E` -> `表\n`), and
 * eliminates every Shift-JIS `5C` compile error mathematically.
 */
export function decodeShiftJisLuaSafe(buf: Buffer): string {
  const isSjisLead = (b: number): boolean => (b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc);
  const isSjisTrail = (b: number): boolean => (b >= 0x40 && b <= 0x7e) || (b >= 0x80 && b <= 0xfc);

  const matchLongBracketOpen = (pos: number): number => {
    if (pos >= buf.length || buf[pos] !== 0x5b) return -1; // '['
    let k = pos + 1;
    while (k < buf.length && buf[k] === 0x3d) k++; // '='
    if (k < buf.length && buf[k] === 0x5b) return k - pos - 1; // eq count
    return -1;
  };

  const matchLongBracketClose = (pos: number, eqCount: number): boolean => {
    if (pos + eqCount + 1 >= buf.length || buf[pos] !== 0x5d) return false; // ']'
    for (let k = 0; k < eqCount; k++) {
      if (buf[pos + 1 + k] !== 0x3d) return false;
    }
    return buf[pos + 1 + eqCount] === 0x5d;
  };

  const out: number[] = [];
  let i = 0;
  const n = buf.length;
  let quote = 0; // 0 = code, 0x22 = '"', 0x27 = "'"
  let inLineComment = false;
  let longEq = -1; // >= 0 when inside [=[...]=] long string or --[=[...]=] long comment

  while (i < n) {
    const b = buf[i];

    if (inLineComment) {
      out.push(b);
      if (b === 0x0a) inLineComment = false;
      i++;
      continue;
    }

    if (longEq >= 0) {
      if (b === 0x5d && matchLongBracketClose(i, longEq)) {
        for (let k = 0; k < longEq + 2; k++) out.push(buf[i + k]);
        i += longEq + 2;
        longEq = -1;
        continue;
      }
      out.push(b);
      i++;
      continue;
    }

    if (quote !== 0) {
      // Shift-JIS 2-byte character inside quoted Lua string
      if (isSjisLead(b) && i + 1 < n && isSjisTrail(buf[i + 1])) {
        const trail = buf[i + 1];
        out.push(b, trail);
        i += 2;
        // Drop redundant Shift-JIS 0x5C escape-doubling byte so `"機能\"` becomes `"機能"`
        if (trail === 0x5c && i < n && buf[i] === 0x5c) {
          i++;
        }
        continue;
      }
      // Standard ASCII backslash escape inside quoted string
      if (b === 0x5c) {
        out.push(b);
        i++;
        if (i < n) {
          out.push(buf[i]);
          i++;
        }
        continue;
      }
      out.push(b);
      if (b === quote || b === 0x0a || b === 0x0d) {
        quote = 0;
      }
      i++;
      continue;
    }

    // Normal code context
    if (b === 0x2d && i + 1 < n && buf[i + 1] === 0x2d) {
      const eq = matchLongBracketOpen(i + 2);
      if (eq >= 0) {
        for (let k = 0; k < eq + 4; k++) out.push(buf[i + k]);
        i += eq + 4;
        longEq = eq;
      } else {
        out.push(0x2d, 0x2d);
        i += 2;
        inLineComment = true;
      }
      continue;
    }

    if (b === 0x5b) {
      const eq = matchLongBracketOpen(i);
      if (eq >= 0) {
        for (let k = 0; k < eq + 2; k++) out.push(buf[i + k]);
        i += eq + 2;
        longEq = eq;
        continue;
      }
    }

    if (b === 0x22 || b === 0x27) {
      quote = b;
      out.push(b);
      i++;
      continue;
    }

    if (isSjisLead(b) && i + 1 < n && isSjisTrail(buf[i + 1])) {
      out.push(b, buf[i + 1]);
      i += 2;
      continue;
    }

    out.push(b);
    i++;
  }

  const normalized = Buffer.from(out);
  try {
    return new TextDecoder('shift_jis').decode(normalized);
  } catch {
    return normalized.toString('utf8');
  }
}

/**
 * Scans a Lua 5.1 source string tracking strings, comments, and block nesting depth to locate
 * any top-level `return` statement's character offset (handling both single-line and multi-line
 * `return { ... }` modules and trailing `--[[ ... ]]` comments). Returns `-1` if none exists.
 */
function findTopLevelLuaReturnOffset(luaText: string): number {
  const src = luaText.replace(/^\uFEFF/, '');
  const len = src.length;
  let i = 0;
  let depth = 0;
  let lastTopReturnOffset = -1;

  const matchLongOpen = (pos: number): number => {
    if (pos >= len || src[pos] !== '[') return -1;
    let k = pos + 1;
    while (k < len && src[k] === '=') k++;
    return k < len && src[k] === '[' ? k - pos - 1 : -1;
  };

  const skipLong = (pos: number, eq: number): number => {
    const closeToken = `]${'='.repeat(eq)}]`;
    const found = src.indexOf(closeToken, pos);
    return found >= 0 ? found + closeToken.length : len;
  };

  const isIdentStart = (ch: string): boolean => /[A-Za-z_]/.test(ch);
  const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);

  let prevNonSpaceChar = '';
  let pendingLoopDo = false;

  while (i < len) {
    const ch = src[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }

    // Comments (`--` or `--[=[...]=]`)
    if (ch === '-' && i + 1 < len && src[i + 1] === '-') {
      const eq = matchLongOpen(i + 2);
      if (eq >= 0) {
        i = skipLong(i + 2 + eq + 2, eq);
      } else {
        const nl = src.indexOf('\n', i + 2);
        i = nl >= 0 ? nl + 1 : len;
      }
      continue;
    }

    // Long strings `[=[...]=]`
    if (ch === '[') {
      const eq = matchLongOpen(i);
      if (eq >= 0) {
        i = skipLong(i + eq + 2, eq);
        prevNonSpaceChar = ']';
        continue;
      }
    }

    // Quoted strings `"..."` or `'...'`
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < len) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === q || src[i] === '\n') {
          i++;
          break;
        }
        i++;
      }
      prevNonSpaceChar = q;
      continue;
    }

    // Identifiers / Lua keywords
    if (isIdentStart(ch)) {
      const start = i;
      while (i < len && isIdentPart(src[i])) i++;
      const word = src.slice(start, i);
      // Ignore field accesses (`tbl.end`, `tbl.function`, `tbl.return`, `obj:end`)
      const isFieldName = prevNonSpaceChar === '.' || prevNonSpaceChar === ':';
      if (!isFieldName) {
        if (word === 'for' || word === 'while') {
          depth++;
          pendingLoopDo = true;
        } else if (word === 'function' || word === 'if' || word === 'repeat') {
          depth++;
        } else if (word === 'do') {
          if (pendingLoopDo) {
            pendingLoopDo = false;
          } else {
            depth++;
          }
        } else if (word === 'end' || word === 'until') {
          if (depth > 0) depth--;
        } else if (word === 'return' && depth === 0) {
          lastTopReturnOffset = start;
        }
      }
      prevNonSpaceChar = 'a';
      continue;
    }

    prevNonSpaceChar = ch;
    i++;
  }

  return lastTopReturnOffset;
}

/**
 * Returns true if a Lua script is a pure module/table return file (`return { ... }` at top level,
 * or ends with a top-level `return` statement) that should NOT be preferred as a QoL hook target.
 */
export function isArtemisPureReturnDataLua(luaText: string): boolean {
  const stripped = luaText
    .replace(/^\uFEFF/, '')
    .replace(/--\[(=*)\[[\s\S]*?\]\1\]/g, '')
    .replace(/--[^\r\n]*/g, '')
    .trim();
  return /^return(?:\s|$|[\(\{{"'])/.test(stripped);
}

/**
 * Returns true if a Lua file contains ANY top-level `return` statement (single-line or multi-line).
 */
export function hasTopLevelLuaReturn(luaText: string): boolean {
  return findTopLevelLuaReturnOffset(luaText) >= 0;
}

/**
 * Safely injects the FapTool Artemis QoL Lua hook into a target `.lua` file without ever violating
 * Lua 5.1's rule that a top-level `return` statement must be the final statement in a chunk.
 * Handles single-line `return M`, multi-line `return { ... }`, indented returns, and trailing
 * `--[[ ... ]]` block comments. Strips any leading UTF-8 BOM so Lua 5.1 never rejects the file.
 */
export function injectArtemisLuaHookSafely(origLua: string, hookLua: string): string {
  const cleanOrig = stripPreviousFapToolArtemisLuaHook(origLua.replace(/^\uFEFF/, ''));
  if (!cleanOrig.trim()) return hookLua;

  const eol = cleanOrig.includes('\r\n') ? '\r\n' : '\n';
  const topReturnOff = findTopLevelLuaReturnOffset(cleanOrig);
  if (topReturnOff >= 0) {
    // Back up to the start of the line containing the top-level `return`
    const lineStart = cleanOrig.lastIndexOf('\n', topReturnOff - 1) + 1;
    const before = cleanOrig.slice(0, lineStart).trimEnd();
    const tail = cleanOrig.slice(lineStart);
    return before ? `${before}${eol}${eol}${hookLua}${eol}${tail}` : `${hookLua}${eol}${tail}`;
  }

  return `${cleanOrig}${eol}${eol}${hookLua}`;
}

const ARTEMIS_CG_FORBIDDEN_KEY_RE =
  /(?:vol|volume|mute|bgm_?vol|se_?vol|voice_?vol|vo_?vol|sound|audio|speed|wait|auto|skip|window|screen|full|fullscreen|mode|lang|font|size|alpha|opacity|opacity|bright|gamma|fade|cursor|mouse|key|pad|gamepad|save|load|slot|page|scroll|effect|shake|quake|confirm|dialog|config|cfg|option|opt|system|debug|version|ver|pos|rect|width|height|color|rgb)/i;

const ARTEMIS_CG_ALLOWED_KEY_RE =
  /(?:^|_)(?:cg|ev|event|gallery|gal|extra|ex|omake|scene|scn|replay|rep|rec|recall|kaisou|memory|mem|movie|mov|bgm|music|sound_?mode|end|ending|clear|clr|route|album|stand|still|hscene|h_?scene|ero|ecchi|open|unlock|seen|view|read)(?:$|_|[0-9])/i;

function isSafeArtemisCgKey(rawKey: string): boolean {
  const k = rawKey.trim();
  if (!k || k.length > 80) return false;
  if (ARTEMIS_CG_FORBIDDEN_KEY_RE.test(k)) return false;
  return true;
}

/**
 * Scans Artemis `.ast` and `.lua` scripts (plus optional image/movie asset paths) to collect
 * safe CG, Scene/Replay, Movie, BGM, and Ending unlock flags (`gscr.*`, `sys.*`, `flg.*`,
 * `evset`, `cgset`, `sceneset`, `movieset`, `bgmset`, etc.) while strictly excluding audio,
 * volume, speed, display, and system config keys.
 */
export function scanArtemisCgFlagsFromScripts(
  scripts: Array<{ name: string; content: string }>,
  maxFlags = 1600,
  assetNames: string[] = [],
): ArtemisCgFlagSpec[] {
  const seen = new Set<string>();
  const out: ArtemisCgFlagSpec[] = [];

  const pushSpec = (table: 'gscr' | 'sys' | 'flg', key: string, subKey?: string) => {
    if (out.length >= maxFlags) return;
    const cleanKey = key.trim();
    const cleanSub = subKey ? subKey.trim() : undefined;
    if (!cleanKey || cleanKey.length > 80) return;
    if (ARTEMIS_CG_FORBIDDEN_KEY_RE.test(cleanKey)) return;
    if (cleanSub && ARTEMIS_CG_FORBIDDEN_KEY_RE.test(cleanSub)) return;
    const dedupId = `${table}|${cleanKey}|${cleanSub || ''}`;
    if (seen.has(dedupId)) return;
    seen.add(dedupId);
    out.push(cleanSub ? { table, key: cleanKey, subKey: cleanSub } : { table, key: cleanKey });
  };

  for (const sc of scripts) {
    const src = sc.content;
    if (!src) continue;
    const isGalleryFile = /(?:extra|gallery|cg|scene|replay|movie|omake|album|memory|kaisou|bgm)/i.test(sc.name);

    // 1. Direct global save table assignments/checks:
    //    gscr.ev01 = 1, gscr["cg_01"] = true, sys.extra.cg["ev01"], flg.clear = 1
    const dotRe = /\b(gscr|sys|flg)(?:\.([A-Za-z_][A-Za-z0-9_]*))(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[["']([^"'\r\n]{1,64})["']\])?/g;
    let m: RegExpExecArray | null;
    while ((m = dotRe.exec(src)) !== null) {
      const tbl = m[1] as 'gscr' | 'sys' | 'flg';
      const k1 = m[2];
      const k2 = m[3] || m[4];
      if (!isSafeArtemisCgKey(k1)) continue;
      if (k2) {
        if (isGalleryFile || ARTEMIS_CG_ALLOWED_KEY_RE.test(k1) || ARTEMIS_CG_ALLOWED_KEY_RE.test(k2)) {
          pushSpec(tbl, k1, k2);
        }
      } else if (isGalleryFile || ARTEMIS_CG_ALLOWED_KEY_RE.test(k1)) {
        pushSpec(tbl, k1);
      }
    }

    // 2. Bracketed gscr["ev_001"] / sys["cg_001"] / flg["scene_01"]
    const brRe = /\b(gscr|sys|flg)\[["']([^"'\r\n]{1,64})["']\](?:\[["']([^"'\r\n]{1,64})["']\])?/g;
    while ((m = brRe.exec(src)) !== null) {
      const tbl = m[1] as 'gscr' | 'sys' | 'flg';
      const k1 = m[2];
      const k2 = m[3];
      if (!isSafeArtemisCgKey(k1)) continue;
      if (k2) {
        if (isGalleryFile || ARTEMIS_CG_ALLOWED_KEY_RE.test(k1) || ARTEMIS_CG_ALLOWED_KEY_RE.test(k2)) {
          pushSpec(tbl, k1, k2);
        }
      } else if (isGalleryFile || ARTEMIS_CG_ALLOWED_KEY_RE.test(k1)) {
        pushSpec(tbl, k1);
      }
    }

    // 3. Artemis `.ast` / `.lua` CG/Scene/Movie unlock tags:
    //    {"evset", file="ev01a"}, {"cgset", id="cg01"}, {"sceneset", id="sc01"}, {"movieset", file="op"},
    //    evset("ev01"), set_cg("cg01"), set_scene("h01"), set_movie("op")
    const tagRe =
      /\{\s*["']?(evset|cgset|sceneset|replayset|movieset|bgmset|endset|clearset)["']?\s*,\s*[^}]*?(?:file|id|name|flag|key)\s*=\s*["']([^"'\r\n]{1,64})["']/gi;
    while ((m = tagRe.exec(src)) !== null) {
      const kind = m[1].toLowerCase();
      const val = m[2].trim();
      if (!val || ARTEMIS_CG_FORBIDDEN_KEY_RE.test(val)) continue;
      const bucket = kind.startsWith('scene') || kind.startsWith('replay')
        ? 'scene'
        : kind.startsWith('movie')
          ? 'movie'
          : kind.startsWith('bgm')
            ? 'bgm'
            : kind.startsWith('end') || kind.startsWith('clear')
              ? 'clear'
              : 'ev';
      pushSpec('gscr', bucket, val);
      pushSpec('gscr', val);
    }

    const fnRe =
      /\b(?:evset|cgset|sceneset|movieset|bgmset|set_cg|set_ev|set_scene|set_replay|set_movie|unlock_cg|unlock_scene)\s*\(\s*["']([^"'\r\n]{1,64})["']/gi;
    while ((m = fnRe.exec(src)) !== null) {
      const val = m[1].trim();
      if (val && !ARTEMIS_CG_FORBIDDEN_KEY_RE.test(val)) {
        pushSpec('gscr', val);
      }
    }
  }

  // 4. Optional asset basenames (ev*, cg*, movie/*) as supplementary gallery keys
  for (const rawAsset of assetNames) {
    if (out.length >= maxFlags) break;
    const norm = rawAsset.replace(/\\/g, '/').trim();
    const base = path.posix.basename(norm).replace(/\.[^.]+$/, '');
    if (!base || base.length > 48) continue;
    if (/^(?:ev|cg|still|hcg|event)[_-]?[a-z0-9]+/i.test(base) && !ARTEMIS_CG_FORBIDDEN_KEY_RE.test(base)) {
      pushSpec('gscr', 'ev', base);
    }
  }

  return out;
}

function escapeLuaString(s: string): string {
  return s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
}

export function stripPreviousFapToolArtemisLuaHook(scriptText: string): string {
  const idx = scriptText.indexOf(ARTEMIS_FAPTOOL_LUA_MARKER);
  if (idx < 0) return scriptText;
  const endIdx = scriptText.indexOf(ARTEMIS_FAPTOOL_LUA_END_MARKER, idx);
  if (endIdx >= 0) {
    const before = scriptText.slice(0, idx).trimEnd();
    const after = scriptText.slice(endIdx + ARTEMIS_FAPTOOL_LUA_END_MARKER.length).replace(/^(?:\r?\n)+/, '');
    if (!after.trim()) return before;
    return before ? `${before}\n\n${after}` : after;
  }
  return scriptText.slice(0, idx).trimEnd();
}

/**
 * Generates a self-contained, 100% Lua 5.1 compatible, `pcall`-guarded Artemis QoL hook:
 * 1. Traditional Chinese font fallback (`Microsoft JhengHei` / `Noto Sans TC` / `PMingLiU`)
 *    whenever Artemis configures Japanese fonts (`MS Gothic`, `Meiryo`, `Yu Gothic`, etc.).
 * 2. Strict Runtime Glossary Speaker Name translation hook wrapping Artemis name display
 *    helpers (`mw_name`, `set_name`, `tag.name`, `init.chara` display names) so character
 *    names ALWAYS match the user's glossary even when loaded dynamically from Lua/CSV tables.
 * 3. Safe CG / Scene / Movie / BGM / Ending Unlock bound to `F8` (first press unlocks & snapshots
 *    original gallery tables; second press restores original state cleanly; strictly protects
 *    audio, volume, voice, speed, display, and system configuration keys).
 */
export function buildArtemisQolLuaHook(options: ArtemisQolLuaOptions = {}): string {
  const enableCgUnlock = options.enableCgUnlock !== false;
  const cgFlags = Array.isArray(options.cgFlags) ? options.cgFlags : [];

  const rawGlossary = Object.entries(options.nameGlossary || {})
    .map(([k, v]) => [k.trim(), v.trim()] as [string, string])
    .filter(([k, v]) => k.length >= 1 && v.length >= 1 && k !== v && k.length <= 60 && v.length <= 80);

  const glossaryPairs: string[] = [];
  const seenG = new Set<string>();
  const addPair = (k: string, v: string) => {
    if (seenG.has(k) || seenG.size >= 1200) return;
    seenG.add(k);
    glossaryPairs.push(`["${escapeLuaString(k)}"]="${escapeLuaString(v)}"`);
  };
  for (const [k, v] of rawGlossary.slice(0, 450)) {
    addPair(k, v);
    if (!/^[【［〖]/.test(k) && !/^[【［〖]/.test(v)) {
      addPair(`【${k}】`, `【${v}】`);
      addPair(`［${k}］`, `［${v}］`);
    }
  }

  const flagEntries = cgFlags.slice(0, 1200).map((f) =>
    f.subKey
      ? `{"${f.table}","${escapeLuaString(f.key)}","${escapeLuaString(f.subKey)}"}`
      : `{"${f.table}","${escapeLuaString(f.key)}"}`,
  );

  const clampedScale = Math.max(75, Math.min(180, Math.round(options.fontScalePct ?? 100)));
  const tcFontRel = options.tcFontRelPath ? escapeLuaString(options.tcFontRelPath) : '';

  const lines: string[] = [
    ARTEMIS_FAPTOOL_LUA_MARKER,
    'pcall(function()',
    '  if _G.__ft_artemis_hook_loaded then return end',
    '  _G.__ft_artemis_hook_loaded = true',
    '',
    '  -- 1. Traditional Chinese Font Override & Mobile Remote-Play Font Size Scale',
    '  --    Strictly matches real Windows/system JP font face names (NEVER bare logical IDs like "gothic"/"mincho")',
    '  local FT_TC_FONT = "Microsoft JhengHei"',
    `  local FT_TC_FONT_FILE = "${tcFontRel}"`,
    `  local FT_FONT_SCALE = ${(clampedScale / 100).toFixed(2)}`,
    '  local function ft_is_jp_font(f)',
    '    if type(f) ~= "string" or #f < 4 then return false end',
    '    local low = string.lower(f)',
    '    return string.find(low, "ms gothic", 1, true) ~= nil',
    '      or string.find(low, "ms pgothic", 1, true) ~= nil',
    '      or string.find(low, "ms ui gothic", 1, true) ~= nil',
    '      or string.find(low, "ms mincho", 1, true) ~= nil',
    '      or string.find(low, "ms pmincho", 1, true) ~= nil',
    '      or string.find(low, "msgoth", 1, true) ~= nil',
    '      or string.find(low, "msmincho", 1, true) ~= nil',
    '      or string.find(low, "meiryo", 1, true) ~= nil',
    '      or string.find(low, "yu gothic", 1, true) ~= nil',
    '      or string.find(low, "yu mincho", 1, true) ~= nil',
    '      or string.find(low, "yugoth", 1, true) ~= nil',
    '      or string.find(low, "yumin", 1, true) ~= nil',
    '      or string.find(low, "vl gothic", 1, true) ~= nil',
    '      or string.find(low, "hiragino", 1, true) ~= nil',
    '      or string.find(low, "kozuka", 1, true) ~= nil',
    '      or string.find(low, "fot-", 1, true) ~= nil',
    '      or string.find(low, "ipagothic", 1, true) ~= nil',
    '      or string.find(low, "ipamincho", 1, true) ~= nil',
    '      or string.find(f, "ゴシック", 1, true) ~= nil',
    '      or string.find(f, "明朝", 1, true) ~= nil',
    '      or string.find(f, "メイリオ", 1, true) ~= nil',
    '      or string.find(f, "ヒラギノ", 1, true) ~= nil',
    '  end',
    '  local function ft_scale_sz(val, minV, maxV)',
    '    if FT_FONT_SCALE == 1 then return val end',
    '    local n = tonumber(val)',
    '    if not n or n < minV or n > maxV then return val end',
    '    local out = math.floor(n * FT_FONT_SCALE + 0.5)',
    '    if out < 12 then out = 12 end',
    '    if out > 96 then out = 96 end',
    '    return type(val) == "string" and tostring(out) or out',
    '  end',
    '  local function ft_patch_font_table(tbl, depth, inFontSub)',
    '    if type(tbl) ~= "table" or (depth or 0) > 3 then return end',
    '    for k, v in pairs(tbl) do',
    '      local kl = type(k) == "string" and string.lower(k) or ""',
    '      if type(v) == "string" and (kl == "face" or kl == "font" or kl == "fontname" or kl == "font_name" or kl == "ttf" or kl == "otf") then',
    '        local lowv = string.lower(v)',
    '        if (string.sub(lowv, -4) == ".ttf" or string.sub(lowv, -4) == ".otf") then',
    '          if FT_TC_FONT_FILE ~= "" and lowv ~= string.lower(FT_TC_FONT_FILE) then tbl[k] = FT_TC_FONT_FILE end',
    '        elseif ft_is_jp_font(v) then',
    '          tbl[k] = FT_TC_FONT',
    '        end',
    '      elseif FT_FONT_SCALE ~= 1 and (kl == "fontsize" or kl == "font_size" or (inFontSub and kl == "size")) then',
    '        tbl[k] = ft_scale_sz(v, 10, 72)',
    '      elseif FT_FONT_SCALE ~= 1 and (kl == "spacemiddle" or kl == "linespace" or kl == "lineheight") then',
    '        tbl[k] = ft_scale_sz(v, 2, 72)',
    '      elseif type(v) == "table" then',
    '        if kl == "font" or kl == "fonts" then',
    '          ft_patch_font_table(v, (depth or 0) + 1, true)',
    '        elseif kl == "message" or kl == "mw" or kl == "backlog" then',
    '          ft_patch_font_table(v, (depth or 0) + 1, inFontSub)',
    '        end',
    '      end',
    '    end',
    '  end',
    '  pcall(function() if type(_G.init) == "table" then ft_patch_font_table(_G.init, 0, false) end end)',
    '  pcall(function() if type(_G.conf) == "table" then ft_patch_font_table(_G.conf, 0, false) end end)',
    '  pcall(function() if type(_G.font) == "table" then ft_patch_font_table(_G.font, 0, true) end end)',
    '  pcall(function() if type(_G.csv) == "table" then ft_patch_font_table(_G.csv, 0, false) end end)',
    '  pcall(function()',
    '    if type(_G.get_font_face) == "function" and not _G.__ft_orig_get_font_face then',
    '      local origFace = _G.get_font_face',
    '      _G.__ft_orig_get_font_face = origFace',
    '      _G.get_font_face = function(...)',
    '        local r = origFace(...)',
    '        if type(r) == "string" and ft_is_jp_font(r) then return FT_TC_FONT end',
    '        return r',
    '      end',
    '    end',
    '  end)',
  ];

  if (glossaryPairs.length > 0) {
    lines.push(
      '',
      '  -- 2. Strict Runtime Glossary Speaker Name Hook',
      `  _G.__ft_artemis_glossary = {${glossaryPairs.join(',')}}`,
      '  local function ft_tr_name(s)',
      '    if type(s) ~= "string" or #s == 0 or #s > 80 then return s end',
      '    local direct = _G.__ft_artemis_glossary[s]',
      '    if direct ~= nil then return direct end',
      '    return s',
      '  end',
      '  _G.__ft_tr_name = ft_tr_name',
      '  local function ft_wrap_name_fn(holder, fnKey)',
      '    if type(holder) ~= "table" or type(holder[fnKey]) ~= "function" then return end',
      '    if holder["__ft_wrapped_" .. fnKey] then return end',
      '    local orig = holder[fnKey]',
      '    holder["__ft_wrapped_" .. fnKey] = true',
      '    holder[fnKey] = function(a, b, ...)',
      '      if type(a) == "string" then',
      '        a = ft_tr_name(a)',
      '      elseif type(a) == "table" then',
      '        if type(a[2]) == "string" then a[2] = ft_tr_name(a[2])',
      '        elseif type(a[1]) == "string" then',
      '          local tr1 = ft_tr_name(a[1])',
      '          if tr1 ~= a[1] then a[2] = tr1 end',
      '        end',
      '        if type(a.text) == "string" then a.text = ft_tr_name(a.text) end',
      '        if type(a.name) == "string" then a.name = ft_tr_name(a.name) end',
      '      end',
      '      if type(b) == "string" then b = ft_tr_name(b) end',
      '      return orig(a, b, ...)',
      '    end',
      '  end',
      '  ft_wrap_name_fn(_G, "mw_name")',
      '  ft_wrap_name_fn(_G, "set_name")',
      '  ft_wrap_name_fn(_G, "name_set")',
      '  if type(_G.tag) == "table" then ft_wrap_name_fn(_G.tag, "name") end',
      '  if type(_G.tags) == "table" then ft_wrap_name_fn(_G.tags, "name") end',
    );
  }

  if (enableCgUnlock) {
    lines.push(
      '',
      '  -- 3. Safe CG / Scene / Movie / BGM Unlock (F8 Toggle + Snapshot Restore)',
      `  _G.__ft_artemis_cg_flags = {${flagEntries.join(',')}}`,
      '  _G.__ft_artemis_cg_unlocked = false',
      '  _G.__ft_artemis_cg_snapshot = nil',
      '  local function ft_is_forbidden_key(k)',
      '    if type(k) ~= "string" then return false end',
      '    local low = string.lower(k)',
      '    return string.find(low, "vol", 1, true) ~= nil',
      '      or string.find(low, "mute", 1, true) ~= nil',
      '      or string.find(low, "speed", 1, true) ~= nil',
      '      or string.find(low, "window", 1, true) ~= nil',
      '      or string.find(low, "screen", 1, true) ~= nil',
      '      or string.find(low, "sound", 1, true) ~= nil',
      '      or string.find(low, "voice", 1, true) ~= nil',
      '      or string.find(low, "config", 1, true) ~= nil',
      '      or string.find(low, "option", 1, true) ~= nil',
      '      or string.find(low, "font", 1, true) ~= nil',
      '      or string.find(low, "lang", 1, true) ~= nil',
      '  end',
      '  local function ft_is_gallery_key(k)',
      '    if type(k) ~= "string" or ft_is_forbidden_key(k) then return false end',
      '    local low = string.lower(k)',
      '    return string.find(low, "cg", 1, true) ~= nil',
      '      or string.find(low, "ev", 1, true) ~= nil',
      '      or string.find(low, "extra", 1, true) ~= nil',
      '      or string.find(low, "gallery", 1, true) ~= nil',
      '      or string.find(low, "scene", 1, true) ~= nil',
      '      or string.find(low, "replay", 1, true) ~= nil',
      '      or string.find(low, "movie", 1, true) ~= nil',
      '      or string.find(low, "bgm", 1, true) ~= nil',
      '      or string.find(low, "clear", 1, true) ~= nil',
      '      or string.find(low, "end", 1, true) ~= nil',
      '      or string.find(low, "omake", 1, true) ~= nil',
      '      or string.find(low, "album", 1, true) ~= nil',
      '      or string.find(low, "kaisou", 1, true) ~= nil',
      '  end',
      '  local function ft_deep_copy(t, depth)',
      '    if type(t) ~= "table" or (depth or 0) > 4 then return t end',
      '    local r = {}',
      '    for k, v in pairs(t) do r[k] = ft_deep_copy(v, (depth or 0) + 1) end',
      '    return r',
      '  end',
      '  local function ft_unlock_table_values(tbl, depth)',
      '    if type(tbl) ~= "table" or (depth or 0) > 3 then return end',
      '    for k, v in pairs(tbl) do',
      '      if not ft_is_forbidden_key(k) then',
      '        if type(v) == "table" then',
      '          ft_unlock_table_values(v, (depth or 0) + 1)',
      '        elseif v == false or v == 0 then',
      '          tbl[k] = (type(v) == "boolean") and true or 1',
      '        end',
      '      end',
      '    end',
      '  end',
      '  local function ft_apply_cg_unlock()',
      '    local snap = {}',
      '    for _, rootName in ipairs({"gscr", "sys", "flg"}) do',
      '      local rt = _G[rootName]',
      '      if type(rt) == "table" then',
      '        snap[rootName] = {}',
      '        for k, v in pairs(rt) do',
      '          if ft_is_gallery_key(k) then',
      '            snap[rootName][k] = ft_deep_copy(v, 0)',
      '            if type(v) == "table" then',
      '              ft_unlock_table_values(v, 0)',
      '            elseif v == false or v == 0 then',
      '              rt[k] = (type(v) == "boolean") and true or 1',
      '            end',
      '          end',
      '        end',
      '      end',
      '    end',
      '    for _, spec in ipairs(_G.__ft_artemis_cg_flags) do',
      '      local rt = _G[spec[1]]',
      '      if type(rt) == "table" then',
      '        local k1, k2 = spec[2], spec[3]',
      '        if snap[spec[1]] and snap[spec[1]][k1] == nil then',
      '          snap[spec[1]][k1] = (rt[k1] == nil) and "__FT_NIL__" or ft_deep_copy(rt[k1], 0)',
      '        end',
      '        if k2 then',
      '          if type(rt[k1]) ~= "table" then rt[k1] = {} end',
      '          rt[k1][k2] = true',
      '        else',
      '          rt[k1] = true',
      '        end',
      '      end',
      '    end',
      '    _G.__ft_artemis_cg_snapshot = snap',
      '    _G.__ft_artemis_cg_unlocked = true',
      '    pcall(function() if type(_G.sys_save) == "function" then _G.sys_save() end end)',
      '    pcall(function() if type(_G.save_sys) == "function" then _G.save_sys() end end)',
      '  end',
      '  local function ft_restore_cg_unlock()',
      '    local snap = _G.__ft_artemis_cg_snapshot',
      '    if type(snap) == "table" then',
      '      for rootName, entries in pairs(snap) do',
      '        local rt = _G[rootName]',
      '        if type(rt) == "table" then',
      '          for k, oldVal in pairs(entries) do',
      '            if oldVal == "__FT_NIL__" then rt[k] = nil else rt[k] = ft_deep_copy(oldVal, 0) end',
      '          end',
      '        end',
      '      end',
      '    end',
      '    _G.__ft_artemis_cg_unlocked = false',
      '    pcall(function() if type(_G.sys_save) == "function" then _G.sys_save() end end)',
      '    pcall(function() if type(_G.save_sys) == "function" then _G.save_sys() end end)',
      '  end',
      '  _G.__ft_artemis_toggle_cg = function()',
      '    if _G.__ft_artemis_cg_unlocked then',
      '      ft_restore_cg_unlock()',
      '    else',
      '      ft_apply_cg_unlock()',
      '    end',
      '  end',
      '  -- Wrap common Artemis gallery check getters when F8 unlock is active',
      '  for _, fnName in ipairs({"is_cg_open", "check_cg", "check_ev", "check_scene", "check_replay", "check_movie", "extra_check", "ev_check", "cg_check"}) do',
      '    if type(_G[fnName]) == "function" and not _G["__ft_orig_" .. fnName] then',
      '      local orig = _G[fnName]',
      '      _G["__ft_orig_" .. fnName] = orig',
      '      _G[fnName] = function(a, b, c, d)',
      '        if _G.__ft_artemis_cg_unlocked then return true end',
      '        return orig(a, b, c, d)',
      '      end',
      '    end',
      '  end',
      '  -- Bind F8 hotkey (VK_F8 = 119 / 0x77 / "F8") cleanly into Artemis Lua key handlers',
      '  -- (NOTE: never call e:tag{"keyconfig", role="string", ...} as C++ atoi() maps string roles to role 0!)',
      '  for _, kFn in ipairs({"key_down", "on_key", "key_func", "sys_key"}) do',
      '    if type(_G[kFn]) == "function" and not _G["__ft_orig_" .. kFn] then',
      '      local orig = _G[kFn]',
      '      _G["__ft_orig_" .. kFn] = orig',
      '      _G[kFn] = function(key, ...)',
      '        if key == 119 or key == 0x77 or key == "F8" or key == "f8" then',
      '          pcall(_G.__ft_artemis_toggle_cg)',
      '          return true',
      '        end',
      '        return orig(key, ...)',
      '      end',
      '    end',
      '  end',
    );
  }

  lines.push('end)', ARTEMIS_FAPTOOL_LUA_END_MARKER, '');
  return lines.join('\n');
}

