/**
 * Multi-game library manager and LAN/network helpers for RPG Maker MV/MZ.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { detectAdvEngine, inspectAdvGame, readAdvGameTitle } from './advParser';
import { listLanInterfaces } from './networkManager';
import { detectRpgmEngine, findDataDir } from './rpgmParser';
import { inspectUnityWebGlGame } from './unityParser';
import { inspectWolfGame, readWolfGameTitle } from './wolfParser';

const RJ_CODE_RE = /([RBV]J\d{6,8})/i;
const COVER_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp', '.gif'];
const LOCAL_COVER_NAMES = [
  'cover.jpg',
  'cover.jpeg',
  'cover.png',
  'cover.webp',
  'folder.jpg',
  'folder.png',
];

export function extractRjCode(gameDir: string): string {
  const parts = String(gameDir).split(/[\\/]+/).reverse();
  for (const part of parts) {
    const m = RJ_CODE_RE.exec(part);
    if (m) return m[1].toUpperCase();
  }
  const m = RJ_CODE_RE.exec(String(gameDir));
  return m ? m[1].toUpperCase() : '';
}

export function findLocalCover(gameDir: string): string | null {
  const root = path.resolve(gameDir);
  for (const folder of [root, path.dirname(root)]) {
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) continue;
    for (const name of LOCAL_COVER_NAMES) {
      const cand = path.join(folder, name);
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    }
  }
  return null;
}

export function findWebRoot(gameDir: string): string {
  const root = path.resolve(gameDir);
  try {
    const dataDir = findDataDir(root);
    const parent = path.dirname(dataDir);
    if (fs.existsSync(path.join(parent, 'index.html'))) {
      return parent;
    }
  } catch {
    // fallback below
  }
  const advInfo = inspectAdvGame(root);
  if (advInfo?.webRoot && fs.existsSync(path.join(advInfo.webRoot, 'index.html'))) {
    return advInfo.webRoot;
  }
  const unityWebGl = inspectUnityWebGlGame(root);
  if (unityWebGl && unityWebGl.webglIndexPath) {
    return path.dirname(unityWebGl.webglIndexPath);
  }
  if (fs.existsSync(path.join(root, 'www', 'index.html'))) {
    return path.join(root, 'www');
  }
  if (fs.existsSync(path.join(root, 'index.html'))) {
    return root;
  }
  throw new Error(`找不到遊戲 index.html：${root}`);
}

export function detectEngine(gameDir: string): string {
  const detected = detectRpgmEngine(gameDir);
  if (detected !== 'Unknown') return detected;
  if (inspectWolfGame(gameDir)) return 'WolfRPG';
  const advEngine = detectAdvEngine(gameDir);
  if (advEngine) return advEngine;
  if (inspectUnityWebGlGame(gameDir)) return 'Unity-WebGL';
  const root = path.resolve(gameDir);
  if (fs.existsSync(path.join(root, 'www', 'index.html'))) return 'MV';
  if (fs.existsSync(path.join(root, 'index.html'))) return 'MZ';
  return 'Unknown';
}

export function readGameTitle(gameDir: string): string {
  const root = path.resolve(gameDir);
  try {
    const sysJson = path.join(findDataDir(root), 'System.json');
    if (fs.existsSync(sysJson)) {
      const data = JSON.parse(fs.readFileSync(sysJson, 'utf8').replace(/^\uFEFF/, ''));
      const title = String(data?.gameTitle ?? '').trim();
      if (title) return title;
    }
  } catch {
    // fallback to WolfRPG, ADV, Unity WebGL, or folder name
  }
  if (inspectWolfGame(root)) {
    const wolfTitle = readWolfGameTitle(root);
    if (wolfTitle) return wolfTitle;
  }
  if (detectAdvEngine(root)) {
    const advTitle = readAdvGameTitle(root);
    if (advTitle) return advTitle;
  }
  const unityWebGl = inspectUnityWebGlGame(root);
  if (unityWebGl && unityWebGl.title) {
    return unityWebGl.title;
  }
  return path.basename(root);
}

export function makeGameId(gameDir: string): string {
  const resolved = path.resolve(gameDir);
  return crypto.createHash('sha1').update(resolved, 'utf8').digest('hex').slice(0, 10);
}

export function getLanIps(): string[] {
  const ranked = listLanInterfaces().map((c) => c.ip);
  return ranked.length > 0 ? ranked : ['127.0.0.1'];
}

export interface LibraryEntry {
  id: string;
  title: string;
  game_dir: string;
  engine: string;
  rj_code: string;
  cached_count: number;
  has_backup: boolean;
  updated_at: number;
  cover_path?: string;
  cover_source?: string;
  exists?: boolean;
  has_cover?: boolean;
  cover_ver?: number;
}

function guessImageExt(urlOrCt: string, fallback = '.jpg'): string {
  const low = urlOrCt.toLowerCase();
  if (low.includes('.png') || low.includes('image/png')) return '.png';
  if (low.includes('.webp') || low.includes('image/webp')) return '.webp';
  if (low.includes('.gif') || low.includes('image/gif')) return '.gif';
  if (low.includes('.jpeg') || low.includes('.jpg') || low.includes('image/jpeg')) return '.jpg';
  return fallback;
}

export async function fetchDlsiteCoverBytes(
  rjCode: string,
): Promise<{ data: Buffer; ext: string } | null> {
  const code = rjCode.trim().toUpperCase();
  if (!/^[RBV]J\d{6,8}$/i.test(code)) return null;

  const headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    Referer: 'https://www.dlsite.com/',
  };
  const sites = code.startsWith('RJ')
    ? ['maniax', 'home', 'girls', 'bl']
    : code.startsWith('VJ')
      ? ['pro', 'maniax', 'home']
      : ['books', 'home', 'maniax'];
  let imgUrl = '';

  for (const site of sites) {
    try {
      const resp = await fetch(
        `https://www.dlsite.com/${site}/api/=/product.json?workno=${encodeURIComponent(code)}`,
        { headers, signal: AbortSignal.timeout(8000) },
      );
      if (resp.ok) {
        const data = (await resp.json()) as Array<{ image_main?: { url?: string } }>;
        const rawU = String(data?.[0]?.image_main?.url ?? '').trim();
        if (rawU) {
          imgUrl = rawU.startsWith('//') ? `https:${rawU}` : rawU;
          break;
        }
      }
    } catch {
      continue;
    }
  }

  if (!imgUrl) return null;
  try {
    const imgResp = await fetch(imgUrl, { headers, signal: AbortSignal.timeout(10000) });
    if (imgResp.ok) {
      const data = Buffer.from(await imgResp.arrayBuffer());
      if (data.length > 256) {
        const ct = imgResp.headers.get('content-type') || '';
        return { data, ext: guessImageExt(ct || imgUrl) };
      }
    }
  } catch {
    return null;
  }
  return null;
}

export class GameLibrary {
  private readonly libraryPath: string;
  private readonly coversDir: string;

  constructor(libraryPath: string, coversDir?: string) {
    this.libraryPath = libraryPath;
    this.coversDir = coversDir || path.join(path.dirname(libraryPath), 'covers');
  }

  private loadRaw(): LibraryEntry[] {
    try {
      if (!fs.existsSync(this.libraryPath)) return [];
      const data = JSON.parse(fs.readFileSync(this.libraryPath, 'utf8'));
      if (Array.isArray(data)) return data.filter((x) => x && typeof x === 'object');
    } catch {
      // ignore
    }
    return [];
  }

  private saveRaw(items: LibraryEntry[]): void {
    fs.mkdirSync(path.dirname(this.libraryPath), { recursive: true });
    const tmp = `${this.libraryPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(items, null, 2), 'utf8');
      fs.renameSync(tmp, this.libraryPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
      throw err;
    }
  }

  private resolveCover(entry: LibraryEntry): string | null {
    if (entry.cover_path && fs.existsSync(entry.cover_path)) return entry.cover_path;
    if (entry.id && fs.existsSync(this.coversDir)) {
      for (const ext of COVER_EXTENSIONS) {
        const cand = path.join(this.coversDir, `${entry.id}${ext}`);
        if (fs.existsSync(cand)) return cand;
      }
    }
    if (entry.game_dir) {
      return findLocalCover(entry.game_dir);
    }
    return null;
  }

  private enrich(entry: LibraryEntry): LibraryEntry {
    const gdir = entry.game_dir || '';
    const exists = Boolean(gdir && fs.existsSync(gdir) && fs.statSync(gdir).isDirectory());
    const rjCode = entry.rj_code || (gdir ? extractRjCode(gdir) : '');
    const cover = this.resolveCover(entry);
    return {
      ...entry,
      rj_code: rjCode,
      exists,
      has_cover: cover !== null,
      cover_ver: Math.floor(entry.updated_at || 0),
    };
  }

  listGames(): LibraryEntry[] {
    return this.loadRaw()
      .map((item) => this.enrich(item))
      .sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
  }

  registerGame(
    gameDir: string,
    opts: { cachedCount?: number; hasBackup?: boolean } = {},
  ): LibraryEntry {
    const cleanDir = path.resolve(gameDir);
    const id = makeGameId(cleanDir);
    const title = readGameTitle(cleanDir);
    const engine = detectEngine(cleanDir);
    const rjCode = extractRjCode(cleanDir);
    const now = Date.now() / 1000;

    const items = this.loadRaw();
    const existing = items.find((x) => x.id === id);
    let entry: LibraryEntry;
    if (!existing) {
      entry = {
        id,
        title,
        game_dir: cleanDir,
        engine,
        rj_code: rjCode,
        cached_count: opts.cachedCount ?? 0,
        has_backup: Boolean(opts.hasBackup),
        updated_at: now,
      };
      items.push(entry);
    } else {
      existing.title = title;
      existing.game_dir = cleanDir;
      existing.engine = engine;
      if (rjCode) existing.rj_code = rjCode;
      if (opts.cachedCount !== undefined) existing.cached_count = opts.cachedCount;
      if (opts.hasBackup !== undefined) existing.has_backup = opts.hasBackup;
      existing.updated_at = now;
      entry = { ...existing };
    }
    this.saveRaw(items);
    return this.enrich(entry);
  }

  getGame(gameId: string): LibraryEntry | null {
    const found = this.loadRaw().find((x) => x.id === gameId);
    return found ? this.enrich(found) : null;
  }

  getCoverPath(gameId: string): string | null {
    const found = this.loadRaw().find((x) => x.id === gameId);
    return found ? this.resolveCover(found) : null;
  }

  saveCoverBytes(gameId: string, data: Buffer, ext = '.jpg', source = 'local'): string {
    let normExt = ext.toLowerCase();
    if (!normExt.startsWith('.')) normExt = `.${normExt}`;
    if (!COVER_EXTENSIONS.includes(normExt)) normExt = '.jpg';

    fs.mkdirSync(this.coversDir, { recursive: true });
    for (const oldExt of COVER_EXTENSIONS) {
      const oldP = path.join(this.coversDir, `${gameId}${oldExt}`);
      if (oldExt !== normExt && fs.existsSync(oldP)) {
        fs.unlinkSync(oldP);
      }
    }
    const dest = path.join(this.coversDir, `${gameId}${normExt}`);
    fs.writeFileSync(dest, data);

    const items = this.loadRaw();
    const now = Date.now() / 1000;
    for (const item of items) {
      if (item.id === gameId) {
        item.cover_path = dest;
        item.cover_source = source;
        item.updated_at = now;
        break;
      }
    }
    this.saveRaw(items);
    return dest;
  }

  async ensureDlsiteCover(gameId: string, force = false): Promise<string | null> {
    const game = this.getGame(gameId);
    if (!game) return null;
    if (!force) {
      const existing = this.getCoverPath(gameId);
      if (existing) return existing;
    }
    const rjCode = (game.rj_code || extractRjCode(game.game_dir || '')).trim();
    if (!rjCode) return null;
    const fetched = await fetchDlsiteCoverBytes(rjCode);
    if (!fetched) return null;
    return this.saveCoverBytes(gameId, fetched.data, fetched.ext, 'dlsite');
  }

  removeGame(gameId: string): boolean {
    const items = this.loadRaw();
    const next = items.filter((x) => x.id !== gameId);
    if (next.length === items.length) return false;
    this.saveRaw(next);
    return true;
  }
}
