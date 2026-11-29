from __future__ import annotations

import os
import types
import unittest
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

os.environ.setdefault("JWT_SECRET_KEY", "test-only-secret-key-that-is-long-enough")

from app.routers import insights as routes
from app.services.insights import MarketInsightEngine, ProviderConfig


settings_stub = types.SimpleNamespace(
    ai_provider_order="groq,gemini,openrouter,deepseek",
    groq_api_base_url="https://api.groq.test/openai/v1",
    groq_model="openai/gpt-oss-120b",
    groq_api_key=None,
    gemini_api_base_url="https://generativelanguage.googleapis.com/v1beta/openai",
    gemini_model="gemini-3.6-flash",
    gemini_api_key=None,
    insight_api_base_url="https://secondary.test",
    insight_model="secondary-model",
    insight_api_key=None,
    deepseek_api_base_url="https://api.deepseek.com",
    deepseek_model="deepseek-v4-flash",
    deepseek_api_key=None,
    openrouter_api_base_url="https://openrouter.ai/api/v1",
    openrouter_model="openrouter/free",
    openrouter_api_key=None,
    ai_allow_openrouter_free=False,
    ai_request_timeout_seconds=25,
    ai_max_retries=0,
    ai_max_tokens=600,
    ai_global_daily_request_limit=500,
    ai_user_daily_request_limit=20,
    ai_deduplication_window_seconds=15,
)


def response(status_code: int, payload: dict | None = None) -> httpx.Response:
    return httpx.Response(
        status_code,
        json=payload or {},
        request=httpx.Request("POST", "https://provider.test/chat/completions"),
    )


class _ClientContext:
    def __init__(self, post: AsyncMock) -> None:
        self.post = post

    async def __aenter__(self) -> "_ClientContext":
        return self

    async def __aexit__(self, *_args: object) -> None:
        return None


class InsightFallbackTests(unittest.IsolatedAsyncioTestCase):
    async def complete(self, post: AsyncMock) -> str:
        providers = [
            ProviderConfig("https://primary.test", "primary-model", "primary-key"),
            ProviderConfig("https://secondary.test", "secondary-model", "secondary-key"),
        ]
        with patch("app.services.insights.settings", settings_stub), patch(
            "app.services.insights.httpx.AsyncClient", return_value=_ClientContext(post)
        ):
            return await MarketInsightEngine()._complete(
                [{"role": "user", "content": "test"}],
                temperature=0.4,
                providers=providers,
            )

    async def test_timeout_uses_secondary_provider(self) -> None:
        post = AsyncMock(
            side_effect=[
                httpx.TimeoutException("slow provider"),
                response(200, {"choices": [{"message": {"content": "fallback result"}}]}),
            ]
        )

        result = await self.complete(post)

        self.assertEqual(result, "fallback result")
        self.assertEqual(post.await_count, 2)
        self.assertEqual(post.await_args_list[1].kwargs["json"]["model"], "secondary-model")
        self.assertEqual(post.await_args_list[1].kwargs["json"]["max_tokens"], 600)

    async def test_http_error_uses_secondary_provider(self) -> None:
        post = AsyncMock(
            side_effect=[
                response(503),
                response(200, {"choices": [{"message": {"content": "secondary result"}}]}),
            ]
        )

        result = await self.complete(post)

        self.assertEqual(result, "secondary result")
        self.assertEqual(post.await_count, 2)

    async def test_transport_error_uses_secondary_provider(self) -> None:
        post = AsyncMock(
            side_effect=[
                httpx.TransportError("connection lost"),
                response(200, {"choices": [{"message": {"content": "safe result"}}]}),
            ]
        )

        result = await self.complete(post)

        self.assertEqual(result, "safe result")
        self.assertEqual(post.await_count, 2)

    async def test_invalid_payload_uses_secondary_provider(self) -> None:
        post = AsyncMock(
            side_effect=[
                response(200, {"bad": "shape"}),
                response(200, {"choices": [{"message": {"content": "safe result"}}]}),
            ]
        )

        result = await self.complete(post)

        self.assertEqual(result, "safe result")

    def test_quota_uses_real_user_and_shared_buckets(self) -> None:
        allowed = types.SimpleNamespace(blocked=False)
        with patch("app.services.insights.rate_limit_hit", return_value=allowed) as hit:
            MarketInsightEngine()._check_quota(
                "user-42", [{"role": "user", "content": "gold"}]
            )

        identities = [call.args[1] for call in hit.call_args_list]
        self.assertTrue(any(identity.startswith("user-42:") for identity in identities))
        self.assertIn("user-42", identities)
        self.assertIn("all-users", identities)

    def test_default_provider_order_uses_groq_first(self) -> None:
        with patch("app.services.insights.settings", settings_stub):
            settings_stub.groq_api_key = "groq-key"
            settings_stub.gemini_api_key = "gemini-key"
            engine = MarketInsightEngine()
            settings_stub.groq_api_key = None
            settings_stub.gemini_api_key = None

        self.assertEqual(engine.providers[0].name, "groq")
        self.assertEqual(engine.providers[0].model, "openai/gpt-oss-120b")

    def test_openrouter_free_skipped_without_opt_in(self) -> None:
        with patch("app.services.insights.settings", settings_stub):
            settings_stub.openrouter_api_key = "router-key"
            engine = MarketInsightEngine()
            settings_stub.openrouter_api_key = None

        self.assertNotIn("openrouter", [provider.name for provider in engine.providers])


