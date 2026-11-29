from __future__ import annotations

import asyncio
import logging
import secrets
import time
from collections.abc import Mapping
from datetime import timedelta
from decimal import Decimal
from typing import Any, Iterable

import httpx

from ..observability import (
    observe_canonical,
    pricing_refresh_timestamp_seconds,
    pricing_observed_timestamp_seconds,
    pricing_expires_timestamp_seconds,
    pricing_snapshot_read_failures_total,
    pricing_refresh_duration_seconds,
    pricing_refresh_total,
    set_canonical_status,
)

logger = logging.getLogger(__name__)
_WORKER_PARSER_VERSION = "worker-relay/1.0.0"
_WORKER_MAXIMUM_SOURCE_AGE_SECONDS = 600
_WORKER_LIVE_TTL_SECONDS = 360

from .anomaly import AnomalyAssessment, DynamicAnomalyDetector, anomaly_detector
from .backfill import PricingBackfillQueue, backfill_queue
from .budgets import RedisRequestBudget, pricing_budget
from .cache import PricingRedisStore, PricingRedisUnavailable, pricing_redis
from .canonical import CanonicalPricePolicy, canonical_policy
from .derived import DerivedPriceEngine, DerivedPriceUnavailable, derived_price_engine
from .freshness import FreshnessStatus
from .history import TIMEFRAMES, HistoryResult, InternalPriceHistory, internal_history
from .instruments import INSTRUMENTS, get_instrument
from .locks import DistributedPricingLocks, pricing_locks
from .models import (
    CanonicalQuote,
    CanonicalStatus,
    InstrumentDefinition,
    Currency,
    PersistenceStatus,
    ProviderQuote,
    ProviderRole,
    RequestPurpose,
    ValidationStatus,
    WeightUnit,
    ensure_utc,
    parse_datetime,
    utc_now,
)
from .persistence import PricingPersistence, pricing_persistence
from .operational import OperationalPricingSettings, operational_pricing_settings
from .providers import ProviderQuoteCollector, QuoteFetchOutcome, provider_collector
from .registry import PROVIDERS_BY_INSTRUMENT, ProviderDefinition
from .source_policy import SourceEligibilityPolicy, source_eligibility_policy
from .quote_visibility import allowed_current_quote
from . import rights
from .telegram import StoredTelegramQuoteRepository, stored_telegram_quotes


class PricingRefreshSuspended(RuntimeError):
    pass


