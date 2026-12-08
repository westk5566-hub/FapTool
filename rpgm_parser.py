"""RPG Maker MV/MZ JSON extractor, patcher, and backup manager (Route A v2.0)."""

from __future__ import annotations

import json
import re
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set

from control_codes import wrap_rpgm_text
from prompts import is_r18_text

DB_ARRAY_FILES = {
    "Actors.json",
    "Classes.json",
    "Skills.json",
    "Items.json",
    "Weapons.json",
    "Armors.json",
    "Enemies.json",
    "States.json",
}

DB_TEXT_FIELDS = (
    "name",
    "nickname",
    "profile",
    "description",
    "message1",
    "message2",
    "message3",
    "message4",
)

HAS_TRANSLATABLE_CHAR = re.compile(
    r"[A-Za-z\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]"
)


@dataclass
class TextEntry:
    text: str
    category: str  # "ui" | "dialogue" | "r18"


def find_data_dir(game_root: str | Path) -> Path:
    """Locate the RPG Maker MV/MZ data directory from a game root path."""
    root = Path(game_root)
    candidates = [
        root,
        root / "data",
        root / "www" / "data",
    ]
    for cand in candidates:
        if (cand / "System.json").is_file():
            return cand
    raise FileNotFoundError(
        f"找不到 RPG Maker MV/MZ 的 data 目錄 (需包含 System.json)：{root}"
    )


def has_backup_dir(game_root: str | Path) -> bool:
    """Return True if a data_backup directory with System.json exists."""
    data_dir = find_data_dir(game_root)
    backup_dir = data_dir.parent / f"{data_dir.name}_backup"
    return (backup_dir / "System.json").is_file()


def find_source_data_dir(game_root: str | Path) -> Path:
    """Return data_backup if available (so already-patched games still yield original Japanese), else data_dir."""
    data_dir = find_data_dir(game_root)
    backup_dir = data_dir.parent / f"{data_dir.name}_backup"
    if (backup_dir / "System.json").is_file():
        return backup_dir
    return data_dir


def should_translate(text: Any) -> bool:
    if not isinstance(text, str):
        return False
    stripped = text.strip()
    if not stripped:
        return False
    return bool(HAS_TRANSLATABLE_CHAR.search(stripped))


def _visit_event_list(
    commands: List[Dict[str, Any]],
    visitor: Callable[[str, str], Optional[str]],
) -> None:
    if not isinstance(commands, list):
        return
    for cmd in commands:
        if not isinstance(cmd, dict):
            continue
        code = cmd.get("code")
        params = cmd.get("parameters")
        if not isinstance(params, list):
            continue

        # 401: Show Text, 405: Show Scrolling Text
        if code in (401, 405) and len(params) >= 1 and should_translate(params[0]):
            cat = "r18" if is_r18_text(params[0]) else "dialogue"
            new_val = visitor(params[0], cat)
            if new_val is not None:
                params[0] = new_val

        # 102: Show Choices
        elif code == 102 and len(params) >= 1 and isinstance(params[0], list):
            for idx, choice in enumerate(params[0]):
                if should_translate(choice):
                    cat = "r18" if is_r18_text(choice) else "ui"
                    new_val = visitor(choice, cat)
                    if new_val is not None:
                        params[0][idx] = new_val

        # 320: Change Name, 324: Change Nickname, 325: Change Profile
        elif code in (320, 324, 325) and len(params) >= 2 and should_translate(params[1]):
            new_val = visitor(params[1], "ui")
            if new_val is not None:
                params[1] = new_val


