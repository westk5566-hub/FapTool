"""Gemini model catalog, recommended reasoning_effort, and cost/time estimator."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, List

from cache_db import TranslationCache
from rpgm_parser import TextEntry
from translator_api import TranslatorConfig


@dataclass(frozen=True)
class ModelSpec:
    model_id: str
    label: str
    input_per_1m: float
    output_per_1m: float
    recommended_reasoning: str
    note: str


GEMINI_MODEL_CATALOG: List[ModelSpec] = [
    ModelSpec(
        model_id="gemini-3.8-flash",
        label="gemini-3.8-flash (CP值主力 | $0.75 / $3.75)",
        input_per_1m=0.75,
        output_per_1m=3.75,
        recommended_reasoning="low",
        note="速度與文筆兼具，日常主力與 Pass 1 首選",
    ),
    ModelSpec(
        model_id="gemini-4-hydrogen",
        label="gemini-4-hydrogen (R18潤色首選 | $1.50 / $7.50)",
        input_per_1m=1.50,
        output_per_1m=7.50,
        recommended_reasoning="low",
        note="文筆極細膩，Pass 2 色氣潤色首選",
    ),
    ModelSpec(
        model_id="gemini-3.1-flash-lite",
        label="gemini-3.1-flash-lite (極致省錢 | $0.25 / $1.50)",
        input_per_1m=0.25,
        output_per_1m=1.50,
        recommended_reasoning="none",
        note="超大字數 Pass 1 粗翻或純介面翻譯最省錢",
    ),
    ModelSpec(
        model_id="gemini-3.5-flash-lite",
        label="gemini-3.5-flash-lite (經濟平衡 | $0.30 / $2.50)",
        input_per_1m=0.30,
        output_per_1m=2.50,
        recommended_reasoning="none",
        note="預算有限時的經濟型單階段翻譯",
    ),
    ModelSpec(
        model_id="gemini-4-neon",
        label="gemini-4-neon (旗艦頂級文筆 | $3.00 / $15.00)",
        input_per_1m=3.00,
        output_per_1m=15.00,
        recommended_reasoning="low",
        note="預算充裕時追求極致小說級描寫",
    ),
]

MODEL_MAP: Dict[str, ModelSpec] = {m.model_id: m for m in GEMINI_MODEL_CATALOG}

THINKING_MULTIPLIER = {
    "default": 1.2,
    "none": 1.0,
    "minimal": 1.05,
    "low": 1.15,
    "medium": 1.45,
    "high": 2.0,
}


def get_model_spec(model_id: str) -> ModelSpec:
    return MODEL_MAP.get(
        model_id,
        ModelSpec(
            model_id=model_id,
            label=model_id,
            input_per_1m=1.0,
            output_per_1m=5.0,
            recommended_reasoning="low",
            note="自訂模型 (以預設費率估算)",
        ),
    )


def estimate_cost_and_time(
    entries: List[TextEntry],
    cache: TranslationCache,
    config: TranslatorConfig,
) -> Dict[str, object]:
    """Estimate remaining uncached tokens, USD/TWD cost, and wall-clock time."""
    from prompts import STATIC_UI_DICT

    uncached: List[TextEntry] = []
    for e in entries:
        if cache.get(e.text, config.target_lang) is None and e.text not in STATIC_UI_DICT:
            uncached.append(e)

    total_entries = len(entries)
    pending_count = len(uncached)
    cached_count = total_entries - pending_count

    if pending_count == 0:
        return {
            "total_entries": total_entries,
            "cached_count": cached_count,
            "pending_count": 0,
            "est_input_tokens": 0,
            "est_output_tokens": 0,
            "est_usd": 0.0,
            "est_twd": 0.0,
            "est_seconds": 0,
            "recommended_reasoning": get_model_spec(config.model).recommended_reasoning,
        }

    bsize = max(1, config.batch_size)
    num_batches = (pending_count + bsize - 1) // bsize

    # Rough CJK/JP token estimation: ~1.4 tokens per char + ~550 tokens system prompt per batch
    total_chars = sum(len(e.text) for e in uncached)
    est_text_tokens = int(total_chars * 1.4)
    est_input_tokens = est_text_tokens + num_batches * 550

    think_mult = THINKING_MULTIPLIER.get(config.reasoning_effort, 1.2)
    est_output_tokens = int(total_chars * 1.6 * think_mult)

    spec1 = get_model_spec(config.model)
    cost_usd = (
        (est_input_tokens / 1_000_000) * spec1.input_per_1m
        + (est_output_tokens / 1_000_000) * spec1.output_per_1m
    )

    # Rough latency: ~4.5s per batch per worker (higher if medium/high thinking)
    latency_per_batch = 4.5 * (1.5 if config.reasoning_effort in ("medium", "high") else 1.0)
    waves = (num_batches + max(1, config.concurrency) - 1) // max(1, config.concurrency)
    est_seconds = int(waves * latency_per_batch)

    if config.two_pass:
        story_entries = [e for e in uncached if e.category in ("dialogue", "r18")]
        if story_entries:
            story_chars = sum(len(e.text) for e in story_entries)
            p2_batches = (len(story_entries) + bsize - 1) // bsize
            p2_in = int(story_chars * 1.5) + p2_batches * 380
            p2_out = int(story_chars * 1.7 * THINKING_MULTIPLIER.get(config.polish_reasoning_effort, 1.15))
            spec2 = get_model_spec(config.polish_model)
            cost_usd += (
                (p2_in / 1_000_000) * spec2.input_per_1m
                + (p2_out / 1_000_000) * spec2.output_per_1m
            )
            est_input_tokens += p2_in
            est_output_tokens += p2_out
            p2_waves = (p2_batches + max(1, config.concurrency) - 1) // max(1, config.concurrency)
            est_seconds += int(p2_waves * 5.0)

    return {
        "total_entries": total_entries,
        "cached_count": cached_count,
        "pending_count": pending_count,
        "est_input_tokens": est_input_tokens,
        "est_output_tokens": est_output_tokens,
        "est_usd": round(cost_usd, 4),
        "est_twd": round(cost_usd * 32.0, 1),
        "est_seconds": max(1, est_seconds),
        "recommended_reasoning": spec1.recommended_reasoning,
    }