class InstrumentPricingService:
    def __init__(
        self,
        *,
        store: PricingRedisStore = pricing_redis,
        locks: DistributedPricingLocks = pricing_locks,
        budgets: RedisRequestBudget = pricing_budget,
        collector: ProviderQuoteCollector = provider_collector,
        detector: DynamicAnomalyDetector = anomaly_detector,
        policy: CanonicalPricePolicy = canonical_policy,
        derived: DerivedPriceEngine = derived_price_engine,
        history: InternalPriceHistory = internal_history,
        persistence: PricingPersistence = pricing_persistence,
        backfill: PricingBackfillQueue = backfill_queue,
        operational: OperationalPricingSettings = operational_pricing_settings,
        telegram_quotes: StoredTelegramQuoteRepository = stored_telegram_quotes,
        source_policy: SourceEligibilityPolicy = source_eligibility_policy,
    ) -> None:
        self.store = store
        self.locks = locks
        self.budgets = budgets
        self.collector = collector
        self.detector = detector
        self.policy = policy
        self.derived = derived
        self.history = history
        self.persistence = persistence
        self.backfill = backfill
        self.operational = operational
        self.telegram_quotes = telegram_quotes
        self.source_policy = source_policy
        self._refresh_tasks: dict[str, asyncio.Task[str]] = {}
        self._event_stream_trimmed = False

    async def initialize(self) -> None:
        await self.persistence.sync_provider_catalog()
        snapshots = await self.get_all_canonical()
        for instrument_id in INSTRUMENTS:
            quote = snapshots.get(instrument_id)
            if quote is not None:
                observe_canonical(quote)
            else:
                pricing_observed_timestamp_seconds.labels(instrument_id=instrument_id).set(0)
                pricing_expires_timestamp_seconds.labels(instrument_id=instrument_id).set(0)
                set_canonical_status(instrument_id, "unavailable")

    async def refresh_instrument(self, instrument_id: str) -> CanonicalQuote | None:
        instrument = await self.operational.instrument(instrument_id)
        if not instrument.enabled:
            return None
        if not await self.store.ping():
            raise PricingRefreshSuspended(
                "Redis is unavailable; distributed pricing refresh is suspended"
            )
        async with self.locks.refresh_lock(instrument.instrument_id) as lease:
            if lease is None:
                return await self.get_canonical(instrument.instrument_id)
            previous = await self.get_canonical(instrument.instrument_id)
            async with httpx.AsyncClient(
                timeout=httpx.Timeout(
                    float(_settings().pricing_provider_request_timeout_seconds),
                    connect=float(_settings().pricing_provider_connect_timeout_seconds),
                ),
                follow_redirects=False,
            ) as client:
                primary = await self._normal_quote(instrument, client)
                if primary is None or not primary.usable or primary.quote is None or not self.policy._is_fresh_quote(primary.quote, instrument, utc_now()):
                    primary = await self._fallback_quote(instrument, client)

                if primary is None or not primary.usable or primary.quote is None or not self.policy._is_fresh_quote(primary.quote, instrument, utc_now()):
                    telegram = await self._try_telegram_fallback(instrument, previous)
                    if telegram is not None:
                        await self._attach_changes(telegram)
                        return await self._commit(telegram, previous)
                    derived = await self._try_derived(instrument)
                    if derived is None:
                        return previous
                    persistence_result = await self.persistence.persist_provider_quote(
                        derived
                    )
                    if not persistence_result.persisted:
                        return previous
                    await self.store.set_provider_quote(
                        derived, instrument.operational_ttl_seconds
                    )
                    canonical = self.policy.derived_fallback(
                        instrument=instrument, derived=derived
                    )
                    await self._attach_changes(canonical)
                    return await self._commit(canonical, previous)

                candidate = primary.quote
                assessment = await self._assess_candidate(candidate, previous, instrument)
                if assessment is not None and assessment.is_suspicious:
                    candidate.is_suspicious = True
                    candidate.validation_status = ValidationStatus.SUSPICIOUS
                    if primary.sanitized_payload:
                        candidate.raw_payload_reference = await self.persistence.store_raw_payload(
                            provider_id=candidate.provider_id,
                            instrument_id=candidate.instrument_id,
                            reason="anomaly",
                            sanitized_text=primary.sanitized_payload,
                            content_type=primary.content_type,
                        )
                    try:
                        await self.persistence.mark_provider_quote_suspicious(candidate)
                    except Exception:
                        pass
                    await self.store.set_provider_quote(
                        candidate,
                        self._provider_ttl(candidate.provider_id, instrument.operational_ttl_seconds),
                    )
                    anomaly_id = await self.persistence.persist_anomaly(
                        instrument_id=instrument.instrument_id,
                        candidate_quote_id=candidate.id,
                        previous_canonical_quote_id=previous.id if previous else None,
                        deviation_percent=assessment.deviation_percent,
                        dynamic_threshold_percent=assessment.dynamic_threshold_percent,
                        severity=assessment.severity,
                        reason=assessment.reason,
                    )
                    publish_base = previous
                    if previous is not None:
                        verifying = self.policy.keep_previous(
                            previous=previous,
                            candidate=candidate,
                            assessment=assessment,
                            status=CanonicalStatus.VERIFYING,
                        )
                        publish_base = await self._commit(verifying, previous)
                    verifiers = await self._verification_quotes(
                        instrument.instrument_id,
                        candidate,
                        assessment,
                        client,
                    )
                    decision = self.policy.select(
                        instrument=instrument,
                        primary=candidate,
                        previous=previous,
                        assessment=assessment,
                        verifier_quotes=verifiers,
                        from_fresh_cache=primary.from_fresh_cache,
                    )
                    await self.persistence.persist_verification(
                        anomaly_id=anomaly_id,
                        instrument_id=instrument.instrument_id,
                        decision=decision.verification,
                    )
                    canonical = decision.canonical
                    await self._attach_changes(canonical)
                    return await self._commit(canonical, publish_base)

                decision = self.policy.select(
                    instrument=instrument,
                    primary=candidate,
                    previous=previous,
                    assessment=assessment,
                    verifier_quotes=[],
                    from_fresh_cache=primary.from_fresh_cache,
                )
                canonical = decision.canonical
                await self._attach_changes(canonical)
                return await self._commit(canonical, previous)

    async def refresh_cycle(self) -> dict[str, str]:
        if not await self.store.ping():
            await self.cancel_refreshes()
            self._event_stream_trimmed = False
            return {instrument_id: "suspended_redis_unavailable" for instrument_id in INSTRUMENTS}
        if not self._event_stream_trimmed:
            try:
                await self.store.trim_canonical_events()
            except PricingRedisUnavailable:
                logger.warning("Price event stream trim failed; will retry on the next refresh")
            else:
                self._event_stream_trimmed = True
        # One owned task per instrument. A slow metal source must not hold the
        # next crypto refresh behind its network timeout. Redis still governs
        # cross-replica leases, source sharing, cooldowns and request budgets.
        for instrument_id in _REFRESH_ORDER:
            task = self._refresh_tasks.get(instrument_id)
            if task is None or task.done():
                self._refresh_tasks[instrument_id] = asyncio.create_task(
                    self._refresh_one(instrument_id), name=f"price-refresh:{instrument_id}"
                )
        try:
            await asyncio.wait(
                self._refresh_tasks.values(),
                timeout=min(5.0, max(0.1, float(_settings().pricing_refresh_interval_seconds) / 2)),
            )
        except asyncio.CancelledError:
            await self.cancel_refreshes()
            raise
        results = {
            instrument_id: task.result() if task.done() else "refreshing"
            for instrument_id, task in self._refresh_tasks.items()
        }
        pricing_refresh_timestamp_seconds.set(utc_now().timestamp())
        return results

    async def _refresh_one(self, instrument_id: str) -> str:
        started = time.monotonic()
        current = None
        try:
            await asyncio.sleep(secrets.randbelow(250) / 1000)
            current = await self.get_canonical(instrument_id)
            if current is not None and utc_now() <= current.valid_until:
                result = "fresh"
            else:
                current = await self.refresh_instrument(instrument_id)
                result = current.effective_status().value if current else "unavailable"
            self._record_refresh_metrics(instrument_id, result, started, current)
            return result
        except Exception as exc:
            self._record_refresh_metrics(instrument_id, "failed", started, current)
            logger.warning("Price refresh failed instrument=%s error_type=%s", instrument_id, type(exc).__name__)
            return f"failed:{type(exc).__name__}"

    async def cancel_refreshes(self) -> None:
        tasks = tuple(self._refresh_tasks.values())
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._refresh_tasks.clear()

    @staticmethod
    def _record_refresh_metrics(
        instrument_id: str,
        status: str,
        started: float,
        quote: CanonicalQuote | None,
    ) -> None:
        pricing_refresh_total.labels(instrument=instrument_id, status=status).inc()
        set_canonical_status(instrument_id, status)
        pricing_refresh_duration_seconds.labels(instrument=instrument_id).observe(
            max(0.0, time.monotonic() - started)
        )
        if quote is not None:
            observe_canonical(quote)

    async def get_canonical(self, instrument_id: str) -> CanonicalQuote | None:
        normalized = get_instrument(instrument_id).instrument_id
        instrument = await self.operational.instrument(normalized)
        if not instrument.enabled:
            return None
        results = await asyncio.gather(
            self.store.get_canonical(normalized), self.history.latest_canonical(normalized),
            return_exceptions=True,
        )
        eligible = [self._current_policy(quote, instrument) for quote in results
                    if not isinstance(quote, BaseException) and quote is not None
                    and self._allowed_current_quote(quote)]
        eligible = [quote for quote in eligible if quote is not None]
        eligible = [quote for quote in eligible if await self._telegram_inputs_valid(quote, instrument)]
        return max(eligible, key=lambda quote: (quote.observed_at, quote.canonical_at), default=None)

    async def get_all_canonical(self) -> dict[str, CanonicalQuote]:
        return await self._read_canonical_snapshot()

    async def _read_canonical_snapshot(
        self, definitions: Mapping[str, InstrumentDefinition] | None = None,
    ) -> dict[str, CanonicalQuote]:
        cached: dict[str, CanonicalQuote] = {}
        try:
            cached = await self.store.get_all_canonical()
        except Exception as exc:
            pricing_snapshot_read_failures_total.labels(storage="redis").inc()
            logger.warning(
                "Canonical Redis aggregate read failed",
                extra={"error_type": type(exc).__name__},
            )
        try:
            database = await self.history.latest_all()
        except Exception as exc:
            pricing_snapshot_read_failures_total.labels(storage="postgres").inc()
            logger.error(
                "Canonical database aggregate read failed",
                extra={"error_type": type(exc).__name__},
            )
            database = {}
        resolved: dict[str, CanonicalQuote] = {}
        for key, quote in (*database.items(), *cached.items()):
            if not self._allowed_current_quote(quote):
                continue
            previous = resolved.get(key)
            if previous is None or (quote.observed_at, quote.canonical_at) >= (previous.observed_at, previous.canonical_at):
                resolved[key] = quote
        if definitions is None:
            definitions = await self._instrument_definitions(resolved)
        candidates = {}
        for key, quote in resolved.items():
            definition = definitions.get(key)
            if definition is None:
                continue
            adjusted = self._current_policy(quote, definition)
            if adjusted is not None:
                candidates[key] = adjusted
        allowed = await asyncio.gather(*(self._telegram_inputs_valid(quote, definitions[key])
                                         for key, quote in candidates.items()))
        return {key: quote for (key, quote), valid in zip(candidates.items(), allowed) if valid}

    async def _telegram_inputs_valid(self, quote: CanonicalQuote, instrument: InstrumentDefinition) -> bool:
        leaves = rights._leaves(quote.source_summary) or set()
        if not any(name.startswith("telegram:") for name in leaves):
            return True
        try:
            return await asyncio.wait_for(self.telegram_quotes.canonical_inputs_valid(quote, instrument), timeout=3)
        except Exception:
            return False

    async def _instrument_definitions(
        self, instrument_ids: Iterable[str], *, strict: bool = False,
    ) -> dict[str, InstrumentDefinition]:
        ids = tuple(instrument_ids)
        # Older adapters implement only the individual instrument reader.
        if callable(getattr(type(self.operational), "instruments", None)):
            known_ids = {}
            for instrument_id in ids:
                try:
                    known_ids[instrument_id] = get_instrument(instrument_id).instrument_id
                except KeyError:
                    if strict:
                        raise
            definitions = await self.operational.instruments(known_ids.values())
            if not isinstance(definitions, Mapping):
                raise TypeError("Bulk instrument reader must return a mapping")
            return {key: definitions[normalized] for key, normalized in known_ids.items()
                    if normalized in definitions}
        values = await asyncio.gather(
            *(self.operational.instrument(key) for key in ids), return_exceptions=not strict,
        )
        return {key: value for key, value in zip(ids, values)
                if not isinstance(value, BaseException)}

    @staticmethod
    def _current_policy(quote: CanonicalQuote, instrument: Any) -> CanonicalQuote | None:
        if not instrument.enabled or not instrument.accepts(quote.price):
            return None
        if rights.enforced():
            # Old percentage fields have no record of their baseline sources.
            # Keep stored evidence intact; omit these unproved derived outputs.
            quote.change_1h = quote.change_24h = quote.change_7d = quote.change_30d = None
        anchor = quote.observed_at
        source_bound = quote.valid_until
        try:
            stored_anchor = parse_datetime(quote.source_summary["freshness_anchor"])
            stored_bound = parse_datetime(quote.source_summary["source_live_eligible_until"])
            if quote.observed_at <= stored_anchor <= quote.canonical_at and stored_anchor <= stored_bound:
                anchor = stored_anchor
                source_bound = min(source_bound, stored_bound)
        except (KeyError, TypeError, ValueError, OverflowError):
            # Legacy or malformed metadata keeps the stricter observation anchor.
            pass
        quote.expires_at = min(quote.expires_at, anchor + timedelta(seconds=instrument.expire_after_seconds))
        quote.stale_at = min(quote.stale_at, anchor + timedelta(seconds=instrument.stale_after_seconds), quote.expires_at)
        quote.valid_until = min(quote.valid_until, source_bound, anchor + timedelta(seconds=instrument.operational_ttl_seconds), quote.stale_at)
        return quote

    @staticmethod
    def _allowed_current_quote(quote: CanonicalQuote) -> bool:
        return allowed_current_quote(quote)

    async def list_instruments(self, *, authenticated: bool = False) -> list[dict[str, Any]]:
        definitions = await self._instrument_definitions(INSTRUMENTS, strict=True)
        snapshots = await self._read_canonical_snapshot(definitions)
        return [
            self._instrument_payload(
                instrument_id,
                snapshots.get(instrument_id),
                authenticated=authenticated,
                definition=definitions[instrument_id],
            )
            for instrument_id in INSTRUMENTS
        ]

    async def instrument(
        self, instrument_id: str, *, authenticated: bool = False
    ) -> dict[str, Any]:
        definition = await self.operational.instrument(instrument_id)
        quote = await self.get_canonical(definition.instrument_id)
        return self._instrument_payload(
            definition.instrument_id, quote, authenticated=authenticated, definition=definition
        )

    async def canonical_history(
        self, instrument_id: str, timeframe: str
    ) -> HistoryResult:
        result = await self.history.canonical_history(
            get_instrument(instrument_id).instrument_id, timeframe
        )
        has_history_route = any(
            provider.history_url and provider.history_parser_id
            and rights.provider_allowed(provider.provider_id, "collect")
            and rights.provider_allowed(provider.provider_id, "history")
            for provider in PROVIDERS_BY_INSTRUMENT.get(result.instrument_id, ())
        )
        if result.status == "partial" and has_history_route:
            try:
                await self.backfill.enqueue_automatic(
                    instrument_id=result.instrument_id,
                    range_start=result.range_start,
                    range_end=(result.missing_before or result.range_end),
                    bucket_seconds=TIMEFRAMES[timeframe].bucket_seconds,
                    priority=250,
                )
            except Exception:
                pass
        return result

    async def sources(
        self, instrument_id: str, *, authenticated: bool
    ) -> dict[str, Any]:
        normalized = get_instrument(instrument_id).instrument_id
        if not await self.operational.feature_enabled("comparison_visible", scope_id=normalized):
            return {
                "instrument_id": normalized,
                "visible": False,
                "source_count": 0,
                "usable_source_count": 0,
                "sources": [],
                "details": [],
            }
        try:
            rows = await self.history.latest_sources(normalized)
        except Exception:
            rows = []
            for provider in PROVIDERS_BY_INSTRUMENT.get(normalized, ()):
                if not rights.provider_allowed(provider.provider_id, "display"):
                    continue
                try:
                    quote = await self.store.get_provider_quote(
                        provider.provider_id, normalized
                    )
                except PricingRedisUnavailable:
                    break
                if quote is not None:
                    rows.append(quote.to_dict(authenticated=True))
        rows = [row for row in rows if rights.provider_allowed(str(row.get("provider_id", "")), "display")]
        if not authenticated:
            usable = sum(
                1 for row in rows if row.get("validation_status") == "accepted"
            )
            return {
                "instrument_id": normalized,
                "source_count": len(rows),
                "usable_source_count": usable,
                "sources": [],
                "details": [],
                "authentication_required_for_details": True,
            }
        return {
            "instrument_id": normalized,
            "source_count": len(rows),
            "sources": rows,
            "details": rows,
        }

    async def source_history(
        self, instrument_id: str, timeframe: str, provider_id: str | None
    ) -> dict[str, Any]:
        normalized = get_instrument(instrument_id).instrument_id
        if provider_id is not None and not rights.provider_allowed(provider_id, "history"):
            return {"instrument_id": normalized, "timeframe": timeframe,
                    "status": "unavailable", "visible": False, "sources": []}
        if not await self.operational.feature_enabled("comparison_visible", scope_id=normalized):
            return {
                "instrument_id": normalized,
                "timeframe": timeframe,
                "status": "disabled",
                "visible": False,
                "sources": [],
            }
        return await self.history.provider_history(
            normalized,
            timeframe,
            provider_id,
        )

    async def verification(
        self, instrument_id: str, *, authenticated: bool
    ) -> dict[str, Any]:
        return await self.history.verification_details(
            get_instrument(instrument_id).instrument_id,
            authenticated=authenticated,
        )

    async def flush_persistence_backlog(self, batch_size: int = 100) -> dict[str, int]:
        return await self.persistence.flush_stream(batch_size=batch_size)

    async def ingest_worker_quote(
        self,
        *,
        instrument_id: str,
        provider_id: str,
        price: Decimal,
        observed_at: Any,
        historical: bool,
    ) -> str:
        provider = PROVIDERS_BY_INSTRUMENT.get(instrument_id, ())
        definition = next((item for item in provider if item.provider_id == provider_id), None)
        if definition is None or provider_id not in {
            "gold_api_free_btc",
            "gold_api_free_xag",
            "gold_api_free_xau",
        }:
            raise ValueError("Worker provider is not allowed for this instrument")
        observed_at = ensure_utc(observed_at)
        now = utc_now()
        if observed_at > now + timedelta(minutes=5):
            raise ValueError("Worker quote timestamp is in the future")
        if not historical and now - observed_at > timedelta(
            seconds=_WORKER_MAXIMUM_SOURCE_AGE_SECONDS
        ):
            raise ValueError("Worker quote timestamp is too old")
        if historical:
            raise ValueError("Worker provider does not support historical quotes")
        self._require_worker_permissions(provider_id)
        instrument = await self.operational.instrument(instrument_id)
        if not instrument.enabled:
            return "ignored_disabled"
        if not instrument.accepts(price):
            raise ValueError("Worker quote is outside the instrument policy")
        quote = ProviderQuote.create(
            instrument_id=instrument_id,
            provider_id=provider_id,
            source_type="http",
            price=price,
            currency=Currency(instrument.quote_currency),
            weight_unit=WeightUnit(instrument.weight_unit),
            purity=instrument.purity,
            observed_at=observed_at,
            received_at=now,
            parser_version=_WORKER_PARSER_VERSION,
            validation_status=ValidationStatus.ACCEPTED,
            confidence_score=definition.trust_score,
            source_semantic=definition.source_semantic,
            source_family=definition.source_family,
            venue=definition.venue,
            selected_price_semantic=definition.selected_price_semantic,
            route_id="foreign_worker_ingest",
            metadata={
                "quote_role": "backfill" if historical else "normal",
                "upstream_parser_version": definition.parser_version,
                "provider_live_ttl_seconds": _WORKER_LIVE_TTL_SECONDS,
                "maximum_source_age_seconds": _WORKER_MAXIMUM_SOURCE_AGE_SECONDS,
                "anchor_live_window_at_receive_time": not historical,
            },
        )
        if not await self.store.ping():
            raise PricingRefreshSuspended("Worker live refresh requires Redis")
        async with self.locks.refresh_lock(instrument_id) as lease:
            if lease is None:
                raise PricingRefreshSuspended("Instrument refresh is already in progress")
            previous = await self.get_canonical(instrument_id)
            if previous is not None and quote.observed_at < previous.observed_at:
                return "ignored_older"
            if previous is not None and quote.observed_at == previous.observed_at:
                if quote.price != previous.price:
                    return "ignored_conflict"
                return "unchanged"
            providers = await self.operational.providers_for(instrument_id)
            definition = next((item for item in providers if item.provider_id == provider_id), definition)
            if not definition.enabled or not definition.configured(_settings_object()):
                return "ignored_disabled"
            if definition.role not in {ProviderRole.PRIMARY, ProviderRole.FALLBACK}:
                return "ignored_role"
            quote.confidence_score = definition.trust_score
            quote.metadata["provider_role"] = definition.role.value
            quote.metadata["provider_live_ttl_seconds"] = min(_WORKER_LIVE_TTL_SECONDS, definition.operational_ttl_seconds)
            previous_provider = next((item for item in providers if previous is not None
                and item.provider_id == previous.source_summary.get("primary_provider_id")), None)
            if previous is not None and now <= previous.valid_until and previous_provider is not None:
                if definition.role is not ProviderRole.PRIMARY and previous_provider.role is ProviderRole.PRIMARY:
                    return "ignored_priority"
                if definition.role is previous_provider.role and definition.priority > previous_provider.priority:
                    return "ignored_priority"
            assessment = await self._assess_candidate(quote, previous, instrument)
            if assessment is not None and assessment.is_suspicious:
                quote.is_suspicious = True
                quote.validation_status = ValidationStatus.SUSPICIOUS
            self._require_worker_permissions(provider_id)
            persisted = await self.persistence.persist_provider_quote(quote)
            if not persisted.persisted:
                raise PricingRefreshSuspended("Worker quote persistence is unavailable")
            verifiers = []
            anomaly_id = None
            if assessment is not None and assessment.is_suspicious:
                anomaly_id = await self.persistence.persist_anomaly(
                    instrument_id=instrument_id, candidate_quote_id=quote.id,
                    previous_canonical_quote_id=previous.id if previous else None,
                    deviation_percent=assessment.deviation_percent,
                    dynamic_threshold_percent=assessment.dynamic_threshold_percent,
                    severity=assessment.severity, reason=assessment.reason,
                )
                async with httpx.AsyncClient(timeout=10.0, follow_redirects=False, trust_env=False) as client:
                    verifiers = await self._verification_quotes(instrument_id, quote, assessment, client)
            decision = self.policy.select(
                instrument=instrument, primary=quote, previous=previous,
                assessment=assessment, verifier_quotes=verifiers, now=now,
            )
            if anomaly_id is not None:
                await self.persistence.persist_verification(
                    anomaly_id=anomaly_id, instrument_id=instrument_id, decision=decision.verification,
                )
            self._require_worker_permissions(provider_id)
            await self.store.set_provider_quote(quote, definition.operational_ttl_seconds)
            await self._attach_changes(decision.canonical)
            await self._commit(decision.canonical, previous)
            return "accepted"

    @staticmethod
    def _require_worker_permissions(provider_id: str) -> None:
        if not all(rights.provider_allowed(provider_id, action) for action in ("collect", "store", "own_app_transport")):
            raise PricingRefreshSuspended("Worker source permission unavailable")

    async def process_backfill_jobs(self, maximum_jobs: int = 2) -> dict[str, int]:
        return await self.backfill.process_jobs(maximum_jobs=maximum_jobs)

    async def provider_catalog(self, *, authenticated: bool = False) -> dict[str, Any]:
        rows: list[dict[str, Any]] = []
        for instrument_id in INSTRUMENTS:
            providers = await self.operational.providers_for(instrument_id)
            for provider in providers:
                if provider.history_only and not authenticated:
                    continue
                runtime = None
                try:
                    runtime = await self.store.get_provider_runtime(
                        provider.provider_id, instrument_id
                    )
                except Exception:
                    pass
                row: dict[str, Any] = {
                    "instrument_id": instrument_id,
                    "provider_id": provider.provider_id,
                    "display_name": provider.display_name,
                    "role": provider.role.value,
                    "enabled": provider.enabled,
                    "configured": provider.configured(_settings_object()),
                    "history_only": provider.history_only,
                    "status": "history_only" if provider.history_only else (runtime.operational_status if runtime else "unknown"),
                    "last_success_at": (
                        runtime.last_success_at.isoformat()
                        if runtime and runtime.last_success_at
                        else None
                    ),
                }
                if authenticated:
                    row.update(
                        {
                            "priority": provider.priority,
                            "trust_score": float(provider.trust_score),
                            "parser_version": provider.parser_version,
                            "operational_ttl_seconds": provider.operational_ttl_seconds,
                            "budget": {
                                "requests_per_minute": provider.budget.requests_per_minute,
                                "requests_per_hour": provider.budget.requests_per_hour,
                                "requests_per_day": provider.budget.requests_per_day,
                                "reserved_anomaly_requests": provider.budget.reserved_anomaly_requests,
                                "reserved_fallback_requests": provider.budget.reserved_fallback_requests,
                            },
                            "runtime": runtime.to_dict() if runtime else None,
                        }
                    )
                rows.append(row)
        return {"providers": rows}

    async def _normal_quote(
        self, instrument: Any, client: httpx.AsyncClient
    ) -> QuoteFetchOutcome | None:
        primaries = await self.operational.providers_for(
            instrument.instrument_id, ProviderRole.PRIMARY
        )
        if not primaries:
            return None
        ranked = await self._rank_candidates(primaries, instrument)
        maximum_external_calls = min(
            len(ranked),
            2 if instrument.importance >= 8 else 1,
        )
        return await self._first_usable(
            ranked,
            RequestPurpose.NORMAL,
            client,
            maximum_external_calls=maximum_external_calls,
            instrument=instrument,
        )

    async def _fallback_quote(
        self,
        instrument: Any,
        client: httpx.AsyncClient,
        *,
        maximum_external_calls: int | None = None,
    ) -> QuoteFetchOutcome | None:
        candidates = await self.operational.providers_for(
            instrument.instrument_id, ProviderRole.FALLBACK, ProviderRole.VERIFIER
        )
        ranked = await self._rank_candidates(candidates, instrument)
        call_limit = (
            min(len(ranked), 2)
            if maximum_external_calls is None
            else min(len(ranked), max(0, maximum_external_calls))
        )
        return await self._first_usable(
            ranked,
            RequestPurpose.FALLBACK,
            client,
            maximum_external_calls=call_limit,
            instrument=instrument,
        )

    async def _verification_quotes(
        self,
        instrument_id: str,
        candidate: ProviderQuote,
        assessment: AnomalyAssessment,
        client: httpx.AsyncClient,
    ) -> list[ProviderQuote]:
        instrument = await self.operational.instrument(instrument_id)
        ranked = await self._rank_verifiers(
            provider
            for provider in await self.operational.providers_for(
                instrument_id, ProviderRole.VERIFIER, ProviderRole.COMPARE, ProviderRole.FALLBACK
            )
            if provider.provider_id != candidate.provider_id
            and self._provider_is_independent(candidate, provider)
        )
        quotes: list[ProviderQuote] = []
        for provider in ranked:
            outcome = await self.collector.quote(
                provider,
                RequestPurpose.ANOMALY,
                client=client,
                instrument=instrument,
            )
            if outcome.usable and outcome.quote is not None:
                if not self.policy._is_fresh_quote(outcome.quote, instrument, utc_now()):
                    continue
                quotes.append(outcome.quote)
                confirms = (
                    self._difference_percent(candidate.price, outcome.quote.price)
                    <= assessment.dynamic_threshold_percent
                )
                if confirms:
                    break
            if len(quotes) >= 1 and not (
                assessment.severity in {"high", "critical"}
                and instrument.importance >= 8
                and instrument.maximum_verification_depth >= 2
            ):
                break
            if len(quotes) >= instrument.maximum_verification_depth:
                break
        remaining = max(0, instrument.maximum_verification_depth - len(quotes))
        has_confirmation = any(
            self._difference_percent(candidate.price, quote.price)
            <= assessment.dynamic_threshold_percent
            for quote in quotes
        )
        if remaining and not has_confirmation:
            try:
                stored = await self.telegram_quotes.latest(
                    instrument,
                    roles=("verifier",),
                )
                accepted_telegram = self.source_policy.telegram_verifiers(
                    instrument=instrument,
                    candidate=candidate,
                    quotes=stored,
                    maximum_difference_percent=assessment.dynamic_threshold_percent,
                    maximum_count=remaining,
                )
            except Exception:
                accepted_telegram = []
            quotes.extend(accepted_telegram)
        return quotes

    @staticmethod
    def _difference_percent(left: Decimal | None, right: Decimal | None) -> Decimal:
        """Relative gap between two quotes, safe against absent or zero prices.

        A provider that returns 0 is a data fault, not a match: treating it as
        an infinite difference keeps it out of the confirming set instead of
        raising DivisionByZero and aborting the refresh cycle.
        """
        if left is None or right is None or right <= 0:
            return Decimal("999")
        return abs(left - right) / right * Decimal(100)

    @staticmethod
    def _provider_is_independent(
        candidate: ProviderQuote,
        provider: ProviderDefinition,
    ) -> bool:
        candidate_family = str(
            candidate.source_family or candidate.provider_id
        ).strip().lower()
        candidate_venue = str(
            candidate.venue or candidate.source_family or candidate.provider_id
        ).strip().lower()
        provider_family = str(
            provider.source_family or provider.provider_id
        ).strip().lower()
        provider_venue = str(
            provider.venue or provider.source_family or provider.provider_id
        ).strip().lower()
        return (
            candidate_family != provider_family
            and candidate_venue != provider_venue
        )

    async def _rank_verifiers(
        self, providers: Iterable[ProviderDefinition]
    ) -> list[ProviderDefinition]:
        scored: list[tuple[Decimal, ProviderDefinition]] = []
        for provider in providers:
            if provider.history_only or not provider.enabled or not provider.configured(_settings_object()):
                continue
            runtime = await self.store.get_provider_runtime(
                provider.provider_id, provider.instrument_id
            )
            pressure = Decimal(str(await self.budgets.pressure(provider)))
            circuit_penalty = Decimal(1000) if runtime.circuit_state.value == "open" else Decimal(0)
            score = (
                provider.trust_score * Decimal(100)
                + runtime.success_rate * Decimal(20)
                - pressure * Decimal(30)
                - provider.budget.estimated_request_cost * Decimal(2)
                - circuit_penalty
            )
            scored.append((score, provider))
        scored.sort(key=lambda item: (item[0], -item[1].priority), reverse=True)
        return [item[1] for item in scored]

    async def _first_usable(
        self,
        providers: Iterable[ProviderDefinition],
        purpose: RequestPurpose,
        client: httpx.AsyncClient,
        *,
        maximum_external_calls: int,
        instrument: Any,
    ) -> QuoteFetchOutcome | None:
        candidates = [provider for provider in providers
                      if not provider.history_only and rights.provider_allowed(provider.provider_id, "collect")
                      and rights.provider_allowed(provider.provider_id, "display")]
        trace: list[dict[str, object]] = []
        for provider in candidates:
            cache_reason = "no_live_cached_quote"
            try:
                cached = await self.store.get_provider_quote(
                    provider.provider_id,
                    provider.instrument_id,
                )
            except Exception:
                cached = None
                cache_result = "read_failed"
                cache_reason = "cache_read_failed"
            else:
                cache_status = ProviderQuoteCollector._cache_status(
                    cached,
                    provider,
                    instrument,
                )
                cache_result = cache_status.value if cache_status is not None else "miss"
                provider_eligible = bool(
                    provider.enabled and provider.configured(_settings_object())
                )
                if cache_status is FreshnessStatus.LIVE and not provider_eligible:
                    cache_result = "ineligible"
                    cache_reason = (
                        "provider_disabled"
                        if not provider.enabled
                        else "disabled_missing_key"
                    )
                elif (
                    cached is not None
                    and cache_status is FreshnessStatus.LIVE
                    and cached.persistence_status is not PersistenceStatus.PERSISTED
                ):
                    cache_result = "ineligible"
                    cache_reason = "source_not_persisted"
                if (
                    cached is not None
                    and cache_status is FreshnessStatus.LIVE
                    and provider_eligible
                    and cached.persistence_status is PersistenceStatus.PERSISTED
                ):
                    ProviderQuoteCollector._apply_current_live_boundary(
                        cached,
                        provider,
                        instrument,
                    )
                    trace.append(
                        {
                            "provider_id": provider.provider_id,
                            "stage": "cache",
                            "result": "selected_live_cache",
                            "reason": None,
                        }
                    )
                    return QuoteFetchOutcome(
                        quote=cached,
                        usable=True,
                        from_fresh_cache=True,
                        external_called=False,
                        failure_reason=None,
                        cache_status=FreshnessStatus.LIVE,
                        selection_trace=trace,
                    )
            trace.append(
                {
                    "provider_id": provider.provider_id,
                    "stage": "cache",
                    "result": cache_result,
                    "reason": cache_reason,
                }
            )

        last: QuoteFetchOutcome | None = None
        external_calls = 0
        for index, provider in enumerate(candidates):
            if external_calls >= maximum_external_calls:
                trace.extend(
                    {
                        "provider_id": skipped.provider_id,
                        "stage": "external",
                        "result": "skipped",
                        "reason": "external_call_budget_exhausted",
                    }
                    for skipped in candidates[index:]
                )
                break
            outcome = await self.collector.quote(
                provider, purpose, client=client, instrument=instrument
            )
            if outcome.usable and (outcome.quote is None or not self.policy._is_fresh_quote(outcome.quote, instrument, utc_now())):
                outcome.usable = False
                outcome.failure_reason = "source_not_live"
            last = outcome
            trace.append(
                {
                    "provider_id": provider.provider_id,
                    "stage": "external",
                    "result": "selected" if outcome.usable else "not_selected",
                    "reason": outcome.failure_reason,
                }
            )
            if outcome.usable:
                outcome.selection_trace = trace
                return outcome
            external_calls += int(outcome.external_called)
        if last is not None:
            last.selection_trace = trace
        return last

    async def _rank_candidates(
        self,
        providers: Iterable[ProviderDefinition],
        instrument: Any,
    ) -> list[ProviderDefinition]:
        ranked: list[tuple[tuple[float, ...], ProviderDefinition]] = []
        for provider in providers:
            try:
                cached = await self.store.get_provider_quote(
                    provider.provider_id,
                    provider.instrument_id,
                )
                cache_status = ProviderQuoteCollector._cache_status(
                    cached,
                    provider,
                    instrument,
                )
            except Exception:
                cached = None
                cache_status = None
            try:
                runtime = await self.store.get_provider_runtime(
                    provider.provider_id,
                    provider.instrument_id,
                )
                success_rate = float(runtime.success_rate)
                circuit_ready = float(runtime.circuit_state.value != "open")
            except Exception:
                success_rate = 0.0
                circuit_ready = 1.0
            try:
                pressure = float(await self.budgets.pressure(provider))
            except Exception:
                pressure = 1.0
            freshness = cached.observed_at.timestamp() if cached is not None else 0.0
            configured = float(
                provider.enabled and provider.configured(_settings_object())
            )
            saved_cache = bool(
                cached is not None
                and cached.persistence_status is PersistenceStatus.PERSISTED
            )
            score = (
                float(
                    cache_status is FreshnessStatus.LIVE
                    and configured == 1.0
                    and saved_cache
                ),
                configured,
                circuit_ready,
                success_rate,
                float(provider.trust_score),
                -pressure,
                freshness,
                -float(provider.priority),
                -float(provider.budget.estimated_request_cost),
            )
            ranked.append((score, provider))
        ranked.sort(key=lambda item: (item[0], item[1].provider_id), reverse=True)
        return [provider for _score, provider in ranked]

    async def _assess_candidate(
        self,
        candidate: ProviderQuote,
        previous: CanonicalQuote | None,
        instrument: Any,
    ) -> AnomalyAssessment | None:
        # An expired canonical quote is not a safe anomaly baseline. Comparing
        # a new direct quote to an old market price can permanently trap an
        # instrument in suspicious_unconfirmed when every verifier is down.
        if (
            previous is None
            or candidate.price is None
            or utc_now() > previous.expires_at
        ):
            return None
        strict = rights.enforced()
        revision = rights.revision() if strict else None

        def require_calculation_permissions():
            if not strict:
                return
            summary = {"provider_ids": [candidate.provider_id], "primary_provider_id": candidate.provider_id, "derived": candidate.is_derived}
            if candidate.is_derived:
                summary["inputs"] = candidate.metadata.get("inputs")
            same_instrument = candidate.instrument_id == previous.instrument_id == instrument.instrument_id
            permitted = (same_instrument and self._allowed_current_quote(previous)
                and rights.quality_check_allowed(summary)
                and rights.quality_check_allowed(previous.source_summary)
                and (previous.candidate_provider_id is None
                     or rights.provider_quality_check_allowed(previous.candidate_provider_id)))
            if not permitted or revision != rights.revision():
                raise PricingRefreshSuspended("Anomaly source permission unavailable")

        require_calculation_permissions()
        recent = []
        if not strict:
            try:
                recent = [quote.price for quote in await self.store.recent_canonical(candidate.instrument_id)]
            except PricingRedisUnavailable:
                recent = []
            if len(recent) < 3:
                try:
                    recent = await self.history.recent_prices(candidate.instrument_id)
                except Exception:
                    recent = []
        # Stored anomaly rows reference these two inputs only. Untracked older
        # prices cannot affect a threshold that remains visible after revocation.
        runtime = await self.store.get_provider_runtime(
            candidate.provider_id, candidate.instrument_id
        )
        require_calculation_permissions()
        return self.detector.assess(
            instrument=instrument,
            candidate_price=candidate.price,
            previous_price=previous.price,
            previous_observed_at=previous.observed_at,
            recent_prices=recent,
            provider_success_rate=runtime.success_rate,
        )

    async def _try_derived(self, instrument: Any) -> ProviderQuote | None:
        if (
            not instrument.allow_derived_fallback
            or not await self.operational.feature_enabled("derived_fallback_enabled", scope_id=instrument.instrument_id)
        ):
            return None
        snapshots = await self.get_all_canonical()
        try:
            return self.derived.derive(instrument.instrument_id, snapshots)
        except DerivedPriceUnavailable:
            return None

    async def _try_telegram_fallback(
        self,
        instrument: Any,
        previous: CanonicalQuote | None,
    ) -> CanonicalQuote | None:
        try:
            stored = await self.telegram_quotes.latest(
                instrument,
                roles=("fallback",),
            )
        except Exception:
            return None
        try:
            current = utc_now()
            reference_price = (
                previous.price
                if previous is not None and current <= previous.expires_at
                else None
            )
            decision = self.source_policy.telegram_fallback(
                instrument=instrument,
                quotes=stored,
                maximum_difference_percent=instrument.base_anomaly_threshold_percent,
                reference_price=reference_price,
                now=current,
            )
            if not decision.eligible or decision.price is None:
                return None
            selected_ids = set(decision.quote_ids)
            if not selected_ids:
                return None
            selected = [
                quote
                for quote in stored
                if quote.id is not None and quote.id in selected_ids
            ]
            if len(selected) != len(selected_ids):
                return None
            return self.policy.telegram_fallback(
                instrument=instrument,
                quotes=selected,
                price=decision.price,
                reason=decision.reason,
                current=current,
            )
        except Exception:
            return None

    async def _attach_changes(self, quote: CanonicalQuote) -> None:
        if rights.enforced():
            # A baseline value alone cannot prove the rights of every input.
            quote.change_1h = quote.change_24h = quote.change_7d = quote.change_30d = None
            return
        try:
            changes = await self.history.changes(
                quote.instrument_id, quote.price, quote.canonical_at
            )
        except Exception:
            return
        quote.change_1h = changes["1h"]
        quote.change_24h = changes["24h"]
        quote.change_7d = changes["7d"]
        quote.change_30d = changes["30d"]

    async def _commit(
        self,
        quote: CanonicalQuote,
        previous: CanonicalQuote | None,
    ) -> CanonicalQuote:
        self._require_write_permissions(quote)
        if rights.enforced():
            quote.change_1h = quote.change_24h = quote.change_7d = quote.change_30d = None
        if previous is not None and not self._allowed_current_quote(previous):
            previous = None
        if previous is not None and quote.observed_at < previous.observed_at:
            return previous
        quote.sequence_number = await self.store.next_sequence()
        await self.persistence.persist_canonical(quote)
        self._require_write_permissions(quote)
        await self.store.set_canonical(quote)
        observe_canonical(quote)
        self._require_write_permissions(quote)
        await self.store.append_short_history(quote)
        if self._publication_changed(previous, quote):
            self._require_write_permissions(quote)
            await self.store.publish_canonical(quote)
        return quote

    def _require_write_permissions(self, quote: CanonicalQuote) -> None:
        candidate = quote.candidate_provider_id
        if (not self._allowed_current_quote(quote)
                or not rights.canonical_allowed(quote.source_summary, "store")
                or candidate is not None and not rights.provider_allowed(candidate, "store")):
            raise PricingRefreshSuspended("Canonical source permission unavailable")

    @staticmethod
    def _publication_changed(
        previous: CanonicalQuote | None, current: CanonicalQuote
    ) -> bool:
        if previous is None:
            return True
        return any(
            (
                previous.price != current.price,
                previous.effective_status() != current.effective_status(),
                previous.candidate_price != current.candidate_price,
                previous.verification_status != current.verification_status,
                previous.is_persisted != current.is_persisted,
                previous.observed_at != current.observed_at,
                previous.valid_until != current.valid_until,
                previous.source_summary != current.source_summary,
            )
        )

    @staticmethod
    def _provider_ttl(provider_id: str, default: int) -> int:
        from .registry import PROVIDERS

        provider = PROVIDERS.get(provider_id)
        return provider.operational_ttl_seconds if provider else default

    @staticmethod
    def _instrument_payload(
        instrument_id: str,
        quote: CanonicalQuote | None,
        *,
        authenticated: bool,
        definition: Any = None,
    ) -> dict[str, Any]:
        definition = definition or get_instrument(instrument_id)
        payload = definition.to_public_dict()
        payload["canonical"] = (
            quote.to_dict(authenticated=authenticated)
            if quote is not None
            else {
                "instrument_id": instrument_id,
                "price": None,
                "status": CanonicalStatus.UNAVAILABLE.value,
                "age_seconds": None,
                "canonical_at": None,
            }
        )
        return payload


def _settings_object() -> object:
    from ..config import settings

    return settings


def _settings():
    from ..config import settings

    return settings


_REFRESH_ORDER = (
    "USDT_USD",
    "USDT_TOMAN",
    # USD_TOMAN can fall back to the USDT pair, so it refreshes after both.
    "USD_TOMAN",
    "BTC_USD",
    "XAU_USD_OZ",
    "XAG_USD_OZ",
    "BTC_TOMAN",
    "GOLD_24K_TOMAN_GRAM",
    "GOLD_18K_TOMAN_GRAM",
    "SILVER_999_TOMAN_GRAM",
    "SILVER_925_TOMAN_GRAM",
)


instrument_pricing_service = InstrumentPricingService()
