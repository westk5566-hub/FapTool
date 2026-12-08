"""Option B Web UI Server (ThreadingHTTPServer + REST API) for RPG Maker MV/MZ Translator."""

from __future__ import annotations

import argparse
import asyncio
import base64
import io
import json
import mimetypes
import os
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser
import zipfile
from dataclasses import asdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional

from cache_db import TranslationCache
from config_manager import load_config, load_game_profile, save_config, save_game_profile
from font_manager import apply_tc_font, ensure_noto_sans_tc, restore_tc_font
from lan_server import LanGameServer
from library_manager import GameLibrary, extract_rj_code
from pricing import GEMINI_MODEL_CATALOG, estimate_cost_and_time
from prompts import R18_SYSTEM_PROMPT, UI_SYSTEM_PROMPT
from qol_plugin import install_qol_plugin, restore_qol_plugin
from rpgm_parser import (
    TextEntry,
    extract_database_terms,
    extract_entries,
    find_data_dir,
    has_backup_dir,
    patch_game,
    restore_data_dir,
)
from translator_api import (
    TranslatorConfig,
    generate_glossary_with_ai,
    parse_api_keys,
    parse_glossary_text,
    polish_existing_entries,
    polish_single_with_ai,
    preview_r18_samples,
    translate_entries,
)
from tray_helper import TrayController


def _base_dir() -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS)  # type: ignore[attr-defined]
    return Path(__file__).resolve().parent


def _app_data_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


class AppState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.config_path = _app_data_dir() / "config.json"
        self.assets_dir = _app_data_dir() / "assets"
        self.library = GameLibrary(_app_data_dir() / "library.json")
        self.lan_server = LanGameServer(self.library)
        self.ui_url = "http://127.0.0.1:8765/"
        self.tray: Optional[TrayController] = None
        self.running = False
        self.done = 0
        self.total = 0
        self.logs: List[str] = []
        self.failed_entries: List[TextEntry] = []
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._stop_event: Optional[asyncio.Event] = None

    def log(self, msg: str) -> None:
        with self.lock:
            self.logs.append(msg)
            if len(self.logs) > 400:
                self.logs = self.logs[-400:]

    def build_translator_config(self, cfg_dict: Dict[str, Any]) -> TranslatorConfig:
        return TranslatorConfig(
            api_base=str(cfg_dict.get("api_base", "")).strip(),
            api_keys=parse_api_keys(str(cfg_dict.get("api_keys_raw", ""))),
            model=str(cfg_dict.get("model", "gemini-3.8-flash")).strip(),
            reasoning_effort=str(cfg_dict.get("reasoning_effort", "low")).strip(),
            target_lang=str(cfg_dict.get("target_lang", "繁體中文")).strip(),
            batch_size=max(1, int(cfg_dict.get("batch_size", 20))),
            concurrency=max(1, int(cfg_dict.get("concurrency", 15))),
            glossary=parse_glossary_text(str(cfg_dict.get("glossary_raw", ""))),
            ui_prompt_template=UI_SYSTEM_PROMPT,
            r18_prompt_template=str(cfg_dict.get("r18_prompt", "")).strip() or R18_SYSTEM_PROMPT,
            two_pass=bool(cfg_dict.get("two_pass", False)),
            polish_model=str(cfg_dict.get("polish_model", "gemini-4-hydrogen")).strip(),
            polish_reasoning_effort=str(
                cfg_dict.get("polish_reasoning_effort", "low")
            ).strip(),
            fallback_api_base=str(
                cfg_dict.get("fallback_api_base", "https://openrouter.ai/api/v1")
            ).strip(),
            fallback_api_key=str(cfg_dict.get("fallback_api_key", "")).strip(),
            fallback_model=str(
                cfg_dict.get("fallback_model", "deepseek/deepseek-chat-v3-0324:free")
            ).strip(),
        )


STATE = AppState()


