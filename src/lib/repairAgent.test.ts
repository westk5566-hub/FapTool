import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { TranslationCache } from './cache';
import { DEFAULT_CONFIG } from './configManager';
import {
  installMenuHookPlugin,
  loadAgentRuntimeDict,
  MENU_HOOK_PLUGIN_FILE,
  upgradeMenuHookPluginIfNeeded,
} from './menuHookPlugin';
import { classifyRemotePlayOnlyRequest } from './mobileAccess';
import {
  parseAgentJsonDecision,
  RepairIncidentStore,
  resolveAgentEndpoint,
  runRepairAgentSession,
} from './repairAgent';
import {
  applyRepairProposal,
  listRepairSnapshots,
  resolveConfinedGameFile,
  rollbackRepairSnapshot,
  runStaticIssuePreScan,
  validateRepairProposal,
} from './repairSandbox';
import type { TranslatorConfig } from './translator';

function createTempRpgmFixture(): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-repair-agent-'));
  const dataDir = path.join(tmpRoot, 'www', 'data');
  const backupDataDir = path.join(tmpRoot, 'www', 'data_backup');
  const extraBackupDir = path.join(tmpRoot, 'www', 'faptool_extra_backup', 'scenario');
  const scenarioDir = path.join(tmpRoot, 'www', 'scenario');
  const pluginsDir = path.join(tmpRoot, 'www', 'js', 'plugins');
  const jsDir = path.join(tmpRoot, 'www', 'js');

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(backupDataDir, { recursive: true });
  fs.mkdirSync(extraBackupDir, { recursive: true });
  fs.mkdirSync(scenarioDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(jsDir, { recursive: true });

  const systemJson = JSON.stringify({ gameTitle: '迷宮街ダイダレイア', locale: 'ja_JP' }, null, 2);
  fs.writeFileSync(path.join(dataDir, 'System.json'), systemJson, 'utf8');
  fs.writeFileSync(path.join(backupDataDir, 'System.json'), systemJson, 'utf8');

  const pluginsJs = 'var $plugins = [\n{"name":"HudCustom","status":true,"description":"","parameters":{}}\n];\n';
  fs.writeFileSync(path.join(jsDir, 'plugins.js'), pluginsJs, 'utf8');

  const hudPluginJs = [
    '(function() {',
    '  window.renderCustomHud = function() {',
    '    return { staminaLabel: "スタミナ", stateLabel: "状態" };',
    '  };',
    '})();',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(pluginsDir, 'HudCustom.js'), hudPluginJs, 'utf8');

  // Pristine backup has closed :end tag; current file lost :end during translation
  const cleanScenarioTxt = [
    ':name[エルフ騎士]',
    ':script',
    '$gameVariables.setValue(12, 100);',
    ':end',
    '迷宮の入口はここだ。',
    '',
  ].join('\n');
  const brokenScenarioTxt = [
    ':name[精靈騎士]',
    ':script',
    '$gameVariables.setValue(12, 100);',
    '：結束',
    '迷宮的入口就在這裡。',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(extraBackupDir, 'intro.txt'), cleanScenarioTxt, 'utf8');
  fs.writeFileSync(path.join(scenarioDir, 'intro.txt'), brokenScenarioTxt, 'utf8');

  return tmpRoot;
}

function makeDummyTranslatorConfig(): TranslatorConfig {
  return {
    apiBase: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    apiKeys: ['AIzaTestDummyKeyForUnitTestsOnly12345'],
    model: 'gemini-3.8-flash',
    reasoningEffort: 'low',
    targetLang: '繁體中文',
    batchSize: 20,
    concurrency: 5,
    maxRetries: 1,
    timeoutSec: 30,
    temperature: 0.2,
    glossary: {},
    uiPromptTemplate: '',
    r18PromptTemplate: '',
    polishPromptTemplate: '',
    singlePolishPromptTemplate: '',
    styleId: 'default',
    styleName: '預設風格',
    twoPass: true,
    polishModel: 'gemini-4-hydrogen',
    polishReasoningEffort: 'low',
    polishApiBase: '',
    polishApiKeys: [],
    fallbackApiBase: 'https://api.deepseek.com',
    fallbackApiKeys: [],
    fallbackModel: 'deepseek-chat',
  };
}

