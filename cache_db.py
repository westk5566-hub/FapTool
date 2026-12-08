"""SQLite-backed local translation cache with atomic batch commit & search."""

from __future__ import annotations

import hashlib
import json
import sqlite3
import time
from pathlib import Path
from typing import Dict, List, Optional, Tuple


class TranslationCache:
    """Thread-safe SQLite translation cache keyed by (source_hash, target_lang)."""

    def __init__(self, db_path: str | Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False)
        self._init_schema()

    def _init_schema(self) -> None:
        with self._conn:
            self._conn.execute(
                """
                CREATE TABLE IF NOT EXISTS translations (
                    source_hash TEXT NOT NULL,
                    target_lang TEXT NOT NULL,
                    source_text TEXT NOT NULL,
                    translated_text TEXT NOT NULL,
                    model TEXT DEFAULT '',
                    updated_at REAL NOT NULL,
                    PRIMARY KEY (source_hash, target_lang)
                )
                """
            )

    @staticmethod
    def hash_text(text: str) -> str:
        return hashlib.sha256(text.encode("utf-8")).hexdigest()

    def get(self, source_text: str, target_lang: str) -> Optional[str]:
        h = self.hash_text(source_text)
        cur = self._conn.execute(
            "SELECT translated_text FROM translations WHERE source_hash = ? AND target_lang = ? AND model != '__FAILED__'",
            (h, target_lang),
        )
        row = cur.fetchone()
        return row[0] if row else None

    def set(
        self,
        source_text: str,
        target_lang: str,
        translated_text: str,
        model: str = "",
    ) -> None:
        h = self.hash_text(source_text)
        with self._conn:
            self._conn.execute(
                """
                INSERT INTO translations (source_hash, target_lang, source_text, translated_text, model, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(source_hash, target_lang) DO UPDATE SET
                    translated_text = excluded.translated_text,
                    model = excluded.model,
                    updated_at = excluded.updated_at
                """,
                (h, target_lang, source_text, translated_text, model, time.time()),
            )

    def set_many(
        self,
        items: List[Tuple[str, str]],
        target_lang: str,
        model: str = "",
    ) -> None:
        """Atomically commit a batch of (source_text, translated_text) pairs."""
        now = time.time()
        rows = [
            (self.hash_text(src), target_lang, src, dst, model, now)
            for src, dst in items
        ]
        with self._conn:
            self._conn.executemany(
                """
                INSERT INTO translations (source_hash, target_lang, source_text, translated_text, model, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(source_hash, target_lang) DO UPDATE SET
                    translated_text = excluded.translated_text,
                    model = excluded.model,
                    updated_at = excluded.updated_at
                """,
                rows,
            )

    def get_all_map(self, target_lang: str) -> Dict[str, str]:
        cur = self._conn.execute(
            "SELECT source_text, translated_text FROM translations WHERE target_lang = ?",
            (target_lang,),
        )
        return {row[0]: row[1] for row in cur.fetchall()}

    def search(
        self,
        target_lang: str,
        keyword: str = "",
        limit: int = 500,
        only_failed: bool = False,
    ) -> List[Tuple[str, str, str]]:
        """Search cached (source_text, translated_text, model) tuples for the editor."""
        clauses = ["target_lang = ?"]
        params: List[object] = [target_lang]
        if only_failed:
            clauses.append("model = '__FAILED__'")
        if keyword.strip():
            like = f"%{keyword.strip()}%"
            clauses.append("(source_text LIKE ? OR translated_text LIKE ?)")
            params.extend([like, like])
        where_sql = " AND ".join(clauses)
        params.append(limit)
        cur = self._conn.execute(
            f"""
            SELECT source_text, translated_text, model FROM translations
            WHERE {where_sql}
            ORDER BY updated_at DESC LIMIT ?
            """,
            tuple(params),
        )
        return [(row[0], row[1], row[2]) for row in cur.fetchall()]

    def count_failed(self, target_lang: str) -> int:
        cur = self._conn.execute(
            "SELECT COUNT(*) FROM translations WHERE target_lang = ? AND model = '__FAILED__'",
            (target_lang,),
        )
        return int(cur.fetchone()[0])

    def get_failed_sources(self, target_lang: str) -> List[str]:
        cur = self._conn.execute(
            "SELECT source_text FROM translations WHERE target_lang = ? AND model = '__FAILED__'",
            (target_lang,),
        )
        return [row[0] for row in cur.fetchall()]

    def count(self, target_lang: Optional[str] = None) -> int:
        if target_lang:
            cur = self._conn.execute(
                "SELECT COUNT(*) FROM translations WHERE target_lang = ?",
                (target_lang,),
            )
        else:
            cur = self._conn.execute("SELECT COUNT(*) FROM translations")
        return int(cur.fetchone()[0])

    def clear_language(self, target_lang: str) -> int:
        with self._conn:
            cur = self._conn.execute(
                "DELETE FROM translations WHERE target_lang = ?", (target_lang,)
            )
            return cur.rowcount

    def export_json(self, output_path: str | Path, target_lang: str) -> int:
        mapping = self.get_all_map(target_lang)
        Path(output_path).write_text(
            json.dumps(mapping, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        return len(mapping)

    def import_json(self, input_path: str | Path, target_lang: str, model: str = "manual") -> int:
        data = json.loads(Path(input_path).read_text(encoding="utf-8"))
        pairs = [
            (src, dst)
            for src, dst in data.items()
            if isinstance(src, str) and isinstance(dst, str) and dst.strip()
        ]
        if pairs:
            self.set_many(pairs, target_lang, model=model)
        return len(pairs)

    def close(self) -> None:
        self._conn.close()
