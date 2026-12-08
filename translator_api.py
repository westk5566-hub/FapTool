"""Async Gemini / OpenAI-compatible v2.0 translation engine with batching, multi-key pool, reasoning_effort, fallback, and two-pass polish."""

from __future__ import annotations

import asyncio
import itertools
import json
import re
from dataclasses import dataclass, field
from typing import Callable, Dict, List, Optional, Tuple

import httpx

from cache_db import TranslationCache
from control_codes import protect_control_codes, restore_control_codes
from prompts import (
    AUTO_GLOSSARY_PROMPT,
    R18_SYSTEM_PROMPT,
    SAFE_FAITHFUL_SINGLE_PROMPT,
    SINGLE_POLISH_PROMPT,
    STATIC_UI_DICT,
    TWO_PASS_POLISH_PROMPT,
    UI_SYSTEM_PROMPT,
)
from rpgm_parser import TextEntry

JSON_FENCE_RE = re.compile(r"```(?:json)?\s*(.*?)\s*```", re.DOTALL | re.IGNORECASE)


@dataclass
class TranslatorConfig:
    api_base: str = "https://generativelanguage.googleapis.com/v1beta/openai/"
    api_keys: List[str] = field(default_factory=list)
    model: str = "gemini-3.8-flash"
    reasoning_effort: str = "default"  # default | none | low | medium | high
    target_lang: str = "繁體中文"
    batch_size: int = 20
    concurrency: int = 15
    max_retries: int = 3
    timeout_sec: float = 60.0
    temperature: float = 0.35
    glossary: Optional[Dict[str, str]] = None
    ui_prompt_template: Optional[str] = None
    r18_prompt_template: Optional[str] = None
    two_pass: bool = False
    polish_model: str = "gemini-4-hydrogen"
    polish_reasoning_effort: str = "low"
    fallback_api_base: str = "https://openrouter.ai/api/v1"
    fallback_api_key: str = ""
    fallback_model: str = "deepseek/deepseek-chat-v3-0324:free"