def _visit_json_data(
    filename: str,
    data: Any,
    visitor: Callable[[str, str], Optional[str]],
) -> None:
    if filename in DB_ARRAY_FILES and isinstance(data, list):
        for entry in data:
            if not isinstance(entry, dict):
                continue
            for field in DB_TEXT_FIELDS:
                val = entry.get(field)
                if should_translate(val):
                    cat = "r18" if is_r18_text(val) else "ui"
                    new_val = visitor(val, cat)
                    if new_val is not None:
                        entry[field] = new_val

    elif filename == "CommonEvents.json" and isinstance(data, list):
        for event in data:
            if isinstance(event, dict) and "list" in event:
                _visit_event_list(event["list"], visitor)

    elif filename == "Troops.json" and isinstance(data, list):
        for troop in data:
            if not isinstance(troop, dict):
                continue
            for page in troop.get("pages", []):
                if isinstance(page, dict) and "list" in page:
                    _visit_event_list(page["list"], visitor)

    elif filename.startswith("Map") and filename != "MapInfos.json" and isinstance(data, dict):
        if should_translate(data.get("displayName")):
            new_val = visitor(data["displayName"], "ui")
            if new_val is not None:
                data["displayName"] = new_val
        events = data.get("events")
        if isinstance(events, list):
            for event in events:
                if not isinstance(event, dict):
                    continue
                for page in event.get("pages", []):
                    if isinstance(page, dict) and "list" in page:
                        _visit_event_list(page["list"], visitor)

    elif filename == "System.json" and isinstance(data, dict):
        for key in ("gameTitle", "currencyUnit"):
            if should_translate(data.get(key)):
                new_val = visitor(data[key], "ui")
                if new_val is not None:
                    data[key] = new_val

        for arr_key in ("elements", "skillTypes", "equipTypes", "weaponTypes", "armorTypes"):
            arr = data.get(arr_key)
            if isinstance(arr, list):
                for idx, val in enumerate(arr):
                    if should_translate(val):
                        new_val = visitor(val, "ui")
                        if new_val is not None:
                            arr[idx] = new_val

        terms = data.get("terms")
        if isinstance(terms, dict):
            for sub_key in ("basic", "commands", "params"):
                arr = terms.get(sub_key)
                if isinstance(arr, list):
                    for idx, val in enumerate(arr):
                        if should_translate(val):
                            new_val = visitor(val, "ui")
                            if new_val is not None:
                                arr[idx] = new_val
            messages = terms.get("messages")
            if isinstance(messages, dict):
                for msg_key, val in messages.items():
                    if should_translate(val):
                        new_val = visitor(val, "ui")
                        if new_val is not None:
                            messages[msg_key] = new_val


def _iter_target_files(data_dir: Path) -> List[Path]:
    files: List[Path] = []
    for p in sorted(data_dir.glob("*.json")):
        name = p.name
        if (
            name in DB_ARRAY_FILES
            or name in ("CommonEvents.json", "Troops.json", "System.json")
            or (name.startswith("Map") and name != "MapInfos.json")
        ):
            files.append(p)
    return files


JS_STRING_RE = re.compile(r'(["\'])([^\n\r"\\]{2,120}|[^\n\r\'\\]{2,120})\1')
HAS_KANA_RE = re.compile(r"[\u3040-\u30ff]")


def _plugins_dir(game_root: str | Path) -> Path:
    data_dir = find_data_dir(game_root)
    base = data_dir.parent
    return base / "js" / "plugins"


def extract_entries(
    game_root: str | Path,
    scan_plugins_js: bool = False,
) -> List[TextEntry]:
    """Extract unique translatable TextEntry items with category classification."""
    data_dir = find_source_data_dir(game_root)
    seen: Dict[str, int] = {}
    ordered: List[TextEntry] = []

    def _collect(text: str, category: str) -> None:
        if text not in seen:
            seen[text] = len(ordered)
            ordered.append(TextEntry(text=text, category=category))
        elif category == "r18" and ordered[seen[text]].category != "r18":
            ordered[seen[text]].category = "r18"
        return None

    for json_path in _iter_target_files(data_dir):
        data = json.loads(json_path.read_text(encoding="utf-8"))
        _visit_json_data(json_path.name, data, _collect)

    if scan_plugins_js:
        pdir = _plugins_dir(game_root)
        if pdir.is_dir():
            for js_file in sorted(pdir.glob("*.js")):
                if js_file.name == "R18Translator_QoL.js":
                    continue
                src_file = js_file.with_name(js_file.name + ".bak")
                text_body = (src_file if src_file.is_file() else js_file).read_text(
                    encoding="utf-8", errors="ignore"
                )
                for line in text_body.splitlines():
                    stripped = line.lstrip()
                    if stripped.startswith("//") or stripped.startswith("*"):
                        continue
                    for m in JS_STRING_RE.finditer(line):
                        val = m.group(2)
                        if HAS_KANA_RE.search(val) and not val.startswith("http"):
                            _collect(val, "ui")

    return ordered


def extract_strings(game_root: str | Path) -> List[str]:
    """Extract all unique translatable strings in order of appearance."""
    return [e.text for e in extract_entries(game_root)]


