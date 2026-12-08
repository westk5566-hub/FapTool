"""Comprehensive v2.0 tests: word-wrap, static dict, R18 routing, batching, multi-key, fallback, two-pass, patch/restore."""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from cache_db import TranslationCache
from control_codes import protect_control_codes, restore_control_codes, wrap_rpgm_text
from prompts import is_r18_text
from rpgm_parser import (
    extract_database_terms,
    extract_entries,
    patch_game,
    restore_data_dir,
)
from translator_api import (
    TranslatorConfig,
    generate_glossary_with_ai,
    parse_api_keys,
    parse_glossary_text,
    polish_single_with_ai,
    translate_entries,
)


def _create_mock_game(root: Path) -> Path:
    data_dir = root / "www" / "data"
    data_dir.mkdir(parents=True, exist_ok=True)

    (data_dir / "System.json").write_text(
        json.dumps(
            {
                "gameTitle": "Sample R18 RPG",
                "currencyUnit": "G",
                "terms": {
                    "commands": ["戦う", "逃げる"],
                },
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )

    (data_dir / "Map001.json").write_text(
        json.dumps(
            {
                "displayName": "Starting Village",
                "events": [
                    None,
                    {
                        "id": 1,
                        "pages": [
                            {
                                "list": [
                                    {
                                        "code": 401,
                                        "parameters": [
                                            r"\N[1]「おはようございます、今日もいい天気ですね！」"
                                        ],
                                    },
                                    {
                                        "code": 401,
                                        "parameters": [
                                            r"\N[1]「あっ…♥ そこ、だめぇ…イッちゃう♥！」"
                                        ],
                                    },
                                    {
                                        "code": 102,
                                        "parameters": [["はい", "いいえ"], 1],
                                    },
                                ]
                            }
                        ],
                    },
                ],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    return root


class TestV2Pipeline(unittest.TestCase):
    def test_word_wrap_ignores_control_codes(self) -> None:
        text = r"\N[1]\C[2]這是一段非常長的測試對話，用來驗證在忽略控制碼的情況下是否能正確自動折行。\C[0]"
        wrapped = wrap_rpgm_text(text, max_width=24)
        self.assertIn("\n", wrapped)
        # Control codes must remain intact
        self.assertIn(r"\N[1]\C[2]", wrapped)
        self.assertIn(r"\C[0]", wrapped)

    def test_parse_api_keys(self) -> None:
        keys = parse_api_keys("key1\nkey2, key3\n\n")
        self.assertEqual(keys, ["key1", "key2", "key3"])

    def test_r18_detection(self) -> None:
        self.assertTrue(is_r18_text("あっ…♥ イッちゃう！"))
        self.assertFalse(is_r18_text("おはようございます"))

    def test_batch_multikey_fallback_twopass_patch(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            game_root = _create_mock_game(Path(tmp))
            entries = extract_entries(game_root)

            cats = {e.text: e.category for e in entries}
            self.assertEqual(cats[r"\N[1]「あっ…♥ そこ、だめぇ…イッちゃう♥！」"], "r18")
            self.assertEqual(cats["はい"], "ui")

            cache = TranslationCache(Path(tmp) / "cache.db")
            cfg = TranslatorConfig(
                api_keys=["keyA", "keyB"],
                model="gemini-3.8-flash",
                reasoning_effort="low",
                batch_size=2,
                concurrency=4,
                two_pass=True,
                polish_model="gemini-4-hydrogen",
                glossary=parse_glossary_text("Harold=哈羅德"),
            )

            seen_keys = []
            seen_models = []
            seen_reasoning = []

            async def _fake_call(
                client,
                api_base,
                api_key,
                model,
                reasoning_effort,
                temperature,
                max_retries,
                system_prompt,
                user_text,
                json_mode=True,
            ):
                seen_keys.append(api_key)
                seen_models.append(model)
                seen_reasoning.append(reasoning_effort)
                if not json_mode:
                    line = user_text.splitlines()[-1]
                    return f"[ZH]{line}"
                req = json.loads(user_text)
                items = req["items"]
                # Simulate batch JSON failure once on Pass 1 to test fallback!
                if (
                    model == "gemini-3.8-flash"
                    and len(items) > 1
                    and "おはようございます" in items[0]["text"]
                ):
                    return "INVALID_JSON_TRIGGER_FALLBACK"
                prefix = "[POLISH]" if model == "gemini-4-hydrogen" else "[ZH]"
                return json.dumps(
                    {
                        "items": [
                            {"id": it["id"], "text": f"{prefix}{it['text']}"}
                            for it in items
                        ]
                    },
                    ensure_ascii=False,
                )

            with patch("translator_api._call_chat_completion", new=AsyncMock(side_effect=_fake_call)):
                results = asyncio.run(translate_entries(entries, cfg, cache))

            # Static dict hits shouldn't call API
            self.assertEqual(results["はい"], "是")
            self.assertEqual(results["いいえ"], "否")
            self.assertEqual(results["戦う"], "戰鬥")
            self.assertEqual(results["逃げる"], "逃跑")

            # Fallback & Two-pass should succeed for dialogue/r18
            r18_src = r"\N[1]「あっ…♥ そこ、だめぇ…イッちゃう♥！」"
            self.assertIn("[POLISH]", results[r18_src])
            self.assertIn(r"\N[1]", results[r18_src])

            # Multi-key round-robin & both models used
            self.assertTrue("keyA" in seen_keys and "keyB" in seen_keys)
            self.assertIn("gemini-3.8-flash", seen_models)
            self.assertIn("gemini-4-hydrogen", seen_models)
            self.assertIn("low", seen_reasoning)

            # Search editor test
            found = cache.search("繁體中文", "POLISH")
            self.assertGreaterEqual(len(found), 1)

            # Patch & Restore
            stats = patch_game(game_root, results, create_backup=True, wrap_width=24)
            self.assertEqual(stats["files_modified"], 2)
            self.assertTrue(restore_data_dir(game_root))

            cache.close()

    def test_auto_glossary_and_single_polish(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            game_root = _create_mock_game(Path(tmp))
            (game_root / "www" / "data" / "Actors.json").write_text(
                json.dumps([None, {"id": 1, "name": "ハルカ", "nickname": "勇者"}]),
                encoding="utf-8",
            )
            terms = extract_database_terms(game_root)
            self.assertIn("ハルカ", terms)
            self.assertIn("勇者", terms)

            cfg = TranslatorConfig(api_keys=["k1"], model="gemini-3.8-flash")

            with patch(
                "translator_api._call_chat_completion",
                new=AsyncMock(return_value="ハルカ=遙\n勇者=勇者\n```"),
            ):
                gloss = asyncio.run(generate_glossary_with_ai(terms, cfg))
            self.assertEqual(gloss, "ハルカ=遙\n勇者=勇者")

            with patch(
                "translator_api._call_chat_completion",
                new=AsyncMock(return_value="__TAG_0__啊、騷穴要壞掉了♥！"),
            ):
                polished = asyncio.run(
                    polish_single_with_ai(
                        r"\N[1]あっ…♥",
                        r"\N[1]啊…♥",
                        cfg,
                    )
                )
            self.assertEqual(polished, r"\N[1]啊、騷穴要壞掉了♥！")

    def test_pricing_font_config_and_web_api(self) -> None:
        from config_manager import load_config, save_config
        from font_manager import apply_tc_font, restore_tc_font
        from pricing import estimate_cost_and_time
        from translator_api import preview_r18_samples
        from web_app import RequestHandler
        from http.server import ThreadingHTTPServer
        import threading
        import httpx

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            game_root = _create_mock_game(root / "game")

            # 1. Config persistence
            cfg_file = root / "config.json"
            save_config(cfg_file, {"model": "gemini-4-hydrogen", "wrap_width": 24})
            loaded = load_config(cfg_file)
            self.assertEqual(loaded["model"], "gemini-4-hydrogen")

            # 2. Font replacement & restore
            fonts_dir = game_root / "www" / "fonts"
            fonts_dir.mkdir(parents=True, exist_ok=True)
            orig_font = fonts_dir / "mplus-1m-regular.ttf"
            orig_font.write_bytes(b"ORIGINAL_JP_FONT")
            fake_tc = root / "NotoSansTC-Regular.otf"
            fake_tc.write_bytes(b"NOTO_SANS_TC_FONT")

            f_res = apply_tc_font(game_root, fake_tc)
            self.assertIn("mplus-1m-regular.ttf", f_res["replaced_files"])
            self.assertEqual(orig_font.read_bytes(), b"NOTO_SANS_TC_FONT")
            self.assertEqual(restore_tc_font(game_root), 1)
            self.assertEqual(orig_font.read_bytes(), b"ORIGINAL_JP_FONT")

            # 3. Cost & time estimator
            entries = extract_entries(game_root)
            cache = TranslationCache(root / "c.db")
            cfg = TranslatorConfig(
                api_keys=["k1"],
                model="gemini-3.8-flash",
                reasoning_effort="low",
                two_pass=True,
                polish_model="gemini-4-hydrogen",
            )
            est = estimate_cost_and_time(entries, cache, cfg)
            self.assertGreater(est["pending_count"], 0)
            self.assertGreater(est["est_usd"], 0.0)
            self.assertEqual(est["recommended_reasoning"], "low")
            cache.close()

            # 4. Preview 3 R18 samples
            with patch(
                "translator_api._call_chat_completion",
                new=AsyncMock(
                    return_value=json.dumps(
                        {"items": [{"id": 0, "text": "啊嗯……♥"}, {"id": 1, "text": "早安"}]},
                        ensure_ascii=False,
                    )
                ),
            ):
                samples = asyncio.run(preview_r18_samples(entries, cfg, count=2))
            self.assertEqual(len(samples), 2)

            # 5. Live Web UI HTTP Server check
            srv = ThreadingHTTPServer(("127.0.0.1", 0), RequestHandler)
            port = srv.server_address[1]
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            try:
                base = f"http://127.0.0.1:{port}"
                r_home = httpx.get(f"{base}/")
                self.assertEqual(r_home.status_code, 200)
                self.assertIn("Gemini R18 Web UI", r_home.text)

                r_models = httpx.get(f"{base}/api/models")
                self.assertEqual(r_models.status_code, 200)
                model_ids = [m["model_id"] for m in r_models.json()]
                self.assertIn("gemini-3.8-flash", model_ids)
                self.assertIn("gemini-4-hydrogen", model_ids)
                self.assertIn("gemini-3.1-flash-lite", model_ids)

                r_est = httpx.post(
                    f"{base}/api/estimate",
                    json={"game_dir": str(game_root), "model": "gemini-3.8-flash"},
                )
                self.assertEqual(r_est.status_code, 200)
                self.assertIn("est_usd", r_est.json())
            finally:
                srv.shutdown()
                srv.server_close()

    def test_qol_plugin_and_prompt_formatting(self) -> None:
        from prompts import R18_SYSTEM_PROMPT, TWO_PASS_POLISH_PROMPT, UI_SYSTEM_PROMPT
        from qol_plugin import find_recollection_maps, install_qol_plugin, restore_qol_plugin

        # Verify all prompt templates format cleanly without KeyError/ValueError
        for tpl in (UI_SYSTEM_PROMPT, R18_SYSTEM_PROMPT, TWO_PASS_POLISH_PROMPT):
            rendered = tpl.format(target_lang="繁體中文", glossary_block="")
            self.assertIn("繁體中文", rendered)

        with tempfile.TemporaryDirectory() as tmp:
            game_root = _create_mock_game(Path(tmp))
            data_dir = game_root / "www" / "data"
            (data_dir / "MapInfos.json").write_text(
                json.dumps([None, {"id": 1, "name": "村莊"}, {"id": 9, "name": "CG回想部屋"}]),
                encoding="utf-8",
            )
            js_dir = game_root / "www" / "js"
            js_dir.mkdir(parents=True, exist_ok=True)
            plugins_js = js_dir / "plugins.js"
            plugins_js.write_text('var $plugins = [{"name":"Core","status":true}];', encoding="utf-8")

            maps = find_recollection_maps(game_root)
            self.assertEqual(maps[0]["id"], 9)

            info = install_qol_plugin(game_root)
            self.assertEqual(info["recollection_map_id"], 9)
            self.assertIn("R18Translator_QoL", plugins_js.read_text("utf-8"))
            qol_js = (js_dir / "plugins" / "R18Translator_QoL.js").read_text("utf-8")
            self.assertIn("1.5", qol_js)
            self.assertIn("F9", qol_js)
            self.assertIn("F10", qol_js)
            self.assertIn("TITLE_SUFFIX", qol_js)

            self.assertTrue(restore_qol_plugin(game_root))
            self.assertNotIn("R18Translator_QoL", plugins_js.read_text("utf-8"))
            self.assertFalse((js_dir / "plugins" / "R18Translator_QoL.js").is_file())

    def test_failed_marker_and_editor_filter(self) -> None:
        from rpgm_parser import TextEntry

        with tempfile.TemporaryDirectory() as tmp:
            cache = TranslationCache(Path(tmp) / "c.db")
            cfg = TranslatorConfig(api_keys=["k1"], model="gemini-3.8-flash", batch_size=2)
            entries = [
                TextEntry(text="normal_line", category="dialogue"),
                TextEntry(text="blocked_line", category="r18"),
            ]

            async def _always_fail_blocked(*args, **kwargs):
                user_text = kwargs.get("user_text", args[8] if len(args) > 8 else "")
                if "blocked_line" in user_text:
                    raise RuntimeError("SAFETY_REFUSAL")
                return "正常譯文"

            with patch("translator_api._call_chat_completion", new=AsyncMock(side_effect=_always_fail_blocked)):
                failed = []
                asyncio.run(translate_entries(entries, cfg, cache, failed_out=failed))

            self.assertEqual(len(failed), 1)
            self.assertEqual(failed[0].text, "blocked_line")
            self.assertEqual(cache.count_failed("繁體中文"), 1)
            self.assertEqual(cache.get_failed_sources("繁體中文"), ["blocked_line"])
            # get() should return None for __FAILED__ so resume retries it
            self.assertIsNone(cache.get("blocked_line", "繁體中文"))

            rows_failed = cache.search("繁體中文", only_failed=True)
            self.assertEqual(len(rows_failed), 1)
            self.assertEqual(rows_failed[0][0], "blocked_line")
            self.assertEqual(rows_failed[0][2], "__FAILED__")
            cache.close()

    def test_existing_translation_polish_and_retranslate(self) -> None:
        from rpgm_parser import has_backup_dir
        from translator_api import polish_existing_entries

        with tempfile.TemporaryDirectory() as tmp:
            game_root = _create_mock_game(Path(tmp))
            entries = extract_entries(game_root)
            cache = TranslationCache(Path(tmp) / "c.db")
            cfg = TranslatorConfig(
                api_keys=["k1"],
                model="gemini-3.8-flash",
                polish_model="gemini-4-hydrogen",
                batch_size=5,
            )

            # Seed initial translation and patch game (creating data_backup)
            for e in entries:
                cache.set(e.text, "繁體中文", f"[OLD]{e.text}", model="old")
            patch_game(game_root, cache.get_all_map("繁體中文"), create_backup=True, wrap_width=0)
            self.assertTrue(has_backup_dir(game_root))

            # Even after patching, extract_entries reads original Japanese from data_backup!
            entries_after = extract_entries(game_root)
            self.assertEqual([e.text for e in entries_after], [e.text for e in entries])

            # Batch polish existing translations
            async def _fake_polish(*args, **kwargs):
                user_text = kwargs.get("user_text", args[8] if len(args) > 8 else "")
                req = json.loads(user_text)
                return json.dumps(
                    {
                        "items": [
                            {"id": it["id"], "text": it["text"].replace("[OLD]", "[HOT]")}
                            for it in req["items"]
                        ]
                    },
                    ensure_ascii=False,
                )

            with patch("translator_api._call_chat_completion", new=AsyncMock(side_effect=_fake_polish)):
                polished_cnt = asyncio.run(polish_existing_entries(entries_after, cfg, cache))
            self.assertGreater(polished_cnt, 0)
            r18_src = r"\N[1]「あっ…♥ そこ、だめぇ…イッちゃう♥！」"
            self.assertTrue(cache.get(r18_src, "繁體中文").startswith("[HOT]"))

            # Clear cache for retranslate_all
            cleared = cache.clear_language("繁體中文")
            self.assertGreater(cleared, 0)
            self.assertEqual(cache.count("繁體中文"), 0)
            cache.close()

    def test_deepseek_fallback_adaptive_limiter_and_editor_flag(self) -> None:
        from rpgm_parser import TextEntry
        from translator_api import AdaptiveLimiter

        # 1. AdaptiveLimiter backoff & recovery
        async def _check_limiter() -> None:
            lim = AdaptiveLimiter(10)
            self.assertEqual(lim.current_limit, 10)
            new_lim = await lim.on_rate_limit()
            self.assertEqual(new_lim, 5)
            for _ in range(5):
                await lim.on_success()
            self.assertEqual(lim.current_limit, 6)

        asyncio.run(_check_limiter())

        # 2. DeepSeek Layer 3 rescue
        with tempfile.TemporaryDirectory() as tmp:
            cache = TranslationCache(Path(tmp) / "c.db")
            cfg = TranslatorConfig(
                api_keys=["gemini_key"],
                model="gemini-3.8-flash",
                batch_size=2,
                fallback_api_base="https://openrouter.ai/api/v1",
                fallback_api_key="ds_free_key",
                fallback_model="deepseek/deepseek-chat-v3-0324:free",
            )
            entries = [
                TextEntry(text="normal_line", category="dialogue"),
                TextEntry(text="refused_r18_line", category="r18"),
            ]

            async def _gemini_refuses_deepseek_rescues(
                client,
                api_base,
                api_key,
                model,
                *args,
                **kwargs,
            ):
                user_text = kwargs.get("user_text", args[4] if len(args) > 4 else "")
                if api_key == "ds_free_key":
                    return "DeepSeek救回的譯文♥"
                if "refused_r18_line" in user_text:
                    raise RuntimeError("SAFETY_REFUSAL")
                return "正常譯文"

            with patch(
                "translator_api._call_chat_completion",
                new=AsyncMock(side_effect=_gemini_refuses_deepseek_rescues),
            ):
                failed = []
                results = asyncio.run(translate_entries(entries, cfg, cache, failed_out=failed))

            self.assertEqual(len(failed), 0)
            self.assertEqual(results["refused_r18_line"], "DeepSeek救回的譯文♥")
            rows = cache.search("繁體中文", "DeepSeek")
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0][0], "refused_r18_line")
            self.assertTrue(rows[0][2].startswith("deepseek:"))
            cache.close()

    def test_per_game_profile_plugins_js_export_zip_and_qol_f11(self) -> None:
        from config_manager import load_game_profile, save_config, save_game_profile
        from qol_plugin import install_qol_plugin
        from web_app import RequestHandler, STATE
        from http.server import ThreadingHTTPServer
        import io
        import threading
        import zipfile
        import httpx

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            game_root = _create_mock_game(root / "game")
            js_plugins_dir = game_root / "www" / "js" / "plugins"
            js_plugins_dir.mkdir(parents=True, exist_ok=True)
            (game_root / "www" / "js" / "plugins.js").write_text(
                'var $plugins = [];', encoding="utf-8"
            )
            custom_js = js_plugins_dir / "CustomMenu.js"
            custom_js.write_text('const TITLE_TEXT = "メニュー画面";\n', encoding="utf-8")

            # 1. Per-game profile save/load
            save_game_profile(
                game_root,
                {
                    "glossary_raw": "ハルカ=遙",
                    "target_lang": "繁體中文",
                    "wrap_width": 26,
                    "scan_plugins_js": True,
                },
            )
            prof = load_game_profile(game_root)
            self.assertEqual(prof["glossary_raw"], "ハルカ=遙")
            self.assertTrue(prof["scan_plugins_js"])

            # 2. scan_plugins_js extract, patch, restore
            entries_no_js = extract_entries(game_root, scan_plugins_js=False)
            entries_with_js = extract_entries(game_root, scan_plugins_js=True)
            self.assertNotIn("メニュー画面", [e.text for e in entries_no_js])
            self.assertIn("メニュー画面", [e.text for e in entries_with_js])

            patch_stats = patch_game(
                game_root,
                {"メニュー画面": "選單畫面"},
                create_backup=True,
                scan_plugins_js=True,
            )
            self.assertGreaterEqual(patch_stats["strings_replaced"], 1)
            self.assertIn("選單畫面", custom_js.read_text(encoding="utf-8"))
            self.assertTrue(restore_data_dir(game_root))
            self.assertIn("メニュー画面", custom_js.read_text(encoding="utf-8"))

            # 3. QoL Insert walk-through (no F5/Ctrl hijack) + Touch toolbar + F11
            install_qol_plugin(game_root)
            qol_text = (js_plugins_dir / "R18Translator_QoL.js").read_text(encoding="utf-8")
            self.assertIn("Insert", qol_text)
            self.assertIn("Ins:穿牆", qol_text)
            self.assertIn("r18_touch_wrap", qol_text)
            self.assertNotIn("keyCode === 116", qol_text)
            self.assertNotIn("Input.isPressed", qol_text)
            self.assertIn("walkThrough", qol_text)
            self.assertIn("F11", qol_text)
            self.assertIn("isDebugThrough", qol_text)
            self.assertIn("recoverAll", qol_text)

            # 4. /api/export_patch_zip endpoint
            orig_cfg_path = STATE.config_path
            tmp_cfg_path = root / "test_config.json"
            save_config(tmp_cfg_path, {"game_dir": str(game_root)})
            STATE.config_path = tmp_cfg_path
            srv = ThreadingHTTPServer(("127.0.0.1", 0), RequestHandler)
            port = srv.server_address[1]
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            try:
                r_zip = httpx.get(f"http://127.0.0.1:{port}/api/export_patch_zip")
                self.assertEqual(r_zip.status_code, 200)
                with zipfile.ZipFile(io.BytesIO(r_zip.content), "r") as zf:
                    names = zf.namelist()
                    self.assertTrue(any(n.endswith("System.json") for n in names))
                    self.assertTrue(any(n.endswith("R18Translator_QoL.js") for n in names))
            finally:
                srv.shutdown()
                srv.server_close()
                STATE.config_path = orig_cfg_path

    def test_library_manager_and_lan_server(self) -> None:
        from http.server import ThreadingHTTPServer
        import threading
        import httpx
        from lan_server import LanGameServer
        from library_manager import GameLibrary, find_web_root
        from web_app import RequestHandler, STATE

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            game_root = _create_mock_game(root / "my_r18_game")
            (game_root / "www" / "index.html").write_text(
                "<html><body>RPGM_INDEX</body></html>", encoding="utf-8"
            )
            (game_root / "www" / "js").mkdir(parents=True, exist_ok=True)
            (game_root / "www" / "js" / "app.js").write_text(
                "console.log('ok');", encoding="utf-8"
            )
            (root / "secret.txt").write_text("TOP_SECRET", encoding="utf-8")

            self.assertEqual(find_web_root(game_root), (game_root / "www").resolve())

            lib = GameLibrary(root / "library.json")
            entry = lib.register_game(str(game_root), cached_count=42, has_backup=True)
            gid = entry["id"]
            self.assertEqual(entry["engine"], "MV")
            self.assertEqual(entry["cached_count"], 42)
            self.assertEqual(len(lib.list_games()), 1)

            lan = LanGameServer(lib)
            st = lan.start(port=0)
            self.assertTrue(st["running"])
            lan_port = st["port"]
            try:
                r_portal = httpx.get(f"http://127.0.0.1:{lan_port}/")
                self.assertEqual(r_portal.status_code, 200)
                self.assertIn(f"/play/{gid}/", r_portal.text)

                r_play = httpx.get(f"http://127.0.0.1:{lan_port}/play/{gid}/")
                self.assertEqual(r_play.status_code, 200)
                self.assertIn("__R18_QOL_OUTER__", r_play.text)
                self.assertIn(f"/game/{gid}/", r_play.text)

                r_redir = httpx.get(
                    f"http://127.0.0.1:{lan_port}/game/{gid}", follow_redirects=False
                )
                self.assertEqual(r_redir.status_code, 302)
                self.assertEqual(r_redir.headers.get("location"), f"/game/{gid}/")

                r_idx = httpx.get(f"http://127.0.0.1:{lan_port}/game/{gid}/")
                self.assertEqual(r_idx.status_code, 200)
                self.assertIn("RPGM_INDEX", r_idx.text)
                self.assertIn("__r18_qol_auto.js", r_idx.text)

                r_qol = httpx.get(f"http://127.0.0.1:{lan_port}/game/{gid}/__r18_qol_auto.js")
                self.assertEqual(r_qol.status_code, 200)
                self.assertIn("__R18_QOL_LOADED__", r_qol.text)
                self.assertIn("initTouchToolbar", r_qol.text)

                r_js = httpx.get(f"http://127.0.0.1:{lan_port}/game/{gid}/js/app.js")
                self.assertEqual(r_js.status_code, 200)
                self.assertIn("javascript", r_js.headers.get("content-type", ""))

                r_head = httpx.head(f"http://127.0.0.1:{lan_port}/game/{gid}/js/app.js")
                self.assertEqual(r_head.status_code, 200)
                self.assertEqual(r_head.headers.get("accept-ranges"), "bytes")

                r_range = httpx.get(
                    f"http://127.0.0.1:{lan_port}/game/{gid}/js/app.js",
                    headers={"Range": "bytes=0-6"},
                )
                self.assertEqual(r_range.status_code, 206)
                self.assertEqual(r_range.text, "console")
            finally:
                lan.stop()

            # Test web_app /api/library and /api/lan/* endpoints
            orig_lib = STATE.library
            orig_lan = STATE.lan_server
            STATE.library = GameLibrary(root / "web_lib.json")
            STATE.lan_server = LanGameServer(STATE.library)
            srv = ThreadingHTTPServer(("127.0.0.1", 0), RequestHandler)
            wport = srv.server_address[1]
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            try:
                r_add = httpx.post(
                    f"http://127.0.0.1:{wport}/api/library/add",
                    json={"game_dir": str(game_root)},
                )
                self.assertEqual(r_add.status_code, 200)
                added_id = r_add.json()["game"]["id"]

                r_list = httpx.get(f"http://127.0.0.1:{wport}/api/library")
                self.assertEqual(len(r_list.json()["games"]), 1)

                r_start = httpx.post(
                    f"http://127.0.0.1:{wport}/api/lan/start", json={"port": 0}
                )
                self.assertTrue(r_start.json()["running"])

                r_stop = httpx.post(
                    f"http://127.0.0.1:{wport}/api/lan/stop", json={}
                )
                self.assertFalse(r_stop.json()["running"])

                r_rm = httpx.post(
                    f"http://127.0.0.1:{wport}/api/library/remove",
                    json={"id": added_id},
                )
                self.assertTrue(r_rm.json()["ok"])
                self.assertEqual(len(r_rm.json()["games"]), 0)
            finally:
                STATE.lan_server.stop()
                srv.shutdown()
                srv.server_close()
                STATE.library = orig_lib
                STATE.lan_server = orig_lan

    def test_rj_code_and_cover_management(self) -> None:
        import base64
        from http.server import ThreadingHTTPServer
        import threading
        import httpx
        from lan_server import LanGameServer
        from library_manager import GameLibrary, extract_rj_code
        from web_app import RequestHandler, STATE

        self.assertEqual(
            extract_rj_code(r"E:\Fapetool\GAME\RJ01047530\危ぶまれる変化"),
            "RJ01047530",
        )
        self.assertEqual(extract_rj_code("/games/rj998877/game"), "RJ998877")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            game_root = _create_mock_game(root / "RJ01047530" / "危ぶまれる変化")
            (game_root / "www" / "index.html").write_text("<html></html>", encoding="utf-8")
            lib = GameLibrary(root / "library.json")
            entry = lib.register_game(str(game_root))
            gid = entry["id"]
            self.assertEqual(entry["rj_code"], "RJ01047530")
            self.assertFalse(entry["has_cover"])

            # Test mocked DLsite cover fetch
            fake_jpg = b"\xff\xd8\xff\xe0" + b"FAKE_JPEG_DATA" * 30
            with patch(
                "library_manager.fetch_dlsite_cover_bytes",
                return_value=(fake_jpg, ".jpg"),
            ):
                saved = lib.ensure_dlsite_cover(gid, force=True)
            self.assertIsNotNone(saved)
            self.assertTrue(lib.get_game(gid)["has_cover"])

            # Test LAN mobile portal displays & serves /cover/<gid>
            lan = LanGameServer(lib)
            st = lan.start(port=0)
            try:
                r_portal = httpx.get(f"http://127.0.0.1:{st['port']}/")
                self.assertEqual(r_portal.status_code, 200)
                self.assertIn("RJ01047530", r_portal.text)
                self.assertIn(f"/cover/{gid}", r_portal.text)

                r_cov = httpx.get(f"http://127.0.0.1:{st['port']}/cover/{gid}")
                self.assertEqual(r_cov.status_code, 200)
                self.assertEqual(r_cov.content, fake_jpg)

                # Test /play/<gid>/ has Q button, 2-col grid, and syncPcSaves
                r_play = httpx.get(f"http://127.0.0.1:{st['port']}/play/{gid}/")
                self.assertEqual(r_play.status_code, 200)
                self.assertIn(">Q</button>", r_play.text)
                self.assertIn("grid-template-columns: repeat(2", r_play.text)
                self.assertIn("syncPcSaves", r_play.text)

                # Test PC local save sync endpoints (__r18_saves/*)
                base_game_url = f"http://127.0.0.1:{st['port']}/game/{gid}"
                r_w = httpx.post(
                    f"{base_game_url}/__r18_saves/write?name=file1",
                    content="FAKE_SAVE_PAYLOAD_123",
                )
                self.assertEqual(r_w.status_code, 200)
                self.assertTrue(r_w.json()["ok"])
                self.assertTrue((game_root / "www" / "save" / "file1.rpgsave").exists())

                r_list = httpx.get(f"{base_game_url}/__r18_saves/list")
                self.assertEqual(r_list.status_code, 200)
                self.assertEqual(r_list.json()["files"].get("file1"), "FAKE_SAVE_PAYLOAD_123")

                r_ex = httpx.get(f"{base_game_url}/__r18_saves/exists?name=file1")
                self.assertEqual(r_ex.status_code, 200)
                self.assertTrue(r_ex.json()["exists"])

                r_rd = httpx.get(f"{base_game_url}/__r18_saves/read?name=file1")
                self.assertEqual(r_rd.status_code, 200)
                self.assertEqual(r_rd.text, "FAKE_SAVE_PAYLOAD_123")
            finally:
                lan.stop()

            # Test web_app /api/library/upload_cover & /api/library/cover/<gid>
            orig_lib = STATE.library
            STATE.library = lib
            srv = ThreadingHTTPServer(("127.0.0.1", 0), RequestHandler)
            wport = srv.server_address[1]
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            try:
                fake_png = b"\x89PNG\r\n\x1a\n" + b"PNGDATA" * 10
                b64_uri = "data:image/png;base64," + base64.b64encode(fake_png).decode("ascii")
                r_up = httpx.post(
                    f"http://127.0.0.1:{wport}/api/library/upload_cover",
                    json={"id": gid, "filename": "my.png", "data_base64": b64_uri},
                )
                self.assertEqual(r_up.status_code, 200)
                self.assertTrue(r_up.json()["ok"])

                r_get = httpx.get(f"http://127.0.0.1:{wport}/api/library/cover/{gid}")
                self.assertEqual(r_get.status_code, 200)
                self.assertEqual(r_get.content, fake_png)

                # Test RJ01047530_patch.zip filename
                from config_manager import save_config
                orig_cfg = STATE.config_path
                tmp_cfg = root / "cfg_rj.json"
                save_config(tmp_cfg, {"game_dir": str(game_root)})
                STATE.config_path = tmp_cfg
                try:
                    r_zip = httpx.get(f"http://127.0.0.1:{wport}/api/export_patch_zip")
                    self.assertEqual(r_zip.status_code, 200)
                    self.assertIn(
                        "RJ01047530_patch.zip",
                        r_zip.headers.get("content-disposition", ""),
                    )
                finally:
                    STATE.config_path = orig_cfg

                # Test LAN IPs & Tailscale status keys present
                r_lan_st = httpx.get(f"http://127.0.0.1:{wport}/api/lan/status")
                self.assertEqual(r_lan_st.status_code, 200)
                self.assertIn("tailscale_ip", r_lan_st.json())
                self.assertIn("lan_ips", r_lan_st.json())

                # Tab 5 collab endpoints were removed
                r_cidx = httpx.get(f"http://127.0.0.1:{wport}/api/collab/index")
                self.assertEqual(r_cidx.status_code, 404)
            finally:
                srv.shutdown()
                srv.server_close()
                STATE.library = orig_lib


if __name__ == "__main__":
    unittest.main()