class AdaptiveLimiter:
    """Dynamic concurrency limiter that backs off on HTTP 429 and recovers on success."""

    def __init__(self, max_concurrency: int) -> None:
        self.max_concurrency = max(1, max_concurrency)
        self.current_limit = self.max_concurrency
        self._active = 0
        self._success_streak = 0
        self._cond = asyncio.Condition()

    async def __aenter__(self) -> "AdaptiveLimiter":
        async with self._cond:
            while self._active >= self.current_limit:
                await self._cond.wait()
            self._active += 1
        return self

    async def __aexit__(self, exc_type, exc, tb) -> None:
        async with self._cond:
            self._active = max(0, self._active - 1)
            self._cond.notify_all()

    async def on_rate_limit(self) -> int:
        async with self._cond:
            self._success_streak = 0
            self.current_limit = max(2, self.current_limit // 2)
            self._cond.notify_all()
            return self.current_limit

    async def on_success(self) -> None:
        async with self._cond:
            self._success_streak += 1
            if self._success_streak >= 5 and self.current_limit < self.max_concurrency:
                self.current_limit += 1
                self._success_streak = 0
                self._cond.notify_all()


def parse_api_keys(raw: str) -> List[str]:
    """Parse one or more API keys separated by newlines or commas."""
    keys: List[str] = []
    for part in re.split(r"[\r\n,]+", raw.strip()):
        k = part.strip()
        if k:
            keys.append(k)
    return keys


def parse_glossary_text(raw: str) -> Dict[str, str]:
    """Parse glossary from JSON dict or 'source=target' lines."""
    text = raw.strip()
    if not text:
        return {}
    if text.startswith("{"):
        data = json.loads(text)
        if isinstance(data, dict):
            return {str(k): str(v) for k, v in data.items()}
    glossary: Dict[str, str] = {}
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if "=" in line:
            src, dst = line.split("=", 1)
            if src.strip() and dst.strip():
                glossary[src.strip()] = dst.strip()
    return glossary


def _format_glossary_block(glossary: Optional[Dict[str, str]]) -> str:
    if not glossary:
        return ""
    lines = "\n".join(f"- {k} -> {v}" for k, v in glossary.items())
    return f"\n<glossary>\n專有名詞術語表（請嚴格遵守）：\n{lines}\n</glossary>"


def _render_prompt(
    template: str,
    target_lang: str,
    glossary: Optional[Dict[str, str]],
) -> str:
    glossary_block = _format_glossary_block(glossary)
    return template.format(target_lang=target_lang, glossary_block=glossary_block)


def _extract_json_items(raw_content: str, expected_ids: List[int]) -> Dict[int, str]:
    text = raw_content.strip()
    m = JSON_FENCE_RE.search(text)
    if m:
        text = m.group(1).strip()

    data = json.loads(text)
    if isinstance(data, dict) and "items" in data:
        items_list = data["items"]
    elif isinstance(data, list):
        items_list = data
    else:
        raise ValueError("JSON 回傳格式缺少 items 陣列")

    mapping: Dict[int, str] = {}
    for item in items_list:
        if isinstance(item, dict) and "id" in item and "text" in item:
            mapping[int(item["id"])] = str(item["text"])

    missing = [idx for idx in expected_ids if idx not in mapping]
    if missing:
        raise ValueError(f"JSON 回傳遺漏項目 id: {missing}")
    return mapping


async def _call_chat_completion(
    client: httpx.AsyncClient,
    api_base: str,
    api_key: str,
    model: str,
    reasoning_effort: str,
    temperature: float,
    max_retries: int,
    system_prompt: str,
    user_text: str,
    json_mode: bool = True,
) -> str:
    url = api_base.rstrip("/")
    if not url.endswith("/chat/completions"):
        url = f"{url}/chat/completions"

    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    payload: dict = {
        "model": model,
        "temperature": temperature,
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_text},
        ],
    }
    if reasoning_effort and reasoning_effort != "default":
        payload["reasoning_effort"] = reasoning_effort
    if json_mode:
        payload["response_format"] = {"type": "json_object"}

    last_err: Optional[Exception] = None
    for attempt in range(max_retries):
        try:
            resp = await client.post(url, headers=headers, json=payload)
            if resp.status_code in (429, 500, 502, 503, 504):
                raise httpx.HTTPStatusError(
                    f"HTTP {resp.status_code}: {resp.text[:200]}",
                    request=resp.request,
                    response=resp,
                )
            resp.raise_for_status()
            data = resp.json()
            content = data["choices"][0]["message"]["content"]
            if not content:
                raise ValueError("模型回傳空內容（可能觸發安全過濾）")
            return content.strip()
        except Exception as exc:
            last_err = exc
            if attempt < max_retries - 1:
                await asyncio.sleep(1.5 * (2**attempt))
    raise RuntimeError(f"API 請求失敗 (重試 {max_retries} 次): {last_err}")