def extract_database_terms(game_root: str | Path, limit: int = 300) -> List[str]:
    """Extract character/item/skill/map names from database JSONs for AI auto-glossary."""
    data_dir = find_source_data_dir(game_root)
    seen: Set[str] = set()
    terms: List[str] = []

    def _add(val: Any) -> None:
        if should_translate(val):
            s = val.strip()
            if s and s not in seen and len(s) <= 30:
                seen.add(s)
                terms.append(s)

    priority_files = [
        "Actors.json",
        "Classes.json",
        "MapInfos.json",
        "Skills.json",
        "Items.json",
        "Weapons.json",
        "Armors.json",
        "Enemies.json",
        "States.json",
    ]
    for fname in priority_files:
        fpath = data_dir / fname
        if not fpath.is_file():
            continue
        data = json.loads(fpath.read_text(encoding="utf-8"))
        if isinstance(data, list):
            for entry in data:
                if isinstance(entry, dict):
                    _add(entry.get("name"))
                    _add(entry.get("nickname"))
                    if len(terms) >= limit:
                        return terms
    return terms


def backup_data_dir(game_root: str | Path) -> Path:
    data_dir = find_data_dir(game_root)
    backup_dir = data_dir.parent / f"{data_dir.name}_backup"
    if not backup_dir.exists():
        shutil.copytree(data_dir, backup_dir)
    return backup_dir


def restore_data_dir(game_root: str | Path) -> bool:
    data_dir = find_data_dir(game_root)
    backup_dir = data_dir.parent / f"{data_dir.name}_backup"
    if not backup_dir.exists():
        return False
    for src_file in backup_dir.glob("*.json"):
        shutil.copy2(src_file, data_dir / src_file.name)
    pdir = _plugins_dir(game_root)
    if pdir.is_dir():
        for bak in pdir.glob("*.js.bak"):
            shutil.copy2(bak, bak.with_name(bak.name[:-4]))
    return True


def patch_game(
    game_root: str | Path,
    translations: Dict[str, str],
    create_backup: bool = True,
    wrap_width: int = 24,
    scan_plugins_js: bool = False,
) -> Dict[str, int]:
    """Apply translations back into RPG Maker JSON files (and optionally JS plugins)."""
    data_dir = find_data_dir(game_root)
    if create_backup:
        backup_data_dir(game_root)
    source_dir = find_source_data_dir(game_root)

    files_modified = 0
    strings_replaced = 0

    for json_path in _iter_target_files(source_dir):
        data = json.loads(json_path.read_text(encoding="utf-8"))
        file_replaced = 0

        def _replace(text: str, category: str) -> Optional[str]:
            nonlocal file_replaced
            translated = translations.get(text)
            if translated is not None and translated != text:
                if category in ("dialogue", "r18") and wrap_width > 0:
                    translated = wrap_rpgm_text(translated, max_width=wrap_width)
                file_replaced += 1
                return translated
            return None

        _visit_json_data(json_path.name, data, _replace)
        if file_replaced > 0:
            out_path = data_dir / json_path.name
            out_path.write_text(
                json.dumps(data, ensure_ascii=False, separators=(",", ":")),
                encoding="utf-8",
            )
            files_modified += 1
            strings_replaced += file_replaced

    if scan_plugins_js:
        pdir = _plugins_dir(game_root)
        if pdir.is_dir():
            for js_file in sorted(pdir.glob("*.js")):
                if js_file.name == "R18Translator_QoL.js":
                    continue
                bak = js_file.with_name(js_file.name + ".bak")
                orig_text = (bak if bak.is_file() else js_file).read_text(
                    encoding="utf-8", errors="ignore"
                )
                js_replaced = 0

                def _js_repl(m: re.Match[str]) -> str:
                    nonlocal js_replaced
                    quote, val = m.group(1), m.group(2)
                    tr = translations.get(val)
                    if tr is not None and tr != val:
                        js_replaced += 1
                        safe = tr.replace("\\", "\\\\").replace(quote, f"\\{quote}").replace("\n", "\\n")
                        return f"{quote}{safe}{quote}"
                    return m.group(0)

                new_lines: List[str] = []
                for line in orig_text.splitlines():
                    stripped = line.lstrip()
                    if stripped.startswith("//") or stripped.startswith("*"):
                        new_lines.append(line)
                    else:
                        new_lines.append(JS_STRING_RE.sub(_js_repl, line))

                if js_replaced > 0:
                    if create_backup and not bak.exists():
                        shutil.copy2(js_file, bak)
                    js_file.write_text("\n".join(new_lines) + "\n", encoding="utf-8")
                    files_modified += 1
                    strings_replaced += js_replaced

    return {
        "files_modified": files_modified,
        "strings_replaced": strings_replaced,
    }
