"""Fill the dev store with fictional customers and orders for testing.

Creates orders in different states so the assistant has something real to look up:
shipped with tracking, still processing, and cancelled. Safe to run once; it skips
customers that already have an order.

Usage:  python scripts/seed_store.py
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from assistant.config import load_settings  # noqa: E402
from assistant.shopify import Shopify  # noqa: E402

# All people, emails and addresses are fictional (example.com is reserved for examples).
CUSTOMERS = [
    {"first": "Emma", "last": "Carter", "email": "emma.carter@example.com", "city": "Denver", "zip": "80202", "province": "CO",
     "items": [("Snowboard", 1)], "state": "shipped", "carrier": "UPS", "tracking": "1Z999AA10123456784"},
    {"first": "Liam", "last": "Brooks", "email": "liam.brooks@example.com", "city": "Portland", "zip": "97205", "province": "OR",
     "items": [("Snowboard", 1)], "state": "processing"},
    {"first": "Olivia", "last": "Hayes", "email": "olivia.hayes@example.com", "city": "Salt Lake City", "zip": "84101", "province": "UT",
     "items": [("Snowboard", 2)], "state": "shipped", "carrier": "USPS", "tracking": "9400111899223197428490"},
    {"first": "Noah", "last": "Bennett", "email": "noah.bennett@example.com", "city": "Boise", "zip": "83702", "province": "ID",
     "items": [("Snowboard", 1)], "state": "processing"},
    {"first": "Ava", "last": "Morgan", "email": "ava.morgan@example.com", "city": "Seattle", "zip": "98101", "province": "WA",
     "items": [("Snowboard", 1)], "state": "cancelled"},
    {"first": "Mason", "last": "Reed", "email": "mason.reed@example.com", "city": "Bozeman", "zip": "59715", "province": "MT",
     "items": [("Snowboard", 1)], "state": "shipped", "carrier": "FedEx", "tracking": "771234567890"},
    {"first": "Sophia", "last": "Turner", "email": "sophia.turner@example.com", "city": "Toronto", "zip": "M5V 2T6", "province": "ON",
     "country": "CA", "items": [("Snowboard", 1)], "state": "processing"},
]

TRACKING_URLS = {
    "UPS": "https://www.ups.com/track?tracknum={n}",
    "USPS": "https://tools.usps.com/go/TrackConfirmAction?tLabels={n}",
    "FedEx": "https://www.fedex.com/fedextrack/?trknbr={n}",
}

PRODUCTS_Q = """
{ products(first: 50, query: "status:active") { nodes { title variants(first: 5) { nodes { id title inventoryQuantity price } } } } }
"""

ORDER_CREATE = """
mutation($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
  orderCreate(order: $order, options: $options) {
    order { id name }
    userErrors { field message }
  }
}
"""

FULFILLMENT_ORDERS = """
query($id: ID!) { order(id: $id) { fulfillmentOrders(first: 5) { nodes { id status } } } }
"""

FULFILL = """
mutation($f: FulfillmentInput!) {
  fulfillmentCreate(fulfillment: $f) { fulfillment { id status } userErrors { field message } }
}
"""

CANCEL = """
mutation($id: ID!) {
  orderCancel(orderId: $id, reason: CUSTOMER, refund: true, restock: true, notifyCustomer: false) {
    job { id } orderCancelUserErrors { field message }
  }
}
"""

EXISTING = """
query($q: String!) { orders(first: 1, query: $q) { nodes { name } } }
"""


def main() -> None:
    shop = Shopify(load_settings())
    products = shop.graphql(PRODUCTS_Q)["products"]["nodes"]
    variants = [
        (p["title"], v)
        for p in products
        for v in p["variants"]["nodes"]
        if (v.get("inventoryQuantity") or 0) > 5 and float(v["price"]) > 0
    ]
    if not variants:
        raise SystemExit("No in-stock products found.")
    print(f"{len(variants)} in-stock variants available")

    for i, c in enumerate(CUSTOMERS):
        if shop.graphql(EXISTING, {"q": f"email:{c['email']}"})["orders"]["nodes"]:
            print(f"skip {c['email']} (already has an order)")
            continue
        title, variant = variants[i % len(variants)]
        qty = c["items"][0][1]
        address = {
            "firstName": c["first"], "lastName": c["last"], "address1": f"{100 + i * 7} Main Street",
            "city": c["city"], "provinceCode": c["province"], "countryCode": c.get("country", "US"), "zip": c["zip"],
        }
        order_input = {
            "email": c["email"],
            "financialStatus": "PAID",
            "lineItems": [{"variantId": variant["id"], "quantity": qty}],
            "shippingAddress": address,
            "billingAddress": address,
            "customer": {"toUpsert": {"email": c["email"], "firstName": c["first"], "lastName": c["last"]}},
        }
        result = shop.graphql(ORDER_CREATE, {"order": order_input, "options": {"sendReceipt": False, "sendFulfillmentReceipt": False}})
        errors = result["orderCreate"]["userErrors"]
        if errors:
            print(f"order for {c['email']} failed: {errors}")
            continue
        order = result["orderCreate"]["order"]
        print(f"{order['name']}  {c['first']} {c['last']}  {qty} x {title} ({variant['title']})  -> {c['state']}")

        if c["state"] == "shipped":
            fos = shop.graphql(FULFILLMENT_ORDERS, {"id": order["id"]})["order"]["fulfillmentOrders"]["nodes"]
            open_fos = [fo for fo in fos if fo["status"] in ("OPEN", "IN_PROGRESS")]
            fulfillment = {
                "lineItemsByFulfillmentOrder": [{"fulfillmentOrderId": fo["id"]} for fo in open_fos],
                "trackingInfo": {
                    "company": c["carrier"],
                    "number": c["tracking"],
                    "url": TRACKING_URLS[c["carrier"]].format(n=c["tracking"]),
                },
                "notifyCustomer": False,
            }
            f = shop.graphql(FULFILL, {"f": fulfillment})["fulfillmentCreate"]
            print(f"   fulfilled: {f['userErrors'] or f['fulfillment']['status']}")
        elif c["state"] == "cancelled":
            r = shop.graphql(CANCEL, {"id": order["id"]})["orderCancel"]
            print(f"   cancelled: {r['orderCancelUserErrors'] or 'ok'}")


if __name__ == "__main__":
    main()