async def translate_entries(
    entries: List[TextEntry],
    config: TranslatorConfig,
    cache: TranslationCache,
    progress_cb: Optional[Callable[[int, int, str, str], None]] = None,
    stop_event: Optional[asyncio.Event] = None,
    failed_out: Optional[List[TextEntry]] = None,
) -> Dict[str, str]:
    """Translate TextEntry list using batching, multi-key pool, fallback, and optional two-pass polish."""
    total = len(entries)
    results: Dict[str, str] = {}
    pending: List[TextEntry] = []
    static_hits: List[Tuple[str, str]] = []

    for entry in entries:
        cached = cache.get(entry.text, config.target_lang)
        if cached is not None:
            results[entry.text] = cached
        elif entry.text in STATIC_UI_DICT:
            zh = STATIC_UI_DICT[entry.text]
            results[entry.text] = zh
            static_hits.append((entry.text, zh))
        else:
            pending.append(entry)

    if static_hits:
        cache.set_many(static_hits, config.target_lang, model="static_dict")

    completed = len(results)
    if progress_cb and completed > 0:
        progress_cb(completed, total, "", f"已從快取/靜態字典載入 {completed} 筆翻譯")

    if not pending:
        return results

    keys = config.api_keys if config.api_keys else [""]
    key_cycle = itertools.cycle(keys)
    key_lock = asyncio.Lock()

    async def _next_key() -> str:
        async with key_lock:
            return next(key_cycle)

    ui_template = config.ui_prompt_template or UI_SYSTEM_PROMPT
    r18_template = config.r18_prompt_template or R18_SYSTEM_PROMPT
    ui_prompt = _render_prompt(ui_template, config.target_lang, config.glossary)
    r18_prompt = _render_prompt(r18_template, config.target_lang, config.glossary)
    polish_prompt = _render_prompt(TWO_PASS_POLISH_PROMPT, config.target_lang, config.glossary)

    # Group into UI batches and Dialogue/R18 batches
    ui_pending = [e for e in pending if e.category == "ui"]
    story_pending = [e for e in pending if e.category in ("dialogue", "r18")]

    bsize = max(1, config.batch_size)
    batches: List[Tuple[str, List[TextEntry]]] = []
    for i in range(0, len(ui_pending), bsize):
        batches.append(("ui", ui_pending[i : i + bsize]))
    for i in range(0, len(story_pending), bsize):
        batches.append(("r18", story_pending[i : i + bsize]))

    limiter = AdaptiveLimiter(config.concurrency)
    write_lock = asyncio.Lock()

    async with httpx.AsyncClient(timeout=config.timeout_sec) as client:

        safe_single_prompt = _render_prompt(
            SAFE_FAITHFUL_SINGLE_PROMPT, config.target_lang, config.glossary
        )

        async def _translate_single_fallback(
            entry: TextEntry, sys_prompt: str
        ) -> Tuple[str, str, bool]:
            """Returns (source, translated, used_deepseek)."""
            masked, tags = protect_control_codes(entry.text)
            # Layer 1: Gemini plain text without JSON wrapper
            try:
                key = await _next_key()
                raw = await _call_chat_completion(
                    client,
                    config.api_base,
                    key,
                    config.model,
                    config.reasoning_effort,
                    config.temperature,
                    config.max_retries,
                    sys_prompt,
                    f"請直接翻譯這句為{config.target_lang}（只輸出譯文）：\n{masked}",
                    json_mode=False,
                )
                return entry.text, restore_control_codes(raw.strip(), tags), False
            except Exception:
                pass

            # Layer 2: Gemini neutral faithful prompt
            try:
                key = await _next_key()
                raw_safe = await _call_chat_completion(
                    client,
                    config.api_base,
                    key,
                    config.model,
                    config.reasoning_effort,
                    0.2,
                    config.max_retries,
                    safe_single_prompt,
                    masked,
                    json_mode=False,
                )
                return entry.text, restore_control_codes(raw_safe.strip(), tags), False
            except Exception as err2:
                # Layer 3: DeepSeek / OpenRouter Free Rescue
                if config.fallback_api_key.strip():
                    raw_ds = await _call_chat_completion(
                        client,
                        config.fallback_api_base,
                        config.fallback_api_key.strip(),
                        config.fallback_model,
                        "default",
                        0.4,
                        config.max_retries,
                        sys_prompt,
                        f"請直接翻譯這句為{config.target_lang}（只輸出譯文）：\n{masked}",
                        json_mode=False,
                    )
                    return entry.text, restore_control_codes(raw_ds.strip(), tags), True
                raise err2

        async def _process_batch(mode: str, batch: List[TextEntry]) -> None:
            nonlocal completed
            if stop_event and stop_event.is_set():
                return

            sys_prompt = ui_prompt if mode == "ui" else r18_prompt
            masked_items = []
            tags_map: Dict[int, List[str]] = {}
            for idx, entry in enumerate(batch):
                masked, tags = protect_control_codes(entry.text)
                masked_items.append({"id": idx, "text": masked})
                tags_map[idx] = tags

            user_payload = json.dumps({"items": masked_items}, ensure_ascii=False)
            translated_pairs: List[Tuple[str, str]] = []
            deepseek_pairs: List[Tuple[str, str]] = []

            async with limiter:
                if stop_event and stop_event.is_set():
                    return
                try:
                    key = await _next_key()
                    raw = await _call_chat_completion(
                        client,
                        config.api_base,
                        key,
                        config.model,
                        config.reasoning_effort,
                        config.temperature,
                        config.max_retries,
                        sys_prompt,
                        user_payload,
                        json_mode=True,
                    )
                    id_to_text = _extract_json_items(raw, list(range(len(batch))))
                    for idx, entry in enumerate(batch):
                        restored = restore_control_codes(id_to_text[idx], tags_map[idx])
                        translated_pairs.append((entry.text, restored))
                    await limiter.on_success()
                except Exception as batch_err:
                    if "429" in str(batch_err):
                        new_lim = await limiter.on_rate_limit()
                        if progress_cb:
                            progress_cb(
                                completed,
                                total,
                                "",
                                f"偵測到 429 限流，動態調整併發上限至 {new_lim}",
                            )
                    # Batch-to-single fallback
                    if progress_cb:
                        progress_cb(
                            completed,
                            total,
                            "",
                            f"批次處理異常 ({batch_err})，自動降級為單句重試...",
                        )
                    for entry in batch:
                        if stop_event and stop_event.is_set():
                            break
                        try:
                            src, dst, used_ds = await _translate_single_fallback(entry, sys_prompt)
                            if used_ds:
                                deepseek_pairs.append((src, dst))
                            else:
                                translated_pairs.append((src, dst))
                        except Exception as single_err:
                            async with write_lock:
                                cache.set(
                                    entry.text,
                                    config.target_lang,
                                    entry.text,
                                    model="__FAILED__",
                                )
                                if failed_out is not None:
                                    failed_out.append(entry)
                            if progress_cb:
                                progress_cb(
                                    completed,
                                    total,
                                    "",
                                    f"單句失敗已標記 (__FAILED__): {entry.text[:25]} -> {single_err}",
                                )

                # Optional Two-Pass Polish for story/R18 batches
                if config.two_pass and mode == "r18" and translated_pairs:
                    try:
                        polish_items = []
                        polish_tags: Dict[int, List[str]] = {}
                        for idx, (_, zh_text) in enumerate(translated_pairs):
                            m_zh, t_zh = protect_control_codes(zh_text)
                            polish_items.append({"id": idx, "text": m_zh})
                            polish_tags[idx] = t_zh

                        key = await _next_key()
                        raw_polish = await _call_chat_completion(
                            client,
                            config.api_base,
                            key,
                            config.polish_model,
                            config.polish_reasoning_effort,
                            0.45,
                            config.max_retries,
                            polish_prompt,
                            json.dumps({"items": polish_items}, ensure_ascii=False),
                            json_mode=True,
                        )
                        polished_map = _extract_json_items(
                            raw_polish, list(range(len(translated_pairs)))
                        )
                        translated_pairs = [
                            (
                                src,
                                restore_control_codes(polished_map[idx], polish_tags[idx]),
                            )
                            for idx, (src, _) in enumerate(translated_pairs)
                        ]
                    except Exception as polish_err:
                        if progress_cb:
                            progress_cb(
                                completed,
                                total,
                                "",
                                f"Pass 2 潤色失敗，保留 Pass 1 結果 ({polish_err})",
                            )

            if translated_pairs or deepseek_pairs:
                model_tag = (
                    f"{config.model}+{config.polish_model}"
                    if (config.two_pass and mode == "r18")
                    else config.model
                )
                async with write_lock:
                    if translated_pairs:
                        cache.set_many(translated_pairs, config.target_lang, model=model_tag)
                        for src, dst in translated_pairs:
                            results[src] = dst
                        completed += len(translated_pairs)
                    if deepseek_pairs:
                        cache.set_many(
                            deepseek_pairs,
                            config.target_lang,
                            model=f"deepseek:{config.fallback_model}",
                        )
                        for src, dst in deepseek_pairs:
                            results[src] = dst
                        completed += len(deepseek_pairs)
                    if progress_cb:
                        last_src, last_dst = (deepseek_pairs or translated_pairs)[-1]
                        progress_cb(completed, total, last_src, last_dst)

        tasks = [
            asyncio.create_task(_process_batch(mode, batch)) for mode, batch in batches
        ]
        await asyncio.gather(*tasks)

    return results


