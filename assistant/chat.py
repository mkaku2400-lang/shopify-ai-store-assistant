"""One customer turn: plan with the AI, run the real store lookups, answer, log any handoff."""

from __future__ import annotations

import json
import logging
import time
import uuid
from dataclasses import dataclass, field

import httpx

from . import brain, store
from .config import ROOT, Settings
from .shopify import Shopify, ShopifyError

log = logging.getLogger("assistant")
HANDOFF_LOG = ROOT / "data" / "handoffs.jsonl"
FALLBACK = "Sorry, I'm having trouble right now. Please try again in a minute, or email {contact} and the team will help."


@dataclass
class Session:
    id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])
    history: list[dict] = field(default_factory=list)
    handed_off: bool = False


def gather_facts(shop: Shopify, plan: brain.Plan, message: str) -> dict:
    facts: dict = {"intent": plan.intent}
    if plan.intent == "product":
        facts["products"] = store.search_products(shop, plan.product_query or message)
    if plan.intent in ("order_status", "human") and (plan.order_number or plan.email or plan.intent == "order_status"):
        facts["order_lookup"] = store.lookup_order(shop, plan.order_number, plan.email)
    if plan.intent == "human":
        # An order named with an email that does not match it means the details are mixed up: ask again.
        email_matches_order = (facts.get("order_lookup") or {}).get("reason") != "no_match"
        facts["handoff"] = {
            "reason": plan.handoff_reason,
            "customer_name": plan.customer_name,
            "customer_email": plan.email,
            "have_contact_details": bool(plan.customer_name and "@" in plan.email and email_matches_order),
        }
        if not email_matches_order:
            facts["handoff"]["note"] = "The email does not match that order. Ask for the name and the email used on the order."
    return facts


def record_handoff(settings: Settings, session: Session, plan: brain.Plan, answer: brain.Answer, facts: dict) -> dict:
    lookup = facts.get("order_lookup") or {}
    ticket = {
        "time": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "session": session.id,
        "customer_name": plan.customer_name,
        "customer_email": plan.email,
        "order": (lookup.get("order") or {}).get("number", ""),
        "reason": plan.handoff_reason,
        "summary": answer.summary_for_team,
        "transcript": session.history[-MAX_TICKET_TURNS:],
    }
    HANDOFF_LOG.parent.mkdir(exist_ok=True)
    with HANDOFF_LOG.open("a", encoding="utf-8") as f:
        f.write(json.dumps(ticket, ensure_ascii=False) + "\n")
    if settings.handoff_webhook_url:
        try:
            httpx.post(settings.handoff_webhook_url, json=ticket, timeout=10).raise_for_status()
        except httpx.HTTPError as exc:
            log.warning("Handoff webhook failed: %s", type(exc).__name__)
    return ticket


MAX_TICKET_TURNS = 12


def handle_turn(settings: Settings, shop: Shopify, session: Session, message: str) -> dict:
    message = message.strip()[:1000]
    try:
        plan = brain.plan_turn(settings, session.history, message)
        facts = gather_facts(shop, plan, message)
        answer = brain.answer_turn(settings, session.history, message, facts)
    except (brain.LLMError, ShopifyError) as exc:
        log.error("Turn failed: %s", exc)
        return {"reply": FALLBACK.format(contact=settings.support_contact or "our support team"), "handoff": False, "error": True}

    session.history += [{"role": "user", "content": message}, {"role": "assistant", "content": answer.reply}]
    ticket = None
    # Only open a ticket once the team can reach the customer, whatever the model said.
    can_contact = "@" in plan.email and (facts.get("order_lookup") or {}).get("reason") != "no_match"
    if answer.handoff and can_contact and not session.handed_off:
        session.handed_off = True
        ticket = record_handoff(settings, session, plan, answer, facts)
    log.info("session=%s intent=%s handoff=%s", session.id, plan.intent, bool(ticket))
    return {"reply": answer.reply, "handoff": bool(ticket), "intent": plan.intent}
