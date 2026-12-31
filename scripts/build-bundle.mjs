/**
 * Builds a clean, self-contained CommonJS production bundle for Portable Windows FapTool.
 *
 * Output: release-build/app/
 *   - server.cjs (single bundled Express + FapTool runtime)
 *   - package.json ({ "type": "commonjs" })
 *   - version.json ({ version, runtime_version, built_at })
 *   - web_ui/ (static Web UI + PWA manifest/icons/sw)
 *
 * Privacy guarantee:
 * NEVER includes config.json, library.json, trusted_devices.json, data/, .env,
 * demo_game/, covers/, assets/, or TLS private keys.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const OUT_ROOT = path.join(ROOT, 'release-build');
const APP_OUT = path.join(OUT_ROOT, 'app');

const FORBIDDEN_NAMES = new Set([
  'config.json',
  'library.json',
  'game_library.json',
  'repair_incidents.json',
  'trusted_devices.json',
  '.env',
  '.env.local',
  'demo_game',
  'data',
  'covers',
  'assets',
  '.update_core_stage',
  '.update_full_stage',
  '.update_full_pending.json',
]);

function readVersionMetadata() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const version = String(pkg.version || '2.9.9').trim();
  let runtimeVersion = '1';
  try {
    const updaterSrc = fs.readFileSync(path.join(ROOT, 'src', 'lib', 'updater.ts'), 'utf8');
    const m = updaterSrc.match(/export\s+const\s+RUNTIME_VERSION\s*=\s*['"]([^'"]+)['"]/);
    if (m && m[1]) runtimeVersion = m[1].trim();
  } catch {
    // default runtime_version = '1'
  }
  return { version, runtime_version: runtimeVersion, built_at: new Date().toISOString() };
}

function copyDirClean(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (ent.name.startsWith('.') || FORBIDDEN_NAMES.has(ent.name)) continue;
    const srcPath = path.join(srcDir, ent.name);
    const destPath = path.join(destDir, ent.name);
    if (ent.isDirectory()) {
      copyDirClean(srcPath, destPath);
    } else if (ent.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

async function main() {
  fs.rmSync(OUT_ROOT, { recursive: true, force: true });
  fs.mkdirSync(APP_OUT, { recursive: true });

  await build({
    entryPoints: [path.join(ROOT, 'server.ts')],
    outfile: path.join(APP_OUT, 'server.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    sourcemap: false,
    minify: false,
    logLevel: 'info',
    define: {
      'import.meta.url': '""',
    },
  });

  const versionMeta = readVersionMetadata();

  // Explicit CommonJS marker so Node runs server.cjs deterministically
  fs.writeFileSync(
    path.join(APP_OUT, 'package.json'),
    JSON.stringify({ name: 'faptool-runtime', private: true, type: 'commonjs', version: versionMeta.version }, null, 2),
    'utf8',
  );

  // Dual-track version descriptor read by PrivateUpdater & package-windows.ps1
  fs.writeFileSync(
    path.join(APP_OUT, 'version.json'),
    JSON.stringify(versionMeta, null, 2),
    'utf8',
  );

  // Copy static Web UI assets only
  copyDirClean(path.join(ROOT, 'web_ui'), path.join(APP_OUT, 'web_ui'));

  // Post-build privacy audit: guarantee zero personal files exist inside release-build/
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const lower = ent.name.toLowerCase();
      if (FORBIDDEN_NAMES.has(lower) || lower.endsWith('.pem') || lower.endsWith('.key')) {
        throw new Error(`Privacy audit failed: forbidden file found in release-build: ${ent.name}`);
      }
      if (ent.isDirectory()) walk(path.join(dir, ent.name));
    }
  };
  walk(OUT_ROOT);

  const bundleSizeKb = Math.round(fs.statSync(path.join(APP_OUT, 'server.cjs')).size / 1024);
  console.log(
    `[FapTool Bundle] OK -> release-build/app/server.cjs (${bundleSizeKb} KB), v${versionMeta.version} (runtime r${versionMeta.runtime_version}), privacy audit passed.`,
  );
}

main().catch((err) => {
  console.error('[FapTool Bundle] Failed:', err);
  process.exit(1);
});
