/**
 * Cross-platform runtime path resolution for FapTool.
 *
 * Separates read-only application assets (`web_ui/`) from writable user data
 * (`config.json`, `library.json`, `trusted_devices.json`, `assets/`, `covers/`),
 * enabling safe execution from read-only `C:\Program Files\FapTool` on Windows
 * as well as zero-install Portable ZIP mode (`portable.flag` -> `./data`).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type RuntimeMode = 'env_override' | 'portable' | 'windows_installed' | 'workspace';

export interface RuntimePaths {
  mode: RuntimeMode;
  appRoot: string;
  installRoot: string;
  dataDir: string;
  webUiDir: string;
  configPath: string;
  libraryPath: string;
  devicesPath: string;
  assetsDir: string;
  coversDir: string;
  demoGameDir: string;
}

export interface ResolveRuntimeOptions {
  appRoot?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  existsSync?: (p: string) => boolean;
}

/**
 * Safely determines the application root in both ESM (`tsx server.ts`)
 * and esbuild CommonJS bundles (`dist/server.cjs`).
 */
export function detectAppRoot(metaUrl?: string): string {
  const envRoot = (process.env.FAPTOOL_APP_ROOT || '').trim();
  if (envRoot) return path.resolve(envRoot);

  // CommonJS bundle path (when compiled by esbuild --format=cjs)
  if (typeof __dirname === 'string' && __dirname) {
    return path.resolve(__dirname);
  }

  // Native ESM path (when run via tsx server.ts)
  if (metaUrl && metaUrl.startsWith('file:')) {
    try {
      return path.dirname(fileURLToPath(metaUrl));
    } catch {
      // fall through
    }
  }

  return process.cwd();
}

export function resolveRuntimePaths(opts: ResolveRuntimeOptions = {}): RuntimePaths {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const exists = opts.existsSync ?? fs.existsSync;
  const appRoot = path.resolve(opts.appRoot || detectAppRoot());

  // When packaged under <installRoot>/app/server.cjs, installRoot is the parent folder
  const parentDir = path.dirname(appRoot);
  const isNestedAppFolder =
    path.basename(appRoot).toLowerCase() === 'app' &&
    (exists(path.join(parentDir, 'FapTool.exe')) ||
      exists(path.join(parentDir, 'portable.flag')) ||
      exists(path.join(parentDir, 'node')));
  const installRoot = isNestedAppFolder ? parentDir : appRoot;

  let mode: RuntimeMode = 'workspace';
  let dataDir = '';

  const explicitDataDir = (env.FAPTOOL_DATA_DIR || '').trim();
  const hasPortableFlag =
    (env.FAPTOOL_PORTABLE || '').trim() === '1' ||
    exists(path.join(installRoot, 'portable.flag')) ||
    exists(path.join(appRoot, 'portable.flag'));
  const isPackaged = (env.FAPTOOL_PACKAGED || '').trim() === '1' || isNestedAppFolder;

  if (explicitDataDir) {
    mode = 'env_override';
    dataDir = path.resolve(explicitDataDir);
  } else if (hasPortableFlag) {
    mode = 'portable';
    dataDir = path.join(installRoot, 'data');
  } else if (platform === 'win32' && isPackaged) {
    mode = 'windows_installed';
    const appData =
      (env.APPDATA || '').trim() ||
      path.join(opts.homeDir || os.homedir(), 'AppData', 'Roaming');
    dataDir = path.join(appData, 'FapTool');
  } else {
    mode = 'workspace';
    dataDir = path.join(appRoot, 'data');
  }

  const webUiDir = exists(path.join(appRoot, 'web_ui'))
    ? path.join(appRoot, 'web_ui')
    : path.join(installRoot, 'web_ui');

  const demoGameDir = path.join(appRoot, 'demo_game');

  return {
    mode,
    appRoot,
    installRoot,
    dataDir,
    webUiDir,
    configPath: path.join(dataDir, 'config.json'),
    libraryPath: path.join(dataDir, 'library.json'),
    devicesPath: path.join(dataDir, 'trusted_devices.json'),
    assetsDir: path.join(dataDir, 'assets'),
    coversDir: path.join(dataDir, 'covers'),
    demoGameDir,
  };
}

export function ensureDataDir(paths: RuntimePaths): void {
  fs.mkdirSync(paths.dataDir, { recursive: true });
}

/**
 * Enumerates available Windows drive roots (e.g., ['C:\\', 'D:\\', 'E:\\'])
 * so users can easily switch drives inside the Web UI directory browser.
 */
export function listWindowsDrives(
  platform: NodeJS.Platform = process.platform,
  existsFn: (p: string) => boolean = fs.existsSync,
): string[] {
  if (platform !== 'win32') return [];
  const drives: string[] = [];
  for (let code = 65; code <= 90; code++) {
    const letter = String.fromCharCode(code);
    const root = `${letter}:\\`;
    try {
      if (existsFn(root)) {
        drives.push(root);
      }
    } catch {
      // ignore inaccessible drives (e.g., empty optical drive)
    }
  }
  return drives;
}
