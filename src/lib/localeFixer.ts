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

export const KIRIKIRI_AFTERINIT2_TJS_NAME = 'afterinit2.tjs';

export interface KiriKiriOverrideTjsOptions {
  /**
   * Relative storage mount paths (relative to `System.exePath`) to push to the top of
   * KiriKiri's LIFO `Storages.addAutoPath` search list (e.g. `["patch.xp3>", "patch.xp3>scenario/", "scenario/"]`).
   */
  autoPathMounts?: string[];
}

/**
 * Generates a defensive KiriKiri2 / KiriKiri-Z `Override.tjs` / `afterinit2.tjs` that:
 * 1. Pushes FapTool's translated `patch*.xp3` (including script subdirectories like `scenario/`, `scn/`)
 *    or unpacked loose script folders to the very top of KiriKiri's LIFO `Storages.addAutoPath` list.
 * 2. Configures Unicode Traditional Chinese fonts (`Microsoft JhengHei`) across KAG message layers
 *    both immediately AND via a self-removing one-shot `System.addContinuousHandler` callback so fonts
 *    apply cleanly even when `Override.tjs` executes before `global.kag = new KAGWindow()`.
 */
export function buildKiriKiriTcFontOverrideTjs(options: KiriKiriOverrideTjsOptions = {}): string {
  const mounts = (options.autoPathMounts || [])
    .map((m) => m.replace(/\\/g, '/').replace(/^\/+/, '').trim())
    .filter((m) => m.length > 0 && !/["\r\n]/.test(m));

  const autoPathLines: string[] = [];
  if (mounts.length > 0) {
    autoPathLines.push(
      '  if (typeof Storages !== "undefined" && typeof System !== "undefined" && typeof Storages.addAutoPath !== "undefined") {',
    );
    for (const m of mounts) {
      const archiveName = m.includes('>') ? m.slice(0, m.indexOf('>')) : '';
      if (archiveName) {
        autoPathLines.push(
          `    try { if (Storages.isExistentStorage(System.exePath + "${archiveName}")) Storages.addAutoPath(System.exePath + "${m}"); } catch (e) {}`,
        );
      } else {
        autoPathLines.push(
          `    try { Storages.addAutoPath(System.exePath + "${m}"); } catch (e) {}`,
        );
      }
    }
    autoPathLines.push('  }');
  }

  return [
    '// FapTool Traditional Chinese Font, AutoPath Priority & Locale Compatibility Override (UTF-16LE BOM)',
    '// Safe for KiriKiri2 / KiriKiri-Z / Lilith / Black Lilith / Miel / commercial KAG3 titles.',
    'try {',
    ...autoPathLines,
    '  var __ft_tcFont = "Microsoft JhengHei";',
    '  var __ft_applyKagTcFonts = function() {',
    '    if (!(typeof kag !== "undefined" && kag !== null)) return false;',
    '    if (typeof kag.chDefaultFace !== "undefined") kag.chDefaultFace = __ft_tcFont;',
    '    if (typeof kag.defaultFace !== "undefined") kag.defaultFace = __ft_tcFont;',
    '    var __ft_applyLayerFont = function(layers) {',
    '      if (typeof layers === "undefined" || layers === null) return;',
    '      for (var i = 0; i < layers.count; i++) {',
    '        try {',
    '          var ml = layers[i];',
    '          if (!ml) continue;',
    '          if (typeof ml.userFace !== "undefined") ml.userFace = __ft_tcFont;',
    '          if (typeof ml.defaultFace !== "undefined") ml.defaultFace = __ft_tcFont;',
    '          if (typeof ml.font !== "undefined" && ml.font !== null) {',
    '            try { if (typeof ml.font.unmapPrerenderedFont !== "undefined") ml.font.unmapPrerenderedFont(); } catch (e) {}',
    '            ml.font.face = __ft_tcFont;',
    '          }',
    '        } catch (e) {}',
    '      }',
    '    };',
    '    if (typeof kag.fore !== "undefined" && kag.fore !== null) __ft_applyLayerFont(kag.fore.messages);',
    '    if (typeof kag.back !== "undefined" && kag.back !== null) __ft_applyLayerFont(kag.back.messages);',
    '    if (typeof kag.historyLayer !== "undefined" && kag.historyLayer !== null) {',
    '      try {',
    '        if (typeof kag.historyLayer.fontName !== "undefined") kag.historyLayer.fontName = __ft_tcFont;',
    '        if (typeof kag.historyLayer.font !== "undefined" && kag.historyLayer.font !== null) {',
    '          kag.historyLayer.font.face = __ft_tcFont;',
    '        }',
    '      } catch (e) {}',
    '    }',
    '    return true;',
    '  };',
    '  if (!__ft_applyKagTcFonts()) {',
    '    if (typeof System !== "undefined" && typeof System.addContinuousHandler !== "undefined") {',
    '      var __ft_ticks = 0;',
    '      var __ft_deferredFontHook = function() {',
    '        __ft_ticks++;',
    '        var done = false;',
    '        try { done = __ft_applyKagTcFonts(); } catch (e) { done = true; }',
    '        if (done || __ft_ticks >= 120) {',
    '          try { System.removeContinuousHandler(__ft_deferredFontHook); } catch (e) {}',
    '        }',
    '      };',
    '      try { System.addContinuousHandler(__ft_deferredFontHook); } catch (e) {}',
    '    }',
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