async def generate_glossary_with_ai(
    terms: List[str],
    config: TranslatorConfig,
) -> str:
    """Use AI to automatically generate 'source=target' glossary lines from game terms."""
    if not terms:
        return ""
    api_key = config.api_keys[0] if config.api_keys else ""
    sys_prompt = AUTO_GLOSSARY_PROMPT.format(target_lang=config.target_lang)
    user_text = "\n".join(terms)
    async with httpx.AsyncClient(timeout=config.timeout_sec) as client:
        raw = await _call_chat_completion(
            client=client,
            api_base=config.api_base,
            api_key=api_key,
            model=config.model,
            reasoning_effort=config.reasoning_effort,
            temperature=0.2,
            max_retries=config.max_retries,
            system_prompt=sys_prompt,
            user_text=user_text,
            json_mode=False,
        )
    # Clean output to keep valid key=value lines
    clean_lines: List[str] = []
    for line in raw.splitlines():
        line = line.strip()
        if "=" in line and not line.startswith("```"):
            src, dst = line.split("=", 1)
            if src.strip() and dst.strip():
                clean_lines.append(f"{src.strip()}={dst.strip()}")
    return "\n".join(clean_lines)


async def polish_single_with_ai(
    source_text: str,
    current_translation: str,
    config: TranslatorConfig,
) -> str:
    """Use AI to rewrite/intensify a single translation in the side-by-side editor."""
    api_key = config.api_keys[0] if config.api_keys else ""
    sys_prompt = _render_prompt(
        SINGLE_POLISH_PROMPT, config.target_lang, config.glossary
    )
    masked_src, _ = protect_control_codes(source_text)
    masked_dst, tags_dst = protect_control_codes(current_translation)
    user_text = f"原文：\n{masked_src}\n\n目前譯文：\n{masked_dst}"
    async with httpx.AsyncClient(timeout=config.timeout_sec) as client:
        raw = await _call_chat_completion(
            client=client,
            api_base=config.api_base,
            api_key=api_key,
            model=config.polish_model or config.model,
            reasoning_effort=config.polish_reasoning_effort,
            temperature=0.55,
            max_retries=config.max_retries,
            system_prompt=sys_prompt,
            user_text=user_text,
            json_mode=False,
        )
    return restore_control_codes(raw.strip(), tags_dst)