test('resolveConfinedGameFile enforces strict directory confinement and blocks binaries/backups/snapshots', () => {
  const gameDir = createTempRpgmFixture();
  try {
    const ok = resolveConfinedGameFile(gameDir, 'www/scenario/intro.txt', { requireEditableExt: true });
    assert.equal(ok.relPath, 'www/scenario/intro.txt');

    assert.throws(() => resolveConfinedGameFile(gameDir, '../outside.json'), /安全沙盒攔截/);
    assert.throws(() => resolveConfinedGameFile(gameDir, '../../etc/passwd'), /安全沙盒攔截/);
    assert.throws(() => resolveConfinedGameFile(gameDir, 'Game.exe'), /禁止存取執行檔或二進位/);
    assert.throws(() => resolveConfinedGameFile(gameDir, 'www/data_backup/System.json'), /禁止直接修改原始備份/);
    assert.throws(
      () => resolveConfinedGameFile(gameDir, '.faptool_repair_snapshots/snap1/meta.json'),
      /禁止直接存取內部修復快照/,
    );
  } finally {
    fs.rmSync(gameDir, { recursive: true, force: true });
  }
});

test('runStaticIssuePreScan detects unclosed :end script tags, broken JSON with quick_proposal, and broken JS', () => {
  const gameDir = createTempRpgmFixture();
  try {
    // Corrupt Map001.json while providing a clean backup in www/data_backup/Map001.json
    fs.writeFileSync(
      path.join(gameDir, 'www', 'data_backup', 'Map001.json'),
      JSON.stringify({ events: [] }),
      'utf8',
    );
    fs.writeFileSync(path.join(gameDir, 'www', 'data', 'Map001.json'), '{"events": [BROKEN_JSON', 'utf8');

    // Corrupt a plugin JS syntax
    fs.writeFileSync(
      path.join(gameDir, 'www', 'js', 'plugins', 'BrokenPlugin.js'),
      'function broken( { return 1; }',
      'utf8',
    );

    const cache = new TranslationCache(path.join(gameDir, 'translations_cache.json'));
    const report = runStaticIssuePreScan({
      gameDir,
      cache,
      targetLang: '繁體中文',
      untranslatedSamples: ['スタミナ', '状態'],
    });

    assert.equal(report.engine, 'MV');
    assert.ok(report.findings.some((f) => f.kind === 'unclosed_colon_script' && f.location.includes('intro.txt')));
    assert.ok(
      report.findings.some((f) => f.kind === 'invalid_json' && f.location.includes('Map001.json') && f.backup_available),
    );
    assert.ok(report.findings.some((f) => f.kind === 'invalid_plugin_js' && f.location.includes('BrokenPlugin.js')));
    assert.ok(report.findings.some((f) => f.kind === 'untranslated_runtime_sample'));

    // Quick proposal automatically offers restoring both unclosed :end intro.txt and corrupted Map001.json from backup
    assert.ok(report.quick_proposal);
    assert.equal(report.quick_proposal.hunks.length, 2);
    assert.ok(report.quick_proposal.hunks.every((h) => h.type === 'restore_file_from_backup' && h.valid));
    assert.ok(report.quick_proposal.hunks.some((h) => h.target_file?.includes('intro.txt')));
    assert.ok(report.quick_proposal.hunks.some((h) => h.target_file?.includes('Map001.json')));
  } finally {
    fs.rmSync(gameDir, { recursive: true, force: true });
  }
});

