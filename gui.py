"""Tkinter Desktop GUI v2.0 for RPG Maker MV/MZ Gemini R18 Translator."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import threading
import tkinter as tk
from pathlib import Path
from tkinter import filedialog, messagebox, scrolledtext, ttk
from typing import Optional

from cache_db import TranslationCache
from prompts import R18_SYSTEM_PROMPT, UI_SYSTEM_PROMPT
from rpgm_parser import (
    extract_database_terms,
    extract_entries,
    extract_strings,
    find_data_dir,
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

GEMINI_MODELS = ["gemini-3.8-flash", "gemini-4-hydrogen"]
REASONING_LEVELS = ["default", "none", "low", "medium", "high"]


class TranslatorApp:
    def __init__(self, root: tk.Tk) -> None:
        self.root = root
        self.root.title("RPG Maker MV/MZ 高速翻譯工具 v2.0 (Gemini R18 強化版)")
        self.root.geometry("920x780")

        self._worker_thread: Optional[threading.Thread] = None
        self._stop_event: Optional[asyncio.Event] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._selected_source: Optional[str] = None

        self._build_ui()

    def _build_ui(self) -> None:
        self.notebook = ttk.Notebook(self.root)
        self.notebook.pack(fill="both", expand=True, padx=6, pady=6)

        self.tab_main = ttk.Frame(self.notebook)
        self.tab_editor = ttk.Frame(self.notebook)
        self.tab_prompts = ttk.Frame(self.notebook)

        self.notebook.add(self.tab_main, text=" 1. 主控台與 API 設定 ")
        self.notebook.add(self.tab_editor, text=" 2. 雙欄對照編輯器 ")
        self.notebook.add(self.tab_prompts, text=" 3. 術語表與 R18 Prompt ")

        self._build_main_tab()
        self._build_editor_tab()
        self._build_prompts_tab()

    # ------------------------------------------------------------------
    # Tab 1: Main Console & API Settings
    # ------------------------------------------------------------------
    def _build_main_tab(self) -> None:
        pad = {"padx": 8, "pady": 4}

        # Game folder
        frm_game = ttk.LabelFrame(
            self.tab_main, text="遊戲目錄設定 (支援 MV www/data 與 MZ data)"
        )
        frm_game.pack(fill="x", **pad)

        self.var_game_dir = tk.StringVar()
        ttk.Entry(frm_game, textvariable=self.var_game_dir).pack(
            side="left", fill="x", expand=True, padx=6, pady=6
        )
        ttk.Button(frm_game, text="瀏覽...", command=self._browse_game).pack(
            side="left", padx=4, pady=6
        )
        ttk.Button(frm_game, text="啟動遊戲測試", command=self._launch_game).pack(
            side="right", padx=6, pady=6
        )

        # API Settings
        frm_api = ttk.LabelFrame(
            self.tab_main, text="Gemini / OpenAI 相容 API 與高速多工設定"
        )
        frm_api.pack(fill="x", **pad)

        self.var_api_base = tk.StringVar(
            value="https://generativelanguage.googleapis.com/v1beta/openai/"
        )
        self.var_model = tk.StringVar(value="gemini-3.8-flash")
        self.var_reasoning = tk.StringVar(value="default")
        self.var_lang = tk.StringVar(value="繁體中文")
        self.var_batch_size = tk.IntVar(value=20)
        self.var_concurrency = tk.IntVar(value=15)
        self.var_wrap_width = tk.IntVar(value=24)
        self.var_two_pass = tk.BooleanVar(value=False)
        self.var_polish_model = tk.StringVar(value="gemini-4-hydrogen")

        # Row 0: Base URL
        ttk.Label(frm_api, text="API Base URL:", width=18).grid(
            row=0, column=0, sticky="w", padx=6, pady=3
        )
        ttk.Entry(frm_api, textvariable=self.var_api_base).grid(
            row=0, column=1, columnspan=3, sticky="ew", padx=6, pady=3
        )

        # Row 1: Multi-line API Keys
        ttk.Label(frm_api, text="API Key (可多組換行):", width=18).grid(
            row=1, column=0, sticky="nw", padx=6, pady=3
        )
        self.txt_api_keys = scrolledtext.ScrolledText(frm_api, height=3)
        self.txt_api_keys.grid(
            row=1, column=1, columnspan=3, sticky="ew", padx=6, pady=3
        )

        # Row 2: Model & Reasoning Effort
        ttk.Label(frm_api, text="主力模型 (Model):", width=18).grid(
            row=2, column=0, sticky="w", padx=6, pady=3
        )
        ttk.Combobox(
            frm_api, textvariable=self.var_model, values=GEMINI_MODELS, width=24
        ).grid(row=2, column=1, sticky="ew", padx=6, pady=3)

        ttk.Label(frm_api, text="思考強度 (Reasoning):").grid(
            row=2, column=2, sticky="e", padx=6, pady=3
        )
        ttk.Combobox(
            frm_api,
            textvariable=self.var_reasoning,
            values=REASONING_LEVELS,
            state="readonly",
            width=12,
        ).grid(row=2, column=3, sticky="w", padx=6, pady=3)

        # Row 3: Batch size, Concurrency, Wrap width
        ttk.Label(frm_api, text="每批句數 / 併發數:", width=18).grid(
            row=3, column=0, sticky="w", padx=6, pady=3
        )
        frm_nums = ttk.Frame(frm_api)
        frm_nums.grid(row=3, column=1, columnspan=3, sticky="w", padx=6, pady=3)
        ttk.Spinbox(frm_nums, from_=1, to=50, textvariable=self.var_batch_size, width=6).pack(
            side="left"
        )
        ttk.Label(frm_nums, text=" 句/批    併發 Workers: ").pack(side="left")
        ttk.Spinbox(frm_nums, from_=1, to=50, textvariable=self.var_concurrency, width=6).pack(
            side="left"
        )
        ttk.Label(frm_nums, text="    單行折行字數: ").pack(side="left")
        ttk.Spinbox(frm_nums, from_=0, to=50, textvariable=self.var_wrap_width, width=6).pack(
            side="left"
        )
        ttk.Label(frm_nums, text=" (建議 24，0=不折行)").pack(side="left")

        # Row 4: Target Lang & Two-Pass Polish
        ttk.Label(frm_api, text="目標語言:", width=18).grid(
            row=4, column=0, sticky="w", padx=6, pady=3
        )
        ttk.Entry(frm_api, textvariable=self.var_lang, width=16).grid(
            row=4, column=1, sticky="w", padx=6, pady=3
        )

        frm_pass2 = ttk.Frame(frm_api)
        frm_pass2.grid(row=4, column=2, columnspan=2, sticky="w", padx=6, pady=3)
        ttk.Checkbutton(
            frm_pass2,
            text="啟用 Pass 2 R18 潤色，模型:",
            variable=self.var_two_pass,
        ).pack(side="left")
        ttk.Combobox(
            frm_pass2, textvariable=self.var_polish_model, values=GEMINI_MODELS, width=20
        ).pack(side="left", padx=4)

        frm_api.columnconfigure(1, weight=1)

        # Action Buttons
        frm_act = ttk.Frame(self.tab_main)
        frm_act.pack(fill="x", **pad)

        ttk.Button(frm_act, text="1. 掃描並估算", command=self._on_extract).pack(
            side="left", padx=3
        )
        self.btn_translate = ttk.Button(
            frm_act, text="2. 開始 / 繼續翻譯", command=self._on_translate
        )
        self.btn_translate.pack(side="left", padx=3)
        self.btn_stop = ttk.Button(
            frm_act, text="暫停", command=self._on_stop, state="disabled"
        )
        self.btn_stop.pack(side="left", padx=3)
        ttk.Button(frm_act, text="3. 寫回遊戲 (含折行備份)", command=self._on_patch).pack(
            side="left", padx=3
        )
        ttk.Button(frm_act, text="還原備份", command=self._on_restore).pack(
            side="left", padx=3
        )
        ttk.Button(frm_act, text="匯出 JSON", command=self._on_export).pack(
            side="right", padx=3
        )

        # Progress & Log
        frm_prog = ttk.LabelFrame(self.tab_main, text="執行進度與即時日誌")
        frm_prog.pack(fill="both", expand=True, **pad)

        self.var_status = tk.StringVar(value="就緒")
        ttk.Label(frm_prog, textvariable=self.var_status).pack(anchor="w", padx=6, pady=2)

        self.progress = ttk.Progressbar(frm_prog, mode="determinate")
        self.progress.pack(fill="x", padx=6, pady=4)

        self.txt_log = scrolledtext.ScrolledText(frm_prog, height=14, state="disabled")
        self.txt_log.pack(fill="both", expand=True, padx=6, pady=6)

    # ------------------------------------------------------------------
    # Tab 2: Side-by-Side Editor
    # ------------------------------------------------------------------
    def _build_editor_tab(self) -> None:
        pad = {"padx": 8, "pady": 4}

        frm_top = ttk.Frame(self.tab_editor)
        frm_top.pack(fill="x", **pad)
        ttk.Label(frm_top, text="搜尋關鍵字:").pack(side="left")
        self.var_search = tk.StringVar()
        ent_search = ttk.Entry(frm_top, textvariable=self.var_search, width=32)
        ent_search.pack(side="left", padx=6)
        ent_search.bind("<Return>", lambda _: self._refresh_editor())
        ttk.Button(frm_top, text="搜尋 / 重新載入", command=self._refresh_editor).pack(
            side="left", padx=4
        )

        # Treeview
        frm_tree = ttk.Frame(self.tab_editor)
        frm_tree.pack(fill="both", expand=True, **pad)

        self.tree = ttk.Treeview(
            frm_tree, columns=("src", "dst"), show="headings", selectmode="browse"
        )
        self.tree.heading("src", text="原文 (Source)")
        self.tree.heading("dst", text="譯文 (Translated)")
        self.tree.column("src", width=400)
        self.tree.column("dst", width=440)

        ysb = ttk.Scrollbar(frm_tree, orient="vertical", command=self.tree.yview)
        self.tree.configure(yscrollcommand=ysb.set)
        self.tree.pack(side="left", fill="both", expand=True)
        ysb.pack(side="right", fill="y")
        self.tree.bind("<<TreeviewSelect>>", self._on_tree_select)

        # Inline edit box
        frm_edit = ttk.LabelFrame(self.tab_editor, text="單筆修改 (選取上方列表項目後編輯)")
        frm_edit.pack(fill="x", **pad)

        ttk.Label(frm_edit, text="原文:").grid(row=0, column=0, sticky="nw", padx=6, pady=3)
        self.txt_edit_src = scrolledtext.ScrolledText(frm_edit, height=3, state="disabled")
        self.txt_edit_src.grid(row=0, column=1, sticky="ew", padx=6, pady=3)

        ttk.Label(frm_edit, text="譯文:").grid(row=1, column=0, sticky="nw", padx=6, pady=3)
        self.txt_edit_dst = scrolledtext.ScrolledText(frm_edit, height=4)
        self.txt_edit_dst.grid(row=1, column=1, sticky="ew", padx=6, pady=3)

        frm_edit_btns = ttk.Frame(frm_edit)
        frm_edit_btns.grid(row=2, column=1, sticky="e", padx=6, pady=4)
        self.btn_ai_polish = ttk.Button(
            frm_edit_btns, text="AI 一鍵色氣潤色", command=self._ai_polish_selected
        )
        self.btn_ai_polish.pack(side="left", padx=4)
        ttk.Button(
            frm_edit_btns, text="儲存此筆修改至快取", command=self._save_edited_row
        ).pack(side="left", padx=4)
        frm_edit.columnconfigure(1, weight=1)

    # ------------------------------------------------------------------
    # Tab 3: Glossary & R18 Prompt
    # ------------------------------------------------------------------
    def _build_prompts_tab(self) -> None:
        pad = {"padx": 8, "pady": 4}

        frm_gloss = ttk.LabelFrame(
            self.tab_prompts, text="專有名詞術語表 (每行格式: 原文=譯文，或 JSON)"
        )
        frm_gloss.pack(fill="x", **pad)
        self.txt_glossary = scrolledtext.ScrolledText(frm_gloss, height=6)
        self.txt_glossary.pack(fill="x", padx=6, pady=6)
        self.txt_glossary.insert("1.0", "# 範例：\n# Harold=哈羅德\n# Potion=治療藥水\n")

        self.btn_auto_glossary = ttk.Button(
            frm_gloss,
            text="AI 自動提取並生成術語表 (免手動)",
            command=self._ai_generate_glossary,
        )
        self.btn_auto_glossary.pack(anchor="e", padx=6, pady=4)

        frm_r18 = ttk.LabelFrame(
            self.tab_prompts,
            text="R18 / 劇情高色度 Prompt (針對 gemini-3.8-flash & gemini-4-hydrogen 優化)",
        )
        frm_r18.pack(fill="both", expand=True, **pad)
        self.txt_r18_prompt = scrolledtext.ScrolledText(frm_r18, height=14)
        self.txt_r18_prompt.pack(fill="both", expand=True, padx=6, pady=6)
        self.txt_r18_prompt.insert("1.0", R18_SYSTEM_PROMPT)

        ttk.Button(
            frm_r18,
            text="重設為預設 R18 Prompt",
            command=self._reset_r18_prompt,
        ).pack(anchor="e", padx=6, pady=4)

    def _reset_r18_prompt(self) -> None:
        self.txt_r18_prompt.delete("1.0", "end")
        self.txt_r18_prompt.insert("1.0", R18_SYSTEM_PROMPT)

    # ------------------------------------------------------------------
    # Actions & Handlers
    # ------------------------------------------------------------------
    def _log(self, msg: str) -> None:
        def _append() -> None:
            self.txt_log.configure(state="normal")
            self.txt_log.insert("end", msg + "\n")
            self.txt_log.see("end")
            self.txt_log.configure(state="disabled")

        self.root.after(0, _append)

    def _cache_path(self) -> Path:
        return Path(self.var_game_dir.get().strip()) / "translations_cache.db"

    def _browse_game(self) -> None:
        chosen = filedialog.askdirectory(title="選擇 RPG Maker MV/MZ 遊戲根目錄")
        if chosen:
            self.var_game_dir.set(chosen)
            try:
                data_dir = find_data_dir(chosen)
                self._log(f"已偵測到資料目錄：{data_dir}")
                self._refresh_editor()
            except FileNotFoundError as exc:
                messagebox.showwarning("警告", str(exc))

    def _launch_game(self) -> None:
        game_dir = self.var_game_dir.get().strip()
        if not game_dir:
            messagebox.showwarning("提示", "請先選擇遊戲目錄")
            return
        root = Path(game_dir)
        exe = root / "Game.exe"
        if not exe.exists():
            # Fallback to any .exe in root
            exes = list(root.glob("*.exe"))
            exe = exes[0] if exes else exe
        if exe.exists():
            if sys.platform == "win32":
                os.startfile(str(exe))  # type: ignore[attr-defined]
            else:
                subprocess.Popen([str(exe)], cwd=str(root))
            self._log(f"已啟動遊戲測試：{exe.name}")
        else:
            messagebox.showwarning("提示", f"在目錄下找不到 Game.exe：{root}")

    def _on_extract(self) -> None:
        game_dir = self.var_game_dir.get().strip()
        if not game_dir:
            messagebox.showerror("錯誤", "請先選擇遊戲目錄")
            return
        try:
            entries = extract_entries(game_dir)
            r18_cnt = sum(1 for e in entries if e.category == "r18")
            dlg_cnt = sum(1 for e in entries if e.category == "dialogue")
            ui_cnt = sum(1 for e in entries if e.category == "ui")
            total_chars = sum(len(e.text) for e in entries)

            out_path = Path(game_dir) / "extracted_texts.json"
            out_path.write_text(
                json.dumps({e.text: "" for e in entries}, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            summary = (
                f"掃描完成：總計 {len(entries)} 句（約 {total_chars:,} 字）| "
                f"介面/道具 {ui_cnt} 句、一般對話 {dlg_cnt} 句、R18 偵測 {r18_cnt} 句"
            )
            self._log(summary)
            self.var_status.set(summary)
        except Exception as exc:
            messagebox.showerror("提取失敗", str(exc))

    def _on_translate(self) -> None:
        game_dir = self.var_game_dir.get().strip()
        if not game_dir:
            messagebox.showerror("錯誤", "請先選擇遊戲目錄")
            return
        keys = parse_api_keys(self.txt_api_keys.get("1.0", "end"))
        if not keys:
            messagebox.showerror("錯誤", "請至少輸入一組 API Key")
            return
        try:
            entries = extract_entries(game_dir)
            glossary = parse_glossary_text(self.txt_glossary.get("1.0", "end"))
        except Exception as exc:
            messagebox.showerror("設定錯誤", str(exc))
            return

        r18_prompt = self.txt_r18_prompt.get("1.0", "end").strip()
        cfg = TranslatorConfig(
            api_base=self.var_api_base.get().strip(),
            api_keys=keys,
            model=self.var_model.get().strip(),
            reasoning_effort=self.var_reasoning.get().strip(),
            target_lang=self.var_lang.get().strip(),
            batch_size=max(1, int(self.var_batch_size.get())),
            concurrency=max(1, int(self.var_concurrency.get())),
            glossary=glossary,
            ui_prompt_template=UI_SYSTEM_PROMPT,
            r18_prompt_template=r18_prompt or R18_SYSTEM_PROMPT,
            two_pass=bool(self.var_two_pass.get()),
            polish_model=self.var_polish_model.get().strip(),
        )

        self.progress["maximum"] = max(1, len(entries))
        self.progress["value"] = 0
        self.btn_translate.configure(state="disabled")
        self.btn_stop.configure(state="normal")
        self._log(
            f"開始高速翻譯：共 {len(entries)} 句 | 模型 {cfg.model} (思考強度={cfg.reasoning_effort}) | "
            f"Key 數={len(keys)} | 批大小={cfg.batch_size} | 併發={cfg.concurrency}"
        )

        def _worker() -> None:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            self._loop = loop
            self._stop_event = asyncio.Event()
            cache = TranslationCache(self._cache_path())

            def _prog(done: int, total: int, src: str, dst: str) -> None:
                def _ui() -> None:
                    self.progress["value"] = done
                    self.var_status.set(f"翻譯進度：{done} / {total}")

                self.root.after(0, _ui)
                if src:
                    self._log(f"[{done}/{total}] {dst.replace(chr(10), ' ')[:60]}")
                else:
                    self._log(dst)

            try:
                loop.run_until_complete(
                    translate_entries(
                        entries,
                        cfg,
                        cache,
                        progress_cb=_prog,
                        stop_event=self._stop_event,
                    )
                )
                self._log("翻譯流程結束！")
                self.root.after(0, self._refresh_editor)
            except Exception as exc:
                self._log(f"錯誤：{exc}")
            finally:
                cache.close()
                loop.close()
                self.root.after(0, lambda: self.btn_translate.configure(state="normal"))
                self.root.after(0, lambda: self.btn_stop.configure(state="disabled"))

        self._worker_thread = threading.Thread(target=_worker, daemon=True)
        self._worker_thread.start()

    def _on_stop(self) -> None:
        if self._loop and self._stop_event:
            self._loop.call_soon_threadsafe(self._stop_event.set)
            self._log("正在安全暫停（已完成批次已原子化寫入快取）...")

    def _on_patch(self) -> None:
        game_dir = self.var_game_dir.get().strip()
        if not game_dir:
            messagebox.showerror("錯誤", "請先選擇遊戲目錄")
            return
        cache = TranslationCache(self._cache_path())
        try:
            mapping = cache.get_all_map(self.var_lang.get().strip())
        finally:
            cache.close()
        if not mapping:
            messagebox.showwarning("提示", "快取中沒有任何翻譯資料，請先執行翻譯。")
            return
        try:
            wrap_w = max(0, int(self.var_wrap_width.get()))
            stats = patch_game(game_dir, mapping, create_backup=True, wrap_width=wrap_w)
            msg = (
                f"寫回完成！已自動備份至 data_backup（單行折行={wrap_w}）。\n"
                f"修改檔案數：{stats['files_modified']}\n"
                f"替換字串數：{stats['strings_replaced']}"
            )
            self._log(msg)
            messagebox.showinfo("成功", msg)
        except Exception as exc:
            messagebox.showerror("寫回失敗", str(exc))

    def _on_restore(self) -> None:
        game_dir = self.var_game_dir.get().strip()
        if not game_dir:
            return
        if restore_data_dir(game_dir):
            self._log("已從 data_backup 還原原始遊戲檔案。")
            messagebox.showinfo("完成", "已還原原始遊戲檔案！")
        else:
            messagebox.showwarning("提示", "找不到備份目錄 (data_backup)")

    def _on_export(self) -> None:
        game_dir = self.var_game_dir.get().strip()
        if not game_dir:
            return
        out = filedialog.asksaveasfilename(
            defaultextension=".json",
            filetypes=[("JSON files", "*.json")],
            initialfile="translations_export.json",
        )
        if not out:
            return
        cache = TranslationCache(self._cache_path())
        try:
            n = cache.export_json(out, self.var_lang.get().strip())
        finally:
            cache.close()
        self._log(f"已匯出 {n} 筆翻譯至 {out}")
        messagebox.showinfo("匯出完成", f"已匯出 {n} 筆翻譯")

    # ------------------------------------------------------------------
    # Editor Tab Helpers
    # ------------------------------------------------------------------
    def _refresh_editor(self) -> None:
        game_dir = self.var_game_dir.get().strip()
        if not game_dir or not self._cache_path().exists():
            return
        for row in self.tree.get_children():
            self.tree.delete(row)

        cache = TranslationCache(self._cache_path())
        try:
            rows = cache.search(
                self.var_lang.get().strip(), self.var_search.get(), limit=500
            )
        finally:
            cache.close()

        for src, dst in rows:
            self.tree.insert("", "end", values=(src, dst))

    def _on_tree_select(self, _event: object) -> None:
        sel = self.tree.selection()
        if not sel:
            return
        src, dst = self.tree.item(sel[0], "values")
        self._selected_source = src

        self.txt_edit_src.configure(state="normal")
        self.txt_edit_src.delete("1.0", "end")
        self.txt_edit_src.insert("1.0", src)
        self.txt_edit_src.configure(state="disabled")

        self.txt_edit_dst.delete("1.0", "end")
        self.txt_edit_dst.insert("1.0", dst)

    def _save_edited_row(self) -> None:
        if not self._selected_source or not self.var_game_dir.get().strip():
            return
        new_dst = self.txt_edit_dst.get("1.0", "end").rstrip("\n")
        cache = TranslationCache(self._cache_path())
        try:
            cache.set(
                self._selected_source,
                self.var_lang.get().strip(),
                new_dst,
                model="manual_edit",
            )
        finally:
            cache.close()
        self._refresh_editor()
        self._log("已更新單筆譯文至 SQLite 快取。")

    def _ai_polish_selected(self) -> None:
        if not self._selected_source or not self.var_game_dir.get().strip():
            messagebox.showwarning("提示", "請先在上方列表選取一筆翻譯。")
            return
        keys = parse_api_keys(self.txt_api_keys.get("1.0", "end"))
        if not keys:
            messagebox.showerror("錯誤", "請先在主控台輸入 API Key")
            return
        cur_dst = self.txt_edit_dst.get("1.0", "end").rstrip("\n")
        src = self._selected_source
        cfg = TranslatorConfig(
            api_base=self.var_api_base.get().strip(),
            api_keys=keys,
            model=self.var_model.get().strip(),
            polish_model=self.var_polish_model.get().strip(),
            reasoning_effort=self.var_reasoning.get().strip(),
            target_lang=self.var_lang.get().strip(),
            glossary=parse_glossary_text(self.txt_glossary.get("1.0", "end")),
        )
        self.btn_ai_polish.configure(state="disabled")

        def _worker() -> None:
            try:
                polished = asyncio.run(polish_single_with_ai(src, cur_dst, cfg))

                def _apply() -> None:
                    self.txt_edit_dst.delete("1.0", "end")
                    self.txt_edit_dst.insert("1.0", polished)
                    self._save_edited_row()
                    self._log("AI 單句色氣潤色完成並已存入快取！")

                self.root.after(0, _apply)
            except Exception as exc:
                self.root.after(0, lambda: messagebox.showerror("AI 潤色失敗", str(exc)))
            finally:
                self.root.after(0, lambda: self.btn_ai_polish.configure(state="normal"))

        threading.Thread(target=_worker, daemon=True).start()

    def _ai_generate_glossary(self) -> None:
        game_dir = self.var_game_dir.get().strip()
        if not game_dir:
            messagebox.showerror("錯誤", "請先在主控台選擇遊戲目錄")
            return
        keys = parse_api_keys(self.txt_api_keys.get("1.0", "end"))
        if not keys:
            messagebox.showerror("錯誤", "請先在主控台輸入 API Key")
            return
        try:
            terms = extract_database_terms(game_dir, limit=300)
        except Exception as exc:
            messagebox.showerror("提取失敗", str(exc))
            return
        if not terms:
            messagebox.showinfo("提示", "資料庫中找不到可提取的專有名詞。")
            return

        cfg = TranslatorConfig(
            api_base=self.var_api_base.get().strip(),
            api_keys=keys,
            model=self.var_model.get().strip(),
            reasoning_effort=self.var_reasoning.get().strip(),
            target_lang=self.var_lang.get().strip(),
        )
        self.btn_auto_glossary.configure(state="disabled")
        self._log(f"正在使用 AI 從 {len(terms)} 筆資料庫名詞自動生成術語表...")

        def _worker() -> None:
            try:
                glossary_text = asyncio.run(generate_glossary_with_ai(terms, cfg))
                out_file = Path(game_dir) / "glossary.txt"
                out_file.write_text(glossary_text, encoding="utf-8")

                def _apply() -> None:
                    self.txt_glossary.delete("1.0", "end")
                    self.txt_glossary.insert("1.0", glossary_text)
                    count = len([l for l in glossary_text.splitlines() if "=" in l])
                    self._log(f"AI 術語表生成完成！共 {count} 筆（已自動儲存至 {out_file}）")
                    messagebox.showinfo("完成", f"已自動生成 {count} 筆術語並填入術語表！")

                self.root.after(0, _apply)
            except Exception as exc:
                self.root.after(0, lambda: messagebox.showerror("生成術語表失敗", str(exc)))
            finally:
                self.root.after(0, lambda: self.btn_auto_glossary.configure(state="normal"))

        threading.Thread(target=_worker, daemon=True).start()


def main() -> None:
    root = tk.Tk()
    TranslatorApp(root)
    root.mainloop()


if __name__ == "__main__":
    main()