def _spawn_cover_fetch(game_id: str, rj_code: str = "") -> None:
    if not game_id or not rj_code:
        return

    def _bg() -> None:
        try:
            res = STATE.library.ensure_dlsite_cover(game_id, force=False)
            if res is not None:
                STATE.log(f"🖼 已取得 DLsite 封面圖片 ({rj_code})")
        except Exception:
            pass

    threading.Thread(target=_bg, daemon=True).start()


def _run_translation_task(
    cfg_dict: Dict[str, Any],
    entries_override: Optional[List[TextEntry]] = None,
) -> None:
    game_dir = str(cfg_dict.get("game_dir", "")).strip()
    scan_js = bool(cfg_dict.get("scan_plugins_js", False))
    t_cfg = STATE.build_translator_config(cfg_dict)
    entries = (
        entries_override
        if entries_override is not None
        else extract_entries(game_dir, scan_plugins_js=scan_js)
    )

    try:
        lib_entry = STATE.library.register_game(game_dir)
        if not lib_entry.get("has_cover") and lib_entry.get("rj_code"):
            _spawn_cover_fetch(lib_entry["id"], lib_entry["rj_code"])
    except Exception:
        pass

    with STATE.lock:
        STATE.running = True
        STATE.done = 0
        STATE.total = len(entries)
        if entries_override is None:
            STATE.failed_entries = []

    STATE.log(
        f"開始翻譯：共 {len(entries)} 句 | 模型={t_cfg.model} (思考={t_cfg.reasoning_effort}) | "
        f"Key={len(t_cfg.api_keys)} | 批={t_cfg.batch_size} | 併發={t_cfg.concurrency}"
    )

    def _worker() -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        STATE._loop = loop
        STATE._stop_event = asyncio.Event()
        cache = TranslationCache(Path(game_dir) / "translations_cache.db")
        failed: List[TextEntry] = []

        def _prog(done: int, total: int, src: str, dst: str) -> None:
            with STATE.lock:
                STATE.done = done
                STATE.total = total
            if src:
                STATE.log(f"[{done}/{total}] {dst.replace(chr(10), ' ')[:65]}")
            else:
                STATE.log(dst)

        try:
            loop.run_until_complete(
                translate_entries(
                    entries,
                    t_cfg,
                    cache,
                    progress_cb=_prog,
                    stop_event=STATE._stop_event,
                    failed_out=failed,
                )
            )
            with STATE.lock:
                STATE.failed_entries = failed
            if failed:
                STATE.log(f"翻譯結束，共有 {len(failed)} 句失敗，可點擊「重試失敗句」。")
            else:
                STATE.log("翻譯全部完成！")
        except Exception as exc:
            STATE.log(f"翻譯錯誤：{exc}")
        finally:
            cache.close()
            loop.close()
            with STATE.lock:
                STATE.running = False

    threading.Thread(target=_worker, daemon=True).start()


class RequestHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        # Suppress noisy HTTP access logs in console
        return

    def _send_json(self, data: Any, status: int = 200) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> Dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0:
            return {}
        raw = self.rfile.read(length).decode("utf-8")
        return json.loads(raw)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/" or path == "/index.html":
            html_file = _base_dir() / "web_ui" / "index.html"
            content = html_file.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)
            return

        if path == "/api/config":
            self._send_json(load_config(STATE.config_path))
            return

        if path == "/api/models":
            self._send_json([asdict(m) for m in GEMINI_MODEL_CATALOG])
            return

        if path == "/api/library":
            self._send_json({"games": STATE.library.list_games()})
            return

        if path.startswith("/api/library/cover/"):
            gid = path[len("/api/library/cover/"):].split("/", 1)[0].strip()
            cover_p = STATE.library.get_cover_path(gid) if gid else None
            if not cover_p or not cover_p.is_file():
                self.send_error(404, "Cover not found")
                return
            mime, _ = mimetypes.guess_type(str(cover_p))
            data = cover_p.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", mime or "image/jpeg")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        if path == "/api/lan/status":
            self._send_json(STATE.lan_server.status())
            return

        if path == "/api/translate/status":
            with STATE.lock:
                self._send_json(
                    {
                        "running": STATE.running,
                        "done": STATE.done,
                        "total": STATE.total,
                        "failed_count": len(STATE.failed_entries),
                        "logs": STATE.logs[-120:],
                    }
                )
            return

        if path == "/api/editor/search":
            qs = urllib.parse.parse_qs(parsed.query)
            q = qs.get("q", [""])[0]
            only_failed = qs.get("only_failed", ["0"])[0] in ("1", "true", "True")
            cfg = load_config(STATE.config_path)
            game_dir = str(cfg.get("game_dir", "")).strip()
            if not game_dir:
                self._send_json({"rows": [], "failed_in_db": 0})
                return
            db_path = Path(game_dir) / "translations_cache.db"
            if not db_path.is_file():
                self._send_json({"rows": [], "failed_in_db": 0})
                return
            lang = str(cfg.get("target_lang", "繁體中文"))
            cache = TranslationCache(db_path)
            try:
                rows = cache.search(lang, q, limit=400, only_failed=only_failed)
                failed_cnt = cache.count_failed(lang)
            finally:
                cache.close()
            self._send_json(
                {
                    "rows": [
                        {
                            "src": s,
                            "dst": d,
                            "model": m,
                            "is_failed": (m == "__FAILED__"),
                            "is_deepseek": m.startswith("deepseek:"),
                        }
                        for s, d, m in rows
                    ],
                    "failed_in_db": failed_cnt,
                }
            )
            return

        if path == "/api/export_patch_zip":
            cfg = load_config(STATE.config_path)
            game_dir = str(cfg.get("game_dir", "")).strip()
            if not game_dir:
                self._send_json({"error": "未設定遊戲目錄"}, status=400)
                return
            data_dir = find_data_dir(game_dir)
            base_dir = data_dir.parent  # www/ for MV, root for MZ
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
                for jf in sorted(data_dir.glob("*.json")):
                    rel = jf.relative_to(Path(game_dir))
                    zf.write(jf, str(rel))
                fonts_dir = base_dir / "fonts"
                if fonts_dir.is_dir():
                    for ff in fonts_dir.iterdir():
                        if ff.is_file() and not ff.name.endswith(".bak"):
                            zf.write(ff, str(ff.relative_to(Path(game_dir))))
                js_dir = base_dir / "js"
                for jp in (js_dir / "plugins.js", js_dir / "plugins" / "R18Translator_QoL.js"):
                    if jp.is_file():
                        zf.write(jp, str(jp.relative_to(Path(game_dir))))
            zip_bytes = buf.getvalue()
            rj = extract_rj_code(game_dir)
            patch_name = f"{rj}_patch.zip" if rj else "patch.zip"
            self.send_response(200)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Disposition", f'attachment; filename="{patch_name}"')
            self.send_header("Content-Length", str(len(zip_bytes)))
            self.end_headers()
            self.wfile.write(zip_bytes)
            return

        if path == "/api/export_json":
            cfg = load_config(STATE.config_path)
            game_dir = str(cfg.get("game_dir", "")).strip()
            if not game_dir:
                self._send_json({"error": "未設定遊戲目錄"}, status=400)
                return
            db_path = Path(game_dir) / "translations_cache.db"
            if not db_path.is_file():
                self._send_json({"error": "尚無快取資料"}, status=400)
                return
            cache = TranslationCache(db_path)
            try:
                mapping = cache.get_all_map(str(cfg.get("target_lang", "繁體中文")))
            finally:
                cache.close()
            out_bytes = json.dumps(mapping, ensure_ascii=False, indent=2).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header(
                "Content-Disposition", 'attachment; filename="translations_export.json"'
            )
            self.send_header("Content-Length", str(len(out_bytes)))
            self.end_headers()
            self.wfile.write(out_bytes)
            return

        self._send_json({"error": "Not found"}, status=404)

    def do_POST(self) -> None:
        path = urllib.parse.urlparse(self.path).path
        try:
            body = self._read_json()

            if path == "/api/config":
                save_config(STATE.config_path, body)
                gdir = str(body.get("game_dir", "")).strip()
                if gdir:
                    save_game_profile(gdir, body)
                self._send_json({"ok": True})
                return

            if path == "/api/scan":
                game_dir = str(body.get("game_dir", "")).strip()
                profile = load_game_profile(game_dir)
                lang = str(profile.get("target_lang", body.get("target_lang", "繁體中文"))).strip()
                scan_js = bool(profile.get("scan_plugins_js", body.get("scan_plugins_js", False)))
                data_dir = find_data_dir(game_dir)
                entries = extract_entries(game_dir, scan_plugins_js=scan_js)
                r18_cnt = sum(1 for e in entries if e.category == "r18")
                dlg_cnt = sum(1 for e in entries if e.category == "dialogue")
                ui_cnt = sum(1 for e in entries if e.category == "ui")
                total_chars = sum(len(e.text) for e in entries)

                db_path = Path(game_dir) / "translations_cache.db"
                has_cache = db_path.is_file()
                cached_cnt = 0
                failed_cnt = 0
                if has_cache:
                    cache = TranslationCache(db_path)
                    try:
                        failed_cnt = cache.count_failed(lang)
                        cached_cnt = max(0, cache.count(lang) - failed_cnt)
                    finally:
                        cache.close()
                has_bak = has_backup_dir(game_dir)
                STATE.library.register_game(
                    game_dir, cached_count=cached_cnt, has_backup=has_bak
                )

                STATE.log(
                    f"掃描完成：{data_dir} | 共 {len(entries)} 句 ({total_chars:,} 字) | "
                    f"已翻譯快取={cached_cnt} 句, 失敗={failed_cnt} 句, 已備份={has_bak}"
                )
                self._send_json(
                    {
                        "data_dir": str(data_dir),
                        "total": len(entries),
                        "ui_count": ui_cnt,
                        "dialogue_count": dlg_cnt,
                        "r18_count": r18_cnt,
                        "total_chars": total_chars,
                        "has_cache_db": has_cache,
                        "cached_count": cached_cnt,
                        "failed_in_db": failed_cnt,
                        "has_backup": has_bak,
                        "game_profile": profile,
                    }
                )
                return

            if path == "/api/estimate":
                save_config(STATE.config_path, body)
                game_dir = str(body.get("game_dir", "")).strip()
                entries = extract_entries(game_dir)
                t_cfg = STATE.build_translator_config(body)
                cache = TranslationCache(Path(game_dir) / "translations_cache.db")
                try:
                    est = estimate_cost_and_time(entries, cache, t_cfg)
                finally:
                    cache.close()
                self._send_json(est)
                return

            if path == "/api/preview_r18":
                save_config(STATE.config_path, body)
                game_dir = str(body.get("game_dir", "")).strip()
                entries = extract_entries(game_dir)
                t_cfg = STATE.build_translator_config(body)
                if not t_cfg.api_keys:
                    self._send_json({"error": "請先輸入 API Key"}, status=400)
                    return
                samples = asyncio.run(preview_r18_samples(entries, t_cfg, count=3))
                self._send_json({"samples": samples})
                return

            if path == "/api/translate/start":
                if STATE.running:
                    self._send_json({"error": "翻譯正在執行中"}, status=409)
                    return
                save_config(STATE.config_path, body)
                t_cfg = STATE.build_translator_config(body)
                if not t_cfg.api_keys:
                    self._send_json({"error": "請至少輸入一組 API Key"}, status=400)
                    return
                _run_translation_task(body)
                self._send_json({"ok": True})
                return

            if path == "/api/translate/retry_failed":
                if STATE.running:
                    self._send_json({"error": "翻譯正在執行中"}, status=409)
                    return
                with STATE.lock:
                    failed_copy = list(STATE.failed_entries)
                if not failed_copy:
                    game_dir = str(body.get("game_dir", "")).strip()
                    lang = str(body.get("target_lang", "繁體中文")).strip()
                    db_path = Path(game_dir) / "translations_cache.db"
                    if db_path.is_file():
                        cache = TranslationCache(db_path)
                        try:
                            srcs = cache.get_failed_sources(lang)
                        finally:
                            cache.close()
                        failed_copy = [TextEntry(text=s, category="r18") for s in srcs]
                if not failed_copy:
                    self._send_json({"error": "目前沒有失敗的句子"}, status=400)
                    return
                save_config(STATE.config_path, body)
                _run_translation_task(body, entries_override=failed_copy)
                self._send_json({"ok": True, "retrying": len(failed_copy)})
                return

            if path == "/api/translate/stop":
                if STATE._loop and STATE._stop_event:
                    STATE._loop.call_soon_threadsafe(STATE._stop_event.set)
                    STATE.log("正在安全暫停（已完成批次已存入快取）...")
                self._send_json({"ok": True})
                return

            if path == "/api/translate/polish_existing":
                if STATE.running:
                    self._send_json({"error": "翻譯正在執行中"}, status=409)
                    return
                save_config(STATE.config_path, body)
                t_cfg = STATE.build_translator_config(body)
                if not t_cfg.api_keys:
                    self._send_json({"error": "請至少輸入一組 API Key"}, status=400)
                    return
                game_dir = str(body.get("game_dir", "")).strip()
                entries = extract_entries(game_dir)
                with STATE.lock:
                    STATE.running = True
                    STATE.done = 0
                    STATE.total = len(entries)
                STATE.log(f"開始批量潤色已翻譯劇情文本 (模型={t_cfg.polish_model or t_cfg.model})...")

                def _polish_worker() -> None:
                    loop = asyncio.new_event_loop()
                    asyncio.set_event_loop(loop)
                    STATE._loop = loop
                    STATE._stop_event = asyncio.Event()
                    cache = TranslationCache(Path(game_dir) / "translations_cache.db")

                    def _prog(done: int, total: int, src: str, dst: str) -> None:
                        with STATE.lock:
                            STATE.done = done
                            STATE.total = max(1, total)
                        if src:
                            STATE.log(f"[潤色 {done}/{total}] {dst.replace(chr(10), ' ')[:65]}")
                        else:
                            STATE.log(dst)

                    try:
                        cnt = loop.run_until_complete(
                            polish_existing_entries(
                                entries,
                                t_cfg,
                                cache,
                                progress_cb=_prog,
                                stop_event=STATE._stop_event,
                            )
                        )
                        STATE.log(f"批量潤色完成！共更新 {cnt} 句。")
                    except Exception as exc:
                        STATE.log(f"批量潤色錯誤：{exc}")
                    finally:
                        cache.close()
                        loop.close()
                        with STATE.lock:
                            STATE.running = False

                threading.Thread(target=_polish_worker, daemon=True).start()
                self._send_json({"ok": True})
                return

            if path == "/api/translate/retranslate_all":
                if STATE.running:
                    self._send_json({"error": "翻譯正在執行中"}, status=409)
                    return
                save_config(STATE.config_path, body)
                t_cfg = STATE.build_translator_config(body)
                if not t_cfg.api_keys:
                    self._send_json({"error": "請至少輸入一組 API Key"}, status=400)
                    return
                game_dir = str(body.get("game_dir", "")).strip()
                db_path = Path(game_dir) / "translations_cache.db"
                if db_path.is_file():
                    cache = TranslationCache(db_path)
                    try:
                        cleared = cache.clear_language(t_cfg.target_lang)
                        STATE.log(f"已清空 {cleared} 筆舊快取，準備從原始文本全部重新翻譯...")
                    finally:
                        cache.close()
                _run_translation_task(body)
                self._send_json({"ok": True})
                return

            if path == "/api/patch":
                save_config(STATE.config_path, body)
                game_dir = str(body.get("game_dir", "")).strip()
                lang = str(body.get("target_lang", "繁體中文")).strip()
                wrap_w = max(0, int(body.get("wrap_width", 24)))
                auto_font = bool(body.get("auto_replace_font", True))
                custom_font = str(body.get("custom_font_path", "")).strip()

                cache = TranslationCache(Path(game_dir) / "translations_cache.db")
                try:
                    mapping = cache.get_all_map(lang)
                finally:
                    cache.close()

                if not mapping:
                    self._send_json({"error": "快取中尚無翻譯資料"}, status=400)
                    return

                scan_js = bool(body.get("scan_plugins_js", False))
                stats = patch_game(
                    game_dir,
                    mapping,
                    create_backup=True,
                    wrap_width=wrap_w,
                    scan_plugins_js=scan_js,
                )
                font_info: Dict[str, Any] = {}
                if auto_font:
                    font_path = ensure_noto_sans_tc(STATE.assets_dir, custom_font)
                    font_info = apply_tc_font(game_dir, font_path)
                    STATE.log(f"已自動替換繁體字型：{font_info.get('replaced_files')}")

                qol_info: Dict[str, Any] = {}
                if bool(body.get("install_qol_plugin", True)):
                    qol_info = install_qol_plugin(game_dir)
                    STATE.log(
                        f"已安裝 QoL 外掛 (Ins穿牆/F6倍速/F7回想/F8全CG/F9無敵/F10秒勝/F11滿狀態)，偵測回想地圖ID={qol_info.get('recollection_map_id')}"
                    )

                STATE.library.register_game(
                    game_dir, cached_count=len(mapping), has_backup=True
                )
                STATE.log(
                    f"寫回完成：修改 {stats['files_modified']} 個檔案，替換 {stats['strings_replaced']} 處字串"
                )
                self._send_json({"stats": stats, "font": font_info, "qol": qol_info})
                return

            if path == "/api/restore":
                game_dir = str(body.get("game_dir", "")).strip()
                ok = restore_data_dir(game_dir)
                font_cnt = restore_tc_font(game_dir)
                qol_restored = restore_qol_plugin(game_dir)
                STATE.log(
                    f"還原備份完成 (JSON={ok}, 字型還原={font_cnt} 個, 外掛還原={qol_restored})"
                )
                self._send_json({"ok": ok, "fonts_restored": font_cnt, "qol_restored": qol_restored})
                return

            if path == "/api/launch_game":
                game_dir = str(body.get("game_dir", "")).strip()
                root = Path(game_dir)
                exe = root / "Game.exe"
                if not exe.exists():
                    exes = list(root.glob("*.exe"))
                    exe = exes[0] if exes else exe
                if not exe.exists():
                    self._send_json({"error": f"找不到 Game.exe：{root}"}, status=404)
                    return
                if sys.platform == "win32":
                    os.startfile(str(exe))  # type: ignore[attr-defined]
                else:
                    subprocess.Popen([str(exe)], cwd=str(root))
                self._send_json({"ok": True, "exe": exe.name})
                return

            if path == "/api/editor/save":
                cfg = load_config(STATE.config_path)
                game_dir = str(cfg.get("game_dir", "")).strip()
                src = str(body.get("src", ""))
                dst = str(body.get("dst", ""))
                cache = TranslationCache(Path(game_dir) / "translations_cache.db")
                try:
                    cache.set(src, str(cfg.get("target_lang", "繁體中文")), dst, model="manual_edit")
                finally:
                    cache.close()
                self._send_json({"ok": True})
                return

            if path == "/api/editor/ai_polish":
                cfg = load_config(STATE.config_path)
                t_cfg = STATE.build_translator_config(cfg)
                if not t_cfg.api_keys:
                    self._send_json({"error": "請先輸入 API Key"}, status=400)
                    return
                src = str(body.get("src", ""))
                dst = str(body.get("dst", ""))
                polished = asyncio.run(polish_single_with_ai(src, dst, t_cfg))
                game_dir = str(cfg.get("game_dir", "")).strip()
                if game_dir:
                    cache = TranslationCache(Path(game_dir) / "translations_cache.db")
                    try:
                        cache.set(src, t_cfg.target_lang, polished, model="ai_polish")
                    finally:
                        cache.close()
                self._send_json({"polished": polished})
                return

            if path == "/api/glossary/auto_generate":
                save_config(STATE.config_path, body)
                game_dir = str(body.get("game_dir", "")).strip()
                t_cfg = STATE.build_translator_config(body)
                if not t_cfg.api_keys:
                    self._send_json({"error": "請先輸入 API Key"}, status=400)
                    return
                terms = extract_database_terms(game_dir, limit=300)
                if not terms:
                    self._send_json({"glossary": ""})
                    return
                glossary_text = asyncio.run(generate_glossary_with_ai(terms, t_cfg))
                (Path(game_dir) / "glossary.txt").write_text(glossary_text, encoding="utf-8")
                STATE.log("AI 自動術語表生成完成！")
                self._send_json({"glossary": glossary_text})
                return

            if path == "/api/library/add":
                game_dir = str(body.get("game_dir", "")).strip()
                if not game_dir or not Path(game_dir).is_dir():
                    self._send_json({"error": "無效的遊戲目錄"}, status=400)
                    return
                cached_cnt = 0
                db_path = Path(game_dir) / "translations_cache.db"
                if db_path.is_file():
                    cfg = load_config(STATE.config_path)
                    lang = str(cfg.get("target_lang", "繁體中文")).strip()
                    cache = TranslationCache(db_path)
                    try:
                        cached_cnt = max(0, cache.count(lang) - cache.count_failed(lang))
                    finally:
                        cache.close()
                entry = STATE.library.register_game(
                    game_dir,
                    cached_count=cached_cnt,
                    has_backup=has_backup_dir(game_dir),
                )
                if not entry.get("has_cover") and entry.get("rj_code"):
                    _spawn_cover_fetch(entry["id"], entry["rj_code"])
                self._send_json({"game": entry, "games": STATE.library.list_games()})
                return

            if path == "/api/library/fetch_cover":
                gid = str(body.get("id", "")).strip()
                if not gid:
                    self._send_json({"error": "缺少遊戲 ID"}, status=400)
                    return
                res = STATE.library.ensure_dlsite_cover(gid, force=True)
                if res is None:
                    self._send_json(
                        {"error": "無法從 DLsite 取得封面（請確認路徑含有效 RJ 編號或改用本地圖片上傳）"},
                        status=404,
                    )
                    return
                self._send_json({"ok": True, "games": STATE.library.list_games()})
                return

            if path == "/api/library/upload_cover":
                gid = str(body.get("id", "")).strip()
                if not gid or not STATE.library.get_game(gid):
                    self._send_json({"error": "找不到該遊戲"}, status=404)
                    return
                local_path = str(body.get("local_path", "")).strip()
                data_b64 = str(body.get("data_base64", "")).strip()
                filename = str(body.get("filename", "cover.jpg")).strip()
                if local_path:
                    p = Path(local_path)
                    if not p.is_file():
                        self._send_json({"error": f"找不到圖片檔案：{local_path}"}, status=404)
                        return
                    raw_bytes = p.read_bytes()
                    ext = p.suffix.lower() or ".jpg"
                elif data_b64:
                    if "," in data_b64 and data_b64.startswith("data:"):
                        header, b64_part = data_b64.split(",", 1)
                        if "png" in header:
                            ext = ".png"
                        elif "webp" in header:
                            ext = ".webp"
                        elif "gif" in header:
                            ext = ".gif"
                        else:
                            ext = ".jpg"
                    else:
                        b64_part = data_b64
                        ext = Path(filename).suffix.lower() or ".jpg"
                    raw_bytes = base64.b64decode(b64_part)
                else:
                    self._send_json({"error": "未提供圖片資料"}, status=400)
                    return
                STATE.library.save_cover_bytes(gid, raw_bytes, ext=ext, source="local")
                self._send_json({"ok": True, "games": STATE.library.list_games()})
                return

            if path == "/api/library/remove":
                gid = str(body.get("id", "")).strip()
                ok = STATE.library.remove_game(gid)
                self._send_json({"ok": ok, "games": STATE.library.list_games()})
                return

            if path == "/api/lan/start":
                port = int(body.get("port", 8888))
                status = STATE.lan_server.start(port=port)
                STATE.log(f"📱 手機區網遊玩伺服器已啟動：{status['url']}")
                self._send_json(status)
                return

            if path == "/api/lan/stop":
                status = STATE.lan_server.stop()
                STATE.log("手機區網遊玩伺服器已停止")
                self._send_json(status)
                return

            if path == "/api/lan/firewall":
                port = int(body.get("port", STATE.lan_server.status().get("port", 8888)))
                ok, msg = allow_windows_firewall_port(port)
                STATE.log(f"🔓 {msg}")
                self._send_json({"ok": ok, "message": msg})
                return

            if path == "/api/lan/tailscale_serve":
                port = int(body.get("port", STATE.lan_server.status().get("port", 8888)))
                ok, msg = start_tailscale_serve(port)
                STATE.log(f"🌐 Tailscale Serve: {msg}")
                self._send_json({"ok": ok, "message": msg})
                return

            if path == "/api/browse_dir":
                try:
                    import tkinter as tk
                    from tkinter import filedialog

                    root = tk.Tk()
                    root.withdraw()
                    root.attributes("-topmost", True)
                    selected = filedialog.askdirectory(title="請選擇 RPG Maker 遊戲資料夾")
                    root.destroy()
                    self._send_json({"path": selected or ""})
                except Exception as exc:
                    self._send_json({"error": f"無法開啟資料夾瀏覽視窗：{exc}"}, status=500)
                return

            if path == "/api/app/hide_to_tray":
                if STATE.tray is None:
                    STATE.tray = TrayController(
                        on_open_ui=lambda: webbrowser.open(STATE.ui_url),
                        on_open_lan=lambda: webbrowser.open(
                            STATE.lan_server.status().get("url") or STATE.ui_url
                        ),
                        on_quit=lambda: os._exit(0),
                    )
                ok, msg = STATE.tray.hide_to_tray()
                if ok:
                    STATE.log(f"🫥 {msg}")
                self._send_json({"ok": ok, "message": msg})
                return

            self._send_json({"error": "Not found"}, status=404)
        except Exception as exc:
            self._send_json({"error": str(exc)}, status=500)


def main() -> None:
    parser = argparse.ArgumentParser(description="RPG Maker MV/MZ Web UI Server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--tray", action="store_true", help="啟動後直接隱藏命令列並縮小至系統匣")
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), RequestHandler)
    url = f"http://{args.host}:{args.port}/"
    STATE.ui_url = url
    STATE.tray = TrayController(
        on_open_ui=lambda: webbrowser.open(url),
        on_open_lan=lambda: webbrowser.open(STATE.lan_server.status().get("url") or url),
        on_quit=lambda: (STATE.lan_server.stop(), server.shutdown(), os._exit(0)),
    )
    print(f"RPG Maker MV/MZ 翻譯工具 Web UI 已啟動：{url}")
    if args.tray:
        ok, msg = STATE.tray.hide_to_tray()
        print(msg)
    elif not args.no_browser:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n正在關閉伺服器...")
        STATE.lan_server.stop()
        if STATE.tray:
            STATE.tray.stop()
        server.shutdown()


if __name__ == "__main__":
    main()