test('validateRepairProposal blocks invalid JSON, invalid JS AST, and unclosed :script while auto-aligning cache control codes', () => {
  const gameDir = createTempRpgmFixture();
  try {
    const cache = new TranslationCache(path.join(gameDir, 'translations_cache.json'));

    const validated = validateRepairProposal({
      gameDir,
      cache,
      targetLang: '繁體中文',
      modelUsed: 'gemini-4-hydrogen',
      rootCause: '測試語法安全守門員',
      summary: '驗證閘門測試',
      rawHunks: [
        {
          id: 'bad_json',
          type: 'file_hunk_patch',
          description: '故意損壞 JSON',
          target_file: 'www/data/System.json',
          search_block: '"gameTitle": "迷宮街ダイダレイア",',
          replace_block: '"gameTitle": "迷宮街" INVALID_JSON',
        },
        {
          id: 'bad_js',
          type: 'file_hunk_patch',
          description: '故意寫錯 JS 括號',
          target_file: 'www/js/plugins/HudCustom.js',
          search_block: 'return { staminaLabel: "スタミナ", stateLabel: "状態" };',
          replace_block: 'return { staminaLabel: "體力", stateLabel: "狀態" ;',
        },
        {
          id: 'good_end_fix',
          type: 'file_hunk_patch',
          description: '修復 intro.txt 被誤翻的 :end 標籤',
          target_file: 'www/scenario/intro.txt',
          search_block: '$gameVariables.setValue(12, 100);\n：結束',
          replace_block: '$gameVariables.setValue(12, 100);\n:end',
        },
        {
          id: 'good_cache',
          type: 'cache_update',
          description: '補齊控制碼遺失譯文',
          entries: [{ source: '\\C[2]危険な迷宮\\C[0]', target: '危險的迷宮' }],
        },
        {
          id: 'bad_placeholder',
          type: 'cache_update',
          description: '遺失動態變數控制碼',
          entries: [{ source: '現在の体力は\\V[12]です', target: '目前的體力如上' }],
        },
      ],
    });

    const byId = new Map(validated.hunks.map((h) => [h.id, h]));
    assert.equal(byId.get('bad_json')?.valid, false);
    assert.match(byId.get('bad_json')?.validation_error || '', /JSON/);

    assert.equal(byId.get('bad_js')?.valid, false);
    assert.match(byId.get('bad_js')?.validation_error || '', /JavaScript/);

    assert.equal(byId.get('good_end_fix')?.valid, true);
    assert.ok(byId.get('good_end_fix')?.diff_lines.some((l) => l.type === 'add' && l.content.includes(':end')));

    assert.equal(byId.get('good_cache')?.valid, true);
    // Control codes \C[2] and \C[0] should be preserved/repaired automatically
    assert.match(byId.get('good_cache')?.entries?.[0]?.target || '', /\\C\[2\]/);
    assert.match(byId.get('good_cache')?.entries?.[0]?.target || '', /\\C\[0\]/);

    assert.equal(byId.get('bad_placeholder')?.valid, false);
    assert.match(byId.get('bad_placeholder')?.validation_error || '', /\\V\[12\]/);
  } finally {
    fs.rmSync(gameDir, { recursive: true, force: true });
  }
});

