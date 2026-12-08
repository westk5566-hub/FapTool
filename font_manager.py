"""RPG Maker MV/MZ Traditional Chinese font (Noto Sans TC) auto-replacer & restorer."""

from __future__ import annotations

import json
import shutil
from pathlib import Path
from typing import Dict, List, Optional

import httpx

from rpgm_parser import find_data_dir

NOTO_SANS_TC_URL = (
    "https://github.com/googlefonts/noto-cjk/raw/main/Sans/OTF/TraditionalChinese/NotoSansCJKtc-Regular.otf"
)
# Also support standard TTF mirror from google/fonts if needed
NOTO_SANS_TC_FALLBACK_URL = (
    "https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/SubsetOTF/TC/NotoSansTC-Regular.otf"
)


def get_game_root_from_data(data_dir: Path) -> Path:
    """Resolve the game root (parent of data/, or parent of www/data/)."""
    if data_dir.parent.name == "www":
        return data_dir.parent
    return data_dir.parent


def find_fonts_dir(game_root: str | Path) -> Path:
    data_dir = find_data_dir(game_root)
    base = get_game_root_from_data(data_dir)
    fonts_dir = base / "fonts"
    fonts_dir.mkdir(parents=True, exist_ok=True)
    return fonts_dir


def ensure_noto_sans_tc(
    assets_dir: str | Path,
    custom_font_path: str = "",
) -> Path:
    """Return a valid TC font path: custom path, cached local font, or auto-downloaded Noto Sans TC."""
    if custom_font_path.strip():
        p = Path(custom_font_path.strip())
        if p.is_file():
            return p
        raise FileNotFoundError(f"找不到指定的字型檔：{p}")

    cache_dir = Path(assets_dir) / "fonts"
    cache_dir.mkdir(parents=True, exist_ok=True)
    for name in ("NotoSansTC-Regular.otf", "NotoSansTC-Regular.ttf", "NotoSansCJKtc-Regular.otf"):
        cand = cache_dir / name
        if cand.is_file() and cand.stat().st_size > 100_000:
            return cand

    target = cache_dir / "NotoSansTC-Regular.otf"
    last_err: Optional[Exception] = None
    for url in (NOTO_SANS_TC_FALLBACK_URL, NOTO_SANS_TC_URL):
        try:
            with httpx.Client(timeout=60.0, follow_redirects=True) as client:
                resp = client.get(url)
                resp.raise_for_status()
                target.write_bytes(resp.content)
                return target
        except Exception as exc:
            last_err = exc

    raise RuntimeError(
        f"自動下載思源黑體失敗 ({last_err})。請手動下載繁體 .ttf/.otf 字型並於設定中指定路徑。"
    )


def apply_tc_font(
    game_root: str | Path,
    tc_font_path: str | Path,
) -> Dict[str, object]:
    """Backup original RPG Maker font(s) as .bak and replace with Traditional Chinese font."""
    src_font = Path(tc_font_path)
    if not src_font.is_file():
        raise FileNotFoundError(f"找不到繁體字型檔：{src_font}")

    data_dir = find_data_dir(game_root)
    fonts_dir = find_fonts_dir(game_root)
    replaced: List[str] = []

    # 1. Replace standard mplus-1m-regular.ttf (MV & MZ) and any .ttf/.otf/.woff in fonts/
    targets = [fonts_dir / "mplus-1m-regular.ttf"]
    for existing in fonts_dir.glob("*"):
        if existing.suffix.lower() in (".ttf", ".otf") and not existing.name.endswith(".bak"):
            if existing not in targets:
                targets.append(existing)

    for target in targets:
        bak = target.with_name(target.name + ".bak")
        if target.exists() and not bak.exists():
            shutil.copy2(target, bak)
        shutil.copy2(src_font, target)
        replaced.append(target.name)

    # 2. If RPG Maker MZ System.json has advanced.mainFontFilename, update/keep consistent
    sys_json = data_dir / "System.json"
    if sys_json.is_file():
        sys_data = json.loads(sys_json.read_text(encoding="utf-8"))
        adv = sys_data.get("advanced")
        if isinstance(adv, dict) and adv.get("mainFontFilename"):
            mz_font_name = adv["mainFontFilename"]
            mz_target = fonts_dir / mz_font_name
            mz_bak = mz_target.with_name(mz_target.name + ".bak")
            if mz_target.exists() and not mz_bak.exists():
                shutil.copy2(mz_target, mz_bak)
            shutil.copy2(src_font, mz_target)
            if mz_font_name not in replaced:
                replaced.append(mz_font_name)

    return {"fonts_dir": str(fonts_dir), "replaced_files": replaced}


def restore_tc_font(game_root: str | Path) -> int:
    """Restore original .bak font files in the game's fonts directory."""
    fonts_dir = find_fonts_dir(game_root)
    restored = 0
    for bak in fonts_dir.glob("*.bak"):
        orig = bak.with_name(bak.name[:-4])
        shutil.copy2(bak, orig)
        restored += 1
    return restored
