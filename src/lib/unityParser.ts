/**
 * Minimal read-only Unity WebGL game detector for FapTool Cloud / LAN Web Streaming.
 * (Unity translation / BepInEx / XUnity features are intentionally not included.)
 */

import fs from 'node:fs';
import path from 'node:path';

export interface UnityWebGlInfo {
  rootDir: string;
  title: string;
  engine: 'Unity-WebGL';
  buildDir: string;
  webglIndexPath: string;
}

export interface DiscoveredUnityWebGlGame {
  name: string;
  path: string;
  engine: 'Unity-WebGL';
  is_demo: boolean;
}

const SKIP_WALK_DIRS = new Set([
  'node_modules',
  '.git',
  '__pycache__',
  'data_backup',
  'save',
  'saves',
  'Build',
  'StreamingAssets',
  'TemplateData',
]);

export function isUnityWebGlEngine(engine: string | undefined | null): boolean {
  return engine === 'Unity-WebGL';
}

function findUnityWebGlBuildDir(rootDir: string): { indexPath: string; buildDir: string } | null {
  const indexPath = path.join(rootDir, 'index.html');
  const buildDir = path.join(rootDir, 'Build');
  if (!fs.existsSync(indexPath) || !fs.existsSync(buildDir)) return null;
  try {
    if (!fs.statSync(indexPath).isFile() || !fs.statSync(buildDir).isDirectory()) return null;
    const files = fs.readdirSync(buildDir);
    const hasUnityWebGlArtifact = files.some((f) =>
      /\.(?:wasm|framework\.js|loader\.js|unityweb|data)(?:\.(?:gz|br))?$/i.test(f),
    );
    if (hasUnityWebGlArtifact) {
      return { indexPath, buildDir };
    }
  } catch {
    return null;
  }
  return null;
}

export function inspectUnityWebGlGame(gameRoot: string): UnityWebGlInfo | null {
  if (!gameRoot || !fs.existsSync(gameRoot)) return null;
  let root = path.resolve(gameRoot);
  if (fs.statSync(root).isFile()) {
    root = path.dirname(root);
  }
  if (!fs.statSync(root).isDirectory()) return null;

  const webgl = findUnityWebGlBuildDir(root);
  if (!webgl) return null;

  let title = path.basename(root);
  try {
    const html = fs.readFileSync(webgl.indexPath, 'utf8');
    const m = /<title>([^<]{1,120})<\/title>/i.exec(html);
    if (m && m[1].trim() && !/^unity webgl player$/i.test(m[1].trim())) {
      title = m[1].trim().replace(/^Unity WebGL Player\s*\|\s*/i, '').trim() || title;
    }
  } catch {
    // Keep folder name
  }

  return {
    rootDir: root,
    title,
    engine: 'Unity-WebGL',
    buildDir: webgl.buildDir,
    webglIndexPath: webgl.indexPath,
  };
}

export function isUnityWebGlDir(gameRoot: string): boolean {
  return inspectUnityWebGlGame(gameRoot) !== null;
}

export function discoverUnityWebGlGames(rootDirs: string[], maxDepth = 3): DiscoveredUnityWebGlGame[] {
  const results: DiscoveredUnityWebGlGame[] = [];
  const seenRoots = new Set<string>();

  const walk = (dir: string, depth: number) => {
    if (depth > maxDepth || !dir || !fs.existsSync(dir)) return;
    let resolved: string;
    try {
      resolved = path.resolve(dir);
      if (!fs.statSync(resolved).isDirectory()) return;
    } catch {
      return;
    }

    if (seenRoots.has(resolved)) return;

    const webgl = findUnityWebGlBuildDir(resolved);
    if (webgl) {
      seenRoots.add(resolved);
      const info = inspectUnityWebGlGame(resolved);
      results.push({
        name: info?.title || path.basename(resolved),
        path: resolved,
        engine: 'Unity-WebGL',
        is_demo: false,
      });
      return;
    }

    if (depth === maxDepth) return;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(resolved, { withFileTypes: true });
    } catch {
      return;
    }

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (SKIP_WALK_DIRS.has(ent.name) || ent.name.startsWith('.') || ent.name.endsWith('_backup')) continue;
      walk(path.join(resolved, ent.name), depth + 1);
    }
  };

  for (const r of rootDirs) {
    walk(r, 0);
  }

  return results.sort((a, b) => a.name.localeCompare(b.name));
}