async def preview_r18_samples(
    entries: List[TextEntry],
    config: TranslatorConfig,
    count: int = 3,
) -> List[Dict[str, str]]:
    """Translate up to `count` R18 (or dialogue) sample lines for preview without caching."""
    r18_list = [e for e in entries if e.category == "r18"]
    if len(r18_list) < count:
        r18_list += [e for e in entries if e.category == "dialogue"]
    samples = r18_list[:count]
    if not samples:
        return []

    r18_template = config.r18_prompt_template or R18_SYSTEM_PROMPT
    r18_prompt = _render_prompt(r18_template, config.target_lang, config.glossary)
    polish_prompt = _render_prompt(
        TWO_PASS_POLISH_PROMPT, config.target_lang, config.glossary
    )

    masked_items = []
    tags_map: Dict[int, List[str]] = {}
    for idx, entry in enumerate(samples):
        masked, tags = protect_control_codes(entry.text)
        masked_items.append({"id": idx, "text": masked})
        tags_map[idx] = tags

    api_key = config.api_keys[0] if config.api_keys else ""
    async with httpx.AsyncClient(timeout=config.timeout_sec) as client:
        raw = await _call_chat_completion(
            client=client,
            api_base=config.api_base,
            api_key=api_key,
            model=config.model,
            reasoning_effort=config.reasoning_effort,
            temperature=config.temperature,
            max_retries=config.max_retries,
            system_prompt=r18_prompt,
            user_text=json.dumps({"items": masked_items}, ensure_ascii=False),
            json_mode=True,
        )
        id_map = _extract_json_items(raw, list(range(len(samples))))
        out_texts = [
            restore_control_codes(id_map[idx], tags_map[idx])
            for idx in range(len(samples))
        ]

        if config.two_pass:
            p_items = []
            p_tags: Dict[int, List[str]] = {}
            for idx, zh in enumerate(out_texts):
                m_zh, t_zh = protect_control_codes(zh)
                p_items.append({"id": idx, "text": m_zh})
                p_tags[idx] = t_zh
            raw_p = await _call_chat_completion(
                client=client,
                api_base=config.api_base,
                api_key=api_key,
                model=config.polish_model or config.model,
                reasoning_effort=config.polish_reasoning_effort,
                temperature=0.45,
                max_retries=config.max_retries,
                system_prompt=polish_prompt,
                user_text=json.dumps({"items": p_items}, ensure_ascii=False),
                json_mode=True,
            )
            p_map = _extract_json_items(raw_p, list(range(len(samples))))
            out_texts = [
                restore_control_codes(p_map[idx], p_tags[idx])
                for idx in range(len(samples))
            ]

    return [
        {
            "category": samples[idx].category,
            "source": samples[idx].text,
            "translated": out_texts[idx],
        }
        for idx in range(len(samples))
    ]