test('runRepairAgentSession executes read-only tools, strips <think> blocks, and self-corrects invalid hunk anchors', async () => {
  const gameDir = createTempRpgmFixture();
  try {
    const cache = new TranslationCache(path.join(gameDir, 'translations_cache.json'));
    const cfg = { ...DEFAULT_CONFIG, game_dir: gameDir, agent_model: '', agent_reasoning_effort: 'high' };
    const tCfg = makeDummyTranslatorConfig();

    const resolved = resolveAgentEndpoint(cfg, tCfg);
    assert.equal(resolved.model, 'gemini-4-hydrogen');
    assert.equal(resolved.reasoningEffort, 'high');

    // Verify <think> tag & code fence stripping
    const parsedThink = parseAgentJsonDecision(
      '<think>Let me analyze the unclosed :end error...</think>\n```json\n{"thought_summary":"先讀取檔案","action":"call_tools","tool_calls":[{"tool":"read_file_lines","args":{"file":"www/scenario/intro.txt","start_line":1,"end_line":10,"compare_with_backup":true}}]}\n```',
    );
    assert.equal(parsedThink.action, 'call_tools');
    assert.equal(parsedThink.tool_calls?.[0]?.tool, 'read_file_lines');

    let llmTurn = 0;
    const mockCaller = async () => {
      llmTurn += 1;
      if (llmTurn === 1) {
        // Turn 1: Read intro.txt comparing with backup
        return JSON.stringify({
          thought_summary: '檢視 intro.txt 與原始備份的差異以定位未閉合的 :end 標籤',
          action: 'call_tools',
          tool_calls: [
            {
              tool: 'read_file_lines',
              args: { file: 'www/scenario/intro.txt', start_line: 1, end_line: 10, compare_with_backup: true },
            },
          ],
        });
      }
      if (llmTurn === 2) {
        // Turn 2: Intentionally include line numbers in search_block so validator rejects & triggers self-correction
        return JSON.stringify({
          thought_summary: '嘗試提交修補方案（測試自動校正）',
          action: 'propose_repair',
          summary: '修復 intro.txt :end 標籤與 HUD 漏翻',
          root_cause: 'intro.txt 第 4 行 :end 被誤譯為「：結束」，且 HudCustom.js 的スタミナ未納入選單字典。',
          severity: 'high',
          hunks: [
            {
              id: 'h1',
              type: 'file_hunk_patch',
              description: '還原 :end 閉合標籤',
              target_file: 'www/scenario/intro.txt',
              search_block: '3: $gameVariables.setValue(12, 100);\n4: ：結束',
              replace_block: '$gameVariables.setValue(12, 100);\n:end',
            },
          ],
        });
      }
      // Turn 3 (Automatic self-correction turn): Clean exact search_block + runtime_dict_inject
      return JSON.stringify({
        thought_summary: '移除行號前綴並補上 HUD 執行期字典',
        action: 'propose_repair',
        summary: '修復 intro.txt :end 標籤並補齊 HUD 漏翻',
        root_cause: 'intro.txt 第 4 行 :end 被誤譯為「：結束」導致腳本未閉合報錯；另補齊 HUD「スタミナ」執行期翻譯。',
        severity: 'high',
        hunks: [
          {
            id: 'h1',
            type: 'file_hunk_patch',
            description: '還原 :end 閉合標籤',
            target_file: 'www/scenario/intro.txt',
            search_block: '$gameVariables.setValue(12, 100);\n：結束',
            replace_block: '$gameVariables.setValue(12, 100);\n:end',
          },
          {
            id: 'h2',
            type: 'runtime_dict_inject',
            description: '注入 HUD 漏翻詞條至執行期攔截字典',
            dict_entries: { スタミナ: '體力', 状態: '狀態' },
          },
        ],
      });
    };

    const stepsSeen: string[] = [];
    const session = await runRepairAgentSession({
      gameDir,
      cache,
      cfg,
      tCfg,
      userPrompt: 'スクリプトが :endタグ で閉じられていません。而且左下角 Stamina/状態 沒翻譯',
      llmCaller: mockCaller,
      onStep: (st) => stepsSeen.push(`${st.kind}:${st.title}`),
    });

    assert.equal(llmTurn, 3, 'Should perform 1 tool turn + 1 initial proposal + 1 self-correction turn');
    assert.equal(session.proposal.hunks.length, 2);
    assert.ok(session.proposal.hunks.every((h) => h.valid));
    assert.ok(stepsSeen.some((s) => s.startsWith('tool_call:')));

    // Verify disk was NOT touched during diagnosis!
    assert.ok(fs.readFileSync(path.join(gameDir, 'www', 'scenario', 'intro.txt'), 'utf8').includes('：結束'));

    // Now test atomic apply + menuHookPlugin persistence + 1-click lossless rollback!
    const origIntroBytes = fs.readFileSync(path.join(gameDir, 'www', 'scenario', 'intro.txt'));
    installMenuHookPlugin(gameDir, {}, []);

    const applied = applyRepairProposal({
      gameDir,
      proposal: session.proposal,
      cache,
      targetLang: '繁體中文',
    });

    assert.equal(applied.applied_count, 2);
    const patchedIntro = fs.readFileSync(path.join(gameDir, 'www', 'scenario', 'intro.txt'), 'utf8');
    assert.ok(patchedIntro.includes(':end'));
    assert.ok(!patchedIntro.includes('：結束'));

    // Verify runtime dict persisted & injected into FapTool_MenuTranslate.js even across plugin upgrades
    const runtimeDict = loadAgentRuntimeDict(gameDir);
    assert.equal(runtimeDict['スタミナ'], '體力');
    const menuPluginPath = path.join(gameDir, 'www', 'js', 'plugins', MENU_HOOK_PLUGIN_FILE);
    upgradeMenuHookPluginIfNeeded(path.join(gameDir, 'www'), menuPluginPath);
    const menuPluginSrc = fs.readFileSync(menuPluginPath, 'utf8');
    assert.ok(menuPluginSrc.includes('スタミナ'));
    assert.ok(menuPluginSrc.includes('體力'));

    const snapsBeforeRollback = listRepairSnapshots(gameDir);
    assert.equal(snapsBeforeRollback.length, 1);
    assert.equal(snapsBeforeRollback[0].rolled_back_at, undefined);

    // 1-Click Rollback!
    const rolled = rollbackRepairSnapshot({
      gameDir,
      snapshotId: applied.snapshot.id,
      cache,
    });
    assert.ok(rolled.rolled_back_at);

    const restoredIntroBytes = fs.readFileSync(path.join(gameDir, 'www', 'scenario', 'intro.txt'));
    assert.deepEqual(restoredIntroBytes, origIntroBytes);
    assert.deepEqual(loadAgentRuntimeDict(gameDir), {});
  } finally {
    fs.rmSync(gameDir, { recursive: true, force: true });
  }
});

