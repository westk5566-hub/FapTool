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

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';

export const LOCALE_LAUNCHER_BAT_NAME = 'FapTool_免轉區啟動.bat';
export const KIRIKIRI_OVERRIDE_TJS_NAME = 'Override.tjs';

const EXCLUDED_EXE_RE =
  /^(?:unins\d*|uninstall|setup|install|config|cfg|setting|settings|option|options|crash|reporter|update|updater|patch|patcher|faptool|dxsetup|vcredist|redist|check|envcheck|savedata|manual|readme|leproc|leinstaller|legui).*\.exe$/i;

export interface LocaleEmulatorStatus {
  installed: boolean;
  le_proc_path: string;
  source: 'managed' | 'system' | 'none';
  platform_supported: boolean;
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

/**
 * Generates a defensive KiriKiri2 / KiriKiri-Z `Override.tjs` that configures
 * Unicode Traditional Chinese fonts across KAG message layers without ever crashing
 * custom commercial forks (Lilith / Miel / Black Lilith / Milk Factory).
 */
export function buildKiriKiriTcFontOverrideTjs(): string {
  return [
    '// FapTool Traditional Chinese Font & Locale Compatibility Override (UTF-16LE BOM)',
    '// Safe for KiriKiri2 / KiriKiri-Z / Lilith / Miel / commercial KAG3 titles.',
    'try {',
    '  var __ft_tcFont = "Microsoft JhengHei";',
    '  if (typeof kag !== "undefined" && kag !== null) {',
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
    if (baseLow === 'game') score += 35;
    if (/krkr|tvp|kirikiri|adv|start|play/i.test(baseLow)) score += 20;
    if (/debug|editor|tool|unpack/i.test(baseLow)) score -= 40;
    candidates.push({ name: ent.name, full, score, size });
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score || b.size - a.size || a.name.localeCompare(b.name));
  return candidates[0].full;
}

/**
 * Builds a Locale Emulator per-executable XML configuration (`<Game>.exe.le.config`)
 * targeting Japanese (ja-JP / Shift-JIS CP932 / Tokyo Standard Time) with registry & UI language hooks.
 */
export function buildLocaleEmulatorConfigXml(exeName: string): string {
  const safeName = exeName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<LEConfig>',
    '  <Profiles>',
    `    <Profile Name="${safeName} (FapTool Japanese Locale)" Guid="faptool-ja-jp-locale" MainMenu="false">`,
    '      <Parameter></Parameter>',
    '      <Location>ja-JP</Location>',
    '      <Timezone>Tokyo Standard Time</Timezone>',
    '      <RunAsAdmin>false</RunAsAdmin>',
    '      <RedirectRegistry>true</RedirectRegistry>',
    '      <IsAdvancedRedirection>false</IsAdvancedRedirection>',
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
 * that auto-locates Locale Emulator (`LEProc.exe`) and launches the game in Japanese locale
 * without requiring manual right-click context menu setup.
 */
export function buildLocaleLauncherBat(exeName: string, managedLeProcPath?: string): string {
  const safeExe = exeName.replace(/["%\r\n]/g, '');
  const managedLine = managedLeProcPath
    ? `if not defined LEPROC if exist "${managedLeProcPath.replace(/["\r\n]/g, '')}" set "LEPROC=${managedLeProcPath.replace(/["\r\n]/g, '')}"`
    : '';
  const lines = [
    '@echo off',
    'chcp 65001 >nul',
    'setlocal EnableExtensions',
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
    '  echo [FapTool] 正在以日本區碼 (ja-JP / CP932) 啟動遊戲...',
    '  start "" "%LEPROC%" -run "%GAME_EXE%"',
    '  exit /b 0',
    ')',
    'echo [FapTool] 尚未在本機偵測到 Locale Emulator (LEProc.exe)。',
    'echo 請在 FapTool 工作台點擊「一鍵免轉區啟動」自動下載安裝，或手動安裝 Locale Emulator 後再執行本批次檔。',
    'echo 目前將嘗試直接啟動原主程式...',
    'start "" "%GAME_EXE%"',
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
 * Detects whether Locale Emulator (`LEProc.exe`) is available either in FapTool's managed tools dir
 * or installed elsewhere on the Windows system.
 */
export function detectLocaleEmulator(toolsDir: string): LocaleEmulatorStatus {
  const platformSupported = process.platform === 'win32';
  const managedExe = path.join(path.resolve(toolsDir), 'LocaleEmulator', 'LEProc.exe');
  if (fs.existsSync(managedExe) && fs.statSync(managedExe).isFile()) {
    return {
      installed: true,
      le_proc_path: managedExe,
      source: 'managed',
      platform_supported: platformSupported,
    };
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
        return {
          installed: true,
          le_proc_path: cand,
          source: 'system',
          platform_supported: platformSupported,
        };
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
  };
}

/**
 * Generates `<Game>.exe.le.config` and `FapTool_免轉區啟動.bat` inside `gameDir` for commercial
 * Japanese Windows executables (Lilith, Miel, KiriKiri, Artemis, WOLF RPG).
 * Returns relative paths of newly created files so backup manifests can clean them up on restore.
 */
export function writeWindowsLocaleSupportFiles(
  gameDir: string,
  options: { managedLeProcPath?: string } = {},
): { exeName?: string; leConfigRel?: string; launcherBatRel?: string; createdFiles: string[] } {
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

  return {
    exeName,
    leConfigRel,
    launcherBatRel: LOCALE_LAUNCHER_BAT_NAME,
    createdFiles,
  };
}

/**
 * Downloads and installs the official open-source Locale Emulator (`xupefei/Locale-Emulator`)
 * into `<toolsDir>/LocaleEmulator/` with strict Zip-Slip confinement.
 */
export async function installLocaleEmulator(
  toolsDir: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ ok: boolean; le_proc_path: string; version: string }> {
  const existing = detectLocaleEmulator(toolsDir);
  if (existing.installed) {
    return { ok: true, le_proc_path: existing.le_proc_path, version: 'existing' };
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

  const destDir = path.resolve(toolsDir, 'LocaleEmulator');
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
  let foundProc = path.join(destDir, 'LEProc.exe');
  if (!fs.existsSync(foundProc)) {
    for (const ent of fs.readdirSync(destDir, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        const sub = path.join(destDir, ent.name, 'LEProc.exe');
        if (fs.existsSync(sub)) {
          // Hoist files to destDir root so standard paths always find LEProc.exe
          const subDir = path.join(destDir, ent.name);
          for (const f of fs.readdirSync(subDir)) {
            fs.renameSync(path.join(subDir, f), path.join(destDir, f));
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

  if (!fs.existsSync(foundProc)) {
    throw new Error('解壓縮後找不到 LEProc.exe，請改用手動安裝 Locale Emulator');
  }

  return { ok: true, le_proc_path: foundProc, version };
}

/**
 * Launches a desktop Japanese game executable on Windows using Locale Emulator (`LEProc.exe -run`)
 * with pre-generated `<Game>.exe.le.config` for Japanese CP932 / ja-JP environment.
 */
export async function launchGameWithLocaleEmulator(
  gameDir: string,
  toolsDir: string,
  options: { autoInstall?: boolean } = {},
): Promise<{ ok: boolean; exe_name: string; le_proc_path: string; le_config_rel?: string }> {
  if (process.platform !== 'win32') {
    throw new Error('一鍵免轉區啟動僅支援 Windows 電腦本機執行（已為您生成 FapTool_免轉區啟動.bat 與 .le.config 供 Windows 直接雙擊使用）');
  }
  const root = path.resolve(gameDir);
  const exePath = findPrimaryGameExe(root);
  if (!exePath) {
    throw new Error('在此遊戲資料夾找不到可執行的遊戲主程式 (.exe)');
  }

  let status = detectLocaleEmulator(toolsDir);
  if (!status.installed && options.autoInstall !== false) {
    await installLocaleEmulator(toolsDir);
    status = detectLocaleEmulator(toolsDir);
  }
  if (!status.installed || !status.le_proc_path) {
    throw new Error('尚未安裝 Locale Emulator (LEProc.exe)，請先點擊安裝或手動安裝後再試');
  }

  const support = writeWindowsLocaleSupportFiles(root, { managedLeProcPath: status.le_proc_path });
  const child = spawn(status.le_proc_path, ['-run', exePath], {
    cwd: root,
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();

  return {
    ok: true,
    exe_name: path.basename(exePath),
    le_proc_path: status.le_proc_path,
    ...(support.leConfigRel ? { le_config_rel: support.leConfigRel } : {}),
  };
}
