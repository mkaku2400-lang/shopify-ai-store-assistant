"""Print every order in the store with its status and tracking (for checking the seed data).

Usage:  python scripts/list_orders.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from assistant.config import load_settings  # noqa: E402
from assistant.shopify import Shopify  # noqa: E402

Q = """
{ orders(first: 50, sortKey: CREATED_AT) { nodes {
    name email displayFinancialStatus displayFulfillmentStatus cancelledAt
    fulfillments { trackingInfo { company number } }
} } }
"""

if __name__ == "__main__":
    shop = Shopify(load_settings())
    for o in shop.graphql(Q)["orders"]["nodes"]:
        tracking = ", ".join(f"{t['company']} {t['number']}" for f in o["fulfillments"] for t in f["trackingInfo"])
        status = "CANCELLED" if o["cancelledAt"] else o["displayFulfillmentStatus"]
        print(f"{o['name']}  {o['email']:<28} {o['displayFinancialStatus']:<10} {status:<12} {tracking}")
