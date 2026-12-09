import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { getCachePath, TranslationCache } from './cache';
import { DEFAULT_CONFIG } from './configManager';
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
import { buildRoleModelCatalogs, estimateCostAndTime, getModelSpec } from './pricing';
import {
  isR18Text,
  R18_SYSTEM_PROMPT,
  SINGLE_POLISH_PROMPT,
  TWO_PASS_POLISH_PROMPT,
} from './prompts';
import { validateTranslation } from './qualityGuard';
import {
  analyzeGameQolMetadata,
  findRecollectionMaps,
  installQolPlugin,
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
  extractJsonItems,
  isPlaceholderApiKey,
  parseApiKeys,
  parseGlossaryText,
  selectR18PreviewSamples,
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
  createSessionToken,
  generateQrSvg,
  getPinFingerprint,
  hashAccessPin,
  normalizeRemoteHttpsUrl,
  verifyAccessPin,
  verifySessionToken,
} from './mobileAccess';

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
  // scan_plugins_js must default to false
  assert.equal(DEFAULT_CONFIG.scan_plugins_js, false);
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