class AnalyzeChartRouteTests(unittest.TestCase):
    def setUp(self) -> None:
        app = FastAPI()
        app.include_router(routes.router)
        app.dependency_overrides[routes.get_current_user] = lambda: types.SimpleNamespace(id=7)
        self.client = TestClient(app)
        self.addCleanup(self.client.close)
        self.prices = self.enterContext(patch.object(routes.legacy_pricing_adapter, "get_prices",
                                                   new_callable=AsyncMock))
        self.history = self.enterContext(patch.object(routes.legacy_pricing_adapter, "get_history",
                                                    new_callable=AsyncMock))
        self.remote = self.enterContext(patch.object(routes.insight_engine, "analyze_chart",
                                                   new_callable=AsyncMock))
        self.enterContext(patch.object(routes, "_enforce_rate_limit"))
        self.enterContext(patch.object(routes.rights, "enforced", return_value=True))
        self.enterContext(patch.object(routes.rights, "revision", return_value="allowed-current"))
        self.prices.return_value = {
            "rights_revision": "allowed-current",
            "assets": [
                {"asset": asset, "price_toman": 50000, "toman_status": "live",
                 "price_usd": None, "usd_status": "unavailable", "trend": "neutral"}
                for asset in ("gold", "silver", "btc", "usdt")
            ],
        }
        self.history.return_value = {"rights_revision": "allowed-current", "status": "partial",
                                     "points": [{"value_toman": 40000}, {"value_toman": 50000}]}

    def test_allowed_toman_only_assets_return_local_analysis_without_external_processing(self):
        for asset in ("gold", "silver", "btc", "usdt"):
            with self.subTest(asset=asset):
                reply = self.client.post("/api/insights/analyze", json={"asset": asset, "language": "en"})
                self.assertEqual(reply.status_code, 200)
                self.assertEqual(reply.json()["mode"], "local")
                self.assertIn("+25.00%", reply.json()["analysis"])
                self.assertNotIn("USD", reply.json()["analysis"])
                self.history.assert_awaited_with(asset, "30d")
        self.remote.assert_not_awaited()

    def test_requested_usd_uses_reference_while_preserving_source_and_tether_precision(self):
        references = {
            "rights_revision": "allowed-current",
            "attributions": [{"label": "Nerkhsanj", "url": "https://nerkh.jahankhahan.shop/developers"}],
            "references": [
                {"instrument_id": reference_id,
                 "current": {"status": "delayed_reference", "price": price,
                             "source_date": "1405/09/08", "source_time": "14:37"},
                 "history": [{"price": price / 1.25, "source_date": "1405/09/02"},
                             {"price": price, "source_date": "1405/09/06"}]}
                for reference_id, price in [("BTC_USD_IRAN_REFERENCE", 81_000), ("USDT_USD_IRAN_REFERENCE", 0.9987)]
            ],
        }
        with patch.object(routes.iranian_reference_service, "get", return_value=references) as get:
            for asset, amount in [("btc", "81,000"), ("usdt", "0.9987")]:
                reply = self.client.post("/api/insights/analyze", json={"asset": asset, "language": "en", "prefer_usd": True})
                self.assertEqual(reply.status_code, 200)
                data = reply.json()
                self.assertEqual(data["price_basis"], "iran_usd_reference")
                self.assertEqual(data["attributions"], references["attributions"])
                self.assertIn(f"Delayed reference · {amount} USD", data["analysis"])
                self.assertIn("14:37 (Tehran)", data["analysis"])
                self.assertIn("+25.00%", data["analysis"])
            get.assert_awaited_with("30d")
            references["references"][1]["current"].update(status="unavailable_reference", price=None)
            reply = self.client.post("/api/insights/analyze", json={"asset": "usdt", "language": "en", "prefer_usd": True})
            self.assertIn("Last archived reference value · 0.9987 USD", reply.json()["analysis"])
            references["rights_revision"] = "withdrawn"
            self.assertEqual(self.client.post("/api/insights/analyze", json={"asset": "btc", "prefer_usd": True}).status_code, 409)
        self.history.assert_not_awaited()
        self.remote.assert_not_awaited()

    def test_operational_usd_takes_precedence_without_querying_reference(self):
        self.prices.return_value["assets"][2].update(usd_status="live", price_usd=79000)
        with patch.object(routes.iranian_reference_service, "get") as get:
            reply = self.client.post("/api/insights/analyze", json={"asset": "btc", "language": "en", "prefer_usd": True})
            self.assertEqual(reply.status_code, 200)
            self.assertIn("79,000 USD", reply.json()["analysis"])
            self.assertNotIn("price_basis", reply.json())
            get.assert_not_awaited()

    def test_mismatched_history_permission_returns_conflict(self):
        self.history.return_value["rights_revision"] = "withdrawn"
        reply = self.client.post("/api/insights/analyze", json={"asset": "gold"})
        self.assertEqual(reply.status_code, 409)
        self.remote.assert_not_awaited()

    def test_missing_history_still_explains_the_current_price(self):
        self.history.side_effect = TimeoutError()
        reply = self.client.post("/api/insights/analyze", json={"asset": "gold", "language": "fa"})
        self.assertEqual(reply.status_code, 200)
        self.assertIn("تومان", reply.json()["analysis"])
        self.assertIn("دادهٔ کافی", reply.json()["analysis"])
        self.remote.assert_not_awaited()

    def test_expired_quote_uses_history_and_labels_it_as_archived(self):
        self.prices.return_value["assets"][0].update(toman_status="expired", price_toman=99999)
        reply = self.client.post("/api/insights/analyze", json={"asset": "gold", "language": "en"})
        self.assertEqual(reply.status_code, 200)
        self.assertIn("Last archived value in the 30-day window", reply.json()["analysis"])
        self.assertNotIn("99,999", reply.json()["analysis"])
        self.remote.assert_not_awaited()

    def test_no_current_or_historical_data_still_returns_conflict(self):
        self.prices.return_value["assets"][0]["toman_status"] = "expired"
        self.history.return_value["points"] = []
        reply = self.client.post("/api/insights/analyze", json={"asset": "gold"})
        self.assertEqual(reply.status_code, 409)
        self.remote.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
