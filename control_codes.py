"""RPG Maker MV/MZ control code protection, restoration, and smart word-wrapping."""

from __future__ import annotations

import re
import unicodedata
from typing import List, Tuple

CONTROL_CODE_PATTERNS = [
    r"\\[VvNnPpCcIi]\[\d+\]",       # \V[1], \N[1], \P[1], \C[2], \I[10]
    r"\\[Pp][XxYy]\[\d+\]",         # \PX[10], \PY[10]
    r"\\[Ff][Ss]\[\d+\]",           # \FS[24]
    r"\\(?:AF|af)\[\d+\]",          # \AF[1]
    r"\\[!.$|><^{}\\]",             # \!, \., \$, \|, \>, \<, \^, \{, \}, \\
    r"\\[Gg]",                      # \G
    r"\\[nrt]",                     # \n, \r, \t
    r"<br\s*/?>",                   # <br>
    r"%\d+",                        # %1, %2
    r"%[sd]",                       # %s, %d
]

COMBINED_PATTERN = re.compile("|".join(f"({p})" for p in CONTROL_CODE_PATTERNS))
BREAK_AFTER_CHARS = set("，。！？、；：…」』）~～♥♡ ")


def protect_control_codes(text: str) -> Tuple[str, List[str]]:
    """Replace RPG Maker control codes with __TAG_i__ placeholders."""
    tags: List[str] = []

    def _replacer(match: re.Match[str]) -> str:
        idx = len(tags)
        tags.append(match.group(0))
        return f"__TAG_{idx}__"

    masked = COMBINED_PATTERN.sub(_replacer, text)
    return masked, tags


def restore_control_codes(translated_text: str, tags: List[str]) -> str:
    """Restore __TAG_i__ placeholders back to original RPG Maker control codes."""
    result = translated_text
    for idx, original_tag in enumerate(tags):
        pattern = re.compile(rf"__\s*TAG\s*_\s*{idx}\s*__", re.IGNORECASE)
        result = pattern.sub(lambda _: original_tag, result)
    return result


def _char_visual_width(ch: str) -> float:
    """Return 1.0 for full-width/CJK characters, 0.5 for half-width/ASCII."""
    ea = unicodedata.east_asian_width(ch)
    return 1.0 if ea in ("W", "F", "A") else 0.5


def wrap_rpgm_text(text: str, max_width: int = 24) -> str:
    """Wrap text to max_width full-width characters per line, ignoring RPG Maker control codes.

    Preserves existing newlines and never splits inside a control code like \\C[2] or \\N[1].
    """
    if max_width <= 0 or not text:
        return text

    wrapped_lines: List[str] = []
    for raw_line in text.split("\n"):
        if not raw_line:
            wrapped_lines.append("")
            continue

        # Tokenize into control codes vs individual characters
        tokens: List[Tuple[str, float]] = []
        pos = 0
        for m in COMBINED_PATTERN.finditer(raw_line):
            if m.start() > pos:
                for ch in raw_line[pos : m.start()]:
                    tokens.append((ch, _char_visual_width(ch)))
            tokens.append((m.group(0), 0.0))  # Control codes take 0 visual width
            pos = m.end()
        if pos < len(raw_line):
            for ch in raw_line[pos:]:
                tokens.append((ch, _char_visual_width(ch)))

        current_tokens: List[str] = []
        current_width = 0.0
        last_break_idx = -1

        for tok, w in tokens:
            if current_width + w > max_width and current_tokens:
                if last_break_idx > 0 and last_break_idx >= len(current_tokens) // 2:
                    head = "".join(current_tokens[: last_break_idx + 1]).rstrip()
                    tail = current_tokens[last_break_idx + 1 :]
                    wrapped_lines.append(head)
                    current_tokens = tail + [tok]
                    current_width = sum(
                        0.0 if COMBINED_PATTERN.fullmatch(t) else _char_visual_width(t)
                        for t in current_tokens
                    )
                else:
                    wrapped_lines.append("".join(current_tokens))
                    current_tokens = [tok]
                    current_width = w
                last_break_idx = -1
            else:
                current_tokens.append(tok)
                current_width += w
                if len(tok) == 1 and tok in BREAK_AFTER_CHARS:
                    last_break_idx = len(current_tokens) - 1

        if current_tokens:
            wrapped_lines.append("".join(current_tokens))

    return "\n".join(wrapped_lines)