test('RepairIncidentStore deduplicates bursts and Remote Play-Only firewall isolates /api/agent/*', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faptool-incidents-'));
  try {
    const store = new RepairIncidentStore(path.join(tmpDir, 'repair_incidents.json'));
    const first = store.createIncident({
      source: 'play_shell_remote',
      game_id: 'g1',
      game_title: '迷宮街ダイダレイア',
      game_dir: '/tmp/g1',
      error_title: 'スクリプトが :endタグ で閉じられていません。',
      error_report: 'Error: スクリプトが :endタグ で閉じられていません。',
      untranslated_samples: ['スタミナ'],
    });
    const dup = store.createIncident({
      source: 'play_shell_remote',
      game_id: 'g1',
      game_title: '迷宮街ダイダレイア',
      game_dir: '/tmp/g1/.',
      error_title: 'スクリプトが :endタグ で閉じられていません。',
      error_report: 'Error: スクリプトが :endタグ で閉じられていません。',
      untranslated_samples: ['状態'],
    });
    assert.equal(first.id, dup.id);
    assert.deepEqual(dup.untranslated_samples.sort(), ['スタミナ', '状態'].sort());
    assert.equal(store.countPending('/tmp/g1'), 1);

    // Remote Play-Only firewall checks
    assert.equal(classifyRemotePlayOnlyRequest('POST', '/api/games/g1/incidents'), 'allow');
    assert.equal(classifyRemotePlayOnlyRequest('GET', '/api/agent/state'), 'deny_json');
    assert.equal(classifyRemotePlayOnlyRequest('POST', '/api/agent/diagnose_stream'), 'deny_json');
    assert.equal(classifyRemotePlayOnlyRequest('POST', '/api/agent/apply'), 'deny_json');
    assert.equal(classifyRemotePlayOnlyRequest('POST', '/api/agent/rollback'), 'deny_json');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST SSE diagnose_stream route uses res.on(close) instead of req.on(close) to avoid premature abort on Node 20/22', async () => {
  const routeSrc = fs.readFileSync(path.resolve(process.cwd(), 'src', 'routes', 'repairAgent.ts'), 'utf8');
  assert.equal(routeSrc.includes("req.on('close'"), false, 'Must not attach abort handler to req close on POST SSE');
  assert.ok(routeSrc.includes("res.on('close'"), 'Must monitor res close for real client disconnects');
  assert.ok(routeSrc.includes('!res.writableEnded'), 'Must check !res.writableEnded before setting stopSignal');

  // Verify live Express POST SSE behavior on the current Node runtime
  const express = (await import('express')).default;
  const app = express();
  app.use(express.json());
  let stoppedMidStream = false;
  app.post('/sse-test', async (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.flushHeaders?.();
    const stopSignal = { stopped: false };
    res.on('close', () => {
      if (!res.writableEnded) stopSignal.stopped = true;
    });
    res.write('event: step\ndata: {"turn":1}\n\n');
    await new Promise((r) => setTimeout(r, 40));
    stoppedMidStream = stopSignal.stopped;
    res.write(`event: result\ndata: ${JSON.stringify({ ok: !stopSignal.stopped })}\n\n`);
    res.end();
  });

  const server = app.listen(0);
  try {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const resp = await fetch(`http://127.0.0.1:${port}/sse-test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'test multi-turn' }),
    });
    const text = await resp.text();
    assert.equal(stoppedMidStream, false, 'res.on(close) must NOT fire while POST SSE response is still streaming');
    assert.ok(text.includes('"ok":true'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
