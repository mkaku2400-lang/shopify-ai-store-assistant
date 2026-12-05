"""Live store lookups: products and order status, straight from the Shopify Admin API.

Order lookups need both the order number and the email on the order. If they don't match,
nothing about the order is returned, so one customer can never see another's order.
"""

from __future__ import annotations

import re

from .shopify import Shopify

PRODUCT_SEARCH = """
query($q: String!) {
  products(first: 25, query: $q) { nodes {
    title handle productType tags description
    priceRangeV2 { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }
    variants(first: 10) { nodes { title price inventoryQuantity availableForSale } }
  } }
}
"""

ORDER_BY_NAME = """
query($q: String!) {
  orders(first: 1, query: $q) { nodes {
    name email createdAt cancelledAt cancelReason
    displayFinancialStatus displayFulfillmentStatus
    totalPriceSet { shopMoney { amount currencyCode } }
    shippingAddress { city provinceCode }
    lineItems(first: 10) { nodes { title quantity } }
    fulfillments { createdAt displayStatus trackingInfo { company number url } }
  } }
}
"""


def _clean_terms(text: str) -> str:
    words = re.findall(r"[A-Za-z0-9]+", text)
    return " ".join(words[:6])


def search_products(shop: Shopify, text: str) -> list[dict]:
    terms = _clean_terms(text)
    if not terms:
        return []
    words = [w.lower() for w in terms.split()]
    queries = [f"status:active AND ({' OR '.join(f'title:*{w}*' for w in words)})", "status:active"]
    for q in queries:
        nodes = shop.graphql(PRODUCT_SEARCH, {"q": q})["products"]["nodes"]
        if nodes:
            break

    # Shopify returns OR matches in its own order; put the products that match the most words first.
    def score(p: dict) -> int:
        title = p["title"].lower()
        rest = f"{p['productType']} {' '.join(p['tags'])}".lower()
        return sum(3 if w in title else 1 if w in rest else 0 for w in words)

    nodes = sorted(nodes, key=score, reverse=True)[:5]
    results = []
    for p in nodes:
        variants = [
            {
                "option": v["title"],
                "price": v["price"],
                # availableForSale already accounts for untracked inventory and "continue selling" settings.
                "in_stock": bool(v["availableForSale"]),
                "quantity": v["inventoryQuantity"],
            }
            for v in p["variants"]["nodes"]
        ]
        results.append(
            {
                "title": p["title"],
                "type": p["productType"],
                "description": (p["description"] or "")[:300],
                "currency": p["priceRangeV2"]["minVariantPrice"]["currencyCode"],
                "variants": variants,
            }
        )
    return results


def normalise_order_number(text: str) -> str:
    digits = re.sub(r"\D", "", text or "")
    return f"#{digits}" if digits else ""


def lookup_order(shop: Shopify, order_number: str, email: str) -> dict:
    """Return {'found': bool, 'reason': str, 'order': {...}} for the assistant to explain."""
    name = normalise_order_number(order_number)
    email = (email or "").strip().lower()
    if not name or "@" not in email:
        return {"found": False, "reason": "need_order_number_and_email"}
    nodes = shop.graphql(ORDER_BY_NAME, {"q": f"name:{name}"})["orders"]["nodes"]
    if not nodes or (nodes[0]["email"] or "").lower() != email:
        # Same answer whether the order is missing or the email is wrong: never confirm an order exists.
        return {"found": False, "reason": "no_match"}
    o = nodes[0]
    tracking = [
        {"carrier": t["company"], "number": t["number"], "url": t["url"], "status": f["displayStatus"], "shipped_at": f["createdAt"][:10]}
        for f in o["fulfillments"]
        for t in f["trackingInfo"]
    ]
    if o["cancelledAt"]:
        status = "cancelled"
    elif tracking:
        status = "shipped"
    else:
        status = "processing"
    return {
        "found": True,
        "order": {
            "number": o["name"],
            "placed_on": o["createdAt"][:10],
            "status": status,
            "payment": o["displayFinancialStatus"],
            "items": [f"{li['quantity']} x {li['title']}" for li in o["lineItems"]["nodes"]],
            "total": f"{o['totalPriceSet']['shopMoney']['amount']} {o['totalPriceSet']['shopMoney']['currencyCode']}",
            "ship_to": f"{(o['shippingAddress'] or {}).get('city', '')}, {(o['shippingAddress'] or {}).get('provinceCode', '')}",
            "tracking": tracking,
            "cancelled_reason": (o["cancelReason"] or "").lower() if o["cancelledAt"] else "",
        },
    }
