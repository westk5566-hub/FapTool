"""Persistent configuration manager (config.json) + Per-Game Profile (rpgm_game_profile.json)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Dict

from prompts import R18_SYSTEM_PROMPT

DEFAULT_CONFIG: Dict[str, Any] = {
    "game_dir": "",
    "api_base": "https://generativelanguage.googleapis.com/v1beta/openai/",
    "api_keys_raw": "",
    "model": "gemini-3.8-flash",
    "reasoning_effort": "low",
    "target_lang": "繁體中文",
    "batch_size": 20,
    "concurrency": 15,
    "wrap_width": 24,
    "two_pass": False,
    "polish_model": "gemini-4-hydrogen",
    "polish_reasoning_effort": "low",
    "fallback_api_base": "https://openrouter.ai/api/v1",
    "fallback_api_key": "",
    "fallback_model": "deepseek/deepseek-chat-v3-0324:free",
    "auto_replace_font": True,
    "custom_font_path": "",
    "install_qol_plugin": True,
    "scan_plugins_js": False,
    "auto_glossary_on_translate": True,
    "glossary_raw": "# 範例：\n# ハルカ=遙\n",
    "r18_prompt": R18_SYSTEM_PROMPT,
}

PER_GAME_KEYS = ("glossary_raw", "target_lang", "wrap_width", "scan_plugins_js")


def load_config(config_path: str | Path) -> Dict[str, Any]:
    path = Path(config_path)
    cfg = dict(DEFAULT_CONFIG)
    if path.is_file():
        try:
            saved = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(saved, dict):
                cfg.update(saved)
        except Exception:
            pass
    return cfg


def save_config(config_path: str | Path, data: Dict[str, Any]) -> None:
    path = Path(config_path)
    merged = dict(DEFAULT_CONFIG)
    merged.update(data)
    path.write_text(
        json.dumps(merged, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )


def load_game_profile(game_dir: str | Path) -> Dict[str, Any]:
    """Load per-game settings (glossary, wrap_width, etc.) from the game directory."""
    gdir = Path(game_dir)
    profile_path = gdir / "rpgm_game_profile.json"
    result: Dict[str, Any] = {}
    if profile_path.is_file():
        try:
            data = json.loads(profile_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                result.update(data)
        except Exception:
            pass
    elif (gdir / "glossary.txt").is_file():
        result["glossary_raw"] = (gdir / "glossary.txt").read_text(encoding="utf-8")
    return result


def save_game_profile(game_dir: str | Path, data: Dict[str, Any]) -> None:
    """Save per-game settings into <game_dir>/rpgm_game_profile.json."""
    gdir = Path(game_dir)
    if not gdir.is_dir():
        return
    profile = {k: data[k] for k in PER_GAME_KEYS if k in data}
    (gdir / "rpgm_game_profile.json").write_text(
        json.dumps(profile, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
