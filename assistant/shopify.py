"""Small Shopify Admin GraphQL client.

Uses the client credentials grant: an app from your own Shopify organization, installed on
your own store, trades its client ID and secret for an Admin API token that lasts 24 hours.
The token is cached in memory and refreshed a few minutes before it expires.
"""

from __future__ import annotations

import time

import httpx

from .config import Settings


class ShopifyError(Exception):
    """A Shopify API failure, with a message safe to log."""


class Shopify:
    def __init__(self, settings: Settings):
        self.settings = settings
        self._token = ""
        self._expires_at = 0.0
        self._http = httpx.Client(timeout=30)

    def _access_token(self) -> str:
        if self._token and time.time() < self._expires_at - 300:
            return self._token
        response = self._http.post(
            f"https://{self.settings.shopify_store}/admin/oauth/access_token",
            data={
                "grant_type": "client_credentials",
                "client_id": self.settings.shopify_client_id,
                "client_secret": self.settings.shopify_client_secret,
            },
        )
        if response.status_code != 200:
            raise ShopifyError(f"Could not get a Shopify token (HTTP {response.status_code}).")
        data = response.json()
        self._token = data["access_token"]
        self._expires_at = time.time() + int(data.get("expires_in", 86400))
        return self._token

    def graphql(self, query: str, variables: dict | None = None) -> dict:
        url = f"https://{self.settings.shopify_store}/admin/api/{self.settings.shopify_api_version}/graphql.json"
        for attempt in range(3):
            response = self._http.post(
                url,
                json={"query": query, "variables": variables or {}},
                headers={"X-Shopify-Access-Token": self._access_token()},
            )
            if response.status_code == 429 and attempt < 2:
                time.sleep(2 * (attempt + 1))
                continue
            if response.status_code != 200:
                raise ShopifyError(f"Shopify returned HTTP {response.status_code}.")
            body = response.json()
            if body.get("errors"):
                message = body["errors"][0].get("message", "unknown error")
                if "Throttled" in message and attempt < 2:
                    time.sleep(2 * (attempt + 1))
                    continue
                raise ShopifyError(f"Shopify GraphQL error: {message}")
            return body["data"]
        raise ShopifyError("Shopify kept throttling the request.")
