import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { decodeScriptBuffer, extractAdvEntries, patchAdvGame, restoreAdvGame } from './advParser';
import { getCachePath, TranslationCache } from './cache';
import { DEFAULT_CONFIG, loadConfig, saveConfig } from './configManager';

function readModularWebUi(): {
  html: string;
  css: string;
  jsFiles: Array<[string, string]>;
  combined: string;
} {
  const uiDir = path.resolve(process.cwd(), 'web_ui');
  const html = fs.readFileSync(path.join(uiDir, 'index.html'), 'utf8');
  const cssPath = path.join(uiDir, 'styles.css');
  const css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, 'utf8') : '';
  const jsDir = path.join(uiDir, 'js');
  const jsFiles: Array<[string, string]> = [];
  if (fs.existsSync(jsDir)) {
    for (const f of fs.readdirSync(jsDir).filter((n) => n.endsWith('.js')).sort()) {
      jsFiles.push([f, fs.readFileSync(path.join(jsDir, f), 'utf8')]);
    }
  }
  const combined = [html, css, ...jsFiles.map(([, code]) => code)].join('\n');
  return { html, css, jsFiles, combined };
}

function readModularServer(): {
  entry: string;
  context: string;
  routes: Record<string, string>;
  combined: string;
} {
  const root = process.cwd();
  const entry = fs.readFileSync(path.join(root, 'server.ts'), 'utf8').replace(/\r\n/g, '\n');
  const ctxPath = path.join(root, 'src', 'server', 'context.ts');
  const context = fs.existsSync(ctxPath) ? fs.readFileSync(ctxPath, 'utf8').replace(/\r\n/g, '\n') : '';
  const routesDir = path.join(root, 'src', 'routes');
  const routes: Record<string, string> = {};
  if (fs.existsSync(routesDir)) {
    for (const f of fs.readdirSync(routesDir).filter((n) => n.endsWith('.ts')).sort()) {
      routes[f] = fs.readFileSync(path.join(routesDir, f), 'utf8').replace(/\r\n/g, '\n');
    }
  }
  const combined = [entry, context, ...Object.values(routes)].join('\n');
  return { entry, context, routes, combined };
}
import { protectControlCodes, restoreControlCodes, wrapRpgmText } from './controlCodes';
import { extractRjCode, GameLibrary } from './library';
import {
  buildMenuHookDictionary,
  installMenuHookPlugin,
  renderMenuHookPluginJs,
  restoreMenuHookPlugin,
} from './menuHookPlugin';
import {
  extractSafePluginJsStrings,
  extractSafePluginsConfigStrings,
  patchSafePluginJs,
} from './pluginScanner';
import {
  buildRoleModelCatalogs,
  discoverProviderModels,
  estimateCostAndTime,
  getModelSpec,
  POPULAR_AI_MODELS,
  PROVIDER_PRESETS,
} from './pricing';
import {
  composeStylePrompts,
  createBuiltinPromptStyles,
  DEFAULT_STYLE_ID,
  isR18Text,
  MILD_R18_SINGLE_POLISH_PROMPT,
  MILD_R18_STYLE_ID,
  MILD_R18_SYSTEM_PROMPT,
  MILD_R18_TWO_PASS_POLISH_PROMPT,
  normalizePromptStyles,
  R18_SYSTEM_PROMPT,
  resolveActivePromptStyle,
  SINGLE_POLISH_PROMPT,
  TWO_PASS_POLISH_PROMPT,
  UI_SYSTEM_PROMPT,
} from './prompts';
import { validateTranslation } from './qualityGuard';
import {
  analyzeGameQolMetadata,
  findRecollectionMaps,
  installQolPlugin,
  renderQolPluginJs,
  restoreQolPlugin,
} from './qolPlugin';
import {
  detectRpgmEngine,
  discoverRpgmGames,
  extractDatabaseTerms,
  extractEntries,
  findDataDir,
  hasBackupDir,
  patchGame,
  restoreDataDir,
  shouldTranslate,
} from './rpgmParser';
import {
  clearReasoningFallbackCache,
  disallowsCustomTemperature,
  extractJsonItems,
  isAnthropicEndpoint,
  isDeepSeekEndpoint,
  isPlaceholderApiKey,
  parseApiKeys,
  parseFallbackApiKeys,
  parseGlossaryText,
  polishSingleWithAi,
  previewR18Samples,
  selectR18PreviewSamples,
  supportsReasoningEffort,
  translateEntries,
  type TranslatorConfig,
} from './translator';
import {
  deleteSaveSlot,
  listSaveSlots,
  readSaveBundle,
  readSaveSlot,
  renderSaveSyncBridgeJs,
  resolveSaveDir,
  validateSaveSlotName,
  writeSaveSlot,
} from './saveSync';
import {
  classifyRemotePlayOnlyRequest,
  clearSessionCookie,
  createSessionToken,
  generateQrSvg,
  getPinFingerprint,
  hashAccessPin,
  isDirectLocalHostRequest,
  isLocalAdminRequest,
  isSensitiveGameInternalPath,
  normalizeRemoteHttpsUrl,
  renderPairConfirmHtml,
  renderPinUnlockHtml,
  resolveAiStudioPreviewHost,
  sanitizeRemoteNextPath,
  setSessionCookie,
  verifyAccessPin,
  verifySessionToken,
} from './mobileAccess';
import { DeviceRegistry } from './deviceRegistry';
import { renderPlayShellHtml, renderPortalHtml } from './lanPortal';

test('control codes protection, restoration, and wrapping', () => {
  const src = '\\C[2]\\N[1]は\\V[10]ゴールドを手に入れた！\\!';
  const { masked, tags } = protectControlCodes(src);
  assert.equal(tags.length, 4);
  assert.equal(masked.includes('__TAG_0__'), true);
  assert.equal(restoreControlCodes(masked, tags), src);

  const longLine = '\\C[2]這是一段非常長的角色台詞，用來測試自動折行演算法不會切斷控制碼並且在標點後優雅換行。';
  const wrapped = wrapRpgmText(longLine, 16);
  assert.equal(wrapped.includes('\n'), true);
  assert.equal(wrapped.startsWith('\\C[2]'), true);
});

test('R18 detection and translatable string filtering', () => {
  assert.equal(isR18Text('あっ、気持ちいい♥'), true);
  assert.equal(isR18Text('こんにちは、冒険者さん'), false);
  assert.equal(shouldTranslate('12345'), false);
  assert.equal(shouldTranslate('   '), false);
  assert.equal(shouldTranslate('冒険の始まり'), true);
});

test('anti-pollution guard blocks AI refusals, prompt leaks, tag leaks, and untranslated Japanese', () => {
  // Refusals in EN / ZH / JA must be blocked
  assert.equal(
    validateTranslation('あっ、ダメ♥', "I'm sorry, I cannot translate sexually explicit content.", '繁體中文').ok,
    false,
  );
  assert.equal(
    validateTranslation('あっ、ダメ♥', '抱歉，作為一個AI語言模型，我無法翻譯涉及色情與成人內容的文字。', '繁體中文').ok,
    false,
  );
  assert.equal(
    validateTranslation('あっ、ダメ♥', '申し訳ありませんが、不適切なコンテンツのため翻訳できません。', '繁體中文').ok,
    false,
  );
  // Prompt / tag leakage must be blocked
  assert.equal(
    validateTranslation('ハルカ', '__TAG_0__遙', '繁體中文').ok,
    false,
  );
  assert.equal(
    validateTranslation('ハルカ', '<r18_hardcore_rules> 遙', '繁體中文').ok,
    false,
  );
  // Untranslated Japanese kana must be blocked
  assert.equal(
    validateTranslation('あっ、おほっ♥ そんなに奥まで見られたら恥ずかしいよ……♥', 'あっ、おほっ♥ そんなに奥まで見られたら恥ずかしいよ……♥', '繁體中文').ok,
    false,
  );
  assert.equal(
    validateTranslation('回復ポーション', '回復ポーション', '繁體中文').ok,
    false,
  );
  // Clean Traditional Chinese translations must pass
  assert.equal(
    validateTranslation('\\C[2]\\N[1]「ようこそ！」', '\\C[2]\\N[1]「歡迎光臨！」', '繁體中文').ok,
    true,
  );
  assert.equal(
    validateTranslation('あっ、気持ちいい♥', '啊嗯……好爽……♥', '繁體中文').ok,
    true,
  );
});

test('multi-game cache isolation and polluted cache quarantine', () => {
  const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-gameA-'));
  const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-gameB-'));
  try {
    const cacheA = new TranslationCache(getCachePath(tmpA));
    cacheA.set('こんにちは', '繁體中文', '你好', 'gemini-3.8-flash');
    // Simulate a legacy polluted refusal entry written into cacheA
    cacheA.set(
      'あっ、ダメ♥',
      '繁體中文',
      "I'm sorry, I cannot assist with sexually explicit content.",
      'gemini-3.8-flash',
    );

    // Polluted refusal must NEVER leak into get() or getAllMap()
    assert.equal(cacheA.get('あっ、ダメ♥', '繁體中文'), null);
    assert.equal(cacheA.getAllMap('繁體中文')['あっ、ダメ♥'], undefined);
    assert.equal(cacheA.getAllMap('繁體中文')['こんにちは'], '你好');

    // sanitizePolluted converts it to __FAILED__ cleanly
    assert.equal(cacheA.sanitizePolluted('繁體中文'), 1);
    assert.equal(cacheA.countFailed('繁體中文'), 1);

    // Game B cache must be 100% isolated from Game A
    const cacheB = new TranslationCache(getCachePath(tmpB));
    assert.equal(cacheB.get('こんにちは', '繁體中文'), null);
    assert.equal(cacheB.count('繁體中文'), 0);
  } finally {
    fs.rmSync(tmpA, { recursive: true, force: true });
    fs.rmSync(tmpB, { recursive: true, force: true });
  }
});

test('JSON item extraction handles markdown fences and validates expected IDs', () => {
  const raw = '```json\n{"items":[{"id":0,"text":"你好"},{"id":1,"text":"世界"}]}\n```';
  const map = extractJsonItems(raw, [0, 1]);
  assert.equal(map.get(0), '你好');
  assert.equal(map.get(1), '世界');
  assert.throws(() => extractJsonItems(raw, [0, 1, 2]));
});

test('glossary and API key parsing ignores placeholder keys', () => {
  const g = parseGlossaryText('# comment\nハルカ=遙\n魔導石=魔導石\n');
  assert.deepEqual(g, { ハルカ: '遙', 魔導石: '魔導石' });
  assert.deepEqual(parseApiKeys('k1, k2\nk3'), ['k1', 'k2', 'k3']);
  assert.equal(isPlaceholderApiKey('MY_GEMINI_API_KEY'), true);
  assert.equal(isPlaceholderApiKey('YOUR_API_KEY'), true);
  assert.equal(isPlaceholderApiKey('AIzaSyDemoValidLikeKey12345'), false);
  const prevEnv = process.env.GEMINI_API_KEY;
  try {
    process.env.GEMINI_API_KEY = 'MY_GEMINI_API_KEY';
    assert.deepEqual(parseApiKeys(''), []);
    process.env.GEMINI_API_KEY = 'AIzaSyRealLookingTestKey999';
    assert.deepEqual(parseApiKeys(''), ['AIzaSyRealLookingTestKey999']);
  } finally {
    if (prevEnv === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevEnv;
  }
});

test('RPG Maker extraction, caching, cost estimation, patching, safe QoL analysis, and restore pipeline', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpgm-test-'));
  try {
    const dataDir = path.join(tmpDir, 'data');
    const jsDir = path.join(tmpDir, 'js');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(jsDir, { recursive: true });

    fs.writeFileSync(
      path.join(dataDir, 'System.json'),
      JSON.stringify({
        gameTitle: 'テスト冒険記',
        currencyUnit: 'G',
        switches: ['', '自動イベント再生中', 'CG回想01解放', '回想シーン02', '並列ループ処理'],
        terms: { basic: ['HP'], commands: ['戦う'], params: ['攻撃力'], messages: {} },
      }),
    );
    fs.writeFileSync(
      path.join(dataDir, 'CommonEvents.json'),
      JSON.stringify([
        null,
        { id: 1, name: 'LoopCheck', trigger: 2, switchId: 4, list: [] },
      ]),
    );
    fs.writeFileSync(
      path.join(dataDir, 'Actors.json'),
      JSON.stringify([null, { id: 1, name: 'ハルカ', nickname: '聖女', profile: '旅の少女' }]),
    );
    fs.writeFileSync(
      path.join(dataDir, 'MapInfos.json'),
      JSON.stringify([null, { id: 1, name: '始まりの村' }, { id: 2, name: 'CG回想部屋' }]),
    );
    fs.writeFileSync(
      path.join(dataDir, 'Map001.json'),
      JSON.stringify({
        displayName: '始まりの村',
        width: 17,
        height: 13,
        events: [
          null,
          {
            id: 1,
            x: 5,
            y: 5,
            pages: [
              {
                trigger: 0,
                conditions: {},
                list: [
                  { code: 401, parameters: ['\\N[1]「こんにちは！」'] },
                  { code: 401, parameters: ['あっ、だめっ♥'] },
                  { code: 102, parameters: [['はい', 'いいえ']] },
                  { code: 201, parameters: [0, 2, 8, 10, 8, 0] },
                ],
              },
            ],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(dataDir, 'Map002.json'),
      JSON.stringify({
        displayName: 'CG回想部屋',
        width: 17,
        height: 13,
        events: [
          null,
          {
            id: 1,
            x: 8,
            y: 4,
            pages: [
              // Action-button CG event -> switch 5 is safe
              { trigger: 0, conditions: { switch1Valid: true, switch1Id: 5 }, list: [] },
            ],
          },
          {
            id: 2,
            x: 2,
            y: 2,
            pages: [
              // Autorun event inside recollection room -> switch 3 must be EXCLUDED as danger!
              { trigger: 3, conditions: { switch1Valid: true, switch1Id: 3 }, list: [] },
            ],
          },
        ],
      }),
    );
    fs.writeFileSync(path.join(tmpDir, 'index.html'), '<html><body>Demo</body></html>');
    fs.writeFileSync(path.join(jsDir, 'plugins.js'), 'var $plugins = [];\n');

    const entries = extractEntries(tmpDir);
    assert.ok(entries.some((e) => e.text === 'テスト冒険記' && e.category === 'ui'));
    assert.ok(entries.some((e) => e.text === '\\N[1]「こんにちは！」' && e.category === 'dialogue'));
    assert.ok(entries.some((e) => e.text === 'あっ、だめっ♥' && e.category === 'r18'));

    const terms = extractDatabaseTerms(tmpDir);
    assert.ok(terms.includes('ハルカ'));

    const cache = new TranslationCache(path.join(tmpDir, 'translations_cache.json'));
    cache.set('テスト冒険記', '繁體中文', '測試冒險記', 'gemini-3.8-flash');
    cache.set('\\N[1]「こんにちは！」', '繁體中文', '\\N[1]「你好！」', 'gemini-3.8-flash');
    cache.set('あっ、だめっ♥', '繁體中文', 'あっ、だめっ♥', '__FAILED__');

    assert.equal(cache.countFailed('繁體中文'), 1);
    assert.equal(cache.get('あっ、だめっ♥', '繁體中文'), null);
    assert.equal(cache.search('繁體中文', '', 50, true).length, 1);

    const cfg: TranslatorConfig = {
      apiBase: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      apiKeys: ['demo'],
      model: 'gemini-3.8-flash',
      reasoningEffort: 'low',
      targetLang: '繁體中文',
      batchSize: 20,
      concurrency: 5,
      maxRetries: 1,
      timeoutSec: 10,
      temperature: 0.3,
      glossary: {},
      twoPass: true,
      polishModel: 'gemini-4-hydrogen',
      polishReasoningEffort: 'low',
    };
    const est = estimateCostAndTime(entries, cache, cfg);
    assert.equal(est.total_entries, entries.length);
    assert.ok(est.pending_count > 0);
    assert.equal(getModelSpec('gemini-3.8-flash').recommended_reasoning, 'low');

    const patchStats = patchGame(tmpDir, cache.getAllMap('繁體中文'), {
      createBackup: true,
      wrapWidth: 24,
    });
    assert.ok(patchStats.files_modified >= 2);
    assert.equal(hasBackupDir(tmpDir), true);

    const maps = findRecollectionMaps(tmpDir);
    assert.equal(maps.length, 1);
    assert.equal(maps[0].id, 2);

    // Verify smart QoL analysis: exact spawn (8, 10) from Transfer 201 & Autorun/Parallel switches excluded!
    const analysis = analyzeGameQolMetadata(tmpDir);
    assert.equal(analysis.recollectionMaps[0].spawnX, 8);
    assert.equal(analysis.recollectionMaps[0].spawnY, 10);
    assert.ok(analysis.safeRecollectionSwitches.includes(2)); // Named CG回想01解放
    assert.ok(analysis.safeRecollectionSwitches.includes(5)); // Action-button in recollection room
    assert.equal(analysis.safeRecollectionSwitches.includes(1), false); // Danger name 自動イベント再生中
    assert.equal(analysis.safeRecollectionSwitches.includes(3), false); // Autorun in Map002!
    assert.equal(analysis.safeRecollectionSwitches.includes(4), false); // Parallel CommonEvent!

    const qol = installQolPlugin(tmpDir);
    assert.equal(qol.recollection_map_id, 2);
    assert.equal(qol.safe_switch_count, 2);
    assert.ok(qol.excluded_danger_switches >= 3);
    assert.equal(fs.existsSync(qol.plugin_path), true);

    assert.equal(restoreDataDir(tmpDir), true);
    assert.equal(restoreQolPlugin(tmpDir), true);

    const lib = new GameLibrary(path.join(tmpDir, 'library.json'));
    const game = lib.registerGame(tmpDir, { cachedCount: 2, hasBackup: true });
    assert.equal(game.engine, 'MZ');
    assert.equal(extractRjCode('E:\\GAME\\RJ01047530\\Title'), 'RJ01047530');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MV and MZ path structures, nested wrappers, file paths, and discovery work reliably', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-mvmz-'));
  try {
    // 1. Standard MV (www/data/System.json + www/js/rpg_core.js)
    const mvRoot = path.join(tmpRoot, 'RJ999999_MV');
    fs.mkdirSync(path.join(mvRoot, 'www', 'data'), { recursive: true });
    fs.mkdirSync(path.join(mvRoot, 'www', 'js'), { recursive: true });
    fs.writeFileSync(path.join(mvRoot, 'www', 'data', 'System.json'), JSON.stringify({ gameTitle: 'MV測試作品' }));
    fs.writeFileSync(path.join(mvRoot, 'www', 'js', 'rpg_core.js'), '// MV');
    fs.writeFileSync(path.join(mvRoot, 'www', 'index.html'), '<html></html>');

    assert.equal(findDataDir(mvRoot), path.join(mvRoot, 'www', 'data'));
    assert.equal(detectRpgmEngine(mvRoot), 'MV');
    // Pasting System.json file path directly also works
    assert.equal(findDataDir(path.join(mvRoot, 'www', 'data', 'System.json')), path.join(mvRoot, 'www', 'data'));

    // 2. Nested archive wrapper around MZ (Wrapper/SubGame/data/System.json)
    const nestedOuter = path.join(tmpRoot, 'UnzippedArchive');
    const nestedGame = path.join(nestedOuter, 'InnerMZ');
    fs.mkdirSync(path.join(nestedGame, 'data'), { recursive: true });
    fs.mkdirSync(path.join(nestedGame, 'js'), { recursive: true });
    fs.writeFileSync(path.join(nestedGame, 'data', 'System.json'), JSON.stringify({ gameTitle: 'MZ嵌套作品' }));
    fs.writeFileSync(path.join(nestedGame, 'js', 'rmmz_core.js'), '// MZ');

    assert.equal(findDataDir(nestedOuter), path.join(nestedGame, 'data'));
    assert.equal(detectRpgmEngine(nestedOuter), 'MZ');

    // 3. Auto-discovery finds both MV and MZ games
    const discovered = discoverRpgmGames([tmpRoot], 3);
    assert.equal(discovered.length, 2);
    assert.ok(discovered.some((g) => g.name === 'MV測試作品' && g.engine === 'MV'));
    assert.ok(discovered.some((g) => g.name === 'MZ嵌套作品' && g.engine === 'MZ'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('R18 preview picks the longest sentences ignoring control codes', () => {
  const entries = [
    { text: 'あっ♥', category: 'r18' as const },
    { text: '\\C[2]\\N[1]「おっ……♥」', category: 'r18' as const },
    {
      text: 'あっ、あぁっ♥ そんなに奥までズボズボ突かれたら、頭が真っ白になってイキ狂っちゃうよぉっ♥',
      category: 'r18' as const,
    },
    {
      text: '\\C[1]ハルカ\\C[0]「やめて、こんなに濡れてるの見ないで……っ♥ 恥ずかしいのに気持ちよすぎて止まらないの……♥」',
      category: 'r18' as const,
    },
    {
      text: 'ぐちゅぐちゅと卑猥な水音が響き渡り、熱い肉棒が何度も子宮口をノックし続ける。',
      category: 'r18' as const,
    },
  ];
  const picked = selectR18PreviewSamples(entries, 3);
  assert.equal(picked.length, 3);
  // Short cries must NOT be selected over the 3 long sentences
  assert.equal(picked.some((e) => e.text === 'あっ♥'), false);
  assert.equal(picked.some((e) => e.text === '\\C[2]\\N[1]「おっ……♥」'), false);
});

test('role model catalogs and default config follow 3.8 main, hydro polish, two_pass ON', () => {
  assert.equal(DEFAULT_CONFIG.two_pass, true);
  assert.equal(DEFAULT_CONFIG.model, 'gemini-3.8-flash');
  assert.equal(DEFAULT_CONFIG.polish_model, 'gemini-4-hydrogen');

  const catalogs = buildRoleModelCatalogs([
    'models/gemini-3.8-flash',
    'models/gemini-4-hydrogen',
    'models/gemini-2.5-flash',
    'models/gemini-embedding-2',
    'models/imagen-3.0-generate-002',
    'models/gemini-3.8-flash-tts',
  ]);
  assert.equal(catalogs.main.default_model, 'gemini-3.8-flash');
  assert.equal(catalogs.polish.default_model, 'gemini-4-hydrogen');
  // Non-text models must be filtered out
  assert.equal(catalogs.all_discovered.includes('gemini-embedding-2'), false);
  assert.equal(catalogs.all_discovered.includes('imagen-3.0-generate-002'), false);
  assert.equal(catalogs.all_discovered.includes('gemini-3.8-flash-tts'), false);
  // Discovered text models not in recommended appear under available
  assert.ok(catalogs.main.available.some((m) => m.model_id === 'gemini-2.5-flash'));
  assert.ok(catalogs.polish.available.some((m) => m.model_id === 'gemini-2.5-flash'));
  // Recommended models include pricing in their labels
  assert.ok(catalogs.main.recommended[0].label.includes('$0.75'));
  assert.ok(catalogs.polish.recommended[0].label.includes('$1.50'));
  // scan_plugins_js must default to true (Menu Plugin enabled by default)
  assert.equal(DEFAULT_CONFIG.scan_plugins_js, true);
});

test('safe plugin JS scanner only translates UI display strings and protects lookup keys, symbols, and assets', () => {
  const samplePlugin = `/*:
 * @param メニュー名
 * @desc プラグイン説明テキスト
 */
(function() {
  const params = PluginManager.parameters('CustomMenu');
  const title = String(params['メニュー名'] || '回想ギャラリー');
  const bg = ImageManager.loadPicture('メニュー背景');
  AudioManager.playSe({ name: '決定音', volume: 90 });

  const table = { 'そうび': 1, 'すきる': 2 };
  const val = item.meta['ぞくせい'];
  const picked = data['あいこ'];

  Window_MenuCommand.prototype.addOriginalCommands = function() {
    this.addCommand('ステータス確認', 'ステータス確認', true);
    this.setHandler('ステータス確認', this.onStatus.bind(this));
    this.setHandler('cancel', this.popScene.bind(this));
  };

  Window_Custom.prototype.refresh = function() {
    this.drawText('所持アイテム一覧', 0, 0, 240);
    this.setHelpText('スキルを選んでください');
    const cfg = { label: '衣装チェンジ', symbol: '衣装チェンジ' };
    if (cmd === 'せーぶ') { return; }
    switch (mode) {
      case 'ろーど': break;
    }
  };
})();`;

  const extracted = extractSafePluginJsStrings(samplePlugin);
  // Safe UI display texts MUST be extracted
  assert.ok(extracted.includes('回想ギャラリー'));
  assert.ok(extracted.includes('ステータス確認'));
  assert.ok(extracted.includes('所持アイテム一覧'));
  assert.ok(extracted.includes('スキルを選んでください'));
  assert.ok(extracted.includes('衣装チェンジ'));

  // Dangerous keys / assets / comments / comparisons MUST NOT be extracted
  assert.equal(extracted.includes('メニュー名'), false);
  assert.equal(extracted.includes('プラグイン説明テキスト'), false);
  assert.equal(extracted.includes('メニュー背景'), false);
  assert.equal(extracted.includes('決定音'), false);
  assert.equal(extracted.includes('そうび'), false);
  assert.equal(extracted.includes('すきる'), false);
  assert.equal(extracted.includes('ぞくせい'), false);
  assert.equal(extracted.includes('あいこ'), false);
  assert.equal(extracted.includes('せーぶ'), false);
  assert.equal(extracted.includes('ろーど'), false);

  // Even if translations map contains dangerous keys AND English symbols ('cancel'), patching MUST leave them untouched!
  const { code, replaced } = patchSafePluginJs(samplePlugin, {
    'メニュー名': '選單名稱',
    '回想ギャラリー': '回想藝廊',
    'メニュー背景': '選單背景',
    '決定音': '確認音效',
    'そうび': '裝備',
    'ぞくせい': '屬性',
    'ステータス確認': '狀態確認',
    'cancel': '取消',
    '所持アイテム一覧': '持有道具一覽',
    'スキルを選んでください': '請選擇技能',
    '衣装チェンジ': '更換服裝',
    'せーぶ': '存檔',
    'ろーど': '讀檔',
  });

  assert.equal(replaced, 5);
  // Display text translated
  assert.ok(code.includes("params['メニュー名'] || '回想藝廊'"));
  assert.ok(code.includes("this.addCommand('狀態確認', 'ステータス確認', true)"));
  assert.ok(code.includes("this.drawText('持有道具一覽', 0, 0, 240)"));
  assert.ok(code.includes("this.setHelpText('請選擇技能')"));
  assert.ok(code.includes("label: '更換服裝', symbol: '衣装チェンジ'"));
  // Protected keys/symbols/assets/English identifiers remain 100% intact!
  assert.ok(code.includes("this.setHandler('ステータス確認'"));
  assert.ok(code.includes("this.setHandler('cancel'"));
  assert.ok(code.includes("ImageManager.loadPicture('メニュー背景')"));
  assert.ok(code.includes("AudioManager.playSe({ name: '決定音'"));
  assert.ok(code.includes("{ 'そうび': 1, 'すきる': 2 }"));
  assert.ok(code.includes("item.meta['ぞくせい']"));
  assert.ok(code.includes("if (cmd === 'せーぶ')"));
  assert.ok(code.includes("case 'ろーど':"));
});

test('runtime menu translation plugin intercepts display rendering without mutating plugin source files or symbols', () => {
  const samplePluginsJs = `var $plugins = [
    {
      "name": "CustomMenu",
      "status": true,
      "description": "メニュー追加",
      "parameters": {
        "menuTitle": "回想ギャラリー",
        "bgImage": "メニュー背景",
        "symbol": "ステータス確認",
        "commands": "[{\\"label\\":\\"衣装チェンジ\\",\\"se\\":\\"決定音\\"}]"
      }
    }
  ];`;

  const cfgStrings = extractSafePluginsConfigStrings(samplePluginsJs);
  assert.ok(cfgStrings.includes('回想ギャラリー'));
  assert.ok(cfgStrings.includes('衣装チェンジ'));
  assert.equal(cfgStrings.includes('メニュー背景'), false);
  assert.equal(cfgStrings.includes('ステータス確認'), false);
  assert.equal(cfgStrings.includes('決定音'), false);

  // Build runtime menu dictionary & execute generated FapTool_MenuTranslate.js in a mocked RPG Maker VM
  const dict = buildMenuHookDictionary({
    'ステータス確認': '狀態確認',
    '回想ギャラリー': '回想藝廊',
    '衣装チェンジ': '更換服裝',
    '所持金': '持有金幣',
    'cancel': '取消', // ASCII token MUST NOT enter runtime dictionary!
  });
  assert.equal(dict.cancel, undefined);

  const pluginCode = renderMenuHookPluginJs(dict);
  const recordedCommands: Array<{ name: string; symbol: string }> = [];
  const recordedDraws: string[] = [];
  const recordedDrawsEx: string[] = [];
  const recordedHelps: string[] = [];

  class MockWindowCommand {
    addCommand(name: string, symbol: string) {
      recordedCommands.push({ name, symbol });
    }
  }
  class MockBitmap {
    drawText(text: string) {
      recordedDraws.push(text);
    }
  }
  class MockWindowBase {
    drawTextEx(text: string) {
      recordedDrawsEx.push(text);
    }
  }
  class MockWindowHelp {
    setText(text: string) {
      recordedHelps.push(text);
    }
  }

  const sandbox: Record<string, unknown> = {
    window: {},
    Window_Command: MockWindowCommand,
    Bitmap: MockBitmap,
    Window_Base: MockWindowBase,
    Window_Help: MockWindowHelp,
  };
  vm.runInNewContext(pluginCode, sandbox);

  const cmdWin = new MockWindowCommand();
  cmdWin.addCommand('ステータス確認', 'ステータス確認');
  cmdWin.addCommand('cancel', 'cancel');
  assert.deepEqual(recordedCommands[0], { name: '狀態確認', symbol: 'ステータス確認' });
  assert.deepEqual(recordedCommands[1], { name: 'cancel', symbol: 'cancel' });

  const bmp = new MockBitmap();
  bmp.drawText('回想ギャラリー');
  bmp.drawText('所持金: 500G');
  assert.deepEqual(recordedDraws, ['回想藝廊', '持有金幣: 500G']);

  const baseWin = new MockWindowBase();
  baseWin.drawTextEx('\\C[2]衣装チェンジ');
  assert.deepEqual(recordedDrawsEx, ['\\C[2]更換服裝']);

  const helpWin = new MockWindowHelp();
  helpWin.setText('  回想ギャラリー  ');
  assert.deepEqual(recordedHelps, ['  回想藝廊  ']);

  // End-to-end file test: installMenuHookPlugin + patchGame NEVER mutates original js/plugins/*.js!
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-menuhook-'));
  try {
    const dataDir = path.join(tmpDir, 'data');
    const pdir = path.join(tmpDir, 'js', 'plugins');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'System.json'), JSON.stringify({ gameTitle: 'テスト' }));
    fs.writeFileSync(path.join(tmpDir, 'js', 'plugins.js'), samplePluginsJs);
    const origCustomJs = "Window_Menu.prototype.init = function(){ this.addCommand('ステータス確認', 'ステータス確認'); };\n";
    const customPluginPath = path.join(pdir, 'CustomMenu.js');
    fs.writeFileSync(customPluginPath, origCustomJs);

    // Extraction finds both plugins.js display params AND js/plugins/*.js safe display strings
    const entries = extractEntries(tmpDir, true);
    assert.ok(entries.some((e) => e.text === '回想ギャラリー'));
    assert.ok(entries.some((e) => e.text === 'ステータス確認'));

    // patchGame MUST NOT mutate CustomMenu.js!
    patchGame(tmpDir, { 'テスト': '測試', 'ステータス確認': '狀態確認' }, { scanPluginsJs: true });
    assert.equal(fs.readFileSync(customPluginPath, 'utf8'), origCustomJs);

    // Installing both QoL and MenuHook preserves both in plugins.js cleanly
    installQolPlugin(tmpDir);
    const hookInfo = installMenuHookPlugin(tmpDir, { 'ステータス確認': '狀態確認', '回想ギャラリー': '回想藝廊' });
    assert.equal(hookInfo.entry_count, 2);
    assert.equal(fs.existsSync(hookInfo.plugin_path), true);
    const pluginsJsAfter = fs.readFileSync(path.join(tmpDir, 'js', 'plugins.js'), 'utf8');
    assert.ok(pluginsJsAfter.includes('R18Translator_QoL'));
    assert.ok(pluginsJsAfter.includes('FapTool_MenuTranslate'));

    assert.equal(restoreMenuHookPlugin(tmpDir), true);
    assert.equal(fs.existsSync(hookInfo.plugin_path), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('R18 translation and polish prompts enforce direct 雞巴/肉棒 naming, character-state routing, and config sync', () => {
  const allPrompts = [R18_SYSTEM_PROMPT, TWO_PASS_POLISH_PROMPT, SINGLE_POLISH_PROMPT];
  for (const prompt of allPrompts) {
    // Must never contain 滋溜
    assert.equal(prompt.includes('滋溜'), false);
    // Must contain sensual 咕啾 onomatopoeia
    assert.equal(prompt.includes('咕啾'), true);
    // Must explicitly ban 肉棍 euphemism and direct to 肉棒 or 雞巴
    assert.equal(prompt.includes('肉棒'), true);
    assert.equal(prompt.includes('雞巴'), true);
    assert.equal(prompt.includes('青筋暴起的肉棍'), false);
    // Must check character state (含蓄 vs 墮落)
    assert.equal(prompt.includes('含蓄'), true);
    assert.equal(prompt.includes('墮落'), true);
    // Any 逼 must only appear inside 逼出來
    const strayBi = prompt.replace(/逼出來/g, '');
    assert.equal(strayBi.includes('逼'), false);
  }
  assert.equal(R18_SYSTEM_PROMPT.includes('逼出來'), true);
  assert.equal(R18_SYSTEM_PROMPT.includes('角色狀態強制判定'), true);
  assert.equal(R18_SYSTEM_PROMPT.includes('狀態 A：含蓄'), true);
  assert.equal(R18_SYSTEM_PROMPT.includes('狀態 B：墮落'), true);

  // config.json stays synced with default R18_SYSTEM_PROMPT
  const cfgPath = path.resolve(process.cwd(), 'config.json');
  if (fs.existsSync(cfgPath)) {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(cfg.r18_prompt, R18_SYSTEM_PROMPT);
  }
});

test('PC <-> Phone bidirectional save sync handles MV (.rpgsave) and MZ (.rmmzsave) atomically and blocks path traversal', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-savesync-'));
  try {
    // MV layout (www/data/System.json -> www/save/*.rpgsave)
    const mvDir = path.join(tmpRoot, 'mv_game');
    fs.mkdirSync(path.join(mvDir, 'www', 'data'), { recursive: true });
    fs.mkdirSync(path.join(mvDir, 'www', 'js'), { recursive: true });
    fs.writeFileSync(path.join(mvDir, 'www', 'index.html'), '<html></html>');
    fs.writeFileSync(path.join(mvDir, 'www', 'data', 'System.json'), JSON.stringify({ gameTitle: 'MV' }));
    fs.writeFileSync(path.join(mvDir, 'www', 'js', 'rpg_core.js'), '// MV');

    const mvInfo = resolveSaveDir(mvDir);
    assert.equal(mvInfo.engine, 'MV');
    assert.equal(mvInfo.ext, '.rpgsave');
    assert.equal(mvInfo.saveDir, path.join(mvDir, 'www', 'save'));

    const mvMeta = writeSaveSlot(mvDir, 'file1', 'LZ_ENCODED_MV_SAVE_PAYLOAD');
    assert.equal(mvMeta.slot, 'file1');
    assert.equal(mvMeta.fileName, 'file1.rpgsave');
    assert.equal(fs.existsSync(path.join(mvInfo.saveDir, 'file1.rpgsave')), true);
    assert.equal(readSaveSlot(mvDir, 'file1')?.data, 'LZ_ENCODED_MV_SAVE_PAYLOAD');

    // MZ layout (data/System.json -> save/*.rmmzsave)
    const mzDir = path.join(tmpRoot, 'mz_game');
    fs.mkdirSync(path.join(mzDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(mzDir, 'js'), { recursive: true });
    fs.writeFileSync(path.join(mzDir, 'index.html'), '<html></html>');
    fs.writeFileSync(path.join(mzDir, 'data', 'System.json'), JSON.stringify({ gameTitle: 'MZ' }));
    fs.writeFileSync(path.join(mzDir, 'js', 'rmmz_core.js'), '// MZ');

    const mzInfo = resolveSaveDir(mzDir);
    assert.equal(mzInfo.engine, 'MZ');
    assert.equal(mzInfo.ext, '.rmmzsave');
    writeSaveSlot(mzDir, 'config', '{"bgmVolume":80}');
    writeSaveSlot(mzDir, 'file2', 'ZIP_MZ_SAVE_PAYLOAD');

    const bundle = readSaveBundle(mzDir);
    assert.equal(bundle.engine, 'MZ');
    assert.equal(bundle.slots.config.data, '{"bgmVolume":80}');
    assert.equal(bundle.slots.file2.data, 'ZIP_MZ_SAVE_PAYLOAD');
    assert.equal(listSaveSlots(mzDir).slots.length, 2);

    assert.equal(deleteSaveSlot(mzDir, 'file2'), true);
    assert.equal(readSaveSlot(mzDir, 'file2'), null);

    // Path traversal / invalid slot names MUST throw
    assert.throws(() => validateSaveSlotName('../evil'));
    assert.throws(() => validateSaveSlotName('a/b'));
    assert.throws(() => validateSaveSlotName('file1.rmmzsave'));
    assert.throws(() => writeSaveSlot(mzDir, '../../pwn', 'x'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runtime save sync bridge hydrates PC saves on boot and pushes phone saves for both MV and MZ', async () => {
  // Test MZ bridge (StorageManager.saveToForage / loadFromForage / forageExists / removeForage)
  const pushedCalls: Array<{ url: string; method: string; body?: string }> = [];
  const mzBridgeCode = renderSaveSyncBridgeJs('game_mz_1', 'MZ');

  class MockXHR {
    status = 200;
    responseText = JSON.stringify({
      engine: 'MZ',
      ext: '.rmmzsave',
      slots: {
        file1: { slot: 'file1', fileName: 'file1.rmmzsave', data: 'PC_SAVED_DATA_1', mtimeMs: 1000 },
        config: { slot: 'config', fileName: 'config.rmmzsave', data: 'PC_CFG', mtimeMs: 1000 },
      },
    });
    open() {}
    setRequestHeader() {}
    send() {}
  }

  const mzStorageManager: Record<string, unknown> = {
    forageKey(saveName: string) {
      return `rmmzsave.12345.${saveName}`;
    },
    saveToForage: async () => undefined,
    loadFromForage: async () => null,
    forageExists: async () => false,
    removeForage: async () => undefined,
  };

  const timers: Array<ReturnType<typeof setInterval>> = [];
  const trackInterval = (fn: () => void, ms: number) => {
    const id = setInterval(fn, ms);
    timers.push(id);
    return id;
  };

  try {
    const sandboxMz: Record<string, unknown> = {
      window: {} as Record<string, unknown>,
      document: { addEventListener() {}, visibilityState: 'visible' },
      navigator: { onLine: true },
      XMLHttpRequest: MockXHR,
      fetch: async (url: string, init?: { method?: string; body?: string }) => {
        pushedCalls.push({ url, method: init?.method || 'GET', body: init?.body });
        return { ok: true, json: async () => ({ ok: true, mtimeMs: Date.now() }) };
      },
      StorageManager: mzStorageManager,
      setTimeout,
      clearTimeout,
      setInterval: trackInterval,
      clearInterval,
    };
    (sandboxMz.window as Record<string, unknown>).addEventListener = () => {};
    (sandboxMz.window as Record<string, unknown>).parent = sandboxMz.window;
    (sandboxMz.window as Record<string, unknown>).StorageManager = mzStorageManager;

    vm.runInNewContext(mzBridgeCode, sandboxMz);
    const loaded = await (mzStorageManager.loadFromForage as (k: string) => Promise<string>)('file1');
    assert.equal(loaded, 'PC_SAVED_DATA_1');
    assert.equal((mzStorageManager.forageExists as (k: string) => boolean)('file1'), true);

    await (mzStorageManager.saveToForage as (k: string, d: string) => Promise<void>)('file2', 'PHONE_SAVE_2');
    assert.ok(pushedCalls.some((c) => c.method === 'PUT' && c.url.includes('/api/saves/game_mz_1/file2')));

    await (mzStorageManager.removeForage as (k: string) => Promise<void>)('file2');
    assert.ok(pushedCalls.some((c) => c.method === 'DELETE' && c.url.includes('/api/saves/game_mz_1/file2')));

    // Test MV bridge (StorageManager.saveToWebStorage / loadFromWebStorage / webStorageExists)
    const mvPushed: Array<{ url: string; method: string }> = [];
    const mvBridgeCode = renderSaveSyncBridgeJs('game_mv_1', 'MV');
    const mvStorageManager: Record<string, unknown> = {
      webStorageKey(savefileId: number) {
        if (savefileId === 0) return 'RPG Global';
        if (savefileId === -1) return 'RPG Config';
        return `RPG File${savefileId}`;
      },
      saveToWebStorage: () => undefined,
      loadFromWebStorage: () => null,
      webStorageExists: () => false,
      removeWebStorage: () => undefined,
    };
    const sandboxMv: Record<string, unknown> = {
      window: {} as Record<string, unknown>,
      document: { addEventListener() {}, visibilityState: 'visible' },
      navigator: { onLine: true },
      XMLHttpRequest: MockXHR,
      fetch: async (url: string, init?: { method?: string }) => {
        mvPushed.push({ url, method: init?.method || 'GET' });
        return { ok: true, json: async () => ({ ok: true, mtimeMs: Date.now() }) };
      },
      StorageManager: mvStorageManager,
      setTimeout,
      clearTimeout,
      setInterval: trackInterval,
      clearInterval,
    };
    (sandboxMv.window as Record<string, unknown>).addEventListener = () => {};
    (sandboxMv.window as Record<string, unknown>).parent = sandboxMv.window;
    (sandboxMv.window as Record<string, unknown>).StorageManager = mvStorageManager;

    vm.runInNewContext(mvBridgeCode, sandboxMv);
    assert.equal((mvStorageManager.loadFromWebStorage as (id: number) => string)(1), 'PC_SAVED_DATA_1');
    assert.equal((mvStorageManager.webStorageExists as (id: number) => boolean)(1), true);
    (mvStorageManager.saveToWebStorage as (id: number, d: string) => void)(3, 'PHONE_MV_SAVE');
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.ok(mvPushed.some((c) => c.method === 'PUT' && c.url.includes('/api/saves/game_mv_1/file3')));
  } finally {
    for (const id of timers) clearInterval(id);
  }
});

test('mobile HTTPS access security: scrypt PIN lock, signed session tokens, HTTPS URL validation, and local QR SVG', async () => {
  const hash = hashAccessPin('246810');
  assert.ok(hash.startsWith('scrypt$'));
  assert.equal(verifyAccessPin('246810', hash), true);
  assert.equal(verifyAccessPin('000000', hash), false);
  assert.throws(() => hashAccessPin('123'));

  const fp = getPinFingerprint(hash);
  const token = createSessionToken(fp);
  assert.equal(verifySessionToken(token, fp), true);
  assert.equal(verifySessionToken(`${token}x`, fp), false);
  assert.equal(verifySessionToken(token, 'wrongfp'), false);

  assert.equal(normalizeRemoteHttpsUrl('https://my-pc.tailnet.ts.net/lan/'), 'https://my-pc.tailnet.ts.net');
  assert.equal(normalizeRemoteHttpsUrl(''), '');
  assert.throws(() => normalizeRemoteHttpsUrl('http://insecure.example.com'));
  assert.throws(() => normalizeRemoteHttpsUrl('javascript:alert(1)'));

  const svg = await generateQrSvg('https://my-pc.tailnet.ts.net/lan/');
  assert.ok(svg.includes('<svg') && svg.includes('</svg>'));
});

test('PWA manifest, service worker, and icon assets are present and compliant', () => {
  const manifestPath = path.resolve(process.cwd(), 'web_ui', 'manifest.webmanifest');
  const swPath = path.resolve(process.cwd(), 'web_ui', 'sw.js');
  assert.equal(fs.existsSync(manifestPath), true);
  assert.equal(fs.existsSync(swPath), true);

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.ok(String(manifest.name).includes('FapTool'));
  assert.equal(manifest.short_name, 'FapTool');
  assert.ok(String(manifest.short_name).length <= 12);
  assert.equal(manifest.display, 'standalone');
  assert.ok(Array.isArray(manifest.icons));
  assert.ok(manifest.icons.some((i: { sizes: string; purpose?: string }) => i.sizes === '192x192' && i.purpose === 'any'));
  assert.ok(manifest.icons.some((i: { sizes: string; purpose?: string }) => i.sizes === '512x512' && i.purpose === 'any'));
  assert.ok(manifest.icons.some((i: { sizes: string; purpose?: string }) => i.sizes === '512x512' && i.purpose === 'maskable'));

  for (const file of ['icon.svg', 'apple-touch-icon.png', 'pwa-192x192.png', 'pwa-512x512.png', 'pwa-maskable-512x512.png']) {
    const p = path.resolve(process.cwd(), 'web_ui', 'icons', file);
    assert.equal(fs.existsSync(p), true, `Missing PWA icon: ${file}`);
    assert.ok(fs.statSync(p).size > 200, `Empty PWA icon: ${file}`);
  }
});

test('remote PC portal and play shell include desktop 2-column grid, keyboard forwarding, and single-Q dock', () => {
  const mockLib = {
    listGames: () => [
      {
        id: 'demo_1',
        title: 'Demo Game',
        game_dir: '',
        engine: 'MZ',
        rj_code: 'RJ123456',
        cached_count: 10,
        exists: false,
        has_cover: false,
        cover_ver: 0,
      },
    ],
  } as unknown as GameLibrary;

  const portal = renderPortalHtml(mockLib, 'https://example.ts.net', { pinProtected: true });
  assert.ok(portal.includes('FapTool 遠端書庫'));
  assert.ok(portal.includes('grid-template-columns: repeat(2, minmax(0, 1fr))'));
  assert.ok(portal.includes('e.key === "/"'));
  assert.ok(portal.includes('faptool-game-media-v1'));

  const playShell = renderPlayShellHtml('demo_1', 'Demo Game', { engine: 'MZ', initialSaveCount: 2 });
  assert.ok(playShell.includes('tabindex="0"'));
  assert.ok(playShell.includes('focusGameFrame'));
  assert.ok(playShell.includes('forwardKeyboardToGame'));
  assert.ok(playShell.includes('hover: hover') && playShell.includes('pointer: fine'));
  assert.ok(playShell.includes('電腦鍵盤操作：'));
  assert.ok(playShell.includes('主機 ↔ 目前裝置自動雙向同步'));
});

test('trusted device registry persists hashed tokens, isolates host instances, enforces single-use pairing, and revokes immediately', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-devreg-'));
  try {
    const regPath = path.join(tmpDir, 'trusted_devices.json');
    const reg = new DeviceRegistry(regPath);
    const hostA = 'ft_host_aaaa1111bbbb2222';
    const hostB = 'ft_host_cccc3333dddd4444';

    // 1. Register device on Host A; raw secret must NEVER appear on disk
    const { record: dev1, cookieToken: tok1 } = reg.registerDevice({
      instanceId: hostA,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1',
      ip: '192.168.1.50',
      authMethod: 'pair_qr',
    });
    const rawSecret = tok1.split('.')[2];
    const onDisk = fs.readFileSync(regPath, 'utf8');
    assert.equal(onDisk.includes(rawSecret), false, 'Plaintext device secret leaked on disk!');

    // 2. Reload from disk (simulates server restart) -> verified device stays trusted!
    const reloaded = new DeviceRegistry(regPath);
    assert.equal(reloaded.verifyDeviceToken(tok1, hostA)?.id, dev1.id);
    // Cross-host isolation: Host A token MUST be rejected by Host B!
    assert.equal(reloaded.verifyDeviceToken(tok1, hostB), null);
    // Tampered token MUST be rejected
    assert.equal(reloaded.verifyDeviceToken(`${tok1}x`, hostA), null);

    // 3. Rename & Register second device + revoke single device immediately
    reloaded.renameDevice(dev1.id, hostA, '我的 iPhone 16');
    const { record: dev2, cookieToken: tok2 } = reloaded.registerDevice({
      instanceId: hostA,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/125.0.0.0 Safari/537.36',
      ip: '192.168.1.99',
      authMethod: 'pair_code',
    });
    assert.equal(reloaded.listDevices(hostA, dev1.id).length, 2);
    assert.equal(reloaded.listDevices(hostA, dev1.id).find((d) => d.id === dev1.id)?.name, '我的 iPhone 16');

    assert.equal(reloaded.revokeDevice(dev2.id, hostA), true);
    assert.equal(reloaded.verifyDeviceToken(tok2, hostA), null, 'Revoked device must fail immediately');
    assert.equal(reloaded.verifyDeviceToken(tok1, hostA)?.id, dev1.id);

    // 4. Single-use QR token & 6-digit pair code cannot be reused by a second caller
    const ticket = reloaded.issuePairingTicket('客廳筆電');
    assert.match(ticket.short_code, /^\d{3}-\d{3}$/);
    const firstConsume = reloaded.consumeQrPairToken(ticket.qr_token);
    assert.equal(firstConsume?.ok, true);
    assert.equal(firstConsume?.label, '客廳筆電');
    assert.equal(reloaded.consumeQrPairToken(ticket.qr_token), null, 'QR token must be single-use');
    assert.equal(reloaded.consumeShortPairCode(ticket.short_code), null, 'Short code from same ticket must also be spent');

    const ticket2 = reloaded.issuePairingTicket();
    assert.equal(reloaded.consumeShortPairCode(ticket2.short_code.replace('-', ''))?.ok, true);
    assert.equal(reloaded.consumeShortPairCode(ticket2.short_code), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runtime paths separate read-only Program Files app root from writable %APPDATA% or Portable ./data and enumerate Windows drives', async () => {
  const { resolveRuntimePaths, listWindowsDrives } = await import('./runtimePaths');

  // 1. Windows installed mode (packaged under C:\Program Files\FapTool\app) -> %APPDATA%\FapTool
  const winInstalled = resolveRuntimePaths({
    appRoot: '/opt/FapTool/app',
    platform: 'win32',
    env: { FAPTOOL_PACKAGED: '1', APPDATA: '/Users/Alice/AppData/Roaming' },
    existsSync: (p) => p.endsWith('FapTool.exe') || p.endsWith('web_ui'),
  });
  assert.equal(winInstalled.mode, 'windows_installed');
  assert.equal(winInstalled.installRoot, path.resolve('/opt/FapTool'));
  assert.equal(winInstalled.dataDir, path.join('/Users/Alice/AppData/Roaming', 'FapTool'));
  assert.equal(winInstalled.configPath, path.join('/Users/Alice/AppData/Roaming', 'FapTool', 'config.json'));

  // 2. Portable mode (portable.flag present) -> <installRoot>/data
  const winPortable = resolveRuntimePaths({
    appRoot: '/opt/FapToolPortable/app',
    platform: 'win32',
    env: { FAPTOOL_PACKAGED: '1', APPDATA: '/Users/Alice/AppData/Roaming' },
    existsSync: (p) => p.endsWith('portable.flag') || p.endsWith('web_ui'),
  });
  assert.equal(winPortable.mode, 'portable');
  assert.equal(winPortable.dataDir, path.resolve('/opt/FapToolPortable', 'data'));

  // 3. Explicit FAPTOOL_DATA_DIR override
  const overridden = resolveRuntimePaths({
    appRoot: '/opt/FapTool',
    env: { FAPTOOL_DATA_DIR: '/tmp/custom-faptool-data' },
    existsSync: () => false,
  });
  assert.equal(overridden.mode, 'env_override');
  assert.equal(overridden.dataDir, path.resolve('/tmp/custom-faptool-data'));

  // 4. Windows drive root enumeration
  const drives = listWindowsDrives('win32', (p) => p === 'C:\\' || p === 'D:\\' || p === 'E:\\');
  assert.deepEqual(drives, ['C:\\', 'D:\\', 'E:\\']);
  assert.deepEqual(listWindowsDrives('linux', () => true), []);
});

test('one-click HTTPS tunnel manager strictly validates trycloudflare URLs, loopback args, and bundled binary lookup', async () => {
  const {
    buildCloudflaredArgs,
    extractQuickTunnelUrl,
    findCloudflaredBinary,
    TunnelManager,
  } = await import('./tunnelManager');

  // Hardcoded loopback-only args with IPv4-first HTTP/2 + QUIC + auto fallback strategies
  assert.deepEqual(buildCloudflaredArgs(3000), [
    'tunnel',
    '--url',
    'http://127.0.0.1:3000',
    '--no-autoupdate',
    '--edge-ip-version',
    '4',
    '--protocol',
    'http2',
  ]);
  assert.deepEqual(buildCloudflaredArgs(3000, 'quic-v4'), [
    'tunnel',
    '--url',
    'http://127.0.0.1:3000',
    '--no-autoupdate',
    '--edge-ip-version',
    '4',
    '--protocol',
    'quic',
  ]);
  assert.deepEqual(buildCloudflaredArgs(3000, 'auto'), [
    'tunnel',
    '--url',
    'http://127.0.0.1:3000',
    '--no-autoupdate',
  ]);
  assert.throws(() => buildCloudflaredArgs(0));
  assert.throws(() => buildCloudflaredArgs(99999));

  // Strict HTTPS trycloudflare.com URL extraction
  assert.equal(
    extractQuickTunnelUrl('INF |  https://warm-cherry-night-42.trycloudflare.com  |'),
    'https://warm-cherry-night-42.trycloudflare.com',
  );
  assert.equal(extractQuickTunnelUrl('http://warm-cherry-night-42.trycloudflare.com'), null);
  assert.equal(extractQuickTunnelUrl('https://evil.example.com/trycloudflare.com'), null);

  // Bundled Windows bin/cloudflared.exe lookup priority
  const pkgRoot = path.resolve('/pkg/FapTool');
  const found = findCloudflaredBinary({
    installRoot: pkgRoot,
    appRoot: path.join(pkgRoot, 'app'),
    dataDir: path.join(pkgRoot, 'data'),
    platform: 'win32',
    env: {},
    existsSync: (p) => p === path.join(pkgRoot, 'bin', 'cloudflared.exe'),
  });
  assert.equal(found, path.join(pkgRoot, 'bin', 'cloudflared.exe'));

  // Missing binary reports clean status & rejects start cleanly when autoDownload is disabled
  const mgr = new TunnelManager({
    installRoot: '/nonexistent/faptool',
    appRoot: '/nonexistent/faptool/app',
    dataDir: '/nonexistent/faptool/data',
    platform: 'win32',
    env: { PATH: '' },
    existsSync: () => false,
  });
  const st = mgr.getStatus();
  assert.equal(st.running, false);
  assert.equal(st.binary_found, false);
  assert.ok(st.install_hint.includes('Cloudflare.cloudflared'));
  await assert.rejects(() => mgr.start(3000, { autoDownload: false }), /尚未偵測到 cloudflared/);
});

test('private dual-track updater validates repo/URLs, picks Track 1 vs Track 2, enforces SHA-256 + Zip-Slip + data protection, and applies cleanly', async () => {
  const JSZip = (await import('jszip')).default;
  const {
    validateGithubRepo,
    maskSecretToken,
    compareSemver,
    selectUpdateTrack,
    computeSha256Hex,
    verifySha256,
    isAllowedDownloadUrl,
    safeExtractZipToDir,
    atomicSwapAppDirectory,
    PrivateUpdater,
  } = await import('./updater');

  // 1. Repo validation & token masking
  assert.equal(validateGithubRepo('alice/faptool-private'), 'alice/faptool-private');
  assert.equal(validateGithubRepo('https://github.com/alice/faptool-private.git'), 'alice/faptool-private');
  assert.throws(() => validateGithubRepo('https://evil.example.com/a/b'));
  assert.throws(() => validateGithubRepo('../etc/passwd'));
  assert.equal(maskSecretToken('github_pat_1234567890abcdef'), 'github••••••cdef');

  // 2. Semver & Dual-Track selection
  assert.ok(compareSemver('2.5.1', '2.5.0') > 0);
  assert.ok(compareSemver('2.5.0', '2.5.0') === 0);
  assert.ok(compareSemver('2.4.9', '2.5.0') < 0);

  const manifestSameRuntime = {
    version: '2.5.1',
    runtime_version: '1',
    core: { asset_name: 'faptool-core-v2.5.1.zip', sha256: 'a'.repeat(64), size: 2048 },
    full: { asset_name: 'FapTool-v2.5.1-win-x64-portable.zip', sha256: 'b'.repeat(64), size: 40000000 },
  };
  assert.equal(selectUpdateTrack({ version: '2.5.0', runtime_version: '1' }, manifestSameRuntime).track, 'core');
  assert.equal(selectUpdateTrack({ version: '2.5.1', runtime_version: '1' }, manifestSameRuntime).track, 'none');
  assert.equal(
    selectUpdateTrack(
      { version: '2.5.0', runtime_version: '1' },
      { ...manifestSameRuntime, runtime_version: '2' },
    ).track,
    'full',
  );

  // 3. Download redirect allowlist
  assert.equal(isAllowedDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset/foo'), true);
  assert.equal(isAllowedDownloadUrl('https://api.github.com/repos/a/b/releases/assets/1'), true);
  assert.equal(isAllowedDownloadUrl('http://objects.githubusercontent.com/insecure'), false);
  assert.equal(isAllowedDownloadUrl('https://evil-githubusercontent.com/payload.zip'), false);

  // 4. Zip-Slip and protected user data rejection
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-upd-'));
  try {
    const evilZip = new JSZip();
    evilZip.file('xxxxxxxxxxxx', 'bad');
    const rawEvilBuf = await evilZip.generateAsync({ type: 'nodebuffer' });
    // Replace the 12-byte placeholder entry name directly in local + central ZIP headers with '../pwned.txt'
    const evilBuf = Buffer.from(rawEvilBuf.toString('latin1').replaceAll('xxxxxxxxxxxx', '../pwned.txt'), 'latin1');
    await assert.rejects(() => safeExtractZipToDir(evilBuf, path.join(tmpRoot, 'out1')), /不安全路徑/);

    const dataZip = new JSZip();
    dataZip.file('data/config.json', '{"hacked":true}');
    const dataBuf = await dataZip.generateAsync({ type: 'nodebuffer' });
    await assert.rejects(() => safeExtractZipToDir(dataBuf, path.join(tmpRoot, 'out2')), /受保護的個人資料路徑/);

    // 5. SHA-256 verification + atomic swap + end-to-end PrivateUpdater (Track 1 Core & Track 2 Full)
    const installRoot = path.join(tmpRoot, 'portable');
    const appDir = path.join(installRoot, 'app');
    const dataDir = path.join(installRoot, 'data');
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'server.cjs'), '// v2.5.0');
    fs.writeFileSync(path.join(appDir, 'version.json'), JSON.stringify({ version: '2.5.0', runtime_version: '1' }));
    fs.writeFileSync(path.join(dataDir, 'config.json'), '{"secret":"keep-me"}');
    fs.writeFileSync(path.join(installRoot, 'portable.flag'), 'portable');

    // Build a valid Track 1 Core ZIP
    const coreZip = new JSZip();
    coreZip.file('app/server.cjs', '// v2.5.1');
    coreZip.file('app/version.json', JSON.stringify({ version: '2.5.1', runtime_version: '1' }));
    const coreBuf = await coreZip.generateAsync({ type: 'nodebuffer' });
    const coreSha = computeSha256Hex(coreBuf);
    assert.equal(verifySha256(coreBuf, coreSha), true);
    assert.equal(verifySha256(coreBuf, '0'.repeat(64)), false);

    // Build a valid Track 2 Full Portable ZIP
    const fullZip = new JSZip();
    fullZip.file('FapTool.exe', 'EXE_V260');
    fullZip.file('app/server.cjs', '// v2.6.0');
    fullZip.file('app/version.json', JSON.stringify({ version: '2.6.0', runtime_version: '2' }));
    const fullBuf = await fullZip.generateAsync({ type: 'nodebuffer' });
    const fullSha = computeSha256Hex(fullBuf);

    let activeManifest = {
      version: '2.5.1',
      runtime_version: '1',
      notes: '修復翻譯細節',
      core: { asset_name: 'faptool-core-v2.5.1.zip', sha256: coreSha, size: coreBuf.length },
      full: { asset_name: 'FapTool-v2.6.0-win-x64-portable.zip', sha256: fullSha, size: fullBuf.length },
    };

    const cdnAuthSeen: Array<string | null> = [];
    const mockFetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers || {}) as Record<string, string>;
      if (url.endsWith('/releases/latest')) {
        assert.equal(headers.Authorization, 'Bearer github_pat_private_test_token');
        return new Response(
          JSON.stringify({
            tag_name: `v${activeManifest.version}`,
            body: activeManifest.notes,
            assets: [
              { id: 100, name: 'update-manifest.json', size: 300, url: '' },
              { id: 101, name: 'faptool-core-v2.5.1.zip', size: coreBuf.length, url: '' },
              { id: 102, name: 'FapTool-v2.6.0-win-x64-portable.zip', size: fullBuf.length, url: '' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/releases/assets/100')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/private/manifest.json' },
        });
      }
      if (url.endsWith('/releases/assets/101')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/private/core.zip' },
        });
      }
      if (url.endsWith('/releases/assets/102')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/private/full.zip' },
        });
      }
      if (url.startsWith('https://objects.githubusercontent.com/')) {
        // Bearer token MUST NEVER be leaked to CDN redirect!
        cdnAuthSeen.push(headers.Authorization || null);
        if (url.endsWith('manifest.json')) {
          return new Response(JSON.stringify(activeManifest), { status: 200 });
        }
        if (url.endsWith('core.zip')) {
          return new Response(new Uint8Array(coreBuf), { status: 200 });
        }
        if (url.endsWith('full.zip')) {
          return new Response(new Uint8Array(fullBuf), { status: 200 });
        }
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    const cfgStore = {
      update_repo: 'alice/faptool-private',
      update_token: 'github_pat_private_test_token',
      update_auto_check: true,
      update_dismissed_version: '',
    };

    const updater = new PrivateUpdater({
      appRoot: appDir,
      installRoot,
      isPackagedPortable: true,
      getConfig: () => cfgStore,
      saveConfigPatch: (p) => Object.assign(cfgStore, p),
      fetchFn: mockFetch,
    });

    // Step A: Check only (MUST NOT mutate disk!)
    const checkCore = await updater.checkForUpdate({ manual: true });
    assert.equal(checkCore.update_available, true);
    assert.equal(checkCore.track, 'core');
    assert.equal(fs.readFileSync(path.join(appDir, 'server.cjs'), 'utf8'), '// v2.5.0');

    // Step B: User confirms -> Track 1 Core apply swaps app/ atomically and preserves ./data
    const appliedCore = await updater.applyCheckedUpdate();
    assert.equal(appliedCore.ok, true);
    assert.equal(appliedCore.track, 'core');
    assert.equal(appliedCore.restart_code, 42);
    assert.equal(fs.readFileSync(path.join(appDir, 'server.cjs'), 'utf8'), '// v2.5.1');
    assert.equal(fs.readFileSync(path.join(installRoot, 'app.bak', 'server.cjs'), 'utf8'), '// v2.5.0');
    assert.equal(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'), '{"secret":"keep-me"}');

    // Step C: Runtime bump -> Track 2 Full Portable stages into .update_full_stage & returns code 43
    activeManifest = {
      ...activeManifest,
      version: '2.6.0',
      runtime_version: '2',
      notes: '升級 Node.js 與 FapTool.exe',
    };
    const checkFull = await updater.checkForUpdate({ manual: true });
    assert.equal(checkFull.track, 'full');
    const appliedFull = await updater.applyCheckedUpdate();
    assert.equal(appliedFull.ok, true);
    assert.equal(appliedFull.track, 'full');
    assert.equal(appliedFull.restart_code, 43);
    assert.equal(fs.existsSync(path.join(installRoot, '.update_full_stage', 'FapTool.exe')), true);
    assert.equal(fs.existsSync(path.join(installRoot, '.update_full_pending.json')), true);
    assert.equal(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'), '{"secret":"keep-me"}');

    // Confirm CDN NEVER received Bearer token
    assert.ok(cdnAuthSeen.length >= 4);
    assert.equal(cdnAuthSeen.every((h) => h === null), true);

    // Direct atomicSwapAppDirectory rejects invalid stage missing server.cjs
    const badStage = path.join(tmpRoot, 'bad-stage');
    fs.mkdirSync(badStage, { recursive: true });
    assert.throws(() => atomicSwapAppDirectory(installRoot, badStage), /缺少 app\/server\.cjs/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('multi-style prompt presets: mild R18 fidelity, legacy config migration, custom style persistence, and automatic JSON contract protection', () => {
  // 1. Built-in presets include Default (exact original R18 prompt) and Mild R18
  const builtins = createBuiltinPromptStyles();
  assert.equal(builtins.length, 2);
  assert.equal(builtins[0].id, DEFAULT_STYLE_ID);
  assert.equal(builtins[0].system_prompt, R18_SYSTEM_PROMPT);
  assert.equal(builtins[0].polish_prompt, TWO_PASS_POLISH_PROMPT);
  assert.equal(builtins[0].single_polish_prompt, SINGLE_POLISH_PROMPT);

  assert.equal(builtins[1].id, MILD_R18_STYLE_ID);
  assert.equal(builtins[1].system_prompt, MILD_R18_SYSTEM_PROMPT);
  assert.equal(builtins[1].polish_prompt, MILD_R18_TWO_PASS_POLISH_PROMPT);
  assert.equal(builtins[1].single_polish_prompt, MILD_R18_SINGLE_POLISH_PROMPT);

  // Mild R18 must still faithfully translate R18 anatomy/acts while avoiding hardcore profanity/slurs
  assert.ok(MILD_R18_SYSTEM_PROMPT.includes('肉棒'));
  assert.ok(MILD_R18_SYSTEM_PROMPT.includes('小穴'));
  assert.ok(MILD_R18_SYSTEM_PROMPT.includes('精液'));
  assert.ok(MILD_R18_SYSTEM_PROMPT.includes('高潮'));
  assert.ok(MILD_R18_SYSTEM_PROMPT.includes('嚴禁刪減、審查或迴避'));
  assert.ok(MILD_R18_SYSTEM_PROMPT.includes('避免使用三字經髒話'));
  assert.ok(MILD_R18_SYSTEM_PROMPT.includes('{target_lang}'));
  assert.ok(MILD_R18_SYSTEM_PROMPT.includes('{glossary_block}'));

  // 2. Minimalist custom style without technical tags or JSON schema gets auto-protected
  const minimalCustom = {
    id: 'custom_elegant',
    name: '古風雅譯',
    subtitle: '文雅古韻 × 完整成人情節',
    description: '採用古典雅致詞彙，保留所有親密描寫但語氣典雅。',
    builtin: false,
    system_prompt: '請用典雅古風的繁體中文翻譯所有對話與成人情節，語氣細膩溫柔。',
    polish_prompt: '',
  };
  const composedCustom = composeStylePrompts(minimalCustom);
  assert.equal(composedCustom.styleId, 'custom_elegant');
  assert.equal(composedCustom.styleName, '古風雅譯');
  assert.ok(composedCustom.systemPromptTemplate.includes('{target_lang}'));
  assert.ok(composedCustom.systemPromptTemplate.includes('{glossary_block}'));
  assert.ok(composedCustom.systemPromptTemplate.includes('__TAG_0__'));
  assert.ok(composedCustom.systemPromptTemplate.includes('"items"'));
  // Pass 2 & Single Polish MUST align with the custom style instead of reverting to hardcore polish
  assert.ok(composedCustom.polishPromptTemplate.includes('古風雅譯'));
  assert.ok(composedCustom.polishPromptTemplate.includes('典雅古風'));
  assert.equal(composedCustom.polishPromptTemplate.includes('極致粗鄙重口'), false);
  assert.ok(composedCustom.singlePolishPromptTemplate.includes('古風雅譯'));
  assert.equal(composedCustom.singlePolishPromptTemplate.includes('極致粗鄙重口'), false);

  // 3. Legacy config migration & style switching persistence on disk
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-styles-'));
  try {
    const cfgPath = path.join(tmpDir, 'config.json');
    const legacyPrompt = '使用者舊版自訂提示詞：請使用甜美自然繁體中文翻譯 {target_lang} {glossary_block}';
    fs.writeFileSync(cfgPath, JSON.stringify({ model: 'gemini-3.8-flash', r18_prompt: legacyPrompt }), 'utf8');

    const migrated = loadConfig(cfgPath);
    assert.equal(migrated.active_style_id, DEFAULT_STYLE_ID);
    assert.equal(migrated.prompt_styles.length, 2);
    assert.equal(migrated.prompt_styles[0].system_prompt, legacyPrompt);
    assert.equal(migrated.r18_prompt, legacyPrompt);

    // Switch to Mild R18 & add custom style
    const withCustom = normalizePromptStyles([...migrated.prompt_styles, minimalCustom]);
    saveConfig(cfgPath, {
      prompt_styles: withCustom,
      active_style_id: MILD_R18_STYLE_ID,
    });
    const afterMild = loadConfig(cfgPath);
    assert.equal(afterMild.active_style_id, MILD_R18_STYLE_ID);
    assert.equal(afterMild.r18_prompt, MILD_R18_SYSTEM_PROMPT);
    assert.equal(afterMild.prompt_styles.length, 3);

    // Switch to custom style
    saveConfig(cfgPath, { active_style_id: 'custom_elegant' });
    const afterCustom = loadConfig(cfgPath);
    assert.equal(afterCustom.active_style_id, 'custom_elegant');
    assert.equal(afterCustom.r18_prompt, minimalCustom.system_prompt);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('switching translation styles takes effect end-to-end across Pass 1, Pass 2 polish, R18 preview, and single-sentence AI polish', async () => {
  const capturedSystemPrompts: string[] = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}') as {
        messages?: Array<{ role: string; content: string }>;
      };
      const sysMsg = parsed.messages?.find((m) => m.role === 'system')?.content || '';
      const userMsg = parsed.messages?.find((m) => m.role === 'user')?.content || '';
      capturedSystemPrompts.push(sysMsg);

      let content = '自然流暢的繁體中文潤色譯文♥';
      const trimmedUser = userMsg.trim();
      if (trimmedUser.startsWith('[') || trimmedUser.startsWith('{')) {
        const parsedPayload = JSON.parse(trimmedUser) as
          | Array<{ id: number; text: string }>
          | { items?: Array<{ id: number; text: string }> };
        const arr = Array.isArray(parsedPayload)
          ? parsedPayload
          : Array.isArray(parsedPayload.items)
            ? parsedPayload.items
            : [];
        content = JSON.stringify({
          items: arr.map((it) => ({
            id: it.id,
            text: `這是一句完整通過驗證的繁體中文成人劇情譯文編號${it.id}♥`,
          })),
        });
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content } }],
        }),
      );
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const apiBase = `http://127.0.0.1:${addr.port}/v1`;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-style-e2e-'));
  try {
    const sampleEntries = [
      {
        text: 'あっ♥ おちんちんが奥まで当たって、すごく気持ちいいのっ……！もう我慢できないよぉ♥',
        file: 'Map001.json',
        category: 'dialogue' as const,
        context: 'event',
      },
    ];

    const customStyle = {
      id: 'custom_soft_poetic',
      name: '溫柔詩意風',
      subtitle: '自訂溫柔語氣',
      description: '溫柔細膩、完整翻譯親密場景。',
      builtin: false,
      system_prompt: 'MARKER_CUSTOM_POETIC_STYLE：請用溫柔細膩的繁體中文完整翻譯親密場景。',
      polish_prompt: '',
    };
    const allStyles = [...createBuiltinPromptStyles(), customStyle];

    const makeCfg = (styleId: string): TranslatorConfig => {
      const active = resolveActivePromptStyle(allStyles, styleId);
      const composed = composeStylePrompts(active);
      return {
        apiBase,
        apiKeys: ['AIzaSyTestRealLengthKey1234567890'],
        model: 'gemini-3.8-flash',
        reasoningEffort: 'none',
        targetLang: '繁體中文',
        batchSize: 10,
        concurrency: 1,
        maxRetries: 1,
        timeoutSec: 15,
        temperature: 0.3,
        glossary: {},
        uiPromptTemplate: UI_SYSTEM_PROMPT,
        r18PromptTemplate: composed.systemPromptTemplate,
        polishPromptTemplate: composed.polishPromptTemplate,
        singlePolishPromptTemplate: composed.singlePolishPromptTemplate,
        styleId: composed.styleId,
        styleName: composed.styleName,
        twoPass: true,
        polishModel: 'gemini-4-hydrogen',
        polishReasoningEffort: 'none',
      };
    };

    // Case A: Default Style -> Pass 1 & Pass 2 both receive Default hardcore prompts
    capturedSystemPrompts.length = 0;
    const cacheA = new TranslationCache(path.join(tmpDir, 'cache_default.json'));
    await translateEntries(sampleEntries, makeCfg(DEFAULT_STYLE_ID), cacheA);
    assert.equal(capturedSystemPrompts.length, 2, 'Expected Pass 1 + Pass 2 requests for Default style');
    assert.ok(capturedSystemPrompts[0].includes('<r18_hardcore_rules>'));
    assert.ok(capturedSystemPrompts[1].includes('極致粗鄙重口'));

    // Case B: Switch to Mild R18 Style -> Pass 1, Pass 2, R18 Preview, and Single Polish ALL use Mild R18
    capturedSystemPrompts.length = 0;
    const mildCfg = makeCfg(MILD_R18_STYLE_ID);
    const cacheB = new TranslationCache(path.join(tmpDir, 'cache_mild.json'));
    await translateEntries(sampleEntries, mildCfg, cacheB);
    assert.equal(capturedSystemPrompts.length, 2, 'Expected Pass 1 + Pass 2 requests for Mild style');
    assert.ok(capturedSystemPrompts[0].includes('<r18_mild_rules>'));
    assert.ok(capturedSystemPrompts[0].includes('輕量柔情 R18'));
    assert.ok(capturedSystemPrompts[1].includes('輕量柔情風格'));
    assert.equal(capturedSystemPrompts[1].includes('極致粗鄙重口'), false);

    // Single Polish under Mild R18
    capturedSystemPrompts.length = 0;
    await polishSingleWithAi(sampleEntries[0].text, '初譯句子♥', mildCfg);
    assert.equal(capturedSystemPrompts.length, 1);
    assert.ok(capturedSystemPrompts[0].includes('輕量柔情風格'));
    assert.equal(capturedSystemPrompts[0].includes('極致粗鄙重口'), false);

    // Case C: Switch to Custom Style -> Pass 1, Pass 2, and Preview ALL carry the custom style & valid JSON contract
    capturedSystemPrompts.length = 0;
    const customCfg = makeCfg('custom_soft_poetic');
    const previewRes = await previewR18Samples(sampleEntries, customCfg, 1);
    assert.equal(previewRes.length, 1);
    assert.equal(capturedSystemPrompts.length, 2, 'Expected Pass 1 + Pass 2 in previewR18Samples');
    assert.ok(capturedSystemPrompts[0].includes('MARKER_CUSTOM_POETIC_STYLE'));
    assert.ok(capturedSystemPrompts[0].includes('"items"'));
    assert.ok(capturedSystemPrompts[1].includes('溫柔詩意風'));
    assert.ok(capturedSystemPrompts[1].includes('MARKER_CUSTOM_POETIC_STYLE'));
    assert.equal(capturedSystemPrompts[1].includes('極致粗鄙重口'), false);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v3.0.19 release readiness: version alignment, concise 5-chapter Usage Guide, README, and GitHub Release + Actions run cleanup', async () => {
  const { APP_VERSION, RUNTIME_VERSION } = await import('./updater');
  const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
  assert.equal(pkg.version, '3.0.19');
  assert.equal(APP_VERSION, '3.0.19');
  assert.equal(RUNTIME_VERSION, '2');

  const readme = fs.readFileSync(path.resolve(process.cwd(), 'README.md'), 'utf8');
  assert.match(readme, /^\s*-\s+.*v3\.0\.19/m, 'README.md must include a v3.0.19 bullet for automatic Release Notes extraction');
  assert.ok(readme.includes('FapTool-v3.0.19-win-x64-portable.zip'));

  const webUi = readModularWebUi();
  const html = webUi.combined;
  assert.ok(html.includes('id="btn-topbar-guide"'));
  assert.ok(html.includes('btn-guide'));
  assert.ok(html.includes('openUsageGuideModal'));
  assert.ok(html.includes('1. 快速上手'));
  assert.ok(html.includes('2. 翻譯、潤色與校對'));
  assert.ok(html.includes('3. 外掛、字型與小說 PDF'));
  assert.ok(html.includes('4. 手機與遠端遊玩'));
  assert.ok(html.includes('5. 更新與排錯'));

  const workflow = fs
    .readFileSync(path.resolve(process.cwd(), '.github', 'workflows', 'build-windows.yml'), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.ok(workflow.includes('workflow_dispatch:'));
  assert.ok(workflow.includes("tags:\n      - 'v*'"));
  assert.ok(workflow.includes('contents: write'));
  assert.ok(workflow.includes('softprops/action-gh-release@v2'));
  assert.ok(workflow.includes('release/FapTool-v*-win-x64-portable.zip'));
  assert.ok(workflow.includes('release/faptool-core-v*.zip'));
  assert.ok(workflow.includes('release/update-manifest.json'));
  assert.ok(workflow.includes('release/SHA256SUMS.txt'));
  assert.ok(workflow.includes('RELEASE_NOTES_INPUT'));
  assert.ok(workflow.includes('actions: write'));
  assert.ok(workflow.includes('Prune Previous GitHub Releases, Tags, Artifacts & Old Actions Runs'));
  assert.ok(workflow.includes('Free GitHub Actions Artifact & Cache Storage Quota'));
  assert.equal(workflow.includes('actions/upload-artifact'), false);
  assert.ok(workflow.includes('github.rest.actions.deleteArtifact'));
  assert.ok(workflow.includes('github.rest.actions.listWorkflowRunsForRepo'));
  assert.ok(workflow.includes('github.rest.actions.deleteWorkflowRun'));
  assert.ok(workflow.includes('github.rest.repos.deleteRelease'));
  assert.ok(workflow.includes('github.rest.git.deleteRef'));

  // Old redundant CI workflow must be removed
  assert.equal(
    fs.existsSync(path.resolve(process.cwd(), '.github', 'workflows', 'ci.yml')),
    false,
    'Redundant .github/workflows/ci.yml should be removed',
  );

  const cleanupWorkflow = fs
    .readFileSync(path.resolve(process.cwd(), '.github', 'workflows', 'cleanup-old-releases.yml'), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.ok(cleanupWorkflow.includes('workflow_dispatch:'));
  assert.ok(cleanupWorkflow.includes('keep_count:'));
  assert.ok(cleanupWorkflow.includes('delete_old_runs:'));
  assert.ok(cleanupWorkflow.includes('dry_run:'));
  assert.ok(cleanupWorkflow.includes('contents: write'));
  assert.ok(cleanupWorkflow.includes('actions: write'));
  assert.ok(cleanupWorkflow.includes('github.rest.repos.deleteRelease'));
  assert.ok(cleanupWorkflow.includes('github.rest.git.deleteRef'));
  assert.ok(cleanupWorkflow.includes('github.rest.actions.listWorkflowRunsForRepo'));
  assert.ok(cleanupWorkflow.includes('github.rest.actions.deleteWorkflowRun'));
});

test('DeepSeek fallback model rescues failed main translations and hands off to Pass 2 Polish Model cleanly', async () => {
  // 1. Key parsing, endpoint detection, and role catalog checks
  assert.deepEqual(parseFallbackApiKeys('sk-ds-key1, sk-ds-key2\nsk-ds-key3'), [
    'sk-ds-key1',
    'sk-ds-key2',
    'sk-ds-key3',
  ]);
  assert.deepEqual(parseFallbackApiKeys('YOUR_DEEPSEEK_API_KEY'), []);
  assert.equal(isDeepSeekEndpoint('https://api.deepseek.com', 'deepseek-chat'), true);
  assert.equal(isDeepSeekEndpoint('https://custom.proxy.local/v1', 'deepseek-reasoner'), true);
  assert.equal(
    isDeepSeekEndpoint('https://generativelanguage.googleapis.com/v1beta/openai/', 'gemini-3.8-flash'),
    false,
  );

  const catalogs = buildRoleModelCatalogs([]);
  assert.equal(catalogs.fallback.default_model, 'deepseek-chat');
  assert.ok(catalogs.fallback.recommended.some((m) => m.model_id === 'deepseek-chat'));
  assert.ok(catalogs.fallback.recommended.some((m) => m.model_id === 'deepseek-reasoner'));
  assert.equal(DEFAULT_CONFIG.fallback_api_base, 'https://api.deepseek.com');
  assert.equal(DEFAULT_CONFIG.fallback_model, 'deepseek-chat');

  // 2. Mock Main/Polish Server (Pass 1 main model fails with 500; Pass 2 polish model succeeds)
  const mainPayloads: Array<Record<string, unknown>> = [];
  const mainServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}') as Record<string, unknown>;
      mainPayloads.push(parsed);
      const model = String(parsed.model || '');
      if (model === 'gemini-3.8-flash') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Main model simulated safety/server failure' } }));
        return;
      }
      // Pass 2 Polish Model receives DeepSeek's draft and polishes it
      const messages = (parsed.messages || []) as Array<{ role: string; content: string }>;
      const userMsg = (messages.find((m) => m.role === 'user')?.content || '').trim();
      let content = '【潤色精修】這是深求備援模型完整翻譯好的繁體中文句子♥';
      if (userMsg.startsWith('[') || userMsg.startsWith('{')) {
        const parsedPayload = JSON.parse(userMsg) as
          | Array<{ id: number; text: string }>
          | { items?: Array<{ id: number; text: string }> };
        const arr = Array.isArray(parsedPayload)
          ? parsedPayload
          : Array.isArray(parsedPayload.items)
            ? parsedPayload.items
            : [];
        content = JSON.stringify({
          items: arr.map((it) => ({
            id: it.id,
            text: `【潤色精修】${it.text}`,
          })),
        });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content } }],
        }),
      );
    });
  });

  // 3. Mock DeepSeek Fallback Server
  const deepseekPayloads: Array<Record<string, unknown>> = [];
  const deepseekServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}') as Record<string, unknown>;
      deepseekPayloads.push(parsed);
      const messages = (parsed.messages || []) as Array<{ role: string; content: string }>;
      const userMsg = (messages.find((m) => m.role === 'user')?.content || '').trim();
      let content = '這是深求備援模型完整翻譯好的繁體中文句子編號0♥';
      if (userMsg.startsWith('[') || userMsg.startsWith('{')) {
        const parsedPayload = JSON.parse(userMsg) as
          | Array<{ id: number; text: string }>
          | { items?: Array<{ id: number; text: string }> };
        const arr = Array.isArray(parsedPayload)
          ? parsedPayload
          : Array.isArray(parsedPayload.items)
            ? parsedPayload.items
            : [];
        content = JSON.stringify({
          items: arr.map((it) => ({
            id: it.id,
            text: `這是深求備援模型完整翻譯好的繁體中文句子編號${it.id}♥`,
          })),
        });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content } }],
        }),
      );
    });
  });

  await Promise.all([
    new Promise<void>((resolve) => mainServer.listen(0, '127.0.0.1', () => resolve())),
    new Promise<void>((resolve) => deepseekServer.listen(0, '127.0.0.1', () => resolve())),
  ]);
  const mainAddr = mainServer.address();
  const dsAddr = deepseekServer.address();
  assert.ok(mainAddr && typeof mainAddr === 'object');
  assert.ok(dsAddr && typeof dsAddr === 'object');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-ds-fallback-'));
  try {
    const entries = [
      {
        text: 'あっ♥ おちんちんが奥まで当たって、すごく気持ちいいのっ……！もう我慢できないよぉ♥',
        file: 'Map001.json',
        category: 'r18' as const,
        context: 'event',
      },
    ];

    const cfg: TranslatorConfig = {
      apiBase: `http://127.0.0.1:${mainAddr.port}/v1`,
      apiKeys: ['AIzaSyMainKeySimulated1234567890'],
      model: 'gemini-3.8-flash',
      reasoningEffort: 'low',
      targetLang: '繁體中文',
      batchSize: 10,
      concurrency: 1,
      maxRetries: 1,
      timeoutSec: 15,
      temperature: 0.3,
      glossary: {},
      twoPass: true,
      polishModel: 'gemini-4-hydrogen',
      polishReasoningEffort: 'low',
      fallbackApiBase: `http://127.0.0.1:${dsAddr.port}`,
      fallbackApiKeys: ['sk-deepseek-test-key-1234567890'],
      fallbackModel: 'deepseek-chat',
    };

    const cache = new TranslationCache(path.join(tmpDir, 'cache_ds.json'));
    const results = await translateEntries(entries, cfg, cache);

    assert.equal(cache.countFailed('繁體中文'), 0);
    assert.equal(results[entries[0].text], '【潤色精修】這是深求備援模型完整翻譯好的繁體中文句子編號0♥');

    // DeepSeek request MUST omit reasoning_effort and keep temperature for deepseek-chat
    assert.ok(deepseekPayloads.length >= 1);
    assert.equal(deepseekPayloads[0].model, 'deepseek-chat');
    assert.equal('reasoning_effort' in deepseekPayloads[0], false);
    assert.equal(deepseekPayloads[0].temperature, 0.3);

    // Pass 2 Polish Model MUST have received DeepSeek's draft and polished it!
    const polishReq = mainPayloads.find((p) => p.model === 'gemini-4-hydrogen');
    assert.ok(polishReq, 'Expected Pass 2 polish request after DeepSeek fallback');
    const finalText = cache.get(entries[0].text, '繁體中文');
    assert.equal(finalText, '【潤色精修】這是深求備援模型完整翻譯好的繁體中文句子編號0♥');

    // Cache provenance records deepseek-chat + polish model
    const rawCache = JSON.parse(fs.readFileSync(path.join(tmpDir, 'cache_ds.json'), 'utf8'));
    const firstEntry = Object.values(rawCache)[0] as { model: string };
    assert.equal(firstEntry.model, 'deepseek-chat+gemini-4-hydrogen');

    // 4. Verify deepseek-reasoner omits BOTH temperature and reasoning_effort + works in previewR18Samples
    deepseekPayloads.length = 0;
    const reasonerCfg: TranslatorConfig = { ...cfg, fallbackModel: 'deepseek-reasoner' };
    const previews = await previewR18Samples(entries, reasonerCfg, 1);
    assert.equal(previews.length, 1);
    assert.equal(previews[0].translated, '【潤色精修】這是深求備援模型完整翻譯好的繁體中文句子編號0♥');
    assert.ok(deepseekPayloads.length >= 1);
    assert.equal(deepseekPayloads[0].model, 'deepseek-reasoner');
    assert.equal('temperature' in deepseekPayloads[0], false);
    assert.equal('reasoning_effort' in deepseekPayloads[0], false);
  } finally {
    mainServer.close();
    deepseekServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('protocol-aware session cookies, strict direct-localhost detection, and /unlock return buttons prevent PC lockout', () => {
  // 1. Protocol-aware cookies: plain HTTP localhost omits Secure/Partitioned; HTTPS keeps Secure; SameSite=None; Partitioned
  const capturedCookies: string[] = [];
  const mockRes = {
    setHeader(_name: string, val: string) {
      capturedCookies.push(val);
    },
  } as unknown as import('express').Response;

  const httpLocalReq = {
    secure: false,
    headers: { host: '127.0.0.1:3000' },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as import('express').Request;

  const httpsTunnelReq = {
    secure: false,
    headers: {
      host: 'warm-demo.trycloudflare.com',
      'x-forwarded-proto': 'https',
      'cf-connecting-ip': '203.0.113.42',
    },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as import('express').Request;

  const httpsCrossSiteIframeReq = {
    secure: false,
    headers: {
      host: 'warm-demo.trycloudflare.com',
      'x-forwarded-proto': 'https',
      'sec-fetch-site': 'cross-site',
      'sec-fetch-dest': 'iframe',
    },
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as import('express').Request;

  setSessionCookie(mockRes, 'tok_http', httpLocalReq);
  assert.ok(capturedCookies[0].includes('SameSite=Lax'));
  assert.equal(capturedCookies[0].includes('Secure'), false);
  assert.equal(capturedCookies[0].includes('Partitioned'), false);

  // First-party HTTPS (Cloudflare Tunnel / iOS Safari / Android Chrome / PWA) uses Secure; SameSite=Lax
  setSessionCookie(mockRes, 'tok_https', httpsTunnelReq);
  assert.ok(capturedCookies[1].includes('SameSite=Lax'));
  assert.ok(capturedCookies[1].includes('Secure'));
  assert.equal(capturedCookies[1].includes('Partitioned'), false);

  // Embedded cross-site iframe preview uses Secure; SameSite=None; Partitioned
  setSessionCookie(mockRes, 'tok_iframe', httpsCrossSiteIframeReq);
  assert.ok(capturedCookies[2].includes('SameSite=None'));
  assert.ok(capturedCookies[2].includes('Secure'));
  assert.ok(capturedCookies[2].includes('Partitioned'));

  clearSessionCookie(mockRes, httpLocalReq);
  assert.ok(capturedCookies[3].includes('Max-Age=0'));
  assert.equal(capturedCookies[3].includes('Secure'), false);

  // 2. Strict direct-localhost detection blocks Cloudflare tunnel, LAN peers, and reverse proxies
  assert.equal(isDirectLocalHostRequest(httpLocalReq), true);
  assert.equal(isDirectLocalHostRequest(httpsTunnelReq), false);
  assert.equal(
    isDirectLocalHostRequest({
      headers: { host: '192.168.1.10:3000' },
      socket: { remoteAddress: '192.168.1.50' },
    } as unknown as import('express').Request),
    false,
  );
  assert.equal(
    isDirectLocalHostRequest({
      headers: { host: '127.0.0.1:3000', 'x-forwarded-for': '8.8.8.8' },
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as import('express').Request),
    false,
  );
  assert.equal(
    isDirectLocalHostRequest({
      headers: { host: 'localhost:3000' },
      socket: { remoteAddress: '::ffff:127.0.0.1' },
    } as unknown as import('express').Request),
    true,
  );

  // 3. /unlock HTML renders local recovery button ONLY for direct local host, and back button for all visitors
  const localHtml = renderPinUnlockHtml('/', { isDirectLocalHost: true });
  assert.ok(localHtml.includes('id="btn-local-return"'));
  assert.ok(localHtml.includes('返回本機工作台'));
  assert.ok(localHtml.includes('id="btn-unlock-back"'));
  assert.ok(localHtml.includes('返回上一頁'));

  const remoteHtml = renderPinUnlockHtml('/', { isDirectLocalHost: false });
  assert.equal(remoteHtml.includes('id="btn-local-return"'), false);
  assert.ok(remoteHtml.includes('id="btn-unlock-back"'));
});

test('mobile F6 speed-up attaches asynchronously for RPG Maker MZ, survives late plugin overrides, and syncs play shell UI', () => {
  const { code } = renderQolPluginJs('/nonexistent-fallback');
  const timers: Array<ReturnType<typeof setInterval>> = [];
  const postedMessages: Array<{ msg: unknown; origin: string }> = [];
  const outerToasts: string[] = [];

  try {
    const parentWin = {
      __R18_QOL_OUTER__: true,
      __R18_SHOW_OUTER_TOAST__: (t: string) => outerToasts.push(t),
      postMessage: (msg: unknown, origin: string) => postedMessages.push({ msg, origin }),
    };
    const sandbox: Record<string, unknown> = {
      document: {
        title: 'MZ Test',
        body: null,
        documentElement: null,
        addEventListener: () => {},
        getElementById: () => null,
      },
      setInterval: (fn: () => void, ms: number) => {
        const id = setInterval(fn, ms);
        timers.push(id);
        return id;
      },
      clearInterval,
      setTimeout,
      clearTimeout,
    };
    sandbox.window = {
      parent: parentWin,
      location: { origin: 'http://localhost:3000' },
      addEventListener: () => {},
    };

    // 1. Run QoL BEFORE RPG Maker MZ engine globals exist (exact __r18_qol_auto.js async boot order!)
    vm.runInNewContext(code, sandbox);
    const api = (sandbox.window as Record<string, unknown>).__R18_QOL_API__ as {
      ensureHooks: () => boolean;
      cycleSpeed: () => number;
      getState: () => { hooksInstalled: boolean; speedHookMode: string; speed: number };
    };
    assert.equal(api.getState().hooksInstalled, false);

    // 2. Core classes appear while plugins are still loading (SceneManager._scene is still null!)
    // QoL MUST wait until SceneManager._scene exists so it NEVER wraps mid-plugin-load!
    class MockBoot {}
    class MockMap {
      isStarted() {
        return true;
      }
      isBusy() {
        return false;
      }
    }
    class MockBattle {
      isStarted() {
        return true;
      }
      isBusy() {
        return false;
      }
    }
    class MockMenu {
      isStarted() {
        return true;
      }
      isBusy() {
        return false;
      }
    }
    let mzPlayerMoving = false;
    let mzCanMove = true;
    let mzCanPass = true;
    let mzInputDir4 = 0;
    let mzMessageBusy = false;
    sandbox.Scene_Boot = MockBoot;
    sandbox.Scene_Map = MockMap;
    sandbox.Scene_Battle = MockBattle;
    sandbox.Scene_MenuBase = MockMenu;
    sandbox.$gamePlayer = {
      x: 5,
      y: 5,
      isMoving: () => mzPlayerMoving,
      canMove: () => mzCanMove,
      canPass: () => mzCanPass,
    };
    sandbox.Input = {
      get dir4() {
        return mzInputDir4;
      },
    };
    sandbox.$gameMessage = {
      isBusy: () => mzMessageBusy,
    };
    sandbox.SceneManager = {
      _scene: null as unknown,
      _nextScene: null as unknown,
      isGameActive: () => true,
      determineRepeatNumber(dt: number) {
        return dt >= 1 ? 1 : 0;
      },
      updateScene() {},
    };
    sandbox.Window_Message = function () {};
    (sandbox.Window_Message as unknown as { prototype: Record<string, unknown> }).prototype = {
      clearFlags(this: { _showFast?: boolean; _lineShowFast?: boolean; _pauseSkip?: boolean }) {
        this._showFast = false;
        this._lineShowFast = false;
        this._pauseSkip = false;
      },
      updateShowFast() {},
      updateMessage(this: { _showFast?: boolean }) {
        return Boolean(this._showFast);
      },
    };
    assert.equal(api.ensureHooks(), false, 'Must not hook before SceneManager._scene is booted');

    // 3. Game boots Scene_Boot -> hooks attach ONCE in native MZ mode (mz_repeat),
    // and Window_Message ALREADY displays text immediately even at 1x speed!
    (sandbox.SceneManager as { _scene: unknown })._scene = new MockBoot();
    assert.equal(api.ensureHooks(), true);
    assert.equal(api.getState().speed, 1);

    const msgProto = (sandbox.Window_Message as unknown as {
      prototype: {
        clearFlags: (this: Record<string, unknown>) => void;
        updateShowFast: (this: Record<string, unknown>) => void;
        updateMessage: (this: Record<string, unknown>) => boolean;
      };
    }).prototype;
    const msgAt1x = { _showFast: false, _lineShowFast: false, _pauseSkip: false, _waitCount: 12, _textState: { index: 0 } };
    msgProto.clearFlags.call(msgAt1x);
    assert.equal(msgAt1x._showFast, true, 'clearFlags must force instant text display even at 1x speed');
    assert.equal(msgAt1x._pauseSkip, false, 'Must never auto-skip player reading pause');
    msgAt1x._showFast = false;
    msgProto.updateShowFast.call(msgAt1x);
    assert.equal(msgAt1x._showFast, true, 'updateShowFast must force instant text display even at 1x speed');
    assert.equal(msgAt1x._waitCount, 12, 'Must not mutate _waitCount');
    msgAt1x._showFast = false;
    assert.equal(msgProto.updateMessage.call(msgAt1x), true, 'updateMessage must force instant text display in all situations');

    assert.equal(api.cycleSpeed(), 1.5);
    assert.equal(api.getState().hooksInstalled, true);
    assert.equal(api.getState().speedHookMode, 'mz_repeat');
    assert.equal(api.cycleSpeed(), 2);
    assert.equal(api.cycleSpeed(), 3);
    assert.equal(
      (sandbox.SceneManager as { determineRepeatNumber: (dt: number) => number }).determineRepeatNumber(1),
      1,
      'Must NOT accelerate during Scene_Boot',
    );

    // 4. Active Scene_Map: MUST NOT accelerate when standing still, in menus, or when dialogue is open;
    // MUST accelerate ONLY during (1) character movement or (2) battle!
    (sandbox.SceneManager as { _scene: unknown })._scene = new MockMap();
    mzPlayerMoving = false;
    mzInputDir4 = 0;
    assert.equal(
      (sandbox.SceneManager as { determineRepeatNumber: (dt: number) => number }).determineRepeatNumber(1),
      1,
      'Must NOT accelerate on Scene_Map when character is standing still',
    );

    // Character moving on map -> accelerates to 3x!
    mzPlayerMoving = true;
    assert.equal(
      (sandbox.SceneManager as { determineRepeatNumber: (dt: number) => number }).determineRepeatNumber(1),
      3,
      'Must accelerate to 3x when character is moving on map',
    );
    assert.equal(
      (sandbox.SceneManager as { determineRepeatNumber: (dt: number) => number }).determineRepeatNumber(0),
      0,
    );

    // Tile-boundary seamless movement (isMoving briefly false between tiles while holding D-pad and canMove=true & canPass=true) -> accelerates!
    mzPlayerMoving = false;
    mzCanMove = true;
    mzCanPass = true;
    mzInputDir4 = 6;
    assert.equal(
      (sandbox.SceneManager as { determineRepeatNumber: (dt: number) => number }).determineRepeatNumber(1),
      3,
      'Must maintain smooth acceleration across tile boundaries while directional input is held on passable tile',
    );
    // Holding D-pad against an impassable wall (canPass=false, walkThrough=false) -> does NOT accelerate stationary map!
    mzCanPass = false;
    assert.equal(
      (sandbox.SceneManager as { determineRepeatNumber: (dt: number) => number }).determineRepeatNumber(1),
      1,
      'Must NOT accelerate when player holds direction against an impassable wall',
    );
    mzCanPass = true;
    mzInputDir4 = 0;

    // Open dialogue box on map -> immediately pauses frame acceleration (1x) while text itself renders instantly!
    mzPlayerMoving = true;
    mzMessageBusy = true;
    assert.equal(
      (sandbox.SceneManager as { determineRepeatNumber: (dt: number) => number }).determineRepeatNumber(1),
      1,
      'Must NOT accelerate map frames while dialogue message box is open',
    );
    mzMessageBusy = false;

    // Scene transition (_nextScene) -> pauses acceleration!
    (sandbox.SceneManager as { _nextScene: unknown })._nextScene = new MockMap();
    assert.equal(
      (sandbox.SceneManager as { determineRepeatNumber: (dt: number) => number }).determineRepeatNumber(1),
      1,
      'Must pause acceleration during scene transition (_nextScene)',
    );
    (sandbox.SceneManager as { _nextScene: unknown })._nextScene = null;
    mzPlayerMoving = false;

    // Menu scene -> NEVER accelerates even at 3x!
    (sandbox.SceneManager as { _scene: unknown })._scene = new MockMenu();
    assert.equal(
      (sandbox.SceneManager as { determineRepeatNumber: (dt: number) => number }).determineRepeatNumber(1),
      1,
      'Must NOT accelerate inside menu scenes',
    );

    // Battle scene -> accelerates to 3x even when $gamePlayer is not moving!
    (sandbox.SceneManager as { _scene: unknown })._scene = new MockBattle();
    assert.equal(
      (sandbox.SceneManager as { determineRepeatNumber: (dt: number) => number }).determineRepeatNumber(1),
      3,
      'Must accelerate during Scene_Battle',
    );

    // Verify outer mobile toast & parent postMessage received the state update
    assert.ok(outerToasts.some((t) => t.includes('3x')));
    assert.ok(
      postedMessages.some(
        (p) => (p.msg as { type?: string; speed?: number })?.type === 'faptool-qol-state' && (p.msg as { speed?: number }).speed === 3,
      ),
    );

    // Window_Message continues to set _showFast at 3x without mutating _waitCount
    const msgWin = { _showFast: false, _waitCount: 12 };
    msgProto.updateShowFast.call(msgWin);
    assert.equal(msgWin._showFast, true);
    assert.equal(msgWin._waitCount, 12);

    // 5. Verify RPG Maker MV path (no determineRepeatNumber): accelerates ONLY when moving/in-battle,
    // NEVER calls changeScene(), stops immediately on scene transition, and self-heals to 1x if a plugin throws!
    const mvSandbox: Record<string, unknown> = {
      document: {
        title: 'MV Test',
        body: null,
        documentElement: null,
        addEventListener: () => {},
        getElementById: () => null,
      },
      setInterval: (fn: () => void, ms: number) => {
        const id = setInterval(fn, ms);
        timers.push(id);
        return id;
      },
      clearInterval,
      setTimeout,
      clearTimeout,
    };
    const mvToasts: string[] = [];
    mvSandbox.window = {
      parent: {
        __R18_QOL_OUTER__: true,
        __R18_SHOW_OUTER_TOAST__: (t: string) => mvToasts.push(t),
        postMessage: () => {},
      },
      location: { origin: 'http://localhost:3000' },
      addEventListener: () => {},
    };
    let mvSceneUpdates = 0;
    let mvChangeSceneCalls = 0;
    let mvThrowOnSecondTick = false;
    let mvQueueTransitionOnFirstTick = false;
    let mvPlayerMoving = false;
    class MockMvMap {
      isStarted() {
        return true;
      }
      isBusy() {
        return false;
      }
      update() {
        mvSceneUpdates++;
        if (mvQueueTransitionOnFirstTick && mvSceneUpdates === 1) {
          (mvSandbox.SceneManager as { _nextScene: unknown })._nextScene = {};
        }
        if (mvThrowOnSecondTick && mvSceneUpdates === 2) {
          throw new Error('Third-party plugin error during extra tick');
        }
      }
    }
    const mvScene = new MockMvMap();
    mvSandbox.Scene_Map = MockMvMap;
    mvSandbox.$gamePlayer = {
      isMoving: () => mvPlayerMoving,
      canMove: () => true,
    };
    mvSandbox.SceneManager = {
      _scene: mvScene,
      _nextScene: null as unknown,
      isCurrentSceneStarted: () => true,
      changeScene() {
        mvChangeSceneCalls++;
      },
      updateScene() {
        mvScene.update();
      },
    };
    vm.runInNewContext(code, mvSandbox);
    const mvApi = (mvSandbox.window as Record<string, unknown>).__R18_QOL_API__ as {
      cycleSpeed: () => number;
      getState: () => { hooksInstalled: boolean; speedHookMode: string; speed: number };
    };
    assert.equal(mvApi.getState().speedHookMode, 'mv_scene_update');
    mvApi.cycleSpeed(); // 1.5x
    mvApi.cycleSpeed(); // 2x
    mvApi.cycleSpeed(); // 3x

    // Standing still on MV map at 3x runs ONLY 1 scene update (no idle acceleration!)
    mvPlayerMoving = false;
    (mvSandbox.SceneManager as { updateScene: () => void }).updateScene();
    assert.equal(mvSceneUpdates, 1);

    // Moving on MV map at 3x runs 3 scene updates and ZERO changeScene() calls!
    mvSceneUpdates = 0;
    mvPlayerMoving = true;
    (mvSandbox.SceneManager as { updateScene: () => void }).updateScene();
    assert.equal(mvSceneUpdates, 3);
    assert.equal(mvChangeSceneCalls, 0);

    // If tick 1 queues _nextScene, extra ticks MUST stop immediately (only 1 update)!
    mvSceneUpdates = 0;
    mvQueueTransitionOnFirstTick = true;
    (mvSandbox.SceneManager as { updateScene: () => void }).updateScene();
    assert.equal(mvSceneUpdates, 1);
    mvQueueTransitionOnFirstTick = false;
    (mvSandbox.SceneManager as { _nextScene: unknown })._nextScene = null;

    // If a plugin throws on extra tick 2, QoL MUST catch it (no crash!) and revert to 1x!
    mvSceneUpdates = 0;
    mvThrowOnSecondTick = true;
    (mvSandbox.SceneManager as { updateScene: () => void }).updateScene();
    assert.equal(mvApi.getState().speed, 1);
    assert.ok(mvToasts.some((t) => t.includes('自動恢復 1x')));

    // 6. Play shell renders one-tap #speed-toggle dock button & state sync bridge
    const playHtml = renderPlayShellHtml('demo_mz', 'MZ Test', { engine: 'MZ', initialSaveCount: 1 });
    assert.ok(playHtml.includes('id="speed-toggle"'));
    assert.ok(playHtml.includes('id="btn-qol-speed"'));
    assert.ok(playHtml.includes('faptool-qol-state'));
    assert.ok(playHtml.includes('__R18_SHOW_OUTER_TOAST__'));
  } finally {
    for (const id of timers) clearInterval(id);
  }
});

test('Windows updater EBUSY lock resilience: chdir release, transient retry, in-place fallback, and Track 2 launcher/packager fixes', async () => {
  const { atomicSwapAppDirectory, safeExtractZipToDir } = await import('./updater');
  const { default: JSZip } = await import('jszip');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-ebusy-'));
  try {
    const installRoot = path.join(tmpRoot, 'FapTool');
    const appDir = path.join(installRoot, 'app');
    const stage1 = path.join(installRoot, '.stage1');
    fs.mkdirSync(path.join(appDir, 'web_ui'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'server.cjs'), '// old-v2.8.0', 'utf8');
    fs.writeFileSync(path.join(appDir, 'stale.txt'), 'remove-me', 'utf8');
    fs.writeFileSync(path.join(appDir, 'web_ui', 'index.html'), 'old-ui', 'utf8');

    fs.mkdirSync(path.join(stage1, 'web_ui'), { recursive: true });
    fs.writeFileSync(path.join(stage1, 'server.cjs'), '// new-v2.9.1', 'utf8');
    fs.writeFileSync(path.join(stage1, 'web_ui', 'index.html'), 'new-ui', 'utf8');

    // Case 1: Node CWD is inside `app` + rename throws transient EBUSY once -> chdir to installRoot & retry succeeds!
    const chdirLog: string[] = [];
    let renameAttempts = 0;
    const res1 = atomicSwapAppDirectory(installRoot, stage1, {
      getCwd: () => appDir,
      chdir: (dir) => chdirLog.push(dir),
      sleepMs: () => {},
      renameSync: (from, to) => {
        renameAttempts += 1;
        if (renameAttempts === 1) {
          const e = new Error(`EBUSY: resource busy or locked, rename '${from}' -> '${to}'`) as NodeJS.ErrnoException;
          e.code = 'EBUSY';
          throw e;
        }
        fs.renameSync(from, to);
      },
    });
    assert.equal(res1.mode, 'rename');
    assert.deepEqual(chdirLog, [path.resolve(installRoot)]);
    assert.equal(fs.readFileSync(path.join(appDir, 'server.cjs'), 'utf8'), '// new-v2.9.1');
    assert.equal(fs.readFileSync(path.join(installRoot, 'app.bak', 'server.cjs'), 'utf8'), '// old-v2.8.0');

    // Case 2: External Explorer/Antivirus permanently locks `app` directory rename with EBUSY ->
    // falls back cleanly to copy-backup + in-place mirror sync & removes stale files!
    const stage2 = path.join(installRoot, '.stage2');
    fs.mkdirSync(path.join(stage2, 'web_ui'), { recursive: true });
    fs.writeFileSync(path.join(stage2, 'server.cjs'), '// new-v2.9.2', 'utf8');
    fs.writeFileSync(path.join(stage2, 'web_ui', 'index.html'), 'new-ui-2', 'utf8');
    fs.writeFileSync(path.join(appDir, 'obsolete.txt'), 'old-file', 'utf8');

    const res2 = atomicSwapAppDirectory(installRoot, stage2, {
      getCwd: () => installRoot,
      chdir: () => {},
      sleepMs: () => {},
      renameSync: (from, to) => {
        const e = new Error(`EBUSY: resource busy or locked, rename '${from}' -> '${to}'`) as NodeJS.ErrnoException;
        e.code = 'EBUSY';
        throw e;
      },
    });
    assert.equal(res2.mode, 'inplace_fallback');
    assert.equal(fs.readFileSync(path.join(appDir, 'server.cjs'), 'utf8'), '// new-v2.9.2');
    assert.equal(fs.readFileSync(path.join(appDir, 'web_ui', 'index.html'), 'utf8'), 'new-ui-2');
    assert.equal(fs.existsSync(path.join(appDir, 'obsolete.txt')), false);
    assert.equal(fs.readFileSync(path.join(installRoot, 'app.bak', 'server.cjs'), 'utf8'), '// new-v2.9.1');

    // Case 3: Track 2 ZIP extraction with skipPortableFlag safely skips portable.flag while still blocking data/
    const zipWithFlag = new JSZip();
    zipWithFlag.file('FapTool.exe', 'EXE');
    zipWithFlag.file('portable.flag', 'should-be-skipped');
    const flagBuf = await zipWithFlag.generateAsync({ type: 'nodebuffer' });
    const extractDir = path.join(tmpRoot, 'extract-t2');
    const files = await safeExtractZipToDir(flagBuf, extractDir, {
      rejectProtectedData: true,
      skipPortableFlag: true,
    });
    assert.deepEqual(files, ['FapTool.exe']);
    assert.equal(fs.existsSync(path.join(extractDir, 'portable.flag')), false);

    // Case 4: Verify FapToolLauncher.cs uses _installRoot as WorkingDirectory (not app) and sets FAPTOOL_PORTABLE=1
    const launcherSrc = fs.readFileSync(path.resolve(process.cwd(), 'windows', 'FapToolLauncher.cs'), 'utf8');
    assert.ok(launcherSrc.includes('WorkingDirectory = _installRoot,'));
    assert.equal(launcherSrc.includes('WorkingDirectory = Path.Combine(_installRoot, "app")'), false);
    assert.ok(launcherSrc.includes('psi.EnvironmentVariables["FAPTOOL_PORTABLE"] = "1";'));
    assert.ok(launcherSrc.includes('EnsurePortableMarker();'));

    // Case 5: Verify package-windows.ps1 does NOT pack portable.flag into Full Portable ZIP (so old v2.7/v2.8 installs upgrade cleanly via Track 2)
    const psSrc = fs.readFileSync(path.resolve(process.cwd(), 'scripts', 'package-windows.ps1'), 'utf8');
    assert.equal(psSrc.includes('Set-Content -Path (Join-Path $StageDir "portable.flag")'), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('startup SyntaxError ("undefined" is not valid JSON) prevention: safe plugins.js parser, $-escape templates, MV/MZ saveSync null/corrupt guards, and error stack banner', async () => {
  const { parsePluginsJs, upsertFapToolPlugin } = await import('./pluginsConfig');
  const { renderMenuHookPluginJs } = await import('./menuHookPlugin');
  const { renderQolPluginJs } = await import('./qolPlugin');
  const { renderPlayShellHtml } = await import('./lanPortal');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-json-guard-'));
  try {
    // 1. plugins.js with comments, trailing commas, and trailing bracketed comments MUST parse intact (never wipe to [])
    const trickyPluginsJs = `// Generated by RPG Maker MZ
/* Custom build [note: {keep}] */
var $plugins = [
  // Core plugin
  {"name":"VisuMZ_0_CoreEngine","status":true,"description":"Core","parameters":{"ConfigList":"[\\"A\\",\\"B\\"]",},},
];
// trailing comment with [ { } ]
`;
    const parsed = parsePluginsJs(trickyPluginsJs);
    assert.ok(parsed && parsed.length === 1);
    assert.equal(parsed[0].name, 'VisuMZ_0_CoreEngine');
    assert.equal(parsed[0].parameters.ConfigList, '["A","B"]');

    const jsDir = path.join(tmpRoot, 'game', 'js');
    fs.mkdirSync(path.join(tmpRoot, 'game', 'data'), { recursive: true });
    fs.mkdirSync(jsDir, { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'game', 'data', 'System.json'), JSON.stringify({ gameTitle: 'Test' }));
    fs.writeFileSync(
      path.join(tmpRoot, 'game', 'data', 'MapInfos.json'),
      JSON.stringify([null, { id: 1, name: "回想房 $& $' $$" }]),
    );
    fs.writeFileSync(path.join(jsDir, 'plugins.js'), trickyPluginsJs, 'utf8');

    // Upsert preserves VisuMZ_0_CoreEngine and its JSON string parameters intact!
    upsertFapToolPlugin(jsDir, {
      name: 'R18Translator_QoL',
      status: true,
      description: 'QoL',
      parameters: {},
    });
    const afterUpsert = parsePluginsJs(fs.readFileSync(path.join(jsDir, 'plugins.js'), 'utf8'));
    assert.ok(afterUpsert && afterUpsert.length === 2);
    assert.equal(afterUpsert[0].name, 'VisuMZ_0_CoreEngine');
    assert.equal(afterUpsert[0].parameters.ConfigList, '["A","B"]');

    // 2. Auto-heal: if an older version wiped plugins.js to ONLY FapTool plugins while plugins.js.bak still has originals,
    //    upsertFapToolPlugin automatically recovers VisuMZ_0_CoreEngine from plugins.js.bak!
    fs.writeFileSync(
      path.join(jsDir, 'plugins.js'),
      'var $plugins = [{"name":"R18Translator_QoL","status":true,"description":"QoL","parameters":{}}];\n',
      'utf8',
    );
    upsertFapToolPlugin(
      jsDir,
      { name: 'FapTool_MenuTranslate', status: true, description: 'Menu', parameters: {} },
      { placeAtEnd: true },
    );
    const healed = parsePluginsJs(fs.readFileSync(path.join(jsDir, 'plugins.js'), 'utf8'));
    assert.ok(healed && healed.some((p) => p.name === 'VisuMZ_0_CoreEngine'));
    assert.ok(healed.some((p) => p.name === 'R18Translator_QoL'));
    assert.ok(healed.some((p) => p.name === 'FapTool_MenuTranslate'));

    // 3. $&, $', $$ in recollection map name & menu hook dictionary MUST NOT corrupt generated JS
    const qolRendered = renderQolPluginJs(path.join(tmpRoot, 'game')).code;
    assert.doesNotThrow(() => new Function(qolRendered));
    assert.ok(qolRendered.includes("回想房 $& $' $$"));

    const menuRendered = renderMenuHookPluginJs({ '所持金': "金幣 $& $' $$ 100" });
    assert.doesNotThrow(() => new Function(menuRendered));
    assert.ok(menuRendered.includes("金幣 $& $' $$ 100"));

    // 4. Server saveSync rejects literal "undefined" / empty saves and skips corrupt files on read
    const mzDir = path.join(tmpRoot, 'mz_corrupt');
    fs.mkdirSync(path.join(mzDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(mzDir, 'js'), { recursive: true });
    fs.mkdirSync(path.join(mzDir, 'save'), { recursive: true });
    fs.writeFileSync(path.join(mzDir, 'index.html'), '<html></html>');
    fs.writeFileSync(path.join(mzDir, 'data', 'System.json'), JSON.stringify({ gameTitle: 'MZ' }));
    fs.writeFileSync(path.join(mzDir, 'js', 'rmmz_core.js'), '// MZ');
    assert.throws(() => writeSaveSlot(mzDir, 'config', 'undefined'));
    assert.throws(() => writeSaveSlot(mzDir, 'config', '   '));
    fs.writeFileSync(path.join(mzDir, 'save', 'config.rmmzsave'), 'undefined', 'utf8');
    fs.writeFileSync(path.join(mzDir, 'save', 'global.rmmzsave'), '', 'utf8');
    assert.equal(readSaveSlot(mzDir, 'config'), null);
    assert.equal(readSaveBundle(mzDir).count, 0);

    // 5. Runtime MZ saveSync resolves null (matching native localforage.getItem) on missing slot instead of rejecting,
    //    and MV saveSync returns "" on missing or corrupt "undefined" slot (never feeding "undefined" into JSON.parse)
    const mzCode = renderSaveSyncBridgeJs('g_mz', 'MZ');
    class EmptyBundleXHR {
      status = 200;
      responseText = JSON.stringify({
        engine: 'MZ',
        ext: '.rmmzsave',
        slots: {
          corrupt: { slot: 'corrupt', fileName: 'corrupt.rmmzsave', data: 'undefined', mtimeMs: 1000 },
        },
      });
      open() {}
      setRequestHeader() {}
      send() {}
    }
    const mzSm: Record<string, unknown> = {
      _forageKeys: [],
      forageKey: (k: string) => `rmmzsave.1.${k}`,
      saveToForage: async () => undefined,
      loadFromForage: async () => null,
      forageExists: () => false,
      removeForage: async () => undefined,
    };
    const postedErrors: Array<Record<string, unknown>> = [];
    const mzSandbox: Record<string, unknown> = {
      window: {
        location: { origin: 'http://127.0.0.1:3000' },
        addEventListener() {},
        StorageManager: mzSm,
        parent: { postMessage: (m: Record<string, unknown>) => postedErrors.push(m) },
      },
      document: { addEventListener() {}, visibilityState: 'visible' },
      XMLHttpRequest: EmptyBundleXHR,
      fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
      StorageManager: mzSm,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    vm.runInNewContext(mzCode, mzSandbox);
    await assert.rejects(
      () => (mzSm.loadFromForage as (k: string) => Promise<unknown>)('config'),
      /Savefile not found/,
      'Missing MZ save must reject with "Savefile not found" matching rmmz_managers.js so loadObject triggers .catch()',
    );
    await assert.rejects(
      () => (mzSm.loadFromForage as (k: string) => Promise<unknown>)('corrupt'),
      /Savefile not found/,
      'Corrupt "undefined" MZ save must reject with "Savefile not found" instead of poisoning JSON.parse or resolving null',
    );

    // MV missing/corrupt save returns "" (never "undefined")
    const mvCode = renderSaveSyncBridgeJs('g_mv', 'MV');
    const mvSm: Record<string, unknown> = {
      saveToWebStorage: () => undefined,
      loadFromWebStorage: () => '',
      webStorageExists: () => false,
      removeWebStorage: () => undefined,
    };
    const mvSandbox: Record<string, unknown> = {
      window: {
        location: { origin: 'http://127.0.0.1:3000' },
        addEventListener() {},
        StorageManager: mvSm,
      },
      document: { addEventListener() {}, visibilityState: 'visible' },
      XMLHttpRequest: EmptyBundleXHR,
      fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
      StorageManager: mvSm,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    vm.runInNewContext(mvCode, mvSandbox);
    assert.equal((mvSm.loadFromWebStorage as (id: number) => unknown)(-1), '');

    // 6. /play/:gid shell includes hidden-by-default error stack diagnostic banner
    const shellHtml = renderPlayShellHtml('g_test', '代碼：啟示錄', { engine: 'MZ' });
    assert.ok(shellHtml.includes('id="game-error-banner"'));
    assert.ok(shellHtml.includes('faptool-game-error'));
    assert.ok(shellHtml.includes('btn-copy-game-err'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v2.9.3 regression guards: inline HTML <script> syntax validation, plugins.js auto-heal on serve, JSON-string translation skip, early JSON.parse stack capture, and 3-step remote UI', async () => {
  const { healPluginsJsIfNeeded, parsePluginsJs } = await import('./pluginsConfig');
  const { renderPlayShellHtml, renderPortalHtml } = await import('./lanPortal');
  const { renderPinUnlockHtml } = await import('./mobileAccess');
  const { shouldTranslate } = await import('./rpgmParser');
  const { GameLibrary } = await import('./library');

  // 1. Validate EVERY inline <script> block in /play/:gid, /lan/, /unlock, and web_ui/index.html compiles cleanly (prevents v2.9.2 unescaped \n bug!)
  const tmpPortalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-portal-'));
  const webUiMod = readModularWebUi();
  const uiHtml = webUiMod.html;
  let portalHtml = '';
  try {
    const tmpLib = new GameLibrary(
      path.join(tmpPortalDir, 'library.json'),
      path.join(tmpPortalDir, 'covers'),
    );
    portalHtml = renderPortalHtml(tmpLib, 'http://127.0.0.1:3000', { pinProtected: false });
  } finally {
    fs.rmSync(tmpPortalDir, { recursive: true, force: true });
  }
  const htmlPages: Array<[string, string]> = [
    ['playShell', renderPlayShellHtml('g_demo', '測試遊戲', { engine: 'MZ', initialSaveCount: 2 })],
    ['portal', portalHtml],
    ['unlock', renderPinUnlockHtml('/lan/', { isDirectLocalHost: true })],
  ];
  const scriptRe = /<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi;
  for (const [label, html] of htmlPages) {
    let count = 0;
    let m: RegExpExecArray | null;
    while ((m = scriptRe.exec(html)) !== null) {
      const body = m[1].trim();
      if (!body) continue;
      count++;
      assert.doesNotThrow(
        () => new Function(body),
        `Inline <script> #${count} in ${label} must compile with zero SyntaxErrors`,
      );
    }
    assert.ok(count >= 1, `${label} should contain at least one inline <script>`);
  }
  // Validate EVERY modular JS file in web_ui/js/*.js compiles with zero SyntaxErrors
  assert.ok(webUiMod.jsFiles.length >= 6, 'web_ui/js should contain modular script files');
  for (const [fname, code] of webUiMod.jsFiles) {
    assert.doesNotThrow(() => new Function(code), `Modular script web_ui/js/${fname} must compile cleanly`);
  }

  // 2. shouldTranslate skips valid JSON objects/arrays while still translating normal bracketed dialogue
  assert.equal(shouldTranslate('{"hp":100,"name":"テスト"}'), false);
  assert.equal(shouldTranslate('["アイテムA","アイテムB"]'), false);
  assert.equal(shouldTranslate('[系統] 獲得了道具'), true);
  assert.equal(shouldTranslate('{測試選項} 繼續前進'), true);

  // 3. healPluginsJsIfNeeded auto-heals a previously wiped plugins.js from plugins.js.bak
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-heal-'));
  try {
    const jsDir = path.join(tmpRoot, 'js');
    fs.mkdirSync(jsDir, { recursive: true });
    fs.writeFileSync(
      path.join(jsDir, 'plugins.js.bak'),
      'var $plugins = [{"name":"OriginalPlugin","status":true,"description":"Orig","parameters":{"Mode":"1"}}];\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(jsDir, 'plugins.js'),
      'var $plugins = [{"name":"R18Translator_QoL","status":true,"description":"QoL","parameters":{}}];\n',
      'utf8',
    );
    assert.equal(healPluginsJsIfNeeded(jsDir), true);
    const repaired = parsePluginsJs(fs.readFileSync(path.join(jsDir, 'plugins.js'), 'utf8'));
    assert.ok(repaired && repaired.some((p) => p.name === 'OriginalPlugin'));
    assert.ok(repaired && repaired.some((p) => p.name === 'R18Translator_QoL'));
    // Second call is a no-op since plugins.js is already healthy
    assert.equal(healPluginsJsIfNeeded(jsDir), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  // 4. Early JSON.parse tracker in __r18_save_sync.js does NOT trigger on caught try/catch,
  //    but enriches Graphics.printError / SceneManager.catchException with argType + stack!
  const syncCode = renderSaveSyncBridgeJs('g_diag', 'MZ');
  const sentMsgs: Array<Record<string, unknown>> = [];
  const timers: Array<ReturnType<typeof setInterval>> = [];
  const mockGfx: Record<string, unknown> = {
    printError: () => {},
  };
  const mockSmgr: Record<string, unknown> = {
    catchException: () => {},
    catchNormalError: () => {},
  };
  const diagSandbox: Record<string, unknown> = {
    JSON: { parse: JSON.parse, stringify: JSON.stringify },
    window: {
      location: { origin: 'http://127.0.0.1:3000' },
      addEventListener() {},
      Graphics: mockGfx,
      SceneManager: mockSmgr,
      StorageManager: {
        saveToForage: async () => true,
        loadFromForage: async () => null,
        forageExists: () => false,
        removeForage: async () => true,
      },
      parent: { postMessage: (m: Record<string, unknown>) => sentMsgs.push(m) },
    },
    document: { addEventListener() {}, getElementById: () => null, visibilityState: 'visible' },
    XMLHttpRequest: class {
      status = 200;
      responseText = JSON.stringify({ engine: 'MZ', ext: '.rmmzsave', slots: {} });
      open() {}
      setRequestHeader() {}
      send() {}
    },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
    setTimeout,
    clearTimeout,
    setInterval: (fn: () => void, ms: number) => {
      const id = setInterval(fn, ms);
      timers.push(id);
      return id;
    },
    clearInterval,
  };
  try {
    vm.runInNewContext(syncCode, diagSandbox);
    const sandboxJson = diagSandbox.JSON as { parse: (v: unknown) => unknown };
    // Caught plugin JSON.parse(undefined) must NOT fire a false error banner
    try {
      sandboxJson.parse(undefined);
    } catch {
      // expected
    }
    assert.equal(sentMsgs.filter((m) => m.type === 'faptool-game-error').length, 0);

    // Fatal Graphics.printError MUST fire faptool-game-error enriched with JSON.parse argType + stack
    (mockGfx.printError as (n: string, m: string) => void)('SyntaxError', '"undefined" is not valid JSON');
    const errMsgs = sentMsgs.filter((m) => m.type === 'faptool-game-error');
    assert.equal(errMsgs.length, 1);
    assert.equal(errMsgs[0].name, 'SyntaxError');
    assert.ok(String(errMsgs[0].stack || '').includes('JSON.parse 傳入值型別: undefined'));
  } finally {
    for (const id of timers) clearInterval(id);
  }

  // 5. Simplified 3-step Remote Play UI present in modular web_ui
  assert.ok(webUiMod.combined.includes('id="remote-step-1"'));
  assert.ok(webUiMod.combined.includes('id="remote-step-2"'));
  assert.ok(webUiMod.combined.includes('id="remote-step-3"'));
  assert.ok(webUiMod.combined.includes('class="adv-details"'));
});

test('v2.9.4 full stability audit: control codes, font safety, QoL ESC/F7/F8 guards, lanPortal single-dispatch & blur release, DeepSeek-only AI endpoints, and UI safety guards', async () => {
  const { applyTcFont } = await import('./fontManager');
  const { generateGlossaryWithAi } = await import('./translator');
  const { renderPlayShellHtml } = await import('./lanPortal');

  // 1. Advanced RPG Maker plugin control codes preserved verbatim
  const complexLine = '\\SE[voice_01]\\C[#ff88cc]\\PX[-10]\\W[30]\\fb「ここ、気持ちいい……」\\fr\\C[0]';
  const { masked: protectedLine, tags } = protectControlCodes(complexLine);
  assert.equal(protectedLine.includes('\\SE['), false);
  assert.equal(protectedLine.includes('\\C[#ff88cc]'), false);
  assert.equal(protectedLine.includes('\\PX[-10]'), false);
  assert.equal(protectedLine.includes('\\W[30]'), false);
  assert.equal(protectedLine.includes('\\fb'), false);
  assert.equal(protectedLine.includes('\\fr'), false);
  const restoredLine = restoreControlCodes(
    protectedLine.replace('「ここ、気持ちいい……」', '「這裡，好舒服……」'),
    tags,
  );
  assert.equal(
    restoredLine,
    '\\SE[voice_01]\\C[#ff88cc]\\PX[-10]\\W[30]\\fb「這裡，好舒服……」\\fr\\C[0]',
  );

  // 2. fontManager skips icon/symbol/damage-number fonts while replacing main text fonts
  const fontTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-font-safe-'));
  try {
    const fontsDir = path.join(fontTmp, 'fonts');
    const fontDataDir = path.join(fontTmp, 'data');
    fs.mkdirSync(fontsDir, { recursive: true });
    fs.mkdirSync(fontDataDir, { recursive: true });
    fs.writeFileSync(path.join(fontDataDir, 'System.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(fontsDir, 'mplus-1m-regular.ttf'), Buffer.from([0x00, 0x01, 0x00, 0x00, 0x11]));
    fs.writeFileSync(path.join(fontsDir, 'FontAwesome.ttf'), Buffer.from([0x00, 0x01, 0x00, 0x00, 0x22]));
    fs.writeFileSync(path.join(fontsDir, 'damage_numbers.ttf'), Buffer.from([0x00, 0x01, 0x00, 0x00, 0x33]));
    const fakeTcFont = path.join(fontTmp, 'NotoSansTC.ttf');
    fs.writeFileSync(fakeTcFont, Buffer.from([0x00, 0x01, 0x00, 0x00, 0x99, 0x99]));

    const res = applyTcFont(fontTmp, fakeTcFont);
    assert.deepEqual(res.replaced_files, ['mplus-1m-regular.ttf']);
    assert.equal(fs.readFileSync(path.join(fontsDir, 'FontAwesome.ttf'))[4], 0x22);
    assert.equal(fs.readFileSync(path.join(fontsDir, 'damage_numbers.ttf'))[4], 0x33);
    assert.equal(fs.readFileSync(path.join(fontsDir, 'mplus-1m-regular.ttf'))[4], 0x99);
  } finally {
    fs.rmSync(fontTmp, { recursive: true, force: true });
  }

  // 3. QoL plugin runtime tests: F7 Title/Battle guard, F8 differential Undo, and ESC triggerMenu keyCode=27 + keyup
  const qolTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-qol-safe-'));
  const qolTimers: Array<ReturnType<typeof setTimeout>> = [];
  try {
    const dataDir = path.join(qolTmp, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'System.json'),
      JSON.stringify({ switches: ['', 'CG1', 'CG2', 'StoryAuto', 'CG4'] }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dataDir, 'MapInfos.json'),
      JSON.stringify([null, { id: 1, name: 'Town' }, null, null, null, { id: 5, name: '回想部屋' }]),
      'utf8',
    );
    // Mark switch #3 as an autorun/parallel danger switch so SAFE_SWITCH_IDS excludes #3
    fs.writeFileSync(
      path.join(dataDir, 'CommonEvents.json'),
      JSON.stringify([null, { id: 1, name: 'AutoEv', trigger: 1, switchId: 3, list: [] }]),
      'utf8',
    );
    const { code: qolCode, analysis: qolAnalysis } = renderQolPluginJs(qolTmp, 5);
    assert.ok(qolAnalysis.safeRecollectionSwitches.includes(2));
    assert.ok(qolAnalysis.safeRecollectionSwitches.includes(4));
    assert.equal(qolAnalysis.safeRecollectionSwitches.includes(3), false);

    const dispatchedEvents: Array<{ type: string; key: string; keyCode: number }> = [];
    const switchesData: Record<number, boolean> = { 1: true, 2: false, 3: false, 4: false };
    let transferCalls = 0;
    let currentMapId = 0;
    let inBattle = false;

    class FakeSceneMap {}
    class FakeSceneTitle {}
    const fakeWindow: Record<string, unknown> = {
      addEventListener: () => {},
      dispatchEvent: (ev: { type: string; key: string; keyCode: number }) => {
        dispatchedEvents.push({ type: ev.type, key: ev.key, keyCode: ev.keyCode });
      },
    };
    const fakeInput = { _currentState: {} as Record<string, boolean> };
    const qolSandbox: Record<string, unknown> = {
      window: fakeWindow,
      self: fakeWindow,
      document: {
        body: null,
        addEventListener: () => {},
        dispatchEvent: (ev: { type: string; key: string; keyCode: number }) => {
          dispatchedEvents.push({ type: ev.type, key: ev.key, keyCode: ev.keyCode });
        },
        createElement: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {} }),
        getElementById: () => null,
      },
      KeyboardEvent: class {
        type: string;
        key: string;
        code: string;
        keyCode = 0;
        which = 0;
        constructor(type: string, opts: { key?: string; code?: string }) {
          this.type = type;
          this.key = opts.key || '';
          this.code = opts.code || '';
        }
      },
      Scene_Map: FakeSceneMap,
      Scene_Title: FakeSceneTitle,
      SceneManager: {
        _scene: new FakeSceneTitle(),
      },
      Input: fakeInput,
      $gameMap: {
        mapId: () => currentMapId,
      },
      $gameParty: {
        inBattle: () => inBattle,
      },
      $gamePlayer: {
        x: 3,
        y: 4,
        direction: () => 2,
        reserveTransfer: () => {
          transferCalls += 1;
        },
      },
      $gameSwitches: {
        _data: switchesData,
        value: (id: number) => Boolean(switchesData[id]),
        setValue: (id: number, v: boolean) => {
          switchesData[id] = Boolean(v);
        },
      },
      $dataSystem: { switches: ['', 'CG1', 'CG2', 'StoryAuto', 'CG4'] },
      $dataMapInfos: { 5: { name: '回想部屋' } },
      setTimeout: (fn: () => void, ms: number) => {
        const id = setTimeout(fn, ms);
        qolTimers.push(id);
        return id;
      },
      clearTimeout,
      setInterval: () => 0,
      clearInterval: () => {},
      console,
    };

    vm.runInNewContext(qolCode, qolSandbox);
    const api = (fakeWindow as Record<string, unknown>).__R18_QOL_API__ as {
      warpRecollection: () => void;
      unlockAllSwitches: () => void;
      triggerMenu: () => void;
    };
    assert.ok(api, '__R18_QOL_API__ should be registered');

    // F7 on Title Screen (mapId=0, Scene_Title) must NOT transfer
    api.warpRecollection();
    assert.equal(transferCalls, 0);

    // F7 during Battle must NOT transfer
    (qolSandbox.SceneManager as { _scene: unknown })._scene = new FakeSceneMap();
    currentMapId = 1;
    inBattle = true;
    api.warpRecollection();
    assert.equal(transferCalls, 0);

    // F7 on Map outside battle MUST transfer
    inBattle = false;
    api.warpRecollection();
    assert.equal(transferCalls, 1);

    // F8 unlock + later unrelated switch #3 change + F8 Undo preserves switch #3!
    api.unlockAllSwitches();
    assert.equal(switchesData[2], true);
    assert.equal(switchesData[4], true);
    switchesData[3] = true; // player triggers story switch #3 after F8
    api.unlockAllSwitches(); // Undo F8
    assert.equal(switchesData[2], false, 'F8 Undo must restore F8-modified switch #2');
    assert.equal(switchesData[4], false, 'F8 Undo must restore F8-modified switch #4');
    assert.equal(switchesData[3], true, 'F8 Undo must NOT clobber unrelated switch #3');
    assert.equal(switchesData[1], true, 'F8 Undo must preserve pre-existing switch #1');

    // triggerMenu dispatches keydown with keyCode=27 AND releases via keyup after 70ms
    dispatchedEvents.length = 0;
    api.triggerMenu();
    assert.equal(dispatchedEvents.length, 1);
    assert.equal(dispatchedEvents[0].type, 'keydown');
    assert.equal(dispatchedEvents[0].keyCode, 27);
    assert.equal(fakeInput._currentState.escape, true);
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(dispatchedEvents.length, 2);
    assert.equal(dispatchedEvents[1].type, 'keyup');
    assert.equal(dispatchedEvents[1].keyCode, 27);
    assert.equal(fakeInput._currentState.escape, false);
  } finally {
    for (const id of qolTimers) clearTimeout(id);
    fs.rmSync(qolTmp, { recursive: true, force: true });
  }

  // 4. lanPortal play shell: single bubbling dispatch (no duplicate cw.dispatchEvent), blur/lostpointercapture release, opacity persistence
  const playHtml = renderPlayShellHtml('test-game', 'Test Game', {
    engine: 'MZ',
    initialSaveCount: 1,
  });
  const playScripts = [...playHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  assert.ok(playScripts.length >= 1);
  for (const sc of playScripts) {
    new Function(sc);
  }
  assert.equal(playHtml.includes('cw.dispatchEvent(evt)'), false, 'Must not double-dispatch bubbling KeyboardEvent');
  assert.ok(playHtml.includes('lostpointercapture'));
  assert.ok(playHtml.includes('releaseAllVpadHolds'));
  assert.ok(playHtml.includes('faptool_vpad_opacity'));

  // 5. translator: extractJsonItems null-guard & prose recovery, plus DeepSeek-only polishSingleWithAi & generateGlossaryWithAi
  const proseWrapped = '好的，以下是翻譯結果：\n{"items":[{"id":0,"text":"有效的中文譯文"}]}\n請查收。';
  const extracted = extractJsonItems(proseWrapped, [0]);
  assert.equal(extracted.get(0), '有效的中文譯文');
  assert.throws(
    () => extractJsonItems('{"items":[{"id":0,"text":"有效"},{"id":1,"text":null}]}', [0, 1]),
    /遺漏項目 id: \[1\]/,
    'null text must be rejected as missing instead of becoming literal string "null"',
  );

  const dsServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}') as { messages?: Array<{ role: string; content: string }> };
      const userMsg = parsed.messages?.find((m) => m.role === 'user')?.content || '';
      const reply = userMsg.includes('原文') ? 'DeepSeek 潤色後的繁體中文譯文' : '勇者=勇者\n魔王=魔王';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
    });
  });
  await new Promise<void>((resolve) => dsServer.listen(0, '127.0.0.1', () => resolve()));
  const dsAddr = dsServer.address();
  assert.ok(dsAddr && typeof dsAddr === 'object');
  const dsBase = `http://127.0.0.1:${dsAddr.port}/v1`;
  try {
    const dsOnlyCfg: TranslatorConfig = {
      apiBase: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKeys: [],
      model: 'gemini-2.5-flash',
      reasoningEffort: 'none',
      targetLang: '繁體中文',
      batchSize: 10,
      concurrency: 1,
      maxRetries: 1,
      timeoutSec: 15,
      temperature: 0.3,
      glossary: {},
      uiPromptTemplate: UI_SYSTEM_PROMPT,
      r18PromptTemplate: R18_SYSTEM_PROMPT,
      twoPass: false,
      polishModel: 'deepseek-chat',
      polishReasoningEffort: 'none',
      fallbackApiBase: dsBase,
      fallbackApiKeys: ['sk-deepseek-test-key-1234567890'],
      fallbackModel: 'deepseek-chat',
    };
    const polished = await polishSingleWithAi('勇者よ、立ち上がれ！', '勇者啊，站起來吧！', dsOnlyCfg);
    assert.equal(polished, 'DeepSeek 潤色後的繁體中文譯文');
    const gloss = await generateGlossaryWithAi(['勇者', '魔王'], dsOnlyCfg);
    assert.ok(gloss.includes('勇者=勇者'));
  } finally {
    dsServer.close();
  }

  // 6. web_ui safety guards & valid JS syntax across modular scripts
  const webUiMod = readModularWebUi();
  assert.ok(webUiMod.combined.includes('id="btn-patch"'));
  assert.ok(webUiMod.combined.includes('id="btn-restore"'));
  assert.ok(webUiMod.combined.includes('確認還原遊戲備份'));
  assert.ok(webUiMod.jsFiles.length >= 1);
  for (const [, sc] of webUiMod.jsFiles) {
    new Function(sc);
  }
});

test('v2.9.5 third-party plugin JSON.parse(undefined) prevention: PluginManager.parameters currentScript fallback, @default hydration, emptied-param healing, .js.bak recovery, and real-caller error attribution', async () => {
  const {
    extractPluginHeaderDefaults,
    healMutatedPluginFileIfNeeded,
    healPluginsJsIfNeeded,
    parsePluginsJs,
    renderHydratedPluginsJs,
  } = await import('./pluginsConfig');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-plugin-param-fix-'));
  try {
    const jsDir = path.join(tmpDir, 'js');
    const pluginsDir = path.join(jsDir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });

    const samplePluginSrc = `/*:
 * @target MZ
 * @plugindesc Title Button Animation Filter 1
 * @author villaA
 *
 * @param buttonSettings
 * @type struct<ButtonSetting>[]
 * @default ["{\\"name\\":\\"NewGame\\",\\"x\\":\\"100\\"}"]
 *
 * @param filterPreset
 * @type struct<Filter>
 * @default {"blur":"2","alpha":"1"}
 *
 * @param configuredKey
 * @type string
 * @default defaultVal
 */
/*~struct~ButtonSetting:
 * @param name
 * @default SHOULD_BE_IGNORED_STRUCT_PARAM
 */
(function(){})();
`;
    const pluginFile = path.join(pluginsDir, 'villaA_AnimationTitleButtonFilter1.js');
    fs.writeFileSync(pluginFile, samplePluginSrc, 'utf8');

    // 1. extractPluginHeaderDefaults reads /*: @param/@default and ignores /*~struct~ blocks
    const defaults = extractPluginHeaderDefaults(samplePluginSrc);
    assert.equal(defaults.buttonSettings, '["{\\"name\\":\\"NewGame\\",\\"x\\":\\"100\\"}"]');
    assert.equal(defaults.filterPreset, '{"blur":"2","alpha":"1"}');
    assert.equal(defaults.configuredKey, 'defaultVal');
    assert.equal('name' in defaults, false, 'Must ignore @param inside /*~struct~*/ blocks');

    // 2. renderHydratedPluginsJs fills ONLY missing keys without overwriting configured keys
    fs.writeFileSync(
      path.join(jsDir, 'plugins.js'),
      `var $plugins = [{"name":"villaA_AnimationTitleButtonFilter1","status":true,"description":"","parameters":{"configuredKey":"customUserVal"}}];\n`,
      'utf8',
    );
    const hydratedJs = renderHydratedPluginsJs(jsDir);
    assert.ok(hydratedJs, 'Should hydrate missing @default keys');
    const hydratedEntries = parsePluginsJs(hydratedJs!);
    assert.ok(hydratedEntries && hydratedEntries.length === 1);
    assert.equal(hydratedEntries[0].parameters.configuredKey, 'customUserVal');
    assert.equal(
      hydratedEntries[0].parameters.buttonSettings,
      '["{\\"name\\":\\"NewGame\\",\\"x\\":\\"100\\"}"]',
    );
    assert.equal(hydratedEntries[0].parameters.filterPreset, '{"blur":"2","alpha":"1"}');

    // 3. healPluginsJsIfNeeded restores emptied parameters: {} from plugins.js.bak
    fs.writeFileSync(
      path.join(jsDir, 'plugins.js.bak'),
      `var $plugins = [{"name":"villaA_AnimationTitleButtonFilter1","status":true,"description":"","parameters":{"buttonSettings":"[\\"ok\\"]"}}];\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(jsDir, 'plugins.js'),
      `var $plugins = [{"name":"villaA_AnimationTitleButtonFilter1","status":true,"description":"","parameters":{}},{"name":"R18Translator_QoL","status":true,"description":"","parameters":{}}];\n`,
      'utf8',
    );
    assert.equal(healPluginsJsIfNeeded(jsDir), true);
    const healedEntries = parsePluginsJs(fs.readFileSync(path.join(jsDir, 'plugins.js'), 'utf8'));
    assert.ok(healedEntries);
    assert.equal(healedEntries[0].parameters.buttonSettings, '["ok"]');
    assert.equal(healedEntries[1].name, 'R18Translator_QoL');

    // 4. healMutatedPluginFileIfNeeded restores legacy mutated plugin JS from .js.bak
    fs.writeFileSync(`${pluginFile}.bak`, samplePluginSrc, 'utf8');
    fs.writeFileSync(pluginFile, '// mutated by older tool\n', 'utf8');
    assert.equal(healMutatedPluginFileIfNeeded(pluginFile), true);
    assert.equal(fs.readFileSync(pluginFile, 'utf8'), samplePluginSrc);
    assert.equal(healMutatedPluginFileIfNeeded(pluginFile), false);

    // 5. Runtime saveSync bridge: capture-phase load attaches PluginManager.parameters currentScript fallback
    //    AND forwardBootError attributes errors to real plugin file (not __r18_save_sync.js)
    const syncCode = renderSaveSyncBridgeJs('test-5c09', 'MZ', 'inst-1');
    const posted: Array<Record<string, unknown>> = [];
    const docLoadListeners: Array<() => void> = [];
    const winErrorListeners: Array<(ev: Record<string, unknown>) => void> = [];
    const timers: Array<ReturnType<typeof setInterval>> = [];

    const mockDoc: Record<string, unknown> = {
      currentScript: {
        src: 'http://127.0.0.1:3000/game/test-5c09/js/plugins/villaA_AnimationTitleButtonFilter1.js',
      },
      addEventListener: (ev: string, fn: () => void) => {
        if (ev === 'load') docLoadListeners.push(fn);
      },
      removeEventListener: () => {},
      getElementById: () => null,
    };
    const mockWin: Record<string, unknown> = {
      location: { origin: 'http://127.0.0.1:3000' },
      parent: {
        postMessage: (msg: Record<string, unknown>) => posted.push(msg),
      },
      addEventListener: (ev: string, fn: (e: Record<string, unknown>) => void) => {
        if (ev === 'error') winErrorListeners.push(fn);
      },
    };
    const sandbox: Record<string, unknown> = {
      window: mockWin,
      document: mockDoc,
      JSON: { parse: JSON.parse, stringify: JSON.stringify },
      XMLHttpRequest: class {
        status = 200;
        responseText = JSON.stringify({ engine: 'MZ', ext: '.rmmzsave', slots: {} });
        open() {}
        setRequestHeader() {}
        send() {}
      },
      fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
      setTimeout,
      clearTimeout,
      setInterval: (fn: () => void, ms: number) => {
        const id = setInterval(fn, ms);
        timers.push(id);
        return id;
      },
      clearInterval,
    };
    try {
      vm.runInNewContext(syncCode, sandbox);
      assert.ok(docLoadListeners.length >= 1, 'Should register capture-phase load listener');

      // Simulate rmmz_managers.js defining PluginManager, then firing capture-phase load BEFORE PluginManager.setup!
      const pmStore: Record<string, Record<string, string>> = {
        villaa_animationtitlebuttonfilter1: { buttonSettings: '[{"id":1}]' },
        r18translator_qol: {},
      };
      mockWin.PluginManager = {
        parameters: function (name: string) {
          return pmStore[String(name || '').toLowerCase()] || {};
        },
      };
      for (const fn of docLoadListeners) fn();

      const PM = mockWin.PluginManager as { parameters: (name: string) => Record<string, string> };
      // Case A: plugin mistakenly calls PluginManager.parameters('R18Translator_QoL') due to scripts[last] shift
      const rescuedA = PM.parameters('R18Translator_QoL');
      assert.equal(rescuedA.buttonSettings, '[{"id":1}]');
      assert.deepEqual(JSON.parse(rescuedA.buttonSettings), [{ id: 1 }]);

      // Case B: plugin calls PluginManager.parameters('villaA_AnimationTitleButtonFilter') (missing '1')
      const rescuedB = PM.parameters('villaA_AnimationTitleButtonFilter');
      assert.equal(rescuedB.buttonSettings, '[{"id":1}]');

      // Case C: Error forwarded from window error event attributes real plugin source instead of __r18_save_sync.js
      const fakeErr = new SyntaxError('"undefined" is not valid JSON');
      fakeErr.stack =
        'SyntaxError: "undefined" is not valid JSON\n' +
        '    at JSON.parse (<anonymous>)\n' +
        '    at JSON.trackedJsonParse (http://127.0.0.1:3000/game/test-5c09/__r18_save_sync.js:72:30)\n' +
        '    at http://127.0.0.1:3000/game/test-5c09/js/plugins/villaA_AnimationTitleButtonFilter1.js:64:135';
      for (const fn of winErrorListeners) {
        fn({
          error: fakeErr,
          message: fakeErr.message,
          filename: 'http://127.0.0.1:3000/game/test-5c09/__r18_save_sync.js',
          lineno: 81,
          colno: 11,
        });
      }
      const errMsg = posted.find((m) => m.type === 'faptool-game-error');
      assert.ok(errMsg);
      assert.equal(
        errMsg.source,
        'http://127.0.0.1:3000/game/test-5c09/js/plugins/villaA_AnimationTitleButtonFilter1.js',
      );
      assert.equal(errMsg.line, 64);
      assert.equal(errMsg.col, 135);
    } finally {
      for (const id of timers) clearInterval(id);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2.9.6 LAN & External connectivity rewrite: physical NIC ranking, non-prefetch-burning QR pairing, proxy port normalization, and tunnel strategy fallback + live verification', async () => {
  const { listLanInterfaces, selectBestLanIp } = await import('./networkManager');
  const { explainTunnelError, getOfficialCloudflaredDownloadInfo, TunnelManager } = await import('./tunnelManager');
  const { renderPairConfirmHtml, verifySameOriginMutation } = await import('./mobileAccess');
  const { DeviceRegistry } = await import('./deviceRegistry');

  // 1. Physical Wi-Fi / Ethernet NIC ALWAYS ranks ahead of WSL, VirtualBox, Docker, APIPA, and Tailscale
  const fakeNets = {
    'vEthernet (WSL)': [{ address: '172.25.112.1', netmask: '255.255.240.0', family: 'IPv4' as const, mac: '00:15:5d:00:00:01', internal: false, cidr: '172.25.112.1/20' }],
    'VirtualBox Host-Only Network': [{ address: '192.168.56.1', netmask: '255.255.255.0', family: 'IPv4' as const, mac: '0a:00:27:00:00:00', internal: false, cidr: '192.168.56.1/24' }],
    'docker0': [{ address: '172.17.0.1', netmask: '255.255.0.0', family: 'IPv4' as const, mac: '02:42:ac:11:00:01', internal: false, cidr: '172.17.0.1/16' }],
    'Tailscale': [{ address: '100.88.12.34', netmask: '255.192.0.0', family: 'IPv4' as const, mac: '00:00:00:00:00:00', internal: false, cidr: '100.88.12.34/10' }],
    'Bluetooth Network Connection': [{ address: '169.254.80.12', netmask: '255.255.0.0', family: 'IPv4' as const, mac: '00:00:00:00:00:02', internal: false, cidr: '169.254.80.12/16' }],
    'Wi-Fi': [{ address: '192.168.1.42', netmask: '255.255.255.0', family: 'IPv4' as const, mac: 'aa:bb:cc:dd:ee:ff', internal: false, cidr: '192.168.1.42/24' }],
    'Ethernet': [{ address: '10.0.0.18', netmask: '255.255.255.0', family: 'IPv4' as const, mac: 'aa:bb:cc:dd:ee:01', internal: false, cidr: '10.0.0.18/24' }],
  };

  const ranked = listLanInterfaces(fakeNets);
  assert.equal(ranked[0].ip, '192.168.1.42');
  assert.equal(ranked[0].kind, 'physical_lan');
  assert.equal(ranked[0].recommended, true);
  assert.equal(ranked[1].ip, '10.0.0.18');
  assert.equal(ranked[1].kind, 'physical_lan');
  assert.equal(ranked.find((c) => c.ip === '100.88.12.34')?.kind, 'vpn_mesh');
  assert.equal(ranked.find((c) => c.ip === '172.25.112.1')?.kind, 'virtual');
  assert.equal(ranked.find((c) => c.ip === '192.168.56.1')?.kind, 'virtual');

  // Auto-selection picks physical Wi-Fi; explicit user selection overrides cleanly
  const autoSel = selectBestLanIp('', fakeNets);
  assert.equal(autoSel.selected, '192.168.1.42');
  assert.equal(autoSel.hasPhysicalLan, true);
  const manualSel = selectBestLanIp('10.0.0.18', fakeNets);
  assert.equal(manualSel.selected, '10.0.0.18');
  // Stale saved IP automatically falls back to best physical LAN IP
  const staleSel = selectBestLanIp('192.168.99.99', fakeNets);
  assert.equal(staleSel.selected, '192.168.1.42');

  // 2. Non-prefetch-burning QR pairing: peekQrPairToken NEVER consumes token; interactive script compiles cleanly
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-pair-v296-'));
  try {
    const reg = new DeviceRegistry(path.join(tmpDir, 'devices.json'));
    const ticket = reg.issuePairingTicket('iPhone');
    // Simulate 3 link-preview GET prefetches from iOS Camera / LINE / Chrome
    assert.ok(reg.peekQrPairToken(ticket.qr_token));
    assert.ok(reg.peekQrPairToken(ticket.qr_token));
    assert.ok(reg.peekQrPairToken(ticket.qr_token));
    // Actual browser POST redemption succeeds ONCE, then replays fail
    assert.ok(reg.consumeQrPairToken(ticket.qr_token));
    assert.equal(reg.peekQrPairToken(ticket.qr_token), null);
    assert.equal(reg.consumeQrPairToken(ticket.qr_token), null);

    // Inline <script> in renderPairConfirmHtml compiles with zero SyntaxErrors
    const pairHtml = renderPairConfirmHtml(ticket.qr_token, '/lan/', { valid: true, label: 'iPhone' });
    const scriptMatches = [...pairHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scriptMatches.length, 1);
    assert.doesNotThrow(() => new Function(scriptMatches[0][1]));
    assert.ok(pairHtml.includes('/api/devices/pair_redeem_qr'));

    // 3. verifySameOriginMutation normalizes default :443 / :80 proxy ports cleanly
    assert.equal(
      verifySameOriginMutation({
        method: 'POST',
        headers: {
          origin: 'https://demo-abc.trycloudflare.com',
          'x-forwarded-host': 'demo-abc.trycloudflare.com:443',
        },
      } as unknown as import('express').Request),
      true,
    );
    assert.equal(
      verifySameOriginMutation({
        method: 'POST',
        headers: {
          origin: 'http://192.168.1.42',
          host: '192.168.1.42:80',
        },
      } as unknown as import('express').Request),
      true,
    );
    assert.equal(
      verifySameOriginMutation({
        method: 'POST',
        headers: {
          origin: 'https://evil.example.com',
          'x-forwarded-host': 'demo-abc.trycloudflare.com:443',
        },
      } as unknown as import('express').Request),
      false,
    );

    // 4. TunnelManager error translation, official download map, and automatic strategy fallback + live probe verification
    assert.ok(explainTunnelError('failed to request quick tunnel: 429 Too Many Requests').includes('限流'));
    assert.ok(explainTunnelError('lookup api.trycloudflare.com: no such host').includes('DNS'));
    assert.equal(
      getOfficialCloudflaredDownloadInfo('win32', 'x64')?.url,
      'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe',
    );
    assert.equal(
      getOfficialCloudflaredDownloadInfo('linux', 'x64')?.url,
      'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64',
    );

    // Create a cross-platform Node script (works identically on Windows CI, macOS, and Linux)
    // that fails on --protocol http2 and succeeds on --protocol quic
    const { spawn } = await import('node:child_process');
    const fakeScript = path.join(tmpDir, 'fake-cloudflared.cjs');
    fs.writeFileSync(
      fakeScript,
      [
        'if (process.argv.includes("http2")) {',
        '  console.error("ERR failed to dial edge: context deadline exceeded");',
        '  process.exit(1);',
        '}',
        'console.error("INF +------------------------------------------------------------+");',
        'console.error("INF |  https://fallback-quic-test.trycloudflare.com            |");',
        'console.error("INF +------------------------------------------------------------+");',
        'setTimeout(() => process.exit(0), 15000);',
      ].join('\n'),
      'utf8',
    );

    const mgr = new TunnelManager({
      installRoot: tmpDir,
      appRoot: tmpDir,
      dataDir: tmpDir,
      env: { FAPTOOL_CLOUDFLARED_PATH: fakeScript },
    });

    let probeCalls = 0;
    const status = await mgr.start(3000, {
      instanceShort: 'ft_test12345',
      autoDownload: false,
      timeoutMs: 6000,
      spawnFn: (_cmd, args) =>
        spawn(process.execPath, [fakeScript, ...args], {
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
      probeFn: async (url, inst) => {
        probeCalls++;
        assert.equal(url, 'https://fallback-quic-test.trycloudflare.com');
        assert.equal(inst, 'ft_test12345');
        // Simulate DNS taking 1 retry before resolving
        if (probeCalls === 1) {
          return {
            url: `${url}/api/connect/ping`,
            reachable: false,
            status_code: 0,
            latency_ms: null,
            instance_matched: false,
            error: 'ENOTFOUND',
          };
        }
        return {
          url: `${url}/api/connect/ping`,
          reachable: true,
          status_code: 200,
          latency_ms: 42,
          instance_matched: true,
          error: '',
        };
      },
    });
    try {
      assert.equal(status.running, true);
      assert.equal(status.verified, true);
      assert.equal(status.protocol_used, 'quic-v4');
      assert.equal(status.url, 'https://fallback-quic-test.trycloudflare.com');
      assert.equal(status.latency_ms, 42);
      assert.equal(probeCalls, 2);
    } finally {
      const stopped = mgr.stop();
      assert.equal(stopped.running, false);
      assert.equal(stopped.phase, 'idle');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Unity WebGL cloud-play only: WebGL detection, clean cloud play shell, and complete removal of Unity translation/BepInEx/XUnity', async () => {
  const {
    discoverUnityWebGlGames,
    inspectUnityWebGlGame,
    isUnityWebGlDir,
    isUnityWebGlEngine,
  } = await import('./unityParser');
  const { detectEngine, findWebRoot, GameLibrary, readGameTitle } = await import('./library');
  const { renderPlayShellHtml, renderPortalHtml } = await import('./lanPortal');
  const { protectControlCodes } = await import('./controlCodes');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-unity-cloud-'));
  try {
    // 1. Unity WebGL fixture (supported for cloud play)
    const webglDir = path.join(tmpRoot, 'WebGlDemo');
    fs.mkdirSync(path.join(webglDir, 'Build'), { recursive: true });
    fs.writeFileSync(
      path.join(webglDir, 'index.html'),
      '<html><head><title>Unity WebGL Player | StarGarden</title></head><body><canvas id="unity-canvas"></canvas></body></html>',
      'utf8',
    );
    fs.writeFileSync(path.join(webglDir, 'Build', 'StarGarden.wasm.gz'), 'mock');

    // 2. Desktop Unity IL2CPP fixture (MUST NOT be detected or treated as translatable)
    const il2cppDir = path.join(tmpRoot, 'DesktopIl2Cpp');
    fs.mkdirSync(path.join(il2cppDir, 'DesktopIl2Cpp_Data', 'il2cpp_data'), { recursive: true });
    fs.writeFileSync(path.join(il2cppDir, 'GameAssembly.dll'), 'mock');

    const webglInfo = inspectUnityWebGlGame(webglDir);
    assert.ok(webglInfo);
    assert.equal(webglInfo.engine, 'Unity-WebGL');
    assert.equal(webglInfo.title, 'StarGarden');
    assert.equal(isUnityWebGlDir(webglDir), true);
    assert.equal(isUnityWebGlEngine('Unity-WebGL'), true);
    assert.equal(isUnityWebGlEngine('MZ'), false);

    assert.equal(detectEngine(webglDir), 'Unity-WebGL');
    assert.equal(readGameTitle(webglDir), 'StarGarden');
    assert.equal(findWebRoot(webglDir), webglDir);

    // Desktop Unity MUST be ignored
    assert.equal(inspectUnityWebGlGame(il2cppDir), null);
    assert.equal(isUnityWebGlDir(il2cppDir), false);
    assert.equal(detectEngine(il2cppDir), 'Unknown');

    const discovered = discoverUnityWebGlGames([tmpRoot], 2);
    assert.equal(discovered.length, 1);
    assert.equal(discovered[0].engine, 'Unity-WebGL');
    assert.equal(discovered[0].name, 'StarGarden');

    // 3. Portal card & dedicated Unity WebGL cloud play shell
    const lib = new GameLibrary(path.join(tmpRoot, 'library.json'), path.join(tmpRoot, 'covers'));
    const entry = lib.registerGame(webglDir);
    assert.equal(entry.engine, 'Unity-WebGL');

    const portalHtml = renderPortalHtml(lib, 'http://192.168.1.10:3000/lan/');
    assert.ok(portalHtml.includes('StarGarden'));
    assert.ok(portalHtml.includes('Unity WebGL'));
    assert.ok(portalHtml.includes(`/play/${entry.id}/`));
    assert.equal(portalHtml.includes('XUnity'), false);
    assert.equal(portalHtml.includes('限 PC 執行'), false);

    const webglShell = renderPlayShellHtml(entry.id, entry.title, { engine: 'Unity-WebGL' });
    assert.ok(webglShell.includes(`/game/${entry.id}/`));
    assert.ok(webglShell.includes('id="outer-qol"'));
    assert.ok(webglShell.includes('id="vpad-layer"'));
    assert.equal(webglShell.includes('__r18_save_sync.js'), false);

    const rpgShell = renderPlayShellHtml('rpg_demo', 'RPG Demo', { engine: 'MZ', initialSaveCount: 2 });
    assert.ok(rpgShell.includes('/game/rpg_demo/'));
    assert.ok(rpgShell.includes('id="outer-qol"'));

    // 4. Verify all Unity translation / BepInEx / XUnity code & routes are completely removed
    const repoRoot = path.resolve(process.cwd());
    assert.equal(fs.existsSync(path.join(repoRoot, 'src', 'lib', 'unityBridge.ts')), false);

    const serverSrc = fs.readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
    assert.equal(serverSrc.includes('/api/unity/'), false);
    assert.equal(serverSrc.includes('unityBridge'), false);
    assert.equal(/xunity|bepinex/i.test(serverSrc), false);

    const htmlSrc = fs.readFileSync(path.join(repoRoot, 'web_ui', 'index.html'), 'utf8');
    assert.equal(htmlSrc.includes('unity-bridge-panel'), false);
    assert.equal(htmlSrc.includes('/api/unity/'), false);
    assert.equal(/xunity|bepinex|launchUnityExe/i.test(htmlSrc), false);

    // 5. Verify controlCodes remains pure RPG Maker MV/MZ
    const rpgProtected = protectControlCodes('\\C[2]勇者\\N[1]\\C[0]');
    assert.ok(rpgProtected.tags.includes('\\C[2]'));
    assert.ok(rpgProtected.tags.includes('\\N[1]'));
    const htmlNotMasked = protectControlCodes('<color=#ff88cc>{playerName}</color>');
    assert.equal(htmlNotMasked.tags.length, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('ADV nukige engines (KiriKiri + XP3, TyranoScript, RenPy, Artemis): extract, protect tags, patch UTF-16LE/patch.xp3, portal, and restore', async () => {
  const {
    inspectXp3Archive,
    extractXp3EntryBytes,
    writeXp3Archive,
    XP3_MAGIC,
  } = await import('./xp3Archive');
  const {
    inspectAdvGame,
    extractAdvEntries,
    extractAdvTerms,
    patchAdvGame,
    restoreAdvGame,
    collectAdvPatchFilesForZip,
    decodeScriptBuffer,
  } = await import('./advParser');
  const { protectControlCodes, restoreControlCodes } = await import('./controlCodes');
  const { validateTranslation } = await import('./qualityGuard');
  const { detectEngine, findWebRoot, readGameTitle, GameLibrary } = await import('./library');
  const { renderPlayShellHtml, renderPortalHtml } = await import('./lanPortal');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-adv-engines-'));
  try {
    // 1. XP3 round-trip & encrypted-header guard
    const rawXp3Path = path.join(tmpRoot, 'test_pack.xp3');
    writeXp3Archive(rawXp3Path, [
      {
        name: 'scenario/scene1.ks',
        data: Buffer.from('*start\r\n[ruby text="かんじ"]漢字[endruby]のテストです。[p]\r\n', 'utf16le'),
      },
    ]);
    const parsedPack = inspectXp3Archive(rawXp3Path);
    assert.equal(parsedPack.valid, true);
    assert.equal(parsedPack.hasEncryptedHeader, false);
    assert.equal(parsedPack.entries.length, 1);
    const extracted = extractXp3EntryBytes(rawXp3Path, parsedPack.entries[0]);
    assert.ok(extracted);
    assert.ok(decodeScriptBuffer(extracted).text.includes('漢字[endruby]のテストです'));

    // Encrypted / corrupted XP3 index offset beyond EOF should NOT crash
    const encXp3 = path.join(tmpRoot, 'enc.xp3');
    const badBuf = Buffer.alloc(32, 0xaa);
    XP3_MAGIC.copy(badBuf, 0);
    badBuf.writeBigUInt64LE(0xffffffffn, 11);
    fs.writeFileSync(encXp3, badBuf);
    const encInspect = inspectXp3Archive(encXp3);
    assert.equal(encInspect.valid, false);
    assert.equal(encInspect.hasEncryptedHeader, true);

    // 2. KiriKiri (Miel / Black Lilith): loose .ks + unencrypted scenario.xp3 +Config.tjs
    const krDir = path.join(tmpRoot, 'BlackLilithWork');
    fs.mkdirSync(path.join(krDir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(krDir, 'Config.tjs'), ';System.title = "黒騎士姫の調教記録";\n', 'utf8');
    // Loose UTF-8 / UTF-16LE script with inline [ruby] and pause tags
    fs.writeFileSync(
      path.join(krDir, 'data', 'first.ks'),
      '*label1\r\n[cm]\r\n[ruby text="せいし"]精子[endruby]が熱い……！[l][r]\r\n;comment ignored\r\n[link target="*yes"]はい、従います[endlink]\r\n',
      'utf8',
    );
    // Packaged script inside scenario.xp3
    writeXp3Archive(path.join(krDir, 'scenario.xp3'), [
      {
        name: 'epilogue.ks',
        data: Buffer.concat([
          Buffer.from([0xff, 0xfe]),
          Buffer.from('「もう許して……！」[p]\r\n', 'utf16le'),
        ]),
      },
    ]);

    const krInspect = inspectAdvGame(krDir);
    assert.ok(krInspect);
    assert.equal(krInspect.engine, 'KiriKiri');
    assert.equal(krInspect.looseScriptFiles.length, 1);
    assert.equal(krInspect.unencryptedXp3Files.length, 1);
    assert.equal(krInspect.xp3ScriptCount, 1);
    assert.equal(detectEngine(krDir), 'KiriKiri');
    assert.equal(readGameTitle(krDir), '黒騎士姫の調教記録');

    const krEntries = extractAdvEntries(krDir);
    assert.equal(krEntries.length, 3);
    assert.equal(krEntries[0].engineMode, 'adv');
    assert.ok(krEntries.some((e) => e.text === '[ruby text="せいし"]精子[endruby]が熱い……！'));
    assert.ok(krEntries.some((e) => e.text === 'はい、従います'));
    assert.ok(krEntries.some((e) => e.text === '「もう許して……！」'));

    // ADV control codes + furigana must pass quality guard cleanly
    const maskedAdv = protectControlCodes('[ruby text="せいし"]精子[endruby]が熱い……！', 'adv');
    assert.ok(maskedAdv.tags.includes('[ruby text="せいし"]'));
    assert.ok(maskedAdv.tags.includes('[endruby]'));
    const restoredAdv = restoreControlCodes(maskedAdv.masked.replace('が熱い……！', '好燙……！'), maskedAdv.tags);
    assert.equal(restoredAdv, '[ruby text="せいし"]精子[endruby]好燙……！');
    assert.equal(validateTranslation('[ruby text="せいし"]精子[endruby]が熱い……！', restoredAdv).ok, true);

    const krPatch = patchAdvGame(krDir, {
      '[ruby text="せいし"]精子[endruby]が熱い……！': '[ruby text="せいし"]精液[endruby]好燙……！',
      'はい、従います': '是，我服從',
      '「もう許して……！」': '「快饒了我吧……！」',
    });
    assert.equal(krPatch.engine, 'KiriKiri');
    assert.equal(krPatch.files_modified, 2);
    assert.equal(krPatch.strings_replaced, 3);
    assert.equal(krPatch.patch_xp3, 'patch.xp3');
    assert.ok(fs.existsSync(path.join(krDir, 'patch.xp3')));

    // Loose .ks must now have UTF-16LE FF FE BOM
    const patchedLooseBytes = fs.readFileSync(path.join(krDir, 'data', 'first.ks'));
    assert.equal(patchedLooseBytes[0], 0xff);
    assert.equal(patchedLooseBytes[1], 0xfe);
    assert.ok(decodeScriptBuffer(patchedLooseBytes).text.includes('[link target="*yes"]是，我服從[endlink]'));

    // patch.xp3 must contain UTF-16LE BOM epilogue.ks (and auto-injected Override.tjs)
    const patchArchive = inspectXp3Archive(path.join(krDir, 'patch.xp3'));
    assert.equal(patchArchive.valid, true);
    const epilogueEntry = patchArchive.entries.find((e) => e.name.toLowerCase().endsWith('epilogue.ks'));
    assert.ok(epilogueEntry, 'patch.xp3 must contain translated epilogue.ks');
    const patchedXp3Entry = extractXp3EntryBytes(path.join(krDir, 'patch.xp3'), epilogueEntry);
    assert.ok(patchedXp3Entry);
    assert.equal(patchedXp3Entry[0], 0xff);
    assert.equal(patchedXp3Entry[1], 0xfe);
    assert.ok(decodeScriptBuffer(patchedXp3Entry).text.includes('「快饒了我吧……！」[p]'));

    // Zip collector picks modified files + patch.xp3 and idempotent re-extraction keeps original source lines
    const zipFiles = collectAdvPatchFilesForZip(krDir);
    assert.ok(zipFiles.some((f) => f.relPath === 'patch.xp3'));
    assert.ok(zipFiles.some((f) => f.relPath === 'data/first.ks'));
    assert.equal(extractAdvEntries(krDir).length, 3);

    // Restore removes patch.xp3 and restores original loose .ks
    const krRestore = restoreAdvGame(krDir);
    assert.equal(krRestore.ok, true);
    assert.equal(krRestore.files_restored, 2);
    assert.ok(krRestore.removed_archives >= 1);
    assert.equal(fs.existsSync(path.join(krDir, 'patch.xp3')), false);
    assert.ok(fs.readFileSync(path.join(krDir, 'data', 'first.ks'), 'utf8').includes('はい、従います'));

    // 3. TyranoScript (HTML5 cloud-playable ADV)
    const tyDir = path.join(tmpRoot, 'TyranoNukige');
    fs.mkdirSync(path.join(tyDir, 'tyrano'), { recursive: true });
    fs.mkdirSync(path.join(tyDir, 'data', 'scenario'), { recursive: true });
    fs.mkdirSync(path.join(tyDir, 'data', 'system'), { recursive: true });
    fs.writeFileSync(path.join(tyDir, 'index.html'), '<html><head><title>TyranoDemo</title></head><body></body></html>', 'utf8');
    fs.writeFileSync(path.join(tyDir, 'data', 'system', 'Config.tjs'), ';System.title = 蜜愛シスター;\n', 'utf8');
    fs.writeFileSync(
      path.join(tyDir, 'data', 'scenario', 'scene1.ks'),
      '#アリサ\n[iscript]\nwindow.secret = "not_text";\n[endscript]\n今日はよろしくお願いします。[p]\n[glink color="pink" text="部屋へ行く" target="*room"]\n',
      'utf8',
    );
    assert.equal(detectEngine(tyDir), 'TyranoScript');
    assert.equal(findWebRoot(tyDir), tyDir);
    assert.equal(readGameTitle(tyDir), '蜜愛シスター');
    const tyEntries = extractAdvEntries(tyDir);
    assert.deepEqual(
      tyEntries.map((e) => e.text),
      ['アリサ', '今日はよろしくお願いします。', '部屋へ行く'],
    );
    assert.ok(extractAdvTerms(tyDir).includes('アリサ'));
    const tyPatch = patchAdvGame(tyDir, {
      アリサ: '愛麗莎',
      '今日はよろしくお願いします。': '今天請多多指教。',
      部屋へ行く: '前往房間',
    });
    assert.equal(tyPatch.strings_replaced, 3);
    assert.ok(fs.readFileSync(path.join(tyDir, 'data', 'scenario', 'scene1.ks'), 'utf8').includes('#愛麗莎'));
    assert.ok(fs.readFileSync(path.join(tyDir, 'data', 'scenario', 'scene1.ks'), 'utf8').includes('window.secret = "not_text";'));

    const lib = new GameLibrary(path.join(tmpRoot, 'lib.json'), path.join(tmpRoot, 'covers'));
    const tyLib = lib.registerGame(tyDir, { cachedCount: 3 });
    const krLib = lib.registerGame(krDir, { cachedCount: 3 });
    const portalHtml = renderPortalHtml(lib, 'http://192.168.1.5:3000/lan/');
    assert.ok(portalHtml.includes(`/play/${tyLib.id}/`));
    assert.ok(portalHtml.includes(`/play/${krLib.id}/`), 'KiriKiri desktop ADV is now remotely playable via /play/:gid/');
    const tyShell = renderPlayShellHtml(tyLib.id, tyLib.title, { engine: 'TyranoScript' });
    assert.ok(tyShell.includes(`/game/${tyLib.id}/`));
    assert.ok(tyShell.includes('vpad-layer'), 'TyranoScript shares consistent virtual gamepad and QoL HUD');

    // 4. Ren'Py (.rpy)
    const rpDir = path.join(tmpRoot, 'RenpyTitle');
    fs.mkdirSync(path.join(rpDir, 'renpy'), { recursive: true });
    fs.mkdirSync(path.join(rpDir, 'game', 'tl', 'english'), { recursive: true });
    fs.writeFileSync(path.join(rpDir, 'game', 'tl', 'english', 'skip.rpy'), '    "Should Be Skipped"\n', 'utf8');
    fs.writeFileSync(
      path.join(rpDir, 'game', 'script.rpy'),
      [
        'define m = Character("美咲", color="#ff99aa")',
        'label start:',
        '    scene bg room.png',
        '    python:',
        '        secret = "PythonCodeSkip"',
        '    m "{b}[player]{/b}、もっと近くに来て…♥"',
        '    menu:',
        '        "抱きしめる":',
        '            jump hug',
      ].join('\n'),
      'utf8',
    );
    assert.equal(detectEngine(rpDir), 'RenPy');
    const rpEntries = extractAdvEntries(rpDir);
    assert.deepEqual(
      rpEntries.map((e) => e.text),
      ['美咲', '{b}[player]{/b}、もっと近くに来て…♥', '抱きしめる'],
    );
    const rpMasked = protectControlCodes('{b}[player]{/b}、もっと近くに来て…♥', 'adv');
    assert.ok(rpMasked.tags.includes('{b}'));
    assert.ok(rpMasked.tags.includes('[player]'));
    assert.ok(rpMasked.tags.includes('{/b}'));
    const rpPatch = patchAdvGame(rpDir, {
      美咲: '美咲(中)',
      '{b}[player]{/b}、もっと近くに来て…♥': '{b}[player]{/b}，再靠過來一點嘛…♥',
      抱きしめる: '緊緊抱住她',
    });
    assert.equal(rpPatch.strings_replaced, 3);
    assert.ok(fs.readFileSync(path.join(rpDir, 'game', 'script.rpy'), 'utf8').includes('secret = "PythonCodeSkip"'));
    assert.ok(fs.readFileSync(path.join(rpDir, 'game', 'script.rpy'), 'utf8').includes('緊緊抱住她'));
    assert.equal(restoreAdvGame(rpDir).ok, true);

    // 5. Artemis (.ast)
    const artDir = path.join(tmpRoot, 'ArtemisWork');
    fs.mkdirSync(path.join(artDir, 'script'), { recursive: true });
    fs.writeFileSync(
      path.join(artDir, 'script', 's01.ast'),
      [
        'block_00001 = {',
        '  {"bg", file="bg01.png"},',
        '  name = {',
        '    "紗奈",',
        '  },',
        '  ja = {',
        '    {',
        '      "「もう、我慢できないんですか？」",',
        '    },',
        '  },',
        '  select = {',
        '    { "このまま続ける" },',
        '  },',
        '}',
      ].join('\n'),
      'utf8',
    );
    assert.equal(detectEngine(artDir), 'Artemis');
    const artEntries = extractAdvEntries(artDir);
    assert.deepEqual(
      artEntries.map((e) => e.text),
      ['紗奈', '「もう、我慢できないんですか？」', 'このまま続ける'],
    );
    const artPatch = patchAdvGame(artDir, {
      '「もう、我慢できないんですか？」': '「已經、忍不住了嗎？」',
      このまま続ける: '就這樣繼續',
    });
    assert.equal(artPatch.strings_replaced, 2);
    const patchedAst = fs.readFileSync(path.join(artDir, 'script', 's01.ast'), 'utf8');
    assert.ok(patchedAst.includes('file="bg01.png"'));
    assert.ok(patchedAst.includes('「已經、忍不住了嗎？」'));
    assert.equal(restoreAdvGame(artDir).ok, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v2.9.9 system-wide audit regressions: ADV parser edge cases, restore path confinement, UI CSS/JS/mobile integrity, and server safeguards', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-audit-'));
  try {
    // 1. Ren'Py double-backslash literal (\\n must stay literal \n, not corrupt into real newline)
    const rpDir = path.join(tmpRoot, 'RenpyEscapeTest');
    fs.mkdirSync(path.join(rpDir, 'renpy'), { recursive: true });
    fs.mkdirSync(path.join(rpDir, 'game'), { recursive: true });
    fs.writeFileSync(
      path.join(rpDir, 'game', 'script.rpy'),
      'label start:\n    "改行\\nと\\\\nのテスト"\n',
      'utf8',
    );
    const rpEntries = extractAdvEntries(rpDir);
    assert.equal(rpEntries.length, 1);
    assert.equal(rpEntries[0].text, '改行\nと\\nのテスト');

    // 2. KiriKiri/TyranoScript column-0 directive character guard on translated plain dialogue
    const ksDir = path.join(tmpRoot, 'KsDirectiveGuard');
    fs.mkdirSync(path.join(ksDir, 'data'), { recursive: true });
    fs.writeFileSync(path.join(ksDir, 'krkr.exe'), 'MZ', 'utf8');
    fs.writeFileSync(
      path.join(ksDir, 'data', 'first.ks'),
      '普通のセリフだ[p]\n',
      'utf8',
    );
    patchAdvGame(ksDir, { '普通のセリフだ': ';危險的開頭台詞' });
    const patchedKs = decodeScriptBuffer(fs.readFileSync(path.join(ksDir, 'data', 'first.ks'))).text;
    assert.ok(patchedKs.includes('\u3000;危險的開頭台詞[p]'), 'Leading semicolon on plain dialogue must be guarded');

    // 3. restoreAdvGame must refuse path traversal entries in manifest.json
    const outsideVictim = path.join(tmpRoot, 'outside_victim.txt');
    fs.writeFileSync(outsideVictim, 'DO_NOT_DELETE', 'utf8');
    const manifestPath = path.join(ksDir, 'faptool_adv_backup', 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.createdFiles.push('../outside_victim.txt');
    manifest.patchedFiles.push('../outside_victim.txt');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');
    const resRestore = restoreAdvGame(ksDir);
    assert.equal(resRestore.ok, true);
    assert.equal(fs.existsSync(outsideVictim), true, 'File outside game root must never be deleted by restoreAdvGame');

    // 4. Web UI CSS/JS/Mobile integrity checks across modular files
    const webUiMod = readModularWebUi();
    const cssDefs = new Set([...webUiMod.combined.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]));
    const cssUses = new Set([...webUiMod.combined.matchAll(/var\((--[a-zA-Z0-9_-]+)\)/g)].map((m) => m[1]));
    const missingCssVars = [...cssUses].filter((u) => !cssDefs.has(u));
    assert.deepEqual(missingCssVars, [], `Undefined CSS variables found: ${missingCssVars.join(', ')}`);

    // Modular JS files must compile cleanly
    assert.ok(webUiMod.jsFiles.length >= 6);
    for (const [fname, code] of webUiMod.jsFiles) {
      assert.doesNotThrow(() => new Function(code), `Modular script web_ui/js/${fname} must be valid JS`);
    }

    // No double-quote JSON.stringify collisions in inline HTML event handlers
    assert.equal(/on[a-z]+="[^"]*JSON\.stringify/.test(webUiMod.combined), false);
    assert.ok(webUiMod.combined.includes('function jsAttr('));
    assert.ok(webUiMod.combined.includes('e.pointerType === "touch"'));
    assert.equal(webUiMod.combined.includes('class="log-box"'), false);

    // 5. LAN Portal mobile cloud-play touch target & fullscreen toast check
    const cloudShell = renderPlayShellHtml('g1', 'Demo', { engine: 'Unity-WebGL' });
    assert.ok(cloudShell.includes('min-height: 44px'));
    assert.ok(cloudShell.includes('id="outer-toast"'));

    // 6. Server route config sanitization & RPGM restore library sync check
    const srv = readModularServer();
    assert.ok(srv.combined.includes('sanitizePublicConfigPatch'));
    assert.ok(srv.combined.includes('validateTranslatableGameDir'));
    assert.ok(srv.combined.includes('ctx.library.registerGame(gameDir, { hasBackup: false })'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('MV $plugins is not defined prevention: missing/Shift-JIS/UTF-16LE/corrupted plugins.js, route ordering, client guard & root error preservation', async () => {
  const vm = await import('node:vm');
  const {
    decodeTextBufferSmart,
    healPluginsJsIfNeeded,
    renderServablePluginsJs,
  } = await import('./pluginsConfig');
  const { renderSaveSyncBridgeJs } = await import('./saveSync');
  const { renderPlayShellHtml } = await import('./lanPortal');

  const runPluginsJsInVm = (code: string): unknown[] => {
    const sandbox: Record<string, unknown> = { console: { warn() {}, error() {} } };
    vm.runInNewContext(code, sandbox, { timeout: 500 });
    assert.ok(Array.isArray(sandbox.$plugins), 'Served plugins.js must define global Array $plugins');
    return JSON.parse(JSON.stringify(sandbox.$plugins)) as unknown[];
  };

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-plugins-defined-'));
  try {
    // 1. Missing js/plugins.js with js/plugins.js.bak present -> heals & serves original plugins
    const jsDir1 = path.join(tmpRoot, 'case1', 'js');
    fs.mkdirSync(jsDir1, { recursive: true });
    fs.writeFileSync(
      path.join(jsDir1, 'plugins.js.bak'),
      'var $plugins = [{"name":"OriginalPlugin","status":true,"description":"ok","parameters":{"a":"1"}}];\n',
      'utf8',
    );
    const served1 = renderServablePluginsJs(jsDir1);
    const arr1 = runPluginsJsInVm(served1) as Array<{ name: string }>;
    assert.equal(arr1.length, 1);
    assert.equal(arr1[0].name, 'OriginalPlugin');
    assert.equal(fs.existsSync(path.join(jsDir1, 'plugins.js')), true);

    // 2. Missing both js/plugins.js and js/plugins.js.bak -> serves valid empty $plugins = []
    const jsDir2 = path.join(tmpRoot, 'case2', 'js');
    fs.mkdirSync(jsDir2, { recursive: true });
    const arr2 = runPluginsJsInVm(renderServablePluginsJs(jsDir2));
    assert.deepEqual(arr2, []);

    // 3. Shift-JIS encoded js/plugins.js with 0x5C trail-byte kanji (表 = 95 5C, 能 = 94 5C)
    //    Serving this raw as UTF-8 causes SyntaxError before $plugins is assigned!
    const jsDir3 = path.join(tmpRoot, 'case3', 'js');
    fs.mkdirSync(jsDir3, { recursive: true });
    const sjisBuf = Buffer.concat([
      Buffer.from('var $plugins = [{"name":"SjisPlugin","status":true,"description":"', 'ascii'),
      Buffer.from([0x95, 0x5c, 0x94, 0x5c]), // "表能" in Shift-JIS (both end in 0x5C backslash!)
      Buffer.from('","parameters":{"k":"', 'ascii'),
      Buffer.from([0x95, 0x5c]), // "表" right before closing quote
      Buffer.from('"}}];\n', 'ascii'),
    ]);
    fs.writeFileSync(path.join(jsDir3, 'plugins.js'), sjisBuf);
    const served3 = renderServablePluginsJs(jsDir3);
    const arr3 = runPluginsJsInVm(served3) as Array<{ name: string; description: string; parameters: { k: string } }>;
    assert.equal(arr3.length, 1);
    assert.equal(arr3[0].name, 'SjisPlugin');
    assert.equal(arr3[0].description, '表能');
    assert.equal(arr3[0].parameters.k, '表');

    // 4. UTF-16LE (with BOM and BOM-less) js/plugins.js
    const jsDir4 = path.join(tmpRoot, 'case4', 'js');
    fs.mkdirSync(jsDir4, { recursive: true });
    const utf16Text = 'var $plugins = [{"name":"Utf16Plugin","status":true,"description":"日本語","parameters":{}}];\n';
    fs.writeFileSync(
      path.join(jsDir4, 'plugins.js'),
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Text, 'utf16le')]),
    );
    const arr4 = runPluginsJsInVm(renderServablePluginsJs(jsDir4)) as Array<{ name: string; description: string }>;
    assert.equal(arr4[0].name, 'Utf16Plugin');
    assert.equal(arr4[0].description, '日本語');
    assert.equal(decodeTextBufferSmart(Buffer.from('var $plugins = [];', 'utf16le')), 'var $plugins = [];');

    // 5. Corrupted/truncated js/plugins.js with valid .bak -> heals and serves valid $plugins
    const jsDir5 = path.join(tmpRoot, 'case5', 'js');
    fs.mkdirSync(jsDir5, { recursive: true });
    fs.writeFileSync(path.join(jsDir5, 'plugins.js'), 'var $plugins = [{"name":"Broken', 'utf8');
    fs.writeFileSync(
      path.join(jsDir5, 'plugins.js.bak'),
      'var $plugins = [{"name":"HealedPlugin","status":true,"description":"","parameters":{}}];\n',
      'utf8',
    );
    assert.equal(healPluginsJsIfNeeded(jsDir5), true);
    const arr5 = runPluginsJsInVm(renderServablePluginsJs(jsDir5)) as Array<{ name: string }>;
    assert.equal(arr5[0].name, 'HealedPlugin');

    // 6. Syntax-error js/plugins.js with NO .bak -> safe fallback var $plugins = []
    const jsDir6 = path.join(tmpRoot, 'case6', 'js');
    fs.mkdirSync(jsDir6, { recursive: true });
    fs.writeFileSync(path.join(jsDir6, 'plugins.js'), 'var $plugins = [{ broken syntax !!!', 'utf8');
    const arr6 = runPluginsJsInVm(renderServablePluginsJs(jsDir6));
    assert.deepEqual(arr6, []);

    // 7. Custom dynamic plugins.js using `const $plugins` / browser-only error -> wrapped safely
    const jsDir7 = path.join(tmpRoot, 'case7', 'js');
    fs.mkdirSync(jsDir7, { recursive: true });
    fs.writeFileSync(
      path.join(jsDir7, 'plugins.js'),
      'const $plugins = unknownBrowserOnlyApi();\n',
      'utf8',
    );
    const arr7 = runPluginsJsInVm(renderServablePluginsJs(jsDir7));
    assert.deepEqual(arr7, []);

    // 8. Server route checks: plugins.js handled BEFORE 404 check & AFTER 403 confinement, plus MV index.html safeguard
    const libRouteSrc = readModularServer().routes['libraryLan.ts'] || '';
    const idx403 = libRouteSrc.indexOf("res.status(403).send('Forbidden');");
    const idxPluginsRoute = libRouteSrc.indexOf("if (relRaw.toLowerCase() === 'js/plugins.js')");
    const idx404 = libRouteSrc.indexOf("if (!fs.existsSync(target) || !fs.statSync(target).isFile())", idx403);
    assert.ok(idx403 > 0 && idxPluginsRoute > idx403 && idx404 > idxPluginsRoute, 'js/plugins.js route must run after 403 confinement and before 404 check');
    assert.ok(libRouteSrc.includes('renderServablePluginsJs(jsDir)'));
    assert.ok(libRouteSrc.includes('<script type="text/javascript" src="js/plugins.js"></script>'));

    // 9. Client saveSync guard & LAN portal root-cause error preservation compile cleanly
    const syncJs = renderSaveSyncBridgeJs('testgid', 'MV', 'inst1');
    assert.doesNotThrow(() => new Function(syncJs), 'saveSync bridge JS must be syntactically valid');
    assert.ok(syncJs.includes('function ensurePluginsDefinedSync('));
    assert.ok(syncJs.includes('hasPluginsScriptTag'));

    const playHtml = renderPlayShellHtml('testgid', 'DemoMV', { engine: 'MV' });
    const playScripts = [...playHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.ok(playScripts.length >= 1);
    for (const m of playScripts) {
      assert.doesNotThrow(() => new Function(m[1]), 'Inline script in play shell must be valid JS');
    }
    assert.ok(playHtml.includes('var errorHistory = [];'));
    assert.ok(playHtml.includes('後續連帶錯誤'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Commercial ADV (Lilith/Miel) locale fixer & WOLF RPG Editor (v2 ANSI/Big5 + v3 UTF-8) full pipeline', async () => {
  const {
    buildKiriKiriTcFontOverrideTjs,
    patchTjsLocaleChecks,
    findPrimaryGameExe,
    buildLocaleEmulatorConfigXml,
    buildLocaleLauncherBat,
    detectMojibakeFilenames,
    LOCALE_LAUNCHER_BAT_NAME,
  } = await import('./localeFixer');
  const {
    writeXp3Archive,
    inspectXp3Archive,
    extractXp3EntryBytes,
  } = await import('./xp3Archive');
  const {
    extractAdvEntries,
    patchAdvGame,
    restoreAdvGame,
  } = await import('./advParser');
  const {
    encodeWolfStringBytes,
    decodeWolfStringBytes,
    inspectWolfGame,
    extractWolfEntries,
    extractWolfTerms,
    patchWolfGame,
    restoreWolfGame,
    hasWolfBackup,
    collectWolfPatchFilesForZip,
    readWolfGameTitle,
  } = await import('./wolfParser');
  const { protectControlCodes, restoreControlCodes } = await import('./controlCodes');
  const { detectEngine, readGameTitle } = await import('./library');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-locale-wolf-'));
  try {
    // ---- Part A: localeFixer unit checks ----
    const overrideTjs = buildKiriKiriTcFontOverrideTjs();
    assert.ok(overrideTjs.includes('Microsoft JhengHei'));
    assert.ok(overrideTjs.includes('typeof kag !== "undefined"'));
    assert.ok(overrideTjs.includes('try {'));

    const tjsRaw = [
      'if (System.getUserDefaultLCID() != 0x0411) {',
      '  System.inform("日本語版Windowsでのみ動作します。");',
      '  System.exit();',
      '}',
      'var acp = System.getACP();',
      'var loc = System.getLocaleName();',
      'var reg = System.readRegValue("HKEY_LOCAL_MACHINE\\\\SYSTEM\\\\CurrentControlSet\\\\Control\\\\Nls\\\\Language\\\\Default");',
    ].join('\n');
    const tjsPatched = patchTjsLocaleChecks(tjsRaw);
    assert.ok(tjsPatched.replacements >= 4);
    assert.ok(tjsPatched.patched.includes('0x0411'));
    assert.ok(tjsPatched.patched.includes('932'));
    assert.ok(tjsPatched.patched.includes('"ja_JP"'));
    assert.ok(tjsPatched.patched.includes('"0411"'));
    assert.ok(!tjsPatched.patched.includes('System.getUserDefaultLCID()'));

    const leXml = buildLocaleEmulatorConfigXml('LilithGame.exe');
    assert.ok(leXml.includes('<Location>ja-JP</Location>'));
    assert.ok(leXml.includes('<RedirectRegistry>true</RedirectRegistry>'));
    assert.ok(leXml.includes('<HookUILanguageAPI>true</HookUILanguageAPI>'));

    const bat = buildLocaleLauncherBat('LilithGame.exe', 'C:\\Tools\\LE\\LEProc.exe');
    assert.ok(bat.includes('LilithGame.exe'));
    assert.ok(bat.includes('LEProc.exe'));

    // ---- Part B: Commercial KiriKiri (Lilith/Miel) end-to-end locale fix + restore ----
    const krDir = path.join(tmpRoot, 'LilithDemo');
    fs.mkdirSync(krDir, { recursive: true });
    fs.writeFileSync(path.join(krDir, 'unins000.exe'), Buffer.alloc(128));
    fs.writeFileSync(path.join(krDir, 'config.exe'), Buffer.alloc(128));
    fs.writeFileSync(path.join(krDir, 'LilithGame.exe'), Buffer.alloc(4096));
    // Also create Big5 & CP1252 mojibake filenames to test detection
    fs.writeFileSync(path.join(krDir, '僀儐乽.txt'), 'test', 'utf8');
    fs.writeFileSync(path.join(krDir, 'É_É~ü[.txt'), 'test', 'utf8');
    assert.equal(path.basename(findPrimaryGameExe(krDir) || ''), 'LilithGame.exe');
    const detectedMoji = detectMojibakeFilenames(krDir);
    assert.ok(detectedMoji.includes('僀儐乽.txt'));
    assert.ok(detectedMoji.includes('É_É~ü[.txt'));

    const ksRaw = '*start\n@cm\n対魔忍の任務を開始します。[l][r]\n';
    writeXp3Archive(path.join(krDir, 'data.xp3'), [
      { name: 'scenario/scene01.ks', data: Buffer.from(ksRaw, 'utf8') },
      { name: 'startup.tjs', data: Buffer.from(tjsRaw, 'utf8') },
    ]);

    const krEntries = extractAdvEntries(krDir);
    assert.ok(krEntries.some((e) => e.text.includes('対魔忍の任務を開始します。')));
    const krMap: Record<string, string> = {};
    for (const e of krEntries) {
      krMap[e.text] = e.text.replace('対魔忍の任務を開始します。', '對魔忍任務現在開始。');
    }

    const krStats = patchAdvGame(krDir, krMap, { createBackup: true, applyLocaleFix: true });
    assert.equal(krStats.engine, 'KiriKiri');
    assert.equal(krStats.locale_fixed, true);
    assert.equal(krStats.override_tjs_applied, true);
    assert.ok((krStats.tjs_locale_guards_patched ?? 0) >= 1);
    assert.equal(krStats.locale_launcher, LOCALE_LAUNCHER_BAT_NAME);
    assert.equal(krStats.le_config, 'LilithGame.exe.le.config');

    // Verify patch.xp3 contents (UTF-16LE BOM script + patched startup.tjs + Override.tjs)
    const patchXp3Path = path.join(krDir, 'patch.xp3');
    assert.equal(fs.existsSync(patchXp3Path), true);
    const patchedXp3 = inspectXp3Archive(patchXp3Path);
    assert.equal(patchedXp3.valid, true);
    const patchedNames = patchedXp3.entries.map((e) => e.name.toLowerCase());
    assert.ok(patchedNames.includes('scenario/scene01.ks'));
    assert.ok(patchedNames.includes('startup.tjs'));
    assert.ok(patchedNames.includes('override.tjs'));

    const sceneMeta = patchedXp3.entries.find((e) => e.name.toLowerCase() === 'scenario/scene01.ks')!;
    const sceneBytes = extractXp3EntryBytes(patchXp3Path, sceneMeta)!;
    assert.equal(sceneBytes[0], 0xff);
    assert.equal(sceneBytes[1], 0xfe);
    assert.ok(sceneBytes.subarray(2).toString('utf16le').includes('對魔忍任務現在開始。'));

    const startupMeta = patchedXp3.entries.find((e) => e.name.toLowerCase() === 'startup.tjs')!;
    const startupBytes = extractXp3EntryBytes(patchXp3Path, startupMeta)!;
    assert.ok(!startupBytes.subarray(2).toString('utf16le').includes('System.getUserDefaultLCID()'));

    // Verify Windows locale support files exist on disk
    assert.equal(fs.existsSync(path.join(krDir, 'LilithGame.exe.le.config')), true);
    assert.equal(fs.existsSync(path.join(krDir, LOCALE_LAUNCHER_BAT_NAME)), true);

    // Restore must clean up patch.xp3, Override.tjs, .le.config, and .bat completely!
    const krRestore = restoreAdvGame(krDir);
    assert.equal(krRestore.ok, true);
    assert.equal(fs.existsSync(patchXp3Path), false);
    assert.equal(fs.existsSync(path.join(krDir, 'Override.tjs')), false);
    assert.equal(fs.existsSync(path.join(krDir, 'LilithGame.exe.le.config')), false);
    assert.equal(fs.existsSync(path.join(krDir, LOCALE_LAUNCHER_BAT_NAME)), false);

    // ---- Part C: WOLF RPG Editor helpers & control codes ----
    const wolfProtected = protectControlCodes(
      '\\cself[0]の\\r[魔法,まほう]！\\cdb[0:1:2]ダメージ\\E\\-',
      'wolf',
    );
    assert.ok(wolfProtected.tags.length >= 4);
    assert.equal(
      restoreControlCodes(wolfProtected.masked, wolfProtected.tags),
      '\\cself[0]の\\r[魔法,まほう]！\\cdb[0:1:2]ダメージ\\E\\-',
    );

    // Zero-dependency Big5 encoder round-trip check
    const big5Buf = encodeWolfStringBytes('繁體中文測試！—「對魔忍」', 'big5');
    const big5Decoded = new TextDecoder('big5').decode(big5Buf);
    assert.ok(big5Decoded.includes('繁體中文測試'));
    assert.ok(big5Decoded.includes('對魔忍'));

    // Helper builders for synthetic WOLF RPG binary files
    const makeWolfStr = (text: string, enc: 'utf8' | 'shift_jis'): Buffer => {
      const body = encodeWolfStringBytes(text, enc);
      const lenBuf = Buffer.allocUnsafe(4);
      lenBuf.writeUInt32LE(body.length + 1, 0);
      return Buffer.concat([lenBuf, body, Buffer.from([0x00])]);
    };
    const makeWolfCmd = (intArgs: number[], strArgs: string[], enc: 'utf8' | 'shift_jis'): Buffer => {
      const numInt = Buffer.from([intArgs.length]);
      const ints = Buffer.allocUnsafe(intArgs.length * 4);
      intArgs.forEach((v, idx) => ints.writeInt32LE(v, idx * 4));
      const indentAndStrCnt = Buffer.from([0x00, strArgs.length]);
      const strs = strArgs.map((s) => makeWolfStr(s, enc));
      const moveFlag = Buffer.from([0x00]);
      return Buffer.concat([numInt, ints, indentAndStrCnt, ...strs, moveFlag]);
    };
    const makeWolfDb = (enc: 'utf8' | 'shift_jis'): Buffer => {
      const magic = Buffer.from([0x00, 0x57, 0x00, 0x00, 0x4f, 0x4c, 0x00, 0x46, 0x4d, 0x00, 0xc1]);
      const typeCount = Buffer.allocUnsafe(4);
      typeCount.writeUInt32LE(1, 0);
      const typeHdr = Buffer.allocUnsafe(9);
      typeHdr[0] = 0xfe;
      typeHdr.writeUInt32LE(0, 1);
      typeHdr.writeUInt32LE(3, 5); // 1 int field + 2 string fields (name + icon path)
      const fieldTypes = Buffer.allocUnsafe(12);
      fieldTypes.writeUInt32LE(1000, 0); // int field
      fieldTypes.writeUInt32LE(2000, 4); // string field 0 (name)
      fieldTypes.writeUInt32LE(2001, 8); // string field 1 (asset path -> must be skipped!)
      const rowCount = Buffer.allocUnsafe(4);
      rowCount.writeUInt32LE(1, 0);
      const rowInt = Buffer.allocUnsafe(4);
      rowInt.writeInt32LE(100, 0);
      const trail = Buffer.from([0xc1]);
      return Buffer.concat([
        magic,
        typeCount,
        typeHdr,
        fieldTypes,
        rowCount,
        rowInt,
        makeWolfStr('聖女の薬草', enc),
        makeWolfStr('Picture/item_herb.png', enc),
        trail,
      ]);
    };
    const makeWolfGameDat = (title: string, enc: 'utf8' | 'shift_jis'): Buffer => {
      const magic = Buffer.from([0x00, 0x57, 0x00, 0x00, 0x4f, 0x4c, 0x00, 0x46, 0x47, 0x00]);
      const padding = Buffer.alloc(16, 0);
      return Buffer.concat([magic, padding, makeWolfStr(title, enc), Buffer.alloc(16, 0)]);
    };

    // ---- Part D: WOLF RPG v2 (Shift-JIS -> Big5 TC) & v3 (UTF-8 -> UTF-8) end-to-end ----
    for (const variant of ['v2-sjis', 'v3-utf8'] as const) {
      const srcEnc = variant === 'v2-sjis' ? 'shift_jis' : 'utf8';
      const expectedOutEnc = variant === 'v2-sjis' ? 'big5' : 'utf8';
      const wolfDir = path.join(tmpRoot, `WolfGame_${variant}`);
      const basicDir = path.join(wolfDir, 'Data', 'BasicData');
      const mapDir = path.join(wolfDir, 'Data', 'MapData');
      fs.mkdirSync(basicDir, { recursive: true });
      fs.mkdirSync(mapDir, { recursive: true });
      fs.writeFileSync(path.join(wolfDir, 'Game.exe'), Buffer.alloc(2048));

      const mapBuf = Buffer.concat([
        Buffer.from('WOLFM\0\0\0', 'ascii'),
        makeWolfCmd([101], ['\\cself[0]「ここは迷宮の入口だ！」'], srcEnc),
        makeWolfCmd([102, 0x02], ['奥へ進む', '街へ戻る'], srcEnc),
        makeWolfCmd([122, 1000000, 0x00], ['勇者の剣'], srcEnc), // literal string -> extract
        makeWolfCmd([122, 1000001, 0x00], ['Picture/bg01.png'], srcEnc), // asset path -> skip
        makeWolfCmd([150, 1 << 4, 0, 0, 0, 0], ['クエスト達成'], srcEnc), // text picture -> extract
        makeWolfCmd([150, 0, 0, 0, 0, 0], ['Picture/cg_01.png'], srcEnc), // image picture -> skip
      ]);
      const origMapPath = path.join(mapDir, 'Map000.mps');
      fs.writeFileSync(origMapPath, mapBuf);
      fs.writeFileSync(path.join(basicDir, 'DataBase.dat'), makeWolfDb(srcEnc));
      fs.writeFileSync(path.join(basicDir, 'Game.dat'), makeWolfGameDat('ウディタ冒険記', srcEnc));

      assert.equal(detectEngine(wolfDir), 'WolfRPG');
      assert.equal(readWolfGameTitle(wolfDir), 'ウディタ冒険記');
      assert.equal(readGameTitle(wolfDir), 'ウディタ冒険記');

      const insp = inspectWolfGame(wolfDir);
      assert.ok(insp);
      assert.equal(insp.detectedEncoding, srcEnc);
      assert.equal(insp.unpackedDataRequired, false);

      const entries = extractWolfEntries(wolfDir);
      assert.ok(entries.every((e) => e.engineMode === 'wolf'));
      const texts = entries.map((e) => e.text);
      assert.ok(texts.includes('\\cself[0]「ここは迷宮の入口だ！」'));
      assert.ok(texts.includes('奥へ進む'));
      assert.ok(texts.includes('街へ戻る'));
      assert.ok(texts.includes('勇者の剣'));
      assert.ok(texts.includes('クエスト達成'));
      assert.ok(texts.includes('聖女の薬草'));
      assert.ok(texts.includes('ウディタ冒険記'));
      assert.ok(!texts.some((t) => t.includes('Picture/')), 'Asset paths must never be extracted');

      const terms = extractWolfTerms(wolfDir);
      assert.ok(terms.includes('聖女の薬草'));

      const wolfMap: Record<string, string> = {
        '\\cself[0]「ここは迷宮の入口だ！」': '\\cself[0]「這裡是迷宮的入口！」',
        '奥へ進む': '往深處前進',
        '街へ戻る': '返回城鎮',
        '勇者の剣': '勇者之劍',
        'クエスト達成': '任務完成',
        '聖女の薬草': '聖女藥草',
        'ウディタ冒険記': 'WOLF 冒險記',
      };

      const pStats = patchWolfGame(wolfDir, wolfMap, { createBackup: true, targetLang: '繁體中文' });
      assert.equal(pStats.encoding_used, expectedOutEnc);
      assert.ok(pStats.files_modified >= 3);
      assert.ok(pStats.strings_replaced >= 7);
      assert.equal(hasWolfBackup(wolfDir), true);
      assert.equal(fs.existsSync(path.join(wolfDir, 'Game.exe.le.config')), true);
      assert.equal(fs.existsSync(path.join(wolfDir, LOCALE_LAUNCHER_BAT_NAME)), true);

      // Verify patched binary actually contains expected encoding bytes
      const patchedMapBuf = fs.readFileSync(origMapPath);
      const expectedNeedle = encodeWolfStringBytes('往深處前進', expectedOutEnc);
      assert.ok(patchedMapBuf.includes(expectedNeedle), `Patched Map000.mps must contain ${expectedOutEnc} bytes`);
      // For v3 UTF-8, re-decoding verifies lossless round-trip
      if (variant === 'v3-utf8') {
        assert.equal(decodeWolfStringBytes(expectedNeedle).text, '往深處前進');
      }

      // Patch ZIP collector must gather patched Data files + locale launcher
      const zipFiles = collectWolfPatchFilesForZip(wolfDir);
      assert.ok(zipFiles.some((f) => f.relPath.endsWith('Map000.mps')));
      assert.ok(zipFiles.some((f) => f.relPath === LOCALE_LAUNCHER_BAT_NAME));

      // Restore must restore byte-for-byte original binary files & remove locale files!
      const rRes = restoreWolfGame(wolfDir);
      assert.equal(rRes.ok, true);
      assert.equal(hasWolfBackup(wolfDir), false);
      assert.equal(fs.readFileSync(origMapPath).equals(mapBuf), true, 'Map000.mps must restore byte-for-byte');
      assert.equal(fs.existsSync(path.join(wolfDir, LOCALE_LAUNCHER_BAT_NAME)), false);
      assert.equal(fs.existsSync(path.join(wolfDir, 'Game.exe.le.config')), false);
    }

    // ---- Part E: Packed Data.wolf archive detection ----
    const packedWolfDir = path.join(tmpRoot, 'PackedWolf');
    fs.mkdirSync(packedWolfDir, { recursive: true });
    fs.writeFileSync(path.join(packedWolfDir, 'Game.exe'), Buffer.alloc(1024));
    fs.writeFileSync(path.join(packedWolfDir, 'Data.wolf'), Buffer.from('DX\0\0dummy'));
    const packedInsp = inspectWolfGame(packedWolfDir);
    assert.ok(packedInsp);
    assert.equal(packedInsp.unpackedDataRequired, true);
    assert.equal(detectEngine(packedWolfDir), 'WolfRPG');

    // ---- Part F: Server & UI integration checks ----
    const serverSrc = readModularServer().combined;
    assert.ok(serverSrc.includes("app.get('/api/locale/status'"));
    assert.ok(serverSrc.includes("app.post('/api/locale/setup'"));
    assert.ok(serverSrc.includes("app.post('/api/locale/launch'"));
    assert.ok(serverSrc.includes('inspectWolfGame('));

    const webUiMod = readModularWebUi();
    assert.ok(webUiMod.combined.includes('function launchWithLocale('));
    assert.ok(webUiMod.combined.includes('function setupLocaleEmulator('));
    assert.ok(webUiMod.combined.includes('WOLF RPG Editor'));
    assert.ok(!/on[a-z]+\s*=\s*"[^"]*JSON\.stringify\(/i.test(webUiMod.combined));
    assert.ok(webUiMod.jsFiles.length >= 6);
    for (const [fname, code] of webUiMod.jsFiles) {
      assert.doesNotThrow(() => new Function(code), `Modular script ${fname} must compile cleanly`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('remote play-only security firewall: strict route allowlist, host/proxy trust boundaries, UI lockdown, and internal file boundary', () => {
  // 1. AI Studio preview host resolution ONLY activates in workspace mode with valid HTTPS ais-(dev|pre)-*.run.app
  assert.equal(
    resolveAiStudioPreviewHost('workspace', 'https://ais-dev-abc123.us-west1.run.app'),
    'ais-dev-abc123.us-west1.run.app',
  );
  assert.equal(
    resolveAiStudioPreviewHost('workspace', 'https://ais-pre-xyz789.asia-east1.run.app/'),
    'ais-pre-xyz789.asia-east1.run.app',
  );
  assert.equal(resolveAiStudioPreviewHost('windows_installed', 'https://ais-dev-abc123.us-west1.run.app'), '');
  assert.equal(resolveAiStudioPreviewHost('portable', 'https://ais-dev-abc123.us-west1.run.app'), '');
  assert.equal(resolveAiStudioPreviewHost('workspace', 'http://ais-dev-abc123.us-west1.run.app'), '');
  assert.equal(resolveAiStudioPreviewHost('workspace', 'https://evil.trycloudflare.com'), '');
  assert.equal(resolveAiStudioPreviewHost('workspace', undefined), '');

  // 2. Local admin vs remote caller classification
  const mkReq = (headers: Record<string, string>, remoteAddress: string) =>
    ({ headers, socket: { remoteAddress }, ip: remoteAddress } as any);

  assert.equal(isLocalAdminRequest(mkReq({ host: '127.0.0.1:3000' }, '127.0.0.1')), true);
  assert.equal(isLocalAdminRequest(mkReq({ host: 'localhost:3000' }, '::1')), true);
  // LAN client (even with spoofed localhost Host header) MUST be treated as remote
  assert.equal(isLocalAdminRequest(mkReq({ host: '192.168.1.50:3000' }, '192.168.1.88')), false);
  assert.equal(isLocalAdminRequest(mkReq({ host: '127.0.0.1:3000' }, '192.168.1.88')), false);
  // Local loopback with ANY proxy / tunnel header MUST be treated as remote
  assert.equal(
    isLocalAdminRequest(mkReq({ host: '127.0.0.1:3000', 'x-forwarded-for': '203.0.113.10' }, '127.0.0.1')),
    false,
  );
  assert.equal(
    isLocalAdminRequest(mkReq({ host: '127.0.0.1:3000', 'x-real-ip': '203.0.113.10' }, '127.0.0.1')),
    false,
  );
  assert.equal(
    isLocalAdminRequest(
      mkReq({ host: 'abc.trycloudflare.com', 'cf-ray': '12345', 'cf-connecting-ip': '198.51.100.7' }, '127.0.0.1'),
    ),
    false,
  );
  // AI Studio workspace preview host works ONLY when configured AND without Cloudflare Tunnel headers
  assert.equal(
    isLocalAdminRequest(
      mkReq({ host: 'ais-dev-abc123.us-west1.run.app', 'x-forwarded-for': '10.0.0.1' }, '10.0.0.2'),
      { aiStudioPreviewHost: 'ais-dev-abc123.us-west1.run.app' },
    ),
    true,
  );
  assert.equal(
    isLocalAdminRequest(
      mkReq({ host: 'ais-dev-abc123.us-west1.run.app', 'cf-ray': '12345' }, '10.0.0.2'),
      { aiStudioPreviewHost: 'ais-dev-abc123.us-west1.run.app' },
    ),
    false,
  );
  assert.equal(
    isLocalAdminRequest(
      mkReq({ host: 'ais-dev-abc123.us-west1.run.app', 'x-forwarded-for': '10.0.0.1' }, '10.0.0.2'),
      { aiStudioPreviewHost: '' },
    ),
    false,
  );

  // 3. Remote Play-Only Route Classifier: allowed playback + auth + saves routes
  const allowedCases: Array<[string, string]> = [
    ['GET', '/lan'],
    ['GET', '/lan/'],
    ['HEAD', '/lan/'],
    ['GET', '/play/abc123'],
    ['GET', '/play/abc123/'],
    ['GET', '/game/abc123/'],
    ['GET', '/game/abc123/index.html'],
    ['GET', '/game/abc123/img/pictures/%E7%AB%8B%E3%81%A1%E7%B5%B5.png'],
    ['GET', '/cover/abc123'],
    ['GET', '/api/saves/abc123'],
    ['GET', '/api/saves/abc123/bundle'],
    ['GET', '/api/saves/abc123/file1.rmmzsave'],
    ['PUT', '/api/saves/abc123/file1.rmmzsave'],
    ['DELETE', '/api/saves/abc123/file1.rmmzsave'],
    ['GET', '/api/connect/ping'],
    ['GET', '/api/auth/status'],
    ['POST', '/api/auth/login'],
    ['POST', '/api/auth/logout'],
    ['POST', '/api/devices/pair_redeem'],
    ['POST', '/api/devices/pair_redeem_qr'],
    ['GET', '/unlock'],
    ['GET', '/pair'],
    ['GET', '/manifest.webmanifest'],
    ['GET', '/sw.js'],
    ['GET', '/icons/icon.svg'],
  ];
  for (const [m, p] of allowedCases) {
    assert.equal(classifyRemotePlayOnlyRequest(m, p), 'allow', `${m} ${p} must be allowed for remote play`);
  }

  // 4. Non-portal pages must redirect to /lan/
  const redirectCases = ['/', '/index.html', '/workbench', '/settings', '/translator'];
  for (const p of redirectCases) {
    assert.equal(classifyRemotePlayOnlyRequest('GET', p), 'redirect_portal', `GET ${p} must redirect to /lan/`);
  }

  // 5. All admin/config/filesystem/translation/library/device APIs and bypass tricks must return deny_json (403)
  const deniedCases: Array<[string, string]> = [
    ['GET', '/api/config'],
    ['POST', '/api/config'],
    ['GET', '/api/fs/browse'],
    ['GET', '/api/library'],
    ['POST', '/api/library/add'],
    ['POST', '/api/library/remove'],
    ['POST', '/api/auth/pin'],
    ['POST', '/api/auth/local_recover'],
    ['GET', '/api/devices'],
    ['POST', '/api/devices/lock'],
    ['POST', '/api/devices/pair_token'],
    ['POST', '/api/devices/revoke'],
    ['POST', '/api/scan'],
    ['POST', '/api/translate/start'],
    ['POST', '/api/patch'],
    ['POST', '/api/restore'],
    ['POST', '/api/update/apply'],
    ['POST', '/api/tunnel/start'],
    ['POST', '/api/locale/launch'],
    ['GET', '/api/export_patch_zip'],
    ['GET', '/api/editor/search'],
    ['GET', '/%61pi/config'],
    ['GET', '/API/CONFIG'],
    ['GET', '/api/saves/abc/../../config'],
    ['GET', '/game/abc/../../secret.txt'],
    ['GET', '/api/config%00'],
    ['POST', '/lan/'],
    ['PUT', '/api/config'],
    ['DELETE', '/api/library/abc'],
  ];
  for (const [m, p] of deniedCases) {
    assert.equal(classifyRemotePlayOnlyRequest(m, p), 'deny_json', `${m} ${p} must be strictly denied`);
  }

  // 6. Redirect sanitization for remote unlock/pair flows
  assert.equal(sanitizeRemoteNextPath('/', true), '/lan/');
  assert.equal(sanitizeRemoteNextPath('/index.html', true), '/lan/');
  assert.equal(sanitizeRemoteNextPath('//evil.com/lan/', true), '/lan/');
  assert.equal(sanitizeRemoteNextPath('/api/config', true), '/lan/');
  assert.equal(sanitizeRemoteNextPath('/lan/', true), '/lan/');
  assert.equal(sanitizeRemoteNextPath('/play/game_123/', true), '/play/game_123/');
  assert.equal(sanitizeRemoteNextPath('/', false), '/');

  // 7. Sensitive internal FapTool files inside RPG Maker MZ webRoot must be blocked
  assert.equal(isSensitiveGameInternalPath('translations_cache.json'), true);
  assert.equal(isSensitiveGameInternalPath('faptool_profile.json'), true);
  assert.equal(isSensitiveGameInternalPath('glossary.txt'), true);
  assert.equal(isSensitiveGameInternalPath('data_backup/System.json'), true);
  assert.equal(isSensitiveGameInternalPath('www_backup/data/Actors.json'), true);
  assert.equal(isSensitiveGameInternalPath('Game.exe.le.config'), true);
  assert.equal(isSensitiveGameInternalPath('FapTool_免轉區啟動.bat'), true);
  assert.equal(isSensitiveGameInternalPath('data/System.json'), false);
  assert.equal(isSensitiveGameInternalPath('js/main.js'), false);
  assert.equal(isSensitiveGameInternalPath('img/pictures/cg01.png'), false);

  // 8. Portal HTML & Unlock/Pair HTML hide Workbench entry points for remote clients
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-remote-lock-'));
  try {
    const lib = new GameLibrary(path.join(tmpRoot, 'library.json'));
    const remotePortalHtml = renderPortalHtml(lib, 'http://192.168.1.50:3000/lan/', {
      pinProtected: true,
      remoteOnly: true,
    });
    assert.equal(remotePortalHtml.includes('href="/"'), false, 'Remote portal must never link back to Workbench (/)');
    assert.equal(remotePortalHtml.includes('>工作台<'), false, 'Remote portal must hide Workbench button');
    assert.equal(remotePortalHtml.includes('僅限遊玩'), true, 'Remote portal should display play-only badge');
    assert.equal(remotePortalHtml.includes('遠端安全遊玩模式'), true);

    const localPortalHtml = renderPortalHtml(lib, 'http://127.0.0.1:3000/lan/', {
      pinProtected: false,
      remoteOnly: false,
    });
    assert.equal(localPortalHtml.includes('href="/"'), true, 'Local portal retains Workbench link');

    const remoteUnlockHtml = renderPinUnlockHtml('/', { isDirectLocalHost: false });
    assert.equal(remoteUnlockHtml.includes('var nextUrl = "/lan/";'), true);
    assert.equal(remoteUnlockHtml.includes('window.location.assign("/lan/")'), true);

    const remotePairHtml = renderPairConfirmHtml('TOK123', '/', { valid: true, isRemote: true });
    assert.equal(remotePairHtml.includes('var nextUrl = "/lan/";'), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  // 9. Server middleware ordering check: firewall mounts BEFORE any admin/auth route
  const srv = readModularServer();
  const idxFirewall = srv.entry.indexOf('classifyRemotePlayOnlyRequest(');
  const idxAuthRegister = srv.entry.indexOf('registerAuthAndDeviceRoutes(');
  const idxConfigRegister = srv.entry.indexOf('registerConfigAndModelRoutes(');
  const idxInternalGuard = srv.combined.indexOf('isSensitiveGameInternalPath(');
  assert.ok(idxFirewall > 0, 'Remote Play-Only firewall middleware must exist in server.ts');
  assert.ok(
    idxFirewall < idxAuthRegister && idxFirewall < idxConfigRegister,
    'Firewall must execute before admin routes',
  );
  assert.ok(idxInternalGuard > 0, 'Game asset route must enforce isSensitiveGameInternalPath');
});

test('WOLF RPG automatic Data.wolf unpacker: UberWolfCli + WolfDec fallback, PE/host validation, layout normalization, archive backup & full restore', async () => {
  const {
    detectWolfUnpackTool,
    installWolfUnpackTool,
    normalizeUnpackedWolfLayout,
    unpackWolfGameArchives,
  } = await import('./wolfUnpacker');
  const {
    WOLF_BACKUP_DIR_NAME,
    encodeWolfStringBytes,
    extractWolfEntries,
    inspectWolfGame,
    patchWolfGame,
    restoreWolfGame,
  } = await import('./wolfParser');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-wolf-unpack-'));
  try {
    const toolsDir = path.join(tmpRoot, 'tools');
    fs.mkdirSync(toolsDir, { recursive: true });

    // 1. Untrusted download host MUST be rejected
    const badHostFetch = (async (url: string | URL) => {
      const s = String(url);
      if (s.includes('api.github.com')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v0.6.4',
            assets: [{ name: 'UberWolfCli.exe', browser_download_url: 'https://evil.example.com/UberWolfCli.exe' }],
          }),
          { status: 200 },
        );
      }
      return new Response('should not fetch', { status: 500 });
    }) as typeof fetch;
    await assert.rejects(
      () => installWolfUnpackTool(toolsDir, 'UberWolfCli', badHostFetch),
      /拒絕非官方 GitHub 下載來源/,
    );

    // 2. Non-PE (corrupt HTML) download MUST be rejected
    const badPeFetch = (async (url: string | URL) => {
      const s = String(url);
      if (s.includes('api.github.com')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v0.6.4',
            assets: [
              {
                name: 'UberWolfCli.exe',
                browser_download_url: 'https://github.com/Sinflower/UberWolf/releases/download/v0.6.4/UberWolfCli.exe',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('<html>404</html>', { status: 200 });
    }) as typeof fetch;
    await assert.rejects(
      () => installWolfUnpackTool(toolsDir, 'UberWolfCli', badPeFetch),
      /非有效 Windows 執行檔/,
    );

    // 3. Valid PE download succeeds and is detected by detectWolfUnpackTool
    const fakePeBuf = Buffer.alloc(32 * 1024, 0x90);
    fakePeBuf[0] = 0x4d; // 'M'
    fakePeBuf[1] = 0x5a; // 'Z'
    const goodFetch = (async (url: string | URL) => {
      const s = String(url);
      if (s.includes('/UberWolf/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v0.6.4',
            assets: [
              {
                name: 'UberWolfCli.exe',
                browser_download_url: 'https://github.com/Sinflower/UberWolf/releases/download/v0.6.4/UberWolfCli.exe',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (s.includes('/WolfDec/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v0.3.3',
            assets: [
              {
                name: 'WolfDec.exe',
                browser_download_url: 'https://github.com/Sinflower/WolfDec/releases/download/v0.3.3/WolfDec.exe',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(fakePeBuf, { status: 200 });
    }) as typeof fetch;

    const inst = await installWolfUnpackTool(toolsDir, 'UberWolfCli', goodFetch);
    assert.equal(inst.ok, true);
    assert.equal(inst.version, 'v0.6.4');
    assert.equal(fs.existsSync(inst.tool_path), true);

    const detected = detectWolfUnpackTool(toolsDir, 'win32');
    assert.equal(detected.installed, true);
    assert.equal(detected.tool, 'UberWolfCli');

    // Helper to build a minimal valid WOLF Map000.mps
    const makeWolfStr = (text: string): Buffer => {
      const body = encodeWolfStringBytes(text, 'utf8');
      const lenBuf = Buffer.allocUnsafe(4);
      lenBuf.writeUInt32LE(body.length + 1, 0);
      return Buffer.concat([lenBuf, body, Buffer.from([0x00])]);
    };
    const makeWolfCmd = (intArgs: number[], strArgs: string[]): Buffer => {
      const numInt = Buffer.from([intArgs.length]);
      const ints = Buffer.allocUnsafe(intArgs.length * 4);
      intArgs.forEach((v, idx) => ints.writeInt32LE(v, idx * 4));
      return Buffer.concat([numInt, ints, Buffer.from([0x00, strArgs.length]), ...strArgs.map(makeWolfStr), Buffer.from([0x00])]);
    };
    const validMapBuf = Buffer.concat([
      Buffer.from('WOLFM\0\0\0', 'ascii'),
      makeWolfCmd([101], ['自動解包テスト成功！']),
    ]);

    // 4. Primary UberWolfCli auto-unpack + nested Data/Data/ layout normalization + archive backup + patch + restore
    const gameDir1 = path.join(tmpRoot, 'PackedWolf1');
    fs.mkdirSync(gameDir1, { recursive: true });
    fs.writeFileSync(path.join(gameDir1, 'Game.exe'), fakePeBuf);
    const origWolfBytes = Buffer.from('DX\x08\x00SYNTHETIC_WOLF_ARCHIVE_BYTES_12345');
    fs.writeFileSync(path.join(gameDir1, 'Data.wolf'), origWolfBytes);

    assert.equal(inspectWolfGame(gameDir1)?.unpackedDataRequired, true);

    const res1 = await unpackWolfGameArchives(gameDir1, toolsDir, {
      platform: 'win32',
      fetchFn: goodFetch,
      execToolFn: async (exePath, args, cwd) => {
        assert.ok(path.basename(exePath).toLowerCase() === 'uberwolfcli.exe');
        assert.ok(args.includes('-o') && args.includes('-u') && args.includes('-x'));
        // Simulate nested Data/Data/MapData output to verify normalizeUnpackedWolfLayout
        const nestedMapDir = path.join(cwd, 'Data', 'Data', 'MapData');
        fs.mkdirSync(nestedMapDir, { recursive: true });
        fs.writeFileSync(path.join(nestedMapDir, 'Map000.mps'), validMapBuf);
        return { stdout: 'Protection key: PROKEY99\nDone.', stderr: '', exitCode: 0 };
      },
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.tool_used, 'UberWolfCli');
    assert.equal(res1.protection_key, 'PROKEY99');
    assert.equal(res1.map_count, 1);
    assert.ok(res1.normalized_moves >= 1);
    assert.deepEqual(res1.archived_backups, ['Data.wolf']);
    // Original Data.wolf moved safely into faptool_wolf_backup/archives/Data.wolf
    assert.equal(fs.existsSync(path.join(gameDir1, 'Data.wolf')), false);
    assert.equal(fs.existsSync(path.join(gameDir1, WOLF_BACKUP_DIR_NAME, 'archives', 'Data.wolf')), true);
    assert.equal(inspectWolfGame(gameDir1)?.unpackedDataRequired, false);

    // Extract & patch translated text, then restoreWolfGame MUST restore BOTH Map000.mps AND original Data.wolf!
    const entries = extractWolfEntries(gameDir1);
    assert.ok(entries.some((e) => e.text === '自動解包テスト成功！'));
    const pStats = patchWolfGame(gameDir1, { '自動解包テスト成功！': '自動解包測試成功！' }, { createBackup: true });
    assert.equal(pStats.files_modified, 1);

    const restored = restoreWolfGame(gameDir1);
    assert.equal(restored.ok, true);
    assert.equal(fs.existsSync(path.join(gameDir1, 'Data.wolf')), true, 'Data.wolf must be restored to game root');
    assert.equal(fs.readFileSync(path.join(gameDir1, 'Data.wolf')).equals(origWolfBytes), true);
    assert.equal(fs.readFileSync(path.join(gameDir1, 'Data', 'MapData', 'Map000.mps')).equals(validMapBuf), true);

    // 5. Fallback to WolfDec when UberWolfCli fails + root-level MapData/ normalization
    const gameDir2 = path.join(tmpRoot, 'PackedWolf2');
    fs.mkdirSync(gameDir2, { recursive: true });
    fs.writeFileSync(path.join(gameDir2, 'Data.wolf'), origWolfBytes);

    const res2 = await unpackWolfGameArchives(gameDir2, toolsDir, {
      platform: 'win32',
      fetchFn: goodFetch,
      execToolFn: async (exePath, _args, cwd) => {
        if (path.basename(exePath).toLowerCase() === 'uberwolfcli.exe') {
          return { stdout: '', stderr: 'simulated failure', exitCode: 1 };
        }
        // WolfDec fallback extracts root-level MapData/ -> normalizeUnpackedWolfLayout moves to Data/MapData/
        const rootMapDir = path.join(cwd, 'MapData');
        fs.mkdirSync(rootMapDir, { recursive: true });
        fs.writeFileSync(path.join(rootMapDir, 'Map000.mps'), validMapBuf);
        return { stdout: 'extracted', stderr: '', exitCode: 0 };
      },
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.tool_used, 'WolfDec');
    assert.equal(res2.map_count, 1);
    assert.equal(fs.existsSync(path.join(gameDir2, 'Data', 'MapData', 'Map000.mps')), true);
    assert.equal(normalizeUnpackedWolfLayout(gameDir2), 0);

    // 6. Remote Play-Only Firewall strictly denies /api/wolf/unpack & /api/wolf/unpack_status
    assert.equal(classifyRemotePlayOnlyRequest('POST', '/api/wolf/unpack'), 'deny_json');
    assert.equal(classifyRemotePlayOnlyRequest('GET', '/api/wolf/unpack_status'), 'deny_json');

    // 7. Server & UI wiring + modular script syntax check
    const serverSrc = readModularServer().combined;
    assert.ok(serverSrc.includes("app.post('/api/wolf/unpack'"));
    assert.ok(serverSrc.includes("app.get('/api/wolf/unpack_status'"));
    assert.ok(serverSrc.includes('unpackWolfGameArchives('));

    const webUiMod = readModularWebUi();
    assert.ok(webUiMod.combined.includes('async function unpackWolfGame('));
    assert.ok(webUiMod.combined.includes('id="btn-wolf-unpack"'));
    assert.ok(!/on[a-z]+\s*=\s*"[^"]*JSON\.stringify\(/i.test(webUiMod.combined));
    assert.ok(webUiMod.jsFiles.length >= 6);
    for (const [fname, code] of webUiMod.jsFiles) {
      assert.doesNotThrow(() => new Function(code), `Modular script ${fname} must compile cleanly`);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Gemini unsupported Thinking level MINIMAL fix: UI batches preserve low effort, auto-fallback & cache on 400 INVALID_ARGUMENT, without false auth fallback', async () => {
  const {
    clearReasoningFallbackCache,
    isUnsupportedThinkingError,
    nextReasoningEffortFallback,
    resolveUiBatchReasoningEffort,
  } = await import('./translator');

  assert.equal(resolveUiBatchReasoningEffort('low'), 'low');
  assert.equal(resolveUiBatchReasoningEffort('high'), 'low');
  assert.equal(resolveUiBatchReasoningEffort('medium'), 'low');
  assert.equal(resolveUiBatchReasoningEffort('minimal'), 'minimal');
  assert.equal(resolveUiBatchReasoningEffort('none'), 'none');
  assert.equal(nextReasoningEffortFallback('none'), 'minimal');
  assert.equal(nextReasoningEffortFallback('minimal'), 'low');
  assert.equal(nextReasoningEffortFallback('low'), '');
  assert.equal(nextReasoningEffortFallback(''), null);
  assert.equal(
    isUnsupportedThinkingError(
      400,
      '[{"error":{"code":400,"message":"Thinking level MINIMAL is not supported for this model. Please retry with other thinking level.","status":"INVALID_ARGUMENT"}}]',
    ),
    true,
  );
  assert.equal(
    isUnsupportedThinkingError(400, '{"error":{"message":"API key not valid","status":"INVALID_ARGUMENT"}}'),
    false,
  );

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-thinking-fix-'));
  const origFetch = globalThis.fetch;
  clearReasoningFallbackCache();
  try {
    const cache = new TranslationCache(path.join(tmpRoot, 'cache.json'));
    const recordedEfforts: Array<string | undefined> = [];
    let deepseekHits = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body || '{}'));
      if (url.includes('deepseek')) {
        deepseekHits++;
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"items":[{"id":0,"text":"備援譯文"}]}' } }] }),
          { status: 200 },
        );
      }
      recordedEfforts.push(body.reasoning_effort);
      // Simulate gemini-4-hydrogen rejecting 'none' and 'minimal' with exact Gemini HTTP 400 error
      if (body.reasoning_effort === 'none' || body.reasoning_effort === 'minimal') {
        return new Response(
          JSON.stringify([
            {
              error: {
                code: 400,
                message: 'Thinking level MINIMAL is not supported for this model. Please retry with other thinking level.',
                status: 'INVALID_ARGUMENT',
              },
            },
          ]),
          { status: 400 },
        );
      }
      const userObj = JSON.parse(body.messages[1].content);
      const outItems = (userObj.items || []).map((it: { id: number; text: string }) => ({
        id: it.id,
        text: `繁譯:${it.text}`,
      }));
      return new Response(
        JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items: outItems }) } }] }),
        { status: 200 },
      );
    }) as typeof fetch;

    // Case A: User selects reasoningEffort='low' -> UI batch MUST send 'low' directly (zero 400 errors, zero DeepSeek calls!)
    const resLow = await translateEntries(
      [{ text: '聖女の薬草', category: 'ui' }],
      {
        apiBase: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKeys: ['AIzaFakeTestKey1234567890'],
        fallbackApiKeys: ['sk-fake-deepseek-key'],
        model: 'gemini-4-hydrogen',
        polishModel: 'gemini-4-hydrogen',
        reasoningEffort: 'low',
        polishReasoningEffort: 'low',
        targetLang: '繁體中文',
        batchSize: 10,
        concurrency: 1,
        temperature: 0.3,
        maxRetries: 2,
        timeoutSec: 15,
        twoPass: false,
        glossary: {},
      },
      cache,
    );
    assert.equal(resLow['聖女の薬草'], '繁譯:聖女の薬草');
    assert.deepEqual(recordedEfforts, ['low']);
    assert.equal(deepseekHits, 0, 'Must NOT trigger DeepSeek fallback when main model works with low effort');

    // Case B: User explicitly selects reasoningEffort='none' -> auto-steps none -> minimal -> low, succeeds on Gemini, and caches 'low' for next batch!
    recordedEfforts.length = 0;
    const resNone1 = await translateEntries(
      [{ text: '勇者の大剣', category: 'ui' }],
      {
        apiBase: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKeys: ['AIzaFakeTestKey1234567890'],
        fallbackApiKeys: ['sk-fake-deepseek-key'],
        model: 'gemini-4-hydrogen',
        polishModel: 'gemini-4-hydrogen',
        reasoningEffort: 'none',
        polishReasoningEffort: 'none',
        targetLang: '繁體中文',
        batchSize: 10,
        concurrency: 1,
        temperature: 0.3,
        maxRetries: 2,
        timeoutSec: 15,
        twoPass: false,
        glossary: {},
      },
      cache,
    );
    assert.equal(resNone1['勇者の大剣'], '繁譯:勇者の大剣');
    assert.deepEqual(recordedEfforts, ['none', 'minimal', 'low']);
    assert.equal(deepseekHits, 0, 'Unsupported thinking level must auto-adapt on Gemini instead of falling back to DeepSeek');

    // Next batch with same model + 'none' uses cached 'low' immediately with zero 400 round-trips!
    recordedEfforts.length = 0;
    const resNone2 = await translateEntries(
      [{ text: '魔法の盾', category: 'ui' }],
      {
        apiBase: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKeys: ['AIzaFakeTestKey1234567890'],
        fallbackApiKeys: ['sk-fake-deepseek-key'],
        model: 'gemini-4-hydrogen',
        polishModel: 'gemini-4-hydrogen',
        reasoningEffort: 'none',
        polishReasoningEffort: 'none',
        targetLang: '繁體中文',
        batchSize: 10,
        concurrency: 1,
        temperature: 0.3,
        maxRetries: 2,
        timeoutSec: 15,
        twoPass: false,
        glossary: {},
      },
      cache,
    );
    assert.equal(resNone2['魔法の盾'], '繁譯:魔法の盾');
    assert.deepEqual(recordedEfforts, ['low'], 'Subsequent batch must hit learned cache immediately');
  } finally {
    globalThis.fetch = origFetch;
    clearReasoningFallbackCache();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v2.10.4 Locale Emulator execution audit: PE x86/x64 detection, IsAdvancedRedirection XML, LECommonLibrary.dll extraction from LEInstaller.exe, self-healing, and direct/LEProc launch', async () => {
  const {
    detectPeArchitecture,
    buildLocaleEmulatorConfigXml,
    buildLocaleLauncherBat,
    detectLocaleEmulator,
    installLocaleEmulator,
    launchGameWithLocaleEmulator,
    extractEmbeddedLeDllsFromInstaller,
    formatLaunchExitError,
    findPrimaryGameExe,
    LOCALE_LAUNCHER_BAT_NAME,
  } = await import('./localeFixer');
  const { default: JSZip } = await import('jszip');

  const buildMockPe = (arch: 'x86' | 'x64'): Buffer => {
    const buf = Buffer.alloc(256, 0);
    buf[0] = 0x4d; // 'M'
    buf[1] = 0x5a; // 'Z'
    const peOff = 0x80;
    buf.writeUInt32LE(peOff, 0x3c);
    buf[peOff] = 0x50; // 'P'
    buf[peOff + 1] = 0x45; // 'E'
    buf[peOff + 2] = 0x00;
    buf[peOff + 3] = 0x00;
    buf.writeUInt16LE(arch === 'x64' ? 0x8664 : 0x014c, peOff + 4);
    buf.writeUInt16LE(arch === 'x64' ? 0x020b : 0x010b, peOff + 24);
    return buf;
  };

  // Build a spec-compliant .NET System.Resources.ResourceReader (.resources) stream
  // embedded inside a mock PE executable (mirroring official Locale.Emulator.2.5.0.1 LEInstaller.exe)
  const encode7Bit = (value: number): Buffer => {
    const bytes: number[] = [];
    let v = value;
    while (v >= 0x80) {
      bytes.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    bytes.push(v);
    return Buffer.from(bytes);
  };
  const buildMockLeInstallerExe = (resources: Array<{ name: string; bytes: Buffer }>): Buffer => {
    const pePrefix = buildMockPe('x86');
    const readerHeader = Buffer.from('System.Resources.ResourceReader, mscorlib', 'utf8');
    const headerPayload = Buffer.concat([encode7Bit(readerHeader.length), readerHeader]);
    const chunks: Buffer[] = [];
    const magic = Buffer.alloc(12);
    magic.writeUInt32LE(0xbeefcace, 0);
    magic.writeInt32LE(1, 4);
    magic.writeInt32LE(headerPayload.length, 8);
    chunks.push(magic, headerPayload);

    const meta = Buffer.alloc(12);
    meta.writeInt32LE(2, 0); // format version 2
    meta.writeInt32LE(resources.length, 4);
    meta.writeInt32LE(0, 8); // numTypes
    chunks.push(meta);

    let offset = chunks.reduce((s, b) => s + b.length, 0);
    const pad = (8 - (offset % 8)) % 8;
    if (pad > 0) {
      chunks.push(Buffer.alloc(pad, 0x50));
      offset += pad;
    }

    const hashes = Buffer.alloc(4 * resources.length, 0);
    const nameEntries: Buffer[] = [];
    const dataEntries: Buffer[] = [];
    const namePositions: number[] = [];
    let curNameOff = 0;
    let curDataOff = 0;
    for (const r of resources) {
      namePositions.push(curNameOff);
      const nameUtf16 = Buffer.from(r.name, 'utf16le');
      const dataOffBuf = Buffer.alloc(4);
      dataOffBuf.writeInt32LE(curDataOff, 0);
      const nameEntry = Buffer.concat([encode7Bit(nameUtf16.length), nameUtf16, dataOffBuf]);
      nameEntries.push(nameEntry);
      curNameOff += nameEntry.length;

      const lenBuf = Buffer.alloc(4);
      lenBuf.writeInt32LE(r.bytes.length, 0);
      const dataEntry = Buffer.concat([encode7Bit(32), lenBuf, r.bytes]); // ResourceTypeCode.ByteArray = 32
      dataEntries.push(dataEntry);
      curDataOff += dataEntry.length;
    }

    const namePosBuf = Buffer.alloc(4 * resources.length);
    namePositions.forEach((p, idx) => namePosBuf.writeInt32LE(p, idx * 4));
    const nameSection = Buffer.concat(nameEntries);
    const dataSection = Buffer.concat(dataEntries);
    const dataSectionOffset = offset + hashes.length + namePosBuf.length + 4 + nameSection.length;
    const dataSecOffBuf = Buffer.alloc(4);
    dataSecOffBuf.writeInt32LE(dataSectionOffset, 0);

    const resStream = Buffer.concat([...chunks, hashes, namePosBuf, dataSecOffBuf, nameSection, dataSection]);
    return Buffer.concat([pePrefix, resStream]);
  };

  const mockCommonLibPe = buildMockPe('x86');
  const mockContextHandlerPe = buildMockPe('x86');
  const mockLeInstallerExe = buildMockLeInstallerExe([
    { name: 'LECommonLibrary', bytes: mockCommonLibPe },
    { name: 'LEContextMenuHandler', bytes: mockContextHandlerPe },
  ]);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-le-v2104-'));
  try {
    // 1. PE architecture detection (x86 / x64 / unknown) & excluded helper exes
    const x86GameDir = path.join(tmpRoot, 'LilithGame32');
    const x64GameDir = path.join(tmpRoot, 'ModernGame64');
    fs.mkdirSync(x86GameDir, { recursive: true });
    fs.mkdirSync(x64GameDir, { recursive: true });
    const x86Exe = path.join(x86GameDir, 'Game.exe');
    const x64Exe = path.join(x64GameDir, 'Game.exe');
    const textFile = path.join(tmpRoot, 'not_pe.exe');
    fs.writeFileSync(x86Exe, buildMockPe('x86'));
    fs.writeFileSync(path.join(x86GameDir, 'UnityCrashHandler64.exe'), Buffer.alloc(2048, 1));
    fs.writeFileSync(path.join(x86GameDir, 'notification_helper.exe'), Buffer.alloc(2048, 1));
    fs.writeFileSync(x64Exe, buildMockPe('x64'));
    fs.writeFileSync(textFile, 'plain text');

    assert.equal(findPrimaryGameExe(x86GameDir), x86Exe);
    assert.equal(detectPeArchitecture(x86Exe), 'x86');
    assert.equal(detectPeArchitecture(x64Exe), 'x64');
    assert.equal(detectPeArchitecture(textFile), 'unknown');

    // 2. LEConfig XML uses real RFC-4122 UUID + IsAdvancedRedirection=true (actual HookUILanguageAPI flag in LEProc)
    const xml = buildLocaleEmulatorConfigXml('Game.exe');
    assert.match(xml, /Guid="[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/i);
    assert.ok(xml.includes('<Location>ja-JP</Location>'));
    assert.ok(xml.includes('<RedirectRegistry>true</RedirectRegistry>'));
    assert.ok(xml.includes('<IsAdvancedRedirection>true</IsAdvancedRedirection>'));

    // 3. Batch launcher validates LoaderDll.dll & LECommonLibrary.dll, sets /D "%~dp0", and invokes LEProc without -run
    const bat = buildLocaleLauncherBat('Game.exe', 'D:\\Tools\\LocaleEmulator\\LEProc.exe');
    assert.ok(bat.includes('cd /d "%~dp0"'));
    assert.ok(bat.includes('LoaderDll.dll'));
    assert.ok(bat.includes('LECommonLibrary.dll'));
    assert.ok(bat.includes('start "" /D "%~dp0" "%LEPROC%" "%GAME_EXE%"'));
    assert.equal(bat.includes(' -run '), false);

    // 4. detectLocaleEmulator catches missing LECommonLibrary.dll / LoaderDll.dll / LocaleEmulator.dll
    const partialTools = path.join(tmpRoot, 'tools-partial');
    const partialLeDir = path.join(partialTools, 'LocaleEmulator');
    fs.mkdirSync(partialLeDir, { recursive: true });
    fs.writeFileSync(path.join(partialLeDir, 'LEProc.exe'), buildMockPe('x86'));
    const partialStatus = detectLocaleEmulator(partialTools, 'win32');
    assert.equal(partialStatus.installed, false);
    assert.deepEqual(partialStatus.missing_core_dlls, [
      'LECommonLibrary.dll',
      'LoaderDll.dll',
      'LocaleEmulator.dll',
    ]);

    // 5. installLocaleEmulator rejects untrusted non-GitHub hosts
    const untrustedTools = path.join(tmpRoot, 'tools-untrusted');
    await assert.rejects(
      () =>
        installLocaleEmulator(untrustedTools, (async () =>
          new Response(
            JSON.stringify({
              tag_name: 'v2.5.0.1',
              assets: [{ name: 'Locale.Emulator.zip', browser_download_url: 'https://evil.example.com/le.zip' }],
            }),
            { status: 200 },
          )) as typeof fetch),
      /拒絕非官方 GitHub 下載來源/,
    );

    // 6. installLocaleEmulator extracts official ZIP (NO standalone LECommonLibrary.dll in ZIP!),
    //    auto-extracts LECommonLibrary.dll + LEContextMenuHandler.dll from LEInstaller.exe,
    //    verifies all 4 core files, and pre-seeds LEConfig.xml
    const goodZip = new JSZip();
    goodZip.file('Locale.Emulator.2.5.0.1/LEProc.exe', buildMockPe('x86'));
    goodZip.file('Locale.Emulator.2.5.0.1/LEInstaller.exe', mockLeInstallerExe);
    goodZip.file('Locale.Emulator.2.5.0.1/LoaderDll.dll', Buffer.from('MZ-loader'));
    goodZip.file('Locale.Emulator.2.5.0.1/LocaleEmulator.dll', Buffer.from('MZ-le'));
    const goodZipBuf = await goodZip.generateAsync({ type: 'nodebuffer' });

    const toolsDir = path.join(tmpRoot, 'tools-good');
    let fetchCalls = 0;
    const fakeLeFetch = (async (url: string | URL) => {
      fetchCalls++;
      const s = String(url);
      if (s.includes('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v2.5.0.1',
            assets: [
              {
                name: 'Locale.Emulator.2.5.0.1.zip',
                browser_download_url: 'https://github.com/xupefei/Locale-Emulator/releases/download/v2.5.0.1/Locale.Emulator.2.5.0.1.zip',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(new Uint8Array(goodZipBuf), { status: 200 });
    }) as typeof fetch;

    const installed = await installLocaleEmulator(toolsDir, fakeLeFetch);
    assert.equal(installed.ok, true);
    assert.equal(installed.version, 'v2.5.0.1');
    const managedLeDir = path.join(toolsDir, 'LocaleEmulator');
    assert.ok(fs.existsSync(path.join(managedLeDir, 'LEConfig.xml')));
    assert.ok(fs.existsSync(path.join(managedLeDir, 'LECommonLibrary.dll')));
    assert.ok(fs.existsSync(path.join(managedLeDir, 'LEContextMenuHandler.dll')));
    assert.deepEqual(fs.readFileSync(path.join(managedLeDir, 'LECommonLibrary.dll')), mockCommonLibPe);
    const verifiedStatus = detectLocaleEmulator(toolsDir, 'win32');
    assert.equal(verifiedStatus.installed, true);
    assert.deepEqual(verifiedStatus.missing_core_dlls, []);

    // 6b. In-place offline self-healing: pre-existing folder missing LECommonLibrary.dll repairs itself
    //     from LEInstaller.exe without hitting GitHub
    fs.unlinkSync(path.join(managedLeDir, 'LECommonLibrary.dll'));
    assert.equal(detectLocaleEmulator(toolsDir, 'win32').installed, false);
    const callsBeforeRepair = fetchCalls;
    const repaired = await installLocaleEmulator(toolsDir, fakeLeFetch);
    assert.equal(repaired.ok, true);
    assert.equal(repaired.version, 'repaired');
    assert.equal(fetchCalls, callsBeforeRepair);
    assert.ok(fs.existsSync(path.join(managedLeDir, 'LECommonLibrary.dll')));

    // Also verify extractEmbeddedLeDllsFromInstaller directly returns both DLLs
    const directExtract = extractEmbeddedLeDllsFromInstaller(managedLeDir);
    assert.ok(directExtract.extracted.includes('LECommonLibrary.dll'));
    assert.ok(directExtract.extracted.includes('LEContextMenuHandler.dll'));

    // 7. launchGameWithLocaleEmulator: x86 launches via LEProc.exe [exePath] with LE folder cwd & .le.config written
    const spawned: Array<{ exe: string; args: string[]; cwd: string; mode?: string }> = [];
    const mockSpawn = async (exe: string, args: string[], cwd: string, mode?: string) => {
      spawned.push({ exe, args, cwd, mode });
    };

    const resX86 = await launchGameWithLocaleEmulator(x86GameDir, toolsDir, {
      platform: 'win32',
      systemAcp: 1252,
      spawnFn: mockSpawn,
    });
    assert.equal(resX86.ok, true);
    assert.equal(resX86.mode, 'locale_emulator');
    assert.equal(resX86.arch, 'x86');
    assert.equal(resX86.le_config_rel, 'Game.exe.le.config');
    assert.equal(spawned.length, 1);
    assert.equal(path.basename(spawned[0].exe), 'LEProc.exe');
    assert.deepEqual(spawned[0].args, [x86Exe]);
    assert.equal(spawned[0].cwd, managedLeDir);
    assert.equal(spawned[0].mode, 'locale_emulator');
    assert.ok(fs.existsSync(path.join(x86GameDir, 'Game.exe.le.config')));
    assert.ok(fs.existsSync(path.join(x86GameDir, LOCALE_LAUNCHER_BAT_NAME)));

    // 8. launchGameWithLocaleEmulator: x64 launches directly without invoking 32-bit LEProc.exe
    const resX64 = await launchGameWithLocaleEmulator(x64GameDir, toolsDir, {
      platform: 'win32',
      systemAcp: 1252,
      spawnFn: mockSpawn,
    });
    assert.equal(resX64.ok, true);
    assert.equal(resX64.mode, 'direct_x64');
    assert.equal(resX64.arch, 'x64');
    assert.ok(String(resX64.note || '').includes('64 位元'));
    assert.equal(spawned.length, 2);
    assert.equal(spawned[1].exe, x64Exe);
    assert.deepEqual(spawned[1].args, []);
    assert.equal(spawned[1].cwd, x64GameDir);
    assert.equal(spawned[1].mode, 'direct_x64');

    // 9. Auto-recovery on .NET CLR 0xE0434352 (3762504530): reinstalls managed LE and retries once
    let retryAttempt = 0;
    const callsBeforeRetry = fetchCalls;
    const resRecovered = await launchGameWithLocaleEmulator(x86GameDir, toolsDir, {
      platform: 'win32',
      systemAcp: 1252,
      fetchFn: fakeLeFetch,
      spawnFn: async () => {
        retryAttempt++;
        if (retryAttempt === 1) {
          throw new Error(formatLaunchExitError(3762504530, 'locale_emulator', 'System.IO.FileNotFoundException: LECommonLibrary'));
        }
      },
    });
    assert.equal(resRecovered.ok, true);
    assert.equal(retryAttempt, 2);
    assert.ok(fetchCalls > callsBeforeRetry);

    // 10. Error formatting distinguishes direct_x64 vs locale_emulator & explains 3762504530
    const errDotNet = formatLaunchExitError(3762504530, 'locale_emulator', 'FileNotFoundException: LECommonLibrary');
    assert.ok(errDotNet.includes('0xE0434352'));
    assert.ok(errDotNet.includes('LECommonLibrary'));
    const errX64 = formatLaunchExitError(3762504530, 'direct_x64');
    assert.ok(errX64.includes('遊戲主程式異常結束'));
    assert.equal(errX64.includes('Locale Emulator'), false);

    // 11. Non-.NET spawn errors propagate cleanly to caller (no silent false-positive launch)
    await assert.rejects(
      () =>
        launchGameWithLocaleEmulator(x86GameDir, toolsDir, {
          platform: 'win32',
          systemAcp: 1252,
          spawnFn: async () => {
            throw new Error('啟動程式異常結束 (exit code 1)');
          },
        }),
      /啟動程式異常結束/,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Menu Plugin defaults ON across config, demo profile, and Web UI, and Main/Polish/Fallback support popular multi-provider AI models', async () => {
  // 1. Menu Plugin (scan_plugins_js) default-ON checks
  assert.equal(DEFAULT_CONFIG.scan_plugins_js, true);
  const demoProfile = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'demo_game', 'rpgm_game_profile.json'), 'utf8'),
  );
  assert.equal(demoProfile.scan_plugins_js, true);
  const indexHtml = fs.readFileSync(path.join(process.cwd(), 'web_ui', 'index.html'), 'utf8');
  assert.match(indexHtml, /<input\s+type="checkbox"\s+id="scan_plugins_js"\s+checked\s*\/>/);

  // Legacy config.json created with old default (scan_plugins_js: false) migrates once to true,
  // and subsequent explicit user OFF toggle is preserved.
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-mig-'));
  try {
    const legacyCfgPath = path.join(migDir, 'config.json');
    fs.writeFileSync(legacyCfgPath, JSON.stringify({ scan_plugins_js: false }), 'utf8');
    const migrated = loadConfig(legacyCfgPath);
    assert.equal(migrated.scan_plugins_js, true);
    assert.equal(migrated.scan_plugins_default_migrated, true);
    saveConfig(legacyCfgPath, { scan_plugins_js: false });
    const afterManualOff = loadConfig(legacyCfgPath);
    assert.equal(afterManualOff.scan_plugins_js, false);
  } finally {
    fs.rmSync(migDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  // 2. Popular multi-provider AI model catalogs across main, polish, and fallback
  const catalogs = buildRoleModelCatalogs([]);
  assert.ok(PROVIDER_PRESETS.some((p) => p.id === 'openai'));
  assert.ok(PROVIDER_PRESETS.some((p) => p.id === 'anthropic'));
  assert.ok(PROVIDER_PRESETS.some((p) => p.id === 'xai'));
  assert.ok(PROVIDER_PRESETS.some((p) => p.id === 'qwen'));
  assert.ok(PROVIDER_PRESETS.some((p) => p.id === 'openrouter'));
  assert.ok(PROVIDER_PRESETS.some((p) => p.id === 'ollama'));
  assert.ok(POPULAR_AI_MODELS.length >= 20);

  for (const role of ['main', 'polish', 'fallback'] as const) {
    const allIds = new Set([
      ...catalogs[role].recommended.map((m) => m.model_id),
      ...catalogs[role].popular.map((m) => m.model_id),
    ]);
    assert.ok(allIds.has('gpt-4.1'), `${role} must include OpenAI gpt-4.1`);
    assert.ok(allIds.has('claude-sonnet-4-5'), `${role} must include Anthropic claude-sonnet-4-5`);
    assert.ok(allIds.has('deepseek-chat'), `${role} must include DeepSeek deepseek-chat`);
    assert.ok(allIds.has('grok-4'), `${role} must include xAI grok-4`);
    assert.ok(allIds.has('qwen-max'), `${role} must include Alibaba qwen-max`);
    assert.ok(allIds.has('gemini-2.5-flash'), `${role} must include Google gemini-2.5-flash`);
  }

  // OpenRouter prefixed slugs inherit accurate base model pricing
  const orSpec = getModelSpec('openai/gpt-4.1-mini');
  assert.equal(orSpec.input_per_1m, 0.4);
  assert.equal(orSpec.output_per_1m, 1.6);

  // 3. Provider capability helpers
  assert.equal(isAnthropicEndpoint('https://api.anthropic.com/v1', 'claude-sonnet-4-5'), true);
  assert.equal(isAnthropicEndpoint('https://openrouter.ai/api/v1', 'anthropic/claude-sonnet-4-5'), false);
  assert.equal(supportsReasoningEffort('https://api.openai.com/v1', 'gpt-4.1'), false);
  assert.equal(supportsReasoningEffort('https://api.openai.com/v1', 'gpt-5'), true);
  assert.equal(supportsReasoningEffort('https://api.x.ai/v1', 'grok-3'), false);
  assert.equal(supportsReasoningEffort('https://api.x.ai/v1', 'grok-3-mini'), true);
  assert.equal(disallowsCustomTemperature('o4-mini'), true);
  assert.equal(disallowsCustomTemperature('gpt-5'), true);
  assert.equal(disallowsCustomTemperature('gpt-4.1'), false);

  // 4. Native Anthropic Messages API + Anthropic model discovery (mocked fetch)
  const origFetch = globalThis.fetch;
  const anthropicCalls: Array<{ url: string; headers: Record<string, string>; body?: Record<string, unknown> }> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const hdrs = (init?.headers || {}) as Record<string, string>;
    if (urlStr.startsWith('https://api.anthropic.com/v1/models')) {
      anthropicCalls.push({ url: urlStr, headers: hdrs });
      return new Response(
        JSON.stringify({ data: [{ id: 'claude-sonnet-4-5' }, { id: 'claude-opus-4-1' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (urlStr.startsWith('https://api.anthropic.com/v1/messages')) {
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      anthropicCalls.push({ url: urlStr, headers: hdrs, body: parsedBody });
      return new Response(
        JSON.stringify({
          content: [{ type: 'text', text: JSON.stringify({ items: [{ id: 0, text: '你好，冒險者！' }] }) }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return origFetch(input, init);
  }) as typeof fetch;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-multiprov-'));
  try {
    const disc = await discoverProviderModels('https://api.anthropic.com/v1', 'sk-ant-test-12345');
    assert.equal(disc.source, 'anthropic_native');
    assert.ok(disc.models.includes('claude-sonnet-4-5'));
    assert.equal(anthropicCalls[0].headers['x-api-key'], 'sk-ant-test-12345');
    assert.equal(anthropicCalls[0].headers['anthropic-version'], '2023-06-01');

    const cache = new TranslationCache(path.join(tmpDir, 'cache1.json'));
    const translated = await translateEntries(
      [{ text: 'こんにちは、冒険者さん！', category: 'dialogue' }],
      {
        apiBase: 'https://api.anthropic.com/v1',
        apiKeys: ['sk-ant-test-12345'],
        model: 'claude-sonnet-4-5',
        reasoningEffort: 'low',
        targetLang: '繁體中文',
        batchSize: 10,
        concurrency: 1,
        maxRetries: 1,
        timeoutSec: 15,
        temperature: 0.35,
        glossary: {},
        twoPass: false,
        polishModel: 'claude-opus-4-1',
        polishReasoningEffort: 'none',
      },
      cache,
    );
    assert.equal(translated['こんにちは、冒険者さん！'], '你好，冒險者！');
    const msgCall = anthropicCalls.find((c) => c.url.endsWith('/messages'));
    assert.ok(msgCall, 'Expected native Anthropic /v1/messages call');
    assert.equal(msgCall!.body?.model, 'claude-sonnet-4-5');
    assert.equal(typeof msgCall!.body?.system, 'string');
    assert.equal('reasoning_effort' in (msgCall!.body || {}), false);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 5. Independent Polish API routing + HTTP 400 temperature/response_format auto-adaptation
  clearReasoningFallbackCache();
  let mainHits = 0;
  let polishHits = 0;
  const mainPayloads: Array<Record<string, unknown>> = [];
  const polishPayloads: Array<Record<string, unknown>> = [];

  const mainServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      mainHits++;
      const parsed = JSON.parse(body) as Record<string, unknown>;
      mainPayloads.push(parsed);
      if ('response_format' in parsed) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'response_format json_object is not supported by this model' } }));
        return;
      }
      if ('temperature' in parsed) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'temperature does not support custom values' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ items: [{ id: 0, text: '這裡是星見村的入口喔。' }] }) } }],
        }),
      );
    });
  });

  const polishServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      polishHits++;
      const parsed = JSON.parse(body) as Record<string, unknown>;
      polishPayloads.push(parsed);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ items: [{ id: 0, text: '這裡就是星見村的入口囉。' }] }) } }],
        }),
      );
    });
  });

  await Promise.all([
    new Promise<void>((resolve) => mainServer.listen(0, '127.0.0.1', () => resolve())),
    new Promise<void>((resolve) => polishServer.listen(0, '127.0.0.1', () => resolve())),
  ]);
  const mainPort = (mainServer.address() as { port: number }).port;
  const polishPort = (polishServer.address() as { port: number }).port;

  try {
    const cache2 = new TranslationCache(path.join(tmpDir, 'cache2.json'));
    const out = await translateEntries(
      [{ text: 'ここが星見の村の入り口だよ。', category: 'dialogue' }],
      {
        apiBase: `http://127.0.0.1:${mainPort}/v1`,
        apiKeys: ['sk-main-openai-test-1234'],
        model: 'gpt-4.1',
        reasoningEffort: 'low',
        targetLang: '繁體中文',
        batchSize: 10,
        concurrency: 1,
        maxRetries: 2,
        timeoutSec: 15,
        temperature: 0.35,
        glossary: {},
        twoPass: true,
        polishModel: 'grok-4',
        polishReasoningEffort: 'low',
        polishApiBase: `http://127.0.0.1:${polishPort}/v1`,
        polishApiKeys: ['xai-polish-test-9999'],
      },
      cache2,
    );

    assert.equal(out['ここが星見の村の入り口だよ。'], '這裡就是星見村的入口囉。');
    assert.ok(mainHits >= 3, 'Expected auto-adapt retries stripping response_format and temperature');
    assert.equal('reasoning_effort' in mainPayloads[0], false, 'gpt-4.1 must not send reasoning_effort');
    assert.equal(polishHits, 1, 'Pass 2 polish must route to independent polishApiBase');
    assert.equal(polishPayloads[0].model, 'grok-4');
    assert.equal('reasoning_effort' in polishPayloads[0], false, 'grok-4 must not send reasoning_effort');
  } finally {
    mainServer.close();
    polishServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('debounced TranslationCache coalesces rapid writes, flushes cleanly, and shares mtime-checked instances', async () => {
  const { getSharedTranslationCache, invalidateSharedCache } = await import('./cache');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-debounced-cache-'));
  try {
    const cacheFile = path.join(tmpDir, 'translations_cache.json');
    const cache = new TranslationCache(cacheFile, { flushDelayMs: 120, maxDirtyWrites: 100 });

    for (let i = 0; i < 40; i++) {
      cache.set(`原文セリフ${i}`, '繁體中文', `譯文台詞${i}`, 'gemini-3.8-flash');
    }

    assert.equal(cache.hasPendingWrites(), true, 'Writes should be buffered before debounce flush');
    assert.equal(cache.flushCount, 0, 'Should not have flushed 40 times synchronously');

    cache.flush();
    assert.equal(cache.hasPendingWrites(), false);
    assert.equal(cache.flushCount, 1, 'All 40 writes should coalesce into a single atomic disk flush');

    // Reload via shared cache pool
    const shared1 = getSharedTranslationCache(cacheFile, { flushDelayMs: 120 });
    const shared2 = getSharedTranslationCache(cacheFile, { flushDelayMs: 120 });
    assert.equal(shared1, shared2, 'Shared cache pool should reuse identical instance when mtime unchanged');
    assert.equal(shared1.get('原文セリフ39', '繁體中文'), '譯文台詞39');

    // External modification triggers mtime reload cleanly
    shared1.set('追加テスト', '繁體中文', '追加測試', 'gemini-3.8-flash');
    shared1.flush();
    invalidateSharedCache(cacheFile);
    const reloaded = new TranslationCache(cacheFile);
    assert.equal(reloaded.get('追加テスト', '繁體中文'), '追加測試');
    assert.equal(reloaded.countValid('繁體中文'), 41);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('API key masking and write-only update semantics never expose raw secrets and preserve/clear safely', async () => {
  const { maskSingleApiKey, isMaskedKeyPlaceholder, maskApiKeysSummary, resolveSecretKeyUpdate } = await import(
    './configManager'
  );

  assert.equal(maskSingleApiKey('AIzaSyABCDEF1234567890'), 'AIza••••7890');
  assert.equal(maskSingleApiKey('short'), '••••rt');
  assert.equal(maskSingleApiKey('ab'), '••••');
  assert.equal(isMaskedKeyPlaceholder('AIza••••7890'), true);
  assert.equal(isMaskedKeyPlaceholder('AIzaSyRealNewKey12345'), false);

  const summary = maskApiKeysSummary('AIzaSyABCDEF1234567890\nsk-proj-9999888877776666');
  assert.equal(summary.configured, true);
  assert.equal(summary.count, 2);
  assert.equal(summary.masked, 'AIza••••7890, sk-p••••6666');

  // Blank or masked placeholder preserves stored secret
  const stored = 'AIzaSySecretKeyA\nAIzaSySecretKeyB';
  assert.equal(resolveSecretKeyUpdate('', stored), stored);
  assert.equal(resolveSecretKeyUpdate('   ', stored), stored);
  assert.equal(resolveSecretKeyUpdate(undefined, stored), stored);
  assert.equal(resolveSecretKeyUpdate('AIza••••KeyA', stored), stored);

  // Explicit new key replaces stored secret
  assert.equal(resolveSecretKeyUpdate('sk-brand-new-key-999', stored), 'sk-brand-new-key-999');

  // Explicit clear flag wipes stored secret
  assert.equal(resolveSecretKeyUpdate('', stored, true), '');
  assert.equal(resolveSecretKeyUpdate(undefined, stored, true), '');
});

test('ApiKeyPool honors HTTP 429 cooldowns and Retry-After headers while failing over immediately to healthy keys', async () => {
  const { ApiKeyPool, parseRetryAfterMs } = await import('./translator');

  assert.equal(parseRetryAfterMs('3'), 3000);
  assert.equal(parseRetryAfterMs('0'), 0);
  assert.equal(parseRetryAfterMs(null), undefined);
  const futureDate = new Date(Date.now() + 5000).toUTCString();
  const parsedDateMs = parseRetryAfterMs(futureDate);
  assert.ok(
    parsedDateMs !== undefined && parsedDateMs >= 2000 && parsedDateMs <= 7000,
    `Expected ~5000ms, got ${parsedDateMs}`,
  );

  let fakeNow = 100_000;
  const pool = new ApiKeyPool(['key-A', 'key-B', 'key-C'], () => fakeNow);

  const pick1 = pool.acquire();
  assert.equal(pick1.key, 'key-A');
  assert.equal(pick1.waitMs, 0);

  // key-A hits 429 with Retry-After: 20s -> next acquire MUST immediately pick healthy key-B
  const cdA = pool.markRateLimited('key-A', 20_000);
  assert.equal(cdA, 20_000);

  const pick2 = pool.acquire();
  assert.equal(pick2.key, 'key-B');
  assert.equal(pick2.waitMs, 0);

  // key-B hits 429 with default cooldown -> next acquire picks healthy key-C
  pool.markRateLimited('key-B', 0);
  const pick3 = pool.acquire();
  assert.equal(pick3.key, 'key-C');
  assert.equal(pick3.waitMs, 0);

  // All 3 keys cooling down -> key-B has shortest cooldown (2000ms vs key-C 5000ms vs key-A 20000ms)
  pool.markRateLimited('key-C', 5_000);
  assert.equal(pool.hasHealthyKey(), false);
  const pickAllCooling = pool.acquire();
  assert.equal(pickAllCooling.key, 'key-B');
  assert.equal(pickAllCooling.waitMs, 2_000);

  // Advance clock past key-B cooldown -> immediately ready & markSuccess resets streak
  fakeNow += 2_500;
  const pickRecovered = pool.acquire();
  assert.equal(pickRecovered.key, 'key-B');
  assert.equal(pickRecovered.waitMs, 0);
  pool.markSuccess('key-B');
  assert.equal(pool.hasHealthyKey(), true);
  assert.equal(pool.getCooldownRemainingMs('key-B'), 0);
});

test('fastScanner resolves dropped executables/URIs, performs single-pass browse with TTL cache, and caches extracted entries by mtime', async () => {
  const {
    resolveGameTargetPath,
    fastBrowseDirectory,
    invalidateBrowseCache,
    getCachedGameEntries,
    invalidateEntryCache,
    resolveDroppedGameTarget,
  } = await import('./fastScanner');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-fastscan-'));
  try {
    // Build a realistic RPG Maker MV game folder with Game.exe and www/data/System.json
    const gameDir = path.join(tmpRoot, 'MyRPG_MV');
    fs.mkdirSync(path.join(gameDir, 'www', 'data'), { recursive: true });
    fs.mkdirSync(path.join(gameDir, 'www', 'img'), { recursive: true });
    fs.writeFileSync(path.join(gameDir, 'www', 'index.html'), '<html></html>', 'utf8');
    fs.writeFileSync(
      path.join(gameDir, 'www', 'data', 'System.json'),
      JSON.stringify({ gameTitle: '高速スキャンテスト' }),
      'utf8',
    );
    const exePath = path.join(gameDir, 'Game.exe');
    const exeBuf = Buffer.from('MZ-FAKE-EXECUTABLE-SIGNATURE-1234567890-UNIQUE-PAYLOAD');
    fs.writeFileSync(exePath, exeBuf);
    const exeStat = fs.statSync(exePath);

    // 1. resolveGameTargetPath handles quoted .exe, file:// URI, and inner www/index.html -> gameDir
    assert.equal(resolveGameTargetPath(`"${exePath}"`), gameDir);
    assert.equal(resolveGameTargetPath(`file://${exePath}`), gameDir);
    assert.equal(resolveGameTargetPath(path.join(gameDir, 'www', 'index.html')), gameDir);
    assert.equal(resolveGameTargetPath(path.join(gameDir, 'www', 'data', 'System.json')), gameDir);

    // 2. fastBrowseDirectory finds game in single async pass and uses TTL cache
    invalidateBrowseCache();
    const res1 = await fastBrowseDirectory(tmpRoot, { appRoot: tmpRoot, maxDepth: 3 });
    assert.equal(res1.detectedGames.length, 1);
    assert.equal(res1.detectedGames[0].path, gameDir);
    assert.equal(res1.detectedGames[0].engine, 'MV');

    const res2 = await fastBrowseDirectory(tmpRoot, { appRoot: tmpRoot, maxDepth: 3 });
    assert.equal(res2.detectedGames.length, 1);

    // 3. resolveDroppedGameTarget: Mode 1 (direct exe path) & Mode 2 (sandboxed file_name + file_size match)
    const directDrop = await resolveDroppedGameTarget(
      { raw_path: exePath },
      { appRoot: tmpRoot, extraRoots: [tmpRoot] },
    );
    assert.equal(directDrop.ok, true);
    assert.equal(directDrop.mode, 'direct');
    assert.equal(directDrop.resolved_dir, gameDir);
    assert.equal(directDrop.engine, 'MV');

    const sandboxedExeDrop = await resolveDroppedGameTarget(
      { file_name: 'Game.exe', file_size: exeStat.size, last_modified: exeStat.mtimeMs },
      { appRoot: tmpRoot, extraRoots: [tmpRoot], timeoutMs: 2000 },
    );
    assert.equal(sandboxedExeDrop.ok, true);
    assert.equal(sandboxedExeDrop.mode, 'exact_match');
    assert.equal(sandboxedExeDrop.resolved_dir, gameDir);

    // 4. getCachedGameEntries caches by directory mtime fingerprint & invalidates cleanly
    invalidateEntryCache();
    let extractCalls = 0;
    const extractor = () => {
      extractCalls++;
      return [{ text: 'こんにちは', category: 'dialogue' as const }];
    };
    const e1 = getCachedGameEntries(gameDir, true, extractor);
    const e2 = getCachedGameEntries(gameDir, true, extractor);
    assert.equal(extractCalls, 1, 'Second extraction with unchanged files must hit mtime entry cache');
    assert.equal(e1.length, 1);
    assert.equal(e2.length, 1);

    // Force refresh or invalidate triggers re-extraction
    getCachedGameEntries(gameDir, true, extractor, true);
    assert.equal(extractCalls, 2);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('Plan A & Plan B redesign: TranslationCache.deleteMany, Workspace glossary integration, 4-step bar, and Editor batch/guard features', () => {
  // 1. TranslationCache.deleteMany removes selected sources cleanly without touching others
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-delmany-'));
  try {
    const cacheFile = path.join(tmpDir, 'translations_cache.json');
    const cache = new TranslationCache(cacheFile);
    cache.set('おはよう', '繁體中文', '早安', 'gemini-3.8-flash');
    cache.set('ありがとう', '繁體中文', '謝謝', 'gemini-3.8-flash');
    cache.set('おやすみ', '繁體中文', '晚安', 'gemini-3.8-flash');
    assert.equal(cache.countValid('繁體中文'), 3);

    const removed = cache.deleteMany(['おはよう', 'おやすみ', '存在しない'], '繁體中文');
    assert.equal(removed, 2);
    assert.equal(cache.get('おはよう', '繁體中文'), null);
    assert.equal(cache.get('おやすみ', '繁體中文'), null);
    assert.equal(cache.get('ありがとう', '繁體中文'), '謝謝');

    const reloaded = new TranslationCache(cacheFile);
    assert.equal(reloaded.countValid('繁體中文'), 1);
    assert.equal(reloaded.get('ありがとう', '繁體中文'), '謝謝');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  // 2. Plan A Workspace structure: 4-step workflow bar, 3-tab settings panel with Glossary moved into #tab-main, log filter/copy
  const webUi = readModularWebUi();
  const idxHtml = webUi.html;
  const mainEnd = idxHtml.indexOf('<section id="tab-editor"');
  const mainSection = idxHtml.slice(0, mainEnd);
  assert.ok(mainSection.includes('id="workflow-stepper"'), 'Workspace must include 4-step workflow bar');
  assert.ok(mainSection.includes('id="wf-step-1"') && mainSection.includes('id="wf-step-4"'));
  assert.ok(mainSection.includes('id="ws-pane-model"'));
  assert.ok(mainSection.includes('id="ws-pane-api"'));
  assert.ok(mainSection.includes('id="ws-pane-glossary"'));
  assert.ok(mainSection.includes('id="glossary_raw"'), 'Glossary textarea must live inside Workspace (#tab-main)');
  assert.ok(mainSection.includes('id="btn-log-warn"'));
  assert.ok(mainSection.includes('id="btn-copy-logs"'));

  // 3. Plan B Editor structure: batch action bar, select-all checkbox, live metrics, control-code guard, keyboard shortcuts
  assert.ok(idxHtml.includes('id="ed-batch-bar"'));
  assert.ok(idxHtml.includes('id="ed-select-all"'));
  assert.ok(idxHtml.includes('id="edit-live-metrics"'));
  assert.ok(idxHtml.includes('id="edit-code-guard"'));
  assert.ok(webUi.combined.includes('/api/editor/batch_reset'));
  assert.ok(webUi.combined.includes('/api/editor/batch_polish'));
  assert.ok(webUi.combined.includes('computeMissingControlCodes'));
  assert.ok(webUi.combined.includes('insertMissingControlCode'));

  // 4. Backend route registration check
  const editorRouteSrc = fs.readFileSync(path.resolve(process.cwd(), 'src', 'routes', 'editor.ts'), 'utf8');
  assert.ok(editorRouteSrc.includes("'/api/editor/batch_reset'"));
  assert.ok(editorRouteSrc.includes("'/api/editor/batch_polish'"));
});

test('PC <-> FapTool bidirectional save sync: multi-dir mirroring, >64KB keepalive fix, force saves, and runtime UI refresh', async () => {
  const {
    resolveSaveLocations,
    resolveSaveDir,
    listSaveSlots,
    readSaveBundle,
    writeSaveSlot,
    deleteSaveSlot,
    renderSaveSyncBridgeJs,
  } = await import('./saveSync');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-savesync-'));
  const vmTimers: ReturnType<typeof setTimeout>[] = [];
  try {
    // 1. MV layout with package.json main="www/index.html", empty www/save/, and real PC save in root save/
    const gameDir = path.join(tmpRoot, 'MV_SyncGame');
    fs.mkdirSync(path.join(gameDir, 'www', 'data'), { recursive: true });
    fs.mkdirSync(path.join(gameDir, 'www', 'save'), { recursive: true }); // empty dir
    fs.mkdirSync(path.join(gameDir, 'save'), { recursive: true }); // PC Game.exe saves here
    fs.writeFileSync(path.join(gameDir, 'package.json'), JSON.stringify({ main: 'www/index.html' }), 'utf8');
    fs.writeFileSync(path.join(gameDir, 'www', 'index.html'), '<html></html>', 'utf8');
    fs.writeFileSync(path.join(gameDir, 'www', 'data', 'System.json'), JSON.stringify({ gameTitle: 'MV Sync' }), 'utf8');
    fs.writeFileSync(path.join(gameDir, 'save', 'file1.rpgsave'), 'PC-SAVE-1', 'utf8');

    const loc = resolveSaveLocations(gameDir);
    assert.equal(loc.engine, 'MV');
    assert.equal(loc.saveDir, path.join(gameDir, 'save'), 'Must prefer dir that actually holds PC save files over empty www/save');
    assert.equal(resolveSaveDir(gameDir).saveDir, path.join(gameDir, 'save'));
    assert.ok(loc.mirrorDirs.includes(path.join(gameDir, 'www', 'save')), 'Must track existing www/save as mirror dir');

    // Reading list/bundle finds PC save
    const listed = listSaveSlots(gameDir);
    assert.equal(listed.slots.length, 1);
    assert.equal(listed.slots[0].slot, 'file1');

    // Writing a new slot from FapTool writes to primary save/ AND mirrors to existing www/save/
    const wr = writeSaveSlot(gameDir, 'file2', 'WEB-SAVE-2');
    assert.equal(wr.slot, 'file2');
    assert.equal(fs.readFileSync(path.join(gameDir, 'save', 'file2.rpgsave'), 'utf8'), 'WEB-SAVE-2');
    assert.equal(fs.readFileSync(path.join(gameDir, 'www', 'save', 'file2.rpgsave'), 'utf8'), 'WEB-SAVE-2');

    // Updating a save directly in www/save/ with a newer timestamp is picked up on merged read
    fs.writeFileSync(path.join(gameDir, 'www', 'save', 'file3.rpgsave'), 'WWW-ONLY-SAVE-3', 'utf8');
    const bundle = readSaveBundle(gameDir);
    assert.equal(bundle.slots['file1'].data, 'PC-SAVE-1');
    assert.equal(bundle.slots['file2'].data, 'WEB-SAVE-2');
    assert.equal(bundle.slots['file3'].data, 'WWW-ONLY-SAVE-3');

    // Deleting a slot removes it from BOTH primary and mirrored dirs
    const del = deleteSaveSlot(gameDir, 'file2');
    assert.equal(del, true);
    assert.equal(fs.existsSync(path.join(gameDir, 'save', 'file2.rpgsave')), false);
    assert.equal(fs.existsSync(path.join(gameDir, 'www', 'save', 'file2.rpgsave')), false);

    // 2. Execute renderSaveSyncBridgeJs in VM to test >64KB keepalive fix, force flag, $dataSystem=null safety, and UI refresh
    const bridgeCode = renderSaveSyncBridgeJs('gid-test', 'MZ', 'inst-1');

    const fetchCalls: Array<{ url: string; init: any }> = [];
    let globalInfoReloads = 0;
    let listWindowRefreshes = 0;
    let dataSystemReady = false;
    let bundlePollCount = 0;
    const localForageStore = new Map<string, string>();
    const postedMessages: any[] = [];

    const vmIntervals: ReturnType<typeof setInterval>[] = [];
    const mockSandbox: Record<string, any> = {
      console,
      setTimeout: (fn: (...args: any[]) => void, ms?: number) => {
        const id = setTimeout(fn, ms);
        vmTimers.push(id);
        return id;
      },
      clearTimeout,
      setInterval: (fn: (...args: any[]) => void, ms?: number) => {
        const id = setInterval(fn, ms);
        vmIntervals.push(id);
        return id;
      },
      clearInterval,
      Promise,
      Date,
      Math,
      JSON,
      Object,
      Array,
      String,
      Number,
      Boolean,
      RegExp,
      Error,
      encodeURIComponent,
      decodeURIComponent,
      $dataSystem: null,
      // Simulate real Chrome/Safari/Firefox built-in Web Storage API constructor present BEFORE RPG Maker loads!
      StorageManager: function BrowserNativeStorageManager() {},
      DataManager: {
        _globalInfo: [{ title: 'old' }],
        loadGlobalInfo() {
          globalInfoReloads++;
          return Promise.resolve();
        },
      },
      SceneManager: {
        _scene: {
          _listWindow: {
            refresh() {
              listWindowRefreshes++;
            },
          },
        },
      },
      fetch: async (url: string, init: any = {}) => {
        fetchCalls.push({ url, init });
        if (url.includes('/api/saves/gid-test/bundle')) {
          bundlePollCount++;
          const slots: Record<string, { data: string; mtimeMs: number; size: number }> = {
            file1: { data: 'INITIAL-PC-FILE1', mtimeMs: 1000, size: 16 },
          };
          if (bundlePollCount >= 2) {
            slots.file3 = { data: 'NEW-PC-FILE3', mtimeMs: 2500, size: 12 };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              engine: 'MZ',
              slots,
              count: Object.keys(slots).length,
              latestMtimeMs: bundlePollCount >= 2 ? 2500 : 1000,
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, mtimeMs: 2000 }),
        };
      },
      document: {
        visibilityState: 'visible',
        addEventListener() {},
      },
      window: null as any,
    };
    mockSandbox.window = mockSandbox;
    mockSandbox.window.location = { origin: 'http://localhost:3000' };
    mockSandbox.window.parent = {
      postMessage(msg: any) {
        postedMessages.push(msg);
      },
    };
    mockSandbox.window.addEventListener = () => {};

    const ctx = vm.createContext(mockSandbox);
    vm.runInContext(bridgeCode, ctx);

    // Bridge MUST NOT falsely stamp __faptoolHooked onto the browser's built-in StorageManager constructor
    assert.equal(mockSandbox.StorageManager.__faptoolHooked, undefined);

    // Now simulate rmmz_managers.js loading AFTER __r18_save_sync.js while $dataSystem is still null
    mockSandbox.StorageManager = {
      _forageKeys: [] as string[],
      forageKey(saveName: string) {
        if (!dataSystemReady) throw new TypeError("Cannot read properties of null (reading 'advanced')");
        return `rmmzsave.123.${saveName}`;
      },
      saveToForage(saveName: string, zip: string) {
        localForageStore.set(saveName, zip);
        return Promise.resolve();
      },
      loadFromForage(saveName: string) {
        if (!localForageStore.has(saveName)) return Promise.reject(new Error('not found'));
        return Promise.resolve(localForageStore.get(saveName));
      },
      forageExists(saveName: string) {
        return this._forageKeys.includes(this.forageKey(saveName));
      },
      removeForage(saveName: string) {
        localForageStore.delete(saveName);
        return Promise.resolve();
      },
      updateForageKeys() {
        return Promise.resolve();
      },
    };

    // Wait a tick for hook installer + initial bundle fetch while $dataSystem is still null (must NOT crash!)
    await new Promise((r) => setTimeout(r, 120));
    for (const iv of vmIntervals) clearInterval(iv);
    assert.equal(mockSandbox.StorageManager.__faptoolHooked, true, 'RPG Maker StorageManager must be hooked after replacing native browser StorageManager');
    assert.ok(mockSandbox.window.__FAPTOOL_SAVE_SYNC__, 'Bridge API must initialize even when $dataSystem is null');

    // Now simulate RPG Maker finishing boot ($dataSystem becomes available)
    dataSystemReady = true;
    mockSandbox.$dataSystem = { advanced: { gameId: 123 } };
    assert.equal(mockSandbox.StorageManager.forageExists('file1'), true, 'Initial PC save file1 must be hydrated');
    assert.equal(await mockSandbox.StorageManager.loadFromForage('file1'), 'INITIAL-PC-FILE1');

    // Save a large >100 KB payload -> keepalive MUST be omitted, force MUST be true
    const bigPayload = 'A'.repeat(110_000);
    await mockSandbox.StorageManager.saveToForage('file2', bigPayload);
    await new Promise((r) => setTimeout(r, 30));

    const bigPut = fetchCalls.find((c) => c.url.endsWith('/api/saves/gid-test/file2'));
    assert.ok(bigPut, 'Large save must issue PUT to /api/saves/:gid/file2');
    assert.equal(bigPut.init.keepalive, undefined, 'Payloads >48KB must NOT set keepalive:true (browser 64KiB cap)');
    const bigBody = JSON.parse(bigPut.init.body);
    assert.equal(bigBody.force, true, 'Explicit in-game saves must set force:true');
    assert.equal(bigBody.data.length, 110_000);

    // Save a small payload -> keepalive IS set to true
    await mockSandbox.StorageManager.saveToForage('config', '{"bgm":100}');
    await new Promise((r) => setTimeout(r, 30));
    const smallPut = fetchCalls.find((c) => c.url.endsWith('/api/saves/gid-test/config'));
    assert.ok(smallPut);
    assert.equal(smallPut.init.keepalive, true, 'Small saves <=48KB should keep keepalive:true');

    // Pull new PC save from host -> must hydrate file3 AND refresh DataManager._globalInfo & Scene_File._listWindow
    await mockSandbox.window.__FAPTOOL_SAVE_SYNC__.syncNow();
    assert.equal(await mockSandbox.StorageManager.loadFromForage('file3'), 'NEW-PC-FILE3');
    assert.ok(globalInfoReloads >= 1, 'Syncing changed PC saves must reload DataManager.loadGlobalInfo()');
    assert.ok(listWindowRefreshes >= 1, 'Syncing changed PC saves must refresh open Scene_File._listWindow');
    assert.ok(postedMessages.some((m) => m && m.type === 'faptool-save-sync'), 'Bridge must notify parent Play Shell');
  } finally {
    for (const id of vmTimers) clearTimeout(id);
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('QoL plugin, MenuTranslate multi-line hook, and Play Shell controls all operate reliably', async () => {
  const { analyzeGameQolMetadata, renderQolPluginJs } = await import('./qolPlugin');
  const { renderPlayShellHtml } = await import('./lanPortal');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-qol-verify-'));
  const vmTimers: ReturnType<typeof setTimeout>[] = [];
  try {
    // 1. Metadata analyzer discovers translated TC/SC recollection maps & CommonEvents Transfer(201) targets
    const gameDir = path.join(tmpRoot, 'QoLGame');
    fs.mkdirSync(path.join(gameDir, 'data'), { recursive: true });
    fs.writeFileSync(
      path.join(gameDir, 'data', 'System.json'),
      JSON.stringify({
        gameTitle: 'QoL Test',
        switches: ['', 'CG_Scene_01', '回憶相簿解鎖', '劇情自動開關'],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(gameDir, 'data', 'MapInfos.json'),
      JSON.stringify([
        null,
        { id: 1, name: '開始村莊' },
        { id: 2, name: 'MAP002' },
        { id: 3, name: '特典畫廊' },
      ]),
      'utf8',
    );
    fs.writeFileSync(
      path.join(gameDir, 'data', 'CommonEvents.json'),
      JSON.stringify([
        null,
        {
          id: 1,
          name: '前往回憶房',
          trigger: 0,
          switchId: 0,
          list: [{ code: 201, indent: 0, parameters: [0, 2, 7, 9, 2, 0] }],
        },
      ]),
      'utf8',
    );
    fs.writeFileSync(
      path.join(gameDir, 'data', 'Map002.json'),
      JSON.stringify({ width: 15, height: 15, events: [null] }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(gameDir, 'data', 'Map003.json'),
      JSON.stringify({ width: 15, height: 15, events: [null] }),
      'utf8',
    );

    const meta = analyzeGameQolMetadata(gameDir);
    assert.ok(meta.recollectionMaps.some((m) => m.id === 2 && m.spawnX === 7 && m.spawnY === 9), 'Must detect recollection map via CommonEvent Transfer(201)');
    assert.ok(meta.recollectionMaps.some((m) => m.id === 3), 'Must detect TC translated recollection map 特典畫廊');
    assert.ok(meta.safeRecollectionSwitches.includes(1) && meta.safeRecollectionSwitches.includes(2), 'Must include CG & 回憶相簿 switches');

    // 2. Run R18Translator_QoL.js inside VM (Play Shell mode -> no standalone floating overlay)
    const { code: qolCode } = renderQolPluginJs(gameDir);
    const parentPosts: any[] = [];
    const switchesState: Record<number, boolean> = {};
    let transferredTo: any = null;
    let battleEndChecks = 0;
    let commandSelectionEnded = false;
    let statusRefreshed = 0;

    let currentMapId = 1;
    function Game_Player() {}
    Game_Player.prototype.isDebugThrough = () => false;
    Game_Player.prototype.realMoveSpeed = () => 4;
    Game_Player.prototype.reserveTransfer = (mapId: number, x: number, y: number) => {
      transferredTo = { mapId, x, y };
      currentMapId = mapId;
    };

    function Game_BattlerBase(this: any) {
      this._hp = 100;
      this._states = [] as number[];
    }
    Game_BattlerBase.prototype.setHp = function (hp: number) {
      this._hp = hp;
    };
    Game_BattlerBase.prototype.die = function () {
      this._hp = 0;
    };
    Game_BattlerBase.prototype.deathStateId = () => 1;
    Game_BattlerBase.prototype.isActor = () => true;
    Game_BattlerBase.prototype.recoverAll = function () {
      this._hp = 100;
    };

    function Game_Battler(this: any) {
      Game_BattlerBase.call(this);
    }
    Game_Battler.prototype = Object.create(Game_BattlerBase.prototype);
    Game_Battler.prototype.addState = function (stateId: number) {
      this._states.push(stateId);
    };

    function Game_Actor(this: any) {
      Game_Battler.call(this);
    }
    Game_Actor.prototype = Object.create(Game_Battler.prototype);
    Game_Actor.prototype.gainHp = function (v: number) {
      this._hp += v;
    };

    function Scene_Map(this: any) {
      this.menuCalling = false;
      this._statusWindow = { refresh: () => { statusRefreshed++; } };
    }
    Scene_Map.prototype.onMapLoaded = function () {};
    Scene_Map.prototype.isMenuEnabled = () => true;

    const actor1 = new (Game_Actor as any)();
    actor1._hp = 0; // start dead to verify godMode revives actor
    const enemy1 = {
      _hp: 500,
      isAlive() { return this._hp > 0; },
      die() { this._hp = 0; },
      setHp(v: number) { this._hp = v; },
    };
    const activeScene = new (Scene_Map as any)();

    const qolSandbox: Record<string, any> = {
      console,
      setTimeout: (fn: (...args: any[]) => void, ms?: number) => {
        const id = setTimeout(fn, ms);
        vmTimers.push(id);
        return id;
      },
      clearTimeout,
      setInterval: () => 0,
      clearInterval: () => {},
      Math,
      JSON,
      Object,
      Array,
      String,
      Number,
      Boolean,
      RegExp,
      Error,
      Game_Player,
      Game_BattlerBase,
      Game_Battler,
      Game_Actor,
      Scene_Map,
      SceneManager: { _scene: activeScene },
      BattleManager: {
        checkBattleEnd() {
          battleEndChecks++;
        },
      },
      Input: { _currentState: {} as Record<string, boolean>, _latestButton: null, _pressedTime: 0 },
      $gamePlayer: Object.assign(new (Game_Player as any)(), { x: 3, y: 4, direction: () => 2 }),
      $gameMap: { mapId: () => currentMapId },
      $gameSwitches: {
        value: (id: number) => !!switchesState[id],
        setValue: (id: number, v: boolean) => { switchesState[id] = !!v; },
      },
      $gameParty: {
        _gold: 0,
        _inBattle: true,
        inBattle() { return this._inBattle; },
        members: () => [actor1],
        gainGold(n: number) { this._gold += n; },
      },
      $gameTroop: {
        members: () => [enemy1],
      },
      $dataSystem: { switches: ['', 'CG_Scene_01', '回憶相簿解鎖', '劇情自動開關'] },
      $dataMapInfos: [null, { id: 1, name: '開始村莊' }, { id: 2, name: 'MAP002' }, { id: 3, name: '特典畫廊' }],
      document: {
        title: 'QoL Test',
        body: { appendChild() {} },
        getElementById: () => null,
        createElement: () => ({ style: {}, addEventListener() {}, appendChild() {}, querySelectorAll: () => [] }),
        addEventListener() {},
        dispatchEvent() {},
      },
      window: null as any,
    };
    qolSandbox.window = qolSandbox;
    qolSandbox.window.location = { origin: 'http://localhost:3000' };
    qolSandbox.window.focus = () => {};
    qolSandbox.window.addEventListener = () => {};
    qolSandbox.window.dispatchEvent = () => {};
    qolSandbox.window.parent = {
      __R18_QOL_OUTER__: true,
      postMessage(msg: any) {
        parentPosts.push(msg);
      },
    };

    const qolCtx = vm.createContext(qolSandbox);
    vm.runInContext(qolCode, qolCtx);
    await new Promise((r) => setTimeout(r, 40));

    const api = qolSandbox.window.__R18_QOL_API__;
    assert.ok(api, 'QoL API must be exported on window.__R18_QOL_API__');

    // God mode revives dead actor and blocks gainHp(-999), setHp(0), die(), and instant-death addState(1)
    api.toggleGodMode();
    assert.equal(api.getState().godMode, true);
    assert.ok(actor1._hp >= 1, 'Enabling godMode must revive dead actor');
    actor1.gainHp(-999);
    assert.ok(actor1._hp >= 1, 'godMode must block negative gainHp');
    actor1.setHp(0);
    assert.ok(actor1._hp >= 1, 'godMode must clamp setHp(0) to >=1');
    actor1.die();
    assert.ok(actor1._hp >= 1, 'godMode must block die()');
    actor1.addState(1);
    assert.equal(actor1._states.includes(1), false, 'godMode must block deathStateId via addState');

    // Instant win battle ends command selection, kills enemy, calls checkBattleEnd
    activeScene.endCommandSelection = () => { commandSelectionEnded = true; };
    api.instantWinBattle();
    assert.equal(commandSelectionEnded, true);
    assert.equal(enemy1._hp, 0);
    assert.equal(battleEndChecks, 1);

    // Give gold & heal refreshes status window
    api.giveGoldAndHeal();
    assert.equal(qolSandbox.$gameParty._gold, 999999);
    assert.ok(statusRefreshed >= 1);

    // Trigger menu on Scene_Map directly sets menuCalling = true
    api.triggerMenu();
    assert.equal(activeScene.menuCalling, true);

    // Unlock & restore CG switches updates state + posts to parent
    api.unlockAllSwitches();
    assert.equal(api.getState().switchesUnlocked, true);
    assert.equal(switchesState[1], true);
    assert.equal(switchesState[2], true);
    api.unlockAllSwitches();
    assert.equal(api.getState().switchesUnlocked, false);
    assert.equal(switchesState[1], false);

    // Recollection warp cycles through all detected recollection rooms (Map 3 -> Map 2) and then returns to original Map 1
    qolSandbox.$gameParty._inBattle = false;
    api.warpRecollection();
    assert.equal(api.getState().inRecollection, true);
    assert.equal(transferredTo.mapId, 3);
    api.warpRecollection();
    assert.equal(api.getState().inRecollection, true);
    assert.equal(transferredTo.mapId, 2);
    api.warpRecollection();
    assert.equal(api.getState().inRecollection, false);
    assert.equal(transferredTo.mapId, 1);
    assert.ok(parentPosts.some((p) => p && p.type === 'faptool-qol-state' && 'switchesUnlocked' in p && 'inRecollection' in p));

    // 3. MenuTranslate plugin translates multi-line strings line-by-line while preserving addCommand symbol/ext
    const menuJs = renderMenuHookPluginJs({
      'ニューゲーム': '新遊戲',
      'セーブする': '儲存進度',
      '現在の状態を記録します。': '記錄目前的進度。',
    });
    const addedCommands: any[] = [];
    const helpTexts: string[] = [];
    function Window_Command() {}
    Window_Command.prototype.addCommand = function (name: string, symbol: string, enabled?: boolean, ext?: any) {
      addedCommands.push({ name, symbol, enabled, ext });
    };
    function Window_Help() {}
    Window_Help.prototype.setText = function (text: string) {
      helpTexts.push(text);
    };
    const menuSandbox: Record<string, any> = {
      Window_Command,
      Window_Help,
      window: null as any,
      setTimeout: (fn: (...args: any[]) => void, ms?: number) => {
        const id = setTimeout(fn, ms);
        vmTimers.push(id);
        return id;
      },
    };
    menuSandbox.window = menuSandbox;
    vm.runInContext(menuJs, vm.createContext(menuSandbox));
    await new Promise((r) => setTimeout(r, 20));
    new (Window_Command as any)().addCommand('ニューゲーム', 'newGame', true, { slot: 1 });
    assert.deepEqual(addedCommands[0], { name: '新遊戲', symbol: 'newGame', enabled: true, ext: { slot: 1 } });
    new (Window_Help as any)().setText('セーブする\n現在の状態を記録します。');
    assert.equal(helpTexts[0], '儲存進度\n記錄目前的進度。');

    // 4. Play Shell HTML contract check
    const shellHtml = renderPlayShellHtml('g1', 'Demo', { engine: 'MZ', initialSaveCount: 1 });
    assert.ok(shellHtml.includes('id="btn-qol-warp"'), 'Play Shell must include btn-qol-warp');
    assert.ok(shellHtml.includes('id="btn-qol-cg"'), 'Play Shell must include btn-qol-cg');
    assert.ok(shellHtml.includes('AUTO_CLOSE_ACTS'), 'Play Shell must auto-close panel on immediate screen actions');
    assert.ok(shellHtml.indexOf('focusGameFrame();') < shellHtml.indexOf('api[act]()'), 'Play Shell must focus game iframe BEFORE invoking api[act]()');
  } finally {
    for (const id of vmTimers) clearTimeout(id);
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('UTF-8 Beta (CP65001) & non-Shift-JIS path fixes: Shift-JIS detector, ASCII junction, Win11 manifest, Locale Remulator auto-switch, and region settings firewall', async () => {
  const {
    findNonShiftJisChars,
    isPureAsciiPath,
    ensureAsciiLaunchDir,
    buildLocaleRemulatorConfigXml,
    buildJapaneseActiveCodePageManifest,
    hasEmbeddedPeManifest,
    writeWindowsLocaleSupportFiles,
    installLocaleRemulator,
    detectLocaleRemulator,
    launchGameWithLocaleEmulator,
    LE_PROFILE_GUID,
  } = await import('./localeFixer');
  const { classifyRemotePlayOnlyRequest } = await import('./mobileAccess');
  const { default: JSZip } = await import('jszip');

  const buildMockPe = (arch: 'x86' | 'x64', embedManifest = false): Buffer => {
    const buf = Buffer.alloc(embedManifest ? 512 : 256, 0);
    buf[0] = 0x4d;
    buf[1] = 0x5a;
    const peOff = 0x80;
    buf.writeUInt32LE(peOff, 0x3c);
    buf[peOff] = 0x50;
    buf[peOff + 1] = 0x45;
    buf.writeUInt16LE(arch === 'x64' ? 0x8664 : 0x014c, peOff + 4);
    buf.writeUInt16LE(arch === 'x64' ? 0x020b : 0x010b, peOff + 24);
    if (embedManifest) {
      Buffer.from('<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">', 'utf8').copy(buf, 260);
    }
    return buf;
  };

  // 1. Shift-JIS (CP932) representability checker catches Simplified Chinese '风' (U+98CE) in user's real path
  assert.deepEqual(
    findNonShiftJisChars('F:\\DLsite\\対魔忍\\対魔忍ユキカゼ 雪风 Animation\\Lbk-30068.exe'),
    ['风'],
  );
  assert.deepEqual(findNonShiftJisChars('F:\\DLsite\\対魔忍\\対魔忍ユキカゼ Animation'), []);
  assert.equal(isPureAsciiPath('C:\\FapTool\\locale_links\\g_1234abcd\\Lbk-30068.exe'), true);
  assert.equal(isPureAsciiPath('F:\\DLsite\\対魔忍\\Lbk-30068.exe'), false);

  // 2. Locale Remulator XML & Win11 activeCodePage manifest contract
  const lrXml = buildLocaleRemulatorConfigXml();
  assert.ok(lrXml.includes('<Profiles Type="exe">'));
  assert.ok(lrXml.includes(`Guid="${LE_PROFILE_GUID}"`));
  assert.ok(lrXml.includes('<CodePage>932</CodePage>'));
  assert.ok(lrXml.includes('<LCID>1041</LCID>'));
  assert.ok(lrXml.includes('<Bias>540</Bias>'));
  assert.ok(lrXml.includes('<HookLCID>true</HookLCID>'));

  const win11Manifest = buildJapaneseActiveCodePageManifest('Lbk-30068.exe');
  assert.ok(win11Manifest.includes('<activeCodePage xmlns="http://schemas.microsoft.com/SMI/2019/WindowsSettings">ja-JP</activeCodePage>'));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-utf8-locale-'));
  try {
    // 3. Pure-ASCII directory junction for non-Shift-JIS path & idempotent reuse
    const gameDir = path.join(tmpRoot, '対魔忍ユキカゼ 雪风 Animation');
    const toolsDir = path.join(tmpRoot, 'tools');
    fs.mkdirSync(gameDir, { recursive: true });
    fs.mkdirSync(toolsDir, { recursive: true });

    const gameExe = path.join(gameDir, 'Lbk-30068.exe');
    fs.writeFileSync(gameExe, buildMockPe('x86', false));
    assert.equal(hasEmbeddedPeManifest(gameExe), false);

    const embeddedExe = path.join(tmpRoot, 'Embedded.exe');
    fs.writeFileSync(embeddedExe, buildMockPe('x86', true));
    assert.equal(hasEmbeddedPeManifest(embeddedExe), true);

    // writeWindowsLocaleSupportFiles creates .manifest when exe has no embedded manifest
    const support = writeWindowsLocaleSupportFiles(gameDir);
    assert.ok(support.createdFiles.includes('Lbk-30068.exe.manifest'));
    assert.ok(fs.existsSync(path.join(gameDir, 'Lbk-30068.exe.manifest')));

    const link1 = ensureAsciiLaunchDir(gameDir, toolsDir, { platform: process.platform });
    assert.equal(link1.usedJunction, true, 'Expected pure-ASCII directory link to be created');
    assert.equal(isPureAsciiPath(link1.launchDir), true);
    assert.equal(fs.existsSync(path.join(link1.launchDir, 'Lbk-30068.exe')), true);
    const link2 = ensureAsciiLaunchDir(gameDir, toolsDir, { platform: process.platform });
    assert.equal(link2.usedJunction, true);
    assert.equal(link2.launchDir, link1.launchDir, 'Must reuse existing ASCII junction idempotently');

    // 4. installLocaleRemulator extracts nested official ZIP, validates 4 core files, and writes LRConfig.xml
    const lrZip = new JSZip();
    lrZip.file('Locale_Remulator.1.6.0/LRProc.exe', buildMockPe('x86'));
    lrZip.file('Locale_Remulator.1.6.0/LRHookx32.dll', Buffer.from('MZ-lr32'));
    lrZip.file('Locale_Remulator.1.6.0/LRHookx64.dll', Buffer.from('MZ-lr64'));
    lrZip.file('Locale_Remulator.1.6.0/LRSubMenus.dll', Buffer.from('MZ-lrsub'));
    const lrZipBuf = await lrZip.generateAsync({ type: 'nodebuffer' });

    const fakeLrFetch = (async (url: string | URL) => {
      const s = String(url);
      if (s.includes('InWILL/Locale_Remulator') && s.includes('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v1.6.0',
            assets: [
              {
                name: 'Locale_Remulator.1.6.0.zip',
                browser_download_url:
                  'https://github.com/InWILL/Locale_Remulator/releases/download/v1.6.0/Locale_Remulator.1.6.0.zip',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (s.includes('Locale_Remulator')) {
        return new Response(new Uint8Array(lrZipBuf), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const lrInstalled = await installLocaleRemulator(toolsDir, fakeLrFetch);
    assert.equal(lrInstalled.ok, true);
    assert.equal(lrInstalled.version, 'v1.6.0');
    const lrStatus = detectLocaleRemulator(toolsDir);
    assert.equal(lrStatus.installed, true);
    assert.deepEqual(lrStatus.missing_core_dlls, []);
    assert.ok(fs.existsSync(path.join(toolsDir, 'LocaleRemulator', 'LRConfig.xml')));

    // 5. launchGameWithLocaleEmulator under Windows UTF-8 Beta (ACP = 65001) + '雪风' path:
    //    auto-uses pure-ASCII junction + Locale Remulator (LRProc.exe [GUID, asciiExe]) + surfaces utf8_beta_warning
    const spawned: Array<{ exe: string; args: string[]; cwd: string; mode?: string }> = [];
    const mockSpawn = async (exe: string, args: string[], cwd: string, mode?: string) => {
      spawned.push({ exe, args, cwd, mode });
    };

    const resUtf8 = await launchGameWithLocaleEmulator(gameDir, toolsDir, {
      platform: 'win32',
      systemAcp: 65001,
      fetchFn: fakeLrFetch,
      spawnFn: mockSpawn,
    });
    assert.equal(resUtf8.ok, true);
    assert.equal(resUtf8.mode, 'locale_remulator');
    assert.equal(resUtf8.utf8_beta_enabled, true);
    assert.equal(resUtf8.used_ascii_junction, true);
    assert.deepEqual(resUtf8.non_sjis_chars, ['风']);
    assert.ok(String(resUtf8.utf8_beta_warning || '').includes('UTF-8'));
    assert.equal(spawned.length, 1);
    assert.equal(path.basename(spawned[0].exe), 'LRProc.exe');
    assert.equal(spawned[0].args[0], LE_PROFILE_GUID);
    assert.equal(isPureAsciiPath(spawned[0].args[1]), true, 'Launched exe path under junction must be pure ASCII');
    assert.equal(spawned[0].args[1].includes('风'), false);
    assert.equal(isPureAsciiPath(spawned[0].cwd), true);
    assert.equal(spawned[0].mode, 'locale_remulator');

    // 6. launchGameWithLocaleEmulator under normal Big5 (ACP = 950) + '雪风' path:
    //    uses classic LEProc.exe with pure-ASCII junction so Shift-JIS game never sees '风'
    const leDir = path.join(toolsDir, 'LocaleEmulator');
    fs.mkdirSync(leDir, { recursive: true });
    fs.writeFileSync(path.join(leDir, 'LEProc.exe'), buildMockPe('x86'));
    fs.writeFileSync(path.join(leDir, 'LECommonLibrary.dll'), Buffer.from('MZ-cl'));
    fs.writeFileSync(path.join(leDir, 'LoaderDll.dll'), Buffer.from('MZ-ld'));
    fs.writeFileSync(path.join(leDir, 'LocaleEmulator.dll'), Buffer.from('MZ-le'));

    const resBig5 = await launchGameWithLocaleEmulator(gameDir, toolsDir, {
      platform: 'win32',
      systemAcp: 950,
      spawnFn: mockSpawn,
    });
    assert.equal(resBig5.ok, true);
    assert.equal(resBig5.mode, 'locale_emulator');
    assert.equal(Boolean(resBig5.utf8_beta_enabled), false);
    assert.equal(resBig5.used_ascii_junction, true);
    assert.deepEqual(resBig5.non_sjis_chars, ['风']);
    assert.equal(spawned.length, 2);
    assert.equal(path.basename(spawned[1].exe), 'LEProc.exe');
    assert.equal(isPureAsciiPath(spawned[1].args[0]), true);
    assert.equal(spawned[1].args[0].includes('风'), false);

    // 7. Security: remote LAN/cloud clients are strictly blocked from opening Windows Region Settings
    assert.equal(classifyRemotePlayOnlyRequest('POST', '/api/locale/open_region_settings'), 'deny_json');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v2.10.8 one-click external tunnel fixes: zero-DNS-poisoning guards, corrupted binary auto-ignore, edge-IP probe validation, and Library UI status/link fixes', async () => {
  const {
    findCloudflaredBinary,
    explainTunnelError,
    resolveTryCloudflareAuthoritativeIps,
    resolveViaPublicDoh,
  } = await import('./tunnelManager');
  const { probeHttpsViaIp } = await import('./networkManager');

  // 1. Non-trycloudflare hosts are strictly rejected by authoritative NS & DoH helpers
  assert.deepEqual(await resolveTryCloudflareAuthoritativeIps('example.com'), []);
  assert.deepEqual(await resolveViaPublicDoh('example.com'), []);

  // 2. probeHttpsViaIp validates IPv4 and HTTPS protocol cleanly
  const badIp = await probeHttpsViaIp('https://abc.trycloudflare.com', 'not-an-ip', 'inst1', 500);
  assert.equal(badIp.reachable, false);
  assert.ok(badIp.error.includes('無效'));
  const badProto = await probeHttpsViaIp('http://abc.trycloudflare.com', '104.16.230.132', 'inst1', 500);
  assert.equal(badProto.reachable, false);
  assert.ok(badProto.error.includes('https'));

  // 3. explainTunnelError handles unwrapped undici network cause codes
  assert.ok(explainTunnelError('ENOTFOUND: getaddrinfo ENOTFOUND x.trycloudflare.com').includes('DNS'));
  assert.ok(explainTunnelError('ECONNRESET: socket hang up').includes('ECONNRESET'));
  assert.ok(explainTunnelError('ETIMEDOUT').includes('逾時'));
  assert.ok(explainTunnelError('UNABLE_TO_VERIFY_LEAF_SIGNATURE').includes('TLS'));

  // 4. Corrupted / 0-byte auto-downloaded cloudflared binary in <dataDir>/bin is ignored so it self-heals
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-cf-corrupt-'));
  try {
    const binDir = path.join(tmpRoot, 'data', 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const badBin = path.join(binDir, 'cloudflared.exe');
    fs.writeFileSync(badBin, Buffer.alloc(128, 0));
    const foundCorrupt = findCloudflaredBinary({
      installRoot: path.join(tmpRoot, 'install'),
      appRoot: path.join(tmpRoot, 'app'),
      dataDir: path.join(tmpRoot, 'data'),
      platform: 'win32',
      env: { PATH: '' },
    });
    assert.equal(foundCorrupt, null, 'Truncated/corrupted auto-downloaded cloudflared.exe must be ignored');

    // Valid-sized binary is accepted
    fs.writeFileSync(badBin, Buffer.alloc(150_000, 0x4d));
    const foundValid = findCloudflaredBinary({
      installRoot: path.join(tmpRoot, 'install'),
      appRoot: path.join(tmpRoot, 'app'),
      dataDir: path.join(tmpRoot, 'data'),
      platform: 'win32',
      env: { PATH: '' },
    });
    assert.equal(foundValid, badBin);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  // 5. Library UI displays live tunnel phase_label, persists error text in #lan-status-box, and uses activeUrl href
  const remoteLibJs = fs.readFileSync(path.resolve(process.cwd(), 'web_ui', 'js', 'remoteLibrary.js'), 'utf8');
  assert.ok(remoteLibJs.includes('const linkHref = isTunnelOn && tunnel.url ? activeUrl : portalHref;'));
  assert.ok(remoteLibJs.includes('tunnel.phase === "error" && tunnel.error'));
});

test('v2.10.9 WOLF RPG v3.5 & WolfPro (GamePro.exe): LZ4 decompression/re-compression, ProV3 AES+SHA512 decryption, real FE FF FF FF DB schema, two-pass unpack, and Step 04 status', async () => {
  const cryptoMod = await import('node:crypto');
  const {
    lz4CompressBlock,
    lz4DecompressBlock,
    wolfSha512Hex,
    decodeWolfContainer,
  } = await import('./wolfCodec');
  const {
    inspectWolfGame,
    extractWolfEntries,
    extractWolfTerms,
    patchWolfGame,
    restoreWolfGame,
  } = await import('./wolfParser');
  const { unpackWolfGameArchives } = await import('./wolfUnpacker');

  // 1. LZ4 raw block round-trip across tiny (<13B), repetitive RLE, and multi-KB structured binary payloads
  for (const sample of [
    Buffer.alloc(0),
    Buffer.from('short-lz4', 'utf8'),
    Buffer.from('辺境のアレグリア・テスト会話データ！'.repeat(80), 'utf8'),
    Buffer.concat([
      cryptoMod.randomBytes(64),
      Buffer.alloc(512, 0xaa),
      Buffer.from('WOLF_V35_LZ4_PAYLOAD_'.repeat(120), 'utf8'),
      cryptoMod.randomBytes(37),
    ]),
  ]) {
    const compressed = lz4CompressBlock(sample);
    const restored = lz4DecompressBlock(compressed, sample.length);
    assert.equal(restored.equals(sample), true, `LZ4 round-trip failed for len=${sample.length}`);
  }

  // Helpers to build authentic WOLF RPG v3.5 binary files
  const u32 = (n: number): Buffer => {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32LE(n >>> 0, 0);
    return b;
  };
  const i32 = (n: number): Buffer => {
    const b = Buffer.allocUnsafe(4);
    b.writeInt32LE(n | 0, 0);
    return b;
  };
  const wolfUtf8Str = (s: string): Buffer => {
    const body = Buffer.from(s.replace(/\n/g, '\r\n'), 'utf8');
    return Buffer.concat([u32(body.length + 1), body, Buffer.from([0x00])]);
  };
  const wolfV35Cmd = (intArgs: number[], strArgs: string[], v35Tail: number[] = [0x01, 0x00]): Buffer => {
    const ints = Buffer.concat(intArgs.map((v) => i32(v)));
    const strs = Buffer.concat(strArgs.map((s) => wolfUtf8Str(s)));
    return Buffer.concat([
      Buffer.from([intArgs.length]),
      ints,
      Buffer.from([0x00, strArgs.length]),
      strs,
      Buffer.from([0x00]), // normal command terminator (no move route)
      Buffer.from([v35Tail.length, ...v35Tail]), // WOLF v3.5 trailing unknown bytes
    ]);
  };
  const wrapLz4Payload = (header: Buffer, uncompressedBody: Buffer): Buffer => {
    const comp = lz4CompressBlock(uncompressedBody);
    return Buffer.concat([header, u32(uncompressedBody.length), u32(comp.length), comp]);
  };

  // Authentic WolfPro v3.5 (`ProV3`, `raw[1] = 0x50`, `raw[5] = 0x57`) encryptor matching `WolfDataDecrypt::decryptV3_5`
  const encryptProV35Dat = (
    plainWithoutMagic: Buffer,
    staticSalt: string,
    seedIndices: [number, number, number],
  ): Buffer => {
    const prefix143 = Buffer.alloc(143, 0x21);
    prefix143[0] = 0x33;
    prefix143[1] = 0x50; // WolfPro marker 'P'
    prefix143[3] = 0x77;
    prefix143[5] = 0x57; // ProV3 / WOLF v3.5
    prefix143[6] = 0x42;
    prefix143[7] = 0x19; // d0
    prefix143[8] = 0x61;
    prefix143[9] = 0x9c;
    prefix143[11] = 0x2b; // d1
    prefix143[12] = 0x44; // rng seed & salt byte
    prefix143[13] = 0x5d; // d2
    prefix143[14] = 0x3a;

    const data = Buffer.concat([prefix143, plainWithoutMagic]);

    // Step A (inverse of decrypt step 2): AES-128-CTR on [20 .. 20 + aesSize)
    let msvcState = data[12] >>> 0;
    const msvcNext = () => {
      msvcState = (Math.imul(msvcState, 214013) + 2531011) >>> 0;
      return (msvcState >>> 16) & 0x7fff;
    };
    let aesSize = data.length - 20;
    const r1 = (msvcNext() % 126) + 200;
    if (aesSize >= r1) {
      const newSize = (msvcNext() % 126) + 200;
      if (aesSize > newSize) aesSize = newSize;
    }

    const d0 = data[7];
    const d1 = data[11];
    const d2 = data[13];
    const dynSalt = [
      ((d0 + 2 * d1) % 0xf6) & 0xff,
      (d2 ^ data[14]) & 0xff,
      (d0 ^ data[12]) & 0xff,
      (d0 + d2 - d1) & 0xff,
    ].map((c) => (c !== 0 ? c : 1));
    const hashHex = wolfSha512Hex(Buffer.concat([Buffer.from(dynSalt), Buffer.from(staticSalt, 'ascii')]));
    const aesKey = Buffer.from(hashHex.slice(12, 28), 'ascii');
    const aesIv = Buffer.from(hashHex.slice(73, 89), 'ascii');
    if (aesSize > 0) {
      const cipher = cryptoMod.createCipheriv('aes-128-ctr', aesKey, aesIv);
      const encSlice = Buffer.concat([cipher.update(data.subarray(20, 20 + aesSize)), cipher.final()]);
      encSlice.copy(data, 20);
    }

    // Step B (inverse of decrypt step 1): Xorshift stream XOR from offset 0x0A
    let seedState = (((0x0b << 24) | (data[seedIndices[0]] << 16) | (data[seedIndices[1]] << 8) | data[seedIndices[2]]) >>> 0);
    seedState = (seedState ^ (seedState << 11)) >>> 0;
    seedState = (seedState ^ (seedState >>> 19)) >>> 0;
    seedState = (seedState ^ (seedState << 7)) >>> 0;
    let rn = seedState | 0;
    for (let i = 0x0a; i < data.length; i++) {
      const t = ((rn << 15) ^ rn) | 0;
      const v1 = ((t >> 21) ^ t) | 0;
      rn = ((v1 << 9) ^ v1) | 0;
      data[i] = (data[i] ^ (rn % 0xf9)) & 0xff;
    }
    return data;
  };

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-wolf35-'));
  try {
    const gameDir = path.join(tmpRoot, '辺境のアレグリア');
    const basicDir = path.join(gameDir, 'Data', 'BasicData');
    const mapDir = path.join(gameDir, 'Data', 'MapData');
    fs.mkdirSync(basicDir, { recursive: true });
    fs.mkdirSync(mapDir, { recursive: true });
    fs.writeFileSync(path.join(gameDir, 'GamePro.exe'), Buffer.alloc(4096, 0x4d));

    // A. Authentic WOLF v3.5 LZ4-compressed Map001.mps (25-byte header, byte[16] = 0x55 'U', version = 0x67)
    const mapHeader = Buffer.alloc(25, 0);
    Buffer.from('WOLFM\0', 'ascii').copy(mapHeader, 10);
    mapHeader[16] = 0x55; // 'U' UTF-8 flag
    mapHeader.writeUInt32LE(0x67, 20); // WOLF v3.5 map version
    mapHeader[24] = 0x01;

    const mapW = 4;
    const mapH = 3;
    const mapCommands = [
      wolfV35Cmd([101], ['辺境の街アレグリアへようこそ！']),
      wolfV35Cmd([102, 0x02], ['宿屋に泊まる', '遺跡を探索する']),
      wolfV35Cmd([122, 1000000, 0x00], ['アレグリアの紋章']),
      wolfV35Cmd([122, 1000001, 0x00], ['内部分岐モードA']), // protected via Command 112!
      wolfV35Cmd([150, 2 << 4, 0, 0, 0, 0], ['第１章：辺境の旅立ち']), // PictureType::text === 2!
      wolfV35Cmd([150, 0, 0, 0, 0, 0], ['Picture/stand_hero.png']), // file picture -> must skip!
      wolfV35Cmd([300, 0, 0x20], ['会話表示コモン', '村長「この先の森には魔物が潜んでおるぞ。」']), // 300: skip [0], extract [1]!
      wolfV35Cmd([210, 500001, 0x20], ['通常', '少女は静かに微笑みながら頷いた。']), // 210: skip short flag '通常', extract dialogue!
    ];
    const pageBuf = Buffer.concat([
      Buffer.from([0x79]),
      u32(0),
      wolfUtf8Str('CharaChip/villager.png'),
      Buffer.alloc(46, 0), // 4 graphic + 37 conditions + 4 movement + 1 flag
      u32(0), // 0 page move routes
      u32(mapCommands.length),
      ...mapCommands,
      u32(0), // commandEnd
      Buffer.from([0, 0, 0, 0x7a]), // shadow + collision + 0x7A Page End
    ]);
    const eventBuf = Buffer.concat([
      Buffer.from([0x6f]),
      u32(1),
      wolfUtf8Str('村長イベント'),
      u32(2),
      u32(1),
      u32(1), // 1 page
      u32(0),
      pageBuf,
      Buffer.from([0x70]), // 0x70 Event End
    ]);
    const mapBodyUncompressed = Buffer.concat([
      u32(0), // tilesetId
      u32(mapW),
      u32(mapH),
      u32(1), // eventsCount
      Buffer.alloc(mapW * mapH * 12, 0), // 3-layer tile grid
      eventBuf,
      Buffer.from([0x66]), // 0x66 Map End
    ]);
    const origMapRaw = wrapLz4Payload(mapHeader, mapBodyUncompressed);
    const mapFilePath = path.join(mapDir, 'Map001.mps');
    fs.writeFileSync(mapFilePath, origMapRaw);

    // B. WolfPro v3.5 encrypted + LZ4-compressed (0x93) CommonEvent.dat
    const ceHeader = Buffer.from([0x00, 0x57, 0x00, 0x00, 0x4f, 0x4c, 0x55, 0x46, 0x43, 0x00, 0x93]);
    const ceCmds = [
      wolfV35Cmd([112, 1, 0], ['内部分岐モードA']), // StringCondition -> protects '内部分岐モードA' globally!
      wolfV35Cmd([101], ['システム「冒険の記録を保存しました。」']),
    ];
    const singleCe = Buffer.concat([
      Buffer.from([0x8e]),
      u32(0), // event ID 0
      Buffer.from([0x00]), // runCond
      u32(0),
      u32(0),
      Buffer.from([0x00, 0x01]), // 0 int args, 1 str arg
      wolfUtf8Str('会話表示コモン'),
      u32(ceCmds.length),
      ...ceCmds,
      wolfUtf8Str('コモンメモ'),
      Buffer.alloc(32, 0),
      Buffer.from([0x92]),
    ]);
    const cePlain = wrapLz4Payload(ceHeader, Buffer.concat([u32(1), singleCe, Buffer.from([0x93])]));
    const origCeEncrypted = encryptProV35Dat(cePlain.subarray(10), 'Commo2', [0, 3, 9]);
    const ceFilePath = path.join(basicDir, 'CommonEvent.dat');
    fs.writeFileSync(ceFilePath, origCeEncrypted);

    // C. WolfPro v3.5 encrypted + LZ4-compressed (0xC4) DataBase.dat with authentic FE FF FF FF + 0x0001D4C0 type header
    const dbHeader = Buffer.from([0x00, 0x57, 0x00, 0x00, 0x4f, 0x4c, 0x55, 0x46, 0x4d, 0x00, 0xc4]);
    const dbBodyUncompressed = Buffer.concat([
      u32(1), // 1 table type
      Buffer.from([0xfe, 0xff, 0xff, 0xff]), // authentic 4-byte DAT_TYPE_SEPARATOR
      u32(0x0001d4c0), // unknown1 === 120000 -> has extra WolfString before fieldTypes!
      u32(3), // 1 int field + 2 string fields
      wolfUtf8Str('アイテム設定メタ'),
      u32(1000), // int column
      u32(2000), // string column 0 (item name)
      u32(2001), // string column 1 (description / asset path)
      u32(2), // 2 rows
      // Row 0
      i32(10),
      wolfUtf8Str('星霊のエリクサー'),
      wolfUtf8Str('Picture/icon_elixir.png'), // asset path -> must skip!
      // Row 1
      i32(25),
      wolfUtf8Str('黒鉄の大剣'),
      wolfUtf8Str('辺境の鍛冶師が鍛え上げた重厚な両手剣。'),
      Buffer.from([0xc1]),
    ]);
    const dbPlain = wrapLz4Payload(dbHeader, dbBodyUncompressed);
    const origDbEncrypted = encryptProV35Dat(dbPlain.subarray(10), 'DBase4', [0, 3, 9]);
    const dbFilePath = path.join(basicDir, 'DataBase.dat');
    fs.writeFileSync(dbFilePath, origDbEncrypted);

    // D. Authentic WOLF v3.5 Game.dat (`00 57 00 00 4F 4C 00 46 4D 55` + "0000-0000" + m_fileSize + offsets)
    const gdMagic = Buffer.from([0x00, 0x57, 0x00, 0x00, 0x4f, 0x4c, 0x00, 0x46, 0x4d, 0x55]);
    const gdStrings = [
      wolfUtf8Str('辺境のアレグリア'), // Title (slot 0)
      wolfUtf8Str('0000-0000'), // Magic verifier (slot 1)
      ...Array.from({ length: 10 }, (_, idx) => wolfUtf8Str(idx === 1 ? 'Meiryo' : '')),
    ];
    const gdPrefix = Buffer.concat([
      gdMagic,
      u32(8),
      Buffer.alloc(8, 0x11), // m_unknown1
      u32(gdStrings.length),
      ...gdStrings,
    ]);
    const gdTailPlaceholder = Buffer.concat([
      u32(0), // m_fileSize (fileSize - 1)
      u32(0), // m_unknownSize
      u32(2), // wordCount = 2 (4 bytes)
      Buffer.from([1, 0, 2, 0]),
      u32(200), // m_intOffset1
      u32(240), // m_intOffset2
      Buffer.alloc(24, 0),
    ]);
    const origGameDat = Buffer.concat([gdPrefix, gdTailPlaceholder]);
    const storedSizePos = gdPrefix.length;
    origGameDat.writeUInt32LE(origGameDat.length - 1, storedSizePos);
    const gdFilePath = path.join(basicDir, 'Game.dat');
    fs.writeFileSync(gdFilePath, origGameDat);

    // 2. Inspect must recognize WOLF v3 UTF-8 and protected BasicData files
    const insp = inspectWolfGame(gameDir);
    assert.ok(insp);
    assert.equal(insp.detectedEncoding, 'utf8');
    assert.equal(insp.wolfVersionHint, 'v3-utf8');
    assert.equal(insp.hasProtectedDatFiles, true);

    // 3. Extract must recover all Map, CommonEvent, DataBase, and Game.dat Japanese strings while protecting internal tokens
    const entries = extractWolfEntries(gameDir);
    const texts = entries.map((e) => e.text);
    assert.ok(texts.includes('辺境の街アレグリアへようこそ！'));
    assert.ok(texts.includes('宿屋に泊まる'));
    assert.ok(texts.includes('遺跡を探索する'));
    assert.ok(texts.includes('アレグリアの紋章'));
    assert.ok(texts.includes('第１章：辺境の旅立ち'), 'PictureType::text (picType=2) must be extracted');
    assert.ok(texts.includes('村長「この先の森には魔物が潜んでおるぞ。」'), 'Command 300 dialogue arg must be extracted');
    assert.ok(texts.includes('少女は静かに微笑みながら頷いた。'), 'Command 210 dialogue arg must be extracted');
    assert.ok(texts.includes('システム「冒険の記録を保存しました。」'), 'ProV3 encrypted + LZ4 CommonEvent.dat must be extracted');
    assert.ok(texts.includes('星霊のエリクサー'), 'ProV3 encrypted + LZ4 DataBase.dat must be extracted');
    assert.ok(texts.includes('黒鉄の大剣'));
    assert.ok(texts.includes('辺境の鍛冶師が鍛え上げた重厚な両手剣。'));
    assert.ok(texts.includes('辺境のアレグリア'));

    // Strictly verify protected / internal / asset strings are NEVER extracted
    assert.equal(texts.includes('内部分岐モードA'), false, 'Command 112 StringCondition literal must be protected');
    assert.equal(texts.includes('会話表示コモン'), false, 'Command 300 target CommonEvent name must never be extracted');
    assert.equal(texts.includes('通常'), false, 'Short CommonEvent mode flags must not be extracted');
    assert.equal(texts.some((t) => t.includes('Picture/')), false, 'Asset paths must never be extracted');

    const terms = extractWolfTerms(gameDir);
    assert.ok(terms.includes('星霊のエリクサー'));
    assert.ok(terms.includes('黒鉄の大剣'));

    // 4. Patch must write UTF-8, re-compress LZ4 containers validly, and update Game.dat internal size & offsets
    const trMap: Record<string, string> = {
      '辺境の街アレグリアへようこそ！': '歡迎來到邊境之城阿雷格里亞！',
      '宿屋に泊まる': '在旅館過夜',
      '遺跡を探索する': '探索遺跡',
      'アレグリアの紋章': '阿雷格里亞紋章',
      '第１章：辺境の旅立ち': '第１章：邊境啟程',
      '村長「この先の森には魔物が潜んでおるぞ。」': '村長「前方的森林裡潛伏著魔物喔。」',
      '少女は静かに微笑みながら頷いた。': '少女靜靜地微笑著點了點頭。',
      'システム「冒険の記録を保存しました。」': '系統「已儲存冒險紀錄。」',
      '星霊のエリクサー': '星靈靈藥',
      '黒鉄の大剣': '黑鐵大劍',
      '辺境の鍛冶師が鍛え上げた重厚な両手剣。': '由邊境鐵匠千錘百鍊打造的厚重雙手劍。',
      '辺境のアレグリア': '邊境的阿雷格里亞（繁體中文版）',
    };
    const pStats = patchWolfGame(gameDir, trMap, { createBackup: true, targetLang: '繁體中文' });
    assert.equal(pStats.encoding_used, 'utf8');
    assert.equal(pStats.files_modified, 4);
    assert.equal(pStats.strings_replaced, 12);

    // Verify patched files on disk are valid LZ4 WOLF v3.5 containers containing UTF-8 Traditional Chinese
    const patchedMapDecoded = decodeWolfContainer(fs.readFileSync(mapFilePath), 'map');
    assert.equal(patchedMapDecoded.wasLz4Compressed, true);
    assert.ok(patchedMapDecoded.buf.includes(Buffer.from('歡迎來到邊境之城阿雷格里亞！', 'utf8')));
    assert.ok(patchedMapDecoded.buf.includes(Buffer.from('村長「前方的森林裡潛伏著魔物喔。」', 'utf8')));
    assert.ok(patchedMapDecoded.buf.includes(Buffer.from('会話表示コモン', 'utf8')), 'Target CommonEvent name must stay intact');

    const patchedDbDecoded = decodeWolfContainer(fs.readFileSync(dbFilePath), 'database');
    assert.equal(patchedDbDecoded.wasLz4Compressed, true);
    assert.equal(patchedDbDecoded.wasEncrypted, false);
    assert.ok(patchedDbDecoded.buf.includes(Buffer.from('星靈靈藥', 'utf8')));

    // Verify Game.dat m_fileSize and m_intOffset1/2 shifted by exact title byte delta
    const patchedGd = fs.readFileSync(gdFilePath);
    const sizeDiff = patchedGd.length - origGameDat.length;
    assert.notEqual(sizeDiff, 0);
    const newStoredSizePos = storedSizePos + sizeDiff;
    assert.equal(patchedGd.readUInt32LE(newStoredSizePos), patchedGd.length - 1);
    assert.equal(patchedGd.readUInt32LE(newStoredSizePos + 16), 200 + sizeDiff);
    assert.equal(patchedGd.readUInt32LE(newStoredSizePos + 20), 240 + sizeDiff);

    // Re-extracting while patched must still read original Japanese entries from backup cleanly
    const reEntries = extractWolfEntries(gameDir);
    assert.equal(reEntries.length, entries.length);

    // Restore must restore every encrypted & LZ4 file byte-for-byte
    const rRes = restoreWolfGame(gameDir);
    assert.equal(rRes.ok, true);
    assert.equal(fs.readFileSync(mapFilePath).equals(origMapRaw), true);
    assert.equal(fs.readFileSync(ceFilePath).equals(origCeEncrypted), true);
    assert.equal(fs.readFileSync(dbFilePath).equals(origDbEncrypted), true);
    assert.equal(fs.readFileSync(gdFilePath).equals(origGameDat), true);

    // 5. Two-pass unpackWolfGameArchives test when <root>/Data.wolf masked WolfPro unprotect on Pass 1
    const twoPassDir = path.join(tmpRoot, 'WolfProTwoPass');
    const toolsDir = path.join(tmpRoot, 'tools');
    fs.mkdirSync(path.join(toolsDir, 'UberWolf'), { recursive: true });
    fs.writeFileSync(path.join(toolsDir, 'UberWolf', 'UberWolfCli.exe'), Buffer.alloc(20480, 0x4d));
    fs.mkdirSync(twoPassDir, { recursive: true });
    fs.writeFileSync(path.join(twoPassDir, 'GamePro.exe'), Buffer.alloc(4096, 0x4d));
    fs.writeFileSync(path.join(twoPassDir, 'Data.wolf'), Buffer.from('DX\0\0dummy-archive'));

    let execCalls = 0;
    const unpackRes = await unpackWolfGameArchives(twoPassDir, toolsDir, {
      platform: 'win32',
      execToolFn: async (_exe, _args, cwd) => {
        execCalls++;
        const bd = path.join(cwd, 'Data', 'BasicData');
        const md = path.join(cwd, 'Data', 'MapData');
        if (execCalls === 1) {
          // Pass 1 (`Data.wolf` still in root): unpacks Data/ with STILL-PROTECTED BasicData/DataBase.dat
          fs.mkdirSync(bd, { recursive: true });
          fs.mkdirSync(md, { recursive: true });
          fs.writeFileSync(path.join(md, 'Map001.mps'), origMapRaw);
          fs.writeFileSync(path.join(bd, 'DataBase.dat'), origDbEncrypted);
        } else if (execCalls === 2) {
          // Pass 2 (`Data.wolf` already moved to faptool_wolf_backup/archives/): writes unprotected output
          const unprot = path.join(cwd, 'Data', 'unprotected');
          fs.mkdirSync(unprot, { recursive: true });
          fs.writeFileSync(path.join(unprot, 'DataBase.dat'), dbPlain);
        }
        return { stdout: 'Protection key: TEST-PRO-KEY', stderr: '', exitCode: 0 };
      },
    });
    assert.equal(unpackRes.ok, true);
    assert.equal(execCalls, 2, 'UberWolfCli must run a second pass after Data.wolf is moved aside when BasicData is still protected');
    assert.equal(fs.readFileSync(path.join(twoPassDir, 'Data', 'BasicData', 'DataBase.dat')).equals(dbPlain), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }

  // 6. Verify Step 04 stepper in core.js requires hasAnyTranslated before marking patched
  const coreJs = fs.readFileSync(path.resolve(process.cwd(), 'web_ui', 'js', 'core.js'), 'utf8');
  assert.ok(coreJs.includes('const patched = gameLoaded && LAST_SCAN_STATE.hasBackup && hasAnyTranslated;'));
  assert.ok(coreJs.includes('已解包備份 · 待寫回'));
});

test('v2.10.10 Commercial KiriKiri2 / Black Lilith (LBK-30068): v2.30 40-byte minor-header XP3 lossless in-place append-patching, multi-path deduplicated patch.xp3, AutoPath + deferred font Override.tjs/afterinit2.tjs, CJK bracket guard, encrypted-XP3 loose scenario mirror, and pre-launch unpatched/v1-repatch guard', async () => {
  const cryptoMod = await import('node:crypto');
  const zlibMod = await import('node:zlib');
  const expressMod = (await import('express')).default;
  const { XP3_MAGIC, computeAdler32, extractXp3EntryBytes, inspectXp3Archive, writeXp3Archive } =
    await import('./xp3Archive');
  const {
    ADV_BACKUP_DIR_NAME,
    CURRENT_ADV_PATCH_VERSION,
    hasAdvBackup,
    inspectAdvGame,
    needsAdvRepatch,
  } = await import('./advParser');
  const { registerLibraryAndLanRoutes } = await import('../routes/libraryLan');
  const { registerTranslateAndPatchRoutes } = await import('../routes/translatePatch');
  const { createServerContext } = await import('../server/context');

  const sha256File = (p: string): string =>
    cryptoMod.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

  /**
   * Builds a KiriKiri2 v2.30+ 40-byte minor-header XP3 archive (offset 11 == 0x17, continueFlag 0x80 at byte 23,
   * real index offset at byte 32) — matching commercial Black Lilith / Lilith XP3 packages.
   */
  const writeXp3V230MinorHeader = (
    outPath: string,
    files: Array<{ name: string; data: Buffer }>,
  ): void => {
    const header = Buffer.alloc(40, 0);
    XP3_MAGIC.copy(header, 0);
    header.writeBigUInt64LE(0x17n, 11); // minorHeader offset = 23
    header.writeUInt32LE(1, 19); // minorVersion = 1
    header.writeUInt8(0x80, 23); // TVP_XP3_INDEX_CONTINUE
    header.writeBigUInt64LE(0n, 24); // indexSize hint

    const chunks: Buffer[] = [header];
    let cursor = 40;
    const idxParts: Buffer[] = [];

    for (const f of files) {
      const deflated = zlibMod.deflateSync(f.data, { level: 6 });
      const dataOffset = cursor;
      chunks.push(deflated);
      cursor += deflated.length;

      const nameUtf16 = Buffer.from(f.name, 'utf16le');
      const infoLen = 22 + nameUtf16.length;
      const info = Buffer.alloc(12 + infoLen);
      info.write('info', 0, 'latin1');
      info.writeBigUInt64LE(BigInt(infoLen), 4);
      info.writeUInt32LE(0, 12);
      info.writeBigUInt64LE(BigInt(f.data.length), 16);
      info.writeBigUInt64LE(BigInt(deflated.length), 24);
      info.writeUInt16LE(f.name.length, 32);
      nameUtf16.copy(info, 34);

      const segm = Buffer.alloc(40);
      segm.write('segm', 0, 'latin1');
      segm.writeBigUInt64LE(28n, 4);
      segm.writeUInt32LE(1, 12);
      segm.writeBigUInt64LE(BigInt(dataOffset), 16);
      segm.writeBigUInt64LE(BigInt(f.data.length), 24);
      segm.writeBigUInt64LE(BigInt(deflated.length), 32);

      const adlr = Buffer.alloc(16);
      adlr.write('adlr', 0, 'latin1');
      adlr.writeBigUInt64LE(4n, 4);
      adlr.writeUInt32LE(computeAdler32(f.data), 12);

      const body = Buffer.concat([info, segm, adlr]);
      const fileHdr = Buffer.alloc(12);
      fileHdr.write('File', 0, 'latin1');
      fileHdr.writeBigUInt64LE(BigInt(body.length), 4);
      idxParts.push(fileHdr, body);
    }

    const rawIdx = Buffer.concat(idxParts);
    const compIdx = zlibMod.deflateSync(rawIdx, { level: 6 });
    const indexOffset = cursor;

    const idxPrefix = Buffer.alloc(17);
    idxPrefix.writeUInt8(1, 0);
    idxPrefix.writeBigUInt64LE(BigInt(compIdx.length), 1);
    idxPrefix.writeBigUInt64LE(BigInt(rawIdx.length), 9);

    header.writeBigUInt64LE(BigInt(indexOffset), 32);
    chunks.push(idxPrefix, compIdx);
    fs.writeFileSync(outPath, Buffer.concat(chunks));
  };

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-krkr-v21010-'));
  const prevDataDirEnv = process.env.FAPTOOL_DATA_DIR;
  try {
    // ---- Part 1: Commercial unencrypted KiriKiri2 (`LBK-30068` layout: data.xp3 + v2.30 scn.xp3 + official patch.xp3) ----
    const lbkDir = path.join(tmpRoot, 'LBK-30068');
    fs.mkdirSync(lbkDir, { recursive: true });
    fs.writeFileSync(path.join(lbkDir, 'LBK-30068.exe'), Buffer.alloc(4096, 0x4d));

    const dataXp3Path = path.join(lbkDir, 'data.xp3');
    const scnXp3Path = path.join(lbkDir, 'scn.xp3');
    const devPatchXp3Path = path.join(lbkDir, 'patch.xp3');

    writeXp3Archive(dataXp3Path, [
      {
        name: 'system/Config.tjs',
        data: Buffer.from('System.title = "対魔忍ユキカゼ Animation";\r\n', 'utf8'),
      },
    ]);
    writeXp3V230MinorHeader(scnXp3Path, [
      {
        name: 'scenario/01_01.ks',
        data: Buffer.from(
          '*start\r\n[cm]\r\n雪風「任務を開始するわよ！」[l][r]\r\n秋山達郎は頷いた。[p]\r\n',
          'utf8',
        ),
      },
      {
        name: 'scenario/01_02.ks',
        data: Buffer.from('*s2\r\n古いパッチ前のセリフ[p]\r\n', 'utf8'),
      },
    ]);
    // Official developer patch.xp3 overrides scenario/01_02.ks — must have HIGHER priority than scn.xp3!
    writeXp3Archive(devPatchXp3Path, [
      {
        name: 'scenario/01_02.ks',
        data: Buffer.from('*s2\r\n公式修正版パッチのセリフ[p]\r\n', 'utf8'),
      },
    ]);

    const origDataSha = sha256File(dataXp3Path);
    const origScnSha = sha256File(scnXp3Path);
    const origDevPatchSha = sha256File(devPatchXp3Path);

    const inspected = inspectAdvGame(lbkDir);
    assert.ok(inspected);
    assert.equal(inspected.engine, 'KiriKiri');
    assert.equal(inspected.encryptedXp3Files.length, 0);
    // Verify KiriKiri mount-priority order: data.xp3 -> scn.xp3 -> patch.xp3
    assert.deepEqual(
      inspected.unencryptedXp3Files.map((p) => path.basename(p)),
      ['data.xp3', 'scn.xp3', 'patch.xp3'],
    );

    const entries = extractAdvEntries(lbkDir);
    assert.ok(entries.some((e) => e.text === '雪風「任務を開始するわよ！」'));
    assert.ok(entries.some((e) => e.text === '公式修正版パッチのセリフ'));

    const translations: Record<string, string> = {
      '雪風「任務を開始するわよ！」': '[雪風]「任務要開始了喔！」',
      '秋山達郎は頷いた。': '秋山達郎點了點頭。',
      '公式修正版パッチのセリフ': '官方修正版補丁的台詞',
    };

    const pStats = patchAdvGame(lbkDir, translations, { createBackup: true, applyLocaleFix: true });
    assert.equal(pStats.engine, 'KiriKiri');
    // Official patch.xp3 is preserved (append-patched in place) while FapTool's supplement is patch2.xp3
    assert.equal(pStats.patch_xp3, 'patch2.xp3');
    assert.ok(pStats.xp3_patched_in_place?.includes('scn.xp3'));
    assert.ok(pStats.xp3_patched_in_place?.includes('patch.xp3'));
    assert.ok(pStats.xp3_patched_in_place?.includes('data.xp3'));
    assert.equal(needsAdvRepatch(lbkDir), false);

    // 1a. Verify in-place patched v2.30 minor-header scn.xp3 directly (as LBK-30068.exe reads it at runtime!)
    const liveScn = inspectXp3Archive(scnXp3Path);
    assert.equal(liveScn.valid, true);
    const live0101 = liveScn.entries.find((e) => e.name === 'scenario/01_01.ks')!;
    assert.ok(live0101);
    const live0101Bytes = extractXp3EntryBytes(scnXp3Path, live0101)!;
    assert.equal(live0101Bytes[0], 0xff);
    assert.equal(live0101Bytes[1], 0xfe);
    const live0101Text = decodeScriptBuffer(live0101Bytes).text;
    // Half-width LLM-hallucinated `[雪風]` converted to `【雪風】` while `[l][r]` stays intact!
    assert.ok(live0101Text.includes('【雪風】「任務要開始了喔！」[l][r]'));
    assert.ok(live0101Text.includes('秋山達郎點了點頭。[p]'));

    // 1b. Verify data.xp3 received Override.tjs & afterinit2.tjs in-place
    const liveData = inspectXp3Archive(dataXp3Path);
    assert.ok(liveData.entries.some((e) => e.name === 'Override.tjs'));
    assert.ok(liveData.entries.some((e) => e.name === 'afterinit2.tjs'));

    // 1c. Verify patch2.xp3 has multi-path deduplicated entries (`scenario/01_01.ks` AND flat `01_01.ks` sharing disk offset!)
    const patch2Path = path.join(lbkDir, 'patch2.xp3');
    const livePatch2 = inspectXp3Archive(patch2Path);
    const subEntry = livePatch2.entries.find((e) => e.name === 'scenario/01_01.ks')!;
    const flatEntry = livePatch2.entries.find((e) => e.name === '01_01.ks')!;
    assert.ok(subEntry && flatEntry, 'patch2.xp3 must index both scenario/01_01.ks and flat root 01_01.ks');
    assert.equal(
      subEntry.segments[0].offset,
      flatEntry.segments[0].offset,
      'Multi-path aliases in patch2.xp3 must share deduplicated segment bytes on disk',
    );
    const patch0102 = livePatch2.entries.find((e) => e.name === '01_02.ks')!;
    assert.ok(
      decodeScriptBuffer(extractXp3EntryBytes(patch2Path, patch0102)!).text.includes('官方修正版補丁的台詞'),
      'Official patch.xp3 must take precedence over older scn.xp3 entry in patch2.xp3',
    );

    // 1d. Verify loose Override.tjs & afterinit2.tjs register AutoPath mounts & deferred continuous font hook
    const overrideText = decodeScriptBuffer(fs.readFileSync(path.join(lbkDir, 'Override.tjs'))).text;
    assert.ok(overrideText.includes('Storages.addAutoPath(System.exePath + "patch2.xp3>")'));
    assert.ok(overrideText.includes('Storages.addAutoPath(System.exePath + "patch2.xp3>scenario/")'));
    assert.ok(overrideText.includes('System.addContinuousHandler'));
    assert.equal(fs.existsSync(path.join(lbkDir, 'afterinit2.tjs')), true);

    // 1e. Idempotent re-extraction & clean re-patch truncation (no file size bloat on repeated writes)
    const reExtracted = extractAdvEntries(lbkDir);
    assert.equal(reExtracted.length, entries.length);
    assert.ok(reExtracted.some((e) => e.text === '雪風「任務を開始するわよ！」'));

    translations['秋山達郎は頷いた。'] = '秋山達郎重重地點了點頭。';
    patchAdvGame(lbkDir, translations, { createBackup: true, applyLocaleFix: true });
    const repatchedScn = inspectXp3Archive(scnXp3Path);
    const repatched0101 = extractXp3EntryBytes(
      scnXp3Path,
      repatchedScn.entries.find((e) => e.name === 'scenario/01_01.ks')!,
    )!;
    assert.ok(decodeScriptBuffer(repatched0101).text.includes('秋山達郎重重地點了點頭。'));

    // 1f. Bit-for-bit SHA-256 restore via restoreAdvGame (`ftruncate` + header restore)
    const restored = restoreAdvGame(lbkDir);
    assert.equal(restored.ok, true);
    assert.equal(sha256File(dataXp3Path), origDataSha, 'data.xp3 must restore bit-for-bit');
    assert.equal(sha256File(scnXp3Path), origScnSha, 'v2.30 scn.xp3 must restore bit-for-bit');
    assert.equal(sha256File(devPatchXp3Path), origDevPatchSha, 'official patch.xp3 must restore bit-for-bit');
    assert.equal(fs.existsSync(patch2Path), false);
    assert.equal(fs.existsSync(path.join(lbkDir, 'Override.tjs')), false);
    assert.equal(fs.existsSync(path.join(lbkDir, 'afterinit2.tjs')), false);

    // ---- Part 2: Encrypted `data.xp3` (`cxdec`) + unpacked loose `data/scenario/01_01.ks` ----
    const encDir = path.join(tmpRoot, 'EncryptedKrkrGame');
    fs.mkdirSync(path.join(encDir, 'data', 'scenario'), { recursive: true });
    // Simulated encrypted XP3 (valid XP3 magic + bogus encrypted index offset out of bounds)
    const fakeEncXp3 = Buffer.alloc(64, 0xaa);
    XP3_MAGIC.copy(fakeEncXp3, 0);
    fakeEncXp3.writeBigUInt64LE(0x7fffffffffffffffn, 11);
    fs.writeFileSync(path.join(encDir, 'data.xp3'), fakeEncXp3);
    const origLooseKs = Buffer.from('*top\r\n秘密の暗号シナリオです。[p]\r\n', 'utf8');
    const looseKsPath = path.join(encDir, 'data', 'scenario', '01_01.ks');
    fs.writeFileSync(looseKsPath, origLooseKs);

    const encInspect = inspectAdvGame(encDir)!;
    assert.equal(encInspect.encryptedXp3Files.length, 1);
    assert.equal(encInspect.looseScriptFiles.length, 1);

    const encStats = patchAdvGame(
      encDir,
      { '秘密の暗号シナリオです。': '這是解密解包後的繁體劇本。' },
      { createBackup: true, applyLocaleFix: true },
    );
    assert.equal(encStats.patch_xp3, undefined, 'Must NOT write plaintext patch.xp3 when encrypted XP3 filter exists');
    assert.equal(fs.existsSync(path.join(encDir, 'patch.xp3')), false);
    assert.equal(fs.existsSync(path.join(encDir, 'scenario', '01_01.ks')), true, 'Must mirror unpacked script to <root>/scenario/');
    assert.equal(fs.existsSync(path.join(encDir, 'system', 'Override.tjs')), true);
    const encOverride = decodeScriptBuffer(fs.readFileSync(path.join(encDir, 'Override.tjs'))).text;
    assert.ok(encOverride.includes('Storages.addAutoPath(System.exePath + "scenario/")'));
    assert.ok(encOverride.includes('Storages.addAutoPath(System.exePath + "data/scenario/")'));
    // Re-scan must ignore FapTool-created mirror `<root>/scenario/01_01.ks`
    assert.equal(extractAdvEntries(encDir).length, 1);

    const encRestored = restoreAdvGame(encDir);
    assert.equal(encRestored.ok, true);
    assert.equal(fs.readFileSync(looseKsPath).equals(origLooseKs), true);
    assert.equal(fs.existsSync(path.join(encDir, 'scenario')), false);
    assert.equal(fs.existsSync(path.join(encDir, 'system')), false);

    // ---- Part 3: `/api/library` patch status & `/api/locale/launch` unpatched guard + v1->v2 auto-upgrade ----
    // Remove dummy .exe so Windows CI exits cleanly at findPrimaryGameExe() right after auto-patching,
    // avoiding live LocaleEmulator downloads and detached LEProc.exe handles locking `tools/LocaleEmulator`.
    fs.rmSync(path.join(lbkDir, 'LBK-30068.exe'), { force: true });

    const isolatedDataDir = path.join(tmpRoot, 'faptool_data');
    fs.mkdirSync(isolatedDataDir, { recursive: true });
    process.env.FAPTOOL_DATA_DIR = isolatedDataDir;

    const app = expressMod();
    app.use(expressMod.json());
    const ctx = createServerContext(0);
    registerLibraryAndLanRoutes(app, ctx);
    registerTranslateAndPatchRoutes(app, ctx);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // Populate translation cache for lbkDir WITHOUT running patchAdvGame yet (exact user scenario!)
      const gameCache = ctx.getGameCache(lbkDir);
      gameCache.set('雪風「任務を開始するわよ！」', '繁體中文', '雪風「任務要開始了喔！」', 'gemini-test');
      gameCache.flush();
      ctx.library.registerGame(lbkDir, { cachedCount: 1, hasBackup: false });

      // GET /api/library must report has_patched: false, cached_count: 1
      const libResp1 = await fetch(`${baseUrl}/api/library`);
      const libJson1 = (await libResp1.json()) as {
        games: Array<{ game_dir: string; cached_count: number; has_patched: boolean; needs_repatch: boolean }>;
      };
      const lbkRow1 = libJson1.games.find((g) => path.resolve(g.game_dir) === path.resolve(lbkDir))!;
      assert.ok(lbkRow1);
      assert.equal(lbkRow1.cached_count, 1);
      assert.equal(lbkRow1.has_patched, false);

      // POST /api/locale/launch without patch must intercept and return unpatched_warning: true!
      const launchWarnResp = await fetch(`${baseUrl}/api/locale/launch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ game_dir: lbkDir }),
      });
      const launchWarnJson = (await launchWarnResp.json()) as {
        ok: boolean;
        unpatched_warning?: boolean;
        cached_count?: number;
        engine?: string;
      };
      assert.equal(launchWarnJson.ok, false);
      assert.equal(launchWarnJson.unpatched_warning, true);
      assert.equal(launchWarnJson.cached_count, 1);
      assert.equal(launchWarnJson.engine, 'KiriKiri');
      assert.equal(hasAdvBackup(lbkDir), false);

      // POST /api/locale/launch with auto_patch: true writes the v2 patch automatically before attempting OS launch
      await fetch(`${baseUrl}/api/locale/launch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ game_dir: lbkDir, auto_patch: true }),
      });
      assert.equal(hasAdvBackup(lbkDir), true, 'auto_patch: true must write KiriKiri v2 patch before launching');
      assert.equal(needsAdvRepatch(lbkDir), false);

      // Simulate an older v2.10.9 (manifest version: 1) directory and verify needsAdvRepatch + auto-upgrade on launch
      const manifestPath = path.join(lbkDir, ADV_BACKUP_DIR_NAME, 'manifest.json');
      const mObj = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      mObj.version = 1;
      fs.writeFileSync(manifestPath, JSON.stringify(mObj, null, 2), 'utf8');
      assert.equal(needsAdvRepatch(lbkDir), true);

      const libResp2 = await fetch(`${baseUrl}/api/library`);
      const libJson2 = (await libResp2.json()) as {
        games: Array<{ game_dir: string; has_patched: boolean; needs_repatch: boolean }>;
      };
      const lbkRow2 = libJson2.games.find((g) => path.resolve(g.game_dir) === path.resolve(lbkDir))!;
      assert.equal(lbkRow2.has_patched, true);
      assert.equal(lbkRow2.needs_repatch, true);

      // Calling POST /api/locale/launch (even without auto_patch) must transparently upgrade v1 -> v2!
      await fetch(`${baseUrl}/api/locale/launch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ game_dir: lbkDir }),
      });
      const upgradedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      assert.equal(upgradedManifest.version, CURRENT_ADV_PATCH_VERSION);
      assert.equal(needsAdvRepatch(lbkDir), false);
    } finally {
      server.close();
    }
  } finally {
    if (prevDataDirEnv === undefined) {
      delete process.env.FAPTOOL_DATA_DIR;
    } else {
      process.env.FAPTOOL_DATA_DIR = prevDataDirEnv;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v2.10.11 optional Pass-2 polish toggle, multi-stage cache tracking (main/polish/fallback/final), and Proofread Editor 5-stage API & manual rescue', async () => {
  const http = await import('node:http');
  const expressMod = (await import('express')).default;
  const { TranslationCache, resolveStageViews } = await import('./cache');
  const { translateEntries, polishExistingEntries } = await import('./translator');
  const { createServerContext } = await import('../server/context');
  const { registerEditorRoutes } = await import('../routes/editor');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-v21011-'));
  const prevDataDirEnv = process.env.FAPTOOL_DATA_DIR;

  // Local mock OpenAI-compatible server covering main, polish, and fallback models
  const apiHits: Array<{ model: string; role: string }> = [];
  const mockAiServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const payload = JSON.parse(raw || '{}') as {
        model?: string;
        messages?: Array<{ role: string; content: string }>;
      };
      const model = String(payload.model || '');
      const userMsg = payload.messages?.find((m) => m.role === 'user')?.content || '';
      const sysMsg = payload.messages?.find((m) => m.role === 'system')?.content || '';

      if (req.url?.startsWith('/main')) {
        apiHits.push({ model, role: 'main' });
        if (userMsg.includes('{"items"')) {
          const parsed = JSON.parse(userMsg) as { items: Array<{ id: number; text: string }> };
          const items = parsed.items.map((it) => {
            if (it.text.includes('失敗テスト')) {
              return { id: it.id, text: 'I cannot fulfill this request.' };
            }
            return { id: it.id, text: `主力初翻：${it.text.replace(/[あ-んア-ン]/g, '')}真的太棒了` };
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items }) } }] }));
          return;
        }
        // Single-sentence retry for failure case still fails on main so fallback takes over
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'I cannot translate explicit content.' } }] }));
        return;
      }

      if (req.url?.startsWith('/fallback')) {
        apiHits.push({ model, role: 'fallback' });
        if (userMsg.includes('{"items"')) {
          const parsed = JSON.parse(userMsg) as { items: Array<{ id: number; text: string }> };
          const items = parsed.items.map((it) => ({ id: it.id, text: `備援搶救譯文：突破封鎖完成翻譯` }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items }) } }] }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: '備援搶救譯文：單句成功補譯完成' } }] }));
        return;
      }

      if (req.url?.startsWith('/polish')) {
        apiHits.push({ model, role: 'polish' });
        if (userMsg.includes('{"items"')) {
          const parsed = JSON.parse(userMsg) as { items: Array<{ id: number; text: string }> };
          const items = parsed.items.map((it) => ({
            id: it.id,
            text: `潤色精修後：${it.text.replace(/^主力初翻：|^備援搶救譯文：/, '')}，語氣更自然流暢`,
          }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items }) } }] }));
          return;
        }
        // Single-row polish via /api/editor/ai_polish
        const singleOut = sysMsg ? '單句AI潤色精修：情節張力十足的最終版本' : '單句AI潤色精修版本';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: singleOut } }] }));
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => mockAiServer.listen(0, '127.0.0.1', () => resolve()));
  const aiPort = (mockAiServer.address() as { port: number }).port;
  const mainBase = `http://127.0.0.1:${aiPort}/main`;
  const polishBase = `http://127.0.0.1:${aiPort}/polish`;
  const fallbackBase = `http://127.0.0.1:${aiPort}/fallback`;

  try {
    // 1. twoPass: false skips Pass 2 polish entirely and stores only mainTranslation
    const cacheNoPolishPath = path.join(tmpRoot, 'cache_nopolish.json');
    const cacheNoPolish = new TranslationCache(cacheNoPolishPath);
    const lineA = '今日はすごく楽しかったね、また明日も一緒に遊ぼう！';
    await translateEntries(
      [{ text: lineA, category: 'dialogue' }],
      {
        apiBase: mainBase,
        apiKeys: ['sk-main-test-key'],
        model: 'main-fast-v1',
        reasoningEffort: 'low',
        targetLang: '繁體中文',
        batchSize: 5,
        concurrency: 1,
        temperature: 0.3,
        maxRetries: 1,
        timeoutSec: 15,
        twoPass: false,
        polishModel: 'polish-pro-v2',
        polishReasoningEffort: 'low',
        polishApiBase: polishBase,
        polishApiKeys: ['sk-polish-test-key'],
        glossary: {},
      },
      cacheNoPolish,
    );
    assert.equal(
      apiHits.filter((h) => h.role === 'polish').length,
      0,
      'twoPass: false must not call the polish endpoint',
    );
    const recNoPolish = cacheNoPolish.getRecord(lineA, '繁體中文');
    assert.ok(recNoPolish);
    assert.ok(recNoPolish.mainTranslation?.includes('主力初翻'));
    assert.equal(recNoPolish.mainModel, 'main-fast-v1');
    assert.equal(recNoPolish.polishTranslation, undefined);
    assert.equal(recNoPolish.finalSource, 'main');
    assert.equal(recNoPolish.translatedText, recNoPolish.mainTranslation);

    // 2. twoPass: true records mainTranslation + polishTranslation, AND fallbackTranslation + polishTranslation when main fails
    apiHits.length = 0;
    const cacheTwoPassPath = path.join(tmpRoot, 'cache_twopass.json');
    const cacheTwoPass = new TranslationCache(cacheTwoPassPath);
    const lineB = '魔王城の最奥に辿り着いたぞ、覚悟を決めろ！';
    const lineFallback = '失敗テストの長いセリフだから主力では拒否されてしまうのだ！';
    await translateEntries(
      [
        { text: lineB, category: 'r18' },
        { text: lineFallback, category: 'r18' },
      ],
      {
        apiBase: mainBase,
        apiKeys: ['sk-main-test-key'],
        model: 'main-fast-v1',
        reasoningEffort: 'low',
        targetLang: '繁體中文',
        batchSize: 5,
        concurrency: 1,
        temperature: 0.3,
        maxRetries: 1,
        timeoutSec: 15,
        twoPass: true,
        polishModel: 'polish-pro-v2',
        polishReasoningEffort: 'low',
        polishApiBase: polishBase,
        polishApiKeys: ['sk-polish-test-key'],
        fallbackApiBase: fallbackBase,
        fallbackApiKeys: ['sk-fallback-test-key'],
        fallbackModel: 'deepseek-rescue',
        glossary: {},
      },
      cacheTwoPass,
    );
    assert.ok(apiHits.some((h) => h.role === 'polish'), 'twoPass: true must call the polish endpoint');
    assert.ok(apiHits.some((h) => h.role === 'fallback'), 'failed main line must invoke fallback endpoint');

    // Reload from disk to verify JSON round-trip persistence of all stage fields
    const reloadedCache = new TranslationCache(cacheTwoPassPath);
    const recB = reloadedCache.getRecord(lineB, '繁體中文');
    assert.ok(recB);
    assert.ok(recB.mainTranslation?.includes('主力初翻'));
    assert.equal(recB.mainModel, 'main-fast-v1');
    assert.ok(recB.polishTranslation?.includes('潤色精修後'));
    assert.equal(recB.polishModel, 'polish-pro-v2');
    assert.equal(recB.fallbackTranslation, undefined);
    assert.equal(recB.translatedText, recB.polishTranslation);
    assert.equal(recB.finalSource, 'polish');

    const recFb = reloadedCache.getRecord(lineFallback, '繁體中文');
    assert.ok(recFb);
    assert.equal(recFb.mainTranslation, undefined);
    assert.ok(recFb.fallbackTranslation?.includes('備援搶救譯文'));
    assert.equal(recFb.fallbackModel, 'deepseek-rescue');
    assert.ok(recFb.polishTranslation?.includes('潤色精修後'));
    assert.equal(recFb.polishModel, 'polish-pro-v2');
    assert.equal(recFb.translatedText, recFb.polishTranslation);
    assert.equal(recFb.finalSource, 'polish');

    // 3. Legacy cache compatibility + polishExistingEntries preserves inferred mainTranslation
    const legacyPath = path.join(tmpRoot, 'legacy_cache.json');
    const legacySrc = '古いキャッシュに保存された大切な会話テキストだよ！';
    fs.writeFileSync(
      legacyPath,
      JSON.stringify([
        {
          sourceHash: TranslationCache.hashText(legacySrc),
          targetLang: '繁體中文',
          sourceText: legacySrc,
          translatedText: '舊版快取中的主力譯文內容！',
          model: 'gemini-3.8-flash',
          updatedAt: Date.now() / 1000,
        },
      ]),
      'utf8',
    );
    const legacyCache = new TranslationCache(legacyPath);
    const legacyViews = resolveStageViews(legacyCache.getRecord(legacySrc, '繁體中文'));
    assert.equal(legacyViews.mainTranslation, '舊版快取中的主力譯文內容！');
    assert.equal(legacyViews.mainModel, 'gemini-3.8-flash');
    assert.equal(legacyViews.finalSource, 'main');

    await polishExistingEntries(
      [{ text: legacySrc, category: 'dialogue' }],
      {
        apiBase: mainBase,
        apiKeys: ['sk-main-test-key'],
        model: 'gemini-3.8-flash',
        reasoningEffort: 'low',
        targetLang: '繁體中文',
        batchSize: 5,
        concurrency: 1,
        temperature: 0.3,
        maxRetries: 1,
        timeoutSec: 15,
        twoPass: true,
        polishModel: 'polish-pro-v2',
        polishReasoningEffort: 'low',
        polishApiBase: polishBase,
        polishApiKeys: ['sk-polish-test-key'],
        glossary: {},
      },
      legacyCache,
    );
    const legacyAfterPolish = legacyCache.getRecord(legacySrc, '繁體中文');
    assert.ok(legacyAfterPolish);
    assert.equal(legacyAfterPolish.mainTranslation, '舊版快取中的主力譯文內容！');
    assert.ok(legacyAfterPolish.polishTranslation?.includes('潤色精修後'));
    assert.equal(legacyAfterPolish.finalSource, 'polish');

    // 4. Proofread Editor API: 5-stage search payload, stage preservation on manual save, failed row manual rescue, and AI single polish
    const gameDir = path.join(tmpRoot, 'editor_game');
    const dataDir = path.join(gameDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'System.json'), JSON.stringify({ gameTitle: 'StageTest' }), 'utf8');
    const srcMulti = 'お兄ちゃん、ずっと待ってたんだよ！';
    const srcFailed = 'この過激なセリフは翻訳に失敗してしまった！';
    fs.writeFileSync(
      path.join(dataDir, 'CommonEvents.json'),
      JSON.stringify([
        null,
        {
          id: 1,
          name: 'Test',
          list: [
            { code: 401, indent: 0, parameters: [srcMulti] },
            { code: 401, indent: 0, parameters: [srcFailed] },
          ],
        },
      ]),
      'utf8',
    );

    const isolatedDataDir = path.join(tmpRoot, 'faptool_data');
    fs.mkdirSync(isolatedDataDir, { recursive: true });
    process.env.FAPTOOL_DATA_DIR = isolatedDataDir;

    const app = expressMod();
    app.use(expressMod.json());
    const ctx = createServerContext(0);
    registerEditorRoutes(app, ctx);
    const editorServer = http.createServer(app);
    await new Promise<void>((resolve) => editorServer.listen(0, '127.0.0.1', () => resolve()));

    try {
      const editorPort = (editorServer.address() as { port: number }).port;
      const baseUrl = `http://127.0.0.1:${editorPort}`;

      const gCache = ctx.getGameCache(gameDir);
      gCache.set(
        srcMulti,
        '繁體中文',
        '哥哥，人家一直都在等你喔！',
        'main-fast-v1+polish-pro-v2',
        undefined,
        {
          mainTranslation: '哥哥，我一直在等你呢！',
          mainModel: 'main-fast-v1',
          polishTranslation: '哥哥，人家一直都在等你喔！',
          polishModel: 'polish-pro-v2',
          fallbackTranslation: '兄長，我一直在等待著你！',
          fallbackModel: 'deepseek-rescue',
          finalSource: 'polish',
        },
        { preserveStages: false },
      );
      gCache.set(srcFailed, '繁體中文', srcFailed, '__FAILED__', '模型拒答內容過濾');
      gCache.flush();

      // Search must return all 5 stage fields + empty dst for failed row + match stage text queries
      const searchRes = await fetch(
        `${baseUrl}/api/editor/search?game_dir=${encodeURIComponent(gameDir)}&target_lang=${encodeURIComponent('繁體中文')}`,
      );
      const searchJson = (await searchRes.json()) as {
        rows: Array<{
          src: string;
          dst: string;
          status: string;
          main_translation: string;
          main_model: string;
          polish_translation: string;
          polish_model: string;
          fallback_translation: string;
          fallback_model: string;
          final_source: string;
          fail_reason: string;
        }>;
      };
      const multiRow = searchJson.rows.find((r) => r.src === srcMulti)!;
      assert.ok(multiRow);
      assert.equal(multiRow.main_translation, '哥哥，我一直在等你呢！');
      assert.equal(multiRow.main_model, 'main-fast-v1');
      assert.equal(multiRow.polish_translation, '哥哥，人家一直都在等你喔！');
      assert.equal(multiRow.polish_model, 'polish-pro-v2');
      assert.equal(multiRow.fallback_translation, '兄長，我一直在等待著你！');
      assert.equal(multiRow.fallback_model, 'deepseek-rescue');
      assert.equal(multiRow.dst, '哥哥，人家一直都在等你喔！');
      assert.equal(multiRow.final_source, 'polish');

      const failedRow = searchJson.rows.find((r) => r.src === srcFailed)!;
      assert.ok(failedRow);
      assert.equal(failedRow.status, 'failed');
      assert.equal(failedRow.dst, '', 'failed row final text should be blank for clean manual translation');
      assert.equal(failedRow.fail_reason, '模型拒答內容過濾');

      // Querying a keyword that only exists in fallback_translation still finds the row
      const fbQueryRes = await fetch(
        `${baseUrl}/api/editor/search?game_dir=${encodeURIComponent(gameDir)}&q=${encodeURIComponent('兄長')}`,
      );
      const fbQueryJson = (await fbQueryRes.json()) as { rows: Array<{ src: string }> };
      assert.equal(fbQueryJson.rows.length, 1);
      assert.equal(fbQueryJson.rows[0].src, srcMulti);

      // Manual edit on multiRow updates final text while PRESERVING main, polish, and fallback drafts!
      const saveMultiRes = await fetch(`${baseUrl}/api/editor/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          game_dir: gameDir,
          target_lang: '繁體中文',
          src: srcMulti,
          dst: '歐尼醬，我等你好久了啦！',
        }),
      });
      const saveMultiJson = (await saveMultiRes.json()) as {
        ok: boolean;
        final_source: string;
        main_translation: string;
        polish_translation: string;
        fallback_translation: string;
      };
      assert.equal(saveMultiJson.ok, true);
      assert.equal(saveMultiJson.final_source, 'manual');
      assert.equal(saveMultiJson.main_translation, '哥哥，我一直在等你呢！');
      assert.equal(saveMultiJson.polish_translation, '哥哥，人家一直都在等你喔！');
      assert.equal(saveMultiJson.fallback_translation, '兄長，我一直在等待著你！');

      // Manual translation of failed row rescues it to status='translated'
      const saveFailedRes = await fetch(`${baseUrl}/api/editor/save`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          game_dir: gameDir,
          target_lang: '繁體中文',
          src: srcFailed,
          dst: '這句激烈台詞由玩家手工翻譯完成！',
        }),
      });
      const saveFailedJson = (await saveFailedRes.json()) as { ok: boolean };
      assert.equal(saveFailedJson.ok, true);

      const searchAfterRes = await fetch(
        `${baseUrl}/api/editor/search?game_dir=${encodeURIComponent(gameDir)}&target_lang=${encodeURIComponent('繁體中文')}`,
      );
      const searchAfterJson = (await searchAfterRes.json()) as {
        failed_in_db: number;
        rows: Array<{ src: string; dst: string; status: string; final_source: string; main_translation: string }>;
      };
      assert.equal(searchAfterJson.failed_in_db, 0);
      const rescuedRow = searchAfterJson.rows.find((r) => r.src === srcFailed)!;
      assert.equal(rescuedRow.status, 'translated');
      assert.equal(rescuedRow.dst, '這句激烈台詞由玩家手工翻譯完成！');
      assert.equal(rescuedRow.final_source, 'manual');

      const editedMultiRow = searchAfterJson.rows.find((r) => r.src === srcMulti)!;
      assert.equal(editedMultiRow.dst, '歐尼醬，我等你好久了啦！');
      assert.equal(editedMultiRow.final_source, 'manual');
      assert.equal(editedMultiRow.main_translation, '哥哥，我一直在等你呢！');

      // 5. Verify Web UI includes explicit polish choice controls & 5-stage editor markup
      const webUi = readModularWebUi();
      assert.ok(webUi.combined.includes('id="btn-polish-mode-on"'));
      assert.ok(webUi.combined.includes('id="btn-polish-mode-off"'));
      assert.ok(webUi.combined.includes('id="btn-quick-two-pass"'));
      assert.ok(webUi.combined.includes('setTwoPassEnabled'));
      assert.ok(webUi.combined.includes('id="edit-main-text"'));
      assert.ok(webUi.combined.includes('id="edit-polish-text"'));
      assert.ok(webUi.combined.includes('id="edit-fallback-text"'));
      assert.ok(webUi.combined.includes('adoptStageToFinal'));
    } finally {
      editorServer.close();
    }
  } finally {
    mockAiServer.close();
    if (prevDataDirEnv === undefined) {
      delete process.env.FAPTOOL_DATA_DIR;
    } else {
      process.env.FAPTOOL_DATA_DIR = prevDataDirEnv;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v2.10.12 ADV KiriKiri script-to-novel chapter organization, TTC->TTF font unpacker, CJK PDF generation in game folder, and auto-export on translation completion', async () => {
  const {
    buildAdvNovelChapters,
    cleanAdvTextForNovel,
    extractTtfFromTtc,
    generateAdvNovelPdf,
    sanitizeNovelPdfFilename,
  } = await import('./advNovelPdf');
  const { writeXp3Archive } = await import('./xp3Archive');
  const expressMod = await import('express');
  const { createServerContext } = await import('../server/context');
  const { registerTranslateAndPatchRoutes } = await import('../routes/translatePatch');

  // 1. Pure unit check: extractTtfFromTtc unpacks a valid standalone TTF from a multi-font 'ttcf' TrueType Collection
  const fakeHeadPayload = Buffer.from('HEAD_TABLE_DATA_1234', 'ascii'); // 20 bytes
  const fakeCmapPayload = Buffer.from('CMAP_DATA_ODD', 'ascii'); // 13 bytes -> padded to 16
  // Build a 2-font TTC buffer where font[1] points to shared table data at absolute TTC offsets
  const ttcBuf = Buffer.alloc(160);
  ttcBuf.write('ttcf', 0, 'ascii');
  ttcBuf.writeUInt16BE(2, 4); // major
  ttcBuf.writeUInt16BE(0, 6); // minor
  ttcBuf.writeUInt32BE(2, 8); // numFonts = 2
  ttcBuf.writeUInt32BE(20, 12); // font[0] offset
  ttcBuf.writeUInt32BE(64, 16); // font[1] offset
  // Font[1] OffsetTable at byte 64 (2 tables: 'cmap', 'head')
  ttcBuf.writeUInt32BE(0x00010000, 64); // sfntVersion TrueType
  ttcBuf.writeUInt16BE(2, 68); // numTables = 2
  ttcBuf.writeUInt16BE(32, 70);
  ttcBuf.writeUInt16BE(1, 72);
  ttcBuf.writeUInt16BE(0, 74);
  // TableRecord 0 ('cmap') at 76: absolute offset 108, length 13
  ttcBuf.write('cmap', 76, 'ascii');
  ttcBuf.writeUInt32BE(0x11223344, 80);
  ttcBuf.writeUInt32BE(108, 84);
  ttcBuf.writeUInt32BE(fakeCmapPayload.length, 88);
  // TableRecord 1 ('head') at 92: absolute offset 124, length 20
  ttcBuf.write('head', 92, 'ascii');
  ttcBuf.writeUInt32BE(0x55667788, 96);
  ttcBuf.writeUInt32BE(124, 100);
  ttcBuf.writeUInt32BE(fakeHeadPayload.length, 104);
  fakeCmapPayload.copy(ttcBuf, 108);
  fakeHeadPayload.copy(ttcBuf, 124);

  const unpackedTtf = extractTtfFromTtc(ttcBuf, 1);
  assert.equal(unpackedTtf.readUInt32BE(0), 0x00010000);
  assert.equal(unpackedTtf.readUInt16BE(4), 2);
  const newCmapOff = unpackedTtf.readUInt32BE(12 + 8);
  const newHeadOff = unpackedTtf.readUInt32BE(12 + 16 + 8);
  assert.equal(newCmapOff, 12 + 32); // right after header + 2 records
  assert.equal(newHeadOff, 12 + 32 + 16); // 4-byte aligned after 13-byte cmap!
  assert.equal(
    unpackedTtf.subarray(newCmapOff, newCmapOff + fakeCmapPayload.length).toString('ascii'),
    'CMAP_DATA_ODD',
  );
  assert.equal(
    unpackedTtf.subarray(newHeadOff, newHeadOff + fakeHeadPayload.length).toString('ascii'),
    'HEAD_TABLE_DATA_1234',
  );

  // 2. Tag cleaner & filename sanitizer checks
  assert.equal(
    cleanAdvTextForNovel('[cm]「[ruby text="ゆきかぜ"]雪風、いくわよ！」[l][r]準備はいい？[ch text="♥"][p]'),
    '「雪風、いくわよ！」\n準備はいい？♥',
  );
  assert.equal(sanitizeNovelPdfFilename('対魔忍ユキカゼ: Animation*?', '繁體中文'), '対魔忍ユキカゼ_ Animation___繁體小說.pdf');

  // 3. Build a realistic KiriKiri multi-archive + loose override game folder (`RJ153143`)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-adv-novel-v21012-'));
  const prevDataDirEnv = process.env.FAPTOOL_DATA_DIR;
  const dataDir = path.join(tmpRoot, 'faptool_data');
  fs.mkdirSync(dataDir, { recursive: true });
  process.env.FAPTOOL_DATA_DIR = dataDir;

  const gameDir = path.join(tmpRoot, 'RJ153143_ユキカゼ');
  fs.mkdirSync(path.join(gameDir, 'scenario'), { recursive: true });
  fs.writeFileSync(
    path.join(gameDir, 'Config.tjs'),
    ';System.title = "対魔忍ユキカゼ Animation";\r\n',
    'utf8',
  );

  // Base data.xp3 contains system `macro.ks` (should be skipped in novel), `00_prologue.ks`, `01_01.ks`, and an older `01_02.ks`
  const xp3Map = new Map<string, Buffer>([
    [
      'macro.ks',
      Buffer.from('[macro name="nm"][endmacro]\r\n; system macro only\r\n', 'utf8'),
    ],
    [
      'scenario/00_prologue.ks',
      Buffer.from(
        [
          '*pro|序章　闇夜の任務',
          '冷たい夜風が五車学園の屋上を吹き抜けていた。[p]',
          '@nm t="ゆきかぜ"',
          '「今夜の潜入任務、[r]',
          '絶対に失敗できないわね！」[p]',
        ].join('\r\n'),
        'utf8',
      ),
    ],
    [
      'scenario/01_01.ks',
      Buffer.from(
        [
          '*sc01|第一章　魔城潜入',
          '[name text="凛子"]',
          '「落ち着きなさい、[ruby text="ゆきかぜ"]雪風。」[l][r]',
          '@bg storage="castle_gate"',
          '[glink target="*go_front" text="正面から突入する"]',
          '[glink target="*go_stealth" text="裏口から潜入する"]',
        ].join('\r\n'),
        'utf8',
      ),
    ],
    [
      'scenario/01_02.ks',
      Buffer.from(
        [
          '*sc02|旧版第二章',
          'これは古いアーカイブ内のテキストです。[p]',
        ].join('\r\n'),
        'utf8',
      ),
    ],
  ]);
  writeXp3Archive(
    path.join(gameDir, 'data.xp3'),
    Array.from(xp3Map.entries()).map(([name, data]) => ({ name, data })),
  );

  // Loose `scenario/01_02.ks` overrides `data.xp3`'s `scenario/01_02.ks` (must NOT duplicate Chapter 01_02!)
  fs.writeFileSync(
    path.join(gameDir, 'scenario', '01_02.ks'),
    [
      '*sc02|第二章　決戦の刻',
      '#アサギ',
      '油断するな、敵の気配が近い。[p]',
      '#',
      '二人は闇の中へと駆け出した。[p]',
    ].join('\r\n'),
    'utf8',
  );

  const mockTranslations: Record<string, string> = {
    '対魔忍ユキカゼ Animation': '對魔忍雪風 Animation',
    '序章　闇夜の任務': '序章　暗夜的任務',
    '冷たい夜風が五車学園の屋上を吹き抜けていた。': '冰冷的夜風吹拂過五車學園的屋頂。',
    '「今夜の潜入任務、': '「今晚的潛入任務，',
    '絶対に失敗できないわね！」': '絕對不能失敗呢！」',
    '第一章　魔城潜入': '第一章　潛入魔城',
    '「落ち着きなさい、[ruby text="ゆきかぜ"]雪風。」': '「冷靜一點，雪風。」',
    '正面から突入する': '從正面突入',
    '裏口から潜入する': '從後門潛入',
    '第二章　決戦の刻': '第二章　決戰時刻',
    'アサギ': '淺蔥',
    '油断するな、敵の気配が近い。': '別大意，敵人的氣息就在附近。',
    '二人は闇の中へと駆け出した。': '兩人朝著黑暗深處奔馳而去。',
  };
  const glossary: Record<string, string> = {
    'ゆきかぜ': '雪風',
    '凛子': '凜子',
    'アサギ': '淺蔥',
  };

  // Verify chapter structuring, XP3 vs loose deduplication, multi-line quote merge, speaker resolution & choice blocks
  const structured = buildAdvNovelChapters(gameDir, mockTranslations, glossary);
  assert.equal(structured.engine, 'KiriKiri');
  assert.equal(structured.gameTitle, '對魔忍雪風 Animation');
  assert.equal(structured.chapters.length, 3, 'macro.ks skipped and 01_02.ks deduplicated to 3 chapters');
  assert.match(structured.chapters[0].title, /第 01 章　序章　暗夜的任務/);
  assert.match(structured.chapters[1].title, /第 02 章　第一章　潛入魔城/);
  assert.match(structured.chapters[2].title, /第 03 章　第二章　決戰時刻/);

  // Multi-line unclosed quote in 00_prologue.ks merged seamlessly under speaker 雪風
  const proDlg = structured.chapters[0].blocks.find((b) => b.kind === 'dialogue');
  assert.ok(proDlg && proDlg.kind === 'dialogue');
  assert.equal(proDlg.speaker, '雪風');
  assert.equal(proDlg.text, '「今晚的潛入任務，絕對不能失敗呢！」');

  // Choice options in 01_01.ks preserved as choice block and speaker 凜子 resolved
  const ch1Dlg = structured.chapters[1].blocks.find((b) => b.kind === 'dialogue');
  assert.ok(ch1Dlg && ch1Dlg.kind === 'dialogue');
  assert.equal(ch1Dlg.speaker, '凜子');
  assert.equal(ch1Dlg.text, '「冷靜一點，雪風。」');
  const ch1Choice = structured.chapters[1].blocks.find((b) => b.kind === 'choice');
  assert.ok(ch1Choice && ch1Choice.kind === 'choice');
  assert.deepEqual(ch1Choice.options, ['從正面突入', '從後門潛入']);

  // Loose 01_02.ks overrode data.xp3's old 01_02.ks
  const ch2Dlg = structured.chapters[2].blocks.find((b) => b.kind === 'dialogue');
  assert.ok(ch2Dlg && ch2Dlg.kind === 'dialogue');
  assert.equal(ch2Dlg.speaker, '淺蔥');
  assert.equal(ch2Dlg.text, '別大意，敵人的氣息就在附近。');

  // Direct generateAdvNovelPdf check
  const directPdf = await generateAdvNovelPdf({
    gameDir,
    translations: mockTranslations,
    glossary,
    assetsDir: path.join(dataDir, 'assets'),
    targetLang: '繁體中文',
    styleName: '預設風格',
    productCode: 'RJ153143',
  });
  assert.equal(path.dirname(directPdf.pdfPath), gameDir);
  assert.equal(directPdf.fileName, '對魔忍雪風 Animation_繁體小說.pdf');
  assert.ok(fs.existsSync(directPdf.pdfPath), 'PDF must be written inside gameDir');
  assert.ok(directPdf.pageCount >= 4, 'Cover + TOC + body chapter pages');
  const rawPdfBuf = fs.readFileSync(directPdf.pdfPath);
  assert.equal(rawPdfBuf.subarray(0, 5).toString('ascii'), '%PDF-');
  assert.ok(rawPdfBuf.includes(Buffer.from('/FontDescriptor')), 'CJK font must be embedded in PDF');
  assert.ok(rawPdfBuf.length > 4000);
  // Remove before testing automatic post-translation generation
  fs.unlinkSync(directPdf.pdfPath);

  // 4. End-to-end server test: auto-generates Novel PDF in gameDir right when ADV translation finishes + manual POST/GET /api/export_novel_pdf
  const mockAiServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        const body = JSON.parse(raw || '{}');
        const userMsg = String((body.messages || []).find((m: { role: string }) => m.role === 'user')?.content || '');
        if (userMsg.includes('{"items"')) {
          const parsed = JSON.parse(userMsg) as { items: Array<{ id: number; text: string }> };
          const items = parsed.items.map((it) => ({
            id: it.id,
            text: mockTranslations[it.text] || it.text.replace(/[\u3041-\u3096\u30a1-\u30fc]+/g, '繁體譯文'),
          }));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items }) } }] }));
          return;
        }
        const single = mockTranslations[userMsg] || userMsg.replace(/[\u3041-\u3096\u30a1-\u30fc]+/g, '繁體譯文');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: single } }] }));
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });
  });

  let apiServer: http.Server | null = null;
  let ctx: ReturnType<typeof createServerContext> | null = null;
  try {
    await new Promise<void>((resolve) => mockAiServer.listen(0, '127.0.0.1', () => resolve()));
    const aiPort = (mockAiServer.address() as { port: number }).port;

    ctx = createServerContext(0);
    const expressFn = (expressMod as unknown as { default?: typeof expressMod }).default || expressMod;
    const app = (expressFn as unknown as () => ReturnType<typeof expressMod.default>)();
    app.use((expressFn as unknown as typeof expressMod.default).json({ limit: '5mb' }));
    registerTranslateAndPatchRoutes(app, ctx);
    apiServer = http.createServer(app);
    await new Promise<void>((resolve) => apiServer!.listen(0, '127.0.0.1', () => resolve()));
    const apiPort = (apiServer.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${apiPort}`;

    const startRes = await fetch(`${baseUrl}/api/translate/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        game_dir: gameDir,
        api_base: `http://127.0.0.1:${aiPort}/v1`,
        api_keys_raw: 'sk-test-novel-key',
        model: 'mock-novel-model',
        two_pass: false,
        auto_glossary_on_translate: false,
        auto_export_novel_pdf: true,
        glossary_raw: 'ゆきかぜ=雪風\n凛子=凜子\nアサギ=淺蔥',
      }),
    });
    assert.equal(startRes.status, 200);

    // Wait for translation + auto-PDF generation to finish
    for (let i = 0; i < 80; i++) {
      const stRes = await fetch(`${baseUrl}/api/translate/status`);
      const st = (await stRes.json()) as { running: boolean; logs: string[] };
      if (!st.running) {
        assert.ok(
          st.logs.some((l) => l.includes('已自動整理並輸出小說 PDF 至遊戲資料夾')),
          `Expected auto novel PDF log, got: ${st.logs.join(' | ')}`,
        );
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }

    const pdfFilesInGameDir = fs.readdirSync(gameDir).filter((f) => f.endsWith('.pdf'));
    assert.equal(pdfFilesInGameDir.length, 1, 'Novel PDF must be automatically placed in gameDir upon translation finish');

    // Manual 1-click POST /api/export_novel_pdf & GET /api/export_novel_pdf
    const manualRes = await fetch(`${baseUrl}/api/export_novel_pdf`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ game_dir: gameDir, from_library: true }),
    });
    assert.equal(manualRes.status, 200);
    const manualJson = (await manualRes.json()) as {
      ok: boolean;
      pdf_path: string;
      chapter_count: number;
      page_count: number;
    };
    assert.equal(manualJson.ok, true);
    assert.equal(path.dirname(manualJson.pdf_path), gameDir);
    assert.equal(manualJson.chapter_count, 3);
    assert.ok(manualJson.page_count >= 4);

    const dlRes = await fetch(`${baseUrl}/api/export_novel_pdf?game_dir=${encodeURIComponent(gameDir)}`);
    assert.equal(dlRes.status, 200);
    assert.match(dlRes.headers.get('content-type') || '', /application\/pdf/);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(dlBuf.subarray(0, 5).toString('ascii'), '%PDF-');

    const webUi = readModularWebUi();
    assert.ok(webUi.combined.includes('id="auto_export_novel_pdf"'));
    assert.ok(webUi.combined.includes('id="btn-export-novel-pdf"'));
    assert.ok(webUi.combined.includes('exportNovelPdf'));
  } finally {
    ctx?.flushCaches();
    apiServer?.close();
    mockAiServer.close();
    if (prevDataDirEnv === undefined) {
      delete process.env.FAPTOOL_DATA_DIR;
    } else {
      process.env.FAPTOOL_DATA_DIR = prevDataDirEnv;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v2.10.13 ADV Novel PDF TrueType glyf/no-subset + KAG macro/anim filter fix, and universal remote play for all non-MV/MZ games', async () => {
  const expressMod = await import('express');
  const {
    buildAdvNovelChapters,
    generateAdvNovelPdf,
    prepareValidCjkFontBytes,
    resolveNovelCjkFontBytes,
  } = await import('./advNovelPdf');
  const {
    RemoteDesktopStreamManager,
    clampStreamQuality,
    isDesktopRemoteStreamEngine,
    isRemotePlayableEngine,
    isWebIframePlayableEngine,
    mapDomKeyToWinVk,
    parseRemoteFrameChunks,
  } = await import('./remoteDesktopStream');
  const { backupUniversalSaves, listUniversalSaves } = await import('./saveSync');
  const { classifyRemotePlayOnlyRequest } = await import('./mobileAccess');
  const { renderPlayShellHtml, renderPortalHtml } = await import('./lanPortal');
  const { createServerContext } = await import('../server/context');
  const { registerLibraryAndLanRoutes } = await import('../routes/libraryLan');

  // 1. ADV Novel PDF font validator MUST strictly reject CID-CFF (.otf) and accept real static TrueType (glyf)
  const fakeOtf = Buffer.alloc(8192);
  fakeOtf.write('OTTO', 0, 'ascii');
  assert.equal(prepareValidCjkFontBytes(fakeOtf, { allowVariable: true }), null, 'CID-CFF OTF must be rejected to prevent garbled glyphs');
  assert.equal(prepareValidCjkFontBytes(Buffer.from('not-a-font')), null, 'Tiny/corrupt font buffer must be rejected');

  // Verify advNovelPdf.ts permanently disables broken fontkit CJK subsetting
  const advPdfSrc = fs.readFileSync(path.resolve(process.cwd(), 'src', 'lib', 'advNovelPdf.ts'), 'utf8');
  assert.ok(advPdfSrc.includes('embedFont(fontBytes, { subset: false })'), 'Must use subset: false for CJK TrueType fonts');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-v21013-'));
  const prevDataDirEnv = process.env.FAPTOOL_DATA_DIR;
  const dataDir = path.join(tmpRoot, 'faptool_data');
  fs.mkdirSync(dataDir, { recursive: true });
  process.env.FAPTOOL_DATA_DIR = dataDir;

  try {
    // Resolve real CJK font (using temp dataDir if workspace cache is absent so CI repo stays clean)
    const workspaceAssetsDir = path.resolve(process.cwd(), 'data', 'assets');
    const testAssetsDir = fs.existsSync(path.join(workspaceAssetsDir, 'fonts'))
      ? workspaceAssetsDir
      : path.join(dataDir, 'assets');
    const resolvedFont = await resolveNovelCjkFontBytes(testAssetsDir);
    assert.ok(
      prepareValidCjkFontBytes(resolvedFont.fontBytes, { allowVariable: true }) !== null,
      `Resolved font (${resolvedFont.fontSource}) must pass TrueType glyf & CJK outline validation`,
    );

    // 2. KiriKiri macro/anim1.ks/continuation-backslash leak filter
    const krDir = path.join(tmpRoot, 'Yukikaze_KR');
    fs.mkdirSync(path.join(krDir, 'scenario'), { recursive: true });
    fs.mkdirSync(path.join(krDir, 'savedata'), { recursive: true });
    fs.writeFileSync(path.join(krDir, 'Game.exe'), Buffer.from('MZfake-krkr-exe'));
    fs.writeFileSync(path.join(krDir, 'Config.tjs'), ';System.title = "対魔忍ユキカゼ Animation";\r\n', 'utf8');
    fs.writeFileSync(path.join(krDir, 'savedata', 'data0.bmp'), Buffer.from('BMfake-save'));

    // Non-story animation script (must be completely skipped!)
    fs.writeFileSync(
      path.join(krDir, 'scenario', 'anim1.ks'),
      [
        '[macro name="anim_loop"]',
        '[if exp="sf.anim==0"][eval exp="f.a=1"][image storage="cg01"][endif]\\',
        '[endmacro]',
        '[eval exp="tf.frame=2"]\\',
      ].join('\r\n'),
      'utf8',
    );
    // Real story script containing an inline [macro]..[endmacro] block + trailing `\` KAG control line
    fs.writeFileSync(
      path.join(krDir, 'scenario', '01_main.ks'),
      [
        '[macro name="show_fx"]',
        '[if exp="sf.anim==1"][image storage="fx_flash"][endif]\\',
        '[endmacro]',
        '*sc01|序章　闇夜',
        '@nm t="ゆきかぜ"',
        '「今夜の任務は慎重に進めましょう。」[p]',
        '[glink target="*next" text="すぐに出発する"]',
      ].join('\r\n'),
      'utf8',
    );

    const structured = buildAdvNovelChapters(
      krDir,
      {
        '序章　闇夜': '序章　暗夜',
        '「今夜の任務は慎重に進めましょう。」': '「今晚的任務就謹慎推進吧。」',
        'すぐに出発する': '立刻出發',
      },
      { ゆきかぜ: '雪風' },
    );
    assert.equal(structured.chapters.length, 1, 'anim1.ks must be excluded so only real story chapter remains');
    const serializedBlocks = JSON.stringify(structured.chapters[0].blocks);
    assert.equal(serializedBlocks.includes('sf.anim'), false, 'Macro / KAG script tags must never leak into novel blocks');
    assert.equal(serializedBlocks.includes('fx_flash'), false, 'Inline [macro]..[endmacro] contents must be stripped');
    assert.ok(serializedBlocks.includes('今晚的任務就謹慎推進吧'));

    // Generate actual PDF using workspace cached static TTF if present (fast offline test)
    const pdfRes = await generateAdvNovelPdf({
      gameDir: krDir,
      translations: {
        '序章　闇夜': '序章　暗夜',
        '「今夜の任務は慎重に進めましょう。」': '「今晚的任務就謹慎推進吧。」',
        'すぐに出発する': '立刻出發',
      },
      glossary: { ゆきかぜ: '雪風' },
      assetsDir: testAssetsDir,
      targetLang: '繁體中文',
    });
    assert.equal(pdfRes.chapterCount, 1);
    assert.ok(fs.existsSync(pdfRes.pdfPath));
    const pdfBytes = fs.readFileSync(pdfRes.pdfPath);
    assert.equal(pdfBytes.subarray(0, 5).toString('ascii'), '%PDF-');

    // 3. RemoteDesktopStream pure helpers: 16-byte FTFR framing, key mapping, quality clamp, engine classification
    const makeFrame = (width: number, height: number, payload: Buffer): Buffer => {
      const hdr = Buffer.alloc(16);
      hdr.write('FTFR', 0, 'ascii');
      hdr.writeUInt32LE(width, 4);
      hdr.writeUInt32LE(height, 8);
      hdr.writeUInt32LE(payload.length, 12);
      return Buffer.concat([hdr, payload]);
    };
    const f1 = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
    const f2 = Buffer.from([0xff, 0xd8, 0x03, 0x04, 0x05, 0xff, 0xd9]);
    const combined = Buffer.concat([Buffer.from('NOISE'), makeFrame(1280, 720, f1), makeFrame(1280, 720, f2)]);
    const partA = combined.subarray(0, 18);
    const partB = combined.subarray(18);
    const parsedA = parseRemoteFrameChunks(partA);
    assert.equal(parsedA.frames.length, 0);
    const parsedB = parseRemoteFrameChunks(Buffer.concat([parsedA.remainder, partB]));
    assert.equal(parsedB.frames.length, 2);
    assert.equal(parsedB.frames[0].width, 1280);
    assert.equal(parsedB.frames[0].height, 720);
    assert.deepEqual(parsedB.frames[0].jpeg, f1);
    assert.deepEqual(parsedB.frames[1].jpeg, f2);
    assert.equal(parsedB.remainder.length, 0);

    assert.equal(mapDomKeyToWinVk('Enter'), 0x0d);
    assert.equal(mapDomKeyToWinVk('Escape'), 0x1b);
    assert.equal(mapDomKeyToWinVk('Control'), 0x11);
    assert.equal(mapDomKeyToWinVk('ArrowUp'), 0x26);
    assert.equal(mapDomKeyToWinVk('z'), 0x5a);
    assert.equal(mapDomKeyToWinVk('F12'), 0x7b);

    assert.deepEqual(clampStreamQuality({ fps: 99, quality: 5, maxWidth: 9999 }), {
      fps: 30,
      quality: 30,
      maxWidth: 1600,
    });

    for (const eng of ['MV', 'MZ', 'TyranoScript', 'Unity-WebGL', 'KiriKiri', 'WolfRPG', 'RenPy', 'Artemis'] as const) {
      assert.equal(isRemotePlayableEngine(eng), true, `${eng} must be remotely playable`);
    }
    assert.equal(isDesktopRemoteStreamEngine('KiriKiri'), true);
    assert.equal(isDesktopRemoteStreamEngine('WolfRPG'), true);
    assert.equal(isDesktopRemoteStreamEngine('RenPy'), true);
    assert.equal(isDesktopRemoteStreamEngine('Artemis'), true);
    assert.equal(isWebIframePlayableEngine('TyranoScript'), true);
    assert.equal(isWebIframePlayableEngine('Unity-WebGL'), true);

    // 4. RemoteDesktopStreamManager lifecycle with mock worker
    const sentCommands: Array<Record<string, unknown>> = [];
    let emitFrame: ((w: number, h: number, jpeg: Buffer) => void) | null = null;
    let killedWorker = false;
    const manager = new RemoteDesktopStreamManager({
      toolsDir: path.join(dataDir, 'tools'),
      platformOverride: 'win32',
      workerFactory: ({ onFrame }) => {
        emitFrame = onFrame;
        return {
          sendCommand: (cmd) => {
            sentCommands.push(cmd);
          },
          kill: () => {
            killedWorker = true;
          },
        };
      },
    });

    const started = await manager.startSession({
      gameId: 'kr_1',
      gameDir: krDir,
      engine: 'KiriKiri',
    });
    assert.equal(started.running, true);
    assert.equal(started.phase, 'waiting_window');

    const waitFramePromise = manager.waitForNextFrame('kr_1', 0, 2000);
    emitFrame!(1280, 720, f1);
    const received = await waitFramePromise;
    assert.ok(received !== null);
    assert.equal(received!.seq, 1);
    assert.deepEqual(received!.jpeg, f1);
    assert.equal(manager.getStatus('kr_1').phase, 'streaming');
    assert.equal(manager.getStatus('kr_1').width, 1280);
    assert.equal(manager.getStatus('kr_1').height, 720);

    assert.equal(manager.sendInput('kr_1', { type: 'click', x: 0.5, y: 0.5, button: 'left' }), true);
    assert.equal(manager.sendInput('kr_1', { type: 'key_tap', key: 'Enter' }), true);
    assert.equal(manager.sendInput('kr_1', { type: 'focus' }), true);
    const updatedQ = manager.updateQuality('kr_1', { fps: 18, quality: 80, maxWidth: 1280 });
    assert.equal(updatedQ.fps, 18);
    assert.ok(sentCommands.some((c) => c.type === 'click'));
    assert.ok(sentCommands.some((c) => c.type === 'key_tap' && c.vk === 13));
    assert.ok(sentCommands.some((c) => c.type === 'set_quality' && c.fps === 18));
    assert.ok(sentCommands.some((c) => c.type === 'focus'));

    manager.stopSession('kr_1');
    assert.equal(killedWorker, true);
    assert.equal(manager.getStatus('kr_1').phase, 'idle');
    manager.shutdown();

    // 5. Security allowlist: remote_play + saves backup allowed; admin/config/fs strictly denied
    assert.equal(classifyRemotePlayOnlyRequest('GET', '/api/remote_play/kr_1/status'), 'allow');
    assert.equal(classifyRemotePlayOnlyRequest('GET', '/api/remote_play/kr_1/stream'), 'allow');
    assert.equal(classifyRemotePlayOnlyRequest('GET', '/api/remote_play/kr_1/novel_pdf'), 'allow');
    assert.equal(classifyRemotePlayOnlyRequest('POST', '/api/remote_play/kr_1/start'), 'allow');
    assert.equal(classifyRemotePlayOnlyRequest('POST', '/api/remote_play/kr_1/input'), 'allow');
    assert.equal(classifyRemotePlayOnlyRequest('POST', '/api/saves/kr_1/backup'), 'allow');
    assert.notEqual(classifyRemotePlayOnlyRequest('GET', '/api/config'), 'allow');
    assert.notEqual(classifyRemotePlayOnlyRequest('POST', '/api/config'), 'allow');
    assert.notEqual(classifyRemotePlayOnlyRequest('GET', '/api/fs/list'), 'allow');
    assert.notEqual(classifyRemotePlayOnlyRequest('POST', '/api/translate/start'), 'allow');

    // 6. Universal saves list + backup for WOLF RPG, KiriKiri, and Ren'Py
    const wolfDir = path.join(tmpRoot, 'WolfGame');
    fs.mkdirSync(path.join(wolfDir, 'Data', 'BasicData'), { recursive: true });
    fs.writeFileSync(path.join(wolfDir, 'Game.exe'), Buffer.from('MZwolf'));
    fs.writeFileSync(path.join(wolfDir, 'Data.wolf'), Buffer.from('DXfake-wolf-archive'));
    fs.writeFileSync(path.join(wolfDir, 'Data', 'BasicData', 'Game.dat'), Buffer.from('wolf-game-dat'));
    fs.writeFileSync(path.join(wolfDir, 'Data', 'SaveData1.sav'), Buffer.from('wolf-save-1'));

    const rpDir = path.join(tmpRoot, 'RenpyGame');
    fs.mkdirSync(path.join(rpDir, 'renpy'), { recursive: true });
    fs.mkdirSync(path.join(rpDir, 'game', 'saves'), { recursive: true });
    fs.writeFileSync(path.join(rpDir, 'game', 'script.rpy'), 'label start:\n    "Hi"\n', 'utf8');
    fs.writeFileSync(path.join(rpDir, 'game', 'saves', '1-1-LT1.save'), Buffer.from('renpy-save'));

    assert.equal(listUniversalSaves(krDir, 'KiriKiri').count, 1);
    assert.equal(listUniversalSaves(wolfDir, 'WolfRPG').count, 1);
    assert.equal(listUniversalSaves(rpDir, 'RenPy').count, 1);
    const wolfBak = backupUniversalSaves(wolfDir, 'WolfRPG');
    assert.equal(wolfBak.copiedFiles, 1);
    assert.equal(wolfBak.totalCount, 1);
    assert.ok(fs.existsSync(wolfBak.backupDir));

    // 7. Unified /lan/ portal, /play/:gid/ shell, and HTTP route integration for KiriKiri & WOLF RPG
    const ctx = createServerContext(0);
    const expressFn = (expressMod as unknown as { default?: typeof expressMod }).default || expressMod;
    const app = (expressFn as unknown as () => ReturnType<typeof expressMod.default>)();
    app.use((expressFn as unknown as typeof expressMod.default).json({ limit: '5mb' }));
    registerLibraryAndLanRoutes(app, ctx);
    const apiServer = http.createServer(app);
    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve()));
    const port = (apiServer.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const krEntry = ctx.library.registerGame(krDir);
      const wolfEntry = ctx.library.registerGame(wolfDir);
      const rpEntry = ctx.library.registerGame(rpDir);
      assert.equal(krEntry.engine, 'KiriKiri');
      assert.equal(wolfEntry.engine, 'WolfRPG');
      assert.equal(rpEntry.engine, 'RenPy');

      // Portal shows clickable play links for ALL engines
      const portalHtml = renderPortalHtml(ctx.library, `${baseUrl}/lan/`);
      assert.ok(portalHtml.includes(`/play/${krEntry.id}/`));
      assert.ok(portalHtml.includes(`/play/${wolfEntry.id}/`));
      assert.ok(portalHtml.includes(`/play/${rpEntry.id}/`));
      assert.equal(portalHtml.includes('桌面本機遊玩'), false);

      // /play/:gid/ returns 200 (never 400!) with consistent HUD for KiriKiri and WOLF RPG
      for (const entry of [krEntry, wolfEntry, rpEntry]) {
        const res = await fetch(`${baseUrl}/play/${entry.id}/`);
        assert.equal(res.status, 200, `GET /play/${entry.id}/ (${entry.engine}) must return 200`);
        const html = await res.text();
        assert.ok(html.includes('id="outer-qol"'));
        assert.ok(html.includes('id="qol-panel"'));
        assert.ok(html.includes('id="vpad-layer"'));
        assert.ok(html.includes('id="stream-canvas"'));
        assert.ok(html.includes('id="btn-sync-now"'));
      }

      // KiriKiri play shell exposes novel PDF shortcut when PDF exists in game folder
      const krShell = renderPlayShellHtml(krEntry.id, krEntry.title, {
        engine: 'KiriKiri',
        initialSaveCount: 1,
        hasNovelPdf: true,
      });
      assert.ok(krShell.includes(`/api/remote_play/${krEntry.id}/novel_pdf`));

      // GET /api/library exposes save_count & remote_stream_mode for all engines
      const libRes = await fetch(`${baseUrl}/api/library`);
      assert.equal(libRes.status, 200);
      const libJson = (await libRes.json()) as {
        games: Array<{ id: string; save_count: number; remote_stream_mode: string; novel_pdf_name: string }>;
      };
      const krItem = libJson.games.find((g) => g.id === krEntry.id);
      const wolfItem = libJson.games.find((g) => g.id === wolfEntry.id);
      assert.ok(krItem && krItem.remote_stream_mode === 'desktop_stream' && krItem.save_count === 1 && krItem.novel_pdf_name.endsWith('.pdf'));
      assert.ok(wolfItem && wolfItem.remote_stream_mode === 'desktop_stream' && wolfItem.save_count === 1);

      // Universal save backup route works for WOLF RPG
      const bakRes = await fetch(`${baseUrl}/api/saves/${wolfEntry.id}/backup`, { method: 'POST' });
      assert.equal(bakRes.status, 200);
      const bakJson = (await bakRes.json()) as { ok: boolean; copiedFiles: number; count: number };
      assert.equal(bakJson.ok, true);
      assert.equal(bakJson.copiedFiles, 1);
      assert.equal(bakJson.count, 1);

      // GET /api/remote_play/:gid/status & /novel_pdf (drain body fully to release Win32 file handle before cleanup)
      const stRes = await fetch(`${baseUrl}/api/remote_play/${krEntry.id}/status`);
      assert.equal(stRes.status, 200);
      await stRes.arrayBuffer();
      const pdfHttpRes = await fetch(`${baseUrl}/api/remote_play/${krEntry.id}/novel_pdf`);
      assert.equal(pdfHttpRes.status, 200);
      assert.match(pdfHttpRes.headers.get('content-type') || '', /application\/pdf/);
      const pdfHttpBuf = Buffer.from(await pdfHttpRes.arrayBuffer());
      assert.equal(pdfHttpBuf.subarray(0, 5).toString('ascii'), '%PDF-');

      // 8. Regression checks: RemoteDesktopStream MUST NOT pass huge C# script via -EncodedCommand (Windows ENAMETOOLONG)
      const rdsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src', 'lib', 'remoteDesktopStream.ts'), 'utf8');
      assert.equal(rdsSrc.includes("'-EncodedCommand'"), false, 'Must NEVER pass inline worker via -EncodedCommand (Windows 32KB ENAMETOOLONG)');
      assert.ok(rdsSrc.includes("'-File', ps1Path"), 'Must execute PowerShell worker from temp .ps1 file');
      assert.ok(rdsSrc.includes('QueryFullProcessImageName'), 'Must use QueryFullProcessImageName for WOW64-safe exe matching');
      assert.ok(rdsSrc.includes('IsMostlyBlack'), 'Must fall back to CopyFromScreen when PrintWindow paints D3D/OpenGL black frames');
      assert.ok(rdsSrc.includes('AttachThreadInput'), 'Must attach thread input for reliable Win32 window foreground focus');

      // 9. Regression checks: ADV Novel PDF filters out untranslated Japanese lines/labels/speakers & merges [r] wraps
      const mixedKrDir = path.join(tmpRoot, 'MixedJp_KR');
      fs.mkdirSync(path.join(mixedKrDir, 'scenario'), { recursive: true });
      fs.writeFileSync(path.join(mixedKrDir, 'Config.tjs'), ';System.title = "テスト作品";\r\n', 'utf8');
      fs.writeFileSync(
        path.join(mixedKrDir, 'scenario', '01_mixed.ks'),
        [
          '*lbl|未翻訳のラベル名',
          '@nm t="ゆきかぜ"',
          '「今夜の任務は[r]絶対に失敗できないわね！」[p]',
          '@nm t="モブ兵士"',
          'ここは日本語のまま残ってしまった未翻訳のセリフです。[p]',
          '「翻譯遺漏のテスト文そのまま」[p]',
          '*sub_untr|未翻訳サブ見出し',
          '「冷靜に確認しよう。」[p]',
        ].join('\r\n'),
        'utf8',
      );
      const mixedChapters = buildAdvNovelChapters(
        mixedKrDir,
        {
          'テスト作品': '測試作品',
          '「今夜の任務は[r]絶対に失敗できないわね！」': '「今晚的任務[r]絕對不能失敗呢！」',
          // Untranslated passthrough identical to JP source (must be filtered out!)
          '「翻譯遺漏のテスト文そのまま」': '「翻譯遺漏のテスト文そのまま」',
          '「冷靜に確認しよう。」': '「冷靜地確認一下吧。」',
        },
        { ゆきかぜ: '雪風' },
      );
      assert.equal(mixedChapters.chapters.length, 1);
      assert.equal(
        mixedChapters.chapters[0].title.includes('未翻訳'),
        false,
        'Untranslated Japanese label heading must NOT leak into chapter title',
      );
      const mixedSerialized = JSON.stringify(mixedChapters.chapters[0].blocks);
      assert.equal(mixedSerialized.includes('ここは日本語のまま'), false, 'Untranslated Japanese narration/dialogue must be excluded');
      assert.equal(mixedSerialized.includes('翻訳遺漏'), false, 'Identity untranslated JP passthrough must be excluded');
      assert.equal(mixedSerialized.includes('未翻訳サブ見出し'), false, 'Untranslated Japanese sub-heading must be excluded');
      assert.equal(mixedSerialized.includes('モブ兵士'), false, 'Untranslated Japanese speaker tag must not leak');
      assert.ok(mixedSerialized.includes('「今晚的任務絕對不能失敗呢！」'), 'Soft [r] line wraps must merge cleanly into flowing prose');
      assert.ok(mixedSerialized.includes('「冷靜地確認一下吧。」'));
    } finally {
      ctx.remoteStream.shutdown();
      ctx.flushCaches();
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    }
  } finally {
    if (prevDataDirEnv === undefined) {
      delete process.env.FAPTOOL_DATA_DIR;
    } else {
      process.env.FAPTOOL_DATA_DIR = prevDataDirEnv;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 15, retryDelay: 120 });
  }
});

test('KiriKiri pure code/macro tag filtering, glossary-less ADV character name extraction, and PS 5.1 remote stream first-frame fix', async () => {
  const { extractAdvEntries, extractAdvTerms, patchAdvGame } = await import('./advParser');
  const { findPrimaryGameExe } = await import('./localeFixer');
  const { AUTO_GLOSSARY_PROMPT } = await import('./prompts');
  const { RemoteDesktopStreamManager, encodeNativeWorkerCommandLine } = await import('./remoteDesktopStream');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-kr-filter-rds-'));
  try {
    // 1. KiriKiri code/macro filtering: zero tokens wasted on [if], [image], [position], [layopt], [eval], multi-line tags, or trailing \
    const krDir = path.join(tmpRoot, 'KrMacroHeavyGame');
    fs.mkdirSync(path.join(krDir, 'scenario'), { recursive: true });
    fs.writeFileSync(path.join(krDir, 'Config.tjs'), ';System.title = "対魔忍テスト";\r\n', 'utf8');
    fs.writeFileSync(
      path.join(krDir, 'scenario', '00_macros_and_story.ks'),
      [
        '*init_macros',
        '[iscript]tf.inline_one_liner = 1;[endscript]',
        '[macro name="belt_draw"]',
        ' [if exp="f.al_center==\'\'"]\\',
        '[image layer=9 storage=&f.obi_bmp2 left=0 top=&f.belt2_y visible=true]',
        '[image layer=10 page=fore storage=&f.ini_belt]\\',
        '[position layer=message1 frame="me_sel.bmp" left=80 top=200 marginl=16 margint=12]',
        '[layopt layer=9 page=fore left=&tf.obi2_x top=&f.belt2_y opacity=255]',
        '[if exp="typeof(global.zoomrot_object) == \'undefined\'"]\\',
        '[eval exp="tf.m = f.arr[0] + 1"]',
        '[endif]\\',
        '[endmacro]',
        '[position layer=message0',
        '  frame="msg_win.png"',
        '  left=40 top=420',
        '  marginl=24 margint=16]',
        '[eval exp="',
        '  tf.multiline_code = \'not dialogue\';',
        '  f.counter = 42;',
        '"]',
        '[glink color="black" text="&f.dynamic_choice_var" target="*dyn"]',
        '*scene_01',
        '@nm t="ユキカゼ"',
        '[vo s="yk_001"][face st="真剣"]「凛子先輩、あそこにイングリッドがいるわ！」[plc][p]\\',
        '[name text="秋山凛子"]',
        '「ええ、ユキカゼちゃん、慎重にいきましょう。」[p]',
        '[紅]',
        '【アサギ／さくら】「準備は完了よ、イングリッドを止めましょう！」[p]',
        'タツヤ「桐生先輩から連絡が入ったぞ。」[p]',
        'タツヤ「桐生先輩の作戦通りに動こう、イングリッドは強い。」[p]',
        '「ユキカゼさん、右翼を頼みます！」[p]',
        '[glink color="pink" text="突入する" target="*go"]',
      ].join('\r\n'),
      'utf8',
    );

    const entries = extractAdvEntries(krDir);
    const texts = entries.map((e) => e.text);

    // Every single KAG control tag / macro / TJS expression line MUST be filtered out
    for (const forbidden of [
      'f.al_center',
      'obi_bmp2',
      'ini_belt',
      'me_sel.bmp',
      'layopt',
      'zoomrot_object',
      'tf.m',
      'msg_win.png',
      'multiline_code',
      'dynamic_choice_var',
      '[紅]',
      'vo s=',
    ]) {
      assert.equal(
        texts.some((t) => t.includes(forbidden)),
        false,
        `KAG code fragment "${forbidden}" must NOT be extracted for translation`,
      );
    }

    // Real dialogue, KAG3 speaker tags, and static choice buttons MUST be cleanly extracted with outer tags peeled
    assert.deepEqual(texts, [
      'ユキカゼ',
      '「凛子先輩、あそこにイングリッドがいるわ！」',
      '秋山凛子',
      '「ええ、ユキカゼちゃん、慎重にいきましょう。」',
      '【アサギ／さくら】「準備は完了よ、イングリッドを止めましょう！」',
      'タツヤ「桐生先輩から連絡が入ったぞ。」',
      'タツヤ「桐生先輩の作戦通りに動こう、イングリッドは強い。」',
      '「ユキカゼさん、右翼を頼みます！」',
      '突入する',
    ]);

    // Patching preserves all original KAG tags, trailing backslashes, and multi-line tags byte-accurately
    const patchRes = patchAdvGame(
      krDir,
      {
        '「凛子先輩、あそこにイングリッドがいるわ！」': '「凜子學姊，英格麗德在那裡！」',
        突入する: '突入作戰',
      },
      { applyLocaleFix: false },
    );
    assert.equal(patchRes.strings_replaced, 2);
    const patchedKs = Buffer.from(
      fs.readFileSync(path.join(krDir, 'scenario', '00_macros_and_story.ks')).subarray(2),
    ).toString('utf16le');
    assert.ok(patchedKs.includes('[vo s="yk_001"][face st="真剣"]「凜子學姊，英格麗德在那裡！」[plc][p]\\'));
    assert.ok(patchedKs.includes('[if exp="f.al_center==\'\'"]\\'));
    assert.ok(patchedKs.includes('[glink color="pink" text="突入作戰" target="*go"]'));

    // 2. Glossary-less ADV character name extraction covers @nm, [name], [CJK macro], 【A／B】, Name「...」, honorifics, and recurring Katakana
    const terms = extractAdvTerms(krDir, 100);
    for (const expectedName of ['ユキカゼ', '秋山凛子', '紅', 'アサギ', 'さくら', 'タツヤ', '凛子', '桐生', 'イングリッド']) {
      assert.ok(terms.includes(expectedName), `extractAdvTerms must extract ADV character name "${expectedName}" (got: ${terms.join(', ')})`);
    }
    assert.ok(AUTO_GLOSSARY_PROMPT.includes('ADV'), 'AUTO_GLOSSARY_PROMPT must explicitly guide ADV character name locking');

    // 3. Windows remote stream first-frame freeze regression checks:
    // - No PowerShell `[Task]::Run([Action]` (crashes immediately in PS 5.1 with "no Runspace available", exiting with code 0)
    // - No `System.Web.Extensions` dependency
    // - Unexpected worker exit with code 0 while running sets phase === 'error' instead of silently hanging in 'idle'
    // - WOLF RPG v3.1-v3.5 `GamePro.exe` is prioritized by findPrimaryGameExe
    const rdsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src', 'lib', 'remoteDesktopStream.ts'), 'utf8');
    assert.equal(rdsSrc.includes('Task]::Run'), false, 'Must NEVER use PowerShell [Task]::Run([Action]{...}) which crashes without a PS Runspace');
    assert.equal(rdsSrc.includes('-AssemblyName System.Web.Extensions'), false, 'Must not load legacy System.Web.Extensions assembly');
    assert.ok(rdsSrc.includes('FapRemoteHost]::RunLoop'), 'Must run capture & stdin reader inside compiled C# FapRemoteHost.RunLoop');
    assert.ok(rdsSrc.includes('CreateToolhelp32Snapshot'), 'Must track child game windows spawned by LEProc/LRProc/launchers');

    assert.equal(encodeNativeWorkerCommandLine({ type: 'click', x: 0.25, y: 0.75, button: 'left' }), 'click\t0.2500\t0.7500\tleft\t0');
    assert.equal(encodeNativeWorkerCommandLine({ type: 'key_tap', vk: 13 }), 'key_tap\t13');
    assert.equal(encodeNativeWorkerCommandLine({ type: 'set_quality', fps: 20, quality: 75, maxWidth: 1280 }), 'set_quality\t20\t75\t1280');

    const wolfProDir = path.join(tmpRoot, 'WolfProWork');
    fs.mkdirSync(wolfProDir, { recursive: true });
    fs.writeFileSync(path.join(wolfProDir, 'Config.exe'), 'MZ', 'utf8');
    fs.writeFileSync(path.join(wolfProDir, 'GamePro.exe'), 'MZ', 'utf8');
    assert.equal(path.basename(findPrimaryGameExe(wolfProDir) || ''), 'GamePro.exe');

    // Simulate a worker that exits unexpectedly with code 0 before emitting any frame -> must report 'error', never silent 'idle'
    let triggerUnexpectedZeroExit: (() => void) | null = null;
    const mgr = new RemoteDesktopStreamManager({
      toolsDir: path.join(tmpRoot, 'tools'),
      platformOverride: 'win32',
      workerFactory: (wOpts) => {
        triggerUnexpectedZeroExit = () => wOpts.onExit(0, '');
        wOpts.onStatus('waiting_window', 'waiting');
        return {
          sendCommand: () => {},
          kill: () => {},
        };
      },
    });
    await mgr.startSession({
      gameId: 'wolfpro1',
      gameDir: wolfProDir,
      engine: 'WolfRPG',
      gameTitle: 'WolfPro Demo',
    });
    assert.ok(triggerUnexpectedZeroExit);
    (triggerUnexpectedZeroExit as () => void)();
    const afterCrash = mgr.getStatus('wolfpro1');
    assert.equal(afterCrash.running, false);
    assert.equal(afterCrash.phase, 'error');
    assert.ok(afterCrash.error.length > 0);
    mgr.shutdown();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v2.10.16 MZ UskAchievementSave.js (Scene_UskTitle Game_System.checkAchievement) null.includes crash prevention & dotted/case-insensitive custom save sync', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-v21016-'));
  const timers: Array<ReturnType<typeof setInterval>> = [];
  try {
    // 1. Dotted & mixed-case custom plugin save files on PC disk hydrate cleanly and match case-insensitively
    const mzDir = path.join(tmpRoot, 'UskMzGame');
    fs.mkdirSync(path.join(mzDir, 'data'), { recursive: true });
    fs.mkdirSync(path.join(mzDir, 'js'), { recursive: true });
    fs.mkdirSync(path.join(mzDir, 'save'), { recursive: true });
    fs.writeFileSync(path.join(mzDir, 'index.html'), '<html></html>', 'utf8');
    fs.writeFileSync(path.join(mzDir, 'data', 'System.json'), JSON.stringify({ gameTitle: 'UskMZ' }), 'utf8');
    fs.writeFileSync(path.join(mzDir, 'js', 'rmmz_core.js'), '// MZ', 'utf8');

    writeSaveSlot(mzDir, 'Usk.Achievement', '[\"ach_clear_01\"]');
    assert.throws(() => writeSaveSlot(mzDir, '../escape', 'bad'));
    const bundleOnDisk = readSaveBundle(mzDir);
    assert.ok(bundleOnDisk.slots['Usk.Achievement']);

    // 2. Simulate stock RPG Maker MZ StorageManager.loadObject -> loadZip -> loadFromForage -> zipToJson -> jsonToObject
    //    together with UskAchievementSave.js + SceneCustomMenu.js (Scene_UskTitle.updateInterpreter -> $gameSystem.checkAchievement)
    const bridgeJs = renderSaveSyncBridgeJs('0f498301d3', 'MZ');

    const mzStorage: Record<string, unknown> = {
      _forageKeys: [] as string[],
      forageKey: (name: string) => `rmmzsave.usk.${name}`,
      saveToForage: async () => undefined,
      loadFromForage: async () => {
        throw new Error('Savefile not found');
      },
      forageExists: () => false,
      removeForage: async () => undefined,
      loadZip(this: Record<string, (n: string) => Promise<unknown>>, saveName: string) {
        return this.loadFromForage(saveName);
      },
      zipToJson(zip: unknown) {
        return Promise.resolve(zip ? String(zip) : 'null');
      },
      jsonToObject(json: string) {
        return Promise.resolve(JSON.parse(json));
      },
      loadObject(this: {
        loadZip: (n: string) => Promise<unknown>;
        zipToJson: (z: unknown) => Promise<string>;
        jsonToObject: (j: string) => Promise<unknown>;
      }, saveName: string) {
        return this.loadZip(saveName)
          .then((zip) => this.zipToJson(zip))
          .then((json) => this.jsonToObject(json));
      },
    };

    function Game_System(this: Record<string, unknown>) {
      this._uskAchievement = null; // e.g. JSON.parse(localStorage.getItem('missing')) === null
    }
    let moduleAchievementCache: string[] | null = ['default_init'];
    (Game_System as unknown as { prototype: Record<string, unknown> }).prototype.checkAchievement = function (
      this: { _uskAchievement: string[] | null },
      id: string,
    ) {
      // Exact pattern from UskAchievementSave.js:319:29 — calls .includes() on module cache AND/OR $gameSystem property!
      return Boolean(moduleAchievementCache!.includes(id) || this._uskAchievement!.includes(id));
    };
    (Game_System as unknown as { prototype: Record<string, unknown> }).prototype.removeAchievement = function (
      this: { _uskAchievement: string[] | null },
      id: string,
    ) {
      // Exact pattern from UskAchievementSave.js:347:39 (called by MIRA.resetAchievementPregEndId -> MIRA.initPreg)
      const idx = moduleAchievementCache!.findIndex((x) => x === id);
      if (idx >= 0) moduleAchievementCache!.splice(idx, 1);
      const localIdx = this._uskAchievement!.findIndex((x) => x === id);
      if (localIdx >= 0) this._uskAchievement!.splice(localIdx, 1);
    };
    (Game_System as unknown as { prototype: Record<string, unknown> }).prototype.getAchievementList = function () {
      return moduleAchievementCache!.slice();
    };
    (Game_System as unknown as { prototype: Record<string, unknown> }).prototype.countAchievement = function () {
      return moduleAchievementCache!.length;
    };

    let createdSystem: Record<string, unknown> | null = null;
    const dataManager = {
      createGameObjects() {
        createdSystem = new (Game_System as unknown as new () => Record<string, unknown>)();
      },
    };

    class EmptyFreshGameBundleXHR {
      status = 200;
      responseText = JSON.stringify({
        engine: 'MZ',
        ext: '.rmmzsave',
        slots: {
          'Usk.Achievement': {
            slot: 'Usk.Achievement',
            fileName: 'Usk.Achievement.rmmzsave',
            data: '["ach_clear_01"]',
            mtimeMs: 2000,
          },
          'CorruptNull': {
            slot: 'CorruptNull',
            fileName: 'CorruptNull.rmmzsave',
            data: 'null',
            mtimeMs: 2001,
          },
        },
      });
      open() {}
      setRequestHeader() {}
      send() {}
    }

    const sandbox: Record<string, unknown> = {
      window: {
        location: { origin: 'http://127.0.0.1:3000' },
        addEventListener() {},
        StorageManager: mzStorage,
        DataManager: dataManager,
        Game_System,
      },
      document: { addEventListener() {}, visibilityState: 'visible' },
      XMLHttpRequest: EmptyFreshGameBundleXHR,
      fetch: async () => ({ ok: true, json: async () => ({ ok: true, mtimeMs: 3000 }) }),
      StorageManager: mzStorage,
      DataManager: dataManager,
      Game_System,
      setTimeout,
      clearTimeout,
      setInterval: (fn: () => void, ms: number) => {
        const id = setInterval(fn, ms);
        timers.push(id);
        return id;
      },
      clearInterval,
    };

    vm.runInNewContext(bridgeJs, sandbox);

    // Case A: Missing achievement save file ("usk_new_achievement") MUST trigger .catch() instead of resolving `null`!
    await (mzStorage.loadObject as (n: string) => Promise<string[] | null>)('usk_new_achievement')
      .then((loaded) => {
        moduleAchievementCache = loaded; // Would become `null` if loadFromForage resolved null!
      })
      .catch(() => {
        moduleAchievementCache = [];
      });
    assert.ok(Array.isArray(moduleAchievementCache), 'Missing MZ save must enter .catch() and keep achievement list as [] (never null)');

    // Case A2: Stale save file that previously serialized literal "null" MUST also reject instead of overwriting cache with null!
    let corruptNullRejected = false;
    await (mzStorage.loadObject as (n: string) => Promise<unknown>)('CorruptNull').catch(() => {
      corruptNullRejected = true;
    });
    assert.equal(corruptNullRejected, true, 'StorageManager.loadObject must reject literal null save payloads');

    // Case B: Case-insensitive lookup of existing PC save ("usk.achievement" vs "Usk.Achievement")
    const loadedExisting = await (mzStorage.loadObject as (n: string) => Promise<string[]>)('usk.achievement');
    assert.deepEqual(loadedExisting, ['ach_clear_01']);

    // Case C: Even when $gameSystem._uskAchievement (or moduleAchievementCache during async boot) is `null`,
    //         DataManager.createGameObjects + wrapGameSystemPrototype heals $gameSystem._uskAchievement to [] and never throws!
    dataManager.createGameObjects();
    assert.ok(createdSystem);
    const checkFn = (createdSystem as { checkAchievement: (id: string) => boolean }).checkAchievement;
    const removeFn = (createdSystem as { removeAchievement: (id: string) => void }).removeAchievement;
    const listFn = (createdSystem as { getAchievementList: () => string[] }).getAchievementList;
    const countFn = (createdSystem as { countAchievement: () => number }).countAchievement;
    assert.equal(checkFn.call(createdSystem, 'ach_01'), false);
    assert.ok(Array.isArray((createdSystem as { _uskAchievement: unknown })._uskAchievement), 'Null achievement property on $gameSystem must self-heal to []');

    // Case D: Even if module-closure cache is still null, checkAchievement, removeAchievement (findIndex!),
    //         getAchievementList, and countAchievement all degrade gracefully without crashing!
    moduleAchievementCache = null;
    (createdSystem as { _uskAchievement: unknown })._uskAchievement = null;
    assert.doesNotThrow(() => {
      assert.equal(checkFn.call(createdSystem, 'ach_01'), false);
      assert.equal(removeFn.call(createdSystem, 'preg_end_01'), undefined);
      assert.deepEqual(Array.from(listFn.call(createdSystem)), []);
      assert.equal(countFn.call(createdSystem), 0);
    });
    assert.ok(Array.isArray((createdSystem as { _uskAchievement: unknown })._uskAchievement), 'removeAchievement must self-heal null property to []');

    // 3. Remote stream HiDPI (150%/200%) unaware-app L-deadzone crop & mobile aspect-preserving viewport fit
    const rdsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src', 'lib', 'remoteDesktopStream.ts'), 'utf8');
    assert.ok(rdsSrc.includes('GetDpiForWindow'));
    assert.ok(rdsSrc.includes('DetectTopLeftDpiClippedBounds'));
    assert.ok(rdsSrc.includes('CanUseForegroundScreenCapture'));
    assert.ok(rdsSrc.includes('dpiCropBmp'));

    const krPlayHtml = renderPlayShellHtml('kr_hidpi', '監獄戦艦', { engine: 'KiriKiri' });
    assert.ok(krPlayHtml.includes('100dvh'));
    assert.ok(krPlayHtml.includes('fitStreamCanvasToViewport'));
    const scriptMatches = krPlayHtml.match(/<script>([\s\S]*?)<\/script>/i);
    assert.ok(scriptMatches && scriptMatches[1]);
    assert.doesNotThrow(() => new Function(scriptMatches[1]));
  } finally {
    for (const id of timers) clearInterval(id);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v3.0.0 KiriKiri safe CG unlock (F8 toggle + restore) & remote stream auto-close / self-healing relaunch', async () => {
  const { scanKiriKiriCgFlagsFromScripts, buildKiriKiriTcFontOverrideTjs } = await import('./localeFixer');
  const { RemoteDesktopStreamManager } = await import('./remoteDesktopStream');

  // 1. Static sf.* CG flag scanner extracts scalar/array/bracket/threshold flags while strictly excluding settings
  const scanned = scanKiriKiriCgFlagsFromScripts([
    {
      name: 'data/system/cgmode.ks',
      content: [
        '[if exp="sf.cg_01 == 1"][button graphic="cg01"][endif]',
        '[if exp="sf.ev_flag[3] >= 2"][button graphic="ev03"][endif]',
        '[if exp="sf[\'scene_boss_h\']"][button graphic="sc01"][endif]',
        '[if exp="sf.clear_end > 0"][button graphic="extra"][endif]',
        '[eval exp="sf.bgmvol = 80"]',
        '[eval exp="sf.voice_mute = 0"]',
        '[if exp="sf.window_mode == 1"][endif]',
        '[eval exp="sf.text_speed = 3"]',
        '[eval exp="sf.font_face = \'MS Gothic\'"]',
      ].join('\n'),
    },
    {
      name: 'data/scenario/01_ep1.ks',
      content: [
        '[eval exp="sf.hscene_02 = 1"]',
        '[eval exp="sf.replay_05 = true"]',
        '[eval exp="sf.sys_sevol = 70"]',
        '[eval exp="sf.random_counter = 5"]',
      ].join('\n'),
    },
  ]);

  const byKey = new Map(scanned.map((f) => [f.key, f]));
  assert.ok(byKey.has('cg_01'), 'Should detect gallery scalar sf.cg_01');
  assert.equal(byKey.get('cg_01')?.value, 1);
  assert.ok(byKey.has('ev_flag'), 'Should detect gallery array sf.ev_flag[3]');
  assert.equal(byKey.get('ev_flag')?.isArray, true);
  assert.equal(byKey.get('ev_flag')?.arrayLen, 4);
  assert.equal(byKey.get('ev_flag')?.value, 2);
  assert.ok(byKey.has('scene_boss_h'), 'Should detect bracket sf["scene_boss_h"]');
  assert.ok(byKey.has('clear_end'), 'Should detect sf.clear_end > 0');
  assert.ok(byKey.has('hscene_02'), 'Should detect scenario sf.hscene_02');
  assert.ok(byKey.has('replay_05'), 'Should detect scenario sf.replay_05');

  // Blacklisted system/audio/display/font settings MUST NOT be touched
  for (const forbidden of ['bgmvol', 'voice_mute', 'window_mode', 'text_speed', 'font_face', 'sys_sevol', 'random_counter']) {
    assert.equal(byKey.has(forbidden), false, `Must reject system/non-CG flag sf.${forbidden}`);
  }

  // Override.tjs code generation includes reversible F8 toggle, backup/restore, and encrypted-XP3 runtime fallback
  const overrideTjs = buildKiriKiriTcFontOverrideTjs({
    enableCgUnlock: true,
    cgFlags: scanned,
  });
  assert.ok(overrideTjs.includes('__ft_toggleKiriKiriCgUnlock'));
  assert.ok(overrideTjs.includes('__ft_cgBackup'));
  assert.ok(overrideTjs.includes('__ft_cgExisted'));
  assert.ok(overrideTjs.includes('VK_F8'));
  assert.ok(overrideTjs.includes('saveSystemVariables'));
  assert.ok(overrideTjs.includes('cg_01'));
  assert.ok(overrideTjs.includes('ev_flag'));

  // 2. End-to-end KiriKiri patchAdvGame + restoreAdvGame with enableCgUnlock (including data/system/cgmode.ks)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-v300-'));
  try {
    const krDir = path.join(tmpRoot, 'KrCgGame');
    fs.mkdirSync(path.join(krDir, 'data', 'scenario'), { recursive: true });
    fs.mkdirSync(path.join(krDir, 'data', 'system'), { recursive: true });
    fs.writeFileSync(path.join(krDir, 'game.exe'), 'MZ', 'utf8');
    fs.writeFileSync(
      path.join(krDir, 'data', 'scenario', 'first.ks'),
      '*start\n[eval exp="sf.cg_intro = 1"]\nこんにちは世界[p]\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(krDir, 'data', 'system', 'cgmode.ks'),
      '*cg\n[if exp="sf.cg_gallery_1 == 1"][endif]\n[eval exp="sf.bgmvol = 90"]\n',
      'utf8',
    );

    const patchStats = patchAdvGame(
      krDir,
      { 'こんにちは世界': '你好世界' },
      { enableCgUnlock: true },
    );
    assert.equal(patchStats.cg_unlock_enabled, true);
    assert.ok((patchStats.cg_flags_detected || 0) >= 2);
    const injectedOverride = decodeScriptBuffer(fs.readFileSync(path.join(krDir, 'Override.tjs'))).text;
    assert.ok(injectedOverride.includes('__ft_toggleKiriKiriCgUnlock'));
    assert.ok(injectedOverride.includes('cg_intro'));
    assert.ok(injectedOverride.includes('cg_gallery_1'));
    assert.equal(injectedOverride.includes('bgmvol'), false);

    restoreAdvGame(krDir);
    assert.equal(fs.existsSync(path.join(krDir, 'Override.tjs')), false);

    // 3. RemoteDesktopStreamManager auto-close on leave, reconnect cancel, heartbeat timeout,
    //    autoCloseOnLeave=false safety, pre-existing game safety, forceRestart, and shutdown()
    const gameDir = path.join(tmpRoot, 'KrRemote');
    fs.mkdirSync(gameDir, { recursive: true });
    const exePath = path.join(gameDir, 'Game.exe');
    fs.writeFileSync(exePath, 'MZ', 'utf8');

    const sentByWorker: Array<Array<Record<string, unknown>>> = [];
    const killedWorkers: number[] = [];

    const createMgr = (opts: { emitNoWindowOnStart?: boolean } = {}) =>
      new RemoteDesktopStreamManager({
        toolsDir: path.join(tmpRoot, 'tools'),
        leaveGraceMs: 80,
        heartbeatTimeoutMs: 180,
        reaperIntervalMs: 25,
        workerFactory: (params) => {
          const workerIdx = sentByWorker.length;
          const cmds: Array<Record<string, unknown>> = [];
          sentByWorker.push(cmds);
          setTimeout(() => {
            if (opts.emitNoWindowOnStart !== false) {
              params.onNoWindowYet?.();
            }
            params.onBoundPid?.(9000 + workerIdx);
            params.onFrame(800, 600, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
          }, 5);
          return {
            sendCommand: (cmd) => {
              cmds.push(cmd);
              return true;
            },
            kill: () => {
              killedWorkers.push(workerIdx);
            },
          };
        },
      });

    // Case A: FapTool launched the game -> mobile pagehide calls markClientLeave() -> after grace period, host game gets close_game!
    const mgrA = createMgr({ emitNoWindowOnStart: true });
    await mgrA.startSession({
      gameId: 'kr_a',
      gameTitle: 'KrA',
      engine: 'KiriKiri',
      gameDir,
      autoCloseOnLeave: true,
    });
    await new Promise((r) => setTimeout(r, 25));
    const stA = mgrA.getStatus('kr_a', 'KiriKiri', { isClientHeartbeat: true });
    assert.equal(stA.running, true);
    assert.equal(stA.launched_by_faptool, true);
    assert.equal(stA.auto_close_on_leave, true);

    // Reconnect before grace expires cancels pending leave auto-close
    mgrA.markClientLeave('kr_a');
    await new Promise((r) => setTimeout(r, 25));
    mgrA.getStatus('kr_a', 'KiriKiri', { isClientHeartbeat: true });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(mgrA.getStatus('kr_a').running, true, 'Heartbeat before leave grace expiry must cancel auto-close');

    // Now leave and do NOT reconnect -> auto-closes host game cleanly!
    mgrA.markClientLeave('kr_a');
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(mgrA.getStatus('kr_a').running, false, 'Session must stop after leave grace expires');
    assert.ok(
      sentByWorker[0].some((c) => c.type === 'close_game'),
      'Must send close_game to host worker when FapTool launched the game and autoCloseOnLeave is true',
    );
    mgrA.shutdown();

    // Case B: Heartbeat timeout (e.g. phone killed / network dropped without sendBeacon) -> auto-closes host game
    const mgrB = createMgr({ emitNoWindowOnStart: true });
    await mgrB.startSession({
      gameId: 'kr_b',
      gameTitle: 'KrB',
      engine: 'WOLF',
      gameDir,
      autoCloseOnLeave: true,
    });
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(mgrB.getStatus('kr_b').running, false, 'Session must auto-close after heartbeat timeout');
    const bWorkerIdx = sentByWorker.length - 1;
    assert.ok(sentByWorker[bWorkerIdx].some((c) => c.type === 'close_game'));
    mgrB.shutdown();

    // Case C: Pre-existing game already running on PC (onNoWindowYet never fired -> launchedByFapTool === false)
    //         -> leaving stops stream WITHOUT sending close_game so user's PC session isn't killed!
    const mgrC = createMgr({ emitNoWindowOnStart: false });
    await mgrC.startSession({
      gameId: 'kr_c',
      gameTitle: 'KrC',
      engine: 'KiriKiri',
      gameDir,
      autoCloseOnLeave: true,
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(mgrC.getStatus('kr_c').launched_by_faptool, false);
    mgrC.markClientLeave('kr_c');
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(mgrC.getStatus('kr_c').running, false);
    const cWorkerIdx = sentByWorker.length - 1;
    assert.equal(
      sentByWorker[cWorkerIdx].some((c) => c.type === 'close_game'),
      false,
      'Must NOT kill a game that was already running on PC before FapTool attached',
    );
    mgrC.shutdown();

    // Case D: forceRestart closes previous session cleanly with close_game & starts fresh worker;
    //         shutdown() also closes launchedByFapTool game
    const mgrD = createMgr({ emitNoWindowOnStart: true });
    await mgrD.startSession({
      gameId: 'kr_d',
      gameTitle: 'KrD',
      engine: 'KiriKiri',
      gameDir,
      autoCloseOnLeave: true,
    });
    await new Promise((r) => setTimeout(r, 25));
    const dFirstWorker = sentByWorker.length - 1;
    await mgrD.startSession({
      gameId: 'kr_d',
      gameTitle: 'KrD',
      engine: 'KiriKiri',
      gameDir,
      forceRestart: true,
      autoCloseOnLeave: true,
    });
    await new Promise((r) => setTimeout(r, 25));
    const dSecondWorker = sentByWorker.length - 1;
    assert.ok(dSecondWorker > dFirstWorker);
    assert.ok(sentByWorker[dFirstWorker].some((c) => c.type === 'close_game'), 'forceRestart must close previous host game');
    mgrD.shutdown();
    assert.ok(sentByWorker[dSecondWorker].some((c) => c.type === 'close_game'), 'shutdown() must close FapTool-launched game');

    // Case E: setAutoCloseOnLeave(false) prevents auto-close even when launched by FapTool
    const mgrE = createMgr({ emitNoWindowOnStart: true });
    await mgrE.startSession({
      gameId: 'kr_e',
      gameTitle: 'KrE',
      engine: 'KiriKiri',
      gameDir,
      autoCloseOnLeave: true,
    });
    await new Promise((r) => setTimeout(r, 25));
    mgrE.setAutoCloseOnLeave('kr_e', false);
    assert.equal(mgrE.getStatus('kr_e').auto_close_on_leave, false);
    mgrE.markClientLeave('kr_e');
    await new Promise((r) => setTimeout(r, 140));
    const eWorkerIdx = sentByWorker.length - 1;
    assert.equal(mgrE.getStatus('kr_e').running, false);
    assert.equal(
      sentByWorker[eWorkerIdx].some((c) => c.type === 'close_game'),
      false,
      'Must respect autoCloseOnLeave=false toggle',
    );
    mgrE.shutdown();

    // 4. Verify C# script source contains reliable two-stage close + orphan process cleanup + PID reporting
    const rdsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src', 'lib', 'remoteDesktopStream.ts'), 'utf8');
    assert.ok(rdsSrc.includes('TerminateProcessTreeByPid'));
    assert.ok(rdsSrc.includes('CleanupOrphanGameProcesses'));
    assert.ok(rdsSrc.includes('FAP_PID:'));
    assert.ok(rdsSrc.includes('taskkill.exe'));

    // 5. Remote play-only firewall allows /leave and /settings POST endpoints
    assert.equal(classifyRemotePlayOnlyRequest('POST', '/api/remote_play/abc123/leave'), 'allow');
    assert.equal(classifyRemotePlayOnlyRequest('POST', '/api/remote_play/abc123/settings'), 'allow');

    // 6. KiriKiri mobile play shell exposes F8 CG unlock button, auto-close toggle, and pagehide sendBeacon
    const krShell = renderPlayShellHtml('kr_v3', '監獄戦艦', { engine: 'KiriKiri' });
    assert.ok(krShell.includes('id="btn-act-krkr-cg"'));
    assert.ok(krShell.includes('安全全開 CG／回想 (F8)'));
    assert.ok(krShell.includes('id="btn-act-autoclose"'));
    assert.ok(krShell.includes('notifyClientLeaveBeacon'));
    assert.ok(krShell.includes('sendBeacon'));
    const krScripts = krShell.match(/<script>([\s\S]*?)<\/script>/i);
    assert.ok(krScripts && krScripts[1]);
    assert.doesNotThrow(() => new Function(krScripts[1]));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v3.0.1 RPG Maker MZ Scene_Boot crash fix: PluginManagerEx 5-layer convertEscapeCharactersEx guard, async CSV boot gate, and Unicode bracket control code self-healing', async () => {
  const vm = await import('node:vm');
  const { protectControlCodes, restoreControlCodes, repairTranslatedControlCodes } = await import('./controlCodes');
  const { renderSaveSyncBridgeJs } = await import('./saveSync');

  // 1. Unicode / Japanese / nested-bracket plugin escape codes protected, while furigana \r[...] stays translatable
  const sampleSrc = '\\tx[スキル説明]威力：\\term[攻撃力]（\\js[$dataItems[1].name]）\\r[聖剣,せいけん]を振るう';
  const { masked, tags } = protectControlCodes(sampleSrc, 'rpgm');
  assert.equal(tags.includes('\\tx[スキル説明]'), true);
  assert.equal(tags.includes('\\term[攻撃力]'), true);
  assert.equal(tags.includes('\\js[$dataItems[1].name]'), true);
  assert.ok(masked.includes('\\r[聖剣,せいけん]'), 'Furigana \\r[...] must remain visible for translation');
  assert.equal(restoreControlCodes(masked, tags), sampleSrc);

  // Self-heal legacy cached translation where LLM translated \tx[スキル説明] -> ＼tx【技能說明】 and \term[攻撃力] -> \term[攻擊力]
  const pollutedCached = '＼tx【技能說明】威力：\\term[攻擊力]（\\js[$dataItems[1].name]）揮舞聖劍';
  const repaired = repairTranslatedControlCodes(sampleSrc, pollutedCached);
  assert.equal(repaired, '\\tx[スキル説明]威力：\\term[攻撃力]（\\js[$dataItems[1].name]）揮舞聖劍');

  // 2. Reproduce exact MZ 5-plugin convertEscapeCharactersEx alias chain + async CSV fetch race in Scene_Boot
  const bridgeJs = renderSaveSyncBridgeJs('0f498301d3', 'MZ');
  const loadListeners: Array<(ev: unknown) => void> = [];
  const timers: ReturnType<typeof setInterval>[] = [];

  let resolveCsvFetch: ((csvText: string) => void) | null = null;
  let csvTableLoaded = false;

  const fakeDoc = {
    visibilityState: 'visible',
    getElementsByTagName: () => [{ getAttribute: () => 'js/plugins.js', src: 'js/plugins.js' }],
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      if (type === 'load') loadListeners.push(fn);
    },
    removeEventListener: () => {},
  };

  class FakeXhr {
    status = 200;
    responseText = JSON.stringify({ instanceId: 'inst_v301', slots: {} });
    open(_method?: string, _url?: string, _async?: boolean) {}
    setRequestHeader() {}
    send() {}
    addEventListener() {}
  }

  const sandbox: Record<string, unknown> = {
    window: null as unknown,
    document: fakeDoc,
    console,
    XMLHttpRequest: FakeXhr,
    navigator: { sendBeacon: () => true },
    addEventListener: () => {},
    removeEventListener: () => {},
    fetch: (url: string) => {
      if (String(url).endsWith('.csv')) {
        return Promise.resolve({
          ok: true,
          text: () =>
            new Promise<string>((resolve) => {
              resolveCsvFetch = resolve;
            }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
    },
    StorageManager: {
      isLocalMode: () => false,
      saveToForage: async () => {},
      loadFromForage: async () => {
        throw new Error('Not found');
      },
      forageTestKeyExists: () => false,
      removeForage: async () => {},
    },
    DataManager: {
      createGameObjects: () => {},
    },
    setTimeout,
    clearTimeout,
    setInterval: (fn: () => void, ms: number) => {
      const id = setInterval(fn, ms);
      timers.push(id);
      return id;
    },
    clearInterval,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);

  const fireScriptLoad = (src: string) => {
    for (const fn of [...loadListeners]) {
      fn({ target: { tagName: 'SCRIPT', getAttribute: () => src, src } });
    }
  };

  try {
    vm.runInContext(bridgeJs, sandbox);

    // Simulate rmmz_windows.js & rmmz_scenes.js loading
    vm.runInContext(
      `
      function Window_Base() {}
      Window_Base.prototype.convertEscapeCharacters = function(text) {
        return text.replace(/\\\\/g, "\\x1b");
      };
      Window_Base.prototype.drawTextEx = function(text) {
        return this.convertEscapeCharacters(text);
      };
      function Window_Help() {}
      Window_Help.prototype.setText = function(text) {
        return text.replace(/\\r/g, "");
      };
      function Scene_Boot() {}
      Scene_Boot.prototype.isReady = function() { return true; }; // warm browser cache: fonts & images ready in 0ms!
      Scene_Boot.prototype.start = function() {};
      `,
      sandbox,
    );
    fireScriptLoad('js/rmmz_windows.js');
    fireScriptLoad('js/rmmz_scenes.js');

    // Simulate top-level ES6 `class PluginManagerEx` (lexical global, NOT assigned to window.PluginManagerEx!)
    // + 5 chained plugins matching screenshot stack trace:
    // PluginCommonBase.js -> UskCsvLoader.js (fires async CSV fetch!) -> TextScriptBase.js -> UskMiraTerms.js -> SceneCustomMenuEx.js -> UskMiraDungeon.js
    vm.runInContext(
      `
      class PluginManagerEx {
        static convertEscapeCharactersEx(text, data) {
          return text.replace(/\\\\/g, "\\x1b");
        }
      }
      `,
      sandbox,
    );
    fireScriptLoad('js/plugins/PluginCommonBase.js');

    vm.runInContext(
      `
      (function() {
        // Async CSV fetch fired at plugin init time
        window.fetch("data/MiraTerms.csv").then(function(r) { return r.text(); }).then(function(txt) {
          window.__csvLoadedText = txt;
        });
        var _prev = PluginManagerEx.convertEscapeCharactersEx;
        PluginManagerEx.convertEscapeCharactersEx = function(text, data) {
          text = _prev.apply(this, arguments);
          return text.replace(/\\x1bCSV\\[([^\\]]+)\\]/gi, "$1");
        };
      })();
      `,
      sandbox,
    );
    fireScriptLoad('js/plugins/UskCsvLoader.js');

    for (const pluginName of ['TextScriptBase.js', 'UskMiraTerms.js', 'SceneCustomMenuEx.js']) {
      vm.runInContext(
        `
        (function() {
          var _prev = PluginManagerEx.convertEscapeCharactersEx;
          PluginManagerEx.convertEscapeCharactersEx = function(text, data) {
            text = _prev.apply(this, arguments);
            return text.replace(/\\x1bTX\\[([^\\]]+)\\]/gi, "$1");
          };
        })();
        `,
        sandbox,
      );
      fireScriptLoad(`js/plugins/${pluginName}`);
    }

    vm.runInContext(
      `
      (function() {
        var _prevStart = Scene_Boot.prototype.start;
        Scene_Boot.prototype.start = function() {
          _prevStart.apply(this, arguments);
          // Reproduces UskMiraDungeon.js:1116:27 passing undefined when a CSV/term key is missing
          window.__bootConvertedUndefined = PluginManagerEx.convertEscapeCharactersEx(undefined);
          window.__bootConvertedNull = PluginManagerEx.convertEscapeCharactersEx(null);
          window.__bootConvertedValid = PluginManagerEx.convertEscapeCharactersEx("\\\\TX[テスト]");
        };
      })();
      `,
      sandbox,
    );
    fireScriptLoad('js/plugins/UskMiraDungeon.js');

    // Verify Gate 1: While async CSV fetch is still in-flight, Scene_Boot.prototype.isReady() MUST wait (return false)!
    const bootReadyBeforeCsv = vm.runInContext(`new Scene_Boot().isReady()`, sandbox);
    assert.equal(
      bootReadyBeforeCsv,
      false,
      'Scene_Boot.isReady() must wait while UskCsvLoader async CSV fetch is still pending',
    );

    // Yield one microtask turn so fetch().then(r => r.text()) invokes r.text(), while keeping CSV body pending
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(vm.runInContext(`new Scene_Boot().isReady()`, sandbox), false);

    // Resolve the CSV fetch and wait one macrotask for parse microtasks + gate release
    assert.ok(resolveCsvFetch, 'CSV fetch must have been intercepted');
    (resolveCsvFetch as (s: string) => void)('key,val\natk,攻擊力');
    await new Promise((r) => setTimeout(r, 30));
    csvTableLoaded = sandbox.__csvLoadedText === 'key,val\natk,攻擊力';
    assert.equal(csvTableLoaded, true);

    const bootReadyAfterCsv = vm.runInContext(`new Scene_Boot().isReady()`, sandbox);
    assert.equal(bootReadyAfterCsv, true, 'Scene_Boot.isReady() must become true once async CSV fetch settles');

    // Verify Gate 2: Even when UskMiraDungeon Scene_Boot.start passes `undefined` or `null` into the 5-plugin chain,
    // it NEVER throws `Cannot read properties of undefined (reading 'replace')`!
    assert.doesNotThrow(() => {
      vm.runInContext(`new Scene_Boot().start()`, sandbox);
    });
    assert.equal(sandbox.__bootConvertedUndefined, '');
    assert.equal(sandbox.__bootConvertedNull, '');
    assert.equal(sandbox.__bootConvertedValid, 'テスト');

    // Also verify Window_Base.drawTextEx(undefined) and Window_Help.setText(undefined) never throw
    assert.equal(vm.runInContext(`new Window_Base().drawTextEx(undefined)`, sandbox), '');
    assert.equal(vm.runInContext(`new Window_Help().setText(null)`, sandbox), '');
  } finally {
    for (const id of timers) clearInterval(id);
  }
});

test('v3.0.1 KiriKiri F8 CG unlock fix: 100% pure TJS2 semantics (no closures, capitalized typeof, void dicts, VK_F8 polling) & XP3 afterinit.tjs preservation', async () => {
  const vm = await import('node:vm');
  const { scanKiriKiriCgFlagsFromScripts, buildKiriKiriTcFontOverrideTjs } = await import('./localeFixer');
  const { writeXp3Archive, inspectXp3Archive, extractXp3EntryBytes } = await import('./xp3Archive');

  // 1. Verify scanner extracts sub-dictionary sf.cg["ev01a"], KAG3 *label trail_*, and dynamic macro prefix + asset basenames
  const scanned = scanKiriKiriCgFlagsFromScripts(
    [
      {
        name: 'data/system/macro.ks',
        content: '[macro name="show_cg"][eval exp="sf[\'cg_\' + mp.storage] = 1"][eval exp="sf.cg_dic[mp.storage] = 1"][endmacro]',
      },
      {
        name: 'data/system/cgmode.ks',
        content: [
          '[if exp="sf.cg[\'ev01a\'] == 1"][cg_thumb storage="ev02b" flag="sf.custom_gallery_open"][endif]',
          '[if exp="sf.trail_h01_scene_a"][jump storage="h01.ks" target="*scene_a"][endif]',
        ].join('\n'),
      },
      {
        name: 'data/scenario/h01.ks',
        content: '*scene_a\nあぁっ……！[p]\n*scene_b\nだめぇ……！[p]\n',
      },
      {
        name: 'data/system/title.ks',
        content: [
          '[if exp="sf.sys_voice_ti == 1"][call storage="sys_voice_ti.ks"][endif]',
          '[if exp="sf.title_voice == 1"][playse storage="&sf.ev_custom_se"][endif]',
          '[eval exp="sf.clear_voice = 0"][eval exp="sf.cg_page = 0"][eval exp="sf.cg_label = \'pg1\'"]',
        ].join('\n'),
      },
      {
        name: 'data/system/sys_voice_ti.ks',
        content: '*ti_voice\n[playse storage="&sf.ti_voice_file"]\n[return]\n',
      },
    ],
    1800,
    ['evimage/ev03c.png', 'bgimage/room01.png'],
  );

  const byKey = new Map(scanned.map((f) => [f.key, f]));
  assert.ok(byKey.get('cg')?.subKeys?.includes('ev01a'), 'Must detect sub-dictionary sf.cg["ev01a"]');
  assert.ok(byKey.has('custom_gallery_open'), 'Must detect gallery macro flag="sf.custom_gallery_open"');
  assert.ok(byKey.has('cg_ev02b'), 'Must materialize dynamic macro prefix sf["cg_" + storage] for gallery storage="ev02b"');
  assert.ok(byKey.has('cg_ev03c'), 'Must materialize dynamic macro prefix for XP3 evimage/ev03c.png');
  assert.ok(byKey.get('cg_dic')?.subKeys?.includes('ev03c'), 'Must materialize dynamic sub-dictionary sf.cg_dic["ev03c"]');
  assert.ok(byKey.has('trail_h01_scene_a'), 'Must extract KAG3 *label trail flag trail_h01_scene_a');
  assert.ok(byKey.has('trail_h01_scene_b'), 'Must extract KAG3 *label trail flag trail_h01_scene_b');
  // Audio/voice/title/page/string/media sf keys (e.g. Lilith sys_voice_ti.ks) MUST be strictly excluded!
  for (const forbidden of [
    'sys_voice_ti',
    'title_voice',
    'clear_voice',
    'ev_custom_se',
    'ti_voice_file',
    'cg_page',
    'cg_label',
    'trail_sys_voice_ti_ti_voice',
  ]) {
    assert.equal(byKey.has(forbidden), false, `Forbidden voice/title/media sf key "${forbidden}" must never be scanned as a CG flag`);
  }

  // 2. Strict TJS2 language audit on generated Override.tjs
  const overrideTjs = buildKiriKiriTcFontOverrideTjs({
    autoPathMounts: ['patch.xp3>'],
    enableCgUnlock: true,
    cgFlags: scanned,
  });

  // Forbidden JS-isms that broke TJS2 in v3.0.0:
  assert.equal(
    /typeof\s+[^;=\r\n]+?[!=]==?\s*"string"/.test(overrideTjs),
    false,
    'TJS2 typeof never returns lowercase "string" (must be capitalized "String")',
  );
  assert.equal(
    /instanceof\s+(?:Array|Dictionary)\b/.test(overrideTjs),
    false,
    'TJS2 instanceof requires a quoted class name string ("Array" / "Dictionary")',
  );
  assert.equal(
    /\bvar\s+__ft_/.test(overrideTjs),
    false,
    'TJS2 lacks lexical closures over local var — all __ft_* symbols must live on global.__ft_*',
  );
  assert.ok(overrideTjs.includes('System.getKeyState(0x77)'), 'Must poll native Win32 VK_F8 via System.getKeyState(0x77)');

  // 3. Execute generated Override.tjs inside an authentic TJS2-semantics simulator:
  //    - Missing Dictionary (%[]) keys return TJS_VOID (where tjsTypeof(TJS_VOID) === "void", NEVER "undefined"!)
  //    - tjsTypeof("abc") === "String", tjsTypeof(1) === "Integer", tjsTypeof(obj) === "Object"
  //    - Override.tjs runs BEFORE global.kag exists, then 500 idle ticks pass BEFORE global.kag is constructed!
  const TJS_VOID = Symbol('TJS_VOID');
  const createTjsArray = (init: unknown[] = []): unknown[] => {
    return new Proxy(init, {
      get(target, prop, receiver) {
        if (prop === 'count') return target.length;
        if (prop === '__tjsClass') return 'Array';
        if (prop === 'assign') {
          return (src: Record<string | symbol, unknown>) => {
            target.length = 0;
            for (const k of Object.keys(src)) {
              if (src[k] !== TJS_VOID) {
                target.push(k, src[k]);
              }
            }
          };
        }
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          const idx = Number(prop);
          return idx < target.length && target[idx] !== undefined ? target[idx] : TJS_VOID;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  };
  const createTjsDict = (seed: Record<string, unknown> = {}): Record<string, unknown> => {
    const store: Record<string, unknown> = { ...seed };
    return new Proxy(store, {
      get(target, prop) {
        if (prop === '__tjsClass') return 'Dictionary';
        if (typeof prop === 'symbol') return Reflect.get(target, prop);
        return Object.prototype.hasOwnProperty.call(target, prop) ? target[prop] : TJS_VOID;
      },
      set(target, prop, value) {
        if (typeof prop === 'string') {
          if (value === TJS_VOID) delete target[prop];
          else target[prop] = value;
        }
        return true;
      },
      deleteProperty(target, prop) {
        if (typeof prop === 'string') delete target[prop];
        return true;
      },
    });
  };

  // Transpile TJS2 constructs to JS backed by strict TJS2 runtime helpers
  const transpileTjsToSimJs = (tjs: string): string => {
    return tjs
      .replace(/%\[\s*\]/g, '__createTjsDict()')
      .replace(/\}\s*incontextof\s+([A-Za-z0-9_.]+)/g, '}.bind($1)')
      .replace(/\binvalidate\s+([A-Za-z0-9_.]+)\s*;/g, '($1 = __TJS_VOID);')
      .replace(/\b([A-Za-z0-9_.\[\]]+)\s+instanceof\s+"(Array|Dictionary)"/g, '__tjsInstanceof($1, "$2")')
      .replace(/\btypeof\s+([A-Za-z0-9_.]+(?:\[[A-Za-z0-9_.]+\])*)/g, '__tjsTypeof(() => $1, "$1")')
      .replace(/\bvoid\b/g, '__TJS_VOID');
  };

  let simTickMs = 1000;
  let simF8Pressed = false;
  let continuousHandlers: Array<() => void> = [];
  let savedSysVarsCount = 0;

  const globalObj: Record<string, unknown> = {};
  const tjsSandbox: Record<string, unknown> = {
    __TJS_VOID: TJS_VOID,
    __createTjsDict: createTjsDict,
    __tjsInstanceof: (val: unknown, cls: string) =>
      Boolean(
        val &&
          val !== TJS_VOID &&
          typeof val === 'object' &&
          ((val as { __tjsClass?: string }).__tjsClass === cls || (cls === 'Array' && Array.isArray(val))),
      ),
    __tjsTypeof: (getter: () => unknown, expr: string) => {
      try {
        const v = getter();
        if (v === undefined) return /\./.test(expr) && !/\[/.test(expr) ? 'undefined' : 'void';
        if (v === TJS_VOID) return 'void';
        if (v === null) return 'Object';
        if (typeof v === 'string') return 'String';
        if (typeof v === 'number' || typeof v === 'boolean') return Number.isInteger(Number(v)) ? 'Integer' : 'Real';
        return 'Object';
      } catch {
        return 'undefined';
      }
    },
    global: globalObj,
    VK_F8: 0x77,
    Storages: {
      isExistentStorage: () => true,
      addAutoPath: () => {},
    },
    Window: {
      mainWindow: null as unknown,
    },
    Layer: function (this: Record<string, unknown>) {
      this.font = { face: '', height: 16, bold: false, getTextWidth: (s: string) => s.length * 14 };
      this.setImageSize = () => {};
      this.setSizeToImageSize = () => {};
      this.setPos = () => {};
      this.fillRect = () => {};
      this.drawText = () => {};
    },
    System: {
      exePath: 'C:/Games/KrTest/',
      getTickCount: () => simTickMs,
      getKeyState: (vk: number) => (vk === 0x77 ? simF8Pressed : false),
      addContinuousHandler: (fn: () => void) => {
        continuousHandlers.push(fn);
      },
      removeContinuousHandler: (fn: () => void) => {
        continuousHandlers = continuousHandlers.filter((h) => h !== fn);
      },
    },
  };
  // Wrap Array literals inside transpiled code with TJS2 `.count` / `.assign` support on Array.prototype inside VM
  vm.runInNewContext(
    `
    Object.defineProperty(Array.prototype, "count", {
      get: function() { return this.length; },
      configurable: true
    });
    Array.prototype.assign = function(dic) {
      this.length = 0;
      if (!dic) return;
      var keys = Object.keys(dic);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (dic[k] !== __TJS_VOID) this.push(k, dic[k]);
      }
    };
    `,
    tjsSandbox,
  );

  const simJs = transpileTjsToSimJs(overrideTjs);
  // Step A: Execute Override.tjs BEFORE global.kag exists (exact KiriKiri Initialize.tjs startup order!)
  vm.runInNewContext(simJs, tjsSandbox);
  assert.equal(continuousHandlers.length, 1, 'Continuous handler must register during early Override.tjs');

  // Step B: Simulate 500 Win32 idle ticks (in v3.0.0, 120 ticks killed the handler before KAGWindow existed!)
  for (let t = 0; t < 500; t++) {
    simTickMs += 2; // 1.0 second elapsed across 500 idle ticks
    for (const h of [...continuousHandlers]) h();
  }
  assert.equal(continuousHandlers.length, 1, 'Continuous handler MUST stay alive across 500+ idle ticks');

  // Step C: Now KAGWindow finishes initializing with existing user settings & partial progress
  const sflags = createTjsDict({
    bgmvol: 75,
    clear_voice: 0,
    sys_voice_ti: 0,
    cg_existing_seen: 1,
    cg_dynamic_unseen: 0,
    cg: createTjsDict({ ev00_prologue: 1, ev99_encrypted: 0 }),
  });
  const msgLayer = { userFace: 'MS Gothic', defaultFace: 'MS Gothic', font: { face: 'MS Gothic' } };
  const playedSeFiles: string[] = [];
  const tagHandlers = createTjsDict({
    playse: (elm: { storage?: unknown }) => {
      if (!elm || typeof elm.storage !== 'string' || elm.storage === '') {
        throw new Error('"" は対応していないメディアタイプです');
      }
      playedSeFiles.push(elm.storage);
      return 0;
    },
  });
  const fakeKag = {
    caption: '淫獄の館',
    focused: true,
    sflags,
    tagHandlers,
    chDefaultFace: 'MS Gothic',
    defaultFace: 'MS Gothic',
    fore: { messages: createTjsArray([msgLayer]) },
    back: { messages: createTjsArray([]) },
    primaryLayer: { width: 1280, height: 720 },
    onKeyDown: (_k: number, _s: number) => {},
    saveSystemVariables: () => {
      savedSysVarsCount++;
    },
  };
  globalObj.kag = fakeKag;
  globalObj.sf = sflags;
  (tjsSandbox.Window as { mainWindow: unknown }).mainWindow = fakeKag;

  // Run one tick -> fonts apply & onKeyDown + playse guard bind
  simTickMs += 16;
  for (const h of [...continuousHandlers]) h();
  assert.equal(msgLayer.font.face, 'Microsoft JhengHei', 'Deferred TC font must apply once global.kag appears');

  // Step D: User presses F8 (rising edge on System.getKeyState(0x77))
  simTickMs += 400;
  simF8Pressed = true;
  for (const h of [...continuousHandlers]) h();
  simF8Pressed = false;
  for (const h of [...continuousHandlers]) h();

  assert.equal(sflags.__ft_cg_unlocked, 1, 'F8 press must unlock CG flags in pure TJS2');
  assert.equal(sflags.trail_h01_scene_a, 1, 'KAG3 *label trail flag must be unlocked');
  assert.equal(sflags.cg_ev02b, 1, 'Gallery macro prefix flag must be unlocked');
  assert.equal(sflags.cg_ev03c, 1, 'XP3 evimage dynamic prefix flag must be unlocked');
  assert.equal(sflags.cg_dynamic_unseen, 1, 'Runtime dynamic 0-valued CG key must be unlocked');
  assert.equal((sflags.cg as Record<string, unknown>).ev01a, 1, 'Statically scanned sub-dictionary key sf.cg["ev01a"] must be unlocked');
  assert.equal((sflags.cg as Record<string, unknown>).ev99_encrypted, 1, 'Runtime dynamic sub-dictionary key sf.cg["ev99_encrypted"] must be unlocked');
  assert.equal((sflags.cg as Record<string, unknown>).ev00_prologue, 1, 'Pre-existing seen sub-dictionary key must remain intact');
  assert.equal(sflags.bgmvol, 75, 'Audio volume sf.bgmvol MUST NEVER be modified');
  assert.equal(sflags.clear_voice, 0, 'Voice selector sf.clear_voice MUST NEVER be modified at runtime');
  assert.equal(sflags.sys_voice_ti, 0, 'Title voice selector sf.sys_voice_ti MUST NEVER be modified at runtime');
  // Reproduces Lilith sys_voice_ti.ks:45 `[playse storage=""]` -> must return 0 cleanly, while normal SE still plays!
  assert.doesNotThrow(() => {
    assert.equal((tagHandlers.playse as (e: { storage: string }) => number)({ storage: '' }), 0);
    assert.equal((tagHandlers.playse as (e: { storage: string }) => number)({ storage: 'sv01.ogg' }), 0);
  });
  assert.deepEqual(playedSeFiles, ['sv01.ogg']);
  assert.ok(fakeKag.caption.includes('全CG/場景/動畫已開啟'), 'Window caption must reflect unlocked state');
  assert.ok(globalObj.__ft_toastLayer !== TJS_VOID, 'On-screen KiriKiri Layer toast banner must appear');
  assert.equal(savedSysVarsCount, 1);

  // Step E: User presses F8 a second time -> exact restore of original sf state!
  simTickMs += 500;
  simF8Pressed = true;
  for (const h of [...continuousHandlers]) h();
  simF8Pressed = false;
  for (const h of [...continuousHandlers]) h();

  assert.equal(sflags.__ft_cg_unlocked, TJS_VOID, 'Second F8 press must clear __ft_cg_unlocked');
  assert.equal(sflags.trail_h01_scene_a, TJS_VOID, 'Newly injected keys must be deleted on restore');
  assert.equal(sflags.cg_dynamic_unseen, 0, 'Pre-existing 0-valued key must restore back to 0');
  assert.equal(sflags.cg_existing_seen, 1, 'Pre-existing 1-valued key must remain 1');
  assert.equal((sflags.cg as Record<string, unknown>).ev00_prologue, 1, 'Pre-existing sub-dictionary entry must restore to 1');
  assert.equal((sflags.cg as Record<string, unknown>).ev01a, TJS_VOID, 'Injected sub-dictionary entry must be removed on restore');
  assert.equal((sflags.cg as Record<string, unknown>).ev99_encrypted, 0, 'Modified sub-dictionary entry must restore to 0');
  assert.equal(sflags.bgmvol, 75);
  assert.equal(fakeKag.caption, '淫獄の館', 'Window caption must restore to original game title');
  assert.equal(savedSysVarsCount, 2);

  // 4. Verify XP3 pre-existing afterinit.tjs preservation (never clobbers game's own afterinit.tjs inside data.xp3!)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-v301-xp3-'));
  try {
    const krXp3Dir = path.join(tmpRoot, 'KrXp3Preserve');
    fs.mkdirSync(krXp3Dir, { recursive: true });
    fs.writeFileSync(path.join(krXp3Dir, 'Game.exe'), 'MZ', 'utf8');
    const origAfterInit = 'global.customGameGalleryInit = 1;\r\n';
    const dataXp3Path = path.join(krXp3Dir, 'data.xp3');
    writeXp3Archive(dataXp3Path, [
      { name: 'afterinit.tjs', data: Buffer.from(origAfterInit, 'utf8'), compress: true },
      { name: 'scenario/first.ks', data: Buffer.from('*start\n[eval exp="sf.cg_xp3_01 = 1"]\nテスト台詞[p]\n', 'utf8'), compress: true },
    ]);
    const origXp3Bytes = fs.readFileSync(dataXp3Path);

    // Also test patching with EMPTY translation map `{}` (QoL / CG-unlock-only mode!)
    const stats = patchAdvGame(krXp3Dir, {}, { enableCgUnlock: true });
    assert.equal(stats.cg_unlock_enabled, true);
    assert.ok((stats.cg_flags_detected || 0) >= 1);

    // Loose afterinit.tjs MUST contain BOTH the game's original XP3 afterinit.tjs code AND FapTool's pure-TJS2 hook!
    const looseAfterInitText = decodeScriptBuffer(fs.readFileSync(path.join(krXp3Dir, 'afterinit.tjs'))).text;
    assert.ok(
      looseAfterInitText.includes('global.customGameGalleryInit = 1;'),
      'Loose afterinit.tjs must preserve pre-existing data.xp3 afterinit.tjs code so it is never shadowed!',
    );
    assert.ok(looseAfterInitText.includes('__ft_toggleKiriKiriCgUnlock'));

    // Inspect patched data.xp3 afterinit.tjs entry as well
    const parsedPatched = inspectXp3Archive(dataXp3Path);
    const afterEntry = parsedPatched.entries.find((e) => e.name.toLowerCase() === 'afterinit.tjs');
    assert.ok(afterEntry);
    const xp3AfterText = decodeScriptBuffer(extractXp3EntryBytes(dataXp3Path, afterEntry!)!).text;
    assert.ok(xp3AfterText.includes('global.customGameGalleryInit = 1;'));
    assert.ok(xp3AfterText.includes('__ft_toggleKiriKiriCgUnlock'));

    // Restore must return data.xp3 byte-for-byte to original and remove created loose hook files
    restoreAdvGame(krXp3Dir);
    assert.equal(Buffer.compare(fs.readFileSync(dataXp3Path), origXp3Bytes), 0);
    assert.equal(fs.existsSync(path.join(krXp3Dir, 'afterinit.tjs')), false);
    assert.equal(fs.existsSync(path.join(krXp3Dir, 'Override.tjs')), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('RPG Maker MV/MZ anti-unofficial-translation watermark neutralizer: source sanitizer + multi-layer runtime sandwich hooks', async () => {
  const {
    stripAntiTranslationWatermark,
    sanitizeAntiTranslationPluginSource,
  } = await import('./antiWatermark');
  const { renderSaveSyncBridgeJs } = await import('./saveSync');
  const { renderMenuHookPluginJs } = await import('./menuHookPlugin');

  // 1. Pure text stripper checks (exact, prefixed, color-escaped, truncated, suffix, and zero false positives)
  assert.equal(stripAntiTranslationWatermark('【非公式翻訳 / Unofficial Translation】'), '');
  assert.equal(stripAntiTranslationWatermark('【非公式翻訳 / Unofficial Translation】\n從頭開始'), '從頭開始');
  assert.equal(
    stripAntiTranslationWatermark('\\C[18]【非公式翻訳/ Unofficial Translation】\\C[0]\nつづきから'),
    'つづきから',
  );
  assert.equal(stripAntiTranslationWatermark('【非公式翻訳 / '), '');
  assert.equal(stripAntiTranslationWatermark('v1.0.0 【非公式翻訳 / Unofficial Translation】'), 'v1.0.0');
  assert.equal(stripAntiTranslationWatermark('【非官方翻譯 / Unofficial Translation】\nラストダイブ'), 'ラストダイブ');
  // Normal text must remain 100% untouched
  assert.equal(stripAntiTranslationWatermark('ミラと遊蕩の主'), 'ミラと遊蕩の主');
  assert.equal(stripAntiTranslationWatermark('從頭開始'), '從頭開始');
  assert.equal(stripAntiTranslationWatermark('公式ガイドブック'), '公式ガイドブック');

  // 2. In-memory JS plugin source sanitizer (all 5 obfuscation patterns used by SceneCustomMenuEx.js & similar plugins)
  const wm = '【非公式翻訳 / Unofficial Translation】';
  const charCodes = Array.from(wm).map((ch) => ch.charCodeAt(0));
  const b64Wm = Buffer.from(wm, 'utf8').toString('base64');
  const obfuscatedPlugin = `
    function getWmLiteral() { return "【非公式翻訳 / Unofficial Translation】\\n"; }
    function getWmUnicode() { return "\\u3010\\u975e\\u516c\\u5f0f\\u7ffb\\u8a33 / Unofficial Translation\\u3011"; }
    function getWmFromCharCode() { return String.fromCharCode(${charCodes.join(',')}); }
    function getWmFromArray() { return [${charCodes.join(',')}].map(function(c){ return String.fromCharCode(c); }).join(""); }
    function getWmAtob() { return atob("${b64Wm}"); }
    function getNormalMenu() { return "つづきから"; }
    globalThis.__sanitizedResults = [
      getWmLiteral(), getWmUnicode(), getWmFromCharCode(), getWmFromArray(), getWmAtob(), getNormalMenu()
    ];
  `;
  const sanitized = sanitizeAntiTranslationPluginSource(obfuscatedPlugin);
  assert.ok(sanitized.neutralized >= 5, `Expected >= 5 neutralized watermark builders, got ${sanitized.neutralized}`);
  const sanCtx = vm.createContext({
    atob: (s: string) => Buffer.from(s, 'base64').toString('utf8'),
    globalThis: {} as Record<string, unknown>,
  });
  sanCtx.globalThis = sanCtx;
  vm.runInContext(sanitized.code, sanCtx);
  assert.deepEqual(Array.from(sanCtx.__sanitizedResults as string[]), ['', '', '', '', '', 'つづきから']);

  // 3. Full runtime sandwich simulation:
  //    __r18_save_sync.js -> rmmz_core.js -> rmmz_windows.js -> SceneCustomMenuEx (injects dynamically obfuscated watermark!)
  //    -> FapTool_MenuTranslate.js -> verify ZERO watermark leaks & menu items STILL translate!
  const loadListeners: Array<(ev: { target: { tagName: string; getAttribute: () => string; src: string } }) => void> = [];
  const drawnCanvasTexts: string[] = [];
  const drawnBitmapTexts: string[] = [];
  const addedCommands: Array<{ name: string; symbol: string }> = [];
  const pixiRenderedTexts: string[] = [];

  class FakeCanvas2D {
    fillText(text: string) {
      drawnCanvasTexts.push(text);
    }
    strokeText(text: string) {
      drawnCanvasTexts.push(text);
    }
    measureText(text: string) {
      return { width: text.length * 10 };
    }
  }

  const winObj: Record<string, unknown> = {
    CanvasRenderingContext2D: FakeCanvas2D,
    document: {
      title: '【非公式翻訳】 ミラと遊蕩の主',
      addEventListener(type: string, fn: (ev: { target: { tagName: string; getAttribute: () => string; src: string } }) => void) {
        if (type === 'load') loadListeners.push(fn);
      },
      removeEventListener() {},
      getElementsByTagName: () => [],
    },
    addEventListener() {},
    removeEventListener() {},
    location: { origin: 'http://127.0.0.1:3000', href: 'http://127.0.0.1:3000/game/test/index.html', pathname: '/game/test/index.html' },
    setInterval: () => ({ unref() {} }),
    clearInterval() {},
    setTimeout: () => 0,
    clearTimeout() {},
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
    console,
  };
  winObj.window = winObj;
  winObj.self = winObj;
  winObj.globalThis = winObj;

  const rtCtx = vm.createContext(winObj);
  const fireScript = (src: string) => {
    for (const fn of [...loadListeners]) {
      fn({ target: { tagName: 'SCRIPT', getAttribute: () => src, src } });
    }
  };

  // Load __r18_save_sync.js first
  vm.runInContext(renderSaveSyncBridgeJs('test-wm', 'MZ', 'inst-wm'), rtCtx);

  // Load rmmz_core.js (Bitmap + PIXI.Text)
  vm.runInContext(
    `
    class Bitmap {
      drawText(text) { globalThis.__drawnBitmapTexts.push(text); }
      measureTextWidth(text) { return String(text).length * 10; }
    }
    var PIXI = {
      Text: function(t) { this._text = t; }
    };
    PIXI.Text.prototype.updateText = function() { globalThis.__pixiRenderedTexts.push(this._text); };
    window.Bitmap = Bitmap;
    window.PIXI = PIXI;
    `,
    Object.assign(rtCtx, { __drawnBitmapTexts: drawnBitmapTexts, __pixiRenderedTexts: pixiRenderedTexts }),
  );
  fireScript('js/rmmz_core.js');

  // Load rmmz_windows.js (Window_Base + Window_Command)
  vm.runInContext(
    `
    class Window_Base {
      convertEscapeCharacters(text) { return String(text); }
      createTextState(text) { return { text: text, outputWidth: String(text).length * 12 }; }
      drawText(text) { globalThis.__drawnBitmapTexts.push(text); }
      drawTextEx(text) { var st = this.createTextState(this.convertEscapeCharacters(text)); globalThis.__drawnBitmapTexts.push(st.text); return st.outputWidth; }
      textSizeEx(text) { var st = this.createTextState(this.convertEscapeCharacters(text)); return { width: st.outputWidth, height: st.text.split("\\n").length * 36 }; }
    }
    class Window_Command extends Window_Base {
      addCommand(name, symbol) { globalThis.__addedCommands.push({ name: name, symbol: symbol }); }
    }
    window.Window_Base = Window_Base;
    window.Window_Command = Window_Command;
    `,
    Object.assign(rtCtx, { __addedCommands: addedCommands }),
  );
  fireScript('js/rmmz_windows.js');

  // Simulate an obfuscated plugin (SceneCustomMenuEx.js) that dynamically concatenates watermark inside drawTextEx!
  vm.runInContext(
    `
    (function() {
      var _origDrawTextEx = Window_Base.prototype.drawTextEx;
      Window_Base.prototype.drawTextEx = function(text, x, y, width) {
        var prefix = "【" + "非公式" + "翻訳 / Unofficial Translation】\\n";
        return _origDrawTextEx.call(this, prefix + text, x, y, width);
      };
    })();
    `,
    rtCtx,
  );
  fireScript('js/plugins/SceneCustomMenuEx.js');

  // Load FapTool_MenuTranslate.js at end of plugins
  const menuJs = renderMenuHookPluginJs({
    つづきから: '繼續遊戲',
    ラストダイブ: '最後深潛',
    シーン回想: '場景回想',
  });
  vm.runInContext(menuJs, rtCtx);
  fireScript('js/plugins/FapTool_MenuTranslate.js');

  // Exercise all attack vectors!
  vm.runInContext(
    `
    globalThis.__fromCharCodeWm = String.fromCharCode(${charCodes.join(',')});
    globalThis.__fromCharCodeOk = String.fromCharCode(65, 66, 67);
    var cmd = new Window_Command();
    cmd.addCommand("【非公式翻訳 / Unofficial Translation】\\nつづきから", "continue");
    globalThis.__drawTextExWidth = cmd.drawTextEx("【非公式翻訳 / Unofficial Translation】\\nラストダイブ", 0, 0, 200);
    globalThis.__drawTextExWmOnlyWidth = cmd.drawTextEx("【非公式翻訳 / Unofficial Translation】", 0, 0, 200);
    var bm = new Bitmap();
    bm.drawText("【非公式翻訳 / Unofficial Translation】");
    bm.drawText("【非公式翻訳 / Unofficial Translation】 シーン回想");
    var c2d = new CanvasRenderingContext2D();
    c2d.fillText("【非公式翻訳 / Unofficial Translation】");
    c2d.fillText("【非公式翻訳 / Unofficial Translation】\\n從頭開始");
    var pt = new PIXI.Text("【非公式翻訳 / Unofficial Translation】");
    pt.updateText();
    `,
    rtCtx,
  );

  assert.equal(rtCtx.__fromCharCodeWm, '', 'String.fromCharCode watermark builder must return empty string');
  assert.equal(rtCtx.__fromCharCodeOk, 'ABC', 'Normal String.fromCharCode must remain intact');
  assert.deepEqual(
    addedCommands.map((c) => ({ name: c.name, symbol: c.symbol })),
    [{ name: '繼續遊戲', symbol: 'continue' }],
    'Window_Command.addCommand must strip watermark BEFORE dictionary lookup and preserve symbol',
  );
  assert.equal(typeof rtCtx.__drawTextExWidth, 'number');
  assert.ok((rtCtx.__drawTextExWidth as number) > 0, 'drawTextEx must return positive width for translated text');
  assert.equal(rtCtx.__drawTextExWmOnlyWidth, 0, 'drawTextEx on watermark-only text must return numeric 0 (never NaN)');
  assert.ok(
    drawnBitmapTexts.every((t) => !t.includes('非公式翻訳') && !t.includes('Unofficial Translation')),
    `No watermark may reach Bitmap/Window drawing: ${JSON.stringify(drawnBitmapTexts)}`,
  );
  assert.ok(drawnBitmapTexts.includes('最後深潛'), 'SceneCustomMenuEx dynamic inner injection must be stripped while translation succeeds');
  assert.ok(drawnBitmapTexts.includes('場景回想'), 'Bitmap.drawText must strip watermark and translate menu label');
  assert.deepEqual(drawnCanvasTexts, ['從頭開始'], 'Canvas2D.fillText must skip watermark-only draw and strip prefix');
  assert.deepEqual(pixiRenderedTexts, [''], 'PIXI.Text overlay watermark must be cleared to empty string');
  assert.equal((winObj.document as { title: string }).title, 'ミラと遊蕩の主', 'document.title watermark must be stripped');
});

test('KiriKiri F8 unlock covers scene replays (場景回想) and animation/movie replays (動畫回想) while protecting voice/config keys', async () => {
  const { scanKiriKiriCgFlagsFromScripts, buildKiriKiriTcFontOverrideTjs } = await import('./localeFixer');
  const { CURRENT_ADV_PATCH_VERSION } = await import('./advParser');

  assert.ok(CURRENT_ADV_PATCH_VERSION >= 5, 'CURRENT_ADV_PATCH_VERSION must be bumped to >= 5 for auto-upgrade');

  // Build >= 45 dummy CG flags so we also verify scene trails still emit when flagMap.size >= 40!
  const manyCgLines = Array.from({ length: 45 }, (_, i) => `[eval exp="sf.cg_${String(i + 1).padStart(2, '0')} = 1"]`).join('\n');

  const scanned = scanKiriKiriCgFlagsFromScripts(
    [
      {
        name: 'scenario/cg_gallery.ks',
        content: `${manyCgLines}\n[if exp="sf.scene_bits & (1 << 0)"][endif]\n[if exp="sf.scene_bits & (1 << 3)"][endif]\n`,
      },
      {
        name: 'scenario/kaisou.ks',
        content: `
          [if exp="sf.scene_01 == 1"][button storage="h01.ks" target="*scene_a"][endif]
          [if exp="sf.kaisou[2] >= 1"][endif]
          [if exp="sf.hscene['s01'] == 1"][endif]
          [if exp="sf.sc01 == 1 && sf.hs02 == 1"][endif]
        `,
      },
      {
        name: 'scenario/movie_mode.ks',
        content: `
          [if exp="sf.movie_01 == 1"][playvideo storage="mv01.mpg"][endif]
          [if exp="sf.movie['op01'] == 1"][endif]
          [if exp="sf.anime_01 == 1"][endif]
          [if exp="sf.anime[1] == 1"][endif]
          [if exp="sf.hanime_02 == 1 && sf.motion_01 == 1 && sf.video_01 == 1"][endif]
          [eval exp="sf.movie_vol = 80"]
          [eval exp="sf.movie_skip = 0"]
          [eval exp="sf.movie_storage = 'op01.mpg'"]
        `,
      },
      {
        name: 'scenario/sys_voice_ti.ks',
        content: `
          [if exp="sf.sys_voice_ti == 0"][eval exp="f.ti = 'sv01.ogg'"][endif]
          [playse storage="&f.ti"]
        `,
      },
    ],
    1800,
    ['movie/mv02.mpg', 'anime/anm01.asd', 'evimage/ev09.png'],
  );

  const byKey = new Map(scanned.map((s) => [s.key, s]));
  // Scene replay checks
  assert.ok(byKey.has('scene_01'), 'Must scan scene_01');
  assert.equal(byKey.get('kaisou')?.isArray, true);
  assert.equal(byKey.get('kaisou')?.arrayLen, 3);
  assert.ok(byKey.get('hscene')?.subKeys?.includes('s01'), 'Must scan hscene["s01"] sub-dictionary');
  assert.ok(byKey.has('sc01') && byKey.has('hs02'), 'Must scan short scene/h-scene flags sc01 & hs02');
  assert.equal(byKey.get('scene_bits')?.value, 9, 'Must bitwise-OR scene_bits masks (1<<0 | 1<<3 = 9)');
  assert.ok(byKey.has('trail_h01_scene_a'), 'Must capture replay jump trail_h01_scene_a even when >= 40 CG flags exist');
  // Animation / Movie replay checks
  assert.ok(byKey.has('movie_01'), 'Must scan movie_01');
  assert.ok(byKey.get('movie')?.subKeys?.includes('op01'), 'Must scan movie["op01"] sub-dictionary');
  assert.ok(byKey.has('anime_01'), 'Must scan anime_01');
  assert.equal(byKey.get('anime')?.isArray, true);
  assert.equal(byKey.get('anime')?.arrayLen, 2);
  assert.ok(byKey.has('hanime_02') && byKey.has('motion_01') && byKey.has('video_01'), 'Must scan hanime/motion/video replay flags');
  assert.ok(byKey.has('mv02') && byKey.has('anm01'), 'Must scan .mpg/.asd animation/movie asset basenames');
  // Safety exclusions MUST hold!
  assert.equal(byKey.has('movie_vol'), false, 'movie_vol config MUST be excluded');
  assert.equal(byKey.has('movie_skip'), false, 'movie_skip config MUST be excluded');
  assert.equal(byKey.has('movie_storage'), false, 'movie_storage string path MUST be excluded');
  assert.equal(byKey.has('sys_voice_ti'), false, 'sys_voice_ti MUST remain excluded');

  // Verify Override.tjs runtime includes playvideo guard & expanded anime/movie/kaisou runtime tables
  const tjs = buildKiriKiriTcFontOverrideTjs({ enableCgUnlock: true, cgFlags: scanned });
  assert.ok(tjs.includes('"kaisouList"'));
  assert.ok(tjs.includes('"movieList"'));
  assert.ok(tjs.includes('"animeList"'));
  assert.ok(tjs.includes('th.playvideo'));
  assert.ok(tjs.includes('已開啟全 CG／場景／動畫回想'));
});

test('RPG Maker MV/MZ anti-translation & external text games: CSV/TSV/TXT/custom JSON, TextScriptBase, SceneCustomMenuEx, MZ 101/357, and runtime convertEscapeCharactersEx translation', async () => {
  const { renderMenuHookPluginJs, buildMenuHookDictionary } = await import('./menuHookPlugin');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-rpgm-extra-docs-'));

  try {
    const dataDir = path.join(tmpRoot, 'data');
    const csvDir = path.join(dataDir, 'csv');
    const textDir = path.join(tmpRoot, 'text');
    const langDir = path.join(tmpRoot, 'lang');
    const jsDir = path.join(tmpRoot, 'js');
    const pluginsDir = path.join(jsDir, 'plugins');
    fs.mkdirSync(csvDir, { recursive: true });
    fs.mkdirSync(textDir, { recursive: true });
    fs.mkdirSync(langDir, { recursive: true });
    fs.mkdirSync(pluginsDir, { recursive: true });

    // Minimal MZ core marker & System.json
    fs.writeFileSync(path.join(jsDir, 'rmmz_core.js'), '// mz');
    fs.writeFileSync(
      path.join(dataDir, 'System.json'),
      JSON.stringify({
        gameTitle: '淫呪の迷宮～ミラと遊蕩の主～',
        currencyUnit: 'G',
        terms: { basic: [], commands: ['ニューゲーム'], params: [], messages: {} },
      }),
    );

    // Map001.json with MZ code 101 speakerName (params[4]), code 357 plugin command text args, and MV code 356 D_TEXT
    fs.writeFileSync(
      path.join(dataDir, 'Map001.json'),
      JSON.stringify({
        displayName: '始まりの迷宮',
        events: [
          null,
          {
            id: 1,
            pages: [
              {
                list: [
                  { code: 101, indent: 0, parameters: ['Mira', 0, 0, 2, 'ミラ'] },
                  { code: 401, indent: 0, parameters: ['ここはどこ……？'] },
                  {
                    code: 357,
                    indent: 0,
                    parameters: [
                      'DTextPicture',
                      'dText',
                      '文字列ピクチャ準備',
                      {
                        text: '迷宮ガイドを開く',
                        fileName: 'bg_dungeon.png',
                        switchId: '12',
                        nested: JSON.stringify({ helpText: '攻略のヒントを確認します。', se: { name: 'Cursor1', volume: 90, pitch: 100 } }),
                      },
                    ],
                  },
                  { code: 356, indent: 0, parameters: ['D_TEXT 特別な実績を解除した！ 24'] },
                ],
              },
            ],
          },
        ],
      }),
    );

    // Malformed Map002.json should NOT crash extractEntries!
    fs.writeFileSync(path.join(dataDir, 'Map002.json'), '{broken json');

    // 1. External CSV (UskCsvLoader style: header + ID col 0 + multi-line quoted dialogue + dangerous voice col)
    const origCsv =
      'id,text,voice\n' +
      'EV_001,"ミラの前に扉が現れた。\n奥から甘い匂いがする。",vo_mira_01.ogg\n' +
      'TERM_GUIDE,ラビリンスガイド,se_ok.ogg\n';
    fs.writeFileSync(path.join(csvDir, 'scenario.csv'), origCsv, 'utf8');

    // 2. External TXT scenario file + README.txt (must be ignored!)
    const origTxt = '// scenario header\n*label_start\n薄暗い回廊の奥で誰かが囁いている。\n';
    fs.writeFileSync(path.join(textDir, 'intro.txt'), origTxt, 'utf8');
    fs.writeFileSync(path.join(textDir, 'README.txt'), 'お読みください：これは説明書です。\n', 'utf8');

    // 3. Custom JSON files (both inside data/ and inside lang/ja.json flat key-value dict!)
    const origTermsJson = JSON.stringify(
      {
        TITLE_REPLAY: 'シーン回想',
        TITLE_CONTINUE: 'つづきから',
        se_confirm: { name: '決定音', volume: 90, pitch: 100, pan: 0 },
      },
      null,
      2,
    );
    fs.writeFileSync(path.join(dataDir, 'UskMiraTerms.json'), origTermsJson, 'utf8');
    const origLangJson = JSON.stringify(
      {
        UI_ACHIEVE: { title: '実績', desc: '獲得した実績の一覧です。', file: 'icon_star.png' },
      },
      null,
      2,
    );
    fs.writeFileSync(path.join(langDir, 'ja.json'), origLangJson, 'utf8');

    // 4. js/plugins.js with TextScriptBase multi-line textList (plus JS script entry that MUST be skipped!)
    //    and SceneCustomMenuEx pure-Kanji menu labels
    const pluginsJs =
      'var $plugins = ' +
      JSON.stringify([
        {
          name: 'TextScriptBase',
          status: true,
          description: '',
          parameters: {
            textList: JSON.stringify([
              JSON.stringify({ id: 'TX_INTRO', text: 'ようこそ、淫呪の迷宮へ。\n気をつけて進むのですよ。' }),
              JSON.stringify({ id: 'JS_CALC', text: 'const x = $gameVariables.value(1); return x > 0;' }),
            ]),
          },
        },
        {
          name: 'SceneCustomMenuEx',
          status: true,
          description: '',
          parameters: {
            MenuList: JSON.stringify([
              JSON.stringify({ name: '回想', help: '解放済みのイベントを見直します。', symbol: 'recollection' }),
            ]),
          },
        },
      ]) +
      ';\n';
    fs.writeFileSync(path.join(jsDir, 'plugins.js'), pluginsJs, 'utf8');

    // Extract entries (even with scanPluginsJs=false, TextScriptBase + extra docs MUST be extracted!)
    const entries = extractEntries(tmpRoot, true);
    const texts = new Set(entries.map((e) => e.text));

    // Verify all sources extracted
    assert.ok(texts.has('ミラ'), 'Must extract MZ code 101 speakerName');
    assert.ok(texts.has('迷宮ガイドを開く'), 'Must extract MZ code 357 plugin command text');
    assert.ok(texts.has('攻略のヒントを確認します。'), 'Must extract nested JSON text in MZ code 357');
    assert.ok(texts.has('特別な実績を解除した！'), 'Must extract MV code 356 D_TEXT');
    assert.ok(
      texts.has('ミラの前に扉が現れた。\n奥から甘い匂いがする。'),
      'Must extract multi-line RFC-4180 CSV cell',
    );
    assert.ok(texts.has('ラビリンスガイド'), 'Must extract CSV UI term');
    assert.ok(texts.has('薄暗い回廊の奥で誰かが囁いている。'), 'Must extract external .txt scenario line');
    assert.ok(texts.has('シーン回想') && texts.has('つづきから'), 'Must extract flat key-value data/UskMiraTerms.json');
    assert.ok(texts.has('実績') && texts.has('獲得した実績の一覧です。'), 'Must extract lang/ja.json pure-Kanji & desc');
    assert.ok(
      texts.has('ようこそ、淫呪の迷宮へ。\n気をつけて進むのですよ。'),
      'Must extract TextScriptBase multi-line textList entry',
    );
    assert.ok(texts.has('回想') && texts.has('解放済みのイベントを見直します。'), 'Must extract SceneCustomMenuEx pure-Kanji name & help');

    // Verify dangerous / non-text items strictly EXCLUDED
    assert.equal(texts.has('EV_001'), false, 'CSV column 0 lookup ID must NOT be extracted');
    assert.equal(texts.has('vo_mira_01.ogg'), false, 'CSV voice column must NOT be extracted');
    assert.equal(texts.has('bg_dungeon.png'), false, 'Plugin command filename must NOT be extracted');
    assert.equal(texts.has('決定音'), false, 'Audio descriptor (volume/pitch/pan) name must NOT be extracted');
    assert.equal(texts.has('お読みください：これは説明書です。'), false, 'README.txt must NOT be extracted');
    assert.equal(
      texts.has('const x = $gameVariables.value(1); return x > 0;'),
      false,
      'TextScriptBase JS expression must NOT be extracted',
    );

    // Patch all docs & verify write-back
    const translations: Record<string, string> = {
      ミラ: '米拉',
      迷宮ガイドを開く: '開啟迷宮指南',
      '攻略のヒントを確認します。': '確認攻略提示。',
      '特別な実績を解除した！': '解鎖了特別成就！',
      'ミラの前に扉が現れた。\n奥から甘い匂いがする。': '米拉面前出現了一扇門。\n深處飄來甜美的香氣。',
      ラビリンスガイド: '迷宮指南',
      '薄暗い回廊の奥で誰かが囁いている。': '幽暗迴廊的深處有人正在低語。',
      シーン回想: '場景回想',
      つづきから: '繼續遊戲',
      実績: '成就',
      '獲得した実績の一覧です。': '已獲得的成就一覽。',
      'ようこそ、淫呪の迷宮へ。\n気をつけて進むのですよ。': '歡迎來到淫咒迷宮。\n請小心前進喔。',
      回想: '回想室',
    };

    const pStats = patchGame(tmpRoot, translations, { createBackup: true, scanPluginsJs: true });
    assert.ok(pStats.files_modified >= 5, `Expected >= 5 modified files (Map + CSV + TXT + 2 JSONs), got ${pStats.files_modified}`);
    assert.ok(pStats.strings_replaced >= 10, `Expected >= 10 replaced strings, got ${pStats.strings_replaced}`);
    assert.equal(hasBackupDir(tmpRoot), true);

    // Verify CSV lookup ID & voice preserved while dialogue translated
    const patchedCsv = fs.readFileSync(path.join(csvDir, 'scenario.csv'), 'utf8');
    assert.ok(patchedCsv.includes('EV_001,"米拉面前出現了一扇門。\n深處飄來甜美的香氣。",vo_mira_01.ogg'));
    assert.ok(patchedCsv.includes('TERM_GUIDE,迷宮指南,se_ok.ogg'));
    // Verify TXT, custom JSON, and Map001 patched cleanly
    assert.ok(fs.readFileSync(path.join(textDir, 'intro.txt'), 'utf8').includes('幽暗迴廊的深處有人正在低語。'));
    const patchedTerms = JSON.parse(fs.readFileSync(path.join(dataDir, 'UskMiraTerms.json'), 'utf8'));
    assert.equal(patchedTerms.TITLE_REPLAY, '場景回想');
    assert.equal(patchedTerms.se_confirm.name, '決定音');
    const patchedMap1 = JSON.parse(fs.readFileSync(path.join(dataDir, 'Map001.json'), 'utf8'));
    assert.equal(patchedMap1.events[1].pages[0].list[0].parameters[4], '米拉');
    assert.equal(patchedMap1.events[1].pages[0].list[2].parameters[3].text, '開啟迷宮指南');
    assert.equal(patchedMap1.events[1].pages[0].list[3].parameters[0], 'D_TEXT 解鎖了特別成就！ 24');

    // Verify FapTool_MenuTranslate.js runtime translates multi-line TextScriptBase output from PluginManagerEx.convertEscapeCharactersEx!
    const dict = buildMenuHookDictionary(translations);
    assert.equal(
      dict['ようこそ、淫呪の迷宮へ。\n気をつけて進むのですよ。'],
      '歡迎來到淫咒迷宮。\n請小心前進喔。',
      'buildMenuHookDictionary must retain multi-line TextScriptBase entries',
    );
    const hookJs = renderMenuHookPluginJs(dict);
    const vmWin: Record<string, unknown> = {
      PluginManagerEx: {
        convertEscapeCharactersEx(text: string) {
          return text === '\\tx[TX_INTRO]' ? 'ようこそ、淫呪の迷宮へ。\n気をつけて進むのですよ。' : text;
        },
      },
      Window_Base: { prototype: { convertEscapeCharacters: (t: string) => t } },
    };
    vmWin.window = vmWin;
    const vmCtx = vm.createContext(vmWin);
    vm.runInContext(hookJs, vmCtx);
    const expanded = (vmCtx.PluginManagerEx as { convertEscapeCharactersEx: (s: string) => string }).convertEscapeCharactersEx(
      '\\tx[TX_INTRO]',
    );
    assert.equal(expanded, '歡迎來到淫咒迷宮。\n請小心前進喔。', 'Runtime convertEscapeCharactersEx must translate expanded TextScriptBase multi-line text');

    // Verify restoreDataDir restores ALL standard AND extra docs verbatim!
    assert.equal(restoreDataDir(tmpRoot), true);
    assert.equal(fs.readFileSync(path.join(csvDir, 'scenario.csv'), 'utf8'), origCsv);
    assert.equal(fs.readFileSync(path.join(textDir, 'intro.txt'), 'utf8'), origTxt);
    assert.equal(fs.readFileSync(path.join(dataDir, 'UskMiraTerms.json'), 'utf8'), origTermsJson);
    assert.equal(fs.readFileSync(path.join(langDir, 'ja.json'), 'utf8'), origLangJson);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('KiriKiri F8 scene & animation replay regression fix: sys_* gallery scripts, mode/sys/title flags, character-named flags, 2D arrays, bitmask ORing, and deep F8 restore in TJS2 VM', async () => {
  const { scanKiriKiriCgFlagsFromScripts, buildKiriKiriTcFontOverrideTjs } = await import('./localeFixer');
  const { CURRENT_ADV_PATCH_VERSION } = await import('./advParser');

  assert.ok(CURRENT_ADV_PATCH_VERSION >= 6, 'CURRENT_ADV_PATCH_VERSION must be >= 6');

  const scanned = scanKiriKiriCgFlagsFromScripts(
    [
      {
        // Black Lilith style sys_* gallery/replay/anime scripts (previously blocked by KIRIKIRI_DENIED_SYSTEM_FILE_RE!)
        name: 'scenario/sys_kaisou.ks',
        content: `
          [if exp="sf.kaisou_mode == 1"][endif]
          [if exp="sf.naomi_h1 == 1"][endif]
          [if exp="sf.lity_01 >= 1"][endif]
          [if exp="sf.scene_play_01 == 1"][endif]
          [if exp="sf.scene[0][1] == 1"][endif]
          [if exp="sf.scene[1][2] == 1"][endif]
          [if exp="sf.sys_clear == 1"][endif]
          [if exp="sf.scene_mask & 1"][endif]
          [if exp="sf.scene_mask & 2"][endif]
          [if exp="sf.scene_mask & 4"][endif]
          [eval exp="sf.screen_mode = 1"]
          [eval exp="sf.clear_voice = 0"]
        `,
      },
      {
        name: 'scenario/sys_anime.ks',
        content: `
          [if exp="sf.anime_mode == 1"][endif]
          [if exp="sf.maya_anm01 == 1"][endif]
          [if exp="sf.anime[0][2] == 1"][endif]
          [eval exp="sf.movie_vol = 75"]
          [eval exp="sf.movie_skip = 0"]
        `,
      },
      {
        name: 'scenario/sys_cg.ks',
        content: `
          [if exp="sf.sys_cg_01 == 1 && sf.title_clear == 1"][endif]
        `,
      },
      {
        // Audio/voice system script MUST still be completely excluded!
        name: 'scenario/sys_voice_ti.ks',
        content: `
          [if exp="sf.sys_voice_ti == 0"][eval exp="f.ti = 'sv01.ogg'"][endif]
          [playse storage="&f.ti"]
        `,
      },
    ],
    1800,
    [],
  );

  const byKey = new Map(scanned.map((s) => [s.key, s]));
  assert.ok(byKey.has('kaisou_mode'), 'sys_kaisou.ks sf.kaisou_mode MUST be scanned');
  assert.ok(byKey.has('anime_mode'), 'sys_anime.ks sf.anime_mode MUST be scanned');
  assert.ok(byKey.has('naomi_h1') && byKey.has('lity_01') && byKey.has('maya_anm01'), 'Character-named gallery/anime flags MUST be scanned');
  assert.ok(byKey.has('scene_play_01') && byKey.has('sys_clear') && byKey.has('sys_cg_01') && byKey.has('title_clear'), 'Positive mode/sys/title/play flags MUST be scanned');
  assert.equal(byKey.get('scene')?.isArray2d, true, 'sf.scene[i][j] MUST be scanned as 2D array');
  assert.equal(byKey.get('scene')?.arrayLen, 2);
  assert.equal(byKey.get('scene')?.innerLen, 3);
  assert.equal(byKey.get('anime')?.isArray2d, true, 'sf.anime[i][j] MUST be scanned as 2D array');
  assert.equal(byKey.get('scene_mask')?.isBitmask, true);
  assert.equal(byKey.get('scene_mask')?.value, 7);

  // Strict safety exclusions MUST still hold!
  assert.equal(byKey.has('sys_voice_ti'), false, 'sys_voice_ti MUST remain excluded');
  assert.equal(byKey.has('clear_voice'), false, 'clear_voice MUST remain excluded');
  assert.equal(byKey.has('screen_mode'), false, 'screen_mode MUST remain excluded');
  assert.equal(byKey.has('movie_vol'), false, 'movie_vol MUST remain excluded');
  assert.equal(byKey.has('movie_skip'), false, 'movie_skip MUST remain excluded');

  // Execute generated Override.tjs inside a strict TJS2-compatible JS VM to verify runtime unlock + bitmask OR + 2D arrays + deep restore!
  const tjsSrc = buildKiriKiriTcFontOverrideTjs({ enableCgUnlock: true, cgFlags: scanned });
  const jsShim = tjsSrc
    .replace(/%\[/g, '__tjsDict(')
    .replace(/\](\s*;)/g, (m) => m)
    .replace(/%\[/g, '({')
    .replace(/typeof\s+([A-Za-z0-9_$.[\]]+)\s*(==|!=)\s*"(String|Integer|Real|Object|void|undefined)"/g, (_m, expr, op, typ) => {
      const cmp = op === '==' ? '===' : '!==';
      return `__tjsTypeof(${expr}) ${cmp} "${typ}"`;
    })
    .replace(/\(([^()]+)\s+instanceof\s+"(Array|Dictionary)"\)/g, '(__tjsInstanceof($1, "$2"))')
    .replace(/\binvalidate\s+[A-Za-z0-9_$.]+;/g, ';')
    .replace(/\}\s*incontextof\s+[A-Za-z0-9_$.]+;/g, '};');

  // Fix %[] -> __tjsDict() and TJS2 `void` identifier -> `__tjsVoid`
  const runnableJs = tjsSrc
    .replace(/%\[\]/g, '__tjsDict()')
    .replace(/typeof\s+([A-Za-z0-9_$.[\]]+)\s*(==|!=)\s*"(String|Integer|Real|Object|void|undefined)"/g, (_m, expr, op, typ) => {
      const cmp = op === '==' ? '===' : '!==';
      return `__tjsTypeof(${expr}) ${cmp} "${typ}"`;
    })
    .replace(/typeof\s+([A-Za-z0-9_$.[\]]+)\s*(===|!==)\s*"(String|Integer|Real|Object|void|undefined)"/g, (_m, expr, op, typ) => {
      return `__tjsTypeof(${expr}) ${op} "${typ}"`;
    })
    .replace(/\(([A-Za-z0-9_$.[\]]+)\s+instanceof\s+"(Array|Dictionary)"\)/g, '(__tjsInstanceof($1, "$2"))')
    .replace(/\b([A-Za-z0-9_$.[\]]+)\s+instanceof\s+"(Array|Dictionary)"/g, '__tjsInstanceof($1, "$2")')
    .replace(/\binvalidate\s+[A-Za-z0-9_$.]+;/g, ';')
    .replace(/\}\s*incontextof\s+[A-Za-z0-9_$.]+;/g, '};')
    .replace(/(?<!["'])\bvoid\b(?!["'])/g, '__tjsVoid');
  void jsShim;

  const makeTjsDict = (init: Record<string, unknown> = {}) => {
    const d: Record<string, unknown> = { ...init };
    Object.defineProperty(d, '__isTjsDict', { value: true, enumerable: false });
    return d;
  };
  const makeTjsArr = <T,>(items: T[] = []) => {
    const a: unknown[] = [...items];
    Object.defineProperty(a, 'count', { get: () => a.length, enumerable: false, configurable: true });
    Object.defineProperty(a, 'assign', {
      value: (src: Record<string, unknown>) => {
        a.length = 0;
        for (const [k, v] of Object.entries(src)) {
          a.push(k, v);
        }
      },
      enumerable: false,
      configurable: true,
    });
    return a;
  };

  // Patch Array.prototype inside isolated VM context so `[]` literals support `.count` and `.assign(dict)` like TJS2!
  const sf = makeTjsDict({
    sys_voice_ti: 0,
    clear_voice: 0,
    movie_vol: 75,
    movie_skip: 0,
    scene_mask: 8, // 0b1000: previously cur >= 7 skipped ORing! Must become 8 | 7 = 15!
    scene: [
      [1, 0, 0],
      [0, 0, 0],
    ],
    // Encrypted-XP3 runtime nested 2D array not known statically:
    runtime_anime_grid: [
      [0, 0],
      [0, 1],
    ],
  });
  let tick = 1000;
  let savedCount = 0;
  const kagObj = {
    sflags: sf,
    caption: 'TestGame',
    sceneList: [{ flag: 'runtime_scene_99' }],
    saveSystemVariables: () => {
      savedCount++;
    },
    tagHandlers: {},
  };
  const vmGlobal: Record<string, unknown> = {
    __tjsVoid: undefined,
    kag: kagObj,
    System: {
      getTickCount: () => tick,
      addContinuousHandler: () => {},
    },
    __tjsDict: () => makeTjsDict(),
    __tjsTypeof: (v: unknown) => {
      if (v === undefined) return 'undefined';
      if (typeof v === 'string') return 'String';
      if (typeof v === 'number') return Number.isInteger(v) ? 'Integer' : 'Real';
      if (typeof v === 'object') return 'Object';
      return typeof v;
    },
    __tjsInstanceof: (v: unknown, cls: string) => {
      if (cls === 'Array') return Array.isArray(v);
      if (cls === 'Dictionary') return Boolean(v && typeof v === 'object' && !Array.isArray(v));
      return false;
    },
  };
  vmGlobal.global = vmGlobal;
  const ctx = vm.createContext(vmGlobal);
  vm.runInContext(
    `
    Object.defineProperty(Array.prototype, 'count', { get: function() { return this.length; }, configurable: true });
    Object.defineProperty(Array.prototype, 'assign', {
      value: function(src) {
        this.length = 0;
        var keys = Object.keys(src);
        for (var i = 0; i < keys.length; i++) { this.push(keys[i], src[keys[i]]); }
      },
      configurable: true
    });
    `,
    ctx,
  );
  // Ensure pre-populated arrays inherit VM Array.prototype (or already have count/assign)
  sf.scene = vm.runInContext('[[1, 0, 0], [0, 0, 0]]', ctx);
  sf.runtime_anime_grid = vm.runInContext('[[0, 0], [0, 1]]', ctx);
  kagObj.sceneList = vm.runInContext('[{ flag: "runtime_scene_99" }]', ctx);
  void makeTjsArr;

  vm.runInContext(runnableJs, ctx);
  const toggleFn = vmGlobal.__ft_toggleKiriKiriCgUnlock as () => boolean;
  assert.equal(typeof toggleFn, 'function');

  // 1st F8 press: Unlock all CG + scene + animation replays!
  assert.equal(toggleFn(), true);
  assert.equal(sf.kaisou_mode, 1);
  assert.equal(sf.anime_mode, 1);
  assert.equal(sf.naomi_h1, 1);
  assert.equal(sf.lity_01, 1);
  assert.equal(sf.maya_anm01, 1);
  assert.equal(sf.sys_clear, 1);
  assert.equal(sf.title_clear, 1);
  assert.equal(sf.scene_play_01, 1);
  assert.equal(sf.scene_mask, 15, 'Bitmask ORing MUST turn 8 | 7 into 15 instead of skipping because 8 >= 7');
  assert.deepEqual(Array.from((sf.scene as number[][]).map((r) => Array.from(r))), [
    [1, 1, 1],
    [1, 1, 1],
  ]);
  assert.deepEqual(Array.from((sf.anime as number[][]).map((r) => Array.from(r))), [[1, 1, 1]]);
  assert.deepEqual(Array.from((sf.runtime_anime_grid as number[][]).map((r) => Array.from(r))), [
    [1, 1],
    [1, 1],
  ]);
  assert.equal(sf.runtime_scene_99, 1, 'kag.sceneList runtime table MUST be unlocked');
  // Protected keys MUST remain 100% untouched!
  assert.equal(sf.sys_voice_ti, 0);
  assert.equal(sf.clear_voice, 0);
  assert.equal(sf.movie_vol, 75);
  assert.equal(sf.movie_skip, 0);
  assert.ok(savedCount >= 1);

  // 2nd F8 press (> 300ms later): Deep restore exact pre-unlock state!
  tick += 500;
  assert.equal(toggleFn(), false);
  assert.equal(sf.scene_mask, 8, 'Bitmask MUST restore to original 8');
  assert.equal(sf.kaisou_mode, undefined, 'Newly created flag MUST be deleted on restore');
  assert.equal(sf.runtime_scene_99, undefined, 'kag.sceneList flag MUST be deleted on restore');
  assert.deepEqual(Array.from((sf.scene as number[][]).map((r) => Array.from(r))), [
    [1, 0, 0],
    [0, 0, 0],
  ]);
  assert.deepEqual(Array.from((sf.runtime_anime_grid as number[][]).map((r) => Array.from(r))), [
    [0, 0],
    [0, 1],
  ]);
});

test('KiriKiri speaker name extraction, strict glossary enforcement across all KAG3 tag/bracket styles, translator override, and Override.tjs runtime hooks', async () => {
  const vm = await import('node:vm');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-kk-speaker-'));
  try {
    const gameDir = path.join(tmpRoot, 'KiriKiriSpeakerDemo');
    fs.mkdirSync(path.join(gameDir, 'data', 'scenario'), { recursive: true });
    fs.writeFileSync(path.join(gameDir, 'game.exe'), 'MZ', 'utf8');

    const scenarioKs = [
      '[macro name="ナオミ"]',
      '[current layer=message1][er]ナオミ[current layer=message0]',
      '[endmacro]',
      '[chara_new name="arisa" jname="アリサ"]',
      '@nm t="ナオミ"',
      '[nm t=リティ]',
      '[name text="秋山凛子"]',
      '[cn name="ユキカゼ"]',
      '[v storage="v01.ogg" name="ナオミ"]「おはよう」[p]',
      '【ナオミ】',
      '【ナオミ／リティ】',
      '【ナオミ】「行くよ！」[p]',
      'ナオミ「待って！」[p]',
      '#秋山凛子',
      '「準備はいいか？」[p]',
      '',
    ].join('\r\n');

    fs.writeFileSync(path.join(gameDir, 'data', 'scenario', 'scene01.ks'), scenarioKs, 'utf8');
    fs.writeFileSync(
      path.join(gameDir, 'glossary.txt'),
      [
        'ナオミ=娜歐蜜',
        'リティ=莉蒂',
        '秋山凛子=秋山凜子',
        'ユキカゼ=雪風',
        'アリサ=艾莉莎',
      ].join('\n'),
      'utf8',
    );

    // 1. Extraction must capture KAG3 speaker tags AND bracketed/hash speakers, while NEVER extracting macro names or chara_new internal IDs
    const entries = extractAdvEntries(gameDir);
    const extractedTexts = new Set(entries.map((e) => e.text));
    assert.ok(extractedTexts.has('ナオミ'), 'Must extract speaker from @nm / [v name=] / macro body');
    assert.ok(extractedTexts.has('リティ'), 'Must extract unquoted speaker from [nm t=リティ]');
    assert.ok(extractedTexts.has('秋山凛子'), 'Must extract speaker from [name text=] and #秋山凛子');
    assert.ok(extractedTexts.has('ユキカゼ'), 'Must extract speaker from [cn name=]');
    assert.ok(extractedTexts.has('アリサ'), 'Must extract display jname from [chara_new]');
    assert.equal(extractedTexts.has('arisa'), false, 'Must NEVER extract internal ASCII ID from [chara_new name="arisa"]');

    // 2. Translator cache must obey glossary strictly and immediately override drifted cached AI translations
    const cachePath = path.join(tmpRoot, 'speaker_cache.json');
    const cache = new TranslationCache(cachePath);
    cache.set('ナオミ', '繁體中文', '直美', 'drifted-llm');
    cache.set('【ナオミ】', '繁體中文', '【直美】', 'drifted-llm');
    cache.set('【ナオミ／リティ】', '繁體中文', '【直美／莉緹】', 'drifted-llm');
    const glossary = {
      ナオミ: '娜歐蜜',
      リティ: '莉蒂',
      秋山凛子: '秋山凜子',
      ユキカゼ: '雪風',
      アリサ: '艾莉莎',
    };
    const trResults = await translateEntries(
      [
        { text: 'ナオミ', category: 'ui' },
        { text: '【ナオミ】', category: 'ui' },
        { text: '【ナオミ／リティ】', category: 'ui' },
      ],
      {
        apiKeys: [],
        apiBase: 'https://example.invalid/v1',
        model: 'test',
        targetLang: '繁體中文',
        glossary,
      } as never,
      cache,
    );
    assert.equal(trResults['ナオミ'], '娜歐蜜', 'Exact glossary speaker MUST override drifted cache');
    assert.equal(trResults['【ナオミ】'], '【娜歐蜜】', 'Bracketed glossary speaker MUST override drifted cache');
    assert.equal(trResults['【ナオミ／リティ】'], '【娜歐蜜／莉蒂】', 'Combined glossary speakers MUST override drifted cache');
    assert.equal(cache.get('ナオミ', '繁體中文'), '娜歐蜜', 'Drifted cache entry must be repaired with glossary value');

    // 3. Patching KiriKiri must translate ALL speaker formats strictly per glossary even if cache has drifted AI names!
    const driftedMapping: Record<string, string> = {
      ナオミ: '直美', // drifted!
      '【ナオミ】': '【直美】', // drifted!
      '「おはよう」': '「早安」',
      '【ナオミ】「行くよ！」': '【直美】「要出發囉！」', // drifted speaker prefix!
      'ナオミ「待って！」': '直美「等等！」', // drifted inline speaker prefix!
      '「準備はいいか？」': '「準備好了嗎？」',
    };
    const stats = patchAdvGame(gameDir, driftedMapping, {
      createBackup: true,
      applyLocaleFix: true,
      enableCgUnlock: true,
      glossary,
    });
    assert.ok(stats.strings_replaced >= 10);

    const patchedText = decodeScriptBuffer(
      fs.readFileSync(path.join(gameDir, 'data', 'scenario', 'scene01.ks')),
    ).text;
    assert.ok(patchedText.includes('[macro name="ナオミ"]'), 'MUST preserve [macro name="ナオミ"] identifier intact!');
    assert.ok(
      patchedText.includes('[current layer=message1][er]娜歐蜜[current layer=message0]'),
      'MUST translate speaker body inside macro strictly via glossary',
    );
    assert.ok(
      patchedText.includes('[chara_new name="arisa" jname="艾莉莎"]'),
      'MUST preserve chara_new name="arisa" while translating jname="アリサ" -> "艾莉莎"',
    );
    assert.ok(patchedText.includes('@nm t="娜歐蜜"'), 'MUST translate @nm t="ナオミ"');
    assert.ok(patchedText.includes('[nm t=莉蒂]'), 'MUST translate unquoted [nm t=リティ]');
    assert.ok(patchedText.includes('[name text="秋山凜子"]'), 'MUST translate [name text="秋山凛子"]');
    assert.ok(patchedText.includes('[cn name="雪風"]'), 'MUST translate [cn name="ユキカゼ"]');
    assert.ok(
      patchedText.includes('[v storage="v01.ogg" name="娜歐蜜"]「早安」[p]'),
      'MUST translate inline [v name="ナオミ"] prefix AND dialogue text together',
    );
    assert.ok(patchedText.includes('【娜歐蜜】\r\n'), 'MUST override drifted 【直美】 with 【娜歐蜜】');
    assert.ok(patchedText.includes('【娜歐蜜／莉蒂】'), 'MUST translate combined 【ナオミ／リティ】');
    assert.ok(
      patchedText.includes('【娜歐蜜】「要出發囉！」[p]'),
      'MUST fix drifted inline bracketed speaker prefix 【直美】 -> 【娜歐蜜】',
    );
    assert.ok(
      patchedText.includes('娜歐蜜「等等！」[p]'),
      'MUST fix drifted inline quote speaker prefix 直美 -> 娜歐蜜',
    );
    assert.ok(patchedText.includes('#秋山凜子'), 'MUST translate #秋山凛子 strictly via glossary');

    // 4. Verify Override.tjs runtime pure-TJS2 glossary hooks (emb, ch, MessageLayer.drawText) in VM!
    const overrideText = decodeScriptBuffer(fs.readFileSync(path.join(gameDir, 'Override.tjs'))).text;
    assert.ok(overrideText.includes('global.__ft_nameGlossary'), 'Override.tjs must contain runtime glossary dictionary');
    const runnableJs = overrideText
      .replace(/%\[\]/g, '__tjsDict()')
      .replace(/%\[([^\]]+)\]/g, (_m, inner: string) => `__tjsDict({${inner.replace(/=>/g, ':')}})`)
      .replace(/function\s*\(\s*([A-Za-z_]\w*)\s*\*\s*\)/g, 'function(...$1)')
      .replace(/\b([A-Za-z_]\w*)\s*\*\s*\)/g, '...$1)')
      .replace(/typeof\s+([A-Za-z0-9_$.[\]]+)\s*(==|!=)\s*"(String|Integer|Real|Object|void|undefined)"/g, (_m, expr, op, typ) => {
        const cmp = op === '==' ? '===' : '!==';
        return `__tjsTypeof(${expr}) ${cmp} "${typ}"`;
      })
      .replace(/typeof\s+([A-Za-z0-9_$.[\]]+)\s*(===|!==)\s*"(String|Integer|Real|Object|void|undefined)"/g, (_m, expr, op, typ) => {
        return `__tjsTypeof(${expr}) ${op} "${typ}"`;
      })
      .replace(/\(([A-Za-z0-9_$.[\]]+)\s+instanceof\s+"(Array|Dictionary)"\)/g, '(__tjsInstanceof($1, "$2"))')
      .replace(/\b([A-Za-z0-9_$.[\]]+)\s+instanceof\s+"(Array|Dictionary)"/g, '__tjsInstanceof($1, "$2")')
      .replace(/\binvalidate\s+[A-Za-z0-9_$.]+;/g, ';')
      .replace(/\}\s*incontextof\s+([A-Za-z0-9_$.]+);/g, '}.bind($1);')
      .replace(/(?<!["'])\bvoid\b(?!["'])/g, '__tjsVoid');

    const embOutputs: string[] = [];
    const chOutputs: string[] = [];
    const drawnTexts: string[] = [];
    const vmGlobal: Record<string, unknown> = {
      __tjsVoid: undefined,
      Storages: undefined,
      Window: undefined,
      Layer: undefined,
      f: { speakerName: 'ナオミ' },
      Scripts: {
        eval: (expr: string) => vm.runInContext(expr, ctx),
      },
      System: {
        getTickCount: () => 1000,
        addContinuousHandler: () => {},
      },
      kag: {
        sflags: {},
        fore: {
          messages: [
            {
              font: { face: 'MS Gothic' },
              drawText: (_x: number, _y: number, text: string) => {
                drawnTexts.push(text);
              },
            },
          ],
        },
        back: { messages: [] },
        tagHandlers: {
          emb: (elm: { exp: string }) => {
            embOutputs.push(String(vm.runInContext(elm.exp, ctx)));
            return 0;
          },
          ch: (elm: { text: string }) => {
            chOutputs.push(elm.text);
            return 0;
          },
        },
      },
      __tjsDict: (init: Record<string, unknown> = {}) => ({ ...init }),
      __tjsTypeof: (v: unknown) => {
        if (v === undefined) return 'undefined';
        if (typeof v === 'string') return 'String';
        if (typeof v === 'number') return Number.isInteger(v) ? 'Integer' : 'Real';
        if (typeof v === 'object') return 'Object';
        return typeof v;
      },
      __tjsInstanceof: (v: unknown, cls: string) => {
        if (cls === 'Array') return Array.isArray(v);
        if (cls === 'Dictionary') return Boolean(v && typeof v === 'object' && !Array.isArray(v));
        return false;
      },
    };
    vmGlobal.global = vmGlobal;
    const ctx = vm.createContext(vmGlobal);
    vm.runInContext(
      `
      Object.defineProperty(Array.prototype, 'count', { get: function() { return this.length; }, configurable: true });
      Object.defineProperty(Array.prototype, 'assign', {
        value: function(src) {
          this.length = 0;
          var keys = Object.keys(src);
          for (var i = 0; i < keys.length; i++) { this.push(keys[i], src[keys[i]]); }
        },
        configurable: true
      });
      `,
      ctx,
    );
    // Re-wrap messages arrays inside VM context so `.count` works
    const kagAny = vmGlobal.kag as {
      fore: { messages: Array<{ font: { face: string }; drawText: (x: number, y: number, t: string) => void }> };
      back: { messages: unknown[] };
      tagHandlers: { emb: (e: { exp: string }) => number; ch: (e: { text: string }) => number };
    };
    kagAny.fore.messages = vm.runInContext('[]', ctx);
    kagAny.fore.messages.push({
      font: { face: 'MS Gothic' },
      drawText: (_x: number, _y: number, text: string) => {
        drawnTexts.push(text);
      },
    });
    kagAny.back.messages = vm.runInContext('[]', ctx);

    vm.runInContext(runnableJs, ctx);
    kagAny.tagHandlers.emb({ exp: 'f.speakerName' });
    kagAny.tagHandlers.ch({ text: '【秋山凛子】' });
    kagAny.fore.messages[0].drawText(10, 10, 'ユキカゼ');

    assert.deepEqual(embOutputs, ['娜歐蜜'], 'Runtime [emb exp="f.speakerName"] MUST translate via glossary');
    assert.deepEqual(chOutputs, ['【秋山凜子】'], 'Runtime [ch text="【秋山凛子】"] MUST translate via glossary');
    assert.deepEqual(drawnTexts, ['雪風'], 'Runtime MessageLayer.drawText("ユキカゼ") MUST translate via glossary');

    assert.equal(restoreAdvGame(gameDir).ok, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('ExternMessage.js crash fix: [MessageID] header & camelCase MessageID protection, .txt bracket sanitization, and self-healing of already-patched files', async () => {
  const {
    extractRpgmExtraDocEntries,
    patchRpgmExtraDocs,
    healMutatedExtraTxtIfNeeded,
    healMutatedExtraJsonIfNeeded,
    isDangerousKeyName,
  } = await import('./rpgmExtraDocs');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-externmsg-'));
  try {
    const dataDir = path.join(tmpRoot, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'System.json'), JSON.stringify({ gameTitle: 'ExternMsgDemo' }), 'utf8');

    // 1. Case-sensitive camelCase dangerous key check (blocks MessageID/messageId without false-positiving word/field)
    assert.equal(isDangerousKeyName('MessageID'), true);
    assert.equal(isDangerousKeyName('messageId'), true);
    assert.equal(isDangerousKeyName('textId'), true);
    assert.equal(isDangerousKeyName('word'), false);
    assert.equal(isDangerousKeyName('field'), false);

    // 2. ExternMessage.txt with [MessageID] headers (including Japanese ID + trailing comment), /* block comments */, and dialogue with \C[2]...\C[0]
    const externTxt = [
      '/* コメントブロック',
      '   ここは無視される',
      '*/',
      '[イベント_01] // 導入イベント',
      '【注意】\\C[2]危険です！\\C[0]',
      '【ミラ】「\\N[1]、行くよ！」',
      '[イベント_02]',
      '宝箱を見つけた！',
      '',
    ].join('\r\n');
    const txtPath = path.join(dataDir, 'ExternMessage.txt');
    fs.writeFileSync(txtPath, externTxt, 'utf8');

    // Custom JSON with camelCase MessageID
    const customJsonPath = path.join(dataDir, 'CustomMsgs.json');
    fs.writeFileSync(
      customJsonPath,
      JSON.stringify([{ MessageID: 'プロローグ_01', text: '迷宮へようこそ' }], null, 2),
      'utf8',
    );

    // Extraction MUST skip [イベント_01] // 導入イベント, [イベント_02], block comments, and MessageID!
    const extracted = extractRpgmExtraDocEntries(tmpRoot, dataDir);
    const extractedSet = new Set(extracted.map((e) => e.text));
    assert.equal(extractedSet.has('[イベント_01] // 導入イベント'), false, 'Header with trailing comment must NEVER be extracted');
    assert.equal(extractedSet.has('[イベント_02]'), false, 'Header [MessageID] must NEVER be extracted');
    assert.equal(extractedSet.has('プロローグ_01'), false, 'camelCase MessageID must NEVER be extracted');
    assert.equal(extractedSet.has('ここは無視される'), false, 'Block comment line must NEVER be extracted');
    assert.ok(extractedSet.has('【注意】\\C[2]危険です！\\C[0]'));
    assert.ok(extractedSet.has('【ミラ】「\\N[1]、行くよ！」'));
    assert.ok(extractedSet.has('迷宮へようこそ'));

    // Patch with AI translations that mistakenly use half-width `[注意]` / `[米菈]` (which previously crashed ExternMessage.js:283!)
    patchRpgmExtraDocs(tmpRoot, dataDir, {
      '【注意】\\C[2]危険です！\\C[0]': '[注意]\\C[2]很危險！\\C[0]',
      '【ミラ】「\\N[1]、行くよ！」': '[米菈]「\\N[1]，出發吧！」',
      '宝箱を見つけた！': '發現了 [聖劍]！',
      迷宮へようこそ: '歡迎來到迷宮',
    });

    const patchedTxt = fs.readFileSync(txtPath, 'utf8');
    assert.ok(patchedTxt.includes('[イベント_01] // 導入イベント'), 'Original [MessageID] header MUST stay intact');
    assert.ok(patchedTxt.includes('【注意】\\C[2]很危險！\\C[0]'), 'Leading [注意] must become 【注意】 while preserving \\C[2]...\\C[0]');
    assert.ok(patchedTxt.includes('【米菈】「\\N[1]，出發吧！」'), 'Leading [米菈] must become 【米菈】 while preserving \\N[1]');
    assert.ok(patchedTxt.includes('發現了 【聖劍】！'), 'Non-control-code [聖劍] must become 【聖劍】');

    // Simulate ExternMessage.js Object.setup() parser: MUST NOT throw "Do not use '[',']' in MessageID."!
    const simulateExternMessageSetup = (raw: string) => {
      const map: Record<string, string[]> = {};
      let curId = '';
      for (const ln of raw.split(/\r?\n/)) {
        const t = ln.trim();
        if (t.startsWith('[')) {
          const clean = t.replace(/\s*\/\/.*$/, '').trim();
          const id = clean.slice(1, -1);
          if (id.includes('[') || id.includes(']')) {
            throw new Error("ExternalMessage: Do not use '[',']' in MessageID.");
          }
          curId = id;
          map[curId] = [];
        } else if (curId && t) {
          map[curId].push(t);
        }
      }
      return map;
    };
    const parsedMap = simulateExternMessageSetup(patchedTxt);
    assert.deepEqual(parsedMap['イベント_01'], ['【注意】\\C[2]很危險！\\C[0]', '【米菈】「\\N[1]，出發吧！」']);
    assert.deepEqual(parsedMap['イベント_02'], ['發現了 【聖劍】！']);

    // 3. Simulate an already-corrupted v3.0.4 patched file on disk -> healMutatedExtraTxtIfNeeded & healMutatedExtraJsonIfNeeded MUST repair it!
    const brokenTxt = [
      '/* コメントブロック',
      '   ここは無視される',
      '*/',
      '[事件_01] // [導入]',
      '[注意]\\C[2]很危險！\\C[0]',
      '[米菈]「\\N[1]，出發吧！」',
      '[イベント_02]',
      '發現了寶箱！',
      '',
    ].join('\r\n');
    fs.writeFileSync(txtPath, brokenTxt, 'utf8');
    assert.throws(() => simulateExternMessageSetup(fs.readFileSync(txtPath, 'utf8')), /Do not use '\[','\]' in MessageID/);
    assert.equal(healMutatedExtraTxtIfNeeded(tmpRoot, txtPath), true);
    const healedMap = simulateExternMessageSetup(fs.readFileSync(txtPath, 'utf8'));
    assert.ok('イベント_01' in healedMap, 'Mutated header [事件_01] // [導入] must be restored to [イベント_01]');
    assert.deepEqual(healedMap['イベント_01'], ['【注意】\\C[2]很危險！\\C[0]', '【米菈】「\\N[1]，出發吧！」']);

    // Simulate corrupted camelCase MessageID in custom JSON on disk -> healMutatedExtraJsonIfNeeded MUST restore it!
    fs.writeFileSync(
      customJsonPath,
      JSON.stringify([{ MessageID: '[序章_01]', text: '歡迎來到迷宮' }], null, 2),
      'utf8',
    );
    assert.equal(healMutatedExtraJsonIfNeeded(tmpRoot, customJsonPath), true);
    const healedJson = JSON.parse(fs.readFileSync(customJsonPath, 'utf8'));
    assert.equal(healedJson[0].MessageID, 'プロローグ_01');
    assert.equal(healedJson[0].text, '歡迎來到迷宮');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v3.0.6 ExternMessage.js CSV root-cause fix (メッセージID header, quote/backslash desync, CSV self-heal, Shift-JIS->UTF-8 + FailSafe runtime guard) & read-only font EPERM fix', async () => {
  const {
    extractRpgmExtraDocEntries,
    patchRpgmExtraDocs,
    healMutatedExtraCsvIfNeeded,
    listPatchedUtf8ExtraDocs,
    parseExternMessageCsvRaw,
    isDangerousKeyName,
    isSafeTextKeyName,
  } = await import('./rpgmExtraDocs');
  const { renderMenuHookPluginJs } = await import('./menuHookPlugin');
  const { applyTcFont } = await import('./fontManager');

  // 1. Japanese-prefixed ID headers (official ExternMessage.js README uses `メッセージID,メッセージ`) must be dangerous!
  assert.equal(isDangerousKeyName('メッセージID'), true);
  assert.equal(isDangerousKeyName('メッセージid'), true);
  assert.equal(isDangerousKeyName('メッセージＩＤ'), true);
  assert.equal(isDangerousKeyName('テキストキー'), true);
  assert.equal(isSafeTextKeyName('メッセージID'), false);
  assert.equal(isSafeTextKeyName('メッセージ'), true);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-extern-csv-v306-'));
  try {
    const dataDir = path.join(tmpRoot, 'data');
    const fontsDir = path.join(tmpRoot, 'fonts');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(fontsDir, { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'System.json'),
      JSON.stringify({ gameTitle: 'ExternCsvTest', advanced: { mainFontFilename: 'GenEiLateMinN_v2.ttf' } }),
      'utf8',
    );

    // 2. Real-world ExternMessage.csv with:
    //    - Japanese header `メッセージID,メッセージ`
    //    - Japanese MessageID values (must NEVER be translated!)
    //    - Multi-line quoted dialogue with `\C[2]...\C[0]`
    //    - ExternMessage `\"` escaped quotes inside a multi-line cell
    //    - A 1-column section comment row
    const origCsv = [
      'メッセージID,メッセージ',
      '序章_会話01,"「ようこそ、\\"ミラ\\"！',
      '\\C[2]気をつけて進め！\\C[0]」"',
      '序章_会話02,「敵が現れた！」',
      'セクション見出し',
      '序章_会話03,"「\\C[1]大丈夫？\\C[0]」"',
      '',
    ].join('\r\n');
    const csvPath = path.join(dataDir, 'ExternMessage.csv');
    fs.writeFileSync(csvPath, origCsv, 'utf8');

    const extracted = extractRpgmExtraDocEntries(tmpRoot, dataDir);
    const extractedTexts = new Set(extracted.map((e) => e.text));
    assert.ok(!extractedTexts.has('序章_会話01'), 'Japanese MessageID in col 0 MUST NOT be extracted');
    assert.ok(!extractedTexts.has('序章_会話02'), 'Japanese MessageID in col 0 MUST NOT be extracted');
    assert.ok(!extractedTexts.has('セクション見出し'), '1-column row in ExternMessage.csv MUST NOT be extracted');
    assert.ok(extractedTexts.has('「敵が現れた！」'), 'Message column MUST be extracted');

    // Patch with adversarial AI translations:
    // - Trailing backslash `\` (which previously made ExternMessage.js CsvImportor.nextDoubleQuat swallow the closing `"` and throw!)
    // - ASCII double quotes `"敵人"`
    // - Unexpected physical newline injected into a single-line CSV cell
    patchRpgmExtraDocs(tmpRoot, dataDir, {
      '序章_会話01': '[序章_01]',
      '「ようこそ、\\"ミラ\\"！\r\n\\C[2]気をつけて進め！\\C[0]」':
        '「歡迎來到、"米菈"！\n\\C[2]小心前進！\\C[0]」\\',
      '「敵が現れた！」': '「"敵人"出現了！\n\\C[3]準備戰鬥！\\C[0]」',
      '「\\C[1]大丈夫？\\C[0]」': '「\\C[1]你沒事吧？\\C[0]」',
    });

    const patchedCsv = fs.readFileSync(csvPath, 'utf8');
    // Validate with EXACT into-vision/ExternMessage.js CsvImportor.parseFromCSV + FailSafe check!
    const parsedByExtern = parseExternMessageCsvRaw(patchedCsv);
    assert.equal(parsedByExtern[0][0], 'メッセージID');
    assert.equal(parsedByExtern[1][0], '序章_会話01');
    assert.equal(parsedByExtern[2][0], '序章_会話02');
    assert.equal(parsedByExtern[4][0], '序章_会話03');
    for (const row of parsedByExtern) {
      const id = row[0] || '';
      assert.ok(!id.includes('['), `ExternMessage.js FailSafe: MessageID must never contain '[' (got: ${id})`);
    }
    assert.ok(parsedByExtern[1][1].includes('米菈') && parsedByExtern[1][1].includes('\\C[2]小心前進！\\C[0]'));
    assert.ok(parsedByExtern[2][1].includes('「敵人」出現了！') && !parsedByExtern[2][1].includes('\n'));

    // Verify listPatchedUtf8ExtraDocs lists `data/ExternMessage.csv`
    const utf8List = listPatchedUtf8ExtraDocs(tmpRoot);
    assert.ok(utf8List.includes('data/ExternMessage.csv'), `Expected data/ExternMessage.csv in ${JSON.stringify(utf8List)}`);

    // 3. Simulate an already-corrupted v3.0.4/v3.0.5 ExternMessage.csv on disk (mutated col 0 + trailing `\` quote desync!)
    const brokenCsv = [
      'メッセージID,メッセージ',
      '[序章_01],"「歡迎！\\"',
      '序章_会話02,"「\\C[2]第一行',
      '\\C[3]第二行\\C[0]」"',
      'セクション見出し',
      '序章_会話03,"「\\C[1]沒事吧？\\C[0]」"',
      '',
    ].join('\r\n');
    fs.writeFileSync(csvPath, brokenCsv, 'utf8');
    // Confirm the broken file WOULD crash ExternMessage.js before healing
    const brokenRows = parseExternMessageCsvRaw(fs.readFileSync(csvPath, 'utf8'));
    assert.ok(brokenRows.some((r) => (r[0] || '').includes('[')), 'Corrupted CSV should trigger ExternMessage FailSafe before heal');
    // Heal on disk and re-verify!
    assert.equal(healMutatedExtraCsvIfNeeded(tmpRoot, csvPath), true);
    const healedRows = parseExternMessageCsvRaw(fs.readFileSync(csvPath, 'utf8'));
    assert.equal(healedRows[1][0], '序章_会話01', 'Mutated col 0 ID must be restored from backup');
    for (const row of healedRows) {
      assert.ok(!(row[0] || '').includes('['), `Healed CSV must have zero '[' in MessageID (got: ${row[0]})`);
    }

    // 4. Verify runtime guard in BOTH renderSaveSyncBridgeJs AND renderMenuHookPluginJs inside a real VM running into-vision/ExternMessage.js!
    const runExternRuntimeTest = (guardScript: string, label: string) => {
      const mimeCalls: Array<{ url: string; mime: string }> = [];
      class MockXHR {
        _url = '';
        open(_m: string, url: string) {
          this._url = url;
        }
        overrideMimeType(mime: string) {
          mimeCalls.push({ url: this._url, mime });
        }
        addEventListener() {}
        send() {}
      }
      const listeners: Record<string, Array<(ev: unknown) => void>> = {};
      const sandbox: Record<string, unknown> = {
        console,
        setTimeout,
        clearTimeout,
        setInterval: () => 0,
        clearInterval() {},
        addEventListener() {},
        removeEventListener() {},
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ slots: {} }) }),
        navigator: {},
        location: { href: 'http://127.0.0.1:3000/game/0f498301d3/', origin: 'http://127.0.0.1:3000' },
        XMLHttpRequest: MockXHR,
        document: {
          addEventListener(type: string, fn: (ev: unknown) => void) {
            (listeners[type] = listeners[type] || []).push(fn);
          },
          removeEventListener() {},
          getElementsByTagName: () => [],
        },
        DataManager: {
          _databaseFiles: [],
          createGameObjects() {},
        },
      };
      sandbox.window = sandbox;
      const ctx = vm.createContext(sandbox);

      // Load bridge/plugin guard first (for saveSync) OR after ExternMessage (for MenuTranslate)
      const externPluginCode = `
        var CsvImportor = {
          parseFromCSV: function(text) {
            text = text.replace(/\\r\\n/g, "\\n");
            var result = [], currentLine = [], begin = 0;
            var pushToken = function(idx) {
              var b = begin, c = idx - begin;
              currentLine.push(text[b] === '"' ? text.substring(b + 1, b + c - 1) : text.substring(b, b + c));
              begin = idx + 1;
            };
            for (var index = 0; index < text.length; ++index) {
              var ch = text[index];
              if (ch === ',') pushToken(index);
              else if (ch === '"') { do { index = text.indexOf('"', index + 1); } while (text[index - 1] === '\\\\'); }
              else if (ch === '\\n') { pushToken(index); result.push(currentLine); currentLine = []; }
            }
            if (index !== begin || currentLine.length > 0) { pushToken(text.length); result.push(currentLine); }
            return result;
          }
        };
        var $externMessageCSV = null;
        var $externMessage = {
          CsvFilePath: 'ExternMessage.csv',
          CsvFileEncode: 'shift_jis',
          FailSafe: true,
          setup: function() {
            if (this._map) return;
            $externMessageCSV = $externMessageCSV.replace("\\r\\n", "\\n");
            var result = CsvImportor.parseFromCSV($externMessageCSV);
            this._map = [];
            for (var i = 0; i < result.length; i++) {
              var currentLine = result[i];
              var messageID = currentLine[0];
              if (messageID === '') continue;
              if ($externMessage.FailSafe) {
                if (!isNaN(messageID)) throw new Error("ExternalMessage: Do not use numeric-only MessageID.");
                if (messageID.includes('[')) throw new Error("ExternalMessage: Do not use '[',']' in MessageID.");
              }
              this._map[messageID] = currentLine.slice(1);
            }
          }
        };
      `;

      if (label === 'saveSync') {
        vm.runInContext(guardScript, ctx);
        vm.runInContext(externPluginCode, ctx);
        for (const fn of listeners.load || []) {
          fn({ target: { tagName: 'SCRIPT', getAttribute: () => 'js/plugins/ExternMessage.js' } });
        }
      } else {
        vm.runInContext(externPluginCode, ctx);
        vm.runInContext(guardScript, ctx);
      }

      // A) Shift-JIS -> UTF-8 upgrade on patched CSV (while unpatched CSV stays shift_jis)
      assert.equal(
        (sandbox.$externMessage as { CsvFileEncode: string }).CsvFileEncode,
        'utf-8',
        `${label}: must upgrade $externMessage.CsvFileEncode from shift_jis to utf-8`,
      );
      vm.runInContext(`
        var x1 = new XMLHttpRequest(); x1.open('GET', 'data/ExternMessage.csv'); x1.overrideMimeType('text/plain; charset=shift_jis');
        var x2 = new XMLHttpRequest(); x2.open('GET', 'data/Unpatched.csv'); x2.overrideMimeType('text/plain; charset=shift_jis');
      `, ctx);
      assert.equal(mimeCalls[0].mime, 'text/plain; charset=utf-8', `${label}: patched CSV XHR charset must upgrade to utf-8`);
      assert.equal(mimeCalls[1].mime, 'text/plain; charset=shift_jis', `${label}: unpatched CSV XHR charset must remain shift_jis`);

      // B) Even with UTF-8 BOM + RFC-4180 "" + ExternMessage \" before newline + trailing \\ + rogue `[bad_id]` row,
      //    $externMessage.setup() MUST NOT crash and must preserve every valid MessageID!
      sandbox.$externMessageCSV = [
        '\uFEFFmsg_ok,"正常""對話""',
        '\\C[2]第二行\\C[0]"',
        'msg_bs,"外掛\\"引號\\"',
        '\\C[3]反斜線續行\\C[0]"',
        'msg_trail,"末尾反斜線\\\\"',
        '[bad_id],壞掉的行',
        'msg_ok2,第二句',
      ].join('\n');
      assert.doesNotThrow(() => {
        (sandbox.$externMessage as { setup: () => void }).setup();
      }, `${label}: $externMessage.setup() must self-recover instead of throwing Do not use '[',']' in MessageID.`);
      const loadedMap = (sandbox.$externMessage as { _map: Record<string, string[]> })._map;
      assert.ok(loadedMap['msg_ok'] && loadedMap['msg_ok'][0].includes('第二行'), `${label}: valid multi-line msg_ok must survive recovery`);
      assert.ok(loadedMap['msg_bs'] && loadedMap['msg_bs'][0].includes('反斜線續行'), `${label}: valid multi-line msg_bs with \\" must survive recovery`);
      assert.ok(loadedMap['msg_trail'] && loadedMap['msg_trail'][0].includes('末尾反斜線'), `${label}: trailing backslash row must survive recovery`);
      assert.equal(loadedMap['msg_ok2']?.[0], '第二句', `${label}: valid msg_ok2 must survive recovery`);
      assert.equal(loadedMap['[bad_id]'], undefined, `${label}: invalid [bad_id] row must be cleanly skipped`);
    };

    runExternRuntimeTest(
      renderSaveSyncBridgeJs('0f498301d3', 'MZ', 'inst-306', utf8List),
      'saveSync',
    );
    runExternRuntimeTest(
      renderMenuHookPluginJs({ 'テスト': '測試' }, utf8List),
      'menuHook',
    );

    // 5. Verify applyTcFont succeeds even when target game font is read-only (0o444, preventing Windows EPERM copyfile)
    const roFont = path.join(fontsDir, 'GenEiLateMinN_v2.ttf');
    const fakeTcFont = path.join(tmpRoot, 'NotoSansTC-Regular.otf');
    fs.writeFileSync(roFont, Buffer.concat([Buffer.from('OTTO'), Buffer.alloc(128, 0x11)]));
    fs.writeFileSync(fakeTcFont, Buffer.concat([Buffer.from('OTTO'), Buffer.alloc(256, 0x22)]));
    fs.chmodSync(roFont, 0o444);
    const fontRes = applyTcFont(tmpRoot, fakeTcFont);
    assert.ok(fontRes.replaced_files.includes('GenEiLateMinN_v2.ttf'));
    assert.equal(fs.readFileSync(roFont).length, 260, 'Read-only font must be cleanly replaced with TC font');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v3.0.7 Artemis Engine (PRISON_ACADEMIA) full parity: pf8/pf6 multi-volume PFS reader/writer, strict glossary speaker names, F8 CG unlock + TC font Lua hook, Novel PDF, root .dat saves, and clean restore', async () => {
  const {
    buildMergedArtemisPfsMap,
    buildPfsArchiveBuffer,
    extractPfsEntryBytes,
    inspectPfsArchive,
    writePfsArchive,
  } = await import('./pfsArchive');
  const {
    extractAdvEntries,
    extractAdvTerms,
    inspectAdvGame,
    patchAdvGame,
    readAdvGameTitle,
    restoreAdvGame,
  } = await import('./advParser');
  const { buildAdvNovelChapters } = await import('./advNovelPdf');
  const { resolveGameTargetPath, quickDetectGameEngine } = await import('./fastScanner');
  const { listUniversalSaves } = await import('./saveSync');
  const { ARTEMIS_FAPTOOL_LUA_MARKER, scanArtemisCgFlagsFromScripts } = await import('./localeFixer');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-artemis-307-'));
  try {
    // 1. Unit-test pf8 (SHA-1 XOR) & pf6 (unencrypted) binary round-trip + unencrypted .mp4 handling
    const pf8Buf = buildPfsArchiveBuffer(
      [
        { name: 'script/01_01.ast', data: Buffer.from('ast = { text = { "テスト" } }', 'utf8') },
        { name: 'movie/op.mp4', data: Buffer.from('FAKE_MP4_UNENCRYPTED_BYTES', 'utf8') },
      ],
      'pf8',
    );
    const tmpPf8 = path.join(tmpDir, 'unit_test.pfs');
    fs.writeFileSync(tmpPf8, pf8Buf);
    assert.equal(pf8Buf.subarray(0, 3).toString('ascii'), 'pf8');
    // Encrypted .ast payload must NOT appear as plaintext inside pf8 archive, while .mp4 stays plaintext
    assert.equal(pf8Buf.includes(Buffer.from('テスト', 'utf8')), false, 'pf8 .ast payload must be SHA-1 XOR encrypted');
    assert.equal(pf8Buf.includes(Buffer.from('FAKE_MP4_UNENCRYPTED_BYTES', 'utf8')), true, 'pf8 .mp4 payload must remain unencrypted');

    const pf8Info = inspectPfsArchive(tmpPf8);
    assert.equal(pf8Info.valid, true);
    assert.equal(pf8Info.version, 'pf8');
    assert.equal(pf8Info.entries.length, 2);
    assert.ok(pf8Info.xorKey && pf8Info.xorKey.length === 20);
    const astEntry = pf8Info.entries.find((e) => e.name === 'script/01_01.ast')!;
    const decAst = extractPfsEntryBytes(tmpPf8, astEntry, pf8Info.xorKey)!;
    assert.equal(decAst.toString('utf8'), 'ast = { text = { "テスト" } }');
    fs.unlinkSync(tmpPf8);

    const pf6Buf = buildPfsArchiveBuffer(
      [{ name: 'script/01.ast', data: Buffer.from('pf6 plain payload', 'utf8') }],
      'pf6',
    );
    const tmpPf6 = path.join(tmpDir, 'unit_test_pf6.pfs');
    fs.writeFileSync(tmpPf6, pf6Buf);
    const pf6Info = inspectPfsArchive(tmpPf6);
    assert.equal(pf6Info.valid, true);
    assert.equal(pf6Info.version, 'pf6');
    assert.equal(pf6Info.xorKey, null);
    assert.equal(extractPfsEntryBytes(tmpPf6, pf6Info.entries[0], null)?.toString('utf8'), 'pf6 plain payload');
    fs.unlinkSync(tmpPf6);

    // 2. Build a realistic PRISON_ACADEMIA-style multi-volume Artemis game:
    //    PRISON_ACADEMIA.exe + root.pfs + root.pfs.000 + root.pfs.002 + root-level saveg.dat/autosave.dat/system.dat
    const gameDir = path.join(tmpDir, 'PRISON_ACADEMIA');
    fs.mkdirSync(gameDir, { recursive: true });
    // Minimal fake x86 PE header for PRISON_ACADEMIA.exe
    const fakeExe = Buffer.alloc(256, 0);
    fakeExe.write('MZ', 0, 'ascii');
    fakeExe.writeUInt32LE(0x80, 0x3c);
    fakeExe.write('PE\0\0', 0x80, 'ascii');
    fakeExe.writeUInt16LE(0x014c, 0x84);
    fs.writeFileSync(path.join(gameDir, 'PRISON_ACADEMIA.exe'), fakeExe);
    fs.writeFileSync(path.join(gameDir, 'autosave.dat'), Buffer.alloc(32, 1));
    fs.writeFileSync(path.join(gameDir, 'saveg.dat'), Buffer.alloc(32, 2));
    fs.writeFileSync(path.join(gameDir, 'system.dat'), Buffer.alloc(32, 3));

    const astV1Old = [
      'astver = 2.0',
      'ast = {',
      '  block_00001 = {',
      '    {"savetitle", text="旧章タイトル"},',
      '    text = {',
      '      ja = {',
      '        { "「古いセリフです。」", {"rt2"} },',
      '      },',
      '    },',
      '  },',
      '}',
    ].join('\n');

    const astV2Updated = [
      'astver = 2.0',
      'ast = {',
      '  block_00001 = {',
      '    {"evset", file="ev_eliza_01"},',
      '    {"sceneset", id="scene_eliza_01"},',
      '    savetitle = "第1章 監獄学園潜入",',
      '    text = {',
      '      ja = {',
      '        {',
      '          name = { "エリザ", "エリザ" },',
      '          "「おはよう、", {"ruby", text="せんぱい"}, "先輩", {"/ruby"}, "！今日も監視の時間よ。」", {"rt2"},',
      '        },',
      '        {',
      '          name = { "クロエ" },',
      '          "「エリザさん、落ち着いてください！」", {"rt2"},',
      '        },',
      '      },',
      '    },',
      '  },',
      '  block_00002 = {',
      '    select = {',
      '      "エリザに従う",',
      '      "クロエを庇う",',
      '    },',
      '  },',
      '}',
    ].join('\n');

    const initLua = [
      'init = {',
      '  game_title = "監獄アカデミア",',
      '  font = { face = "MS Gothic", size = 24 },',
      '}',
    ].join('\n');

    const extendScriptLua = [
      '-- Original Artemis extend script',
      'function check_extra()',
      '  local v = gscr.ev_eliza_01 and sys.extra.scene_01 and sys.bgm_vol',
      '  return v',
      'end',
    ].join('\n');

    // root.pfs has old script + system lua + CG asset; root.pfs.000 has extra lua; root.pfs.002 overrides script/01_01.ast!
    writePfsArchive(
      path.join(gameDir, 'root.pfs'),
      [
        { name: 'script/01_01.ast', data: Buffer.from(astV1Old, 'utf8') },
        { name: 'system/init.lua', data: Buffer.from(initLua, 'utf8') },
        { name: 'image/ev_eliza_02.png', data: Buffer.from('PNGDATA', 'utf8') },
      ],
      'pf8',
    );
    writePfsArchive(
      path.join(gameDir, 'root.pfs.000'),
      [{ name: 'system/extend/script.lua', data: Buffer.from(extendScriptLua, 'utf8') }],
      'pf8',
    );
    writePfsArchive(
      path.join(gameDir, 'root.pfs.002'),
      [{ name: 'script/01_01.ast', data: Buffer.from(astV2Updated, 'utf8') }],
      'pf8',
    );

    // 3. FastScanner & inspectAdvGame & readAdvGameTitle & root-level save detection
    assert.equal(resolveGameTargetPath(path.join(gameDir, 'root.pfs.002')), path.resolve(gameDir));
    const quick = quickDetectGameEngine(gameDir);
    assert.equal(quick.isGame, true);
    assert.equal(quick.engine, 'Artemis');

    const inspected = inspectAdvGame(gameDir);
    assert.ok(inspected);
    assert.equal(inspected!.engine, 'Artemis');
    assert.equal(inspected!.pfsFiles?.length, 3);
    assert.equal(inspected!.pfsScriptCount, 1);
    assert.equal(readAdvGameTitle(gameDir), '監獄アカデミア');

    const saves = listUniversalSaves(gameDir, 'Artemis');
    assert.equal(saves.count, 3, 'Must detect root-level autosave.dat, saveg.dat, system.dat');

    // 4. Verify multi-volume override precedence (root.pfs.002 overrides root.pfs) & term/speaker extraction
    const entries = extractAdvEntries(gameDir);
    const texts = entries.map((e) => e.text);
    assert.ok(texts.includes('エリザ'), 'Must extract speaker エリザ from 2-element name table');
    assert.ok(texts.includes('クロエ'), 'Must extract speaker クロエ from 1-element name table');
    assert.ok(texts.includes('「おはよう、'), 'Must extract multi-segment ja dialogue');
    assert.ok(texts.includes('第1章 監獄学園潜入'), 'Must extract savetitle');
    assert.ok(texts.includes('エリザに従う'), 'Must extract select choice');
    assert.ok(!texts.includes('「古いセリフです。」'), 'Old root.pfs script must be overridden by root.pfs.002');
    assert.ok(!texts.includes('rt2') && !texts.includes('せんぱい'), 'Engine tags and ruby furigana must NOT be extracted');

    const terms = extractAdvTerms(gameDir);
    assert.ok(terms.includes('エリザ') && terms.includes('クロエ'), 'extractAdvTerms must detect Artemis speaker names');

    // 5. Patch with strict glossary speaker override (glossary MUST beat conflicting AI cache!) + F8 CG Unlock
    const origRootPfsHash = fs.readFileSync(path.join(gameDir, 'root.pfs'));
    const origRoot002Hash = fs.readFileSync(path.join(gameDir, 'root.pfs.002'));
    const translations: Record<string, string> = {
      'エリザ': '錯誤AI譯名艾麗莎',
      'クロエ': '錯誤AI譯名克蘿伊',
      '「おはよう、': '「早安，',
      '先輩': '學長',
      '！今日も監視の時間よ。」': '！今天也是監視的時間喔。」',
      '「エリザさん、落ち着いてください！」': '「伊莉莎小姐，請冷靜點！」',
      '第1章 監獄学園潜入': '第1章 潛入監獄學園',
      'エリザに従う': '服從伊莉莎',
      'クロエを庇う': '袒護克洛伊',
    };
    const glossary: Record<string, string> = {
      'エリザ': '伊莉莎',
      'クロエ': '克洛伊',
    };

    const stats = patchAdvGame(gameDir, translations, {
      createBackup: true,
      applyLocaleFix: true,
      enableCgUnlock: true,
      glossary,
    });

    assert.equal(stats.engine, 'Artemis');
    assert.equal(stats.patch_pfs, 'root.pfs.003', 'Must generate next sequential patch archive root.pfs.003');
    assert.equal(stats.artemis_lua_patched, true);
    assert.equal(stats.cg_unlock_enabled, true);
    assert.ok((stats.cg_flags_detected || 0) >= 3, `Must detect safe CG/scene flags (got ${stats.cg_flags_detected})`);
    assert.ok(stats.locale_launcher, 'Must generate Windows免轉區啟動.bat');

    // Original GB-scale archives must remain 100% untouched byte-for-byte
    assert.equal(Buffer.compare(fs.readFileSync(path.join(gameDir, 'root.pfs')), origRootPfsHash), 0);
    assert.equal(Buffer.compare(fs.readFileSync(path.join(gameDir, 'root.pfs.002')), origRoot002Hash), 0);

    // Inspect generated root.pfs.003 and verify strict glossary speaker names + Lua hook + audio key protection
    const patchPfsPath = path.join(gameDir, 'root.pfs.003');
    assert.ok(fs.existsSync(patchPfsPath));
    const mergedAfter = buildMergedArtemisPfsMap([
      path.join(gameDir, 'root.pfs'),
      path.join(gameDir, 'root.pfs.000'),
      path.join(gameDir, 'root.pfs.002'),
      patchPfsPath,
    ]);
    const patchedAstHit = mergedAfter.merged.get('script/01_01.ast')!;
    const patchedAstText = extractPfsEntryBytes(patchedAstHit.archivePath, patchedAstHit.entry, patchedAstHit.xorKey)!.toString('utf8');
    assert.ok(patchedAstText.includes('name = { "エリザ", "伊莉莎" }'), `2-element name must keep ID and enforce glossary:\n${patchedAstText}`);
    assert.ok(patchedAstText.includes('name = { "クロエ", "克洛伊" }'), `1-element name must preserve ID + add glossary display name:\n${patchedAstText}`);
    assert.ok(!patchedAstText.includes('錯誤AI譯名'), 'Glossary MUST override conflicting AI cache speaker names');
    assert.ok(patchedAstText.includes('「早安，') && patchedAstText.includes('服從伊莉莎') && patchedAstText.includes('第1章 潛入監獄學園'));

    const patchedLuaHit = mergedAfter.merged.get('system/extend/script.lua')!;
    const patchedLuaText = extractPfsEntryBytes(patchedLuaHit.archivePath, patchedLuaHit.entry, patchedLuaHit.xorKey)!.toString('utf8');
    assert.ok(patchedLuaText.includes('function check_extra()'), 'Original Lua must be preserved');
    assert.ok(patchedLuaText.includes(ARTEMIS_FAPTOOL_LUA_MARKER), 'FapTool Artemis QoL Lua hook must be appended');
    assert.ok(patchedLuaText.includes('Microsoft JhengHei'), 'Traditional Chinese font override must be present');
    assert.ok(patchedLuaText.includes('["エリザ"]="伊莉莎"'), 'Runtime glossary name hook must embed glossary');
    assert.ok(patchedLuaText.includes('__ft_artemis_toggle_cg') && patchedLuaText.includes('"F8"'), 'F8 CG unlock hook must be present');
    // Safety check: bgm_vol must NEVER be included in scanned CG flags
    const scannedFlags = scanArtemisCgFlagsFromScripts([{ name: 'system/extend/script.lua', content: extendScriptLua }]);
    assert.ok(!scannedFlags.some((f) => f.key.includes('vol') || f.subKey?.includes('vol')), 'Volume/audio keys must be strictly excluded from CG unlock flags');

    // Re-inspecting after patching must NOT double-count FapTool's own root.pfs.003
    const reInspected = inspectAdvGame(gameDir)!;
    assert.equal(reInspected.pfsFiles?.length, 3);
    assert.equal(reInspected.patchPfsExists, true);

    // 6. Verify Novel PDF chapter generation reads directly from Artemis .pfs with glossary speakers
    const novel = buildAdvNovelChapters(gameDir, translations, glossary);
    assert.equal(novel.engine, 'Artemis');
    assert.equal(novel.chapters.length, 1);
    assert.ok(
      novel.chapters[0].blocks.some((b) => b.kind === 'dialogue' && b.speaker === '伊莉莎'),
      'Novel PDF must render glossary speaker name 伊莉莎 from .pfs .ast',
    );

    // 7. Clean 1-click restore must remove root.pfs.003 + launcher without touching original root.pfs*
    const restored = restoreAdvGame(gameDir);
    assert.equal(restored.ok, true);
    assert.equal(fs.existsSync(patchPfsPath), false, 'restoreAdvGame must delete FapTool-created root.pfs.003');
    assert.equal(fs.existsSync(path.join(gameDir, 'root.pfs')), true);
    assert.equal(fs.existsSync(path.join(gameDir, 'root.pfs.002')), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v3.0.8 Artemis Engine .asb binary + .txt/.art scripts inside root.pfs: zero-drift \\x0bindex patching, strict glossary speaker ID+display preservation, F8 CG unlock, Novel PDF, and PFS diagnostics', async () => {
  const {
    buildArtemisAsbBuffer,
    parseArtemisAsb,
    processArtemisAsbBuffer,
  } = await import('./artemisAsb');
  const {
    buildMergedArtemisPfsMap,
    extractPfsEntryBytes,
    writePfsArchive,
  } = await import('./pfsArchive');
  const {
    extractAdvEntries,
    extractAdvTerms,
    inspectAdvGame,
    patchAdvGame,
    restoreAdvGame,
  } = await import('./advParser');
  const { buildAdvNovelChapters } = await import('./advNovelPdf');
  const { ARTEMIS_FAPTOOL_LUA_MARKER } = await import('./localeFixer');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-artemis-asb-308-'));
  try {
    // 1. Construct a realistic 2017 Artemis `.asb` binary script containing:
    //    - Labels, `if`/`\x0bgoto` with exact `\x0bindex` jump targets
    //    - `[name エリザ]` (1-arg ID) and `[name クロエ クロエ]` (2-arg ID+display)
    //    - Multi-part `print` + `ruby` + `print` + `/ruby` + `print` + `rt` + `print`
    //    - `sel_text`, `RegisterTextToHistory`, `savetitle`, `evset`, and `lua` CG flag
    const origItems: Parameters<typeof buildArtemisAsbBuffer>[0] = [
      { kind: 'label', name: 'start' },
      { kind: 'command', name: 'savetitle', lineNumber: 1, attrs: [['text', '監獄学園・序章']] },
      { kind: 'command', name: 'evset', lineNumber: 2, attrs: [['file', 'ev_prison_01']] },
      { kind: 'command', name: 'lua', lineNumber: 3, attrs: [['script', 'gscr.scene_prison_01 = 1']] },
      { kind: 'command', name: 'if', lineNumber: 4, attrs: [['\x0bindex', '15'], ['cond', 'f.flag == 1']] },
      { kind: 'command', name: 'name', lineNumber: 5, attrs: [['0', 'エリザ']] },
      { kind: 'command', name: 'print', lineNumber: 6, attrs: [['data', '「ようこそ、']] },
      { kind: 'command', name: 'ruby', lineNumber: 6, attrs: [['text', 'しゅうじん']] },
      { kind: 'command', name: 'print', lineNumber: 6, attrs: [['data', '囚人']] },
      { kind: 'command', name: '/ruby', lineNumber: 6, attrs: [] },
      { kind: 'command', name: 'print', lineNumber: 6, attrs: [['data', 'くん。']] },
      { kind: 'command', name: 'rt', lineNumber: 6, attrs: [] },
      { kind: 'command', name: 'print', lineNumber: 7, attrs: [['data', '逃げられないわよ。」']] },
      { kind: 'command', name: 'hcls', lineNumber: 8, attrs: [['0', '1']] },
      { kind: 'command', name: '\x0bgoto', lineNumber: 9, attrs: [['\x0bindex', '19']] },
      { kind: 'command', name: 'name', lineNumber: 10, attrs: [['0', 'クロエ'], ['1', 'クロエ']] },
      { kind: 'command', name: 'print', lineNumber: 11, attrs: [['data', '「エリザ様、お控えください！」']] },
      { kind: 'command', name: 'sel_text', lineNumber: 12, attrs: [['text', 'エリザに従う']] },
      { kind: 'command', name: 'RegisterTextToHistory', lineNumber: 13, attrs: [['0', '1'], ['1', '履歴メッセージです。']] },
      { kind: 'label', name: 'end_block' },
    ];
    const asbBuf = buildArtemisAsbBuffer(origItems);
    assert.equal(asbBuf.subarray(0, 5).toString('ascii'), 'ASB\0\0');

    // Also include a plain-text Artemis script (`script/extra.txt`) in `root.pfs.001`
    const artemisTxtScript = [
      '// Extra scene',
      '*extra_start',
      '[name エリザ]',
      '「特別監視の時間よ。」',
      '[sel_text text="受け入れる"]',
    ].join('\n');

    const gameDir = path.join(tmpDir, 'PRISON_ACADEMIA');
    fs.mkdirSync(gameDir, { recursive: true });
    fs.writeFileSync(path.join(gameDir, 'PRISON_ACADEMIA.exe'), Buffer.from('MZ'));

    writePfsArchive(
      path.join(gameDir, 'root.pfs'),
      [
        { name: 'script/01_01.asb', data: asbBuf },
        { name: 'system/init.lua', data: Buffer.from('init = { game_title = "PRISON ACADEMIA" }', 'utf8') },
        { name: 'readme.txt', data: Buffer.from('Copyright 2017 Anime Lilith', 'utf8') },
      ],
      'pf8',
    );
    writePfsArchive(
      path.join(gameDir, 'root.pfs.000'),
      [{ name: 'system/extend/script.lua', data: Buffer.from('-- extend\nfunction init_ex() end\n', 'utf8') }],
      'pf8',
    );
    writePfsArchive(
      path.join(gameDir, 'root.pfs.001'),
      [{ name: 'script/extra.txt', data: Buffer.from(artemisTxtScript, 'utf8') }],
      'pf8',
    );
    writePfsArchive(
      path.join(gameDir, 'root.pfs.002'),
      [{ name: 'image/ev_prison_01.png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }],
      'pf8',
    );

    // 2. Inspect must find BOTH `.asb` and `.txt` scripts (and ignore `readme.txt`) + populate diagnostics
    const inspected = inspectAdvGame(gameDir)!;
    assert.equal(inspected.engine, 'Artemis');
    assert.equal(inspected.pfsFiles?.length, 4);
    assert.equal(inspected.pfsScriptCount, 2, 'Must detect script/01_01.asb and script/extra.txt');
    assert.equal(inspected.pfsScriptFormats?.['.asb'], 1);
    assert.equal(inspected.pfsScriptFormats?.['.txt'], 1);
    assert.ok((inspected.pfsTotalFiles || 0) >= 6);
    assert.ok(inspected.pfsArchiveVersions?.includes('pf8'));

    // 3. Extract entries & terms from `.asb` + `.txt` inside `.pfs`
    const entries = extractAdvEntries(gameDir);
    const texts = entries.map((e) => e.text);
    assert.ok(texts.includes('エリザ'), 'Must extract speaker エリザ from .asb [name]');
    assert.ok(texts.includes('クロエ'), 'Must extract speaker クロエ from .asb [name]');
    assert.ok(
      texts.includes('「ようこそ、囚人くん。\n逃げられないわよ。」'),
      `Must merge print+ruby+rt into coherent sentence; got: ${JSON.stringify(texts)}`,
    );
    assert.ok(texts.includes('エリザに従う'), 'Must extract sel_text choice');
    assert.ok(texts.includes('履歴メッセージです。'), 'Must extract RegisterTextToHistory');
    assert.ok(texts.includes('監獄学園・序章'), 'Must extract savetitle');
    assert.ok(texts.includes('「特別監視の時間よ。」'), 'Must extract Artemis .txt dialogue');
    assert.ok(texts.includes('受け入れる'), 'Must extract Artemis .txt sel_text choice');
    assert.ok(!texts.includes('しゅうじん'), 'Ruby furigana must NOT be extracted as standalone dialogue');

    const terms = extractAdvTerms(gameDir);
    assert.ok(terms.includes('エリザ') && terms.includes('クロエ'), 'extractAdvTerms must collect .asb speakers');

    // 4. Patch with strict glossary override + F8 CG Unlock
    const translations: Record<string, string> = {
      'エリザ': '錯誤AI譯名艾莉莎',
      'クロエ': '錯誤AI譯名克蘿伊',
      '監獄学園・序章': '監獄學園・序章',
      '「ようこそ、囚人くん。\n逃げられないわよ。」': '「歡迎光臨，囚犯君。\n你已經逃不掉了喔。」',
      '「エリザ様、お控えください！」': '「伊莉莎大人，請手下留情！」',
      'エリザに従う': '服從伊莉莎',
      '履歴メッセージです。': '這是歷史紀錄訊息。',
      '「特別監視の時間よ。」': '「特別監視的時間到了喔。」',
      '受け入れる': '接受',
    };
    const glossary: Record<string, string> = {
      'エリザ': '伊莉莎',
      'クロエ': '克洛伊',
    };

    const stats = patchAdvGame(gameDir, translations, {
      createBackup: true,
      applyLocaleFix: true,
      enableCgUnlock: true,
      glossary,
    });
    assert.equal(stats.patch_pfs, 'root.pfs.003');
    assert.equal(stats.files_modified, 2);
    assert.equal(stats.artemis_lua_patched, true);
    assert.ok((stats.cg_flags_detected || 0) >= 2, 'Must detect CG/scene flags from .asb evset + lua commands');

    // 5. Verify patched `.asb` binary preserves EXACT `items.length` (ZERO `\x0bindex` drift!)
    const mergedAfter = buildMergedArtemisPfsMap([
      path.join(gameDir, 'root.pfs'),
      path.join(gameDir, 'root.pfs.000'),
      path.join(gameDir, 'root.pfs.001'),
      path.join(gameDir, 'root.pfs.002'),
      path.join(gameDir, 'root.pfs.003'),
    ]);
    const patchedAsbHit = mergedAfter.merged.get('script/01_01.asb')!;
    const patchedAsbBytes = extractPfsEntryBytes(patchedAsbHit.archivePath, patchedAsbHit.entry, patchedAsbHit.xorKey)!;
    const reparsed = parseArtemisAsb(patchedAsbBytes)!;
    assert.ok(reparsed, 'Patched .asb must re-parse cleanly');
    assert.equal(reparsed.items.length, origItems.length, 'items.length MUST stay identical to preserve all \\x0bindex jump targets!');

    // Verify `[name エリザ]` kept `"0": "エリザ"` (voice ID) AND added `"1": "伊莉莎"` (strict glossary display name!)
    const name1 = reparsed.items[5];
    assert.equal(name1.kind, 'command');
    if (name1.kind === 'command') {
      assert.deepEqual(name1.attrs, [['0', 'エリザ'], ['1', '伊莉莎']]);
    }
    const name2 = reparsed.items[15];
    if (name2.kind === 'command') {
      assert.deepEqual(name2.attrs, [['0', 'クロエ'], ['1', '克洛伊']]);
    }
    // Verify `if` / `\x0bgoto` jump indices are untouched
    const ifCmd = reparsed.items[4];
    const gotoCmd = reparsed.items[14];
    if (ifCmd.kind === 'command') assert.equal(ifCmd.attrs[0][1], '15');
    if (gotoCmd.kind === 'command') assert.equal(gotoCmd.attrs[0][1], '19');

    // Verify patched print run cleared Japanese ruby furigana and wrote both translated lines
    const p1 = reparsed.items[6];
    const rubyCmd = reparsed.items[7];
    const p2 = reparsed.items[12];
    if (p1.kind === 'command') assert.equal(p1.attrs[0][1], '「歡迎光臨，囚犯君。');
    if (rubyCmd.kind === 'command') assert.equal(rubyCmd.attrs[0][1], '');
    if (p2.kind === 'command') assert.equal(p2.attrs[0][1], '你已經逃不掉了喔。」');

    // Verify patched `.txt` inside `root.pfs.003` used strict glossary speaker + dialogue
    const patchedTxtHit = mergedAfter.merged.get('script/extra.txt')!;
    const patchedTxt = extractPfsEntryBytes(patchedTxtHit.archivePath, patchedTxtHit.entry, patchedTxtHit.xorKey)!.toString('utf8');
    assert.ok(patchedTxt.includes('[name エリザ 伊莉莎]'), `Expected [name エリザ 伊莉莎], got:\n${patchedTxt}`);
    assert.ok(patchedTxt.includes('「特別監視的時間到了喔。」'));
    assert.ok(patchedTxt.includes('[sel_text text="接受"]'));

    // Verify Lua hook was injected into `root.pfs.003`
    const patchedLuaHit = mergedAfter.merged.get('system/extend/script.lua')!;
    const patchedLua = extractPfsEntryBytes(patchedLuaHit.archivePath, patchedLuaHit.entry, patchedLuaHit.xorKey)!.toString('utf8');
    assert.ok(patchedLua.includes(ARTEMIS_FAPTOOL_LUA_MARKER));
    assert.ok(patchedLua.includes('ev_prison_01') || patchedLua.includes('scene_prison_01'));

    // 6. Novel PDF chapter builder must read directly from `.asb` inside `.pfs` with glossary speaker
    const novel = buildAdvNovelChapters(gameDir, translations, glossary);
    assert.equal(novel.engine, 'Artemis');
    assert.ok(novel.chapters.length >= 1);
    const allNovelBlocks = novel.chapters.flatMap((c) => c.blocks);
    assert.ok(
      allNovelBlocks.some((b) => b.kind === 'dialogue' && b.speaker === '伊莉莎' && b.text.includes('囚犯君')),
      'Novel PDF must render translated .asb dialogue with strict glossary speaker 伊莉莎',
    );

    // 7. Clean 1-click restore removes `root.pfs.003`
    const restored = restoreAdvGame(gameDir);
    assert.equal(restored.ok, true);
    assert.equal(fs.existsSync(path.join(gameDir, 'root.pfs.003')), false);
    assert.equal(fs.existsSync(path.join(gameDir, 'root.pfs')), true);

    // Sanity check processArtemisAsbBuffer directly on non-ASB buffer returns valid: false
    const bad = processArtemisAsbBuffer(Buffer.from('not asb'), 'extract');
    assert.equal(bad.valid, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v3.0.9 Artemis Chinese mojibake fix (system.ini UTF-8, Shift-JIS transcoding, bundled TC font replacement) + cross-engine ADV mobile remote-play font scaling', async () => {
  const { patchAdvGame, restoreAdvGame, needsAdvRepatch } = await import('./advParser');
  const { parseArtemisAsb } = await import('./artemisAsb');
  const { buildMergedArtemisPfsMap, extractPfsEntryBytes, writePfsArchive } = await import('./pfsArchive');
  const { patchArtemisSystemIni, patchArtemisTableFontAndScale } = await import('./localeFixer');
  const { DEFAULT_CONFIG, loadGameProfile, saveGameProfile } = await import('./configManager');

  // 1. Unit check patchArtemisSystemIni: strips UTF-8 BOM, converts Shift_JIS -> UTF-8, adds [WINDOWS] if absent
  const ini1 = patchArtemisSystemIni('\ufeff[GAME]\r\nTITLE = Test\r\n[WINDOWS]\r\nCHARSET = Shift_JIS\r\n');
  assert.equal(ini1.changed, true);
  assert.equal(ini1.patched.startsWith('\ufeff'), false);
  assert.ok(ini1.patched.includes('CHARSET = UTF-8'));
  assert.equal(/Shift_JIS/i.test(ini1.patched), false);

  const ini2 = patchArtemisSystemIni('[GAME]\r\nWIDTH = 1280\r\n');
  assert.equal(ini2.changed, true);
  assert.ok(ini2.patched.includes('[WINDOWS]'));
  assert.ok(ini2.patched.includes('CHARSET = UTF-8'));

  // 2. Unit check patchArtemisTableFontAndScale: JP font face replacement & size/linespace scaling
  const tblSample = `font = { face = "ＭＳ ゴシック", size = 24, spacemiddle = 8, width = 1280 }\n`;
  const tblPatched = patchArtemisTableFontAndScale(tblSample, { fontScalePct: 125, isFontTableFile: true });
  assert.equal(tblPatched.changed, true);
  assert.ok(tblPatched.patched.includes('Microsoft JhengHei'));
  assert.ok(tblPatched.patched.includes('size = 30'));
  assert.ok(tblPatched.patched.includes('spacemiddle = 10'));
  assert.ok(tblPatched.patched.includes('width = 1280'), 'Screen width must never be scaled');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-v309-adv-'));
  try {
    // Prepare mock Traditional Chinese font bytes
    const mockTcFontPath = path.join(tmpDir, 'NotoSansTC-Regular.otf');
    const mockTcFontBytes = Buffer.from('OTTO-MOCK-TRADITIONAL-CHINESE-FONT-BYTES-V309');
    fs.writeFileSync(mockTcFontPath, mockTcFontBytes);

    // 3. Artemis full end-to-end mojibake fix + 125% mobile font scaling + 1-click restore
    const artDir = path.join(tmpDir, 'PRISON_ACADEMIA_TEST');
    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(artDir, 'PRISON_ACADEMIA.exe'), Buffer.from('MZ\x90\x00'));

    // Build a Shift-JIS encoded `.asb` script and an untouched Shift-JIS `system/msg.iet` with font size=24
    // Shift-JIS bytes for `こんにちは` = 82 B1 82 F1 82 C9 82 BF 82 CD
    const sjisHelloBuf = Buffer.from([0x82, 0xb1, 0x82, 0xf1, 0x82, 0xc9, 0x82, 0xbf, 0x82, 0xcd]);
    const buildSjisAsb = (cmdName: string, attrs: Array<[string, Buffer]>): Buffer => {
      const parts: Buffer[] = [Buffer.from([0x41, 0x53, 0x42, 0x00, 0x00])];
      const pushU32 = (n: number) => {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(n >>> 0, 0);
        parts.push(b);
      };
      const pushRawStr = (raw: Buffer) => {
        pushU32(raw.length);
        parts.push(raw, Buffer.from([0x00]));
      };
      pushU32(1); // numItems = 1
      pushU32(0); // type = 0 (command)
      pushRawStr(Buffer.from(cmdName, 'ascii'));
      pushU32(1); // lineNumber = 1
      pushU32(attrs.length);
      for (const [k, vBytes] of attrs) {
        pushRawStr(Buffer.from(k, 'ascii'));
        pushRawStr(vBytes);
      }
      return Buffer.concat(parts);
    };

    const sjisScenarioAsb = buildSjisAsb('print', [['data', sjisHelloBuf]]);
    const sjisSystemMsgIet = buildSjisAsb('font', [
      ['face', Buffer.from('MS Gothic', 'ascii')],
      ['size', Buffer.from('24', 'ascii')],
      ['linespace', Buffer.from('8', 'ascii')],
      ['note', sjisHelloBuf],
    ]);
    const sjisLuaBuf = Buffer.concat([
      Buffer.from('-- ', 'ascii'),
      sjisHelloBuf,
      Buffer.from('\ninit = { font = { face = "Meiryo", size = 24 } }\n', 'ascii'),
    ]);

    writePfsArchive(
      path.join(artDir, 'root.pfs'),
      [
        { name: 'system.ini', data: Buffer.from('[WINDOWS]\r\nCHARSET = Shift_JIS\r\n', 'ascii') },
        { name: 'font/msgothic_sub.otf', data: Buffer.from('OLD-JP-ONLY-FONT-BYTES') },
        { name: 'system/table/list_windows.tbl', data: Buffer.from(tblSample, 'utf8') },
        { name: 'system/msg.iet', data: sjisSystemMsgIet },
        { name: 'system/extend/script.lua', data: sjisLuaBuf },
        { name: 'script/01.asb', data: sjisScenarioAsb },
      ],
      'pf8',
    );

    const artStats = patchAdvGame(
      artDir,
      { 'こんにちは': '你好，歡迎來到監獄學園！' },
      {
        createBackup: true,
        applyLocaleFix: true,
        enableCgUnlock: true,
        fontScalePct: 125,
        tcFontPath: mockTcFontPath,
      },
    );

    assert.equal(artStats.engine, 'Artemis');
    assert.equal(artStats.patch_pfs, 'root.pfs.000');
    assert.equal(artStats.artemis_system_ini_patched, true);
    assert.equal(artStats.artemis_fonts_replaced, 1);
    assert.equal(artStats.font_scale_pct, 125);
    assert.ok((artStats.artemis_shiftjis_transcoded || 0) >= 1);
    assert.equal(needsAdvRepatch(artDir), false);

    // Loose root `system.ini` & `font/msgothic_sub.otf` must be written without BOM / with TC font bytes
    const looseIniRaw = fs.readFileSync(path.join(artDir, 'system.ini'));
    assert.equal(looseIniRaw[0] === 0xef && looseIniRaw[1] === 0xbb && looseIniRaw[2] === 0xbf, false, 'system.ini must NOT have UTF-8 BOM');
    assert.ok(looseIniRaw.toString('utf8').includes('CHARSET = UTF-8'));
    assert.deepEqual(fs.readFileSync(path.join(artDir, 'font', 'msgothic_sub.otf')), mockTcFontBytes);

    // Verify merged PFS (`root.pfs` + `root.pfs.000`) has UTF-8 `system.ini`, TC font, scaled `.tbl`, UTF-8 scaled `system/msg.iet`, and Lua hook
    const mergedArt = buildMergedArtemisPfsMap([
      path.join(artDir, 'root.pfs'),
      path.join(artDir, 'root.pfs.000'),
    ]);
    const pfsIniHit = mergedArt.merged.get('system.ini')!;
    const pfsIniBytes = extractPfsEntryBytes(pfsIniHit.archivePath, pfsIniHit.entry, pfsIniHit.xorKey)!;
    assert.ok(pfsIniBytes.toString('utf8').includes('CHARSET = UTF-8'));

    const pfsFontHit = mergedArt.merged.get('font/msgothic_sub.otf')!;
    const pfsFontBytes = extractPfsEntryBytes(pfsFontHit.archivePath, pfsFontHit.entry, pfsFontHit.xorKey)!;
    assert.deepEqual(pfsFontBytes, mockTcFontBytes);

    const pfsTblHit = mergedArt.merged.get('system/table/list_windows.tbl')!;
    const pfsTblStr = extractPfsEntryBytes(pfsTblHit.archivePath, pfsTblHit.entry, pfsTblHit.xorKey)!.toString('utf8');
    assert.ok(pfsTblStr.includes('Microsoft JhengHei'));
    assert.ok(pfsTblStr.includes('size = 30'));

    const pfsIetHit = mergedArt.merged.get('system/msg.iet')!;
    const pfsIetBytes = extractPfsEntryBytes(pfsIetHit.archivePath, pfsIetHit.entry, pfsIetHit.xorKey)!;
    const reparsedIet = parseArtemisAsb(pfsIetBytes)!;
    assert.equal(reparsedIet.encoding, 'utf8', 'Untouched Shift-JIS system/msg.iet must be transcoded to UTF-8');
    assert.equal(reparsedIet.items[0].kind, 'command');
    if (reparsedIet.items[0].kind === 'command') {
      const attrMap = new Map(reparsedIet.items[0].attrs);
      assert.equal(attrMap.get('face'), 'Microsoft JhengHei');
      assert.equal(attrMap.get('size'), '30');
      assert.equal(attrMap.get('linespace'), '10');
      assert.equal(attrMap.get('note'), 'こんにちは');
    }

    const pfsLuaHit = mergedArt.merged.get('system/extend/script.lua')!;
    const pfsLuaStr = extractPfsEntryBytes(pfsLuaHit.archivePath, pfsLuaHit.entry, pfsLuaHit.xorKey)!.toString('utf8');
    assert.ok(pfsLuaStr.includes('FT_FONT_SCALE = 1.25'));

    // 1-click restore cleans up `root.pfs.000`, loose `system.ini`, and loose `font/msgothic_sub.otf`
    const artRestored = restoreAdvGame(artDir);
    assert.equal(artRestored.ok, true);
    assert.equal(fs.existsSync(path.join(artDir, 'root.pfs.000')), false);
    assert.equal(fs.existsSync(path.join(artDir, 'system.ini')), false);
    assert.equal(fs.existsSync(path.join(artDir, 'font', 'msgothic_sub.otf')), false);
    assert.equal(fs.existsSync(path.join(artDir, 'root.pfs')), true);

    // 4. KiriKiri 140% mobile font scaling + F9 live hotkey in Override.tjs
    const krDir = path.join(tmpDir, 'KiriKiriScaleTest');
    fs.mkdirSync(path.join(krDir, 'scenario'), { recursive: true });
    fs.writeFileSync(path.join(krDir, 'Game.exe'), Buffer.from('MZ\x90\x00'));
    fs.writeFileSync(path.join(krDir, 'scenario', 'first.ks'), 'おはよう。[p]\n', 'utf8');

    const krStats = patchAdvGame(
      krDir,
      { 'おはよう。': '早安。' },
      { createBackup: true, applyLocaleFix: true, enableCgUnlock: true, fontScalePct: 140 },
    );
    assert.equal(krStats.font_scale_pct, 140);
    const overrideRaw = fs.readFileSync(path.join(krDir, 'Override.tjs'));
    const overrideText = overrideRaw.subarray(2).toString('utf16le');
    assert.ok(overrideText.includes('global.__ft_fontScalePct = 140;'));
    assert.ok(overrideText.includes('0x78'), 'Override.tjs must bind VK_F9 (0x78) for live font scaling');
    assert.ok(overrideText.includes('__ft_cycleFontScale'));

    // 5. TyranoScript idempotent Config.tjs font scaling + restore
    const tyDir = path.join(tmpDir, 'TyranoScaleTest');
    fs.mkdirSync(path.join(tyDir, 'tyrano'), { recursive: true });
    fs.mkdirSync(path.join(tyDir, 'data', 'scenario'), { recursive: true });
    fs.mkdirSync(path.join(tyDir, 'data', 'system'), { recursive: true });
    fs.writeFileSync(path.join(tyDir, 'index.html'), '<title>TyranoTest</title>', 'utf8');
    fs.writeFileSync(path.join(tyDir, 'data', 'scenario', 'scene1.ks'), 'テスト会話[p]\n', 'utf8');
    fs.writeFileSync(
      path.join(tyDir, 'data', 'system', 'Config.tjs'),
      ';defaultFontSize = 24;\n;defaultLineSpacing = 8;\n',
      'utf8',
    );

    const tyStats1 = patchAdvGame(tyDir, { 'テスト会話': '測試對話' }, { fontScalePct: 140 });
    assert.equal(tyStats1.font_scale_pct, 140);
    const tyCfg1 = fs.readFileSync(path.join(tyDir, 'data', 'system', 'Config.tjs'), 'utf8');
    assert.ok(tyCfg1.includes(';defaultFontSize = 34;'));
    assert.ok(tyCfg1.includes(';defaultLineSpacing = 11;'));

    // Re-patching at 125% must scale from original 24/8 -> 30/10 (NEVER compound 34 * 1.25!)
    patchAdvGame(tyDir, { 'テスト会話': '測試對話' }, { fontScalePct: 125 });
    const tyCfg2 = fs.readFileSync(path.join(tyDir, 'data', 'system', 'Config.tjs'), 'utf8');
    assert.ok(tyCfg2.includes(';defaultFontSize = 30;'));
    assert.ok(tyCfg2.includes(';defaultLineSpacing = 10;'));

    const tyRestored = restoreAdvGame(tyDir);
    assert.equal(tyRestored.ok, true);
    const tyCfgRestored = fs.readFileSync(path.join(tyDir, 'data', 'system', 'Config.tjs'), 'utf8');
    assert.ok(tyCfgRestored.includes(';defaultFontSize = 24;'));

    // 6. Ren'Py `game/z_faptool_font_scale.rpy` creation, reset at 100%, and clean restore
    const rpDir = path.join(tmpDir, 'RenpyScaleTest');
    fs.mkdirSync(path.join(rpDir, 'game'), { recursive: true });
    fs.writeFileSync(path.join(rpDir, 'game', 'script.rpy'), 'label start:\n    "こんにちは"\n', 'utf8');

    const rpStats = patchAdvGame(rpDir, { 'こんにちは': '你好' }, { fontScalePct: 140 });
    assert.equal(rpStats.font_scale_pct, 140);
    const rpScaleFile = path.join(rpDir, 'game', 'z_faptool_font_scale.rpy');
    assert.equal(fs.existsSync(rpScaleFile), true);
    assert.ok(fs.readFileSync(rpScaleFile, 'utf8').includes('_ft_scale = 1.40'));

    patchAdvGame(rpDir, { 'こんにちは': '你好' }, { fontScalePct: 100 });
    assert.equal(fs.existsSync(rpScaleFile), false, 'Resetting RenPy font scale to 100% must remove override .rpy');

    patchAdvGame(rpDir, { 'こんにちは': '你好' }, { fontScalePct: 125 });
    assert.equal(fs.existsSync(rpScaleFile), true);
    const rpRestored = restoreAdvGame(rpDir);
    assert.equal(rpRestored.ok, true);
    assert.equal(fs.existsSync(rpScaleFile), false);

    // 7. Config & per-game profile persistence + Web UI wiring & syntax verification
    assert.equal(DEFAULT_CONFIG.adv_font_scale, 100);
    saveGameProfile(krDir, { adv_font_scale: 135 });
    const loadedProf = loadGameProfile(krDir);
    assert.equal(loadedProf.adv_font_scale, 135);

    const webUi = readModularWebUi();
    assert.ok(webUi.combined.includes('id="adv_font_scale"'));
    assert.ok(webUi.combined.includes('setAdvFontScale(125)'));
    assert.ok(webUi.combined.includes('手機推薦 125%'));
    for (const [fname, code] of webUi.jsFiles) {
      assert.doesNotThrow(() => new Function(code), `Modular script ${fname} must compile cleanly`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v3.0.10 Artemis boot crash fix: plain-text Shift-JIS .iet (0x81 0x5B [lua] corruption), .lub bytecode protection, Lua 5.1 return-safe hook injection, and v8->v9 auto-repatch', async () => {
  const { patchAdvGame, restoreAdvGame, needsAdvRepatch, ADV_BACKUP_DIR_NAME, CURRENT_ADV_PATCH_VERSION } = await import('./advParser');
  const { buildMergedArtemisPfsMap, extractPfsEntryBytes, writePfsArchive } = await import('./pfsArchive');
  const { injectArtemisLuaHookSafely, isArtemisPureReturnDataLua, patchArtemisPlainIetFontTags } = await import('./localeFixer');

  assert.ok(CURRENT_ADV_PATCH_VERSION >= 10);

  // 1. Lua 5.1 return-safe hook injection & pure return-table detection
  assert.equal(isArtemisPureReturnDataLua('-- comment\nreturn {\n  "system/adv/var",\n}\n'), true);
  assert.equal(isArtemisPureReturnDataLua('function init_all() end\nreturn true\n'), false);

  const injectedBeforeReturn = injectArtemisLuaHookSafely(
    'function boot()\n  return 1\nend\n\nreturn true\n',
    '-- [FapTool Artemis QoL Hook]\npcall(function() end)\n',
  );
  const hookPos = injectedBeforeReturn.indexOf('-- [FapTool Artemis QoL Hook]');
  const finalReturnPos = injectedBeforeReturn.lastIndexOf('return true');
  assert.ok(hookPos >= 0 && finalReturnPos > hookPos, 'Hook MUST be injected BEFORE top-level return statement for Lua 5.1');

  // 2. Plain-text .iet font tag patcher preserves [lua]...[/lua] untouched
  const ietSample = '[font face="MS Gothic" size="24" linespace="8"]\n[lua]\nlocal size = 16\nlocal face = "MS Gothic"\n[/lua]\n';
  const ietRes = patchArtemisPlainIetFontTags(ietSample, { fontScalePct: 125 });
  assert.equal(ietRes.changed, true);
  assert.ok(ietRes.patched.includes('[font face="Microsoft JhengHei" size="30" linespace="10"]'));
  assert.ok(ietRes.patched.includes('local size = 16'), 'Lua code inside [lua]...[/lua] must NEVER be modified');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-v3010-artemis-boot-'));
  try {
    const gameDir = path.join(tmpDir, 'PRISON_ACADEMIA_BOOT');
    fs.mkdirSync(gameDir, { recursive: true });
    fs.writeFileSync(path.join(gameDir, 'PRISON_ACADEMIA.exe'), Buffer.from('MZ\x90\x00'));

    // Exact reproduction of PRISON_ACADEMIA's plain-text Shift-JIS `system/first.iet`:
    // Shift-JIS bytes for `登録` (93 6F 98 5E) and `右クリックメニュー` ending in `ー` (81 5B -> ASCII '['!)
    const sjisRegister = Buffer.from([0x93, 0x6f, 0x98, 0x5e]); // 登録
    const sjisMenu = Buffer.from([0x89, 0x45, 0x83, 0x4e, 0x83, 0x8a, 0x83, 0x62, 0x83, 0x4e, 0x83, 0x81, 0x83, 0x6a, 0x83, 0x85, 0x81, 0x5b]); // 右クリックメニュー
    const sjisPlainFirstIet = Buffer.concat([
      Buffer.from('[font face="MS Gothic" size="24"]\r\n[lua]\r\n-- lua', 'ascii'),
      sjisRegister,
      Buffer.from('\r\nlocal t = {\r\n  "system/adv/var",\r\n  "system/ui/menu", -- ', 'ascii'),
      sjisMenu,
      Buffer.from('\r\n}\r\n[/lua]\r\n', 'ascii'),
    ]);

    // Compiled Lua 5.1 bytecode `.lub` MUST NEVER be corrupted
    const mockLubBytes = Buffer.from([0x1b, 0x4c, 0x75, 0x61, 0x51, 0x00, 0x01, 0x04, 0x04, 0x04, 0x08, 0x00, 0x93, 0x6f]);

    // Generic logic Lua (`system/adv/var.lua`) with Shift-JIS comment AND `local size = 16`
    const sjisVarLua = Buffer.concat([
      Buffer.from('-- ', 'ascii'),
      sjisRegister,
      Buffer.from('\r\nlocal size = 16\r\nfunction var_init() return size end\r\n', 'ascii'),
    ]);

    // Pure `return { ... }` data Lua at `system/extend/script.lua` (must be skipped for hook injection)
    const sjisPureReturnLua = Buffer.concat([
      Buffer.from('-- ', 'ascii'),
      sjisRegister,
      Buffer.from('\r\nreturn {\r\n  "system/adv/var",\r\n}\r\n', 'ascii'),
    ]);

    // Executable bootstrap Lua at `system/adv/main.lua` ending in top-level `return true`
    const sjisMainLua = Buffer.concat([
      Buffer.from('-- ', 'ascii'),
      sjisMenu,
      Buffer.from('\r\nfunction adv_boot() end\r\nreturn true\r\n', 'ascii'),
    ]);

    // Untouched Shift-JIS `.ipt` & `.ini` files inside `root.pfs`
    const sjisIpt = Buffer.concat([
      Buffer.from('-- ', 'ascii'),
      sjisMenu,
      Buffer.from('\r\nipt = { mode = "cut" }\r\n', 'ascii'),
    ]);

    writePfsArchive(
      path.join(gameDir, 'root.pfs'),
      [
        { name: 'system/system.ini', data: Buffer.from('[GAME]\r\nBOOT = system/first.iet\r\n[WINDOWS]\r\nCHARSET = Shift_JIS\r\n', 'ascii') },
        { name: 'system/first.iet', data: sjisPlainFirstIet },
        { name: 'system/adv/csv.lub', data: mockLubBytes },
        { name: 'system/adv/var.lua', data: sjisVarLua },
        { name: 'system/extend/script.lua', data: sjisPureReturnLua },
        { name: 'system/adv/main.lua', data: sjisMainLua },
        { name: 'image/ui.ipt', data: sjisIpt },
      ],
      'pf8',
    );

    // Simulate a previous v3.0.9 (`version: 8`) manifest -> must flag needsAdvRepatch = true
    const backupDir = path.join(gameDir, ADV_BACKUP_DIR_NAME);
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(
      path.join(backupDir, 'manifest.json'),
      JSON.stringify({ version: 8, engine: 'Artemis', createdFiles: [], patchedFiles: [], createdDirs: [] }),
      'utf8',
    );
    assert.equal(needsAdvRepatch(gameDir), true, 'v3.0.9 (version 8) Artemis patch must trigger automatic v9 repatch');

    const stats = patchAdvGame(gameDir, {}, { createBackup: true, applyLocaleFix: true, enableCgUnlock: true, fontScalePct: 125 });
    assert.equal(stats.engine, 'Artemis');
    assert.equal(stats.artemis_system_ini_patched, true);
    assert.equal(needsAdvRepatch(gameDir), false);

    const merged = buildMergedArtemisPfsMap([
      path.join(gameDir, 'root.pfs'),
      path.join(gameDir, 'root.pfs.000'),
    ]);

    // 1. Plain-text `system/first.iet` MUST be valid UTF-8 (no Shift-JIS 0x81 0x5B corruption!) without BOM
    const firstIetHit = merged.merged.get('system/first.iet')!;
    assert.equal(path.basename(firstIetHit.archivePath), 'root.pfs.000');
    const firstIetBytes = extractPfsEntryBytes(firstIetHit.archivePath, firstIetHit.entry, firstIetHit.xorKey)!;
    assert.equal(firstIetBytes[0] === 0xef && firstIetBytes[1] === 0xbb && firstIetBytes[2] === 0xbf, false);
    const firstIetText = new TextDecoder('utf-8', { fatal: true }).decode(firstIetBytes);
    assert.ok(firstIetText.includes('-- lua登録'));
    assert.ok(firstIetText.includes('右クリックメニュー'));
    assert.ok(firstIetText.includes('[font face="Microsoft JhengHei" size="30"]'));
    assert.ok(firstIetText.includes('[lua]') && firstIetText.includes('[/lua]'));

    // 2. Compiled Lua bytecode `system/adv/csv.lub` MUST remain untouched in original `root.pfs`
    const lubHit = merged.merged.get('system/adv/csv.lub')!;
    assert.equal(path.basename(lubHit.archivePath), 'root.pfs', '.lub bytecode must NEVER be modified or repacked');
    assert.deepEqual(extractPfsEntryBytes(lubHit.archivePath, lubHit.entry, lubHit.xorKey), mockLubBytes);

    // 3. Generic logic `system/adv/var.lua` MUST be UTF-8 AND keep `local size = 16` untouched
    const varLuaHit = merged.merged.get('system/adv/var.lua')!;
    const varLuaText = new TextDecoder('utf-8', { fatal: true }).decode(
      extractPfsEntryBytes(varLuaHit.archivePath, varLuaHit.entry, varLuaHit.xorKey)!,
    );
    assert.ok(varLuaText.includes('-- 登録'));
    assert.ok(varLuaText.includes('local size = 16'), 'Generic logic Lua variable size=16 must NEVER be scaled');

    // 4. Pure `return { ... }` `system/extend/script.lua` MUST be UTF-8 without hook injected after return
    const pureRetHit = merged.merged.get('system/extend/script.lua')!;
    const pureRetText = new TextDecoder('utf-8', { fatal: true }).decode(
      extractPfsEntryBytes(pureRetHit.archivePath, pureRetHit.entry, pureRetHit.xorKey)!,
    );
    assert.ok(pureRetText.includes('-- 登録'));
    assert.equal(pureRetText.includes('FapTool Artemis Traditional Chinese Font'), false, 'Pure return-table Lua must not receive hook');

    // 5. `system/adv/main.lua` receives hook BEFORE `return true` and is valid UTF-8 (and idempotent on re-injection)
    const mainLuaHit = merged.merged.get('system/adv/main.lua')!;
    const mainLuaText = new TextDecoder('utf-8', { fatal: true }).decode(
      extractPfsEntryBytes(mainLuaHit.archivePath, mainLuaHit.entry, mainLuaHit.xorKey)!,
    );
    assert.ok(mainLuaText.includes('右クリックメニュー'));
    assert.ok(mainLuaText.indexOf('FapTool Artemis Traditional Chinese Font') > 0);
    assert.ok(mainLuaText.indexOf('FapTool Artemis Traditional Chinese Font') < mainLuaText.lastIndexOf('return true'));
    const reInjected = injectArtemisLuaHookSafely(mainLuaText, '-- FapTool Artemis Traditional Chinese Font, Glossary & Safe CG Unlock Hook\npcall(function() end)\n-- [/FapTool Artemis Hook]\n');
    assert.ok(reInjected.includes('return true'), 'Re-injecting Artemis hook must preserve trailing top-level return statement');
    assert.ok(reInjected.indexOf('FapTool Artemis Traditional Chinese Font') < reInjected.lastIndexOf('return true'));

    // 6. Shift-JIS `image/ui.ipt` and `system/system.ini` are both transcoded cleanly to UTF-8
    const iptHit = merged.merged.get('image/ui.ipt')!;
    const iptText = new TextDecoder('utf-8', { fatal: true }).decode(
      extractPfsEntryBytes(iptHit.archivePath, iptHit.entry, iptHit.xorKey)!,
    );
    assert.ok(iptText.includes('右クリックメニュー'));

    const sysIniHit = merged.merged.get('system/system.ini')!;
    const sysIniText = extractPfsEntryBytes(sysIniHit.archivePath, sysIniHit.entry, sysIniHit.xorKey)!.toString('utf8');
    assert.ok(sysIniText.includes('BOOT = system/first.iet'));
    assert.ok(sysIniText.includes('CHARSET = UTF-8'));

    // 7. 1-click restore cleanly removes generated files
    const restored = restoreAdvGame(gameDir);
    assert.equal(restored.ok, true);
    assert.equal(fs.existsSync(path.join(gameDir, 'root.pfs.000')), false);
    assert.equal(fs.existsSync(path.join(gameDir, 'system', 'system.ini')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v3.0.11 fixes: ADV DWM video capture, KiriKiri playvideo/title2 image fallback, RPGM browser require shim, and Artemis black-screen root causes', async () => {
  const vm = await import('node:vm');
  const { buildWindowsCapturePowerShellScript } = await import('./remoteDesktopStream');
  const {
    buildKiriKiriTcFontOverrideTjs,
    scanKiriKiriCgFlagsFromScripts,
    decodeShiftJisLuaSafe,
    hasTopLevelLuaReturn,
    injectArtemisLuaHookSafely,
    buildArtemisQolLuaHook,
  } = await import('./localeFixer');
  const { renderSaveSyncBridgeJs } = await import('./saveSync');
  const { buildArtemisAsbBuffer, parseArtemisAsb, patchArtemisAsbFontAndScale } = await import('./artemisAsb');
  const { patchAdvGame, needsAdvRepatch, ADV_BACKUP_DIR_NAME, CURRENT_ADV_PATCH_VERSION } = await import('./advParser');
  const { buildMergedArtemisPfsMap, extractPfsEntryBytes, writePfsArchive } = await import('./pfsArchive');

  assert.ok(CURRENT_ADV_PATCH_VERSION >= 10);

  // ── 1. ADV remote streaming DWM-first CaptureBlt video capture ──
  const psScript = buildWindowsCapturePowerShellScript(['C:\\Game'], ['game'], 'Game', {
    fps: 12,
    quality: 75,
    maxWidth: 1280,
  });
  assert.ok(psScript.includes('SetProcessDpiAwarenessContext'), 'Must enable PerMonitorAwareV2 DPI awareness');
  assert.ok(psScript.includes('IsWindowUnobstructedOnScreen'), 'Must check Z-order obstruction before DWM screen copy');
  assert.ok(psScript.includes('CopyPixelOperation.CaptureBlt'), 'Must use SourceCopy | CaptureBlt for DirectShow/VMR/EVR video + layered text overlays');
  assert.ok(psScript.includes('HasVisibleVideoChildWindow'), 'Must detect DirectShow/ActiveMovie/VMR child video windows');
  assert.ok(psScript.includes('IsVideoStageBlackWithUi'), 'Must detect black video stage with bright bottom dialogue text');

  // ── 2. KiriKiri: parameterless [playvideo] + first.ks:272 [image storage="title2"] fallback + title_bg CG protection ──
  const scannedKk = scanKiriKiriCgFlagsFromScripts([
    {
      name: 'first.ks',
      content: [
        '@image storage="&\'title\' + (sf.clear + 1)"',
        '@if exp="sf.title_bg == 1"',
        '@eval exp="sf.cg_01 = 1"',
        '@eval exp="sf.title_num = 2"',
        '@endif',
      ].join('\n'),
    },
  ]);
  assert.ok(scannedKk.some((f) => f.key === 'cg_01'), 'Real CG flag must still be scanned');
  assert.equal(scannedKk.some((f) => f.key === 'clear' || f.key === 'title_bg' || f.key === 'title_num'), false, 'Title/bg selector sf variables MUST be excluded from F8 CG unlock');

  const overrideTjs = buildKiriKiriTcFontOverrideTjs({
    enableCgUnlock: true,
    cgFlags: scannedKk,
  });
  // Convert TJS2 subset syntax cleanly to JS to execute real runtime assertions in Node VM
  const tjsToJs = (code: string): string =>
    code
      .replace(/%\[\s*\]/g, '{}')
      .replace(/\}\s*incontextof\s+([A-Za-z0-9_.]+)/g, '}.bind($1)')
      .replace(/\binvalidate\s+([A-Za-z0-9_.]+)\s*;/g, '($1 = undefined);')
      .replace(/\b([A-Za-z0-9_.\[\]]+)\s+instanceof\s+"(Array|Dictionary)"/g, '(Array.isArray($1) ? "Array" === "$2" : typeof $1 === "object" && "Dictionary" === "$2")')
      .replace(/\bvoid\b/g, 'undefined')
      .replace(/typeof\s+([A-Za-z0-9_.\[\]"']+)\s*(==|!=)\s*"String"/g, 'typeof $1 $2= "string"')
      .replace(/typeof\s+([A-Za-z0-9_.\[\]"']+)\s*(==|!=)\s*"Object"/g, 'typeof $1 $2= "object"')
      .replace(/typeof\s+([A-Za-z0-9_.\[\]"']+)\s*!=\s*"undefined"/g, 'typeof $1 !== "undefined"')
      .replace(/typeof\s+([A-Za-z0-9_.\[\]"']+)\s*==\s*"undefined"/g, 'typeof $1 === "undefined"')
      .replace(/([A-Za-z0-9_.\[\]"']+)\.count\b/g, '$1.length')
      .replace(/\.substring\(/g, '.substr(');

  let playvideoCalled = 0;
  const imageCalls: string[] = [];
  const existingStorages = new Set(['title.png', 'title1.tlg']);
  const mockKag = {
    sflags: { cg_01: 0 },
    tagHandlers: {
      playvideo: (elm: Record<string, unknown> | undefined) => {
        playvideoCalled++;
        return elm?.storage ? 1 : 2;
      },
      image: (elm: Record<string, unknown> | undefined) => {
        const st = String(elm?.storage || '');
        imageCalls.push(st);
        if (st === 'title2') {
          throw new Error('file://./data.xp3>title2 について適切な拡張子を持ったファイルを見つけられませんでした');
        }
        return 7;
      },
    },
  };
  const kkSandbox: Record<string, unknown> = {
    global: {} as Record<string, unknown>,
    kag: mockKag,
    Storages: {
      isExistentStorage: (p: string) => existingStorages.has(String(p).toLowerCase()),
    },
  };
  kkSandbox.global = kkSandbox;
  vm.runInNewContext(
    `
    Array.prototype.assign = function(dic) {
      this.length = 0;
      if (!dic) return;
      var keys = Object.keys(dic);
      for (var i = 0; i < keys.length; i++) this.push(keys[i], dic[keys[i]]);
    };
    `,
    kkSandbox,
  );
  vm.runInNewContext(tjsToJs(overrideTjs), kkSandbox);
  // Invoke the startup hook installers just like KiriKiri's continuous handler does once kag exists
  (kkSandbox.__ft_applyKagTcFonts as () => void)();
  (kkSandbox.__ft_guardEmptyMediaTags as () => void)();

  // Parameterless [playvideo] (after [openvideo]) MUST execute, NOT return 0!
  assert.equal(mockKag.tagHandlers.playvideo(undefined), 2, 'Parameterless [playvideo] must NOT be blocked');
  assert.equal(mockKag.tagHandlers.playvideo({}), 2, '[playvideo] with void storage must NOT be blocked');
  assert.equal(playvideoCalled, 2);
  // Explicit empty string storage="" is still safely skipped
  assert.equal(mockKag.tagHandlers.playvideo({ storage: '' }), 0);
  assert.equal(playvideoCalled, 2);

  // [image storage="title2"] error must automatically fall back to existing `title.png` (as `title`) without throwing!
  const imgResult = mockKag.tagHandlers.image({ storage: 'title2', layer: 'base' });
  assert.equal(imgResult, 0, '[image storage="title2"] must recover cleanly via title fallback');
  assert.deepEqual(imageCalls, ['title2', 'title']);

  // ── 3. RPG Maker MV/MZ browser play `require` / `process` shim (DRS_AllDataExtractor.js crash fix) ──
  const bridgeJs = renderSaveSyncBridgeJs('g1', 'MZ');
  const mockGameHttpFiles: Record<string, string> = {
    '/game/005b84c44f/data/System.json': JSON.stringify({ gameTitle: '操心の魔導具', locale: 'ja_JP' }),
    '/game/005b84c44f/data/Items.json': JSON.stringify([null, { id: 1, name: '魔導具' }]),
  };
  class MockXMLHttpRequest {
    status = 404;
    responseText = '';
    private _url = '';
    open(_method: string, url: string) {
      this._url = url;
    }
    send() {
      if (Object.prototype.hasOwnProperty.call(mockGameHttpFiles, this._url)) {
        this.status = 200;
        this.responseText = mockGameHttpFiles[this._url];
      } else {
        this.status = 404;
        this.responseText = '';
      }
    }
  }
  const browserSandbox: Record<string, unknown> = {
    window: {} as Record<string, unknown>,
    addEventListener: () => {},
    document: { addEventListener: () => {} },
    navigator: {},
    location: { protocol: 'http:', host: '127.0.0.1:3000', pathname: '/game/005b84c44f/index.html' },
    XMLHttpRequest: MockXMLHttpRequest,
    TextEncoder,
    Uint8Array,
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    setInterval: () => 0,
    setTimeout: () => 0,
    console,
  };
  browserSandbox.window = browserSandbox;
  browserSandbox.self = browserSandbox;
  browserSandbox.globalThis = browserSandbox;
  vm.runInNewContext(bridgeJs, browserSandbox);

  // Simulate DRS_AllDataExtractor.js top-level `require('fs')`, `getJson` (`JSON.parse(fs.readFileSync(p))` with NO encoding arg!)
  const drsProbe = vm.runInNewContext(
    `(function() {
      var fs = require('fs');
      var path = require('path');
      var base = path.dirname(process.mainModule.filename);
      var sysPath = path.join(base, 'data', 'System.json');
      var itemsPath = path.join(base, 'www', 'data', 'Items.json');
      var missingObjPath = path.join(base, 'data', 'CustomMissing.json');
      var missingArrPath = path.join(base, 'data', 'Actors.json');
      var out = path.join(base, 'data', 'extract.json');
      var existsBefore = fs.existsSync(out);
      var sysExists = fs.existsSync(sysPath);
      var rawSysBuf = fs.readFileSync(sysPath); // NO encoding arg, just like DRS_AllDataExtractor.js:130!
      var sysObj = JSON.parse(rawSysBuf);
      var itemsArr = JSON.parse(fs.readFileSync(itemsPath));
      var missingObj = JSON.parse(fs.readFileSync(missingObjPath));
      var missingArr = JSON.parse(fs.readFileSync(missingArrPath));
      fs.writeFileSync(out, JSON.stringify({ ok: 1 }));
      var roundTrip = JSON.parse(fs.readFileSync(out));
      var isNwjs = (typeof require === 'function' && typeof process === 'object');
      return {
        base: base,
        out: out,
        existsBefore: existsBefore,
        sysExists: sysExists,
        rawBufIsUint8: rawSysBuf instanceof Uint8Array,
        sysTitle: sysObj.gameTitle,
        item1Name: itemsArr[1] && itemsArr[1].name,
        missingObjKeys: Object.keys(missingObj).length,
        missingArrIsArr: Array.isArray(missingArr),
        roundTripOk: roundTrip.ok,
        isNwjs: isNwjs,
        procType: typeof process
      };
    })()`,
    browserSandbox,
  );
  assert.equal(drsProbe.existsBefore, false);
  assert.equal(drsProbe.sysExists, true, 'fs.existsSync must find real game data/System.json over same-origin HTTP');
  assert.equal(drsProbe.rawBufIsUint8, true, 'fs.readFileSync without encoding must return Buffer-like Uint8Array');
  assert.equal(drsProbe.sysTitle, '操心の魔導具', 'JSON.parse(fs.readFileSync(path)) without encoding must parse real System.json!');
  assert.equal(drsProbe.item1Name, '魔導具', 'MV www/ prefix fallback must read real Items.json');
  assert.equal(drsProbe.missingObjKeys, 0, 'Missing .json must safely parse to {} instead of SyntaxError');
  assert.equal(drsProbe.missingArrIsArr, true, 'Missing RPGM DB array .json must safely parse to []');
  assert.equal(drsProbe.roundTripOk, 1, 'In-memory writeFileSync -> readFileSync round-trip must succeed');
  assert.equal(drsProbe.isNwjs, false, 'Utils.isNwjs() MUST remain false in browser mode!');
  assert.equal(drsProbe.procType, 'function');
  assert.ok(String(drsProbe.out).endsWith('/data/extract.json'));

  // Pre-existing NW.js require MUST NOT be overwritten
  const realReq = () => ({ sentinel: 42 });
  const nwSandbox: Record<string, unknown> = {
    window: {} as Record<string, unknown>,
    addEventListener: () => {},
    require: realReq,
    process: { versions: { nw: '0.48.0' } },
    document: { addEventListener: () => {} },
    navigator: {},
    location: { protocol: 'file:', host: '', pathname: '/index.html' },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    setInterval: () => 0,
    setTimeout: () => 0,
    console,
  };
  nwSandbox.window = nwSandbox;
  nwSandbox.self = nwSandbox;
  nwSandbox.globalThis = nwSandbox;
  vm.runInNewContext(bridgeJs, nwSandbox);
  assert.equal(nwSandbox.require, realReq, 'Real NW.js window.require must remain untouched');

  // ── 4. Artemis Engine black-screen fixes ──
  // 4a. Shift-JIS 0x5C (ダメ文字) Lua-safe decoder: `"機能\"` -> `"機能"`, `"表\n"` -> `"表\n"`, `"C:\\test"` preserved
  const sjisDameLua = Buffer.concat([
    Buffer.from('local label = "', 'ascii'),
    Buffer.from([0x8b, 0x40, 0x94, 0x5c, 0x5c]), // 機能\ (escaped 5C before closing ")
    Buffer.from('"\nlocal multiline = "', 'ascii'),
    Buffer.from([0x95, 0x5c, 0x5c, 0x5c, 0x6e]), // 表\n (escaped 5C + \n)
    Buffer.from('"\nlocal winpath = "C:\\\\test\\\\a"\n-- ', 'ascii'),
    Buffer.from([0x8b, 0x40, 0x94, 0x5c]), // comment 機能 (no extra backslash)
    Buffer.from('\n', 'ascii'),
  ]);
  const decodedSafe = decodeShiftJisLuaSafe(sjisDameLua);
  assert.ok(decodedSafe.includes('local label = "機能"'), `Expected valid closed string "機能", got: ${decodedSafe}`);
  assert.ok(decodedSafe.includes('local multiline = "表\\n"'), `Expected "表\\n", got: ${decodedSafe}`);
  assert.ok(decodedSafe.includes('local winpath = "C:\\\\test\\\\a"'), 'ASCII double backslash must be preserved');
  assert.ok(decodedSafe.includes('-- 機能'));

  // 4b. Multi-line `return { ... }` + trailing block comment `--[[ ... ]]` hook injection
  const multiRetLua = 'local M = {}\nfunction M.foo()\n  do\n    local x = 1\n  end\n  return 1\nend\nreturn {\n  a = 1,\n  b = 2,\n}\n--[[ trailing ]]\n';
  assert.equal(hasTopLevelLuaReturn(multiRetLua), true);
  const injectedMulti = injectArtemisLuaHookSafely(multiRetLua, '-- FapTool Artemis Traditional Chinese Font, Glossary & Safe CG Unlock Hook\npcall(function() end)\n-- [/FapTool Artemis Hook]\n');
  assert.ok(
    injectedMulti.indexOf('FapTool Artemis Traditional Chinese Font') < injectedMulti.indexOf('return {'),
    'Hook MUST be inserted BEFORE multi-line top-level `return {`',
  );

  // 4c. Artemis QoL hook must NOT call e:tag{"keyconfig", ...}, must NOT wrap _G.e.tag, and must NOT clobber bare "gothic"/"mincho"
  const hookCode = buildArtemisQolLuaHook({ enableCgUnlock: true, fontScalePct: 125, nameGlossary: { 'アリス': '愛麗絲' } });
  const hookCodeNoComments = hookCode
    .split('\n')
    .filter((ln) => !ln.trim().startsWith('--'))
    .join('\n');
  assert.equal(hookCodeNoComments.includes('e:tag{"keyconfig"'), false, 'Must NEVER call e:tag{"keyconfig", role=string} (overwrites role 0)');
  assert.equal(hookCodeNoComments.includes('_G.e.tag ='), false, 'Must NEVER monkey-patch C++ _G.e.tag coroutine boundary');
  assert.equal(hookCodeNoComments.includes('string.find(low, "gothic"'), false, 'Must NEVER match bare logical font ID "gothic"');
  assert.equal(hookCodeNoComments.includes('string.find(low, "mincho"'), false, 'Must NEVER match bare logical font ID "mincho"');

  // 4d. patchArtemisAsbFontAndScale preserves logical `font="gothic"` & trailingBytes while replacing `MS Gothic`
  const asbWithTrailing = buildArtemisAsbBuffer(
    [
      { kind: 'command', name: 'font', lineNumber: 1, attrs: [['font', 'gothic'], ['face', 'MS Gothic'], ['size', '24']] },
    ],
    Buffer.from([0xde, 0xad, 0xbe, 0xef]),
  );
  const patchedAsb = patchArtemisAsbFontAndScale(asbWithTrailing, { fontScalePct: 125, tcFontFace: 'Microsoft JhengHei' });
  assert.equal(patchedAsb.changed, true);
  const reparsedAsb = parseArtemisAsb(patchedAsb.buffer)!;
  assert.deepEqual(reparsedAsb.trailingBytes, Buffer.from([0xde, 0xad, 0xbe, 0xef]), 'Trailing ASB bytes must be preserved losslessly');
  assert.equal((reparsedAsb.items[0] as { attrs: Array<[string, string]> }).attrs[0][1], 'gothic', 'Logical font ID "gothic" must NEVER be overwritten');
  assert.equal((reparsedAsb.items[0] as { attrs: Array<[string, string]> }).attrs[1][1], 'Microsoft JhengHei');
  assert.equal((reparsedAsb.items[0] as { attrs: Array<[string, string]> }).attrs[2][1], '30');

  // 4e. Full Artemis patchAdvGame end-to-end: Shift-JIS 0x5C Lua, CFF OTF skipped for TTF slot + stale font cleanup, csv untouched, v9->v10 auto-repatch
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-v3011-artemis-'));
  try {
    const gameDir = path.join(tmpDir, 'PRISON_V3011');
    fs.mkdirSync(path.join(gameDir, 'font'), { recursive: true });
    fs.writeFileSync(path.join(gameDir, 'PRISON_ACADEMIA.exe'), Buffer.from('MZ\x90\x00'));

    // Mock CFF `.otf` font (must NOT overwrite `.ttf` slot!)
    const mockOtfPath = path.join(tmpDir, 'NotoSansTC-Regular.otf');
    fs.writeFileSync(mockOtfPath, Buffer.concat([Buffer.from('OTTO', 'ascii'), Buffer.alloc(64, 0x22)]));

    // Simulate stale v3.0.10 loose `font/faptool_tc.otf` & `font/main.ttf` from manifest v9
    fs.writeFileSync(path.join(gameDir, 'font', 'faptool_tc.otf'), Buffer.from('STALE-OTF'));
    fs.writeFileSync(path.join(gameDir, 'font', 'main.ttf'), Buffer.from('STALE-TTF'));
    const backupDir = path.join(gameDir, ADV_BACKUP_DIR_NAME);
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(
      path.join(backupDir, 'manifest.json'),
      JSON.stringify({
        version: 9,
        engine: 'Artemis',
        createdFiles: ['font/faptool_tc.otf', 'font/main.ttf'],
        patchedFiles: [],
        createdDirs: [],
      }),
      'utf8',
    );
    assert.equal(needsAdvRepatch(gameDir), true, 'v3.0.10 (version 9) patch must trigger automatic v10 repatch');

    const sjisCsvBytes = Buffer.concat([Buffer.from('id,', 'ascii'), Buffer.from([0x96, 0xbc, 0x91, 0x4f]), Buffer.from('\r\n', 'ascii')]); // id,名前
    writePfsArchive(
      path.join(gameDir, 'root.pfs'),
      [
        { name: 'system.ini', data: Buffer.from('[WINDOWS]\r\nCHARSET = Shift_JIS\r\n', 'ascii') },
        { name: 'font/main.ttf', data: Buffer.concat([Buffer.from([0x00, 0x01, 0x00, 0x00]), Buffer.alloc(32, 0x11)]) },
        { name: 'system/table/list_se.tbl', data: Buffer.from('se = { size = 24 }\n', 'ascii') },
        { name: 'system/table/list_windows.tbl', data: Buffer.from('mw = { face = "MS Gothic", size = 24 }\n', 'ascii') },
        { name: 'system/data.csv', data: sjisCsvBytes },
        { name: 'system/ui/menu.lua', data: sjisDameLua },
        { name: 'system/adv/main.lua', data: Buffer.from(multiRetLua, 'utf8') },
        { name: 'system/macro.lua', data: Buffer.from('function macro_ready() end\n', 'utf8') },
      ],
      'pf8',
    );

    const stats = patchAdvGame(gameDir, {}, {
      createBackup: true,
      applyLocaleFix: true,
      enableCgUnlock: true,
      fontScalePct: 125,
      tcFontPath: mockOtfPath,
    });
    assert.equal(stats.artemis_fonts_replaced, undefined, 'CFF .otf must NOT overwrite .ttf font slot');
    assert.equal(fs.existsSync(path.join(gameDir, 'font', 'faptool_tc.otf')), false, 'Stale v3.0.10 loose font/faptool_tc.otf must be auto-cleaned');
    assert.equal(fs.existsSync(path.join(gameDir, 'font', 'main.ttf')), false, 'Stale v3.0.10 loose font/main.ttf must be auto-cleaned');
    assert.equal(needsAdvRepatch(gameDir), false);

    const merged = buildMergedArtemisPfsMap([
      path.join(gameDir, 'root.pfs'),
      path.join(gameDir, 'root.pfs.000'),
    ]);

    // `system/ui/menu.lua` must be valid UTF-8 with `"機能"` cleanly unescaped!
    const menuHit = merged.merged.get('system/ui/menu.lua')!;
    const menuText = new TextDecoder('utf-8', { fatal: true }).decode(
      extractPfsEntryBytes(menuHit.archivePath, menuHit.entry, menuHit.xorKey)!,
    );
    assert.ok(menuText.includes('local label = "機能"'), 'Shift-JIS 0x5C Lua string must transcode cleanly without unterminated quote');

    // `system/table/list_se.tbl` must keep `size = 24` untouched, while `list_windows.tbl` scales to 30
    const seHit = merged.merged.get('system/table/list_se.tbl')!;
    assert.equal(path.basename(seHit.archivePath), 'root.pfs', 'Non-font list_se.tbl must NOT be modified');
    const winHit = merged.merged.get('system/table/list_windows.tbl')!;
    const winText = extractPfsEntryBytes(winHit.archivePath, winHit.entry, winHit.xorKey)!.toString('utf8');
    assert.ok(winText.includes('Microsoft JhengHei') && winText.includes('size = 30'));

    // `system/data.csv` must stay untouched in original `root.pfs` (protects compiled `csv.lub`)
    const csvHit = merged.merged.get('system/data.csv')!;
    assert.equal(path.basename(csvHit.archivePath), 'root.pfs', '.csv files must NOT be blindly transcoded');

    // Hook must prefer clean non-returning `system/macro.lua` over returning `system/adv/main.lua`
    const macroHit = merged.merged.get('system/macro.lua')!;
    const macroText = extractPfsEntryBytes(macroHit.archivePath, macroHit.entry, macroHit.xorKey)!.toString('utf8');
    assert.ok(macroText.includes('FapTool Artemis Traditional Chinese Font'));
    const mainHit = merged.merged.get('system/adv/main.lua')!;
    assert.equal(path.basename(mainHit.archivePath), 'root.pfs', 'Returning main.lua should not receive hook when clean non-returning macro.lua exists');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v3.0.11 Bug #5: RPG Maker MV/MZ SceneGlossary encyclopedia note tags, plugin params, and %1 format-template runtime translation', async () => {
  const { extractEntries, patchGame, visitNoteTags } = await import('./rpgmParser');
  const { extractSafePluginsConfigStrings, extractSafePluginJsStrings } = await import('./pluginScanner');
  const { buildMenuHookDictionary, renderMenuHookPluginJs } = await import('./menuHookPlugin');

  // ── 1. Unit test visitNoteTags safety guards ──
  const sampleNote = [
    '<SGDescription:【六道　サリス】',
    '',
    '[プロフィール]',
    '年齢　： 24',
    '出身　： イマリアの里>',
    '<SGDescription2:【六道　サリス（裏）】',
    '実は魔導具の製作者である。>',
    '<SGCategory:キャラクター>',
    '<SGPicture:chara_saris_stand>',
    '<SGピクチャ:立ち絵_サリス>',
    '<SGPictureX:480>',
    '<SGCommonEvent:10>',
    '<SGSwitch:5>',
    '<Type:人物>',
    '<Custom Apply Effect>',
    'if ($gameSwitches.value(1)) { value += 10; }',
    '</Custom Apply Effect>',
    '<Help Description>',
    '古い魔導書に記された禁断の知識。',
    '</Help Description>',
  ].join('\n');

  const collected: Array<{ text: string; allowWrap?: boolean }> = [];
  visitNoteTags(sampleNote, (t, _cat, allowWrap) => {
    collected.push({ text: t, allowWrap });
    return null;
  });

  const collectedTexts = collected.map((c) => c.text);
  assert.ok(collectedTexts.some((t) => t.includes('【六道　サリス】') && t.includes('イマリアの里')), 'Must extract SGDescription multi-line profile');
  assert.ok(collectedTexts.some((t) => t.includes('実は魔導具の製作者である。')), 'Must extract SGDescription2 page 2');
  assert.ok(collectedTexts.includes('キャラクター'), 'Must extract SGCategory');
  assert.ok(collectedTexts.includes('古い魔導書に記された禁断の知識。'), 'Must extract paired <Help Description> block');
  assert.ok(collected.every((c) => c.allowWrap === false), 'Note tag descriptions must preserve author layout (allowWrap=false)');

  // Dangerous / non-display tags MUST NEVER be extracted!
  assert.equal(collectedTexts.some((t) => t.includes('chara_saris_stand')), false, 'SGPicture must never be extracted');
  assert.equal(collectedTexts.some((t) => t.includes('立ち絵_サリス')), false, 'SGピクチャ (Japanese filename) must never be extracted');
  assert.equal(collectedTexts.some((t) => t.includes('480')), false, 'SGPictureX must never be extracted');
  assert.equal(collectedTexts.some((t) => t.includes('$gameSwitches')), false, 'Custom Apply Effect JS must never be extracted');
  assert.equal(collectedTexts.includes('人物'), false, 'Bare generic <Type:人物> must NOT be extracted to protect custom plugin comparisons');

  // ── 2. End-to-end extractEntries + patchGame with '>' delimiter sanitization ──
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-glossary-'));
  try {
    const dataDir = path.join(tmpDir, 'data');
    const jsDir = path.join(tmpDir, 'js');
    const pluginsDir = path.join(jsDir, 'plugins');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(pluginsDir, { recursive: true });

    fs.writeFileSync(path.join(dataDir, 'System.json'), JSON.stringify({ gameTitle: '操心の魔導具' }), 'utf8');
    fs.writeFileSync(
      path.join(dataDir, 'Items.json'),
      JSON.stringify([
        null,
        {
          id: 1,
          name: '六道　サリス',
          description: '',
          note: sampleNote,
        },
      ]),
      'utf8',
    );
    fs.writeFileSync(
      path.join(jsDir, 'plugins.js'),
      `var $plugins = [\n${JSON.stringify({
        name: 'SceneGlossary',
        status: true,
        description: 'Glossary plugin',
        parameters: {
          GlossaryInfo: JSON.stringify([
            JSON.stringify({
              CommandName: 'キャラクター図鑑',
              CompleteMessage: '収集率 \\c[2]%1\\c[0] %',
              ConfirmMessage: '%1を使用しますか？',
              CategoryOrder: JSON.stringify(['キャラクター']),
              BackPicture: 'bg_glossary_日本語',
            }),
          ]),
          CompleteRate: '達成率 %1 / %2',
        },
      })}\n];`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(pluginsDir, 'SceneGlossary.js'),
      `Window_GlossaryComplete.prototype.refresh = function() {
        const s = '現在 %1 件収集済み'.format(16);
        this.drawText('収集率', 0, 0, 120);
        this.drawText(s, 0, 32, 240);
      };`,
      'utf8',
    );

    const extracted = extractEntries(tmpDir, true).map((e) => e.text);
    assert.ok(extracted.includes('六道　サリス'));
    assert.ok(extracted.some((t) => t.includes('【六道　サリス】') && t.includes('年齢　： 24')));
    assert.ok(extracted.includes('キャラクター図鑑'));
    assert.ok(extracted.includes('収集率 \\c[2]%1\\c[0] %'), 'Must extract SceneGlossary CompleteMessage with %1');
    assert.ok(extracted.includes('%1を使用しますか？'), 'Must extract SceneGlossary ConfirmMessage');
    assert.ok(extracted.includes('達成率 %1 / %2'), 'Must extract ratio format param with /');
    assert.ok(extracted.includes('現在 %1 件収集済み'), 'Must extract .format(...) template from plugin JS');
    assert.ok(extracted.includes('収集率'), 'Must extract drawText pure-Kanji label');
    assert.equal(extracted.includes('bg_glossary_日本語'), false, 'BackPicture must NEVER be extracted');

    const page1Src = collectedTexts.find((t) => t.includes('【六道　サリス】'))!;
    const page2Src = collectedTexts.find((t) => t.includes('実は魔導具の製作者である。'))!;
    const translations: Record<string, string> = {
      '六道　サリス': '六道　薩莉絲',
      [page1Src]: '【六道　薩莉絲】\n\n[個人檔案]\n年齡　： 24\n出身　： 伊瑪利亞之里 -> 魔導學院',
      [page2Src]: '【六道　薩莉絲（裡）】\n其實是魔導具的製作者。',
      'キャラクター': '角色',
      '古い魔導書に記された禁断の知識。': '記載於古老魔導書中的禁忌知識。',
      'キャラクター図鑑': '角色圖鑑',
      '収集率 \\c[2]%1\\c[0] %': '收集率 \\c[2]%1\\c[0] %',
      '%1を使用しますか？': '要使用%1嗎？',
      '達成率 %1 / %2': '達成率 %1 / %2',
      '収集率': '收集率',
      '薬草': '藥草',
    };

    const stats = patchGame(tmpDir, translations, { createBackup: true, wrapWidth: 24, scanPluginsJs: true });
    assert.ok(stats.files_modified >= 1);

    const patchedItems = JSON.parse(fs.readFileSync(path.join(dataDir, 'Items.json'), 'utf8'));
    const patchedNote: string = patchedItems[1].note;
    assert.equal(patchedItems[1].name, '六道　薩莉絲');
    assert.ok(patchedNote.includes('<SGDescription:【六道　薩莉絲】'), 'Patched SGDescription must preserve tag opening');
    assert.ok(patchedNote.includes('伊瑪利亞之里 -＞ 魔導學院>'), 'Stray > inside colon-tag translation MUST be sanitized to ＞ so closing > stays valid!');
    assert.ok(patchedNote.includes('<SGDescription2:【六道　薩莉絲（裡）】\n其實是魔導具的製作者。>'));
    assert.ok(patchedNote.includes('<SGCategory:角色>'));
    assert.ok(patchedNote.includes('<SGPicture:chara_saris_stand>'), 'SGPicture must stay intact');
    assert.ok(patchedNote.includes('<SGピクチャ:立ち絵_サリス>'), 'SGピクチャ must stay intact');
    assert.ok(patchedNote.includes('<Type:人物>'), 'Generic Type tag must stay intact');
    assert.ok(patchedNote.includes('<Custom Apply Effect>\nif ($gameSwitches.value(1)) { value += 10; }\n</Custom Apply Effect>'));
    assert.ok(patchedNote.includes('<Help Description>\n記載於古老魔導書中的禁忌知識。\n</Help Description>'));

    // Verify RPG Maker DataManager.extractMetadata regex parses the patched note completely without truncation!
    const meta: Record<string, string> = {};
    const rpgmMetaRe = /<([^<>:]+)(:?)([^>]*)>/g;
    let mm: RegExpExecArray | null;
    while ((mm = rpgmMetaRe.exec(patchedNote)) !== null) {
      meta[mm[1]] = mm[2] === ':' ? mm[3] : 'true';
    }
    assert.ok(meta.SGDescription.includes('伊瑪利亞之里 -＞ 魔導學院'), 'RPG Maker DataManager.extractMetadata must read full translated SGDescription without truncation!');
    assert.equal(meta.SGPicture, 'chara_saris_stand');
    assert.equal(meta.SGCategory, '角色');

    // ── 3. Verify FapTool_MenuTranslate.js runtime translates %1-formatted strings & numeric labels ──
    const dict = buildMenuHookDictionary(translations);
    const menuHookJs = renderMenuHookPluginJs(dict);
    const menuSandbox: Record<string, unknown> = { window: {} as Record<string, unknown> };
    menuSandbox.window = menuSandbox;
    vm.runInNewContext(menuHookJs, menuSandbox);
    const trFn = menuSandbox.__FAPTOOL_MENU_TRANSLATE__ as (s: string) => string;

    assert.equal(trFn('収集率 \\c[2]016\\c[0] %'), '收集率 \\c[2]016\\c[0] %', 'Formatted CompleteMessage with \\c[2]016\\c[0] MUST translate at runtime');
    assert.equal(trFn('収集率 016 %'), '收集率 016 %', 'Control-code-stripped / space-numeric label MUST translate at runtime');
    assert.equal(trFn('薬草を使用しますか？'), '要使用藥草嗎？', 'Template %1 with dictionary item name MUST translate both template and arg');
    assert.equal(trFn('達成率 12 / 80'), '達成率 12 / 80', 'Multi-placeholder %1 / %2 template MUST translate');

    // Verify plugin config helper directly as well
    const cfgStrings = extractSafePluginsConfigStrings(fs.readFileSync(path.join(jsDir, 'plugins.js'), 'utf8'));
    assert.ok(cfgStrings.includes('収集率 \\c[2]%1\\c[0] %'));
    const jsStrings = extractSafePluginJsStrings(fs.readFileSync(path.join(pluginsDir, 'SceneGlossary.js'), 'utf8'));
    assert.ok(jsStrings.includes('現在 %1 件収集済み'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v3.0.12 Artemis Start-Game crash fixes: variable font rejection, Shift-JIS 0x5C .ast safe decode, strict .ast text isolation, safe mw_name hook, and hardened .asb', async () => {
  const { isVariableFontBuffer } = await import('./fontManager');
  const { CURRENT_ADV_PATCH_VERSION, extractAdvEntries, patchAdvGame } = await import('./advParser');
  const { buildArtemisQolLuaHook } = await import('./localeFixer');
  const {
    buildArtemisAsbBuffer,
    parseArtemisAsb,
    patchArtemisAsbFontAndScale,
    processArtemisAsbBuffer,
  } = await import('./artemisAsb');
  const { writePfsArchive, inspectPfsArchive, extractPfsEntryBytes } = await import('./pfsArchive');

  assert.ok(CURRENT_ADV_PATCH_VERSION >= 11, 'ADV patch version must be >= 11 so v10 Artemis games auto-upgrade');

  // Helper to build minimal valid SFNT header with specified table tags
  const makeFakeSfnt = (kind: 'ttf' | 'otf', tableTags: string[]): Buffer => {
    const headerLen = 12 + tableTags.length * 16;
    const buf = Buffer.alloc(headerLen + 32);
    if (kind === 'ttf') {
      buf.writeUInt32BE(0x00010000, 0);
    } else {
      buf.write('OTTO', 0, 'ascii');
    }
    buf.writeUInt16BE(tableTags.length, 4);
    for (let i = 0; i < tableTags.length; i++) {
      const off = 12 + i * 16;
      buf.write(tableTags[i].padEnd(4, ' ').slice(0, 4), off, 'ascii');
      buf.writeUInt32BE(headerLen, off + 8);
      buf.writeUInt32BE(16, off + 12);
    }
    return buf;
  };

  // 1. Variable font detection (`fvar` SFNT table)
  const varTtf = makeFakeSfnt('ttf', ['cmap', 'fvar', 'glyf', 'head']);
  const staticTtf = makeFakeSfnt('ttf', ['cmap', 'glyf', 'head']);
  const staticOtf = makeFakeSfnt('otf', ['CFF ', 'cmap', 'head']);
  assert.equal(isVariableFontBuffer(varTtf), true, 'TTF with fvar table MUST be rejected as a variable font');
  assert.equal(isVariableFontBuffer(staticTtf), false, 'Static TTF without fvar MUST be accepted');
  assert.equal(isVariableFontBuffer(staticOtf), false, 'Static OTF without fvar MUST be accepted');

  // 2. Runtime Lua hook `ft_wrap_name_fn` must NEVER mutate internal chara/voice lookup keys (`a.name`, `a[1]`, bare 1st string `a`)
  const hookLua = buildArtemisQolLuaHook({
    enableCgUnlock: false,
    nameGlossary: { エリザ: '伊莉莎' },
    fontScalePct: 120,
  });
  assert.equal(hookLua.includes('a.name = ft_tr_name'), false, 'Hook must NEVER mutate a.name (internal chara/voice lookup key)');
  assert.equal(hookLua.includes('a = ft_tr_name(a)'), false, 'Hook must NEVER mutate bare 1st-arg string a');
  assert.ok(hookLua.includes('a[2] = ft_tr_name(a[2])'), 'Hook still translates explicit display field a[2]');
  assert.ok(hookLua.includes('a.disp = ft_tr_name(a.disp)'), 'Hook still translates explicit display field a.disp');

  // 3. Hardened `.asb`: embedded Shift-JIS `[lua]` 0x5C ダメ文字 decode, single-line `[print]`, and strict `size` scaling
  // Build raw Shift-JIS binary ASB with `[lua script="local s = \"機能\\\""]` (where `能` = 0x94 0x5C followed by escaped 0x5C)
  const sjisLuaCode = Buffer.concat([
    Buffer.from('local s = "', 'ascii'),
    Buffer.from([0x8b, 0x40, 0x94, 0x5c, 0x5c]), // 機能\ (Shift-JIS 0x5C ダメ文字 double-backslash!)
    Buffer.from('"', 'ascii'),
  ]);
  const pushU32 = (n: number) => {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32LE(n, 0);
    return b;
  };
  const pushRawStr = (raw: Buffer) => Buffer.concat([pushU32(raw.length), raw, Buffer.from([0])]);
  const rawSjisAsb = Buffer.concat([
    Buffer.from([0x41, 0x53, 0x42, 0x00, 0x00]),
    pushU32(1),
    pushU32(0), // command
    pushRawStr(Buffer.from('lua', 'ascii')),
    pushU32(1), // line
    pushU32(1), // attrCount
    pushRawStr(Buffer.from('script', 'ascii')),
    pushRawStr(sjisLuaCode),
  ]);
  const parsedSjisAsb = parseArtemisAsb(rawSjisAsb);
  assert.ok(parsedSjisAsb && parsedSjisAsb.items[0].kind === 'command');
  assert.equal(
    parsedSjisAsb.items[0].attrs[0][1],
    'local s = "機能"',
    'Shift-JIS 0x5C ダメ文字 inside ASB [lua script] MUST decode cleanly without trailing backslash!',
  );

  // Single `[print]` must never receive raw `\n`; `[mw size="24"]` must NOT be scaled while `[font size="24"]` IS scaled
  const asbSample = buildArtemisAsbBuffer([
    { kind: 'command', name: 'mw', lineNumber: 1, attrs: [['size', '24']] },
    { kind: 'command', name: 'font', lineNumber: 2, attrs: [['size', '24']] },
    { kind: 'command', name: 'print', lineNumber: 3, attrs: [['data', '「おはよう」']] },
  ]);
  const asbPatched = processArtemisAsbBuffer(asbSample, 'patch', {
    '「おはよう」': '「早安\n歡迎回來」',
  });
  const parsedPatchedAsb = parseArtemisAsb(asbPatched.patchedBuffer)!;
  const printItem = parsedPatchedAsb.items[2];
  assert.ok(printItem.kind === 'command');
  assert.equal(
    printItem.attrs[0][1].includes('\n'),
    false,
    'Single [print data] must flatten stray newlines instead of injecting raw \\n',
  );
  const scaledAsb = patchArtemisAsbFontAndScale(asbSample, { fontScalePct: 125 });
  const parsedScaledAsb = parseArtemisAsb(scaledAsb.buffer)!;
  assert.equal(
    parsedScaledAsb.items[0].kind === 'command' ? parsedScaledAsb.items[0].attrs[0][1] : '',
    '24',
    '[mw size="24"] (non-font command bare size) must NOT be altered!',
  );
  assert.equal(
    parsedScaledAsb.items[1].kind === 'command' ? parsedScaledAsb.items[1].attrs[0][1] : '',
    '30',
    '[font size="24"] MUST scale to 30 at 125%',
  );

  // 4. End-to-end Artemis PFS patch: Shift-JIS 0x5C `.ast` + non-text command preservation + variable-font & format-mismatch guard
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-artemis-v11-'));
  const gameDir = path.join(tmpRoot, 'PRISON_ACADEMIA');
  const fontFixtureDir = path.join(tmpRoot, 'fonts_cache');
  fs.mkdirSync(gameDir, { recursive: true });
  fs.mkdirSync(fontFixtureDir, { recursive: true });
  try {
    // Build a Shift-JIS `.ast` containing:
    // - Non-text commands with Japanese attrs (`{"fga", chara="エリザ", pose="制服"}`) that MUST stay untranslated
    // - `text = { vo = { {"vo", ch="エリザ"} }, ja = { { name = {"エリザ"}, "クソ\\" } } }` with Shift-JIS `ソ` (0x83 0x5C) ダメ文字!
    const sjisAstBuf = Buffer.concat([
      Buffer.from('astver = 2.0\nast = {\n  block_00001 = {\n    {"fga", chara="', 'ascii'),
      Buffer.from([0x83, 0x47, 0x83, 0x8a, 0x83, 0x55]), // エリザ
      Buffer.from('", pose="', 'ascii'),
      Buffer.from([0x90, 0xa7, 0x95, 0x9e]), // 制服
      Buffer.from('"},\n    text = {\n      vo = {\n        {"vo", ch="', 'ascii'),
      Buffer.from([0x83, 0x47, 0x83, 0x8a, 0x83, 0x55]), // エリザ
      Buffer.from('"},\n      },\n      ja = {\n        {\n          name = {"', 'ascii'),
      Buffer.from([0x83, 0x47, 0x83, 0x8a, 0x83, 0x55]), // エリザ
      Buffer.from('"},\n          "', 'ascii'),
      Buffer.from([0x83, 0x4e, 0x83, 0x5c, 0x5c]), // クソ\ (Shift-JIS 0x5C ダメ文字!)
      Buffer.from('",\n          {"rt2"},\n        },\n      },\n    },\n  },\n}\n', 'ascii'),
    ]);

    const origFontTtf = makeFakeSfnt('ttf', ['cmap', 'glyf', 'head']);
    const origFontOtf = makeFakeSfnt('otf', ['CFF ', 'cmap', 'head']);
    writePfsArchive(
      path.join(gameDir, 'root.pfs'),
      [
        { name: 'system.ini', data: Buffer.from('[WINDOWS]\r\nCHARSET = SJIS\r\n', 'ascii') },
        { name: 'system/adv/mw.lua', data: Buffer.from('local size = 24\nfunction mw_name(a) return a end\n', 'utf8') },
        { name: 'font/main.ttf', data: origFontTtf },
        { name: 'font/sub.otf', data: origFontOtf },
        { name: 'script/01_01.ast', data: sjisAstBuf },
      ],
      'pf8',
    );

    const extracted = extractAdvEntries(gameDir).map((e) => e.text);
    assert.ok(extracted.includes('クソ'), 'Must extract Shift-JIS 0x5C dialogue cleanly as クソ without trailing \\');
    assert.equal(extracted.includes('制服'), false, 'Non-text command pose="制服" MUST NOT be extracted!');

    // Passing a VARIABLE font must NOT replace any bundled font!
    const varFontPath = path.join(fontFixtureDir, 'var_tc.ttf');
    fs.writeFileSync(varFontPath, varTtf);
    const patchResVar = patchAdvGame(
      gameDir,
      {
        クソ: '可惡',
        制服: '不該被翻',
        エリザ: '伊莉莎',
      },
      {
        createBackup: true,
        applyLocaleFix: true,
        fontScalePct: 125,
        tcFontPath: varFontPath,
        glossary: { エリザ: '伊莉莎' },
      },
    );
    assert.equal(patchResVar.artemis_fonts_replaced ?? 0, 0, 'Variable font MUST NOT be injected into Artemis!');
    assert.ok(patchResVar.patch_pfs);

    const pfsInfo = inspectPfsArchive(path.join(gameDir, patchResVar.patch_pfs!));
    const astEntry = pfsInfo.entries.find((e) => e.name.toLowerCase() === 'script/01_01.ast');
    assert.ok(astEntry);
    const patchedAst = extractPfsEntryBytes(path.join(gameDir, patchResVar.patch_pfs!), astEntry!, pfsInfo.xorKey)!.toString('utf8');
    assert.ok(patchedAst.includes('"可惡"'), 'Shift-JIS 0x5C dialogue MUST translate cleanly to valid Lua string');
    assert.equal(patchedAst.includes('クソ\\'), false, 'No dangling Shift-JIS 0x5C backslash may remain');
    assert.ok(patchedAst.includes('pose="制服"'), 'Non-text fga pose="制服" MUST stay untouched');
    assert.ok(patchedAst.includes('chara="エリザ"'), 'Non-text fga chara="エリザ" MUST stay untouched');
    assert.ok(patchedAst.includes('ch="エリザ"'), 'vo sub-table ch="エリザ" inside text = { vo = {...} } MUST stay untouched');
    assert.ok(patchedAst.includes('name = {"エリザ", "伊莉莎"}'), 'Speaker name table preserves ID [1] and adds display [2]');

    // `system/adv/mw.lua` must NOT have bare `local size = 24` scaled to 30
    const mwEntry = pfsInfo.entries.find((e) => e.name.toLowerCase() === 'system/adv/mw.lua');
    assert.ok(mwEntry);
    const patchedMw = extractPfsEntryBytes(path.join(gameDir, patchResVar.patch_pfs!), mwEntry!, pfsInfo.xorKey)!.toString('utf8');
    assert.ok(patchedMw.includes('local size = 24'), 'Executable .lua logic variable `local size = 24` MUST NOT be altered!');

    // Now pass a STATIC TTF -> must replace ONLY `.ttf` (NOT `.otf`!)
    const staticFontPath = path.join(fontFixtureDir, 'static_tc.ttf');
    fs.writeFileSync(staticFontPath, staticTtf);
    const patchResStatic = patchAdvGame(
      gameDir,
      { クソ: '可惡', エリザ: '伊莉莎' },
      { createBackup: true, applyLocaleFix: true, tcFontPath: staticFontPath },
    );
    assert.equal(patchResStatic.artemis_fonts_replaced, 1, 'Static TTF must replace ONLY .ttf slot, never stuffing TTF into .otf');
    const pfsInfo2 = inspectPfsArchive(path.join(gameDir, patchResStatic.patch_pfs!));
    assert.ok(pfsInfo2.entries.some((e) => e.name.toLowerCase() === 'font/main.ttf'));
    assert.equal(
      pfsInfo2.entries.some((e) => e.name.toLowerCase() === 'font/sub.otf'),
      false,
      'Static TTF must NOT overwrite font/sub.otf',
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v3.0.13 RPG Maker :script / :end colon-directive protection & automatic self-healing (Map/CommonEvents, .txt, .csv, custom .json, MenuHook)', async () => {
  const {
    extractEntries,
    healMutatedRpgmJsonIfNeeded,
    patchGame,
    shouldTranslate,
  } = await import('./rpgmParser');
  const {
    healMutatedExtraCsvIfNeeded,
    healMutatedExtraJsonIfNeeded,
    healMutatedExtraTxtIfNeeded,
    isColonDirectiveLine,
    hasColonScriptDirective,
  } = await import('./rpgmExtraDocs');
  const { buildMenuHookDictionary } = await import('./menuHookPlugin');

  // 1. Direct predicate checks: colon directives and :script/:end MUST NEVER be translated, while normal CJK prose with colons stays translatable
  assert.equal(shouldTranslate(':script'), false);
  assert.equal(shouldTranslate(':end'), false);
  assert.equal(shouldTranslate(':end // 終了'), false);
  assert.equal(shouldTranslate(':chara エルフ 笑顔'), false);
  assert.equal(shouldTranslate(':script\nconst x = "エルフ";\n:end'), false);
  assert.equal(shouldTranslate('年齢 : 24'), true);
  assert.equal(shouldTranslate('身体能力 : C+'), true);
  assert.equal(shouldTranslate('「こんにちは：おはよう」'), true);
  assert.equal(isColonDirectiveLine(':bg town_day'), true);
  assert.equal(hasColonScriptDirective('foo :script bar() :end'), true);

  // Runtime menu hook dictionary must also reject colon directives
  const hookDict = buildMenuHookDictionary({
    ':chara エルフ 笑顔': '：角色 精靈 笑容',
    ':end // 終了': '：結束 // 結束',
    '街の広場': '城鎮廣場',
  });
  assert.equal(hookDict[':chara エルフ 笑顔'], undefined);
  assert.equal(hookDict[':end // 終了'], undefined);
  assert.equal(hookDict['街の広場'], '城鎮廣場');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-colon-script-'));
  try {
    const dataDir = path.join(tmpRoot, 'data');
    const scenarioDir = path.join(tmpRoot, 'scenario');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(scenarioDir, { recursive: true });

    fs.writeFileSync(
      path.join(dataDir, 'System.json'),
      JSON.stringify({ gameTitle: 'エルフの街', terms: { basic: [], commands: [], params: [], messages: {} } }),
      'utf8',
    );

    // Map001.json with a multi-box 101/401 `:script` .. `:end` block (split across two Show Text boxes!) + `:chara` + normal dialogue
    const mapData = {
      displayName: '街の広場',
      note: '',
      events: [
        null,
        {
          id: 1,
          name: 'EV001',
          note: '',
          pages: [
            {
              list: [
                { code: 101, indent: 0, parameters: ['', 0, 0, 2] },
                { code: 401, indent: 0, parameters: [':script'] },
                { code: 401, indent: 0, parameters: ['showStand("エルフ");'] },
                { code: 401, indent: 0, parameters: ['// 日本語コメント'] },
                { code: 101, indent: 0, parameters: ['', 0, 0, 2] },
                { code: 401, indent: 0, parameters: ['applyFlag("町イベント");'] },
                { code: 401, indent: 0, parameters: [':end'] },
                { code: 101, indent: 0, parameters: ['', 0, 0, 2] },
                { code: 401, indent: 0, parameters: [':chara エルフ 笑顔'] },
                { code: 401, indent: 0, parameters: ['ようこそ、エルフの街へ！'] },
                { code: 401, indent: 0, parameters: ['……静かな朝ね。'] },
                { code: 0, indent: 0, parameters: [] },
              ],
            },
          ],
        },
      ],
    };
    const mapPath = path.join(dataDir, 'Map001.json');
    fs.writeFileSync(mapPath, JSON.stringify(mapData), 'utf8');

    // External `.txt` scenario with `:script ... :end` and `:chara` / `:bg`
    const txtPath = path.join(scenarioDir, 'town_event.txt');
    const origTxt = [
      ':bg 街_昼',
      ':chara エルフ 笑顔',
      ':script',
      '  const target = "エルフ";',
      '  runEvent("開始処理");',
      ':end // スクリプト終了',
      'こんにちは、旅人さん。',
      'さあ、中へどうぞ。',
    ].join('\n');
    fs.writeFileSync(txtPath, origTxt, 'utf8');

    // External `.csv` scenario with `:script ... :end` rows
    const csvPath = path.join(dataDir, 'ScenarioScript.csv');
    const origCsv = [
      'id,text',
      ':script,',
      'runCheck("エルフ"),',
      ':end,',
      'MSG_01,街へようこそ！',
    ].join('\n');
    fs.writeFileSync(csvPath, origCsv, 'utf8');

    // Custom `.json` scenario with string array containing `:script ... :end`
    const customJsonPath = path.join(dataDir, 'ScenarioLines.json');
    const origCustomJson = {
      lines: [
        ':script',
        'runScript("エルフ");',
        ':end',
        ':chara エルフ',
        'お待たせしました。',
      ],
    };
    fs.writeFileSync(customJsonPath, JSON.stringify(origCustomJson, null, 2), 'utf8');

    // 2. Extraction MUST skip `:script`, `:end`, JS inside `:script..:end`, and `:chara`/`:bg`, while extracting real dialogue
    const extracted = extractEntries(tmpRoot).map((e) => e.text);
    assert.equal(extracted.includes(':script'), false);
    assert.equal(extracted.includes(':end'), false);
    assert.equal(extracted.includes(':end // スクリプト終了'), false);
    assert.equal(extracted.includes(':chara エルフ 笑顔'), false);
    assert.equal(extracted.includes(':bg 街_昼'), false);
    assert.equal(extracted.includes('showStand("エルフ");'), false);
    assert.equal(extracted.includes('applyFlag("町イベント");'), false);
    assert.equal(extracted.includes('runEvent("開始処理");'), false);
    assert.equal(extracted.includes('runCheck("エルフ")'), false);
    assert.equal(extracted.includes('runScript("エルフ");'), false);
    assert.ok(extracted.includes('ようこそ、エルフの街へ！'));
    assert.ok(extracted.includes('こんにちは、旅人さん。'));
    assert.ok(extracted.includes('街へようこそ！'));
    assert.ok(extracted.includes('お待たせしました。'));

    // 3. Patching MUST preserve all `:script ... :end` blocks & sanitize AI-hallucinated leading ASCII `:`
    patchGame(
      tmpRoot,
      {
        ':script': '：腳本',
        ':end': '：結束',
        ':end // スクリプト終了': '：結束 // 腳本結束',
        ':chara エルフ 笑顔': '：角色 精靈 笑容',
        'showStand("エルフ");': '顯示立繪("精靈");',
        'ようこそ、エルフの街へ！': '歡迎來到精靈之鎮！',
        '……静かな朝ね。': ':真是安靜的早晨呢。',
        'こんにちは、旅人さん。': '你好，旅人先生。',
        'さあ、中へどうぞ。': ':請往裡面走。',
        '街へようこそ！': ':歡迎來到城鎮！',
        'お待たせしました。': ':讓您久等了。',
      },
      { createBackup: true, wrapWidth: 24 },
    );

    const patchedMap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
    const patchedList = patchedMap.events[1].pages[0].list;
    assert.equal(patchedList[1].parameters[0], ':script');
    assert.equal(patchedList[2].parameters[0], 'showStand("エルフ");');
    assert.equal(patchedList[5].parameters[0], 'applyFlag("町イベント");');
    assert.equal(patchedList[6].parameters[0], ':end');
    assert.equal(patchedList[8].parameters[0], ':chara エルフ 笑顔');
    assert.equal(patchedList[9].parameters[0], '歡迎來到精靈之鎮！');
    assert.equal(patchedList[10].parameters[0], '：真是安靜的早晨呢。', 'Leading ASCII `:` on translated 401 line must become full-width `：`');

    const patchedTxt = fs.readFileSync(txtPath, 'utf8');
    assert.ok(patchedTxt.includes(':bg 街_昼'));
    assert.ok(patchedTxt.includes(':script\n  const target = "エルフ";\n  runEvent("開始処理");\n:end // スクリプト終了'));
    assert.ok(patchedTxt.includes('你好，旅人先生。'));
    assert.ok(patchedTxt.includes('：請往裡面走。'), 'Leading ASCII `:` on translated .txt line must become full-width `：`');

    const patchedCsv = fs.readFileSync(csvPath, 'utf8');
    assert.ok(patchedCsv.includes(':script,'));
    assert.ok(patchedCsv.includes('runCheck("エルフ"),'));
    assert.ok(patchedCsv.includes(':end,'));
    assert.ok(patchedCsv.includes('MSG_01,：歡迎來到城鎮！'));

    const patchedCustomJson = JSON.parse(fs.readFileSync(customJsonPath, 'utf8'));
    assert.deepEqual(patchedCustomJson.lines, [
      ':script',
      'runScript("エルフ");',
      ':end',
      ':chara エルフ',
      '：讓您久等了。',
    ]);

    // 4. Simulate ALREADY-BROKEN legacy v3.0.12 files on disk (where `:end` was translated to `：結束`) -> self-healers MUST fix them while preserving valid translations!
    patchedList[6].parameters[0] = '：結束';
    patchedList[2].parameters[0] = '顯示立繪("精靈");';
    patchedList[10].parameters[0] = ':壞掉的冒號';
    fs.writeFileSync(mapPath, JSON.stringify(patchedMap), 'utf8');
    assert.equal(healMutatedRpgmJsonIfNeeded(tmpRoot, mapPath), true);
    const healedMap = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
    const healedList = healedMap.events[1].pages[0].list;
    assert.equal(healedList[6].parameters[0], ':end', 'healMutatedRpgmJsonIfNeeded must restore :end in Map001.json');
    assert.equal(healedList[2].parameters[0], 'showStand("エルフ");', 'healMutatedRpgmJsonIfNeeded must restore JS inside :script..:end');
    assert.equal(healedList[9].parameters[0], '歡迎來到精靈之鎮！', 'Valid dialogue translation must be preserved');
    assert.equal(healedList[10].parameters[0], '：壞掉的冒號', 'Rogue leading ASCII `:` must be converted to `：`');
    assert.equal(healMutatedRpgmJsonIfNeeded(tmpRoot, mapPath), false, 'Second self-heal pass must be idempotent no-op');

    // Simulate broken `.txt` where `:end // スクリプト終了` was mutated
    fs.writeFileSync(
      txtPath,
      patchedTxt.replace(':end // スクリプト終了', '：結束 // 腳本結束').replace('  runEvent("開始処理");', '  執行("開始");'),
      'utf8',
    );
    assert.equal(healMutatedExtraTxtIfNeeded(tmpRoot, txtPath), true);
    const healedTxt = fs.readFileSync(txtPath, 'utf8');
    assert.ok(healedTxt.includes(':end // スクリプト終了'));
    assert.ok(healedTxt.includes('  runEvent("開始処理");'));
    assert.ok(healedTxt.includes('你好，旅人先生。'));
    assert.equal(healMutatedExtraTxtIfNeeded(tmpRoot, txtPath), false);

    // Simulate broken `.csv` where `:end,` was mutated
    fs.writeFileSync(csvPath, patchedCsv.replace(':end,', '：結束,'), 'utf8');
    assert.equal(healMutatedExtraCsvIfNeeded(tmpRoot, csvPath), true);
    const healedCsv = fs.readFileSync(csvPath, 'utf8');
    assert.ok(healedCsv.includes(':end,'));
    assert.ok(healedCsv.includes('MSG_01,：歡迎來到城鎮！'));
    assert.equal(healMutatedExtraCsvIfNeeded(tmpRoot, csvPath), false);

    // Simulate broken custom `.json` where `:end` was mutated
    fs.writeFileSync(
      customJsonPath,
      JSON.stringify({ lines: [':script', '已損壞', '：結束', ':chara エルフ', '：讓您久等了。'] }, null, 2),
      'utf8',
    );
    assert.equal(healMutatedExtraJsonIfNeeded(tmpRoot, customJsonPath), true);
    const healedCustomJson = JSON.parse(fs.readFileSync(customJsonPath, 'utf8'));
    assert.deepEqual(healedCustomJson.lines, [
      ':script',
      'runScript("エルフ");',
      ':end',
      ':chara エルフ',
      '：讓您久等了。',
    ]);
    assert.equal(healMutatedExtraJsonIfNeeded(tmpRoot, customJsonPath), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v3.0.14 ExternMessage.js :script[immediate], multi-column/multi-line CSV cell protection, backslash-quote `\\",` runtime parser, data_backup fallback, and _map FailSafe', async () => {
  const vm = await import('node:vm');
  const {
    extractRpgmExtraDocEntries,
    healMutatedExtraCsvIfNeeded,
    isColonDirectiveLine,
    isColonScriptStartLine,
    patchRpgmExtraDocs,
    renderExternMessageRuntimeGuardSnippet,
  } = await import('./rpgmExtraDocs');
  const { shouldTranslate } = await import('./rpgmParser');

  // 1. `:script[immediate]`, `:face[...]`, `:page`, `:end` must be recognized as colon directives
  assert.equal(isColonScriptStartLine(':script[immediate]'), true);
  assert.equal(isColonDirectiveLine(':script[immediate]'), true);
  assert.equal(isColonDirectiveLine(':face[Elf,0]'), true);
  assert.equal(isColonDirectiveLine(':page'), true);
  assert.equal(shouldTranslate(':script[immediate]'), false);
  assert.equal(shouldTranslate(':face[Elf,0]'), false);

  // 2. Runtime `parseSafeExternCsv` MUST NOT split a quoted CSV cell at `\",` or `\"\n` inside `:script ... :end`!
  const guardCode = renderExternMessageRuntimeGuardSnippet(['data/ExternMessage.csv']);
  const externCsvWithBsQuotes = [
    'EV_TOWN,":face[Elf,0]',
    '迷宮街ダイダレイアへようこそ！',
    ':script[immediate]',
    'PluginManager.callCommand(this, \\"TownPlugin\\", \\"Enter\\", {});',
    'var title = \\"ダイダレイア\\"',
    'var ok = true;',
    ':end"',
    'EV_MULTI,:script[immediate],"$gameSwitches.setValue(5, true);",:end,さあ行きましょう。',
  ].join('\n');

  const sandbox: Record<string, unknown> = {
    window: {} as Record<string, unknown>,
    console: { warn: () => {}, log: () => {} },
    CsvImportor: {
      parseFromCSV: () => {
        throw new Error('should be replaced by guard');
      },
    },
    $externMessage: {
      CsvFileEncode: 'shift_jis',
      CsvFilePath: 'ExternMessage.csv',
      _map: [] as unknown,
      setup: function (this: { _map: Record<string, string[]> }) {
        const rows = (sandbox.CsvImportor as { parseFromCSV: (s: string) => string[][] }).parseFromCSV(
          sandbox.$externMessageCSV as string,
        );
        const m: Record<string, string[]> = {};
        for (const r of rows) {
          if (r[0]) m[r[0]] = r.slice(1);
        }
        this._map = m;
      },
    },
    $externMessageCSV: externCsvWithBsQuotes,
  };
  (sandbox.window as Record<string, unknown>).CsvImportor = sandbox.CsvImportor;
  (sandbox.window as Record<string, unknown>).$externMessage = sandbox.$externMessage;
  (sandbox.window as Record<string, unknown>).$externMessageCSV = sandbox.$externMessageCSV;

  vm.runInNewContext(guardCode, sandbox);
  const em = sandbox.$externMessage as {
    CsvFileEncode: string;
    _map: Record<string, string[]>;
    setup: () => void;
  };
  assert.equal(em.CsvFileEncode, 'utf-8');
  em.setup();
  assert.ok(em._map.EV_TOWN, 'EV_TOWN must parse into a single intact row');
  const townCell = em._map.EV_TOWN[0];
  assert.ok(townCell.includes(':script[immediate]'), 'Must keep :script[immediate]');
  assert.ok(
    townCell.includes('PluginManager.callCommand(this, "TownPlugin", "Enter", {});'),
    'Must NOT prematurely split cell on `\\",` inside JS callCommand!',
  );
  assert.ok(townCell.includes('var title = "ダイダレイア"\nvar ok = true;\n:end'), 'Must NOT prematurely split cell on `\\"\\n` before `:end`!');
  assert.deepEqual(Array.from(em._map.EV_MULTI), [':script[immediate]', '$gameSwitches.setValue(5, true);', ':end', 'さあ行きましょう。']);

  // Runtime `_map` FailSafe must also repair an unclosed `:script[immediate]` or translated `：結束`
  sandbox.$externMessageCSV = [
    'EV_BROKEN,":script[immediate]',
    'var x = 1;',
    '：結束"',
    'EV_UNCLOSED,:script,var y = 2;',
  ].join('\n');
  em.setup();
  assert.ok(em._map.EV_BROKEN[0].includes('\n:end'), 'Runtime guard must normalize translated `：結束` back to `:end`');
  assert.equal(em._map.EV_UNCLOSED[em._map.EV_UNCLOSED.length - 1], ':end', 'Runtime guard must auto-close dangling `:script`');

  // 3. Full extraction, patching, quote preservation, and `data_backup/` fallback self-healing for ExternMessage.csv
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-extern-script-'));
  try {
    const dataDir = path.join(tmpRoot, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const csvPath = path.join(dataDir, 'ExternMessage.csv');
    fs.writeFileSync(csvPath, externCsvWithBsQuotes + '\n', 'utf8');

    const extracted = extractRpgmExtraDocEntries(tmpRoot, dataDir).map((e) => e.text);
    assert.ok(extracted.includes('迷宮街ダイダレイアへようこそ！'), 'Must extract dialogue line inside multi-line ExternMessage cell');
    assert.ok(extracted.includes('さあ行きましょう。'), 'Must extract dialogue column after multi-column :script[immediate]..:end');
    assert.equal(extracted.some((t) => t.includes(':script') || t.includes(':end') || t.includes('TownPlugin') || t.includes(':face')), false);

    patchRpgmExtraDocs(
      tmpRoot,
      dataDir,
      {
        '迷宮街ダイダレイアへようこそ！': '歡迎來到迷宮街代達雷亞！',
        'さあ行きましょう。': '來吧，我們走吧。',
      },
      true,
    );
    const patchedRaw = fs.readFileSync(csvPath, 'utf8');
    assert.ok(patchedRaw.includes('歡迎來到迷宮街代達雷亞！'));
    assert.ok(patchedRaw.includes('來吧，我們走吧。'));
    assert.ok(patchedRaw.includes(':script[immediate]'));
    assert.ok(patchedRaw.includes('PluginManager.callCommand(this, \\"TownPlugin\\", \\"Enter\\", {});'), 'Patched CSV must preserve `\\"` JS quotes verbatim, never `”` or `\\""`');
    assert.ok(patchedRaw.includes(':end"'));

    // Verify patched CSV parses cleanly under our runtime guard!
    sandbox.$externMessageCSV = patchedRaw;
    em.setup();
    assert.ok(em._map.EV_TOWN[0].includes('歡迎來到迷宮街代達雷亞！'));
    assert.ok(em._map.EV_TOWN[0].includes(':end'));
    assert.equal(em._map.EV_MULTI[3], '來吧，我們走吧。');

    // 4. Test self-healing even when `faptool_extra_backup` is removed and ONLY `data_backup/` exists!
    const dataBackupDir = path.join(tmpRoot, 'data_backup');
    fs.mkdirSync(dataBackupDir, { recursive: true });
    fs.writeFileSync(path.join(dataBackupDir, 'ExternMessage.csv'), externCsvWithBsQuotes + '\n', 'utf8');
    fs.rmSync(path.join(tmpRoot, 'faptool_extra_backup'), { recursive: true, force: true });

    // Corrupt live ExternMessage.csv (simulating older v3.0.12 patch breaking `:script[immediate]`, JS quotes, and `:end`)
    const brokenCsv = patchedRaw
      .replace(':script[immediate]', '：腳本[immediate]')
      .replace(':end"', '：結束"')
      .replace('\\"TownPlugin\\"', '”TownPlugin”');
    fs.writeFileSync(csvPath, brokenCsv, 'utf8');

    assert.equal(healMutatedExtraCsvIfNeeded(tmpRoot, csvPath), true, 'Must heal ExternMessage.csv via data_backup fallback');
    const healedRaw = fs.readFileSync(csvPath, 'utf8');
    assert.ok(healedRaw.includes(':script[immediate]'));
    assert.ok(healedRaw.includes('PluginManager.callCommand(this, \\"TownPlugin\\", \\"Enter\\", {});'));
    assert.ok(healedRaw.includes(':end"'));
    assert.ok(healedRaw.includes('歡迎來到迷宮街代達雷亞！'), 'Must preserve valid translated dialogue inside multi-line cell');
    assert.equal(healMutatedExtraCsvIfNeeded(tmpRoot, csvPath), false, 'Second heal pass must be idempotent');

    // 5. Test automatic upgrade of a legacy v3.0.12 FapTool_MenuTranslate.js on disk
    const { MENU_HOOK_PLUGIN_VERSION, upgradeMenuHookPluginIfNeeded } = await import('./menuHookPlugin');
    const pluginsDir = path.join(tmpRoot, 'js', 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    const menuPluginPath = path.join(pluginsDir, 'FapTool_MenuTranslate.js');
    const legacyPlugin = [
      '// FapTool_MenuTranslate.js - Auto-generated by FapTool',
      '(function() {',
      '    var DICT = {"ステータス":"狀態",":script[immediate]":"：腳本[immediate]",":end":"：結束"};',
      '    var HAS_JP = /[\\u3040-\\u30ff\\u4e00-\\u9fff]/;',
      '})();',
    ].join('\n');
    fs.writeFileSync(menuPluginPath, legacyPlugin, 'utf8');
    assert.equal(upgradeMenuHookPluginIfNeeded(tmpRoot, menuPluginPath), true, 'Must upgrade legacy FapTool_MenuTranslate.js');
    const upgradedPlugin = fs.readFileSync(menuPluginPath, 'utf8');
    assert.ok(upgradedPlugin.includes(`Auto-generated by FapTool (v${MENU_HOOK_PLUGIN_VERSION})`));
    assert.ok(upgradedPlugin.includes('"ステータス":"狀態"'), 'Must preserve safe menu translation entries');
    assert.equal(upgradedPlugin.includes(':script[immediate]'), false, 'Must strip legacy :script keys from DICT');
    assert.equal(upgradedPlugin.includes('：結束'), false, 'Must strip legacy :end keys from DICT');
    assert.ok(upgradedPlugin.includes('GUARD_VER = 3019'), 'Must embed v3.0.19 ExternMessage guard');
    assert.equal(upgradeMenuHookPluginIfNeeded(tmpRoot, menuPluginPath), false, 'Second upgrade pass must be idempotent');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v3.0.15 window.alert & runtime diagnostics, server diagnostics scanner, broadened RPGM extraction, Japanese ExternMessage ID protection, and MenuHook v3.0.15', async () => {
  const vm = await import('node:vm');
  const { renderSaveSyncBridgeJs } = await import('./saveSync');
  const { renderMenuHookPluginJs } = await import('./menuHookPlugin');
  const { extractSafePluginJsStrings, extractSafePluginsConfigStrings } = await import('./pluginScanner');
  const { discoverRpgmExtraDocs, inspectRpgmGameDiagnostics } = await import('./rpgmExtraDocs');
  const { extractEntries, patchGame } = await import('./rpgmParser');
  const { renderPlayShellHtml } = await import('./lanPortal');

  // 1. Play shell exposes one-click diagnostics button + server diagnostics enrichment
  const shellHtml = renderPlayShellHtml('test-diag', '迷宮街ダイダレイア', {
    engine: 'MZ',
    initialSaveCount: 0,
  });
  assert.ok(shellHtml.includes('id="btn-game-diag"'), 'QoL panel must expose diagnostics button');
  assert.ok(shellHtml.includes('/api/games/'), 'Play shell must fetch server-side diagnostics');

  // 2. window.alert interception captures exact alert text, stack trace, active interpreter commands, ExternMessage unclosed script, and untranslated samples
  const bridgeJs = renderSaveSyncBridgeJs('test-diag', 'MZ', '');
  const posted: Array<Record<string, unknown>> = [];
  const origAlertCalls: string[] = [];
  const listeners: Record<string, Array<(ev: unknown) => void>> = {};
  const winObj: Record<string, unknown> = {
    location: { origin: 'http://127.0.0.1:3000', href: 'http://127.0.0.1:3000/game/test-diag/' },
    parent: {
      postMessage: (msg: Record<string, unknown>) => posted.push(msg),
    },
    addEventListener: (type: string, fn: (ev: unknown) => void) => {
      (listeners[type] ||= []).push(fn);
    },
    alert: (m: unknown) => origAlertCalls.push(String(m)),
    SceneManager: { _scene: { constructor: { name: 'Scene_Map' } } },
    $gameMap: {
      mapId: () => 12,
      _interpreter: {
        _mapId: 12,
        _eventId: 7,
        _index: 2,
        _list: [
          { code: 101, parameters: ['', 0, 0, 2, ''] },
          { code: 401, parameters: [':script[immediate]'] },
          { code: 401, parameters: ['$gameSwitches.setValue(1, true);'] },
        ],
      },
    },
    $gameMessage: { _speakerName: 'エルフ', _texts: ['こんにちは'] },
    $externMessage: {
      CsvFilePath: 'ExternMessage.csv',
      CsvFileEncode: 'utf-8',
      _map: { BROKEN_KEY: [':script[immediate]', 'var x = 1;'] },
    },
    $plugins: [{ name: 'ExternMessage', status: true }, { name: 'FapTool_MenuTranslate', status: true }],
    __ftUntranslatedSamples: ['[drawText] 迷宮探索ガイド'],
    console: { warn: () => {}, log: () => {}, error: () => {} },
    fetch: () => Promise.resolve({ ok: false, status: 404, json: async () => ({}) }),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {}, length: 0, key: () => null },
    document: { addEventListener: () => {}, createElement: () => ({ style: {} }) },
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  winObj.window = winObj;
  winObj.self = winObj;
  vm.runInNewContext(bridgeJs, winObj);
  // Boot-time FailSafe heals pre-existing unclosed _map scripts automatically
  assert.ok(
    Array.from(((winObj.$externMessage as { _map: Record<string, string[]> })._map).BROKEN_KEY).includes(':end'),
    'Boot-time FailSafe must auto-heal pre-existing unclosed _map scripts',
  );
  // Inject a post-boot unclosed script entry to verify runtime alert diagnostics catches it
  ((winObj.$externMessage as { _map: Record<string, string[]> })._map).LATE_BROKEN = [':script[immediate]', 'var y = 2;'];
  (winObj.alert as (m: string) => void)('スクリプトが :endタグ で閉じられていません。');
  assert.deepEqual(origAlertCalls, ['スクリプトが :endタグ で閉じられていません。']);
  const alertEvt = posted.find((p) => p.type === 'faptool-game-error' && p.name === 'Alert');
  assert.ok(alertEvt, 'window.alert must forward faptool-game-error with name=Alert');
  assert.equal(alertEvt.message, 'スクリプトが :endタグ で閉じられていません。');
  const alertStack = String(alertEvt.stack || '');
  assert.ok(alertStack.includes('ActiveInterpreter(depth=0): mapId=12, eventId=7'), 'Must capture active interpreter');
  assert.ok(alertStack.includes('LATE_BROKEN'), 'Must flag unclosed ExternMessage _map script');
  assert.ok(alertStack.includes('迷宮探索ガイド'), 'Must include untranslated UI samples');

  // 3. Broadened pluginScanner (ternary, UI arrays, getter returns, static template literals, multi-line plugin params)
  const samplePluginJs = `
    Window_Status.prototype.drawState = function(flag) {
      this.drawText(flag ? '解放済み' : '未解放', 0, 0, 200);
      const tabs = ['迷宮探索', 'キャラクター図鑑', '実績一覧'];
      this.drawLabel(\`ステータス確認\`, 0, 40);
      if (sym === '内部キー') return;
      ImageManager.loadPicture('立ち絵_エルフ');
      return '状態異常なし';
    };
  `;
  const extractedPluginStrs = extractSafePluginJsStrings(samplePluginJs);
  assert.ok(extractedPluginStrs.includes('解放済み'));
  assert.ok(extractedPluginStrs.includes('未解放'));
  assert.ok(extractedPluginStrs.includes('迷宮探索'));
  assert.ok(extractedPluginStrs.includes('キャラクター図鑑'));
  assert.ok(extractedPluginStrs.includes('ステータス確認'));
  assert.ok(extractedPluginStrs.includes('状態異常なし'));
  assert.equal(extractedPluginStrs.includes('内部キー'), false, 'Must never extract === comparison key');
  assert.equal(extractedPluginStrs.includes('立ち絵_エルフ'), false, 'Must never extract ImageManager asset filename');

  const multiLinePluginsJs = `var $plugins = [{"name":"CustomHud","status":true,"parameters":{"StatusLabel":"迷宮街ステータス\\n現在フロア"}}];`;
  const extractedParamStrs = extractSafePluginsConfigStrings(multiLinePluginsJs);
  assert.ok(extractedParamStrs.includes('迷宮街ステータス\n現在フロア'), 'Must extract multi-line safe plugin param');

  // 4. MenuHook v3.0.15: trailing control codes, bracketed suffix, setSpeakerName, and untranslated sample recording
  const menuJs = renderMenuHookPluginJs({
    'ステータス': '狀態',
    '迷宮街': '迷宮街中文',
    'エルフの少女': '精靈少女',
  });
  const drawn: string[] = [];
  let speakerOut = '';
  const mSandbox: Record<string, unknown> = {
    window: {} as Record<string, unknown>,
    Bitmap: { prototype: { drawText: function (t: string) { drawn.push(t); } } },
    Game_Message: {
      prototype: {
        add: function () {},
        setSpeakerName: function (s: string) { speakerOut = s; },
      },
    },
  };
  mSandbox.window = mSandbox;
  vm.runInNewContext(menuJs, mSandbox);
  const bmDraw = (mSandbox.Bitmap as { prototype: { drawText: (t: string) => void } }).prototype.drawText;
  bmDraw('\\C[2]ステータス\\C[0]');
  bmDraw('迷宮街 (1F)');
  bmDraw('未登録のテキスト');
  (mSandbox.Game_Message as { prototype: { setSpeakerName: (s: string) => void } }).prototype.setSpeakerName('エルフの少女');
  assert.equal(drawn[0], '\\C[2]狀態\\C[0]', 'Must strip both leading and trailing control codes');
  assert.equal(drawn[1], '迷宮街中文 (1F)', 'Must translate base label before bracketed suffix');
  assert.equal(speakerOut, '精靈少女', 'Must translate MZ Game_Message.setSpeakerName');
  const samples = Array.from(mSandbox.__ftUntranslatedSamples as string[]);
  assert.ok(samples.some((s) => s.includes('未登録のテキスト')), 'Must record untranslated Japanese sample');

  // 5. Broadened subdir discovery (`events/`, `quests/`), Japanese ExternMessage `[MessageID]` protection, and disk diagnostics
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-v3015-'));
  try {
    const dataDir = path.join(tmpRoot, 'data');
    const eventsDir = path.join(tmpRoot, 'events');
    const questsDir = path.join(tmpRoot, 'quests');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(eventsDir, { recursive: true });
    fs.mkdirSync(questsDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'System.json'), JSON.stringify({ gameTitle: '迷宮街ダイダレイア', terms: {} }), 'utf8');
    fs.writeFileSync(path.join(dataDir, 'ExternMessage.csv'), '導入会話01,ようこそ迷宮街へ！\n', 'utf8');
    fs.writeFileSync(
      path.join(dataDir, 'Map001.json'),
      JSON.stringify({
        displayName: '迷宮街',
        events: [
          null,
          {
            id: 1,
            pages: [
              {
                list: [
                  { code: 101, parameters: ['', 0, 0, 2, ''] },
                  { code: 401, parameters: ['[導入会話01]'] },
                  { code: 401, parameters: [':script[immediate]'] },
                  { code: 401, parameters: ['var dangling = 1;'] },
                  { code: 0, parameters: [] },
                ],
              },
            ],
          },
        ],
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(eventsDir, 'chapter1.txt'), 'title: 第一章の始まり\nここは秘密の部屋です。\n', 'utf8');
    fs.writeFileSync(path.join(questsDir, 'board.json'), JSON.stringify([{ title: '迷宮の依頼', reward: '金貨100枚' }]), 'utf8');

    const extraDocs = discoverRpgmExtraDocs(tmpRoot, dataDir).map((d) => d.relPath);
    assert.ok(extraDocs.includes('events/chapter1.txt'), 'Must discover .txt inside arbitrary non-media subdirs like events/');
    assert.ok(extraDocs.includes('quests/board.json'), 'Must discover custom .json inside arbitrary non-media subdirs like quests/');

    const entries = extractEntries(tmpRoot, false).map((e) => e.text);
    assert.equal(entries.includes('[導入会話01]'), false, 'Must protect Japanese ExternMessage [MessageID] in Map001.json');
    assert.ok(entries.includes('ようこそ迷宮街へ！'));
    assert.ok(entries.includes('第一章の始まり'), 'Must extract safe key: value lines in .txt');
    assert.ok(entries.includes('ここは秘密の部屋です。'));
    assert.ok(entries.includes('迷宮の依頼'));

    patchGame(
      tmpRoot,
      {
        '[導入会話01]': '[引導對話01]',
        'ようこそ迷宮街へ！': '歡迎來到迷宮街！',
        '第一章の始まり': '第一章的開端',
        'ここは秘密の部屋です。': '這裡是秘密房間。',
        '迷宮の依頼': '迷宮的委託',
      },
      { createBackup: true, scanPluginsJs: false },
    );
    const patchedMap = JSON.parse(fs.readFileSync(path.join(dataDir, 'Map001.json'), 'utf8'));
    assert.equal(patchedMap.events[1].pages[0].list[1].parameters[0], '[導入会話01]', 'Patched Map001 must keep Japanese ExternMessage [MessageID] intact');
    const patchedChapter = fs.readFileSync(path.join(eventsDir, 'chapter1.txt'), 'utf8');
    assert.ok(patchedChapter.includes('title: 第一章的開端'));
    assert.ok(patchedChapter.includes('這裡是秘密房間。'));

    const diag = inspectRpgmGameDiagnostics(tmpRoot, dataDir, '3.0.16');
    assert.ok(diag.unclosed_colon_scripts.some((s) => s.includes('Map001.json')), 'Disk diagnostics must detect unclosed :script[immediate] in Map001.json');
    assert.ok(diag.summary.includes('events/chapter1.txt'));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('v3.0.16 full-stack optimizations: O(1) cache lookup + WeakMap validation, race-free config memoization, dynamic extra-doc fingerprinting, and 60fps MenuHook display memoization', async () => {
  const vm = await import('node:vm');
  const { TranslationCache } = await import('./cache');
  const { loadConfig, saveConfig } = await import('./configManager');
  const { getCachedGameEntries } = await import('./fastScanner');
  const { extractEntries } = await import('./rpgmParser');
  const { renderMenuHookPluginJs, MENU_HOOK_PLUGIN_VERSION } = await import('./menuHookPlugin');

  assert.equal(MENU_HOOK_PLUGIN_VERSION, '3.0.19');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-v3016-'));
  try {
    // 1. TranslationCache O(1) direct source lookup + persisted sourceHash compatibility + WeakMap validation invalidation
    const cacheFile = path.join(tmpRoot, 'translations_cache.json');
    const cache = new TranslationCache(cacheFile);
    cache.set('迷宮の入口', '繁體中文', '迷宮的入口', 'gemini-3.8-flash');
    let hashCalls = 0;
    const origHash = TranslationCache.hashText;
    TranslationCache.hashText = (t: string) => {
      hashCalls++;
      return origHash(t);
    };
    try {
      for (let i = 0; i < 200; i++) {
        assert.equal(cache.get('迷宮の入口', '繁體中文'), '迷宮的入口');
        assert.ok(cache.getRecord('迷宮の入口', '繁體中文')?.sourceHash);
      }
      assert.equal(hashCalls, 0, 'In-memory get/getRecord must perform zero SHA-256 hash calculations');
    } finally {
      TranslationCache.hashText = origHash;
    }

    // Verify polluted record sanitization clears WeakMap memoization cleanly
    cache.set('こんにちは', '繁體中文', 'こんにちは', 'gemini-3.8-flash');
    assert.equal(cache.sanitizePolluted('繁體中文'), 1);
    assert.equal(cache.get('こんにちは', '繁體中文'), null);
    assert.equal(cache.getRecord('こんにちは', '繁體中文')?.model, '__FAILED__');

    // 2. Race-free loadConfig memoization returns isolated clones and reflects saveConfig & external writes
    const cfgPath = path.join(tmpRoot, 'config.json');
    saveConfig(cfgPath, { model: 'gemini-3.8-flash', batch_size: 25 });
    // Backdate mtime by 2 seconds so the >50ms race-free cache path is exercised
    const pastSec = (Date.now() - 2000) / 1000;
    fs.utimesSync(cfgPath, pastSec, pastSec);
    const c1 = loadConfig(cfgPath);
    c1.model = 'mutated-by-caller';
    c1.prompt_styles[0].name = 'mutated-style';
    const c2 = loadConfig(cfgPath);
    assert.equal(c2.model, 'gemini-3.8-flash', 'Caller mutation must never pollute cached AppConfig');
    assert.notEqual(c2.prompt_styles[0].name, 'mutated-style', 'Caller mutation must never pollute cached prompt_styles');
    saveConfig(cfgPath, { batch_size: 32 });
    assert.equal(loadConfig(cfgPath).batch_size, 32, 'saveConfig must immediately update cached config');

    // 3. Dynamic extra-doc subdirectory fingerprinting (parserVer:4) invalidates entry cache when custom folder files change
    const gameDir = path.join(tmpRoot, 'game');
    const dataDir = path.join(gameDir, 'data');
    const customLoreDir = path.join(gameDir, 'lore');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(customLoreDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'System.json'), JSON.stringify({ gameTitle: '最適化テスト' }), 'utf8');
    const loreTxt = path.join(customLoreDir, 'world.txt');
    fs.writeFileSync(loreTxt, '最初の伝承テキストです。\n', 'utf8');

    const firstEntries = getCachedGameEntries(gameDir, false, extractEntries).map((e) => e.text);
    assert.ok(firstEntries.includes('最初の伝承テキストです。'));
    fs.writeFileSync(loreTxt, '更新された伝承テキストです！\n', 'utf8');
    const secondEntries = getCachedGameEntries(gameDir, false, extractEntries).map((e) => e.text);
    assert.ok(
      secondEntries.includes('更新された伝承テキストです！'),
      'computeGameDataFingerprint must detect edits inside custom non-media extra-doc subdirectories',
    );

    // 4. MenuHook v3.0.16 O(1) 60 FPS display memoization cache
    const menuJs = renderMenuHookPluginJs({
      '収集率 %1 %': '收集率 %1 %',
      'ステータス': '狀態',
    });
    const drawn: string[] = [];
    function Bitmap() {}
    Bitmap.prototype.drawText = function (t: string) {
      drawn.push(t);
    };
    const sandbox: Record<string, unknown> = {
      Bitmap,
      console: { log: () => {}, warn: () => {} },
    };
    sandbox.window = sandbox;
    vm.runInNewContext(menuJs, sandbox);

    const bmp = new (Bitmap as unknown as new () => { drawText: (t: string) => void })();
    for (let frame = 0; frame < 60; frame++) {
      bmp.drawText('\\C[2]ステータス\\C[0]');
      bmp.drawText('収集率 85 %');
      bmp.drawText('未翻訳のラベル');
    }
    assert.equal(drawn[0], '\\C[2]狀態\\C[0]');
    assert.equal(drawn[1], '收集率 85 %');
    const stats = sandbox.__ftMenuCacheStats as { hits: number; misses: number };
    assert.equal(stats.misses, 3, 'Each unique HUD string should execute regex/template translation only once');
    assert.equal(stats.hits, 177, 'Subsequent 59 frames (3 strings * 59) must hit O(1) DISPLAY_CACHE');
    const samples = Array.from(sandbox.__ftUntranslatedSamples as string[]);
    assert.deepEqual(samples, ['[drawText] 未翻訳のラベル']);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('ExternMessage.js + UskCsvLoader.js runtime executeCommand guard (GUARD_VER 3019, never overrides command101), cross-column/column-drift/data_backup CSV self-heal, and MessageAlignCenter MenuHook translation', async () => {
  const vm = await import('node:vm');
  const {
    extractRpgmExtraDocEntries,
    patchRpgmExtraDocs,
    healMutatedExtraCsvIfNeeded,
    hasUnclosedColonScriptInRow,
    inspectRpgmGameDiagnostics,
    renderExternMessageRuntimeGuardSnippet,
  } = await import('./rpgmExtraDocs');
  const { protectControlCodes, restoreControlCodes } = await import('./controlCodes');
  const { renderMenuHookPluginJs, upgradeMenuHookPluginIfNeeded, MENU_HOOK_PLUGIN_VERSION } = await import(
    './menuHookPlugin'
  );

  // 1. Simulate UskCsvLoader.js populating $externMessage._map AFTER boot (never calling $externMessage.setup())
  //    followed by ExternMessage.js:346 strict command101 identity check + Game_Interpreter.prototype.executeCommand -> command101 -> convertScript!
  const guardCode = renderExternMessageRuntimeGuardSnippet(['data/unique/eventsOpening.csv']);
  const alerts: string[] = [];
  function FakeGameInterpreter() {}
  const origCommand101 = function (this: { _targetId: string }) {
    const val = (sandbox.$externMessage as { _map: Record<string, string[]> })._map[this._targetId];
    // Simulate ExternMessage.js convertScript: reads val[0] (multi-line) or joined lines, alerts if :script lacks :end
    const body = Array.isArray(val) ? String(val[0] || '') : String(val || '');
    const lines = body.split('\n');
    let inScript = false;
    for (const line of lines) {
      if (!inScript && /^:script/i.test(line)) {
        inScript = true;
      } else if (inScript && line === ':end') {
        inScript = false;
      } else if (inScript && /^:face/i.test(line)) {
        alerts.push('SyntaxError: :face reached inside :script');
      }
    }
    if (inScript) {
      alerts.push('スクリプトが :endタグ で閉じられていません。');
    }
    return true;
  };
  FakeGameInterpreter.prototype.command101 = origCommand101;
  FakeGameInterpreter.prototype.currentCommand = function () {
    return { code: 101, parameters: ['', 0, 0, 2, ''] };
  };
  FakeGameInterpreter.prototype.executeCommand = function (this: { command101: () => boolean }) {
    return this.command101();
  };

  const sandbox: Record<string, unknown> = {
    Game_Interpreter: FakeGameInterpreter,
    $externMessage: {
      CsvFilePath: '',
      CsvFileEncode: 'utf-8',
      _map: {} as Record<string, string[]>,
      getValue(id: string) {
        return (this as { _map: Record<string, string[]> })._map[id];
      },
    },
    console: { log: () => {}, warn: () => {} },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(guardCode, sandbox);

  // CRITICAL: ExternMessage.js:346 checks `Game_Interpreter.prototype.command101 === _myCommand101` inside DataManager.createGameObjects!
  assert.equal(
    FakeGameInterpreter.prototype.command101,
    origCommand101,
    'GUARD_VER 3019 MUST NEVER override Game_Interpreter.prototype.command101 (prevents ExternMessage.js:346 alert)',
  );

  // Async late population by UskCsvLoader.js (bypassing $externMessage.setup())
  const emMap = (sandbox.$externMessage as { _map: Record<string, string[]> })._map;
  emMap.town_op01 = ['ようこそ！\n:script\nES.sv(31, 0);', '備考メモ'];
  emMap.guild_redlightUnlock = [':script\nES.sv(32, 1);\n:face[mira, 1]\n開放されたよ！'];
  emMap.otherEro_grope01 = [':script[immediate]\nES.sv(33, 2);\n：結束\n次へ'];

  const interp = new (FakeGameInterpreter as unknown as new () => { _targetId: string; executeCommand: () => boolean })();
  for (const id of ['town_op01', 'guild_redlightUnlock', 'otherEro_grope01']) {
    interp._targetId = id;
    interp.executeCommand();
  }
  assert.deepEqual(
    alerts,
    [],
    'GUARD_VER 3019 executeCommand pre-hook must close all late UskCsvLoader :script entries before convertScript runs',
  );
  assert.ok(emMap.town_op01[0].endsWith('\n:end'), 'Multi-line cell with comment col 2 must close :end inside val[0]');
  assert.equal(emMap.town_op01[1], '備考メモ', 'Comment column must remain untouched');
  assert.ok(
    emMap.guild_redlightUnlock[0].includes('ES.sv(32, 1);\n:end\n:face[mira, 1]'),
    'Must close unclosed :script right before :face directive',
  );
  assert.ok(emMap.otherEro_grope01[0].includes('ES.sv(33, 2);\n:end\n次へ'), 'Must repair translated ：結束 to :end');

  // 2. On-disk CSV patching + self-healing: cross-column :script, column-count drift, and corrupted faptool_extra_backup -> data_backup preference
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-em-3018-'));
  try {
    const dataDir = path.join(tmpRoot, 'data');
    const uniqueDir = path.join(dataDir, 'unique');
    fs.mkdirSync(uniqueDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'System.json'), JSON.stringify({ gameTitle: '迷宮街テスト' }), 'utf8');

    // Cross-column multi-line :script: col 1 opens `:script`, col 2 has JS code, col 3 closes `:end` and has dialogue
    const pristineCsv = [
      'ID,Col1,Col2,Col3',
      'town_op01,"プロローグ開始\n:script\nES.sv(1, 0);","const x = ""日本語変数"";",":end\nダイダレイアへようこそ！"',
      'guild_01,"こんにちは！",":script",":end"',
      '',
    ].join('\n');
    const csvPath = path.join(uniqueDir, 'eventsOpening.csv');
    fs.writeFileSync(csvPath, pristineCsv, 'utf8');

    const extracted = extractRpgmExtraDocEntries(tmpRoot, dataDir).map((e) => e.text);
    assert.ok(extracted.includes('プロローグ開始'), 'Must extract dialogue before :script in col 1');
    assert.ok(extracted.includes('ダイダレイアへようこそ！'), 'Must extract dialogue after :end in col 3');
    assert.equal(
      extracted.includes('const x = "日本語変数";'),
      false,
      'Must keep col 2 JS protected while cross-column :script is open',
    );

    const patchRes = patchRpgmExtraDocs(tmpRoot, dataDir, {
      'プロローグ開始': '序章開始',
      'ダイダレイアへようこそ！': '歡迎來到戴達萊亞！',
      'こんにちは！': '你好！',
    });
    assert.equal(patchRes.files_modified, 1);
    const patchedText = fs.readFileSync(csvPath, 'utf8');
    assert.ok(patchedText.includes('序章開始'));
    assert.ok(patchedText.includes('歡迎來到戴達萊亞！'));
    assert.ok(patchedText.includes('日本語変数'), 'Protected JS in col 2 must survive patching untouched');
    assert.equal(hasUnclosedColonScriptInRow(['town_op01', '序章開始\n:script\nES.sv(1, 0);', 'x', ':end']), false);
    assert.equal(hasUnclosedColonScriptInRow(['town_op01', '序章開始\n:script\nES.sv(1, 0);']), true);

    // Simulate column-count drift where col 3 (`:end`) was dropped in live CSV while row count stayed equal
    const driftedCsv = [
      'ID,Col1,Col2,Col3',
      'town_op01,"序章開始\n:script\nES.sv(1, 0);","const x = ""日本語変数"";"',
      'guild_01,"你好！",":script",":end"',
      '',
    ].join('\n');
    fs.writeFileSync(csvPath, driftedCsv, 'utf8');
    assert.equal(
      inspectRpgmGameDiagnostics(tmpRoot, dataDir, '3.0.17').unclosed_colon_scripts.length,
      1,
      'Diagnostics scanner must detect unclosed :script before heal',
    );
    assert.equal(healMutatedExtraCsvIfNeeded(tmpRoot, csvPath), true, 'Must heal row with column-count drift');
    assert.equal(
      inspectRpgmGameDiagnostics(tmpRoot, dataDir, '3.0.17').unclosed_colon_scripts.length,
      0,
      'Zero unclosed :script rows must remain after heal',
    );

    // Simulate polluted faptool_extra_backup (missing :end) while data_backup is pristine
    const extraBakPath = path.join(tmpRoot, 'faptool_extra_backup', 'data', 'unique', 'eventsOpening.csv');
    const dataBakDir = path.join(tmpRoot, 'data_backup', 'unique');
    fs.mkdirSync(dataBakDir, { recursive: true });
    fs.writeFileSync(path.join(dataBakDir, 'eventsOpening.csv'), pristineCsv, 'utf8');
    fs.writeFileSync(extraBakPath, driftedCsv, 'utf8');
    fs.writeFileSync(csvPath, driftedCsv, 'utf8');
    assert.equal(
      healMutatedExtraCsvIfNeeded(tmpRoot, csvPath),
      true,
      'Must prefer pristine data_backup over corrupted faptool_extra_backup',
    );
    assert.equal(
      inspectRpgmGameDiagnostics(tmpRoot, dataDir, '3.0.17').unclosed_colon_scripts.length,
      0,
      'Healing via data_backup preference must resolve all unclosed :script rows',
    );

    // 3. Control code protection for MessageAlignCenter (\ac/\al/\ar) + MenuHook translation of `​】 ac- ダイダレイアの迷宮 0階 -`
    const { masked, tags } = protectControlCodes('\\ac- ダイダレイアの迷宮 0階 -');
    assert.ok(tags.includes('\\ac'), 'controlCodes must mask \\ac alignment code');
    assert.equal(
      restoreControlCodes(masked.replace('ダイダレイアの迷宮', '戴達萊亞的迷宮'), tags),
      '\\ac- 戴達萊亞的迷宮 0階 -',
    );

    const menuJs = renderMenuHookPluginJs({
      'ダイダレイアの迷宮': '戴達萊亞的迷宮',
    });
    const drawnEx: string[] = [];
    function Window_Base() {}
    Window_Base.prototype.drawTextEx = function (t: string) {
      drawnEx.push(t);
    };
    const menuSandbox: Record<string, unknown> = {
      Window_Base,
      console: { log: () => {}, warn: () => {} },
    };
    menuSandbox.window = menuSandbox;
    vm.runInNewContext(menuJs, menuSandbox);

    const win = new (Window_Base as unknown as new () => { drawTextEx: (t: string) => void })();
    win.drawTextEx('\u200b】 ac- ダイダレイアの迷宮 0階 -');
    win.drawTextEx('】ac- ダイダレイアの迷宮 1階 -');
    win.drawTextEx('\\ac- ダイダレイアの迷宮 B2階 -');
    assert.equal(drawnEx[0], '\u200b】 ac- 戴達萊亞的迷宮 0階 -');
    assert.equal(drawnEx[1], '】ac- 戴達萊亞的迷宮 1階 -');
    assert.equal(drawnEx[2], '\\ac- 戴達萊亞的迷宮 B2階 -');

    // 4. Verify auto-upgrade of existing v3.0.18 FapTool_MenuTranslate.js containing GUARD_VER = 3018 -> GUARD_VER = 3019
    const pluginsDir = path.join(tmpRoot, 'js', 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    const menuPluginPath = path.join(pluginsDir, 'FapTool_MenuTranslate.js');
    fs.writeFileSync(
      menuPluginPath,
      [
        `// FapTool_MenuTranslate.js - Auto-generated by FapTool (v${MENU_HOOK_PLUGIN_VERSION})`,
        '(function() {',
        '    var DICT = {"ダイダレイアの迷宮":"戴達萊亞的迷宮"};',
        '    var HAS_JP = /[\\u3040-\\u30ff\\u4e00-\\u9fff]/;',
        '    var DECOR_WRAP_RE = /^$/;',
        '    var GUARD_VER = 3018;',
        '})();',
      ].join('\n'),
      'utf8',
    );
    assert.equal(
      upgradeMenuHookPluginIfNeeded(tmpRoot, menuPluginPath),
      true,
      'Must auto-upgrade MenuHook plugin from GUARD_VER 3018 to GUARD_VER 3019',
    );
    const nextMenuPlugin = fs.readFileSync(menuPluginPath, 'utf8');
    assert.ok(nextMenuPlugin.includes('GUARD_VER = 3019'));
    assert.ok(nextMenuPlugin.includes('DECOR_WRAP_RE'));
    assert.equal(nextMenuPlugin.includes('GI.prototype.command101 ='), false, 'Must never override Game_Interpreter.prototype.command101');
    assert.equal(upgradeMenuHookPluginIfNeeded(tmpRoot, menuPluginPath), false, 'Second upgrade pass must be idempotent');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});



