"""Command-line interface v2.0 for RPG Maker MV/MZ Gemini Translator."""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

from cache_db import TranslationCache
from rpgm_parser import extract_entries, extract_strings, patch_game, restore_data_dir
from translator_api import (
    TranslatorConfig,
    parse_api_keys,
    parse_glossary_text,
    translate_entries,
)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="RPG Maker MV/MZ 路線A 自動翻譯工具 v2.0 (Gemini / OpenAI 相容高速多工版)"
    )
    sub = parser.add_subparsers(dest="command", required=True)

    # extract
    p_ext = sub.add_parser("extract", help="從遊戲目錄提取文本為 JSON")
    p_ext.add_argument("--game", required=True, help="遊戲根目錄或 data 目錄")
    p_ext.add_argument("--out", default="extracted_texts.json", help="輸出 JSON 路徑")

    # translate
    p_trn = sub.add_parser("translate", help="使用指定 API 批量多工翻譯並存入快取")
    p_trn.add_argument("--game", required=True, help="遊戲根目錄或 data 目錄")
    p_trn.add_argument("--cache", default="translations_cache.db", help="SQLite 快取檔路徑")
    p_trn.add_argument(
        "--api-base",
        default="https://generativelanguage.googleapis.com/v1beta/openai/",
        help="API Base URL",
    )
    p_trn.add_argument(
        "--api-keys",
        default="",
        help="API Key（支援多組以逗號分隔輪詢）",
    )
    p_trn.add_argument("--model", default="gemini-3.8-flash", help="主力模型名稱")
    p_trn.add_argument(
        "--reasoning-effort",
        default="default",
        choices=["default", "none", "low", "medium", "high"],
        help="思考強度 (reasoning_effort)",
    )
    p_trn.add_argument("--lang", default="繁體中文", help="目標語言")
    p_trn.add_argument("--batch-size", type=int, default=20, help="每批打包句數")
    p_trn.add_argument("--concurrency", type=int, default=15, help="併發 Worker 數")
    p_trn.add_argument("--two-pass", action="store_true", help="啟用兩階段 R18 色氣潤色")
    p_trn.add_argument("--polish-model", default="gemini-4-hydrogen", help="Pass 2 潤色模型")
    p_trn.add_argument("--glossary", default="", help="術語表檔案路徑")

    # patch
    p_pat = sub.add_parser("patch", help="將快取中的翻譯寫回遊戲目錄 (含自動折行與備份)")
    p_pat.add_argument("--game", required=True, help="遊戲根目錄或 data 目錄")
    p_pat.add_argument("--cache", default="translations_cache.db", help="SQLite 快取檔路徑")
    p_pat.add_argument("--lang", default="繁體中文", help="目標語言")
    p_pat.add_argument("--wrap-width", type=int, default=24, help="對話框單行折行寬度 (0 為不折行)")

    # restore
    p_res = sub.add_parser("restore", help="從 data_backup 還原原始遊戲檔案")
    p_res.add_argument("--game", required=True, help="遊戲根目錄或 data 目錄")

    # export-json / import-json
    p_exp = sub.add_parser("export-json", help="匯出 SQLite 快取為 JSON")
    p_exp.add_argument("--cache", default="translations_cache.db")
    p_exp.add_argument("--lang", default="繁體中文")
    p_exp.add_argument("--out", default="translations_export.json")

    p_imp = sub.add_parser("import-json", help="將修改後的 JSON 匯入 SQLite 快取")
    p_imp.add_argument("--cache", default="translations_cache.db")
    p_imp.add_argument("--lang", default="繁體中文")
    p_imp.add_argument("--inp", required=True)

    args = parser.parse_args()

    if args.command == "extract":
        strings = extract_strings(args.game)
        Path(args.out).write_text(
            json.dumps({s: "" for s in strings}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        print(f"已提取 {len(strings)} 筆不重複文本至 {args.out}")
        return 0

    if args.command == "translate":
        entries = extract_entries(args.game)
        glossary = {}
        if args.glossary and Path(args.glossary).is_file():
            glossary = parse_glossary_text(Path(args.glossary).read_text(encoding="utf-8"))

        cfg = TranslatorConfig(
            api_base=args.api_base,
            api_keys=parse_api_keys(args.api_keys),
            model=args.model,
            reasoning_effort=args.reasoning_effort,
            target_lang=args.lang,
            batch_size=args.batch_size,
            concurrency=args.concurrency,
            glossary=glossary,
            two_pass=args.two_pass,
            polish_model=args.polish_model,
        )
        cache = TranslationCache(args.cache)

        def _on_progress(done: int, total: int, src: str, dst: str) -> None:
            preview = dst.replace("\n", " ")[:45]
            print(f"[{done}/{total}] {preview}")

        try:
            asyncio.run(translate_entries(entries, cfg, cache, progress_cb=_on_progress))
        finally:
            cache.close()
        print("翻譯完成！")
        return 0

    if args.command == "patch":
        cache = TranslationCache(args.cache)
        try:
            mapping = cache.get_all_map(args.lang)
        finally:
            cache.close()
        stats = patch_game(
            args.game, mapping, create_backup=True, wrap_width=args.wrap_width
        )
        print(
            f"寫回完成！修改檔案數：{stats['files_modified']}，替換字串數：{stats['strings_replaced']}"
        )
        return 0

    if args.command == "restore":
        if restore_data_dir(args.game):
            print("已成功從備份還原原始遊戲檔案。")
            return 0
        print("找不到備份目錄 (data_backup)。", file=sys.stderr)
        return 1

    if args.command == "export-json":
        cache = TranslationCache(args.cache)
        try:
            n = cache.export_json(args.out, args.lang)
        finally:
            cache.close()
        print(f"已匯出 {n} 筆翻譯至 {args.out}")
        return 0

    if args.command == "import-json":
        cache = TranslationCache(args.cache)
        try:
            n = cache.import_json(args.inp, args.lang)
        finally:
            cache.close()
        print(f"已匯入 {n} 筆翻譯至快取 {args.cache}")
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
