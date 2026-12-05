"""Settings from .env."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")


def _get(name: str, default: str = "") -> str:
    return (os.getenv(name) or default).strip()


@dataclass(frozen=True)
class Settings:
    shopify_store: str
    shopify_client_id: str
    shopify_client_secret: str
    shopify_api_version: str
    provider: str
    gemini_api_key: str
    openai_api_key: str
    gemini_model: str
    openai_model: str
    store_name: str
    support_contact: str
    handoff_webhook_url: str


def load_settings() -> Settings:
    return Settings(
        shopify_store=_get("SHOPIFY_STORE"),
        shopify_client_id=_get("SHOPIFY_CLIENT_ID"),
        shopify_client_secret=_get("SHOPIFY_CLIENT_SECRET"),
        shopify_api_version=_get("SHOPIFY_API_VERSION", "2026-10"),
        provider=_get("LLM_PROVIDER", "gemini").lower(),
        gemini_api_key=_get("GEMINI_API_KEY"),
        openai_api_key=_get("OPENAI_API_KEY"),
        gemini_model=_get("GEMINI_MODEL", "gemini-3.5-flash-lite"),
        openai_model=_get("OPENAI_MODEL", "gpt-4o-mini"),
        store_name=_get("STORE_NAME", "our store"),
        support_contact=_get("SUPPORT_CONTACT"),
        handoff_webhook_url=_get("HANDOFF_WEBHOOK_URL"),
    )