async def polish_existing_entries(
    entries: List[TextEntry],
    config: TranslatorConfig,
    cache: TranslationCache,
    progress_cb: Optional[Callable[[int, int, str, str], None]] = None,
    stop_event: Optional[asyncio.Event] = None,
) -> int:
    """Batch-polish already cached dialogue/R18 translations using TWO_PASS_POLISH_PROMPT."""
    targets: List[Tuple[str, str]] = []
    for e in entries:
        if e.category in ("dialogue", "r18"):
            zh = cache.get(e.text, config.target_lang)
            if zh is not None and zh.strip():
                targets.append((e.text, zh))

    total = len(targets)
    if total == 0:
        if progress_cb:
            progress_cb(0, 0, "", "找不到可潤色的已翻譯劇情對話")
        return 0

    polish_prompt = _render_prompt(
        TWO_PASS_POLISH_PROMPT, config.target_lang, config.glossary
    )
    polish_model = config.polish_model or config.model
    keys = config.api_keys if config.api_keys else [""]
    key_cycle = itertools.cycle(keys)
    key_lock = asyncio.Lock()

    async def _next_key() -> str:
        async with key_lock:
            return next(key_cycle)

    bsize = max(1, config.batch_size)
    batches = [targets[i : i + bsize] for i in range(0, total, bsize)]
    semaphore = asyncio.Semaphore(max(1, config.concurrency))
    write_lock = asyncio.Lock()
    completed = 0

    async with httpx.AsyncClient(timeout=config.timeout_sec) as client:

        async def _worker(batch: List[Tuple[str, str]]) -> None:
            nonlocal completed
            if stop_event and stop_event.is_set():
                return
            items_payload = []
            tags_map: Dict[int, List[str]] = {}
            for idx, (_, zh) in enumerate(batch):
                masked, tags = protect_control_codes(zh)
                items_payload.append({"id": idx, "text": masked})
                tags_map[idx] = tags

            polished_pairs: List[Tuple[str, str]] = []
            async with semaphore:
                if stop_event and stop_event.is_set():
                    return
                try:
                    key = await _next_key()
                    raw = await _call_chat_completion(
                        client=client,
                        api_base=config.api_base,
                        api_key=key,
                        model=polish_model,
                        reasoning_effort=config.polish_reasoning_effort,
                        temperature=0.45,
                        max_retries=config.max_retries,
                        system_prompt=polish_prompt,
                        user_text=json.dumps({"items": items_payload}, ensure_ascii=False),
                        json_mode=True,
                    )
                    id_map = _extract_json_items(raw, list(range(len(batch))))
                    for idx, (src, _) in enumerate(batch):
                        polished_pairs.append(
                            (src, restore_control_codes(id_map[idx], tags_map[idx]))
                        )
                except Exception as err:
                    if progress_cb:
                        progress_cb(completed, total, "", f"批次潤色略過 ({err})")

            if polished_pairs:
                async with write_lock:
                    cache.set_many(
                        polished_pairs,
                        config.target_lang,
                        model=f"polish:{polish_model}",
                    )
                    completed += len(polished_pairs)
                    if progress_cb:
                        last_src, last_dst = polished_pairs[-1]
                        progress_cb(completed, total, last_src, last_dst)

        tasks = [asyncio.create_task(_worker(b)) for b in batches]
        await asyncio.gather(*tasks)

    return completed



