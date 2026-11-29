from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from math import isfinite
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, Field, field_validator, model_validator
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from ..db import get_db
from ..deps import get_current_user
from ..models import AssistantChatMessage, AssistantChatSession, SecurityEvent, User
from ..pricing import rights
from ..pricing.compatibility import legacy_pricing_adapter
from ..pricing.instruments import LEGACY_ASSET_MAPPING
from ..pricing.reference_rates import USD_REFERENCE_BY_ASSET
from ..pricing.reference_service import iranian_reference_service
from ..security import rate_limit_hit
from ..services.insights import (
    InsightQuotaExceeded,
    InsightUnavailableError,
    MAX_MESSAGE_CHARACTERS,
    insight_engine,
)

router = APIRouter(prefix="/api/insights", tags=["insights"])

_RATE_LIMIT_WINDOW_SECONDS = 60
_RATE_LIMIT_MAX_REQUESTS = 15
_ASSET_IDS = {asset for asset, _currency in LEGACY_ASSET_MAPPING}
_OPERATIONAL_STATUSES = {"live", "confirmed", "fresh_cache", "derived_fallback", "unpersisted"}


def _enforce_rate_limit(user_id: int) -> None:
    limit = rate_limit_hit(
        "insights-user",
        str(user_id),
        _RATE_LIMIT_MAX_REQUESTS,
        _RATE_LIMIT_WINDOW_SECONDS,
    )
    if limit.blocked:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many requests. Please wait a moment and try again.",
            headers={"Retry-After": str(limit.retry_after)},
        )


class AnalyzeRequest(BaseModel):
    asset: str = Field(min_length=1, max_length=20)
    language: Literal["fa", "en"] = "fa"
    prefer_usd: bool = False


class AnalyzeResponse(BaseModel):
    asset: str
    analysis: str
    mode: Literal["local", "provider"] = "provider"
    price_basis: Literal["iran_usd_reference"] | None = None
    attributions: list[dict[str, str]] | None = None


class ChatMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=MAX_MESSAGE_CHARACTERS)


class ChatRequest(BaseModel):
    processing_consent: bool
    policy_version: Literal["2026-09-19.2"]
    messages: list[ChatMessage] = Field(min_length=1, max_length=20)
    language: Literal["fa", "en"] = "fa"
    session_id: int | None = None

    @field_validator("processing_consent", mode="before")
    @classmethod
    def explicit_agreement(cls, value: object) -> bool:
        if value is not True:
            raise ValueError("Explicit external processing permission is required")
        return True

    @model_validator(mode="after")
    def last_message_must_be_user(self) -> "ChatRequest":
        if self.messages[-1].role != "user":
            raise ValueError("Last chat message must come from the user")
        return self


class ChatResponse(BaseModel):
    session_id: int
    reply: str = Field(min_length=1, max_length=MAX_MESSAGE_CHARACTERS)


class ChatSessionSummary(BaseModel):
    id: int
    title: str
    created_at: str
    updated_at: str


class ChatSessionDetail(ChatSessionSummary):
    messages: list[ChatMessage]


class ChatTitleRequest(BaseModel):
    title: str = Field(min_length=1, max_length=120)


def _session_summary(session: AssistantChatSession) -> ChatSessionSummary:
    return ChatSessionSummary(
        id=session.id,
        title=session.title,
        created_at=session.created_at.isoformat(),
        updated_at=session.updated_at.isoformat(),
    )


def _owned_session(db: Session, user_id: int, session_id: int) -> AssistantChatSession:
    session = db.scalar(
        select(AssistantChatSession).where(
            AssistantChatSession.id == session_id,
            AssistantChatSession.user_id == user_id,
        )
    )
    if not session:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Chat session not found")
    return session


def _make_title(text: str) -> str:
    clean = " ".join(text.strip().split())
    return clean[:80] or "New chat"


def _positive_price(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and isfinite(value) and value > 0


def _operational_price(snapshot: dict, currency: str) -> bool:
    return (snapshot.get(f"{currency}_status") in _OPERATIONAL_STATUSES
            and _positive_price(snapshot.get(f"price_{currency}")))


def _local_analysis(snapshot: dict, history: dict, language: str) -> str:
    fa = language == "fa"
    lines = []
    for currency, unit in (("usd", "دلار" if fa else "USD"), ("toman", "تومان" if fa else "TMN")):
        values = [point.get(f"value_{currency}") for point in history.get("points", [])]
        values = [value for value in values if _positive_price(value)]
        current = _operational_price(snapshot, currency)
        if not current and not values:
            continue
        descriptor = snapshot.get(f"unit_{currency}") or {}
        weight = descriptor.get("weight_unit") if isinstance(descriptor, dict) else None
        if weight and weight != "unit":
            unit = f"{unit} / {weight}"
        if current:
            lines.append(f"{snapshot[f'price_{currency}']:,.10g} {unit}")
        else:
            archived = "آخرین مقدار آرشیو در بازهٔ ۳۰ روز" if fa else "Last archived value in the 30-day window"
            lines.append(f"{archived} · {values[-1]:,.10g} {unit}")
        if len(values) >= 2:
            change = (values[-1] / values[0] - 1) * 100
            lines.append(
                f"تغییر از نخستین تا آخرین نقطهٔ موجود در بازهٔ ۳۰ روز: {change:+.2f}٪"
                if fa else f"Change from the first to the last available point in the 30-day window: {change:+.2f}%"
            )
        else:
            lines.append("دادهٔ کافی برای سنجش روند در این واحد وجود ندارد." if fa
                         else "There are too few history points to measure change in this currency.")
    return "\n".join(lines)


async def _analyze_usd_reference(payload: AnalyzeRequest, revision: str) -> AnalyzeResponse:
    try:
        async with asyncio.timeout(8):
            result = await iranian_reference_service.get("30d")
    except Exception as exc:
        raise HTTPException(status_code=503, detail="Reference rates are unavailable") from exc
    if rights.revision() != revision or result["rights_revision"] != revision:
        raise HTTPException(status_code=409, detail="Source permissions changed. Please try again.")
    item = next(row for row in result["references"] if row["instrument_id"] == USD_REFERENCE_BY_ASSET[payload.asset])
    current = item["current"]
    history = [row for row in item["history"] if _positive_price(row["price"])]
    fa = payload.language == "fa"
    lines = ["مرجع محاسباتی ایران · نسبت قیمت تومانی دارایی به نرخ دلار/تومان"
             if fa else "Iranian calculated reference · asset in toman divided by USD in toman"]
    if current["status"] != "unavailable_reference" and _positive_price(current["price"]):
        delayed = current["status"] == "delayed_reference"
        label = ("مرجع با تأخیر" if delayed else "مرجع تازه") if fa else ("Delayed reference" if delayed else "Fresh reference")
        clock = "تهران" if fa else "Tehran"
        lines.append(f"{label} · {current['price']:,.10g} USD · {current['source_date']} {current['source_time']} ({clock})")
    elif history:
        label = "آخرین مقدار آرشیو مرجع" if fa else "Last archived reference value"
        lines.append(f"{label} · {history[-1]['price']:,.10g} USD · {history[-1]['source_date']}")
    else:
        raise HTTPException(status_code=409, detail="Verified market data is not available for analysis")
    if len(history) >= 2:
        change = (history[-1]["price"] / history[0]["price"] - 1) * 100
        label = "تغییر مرجع از نخستین تا آخرین روز موجود در بازهٔ ۳۰ روز" if fa else "Reference change across the available days in the 30-day window"
        lines.append(f"{label} · {change:+.2f}%")
    return AnalyzeResponse(asset=payload.asset, analysis="\n".join(lines), mode="local",
                           price_basis="iran_usd_reference", attributions=result["attributions"])


@router.post("/analyze", response_model=AnalyzeResponse, response_model_exclude_none=True)
async def analyze_chart(
    payload: AnalyzeRequest,
    current_user: User = Depends(get_current_user),
) -> AnalyzeResponse:
    _enforce_rate_limit(current_user.id)

    if payload.asset not in _ASSET_IDS:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Unknown asset"
        )

    revision = rights.revision()
    try:
        prices = await legacy_pricing_adapter.get_prices()
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Unable to load market data for analysis",
        ) from exc

    snapshot = next(
        (item for item in prices.get("assets", []) if item.get("asset") == payload.asset),
        None,
    )
    if snapshot is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="No data for this asset"
        )

    if payload.prefer_usd and payload.asset in USD_REFERENCE_BY_ASSET and not _operational_price(snapshot, "usd"):
        if rights.enforced() and (revision != rights.revision() or prices.get("rights_revision") != revision):
            raise HTTPException(status_code=409, detail="Source permissions changed. Please try again.")
        return await _analyze_usd_reference(payload, revision)

    try:
        async with asyncio.timeout(5):
            history = await legacy_pricing_adapter.get_history(payload.asset, "30d")
    except Exception:
        history = {"points": [], "status": "unavailable"}

    if rights.enforced() and (revision != rights.revision() or prices.get("rights_revision") != revision
                             or history.get("rights_revision", revision) != revision):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Source permissions changed. Please try again.")

    local = _local_analysis(snapshot, history, payload.language)
    if not local:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT,
                            detail="Verified market data is not available for analysis")
    if (rights.enforced() or not insight_engine.is_configured()
            or not any(_operational_price(snapshot, leg) for leg in ("usd", "toman"))):
        return AnalyzeResponse(asset=payload.asset, analysis=local, mode="local")

    try:
        async with asyncio.timeout(30):
            analysis = await insight_engine.analyze_chart(
                payload.asset, {**snapshot, "history": history["points"], "history_status": history["status"]},
                payload.language, str(current_user.id)
            )
    except InsightQuotaExceeded as exc:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=str(exc)
        ) from exc
    except (InsightUnavailableError, TimeoutError):
        return AnalyzeResponse(asset=payload.asset, analysis=local, mode="local")

    return AnalyzeResponse(asset=payload.asset, analysis=analysis)


@router.post("/chat", response_model=ChatResponse)
async def chat(
    payload: ChatRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> ChatResponse:
    _enforce_rate_limit(current_user.id)

    session = None
    if payload.session_id is not None:
        session = _owned_session(db, current_user.id, payload.session_id)

    messages = [{"role": message.role, "content": message.content} for message in payload.messages]
    # Record the user's permission before any external transmission, including failed attempts.
    db.add(SecurityEvent(user_id=current_user.id, event_type="chat_processing_consent",
                         result="accepted", detail={"policy_version": payload.policy_version,
                                                    "processing_consent": True}))
    db.commit()
    try:
        async with asyncio.timeout(30):
            reply = await insight_engine.chat(messages, payload.language, str(current_user.id))
    except InsightQuotaExceeded as exc:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=str(exc)
        ) from exc
    except (InsightUnavailableError, TimeoutError) as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="دستیار فعلاً در دسترس نیست. کمی بعد دوباره تلاش کنید." if payload.language == "fa"
            else "The assistant is temporarily unavailable. Please try again shortly.",
        ) from exc

    if session is None:
        first_user_message = next(message.content for message in payload.messages if message.role == "user")
        session = AssistantChatSession(user_id=current_user.id, title=_make_title(first_user_message))
        db.add(session)
        db.flush()
    last_user = payload.messages[-1]
    db.add(AssistantChatMessage(session_id=session.id, role="user", content=last_user.content))
    db.add(AssistantChatMessage(session_id=session.id, role="assistant", content=reply))
    session.updated_at = datetime.now(UTC)
    db.commit()

    return ChatResponse(session_id=session.id, reply=reply)


@router.get("/chat/sessions", response_model=list[ChatSessionSummary])
def list_chat_sessions(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> list[ChatSessionSummary]:
    sessions = db.scalars(
        select(AssistantChatSession)
        .where(AssistantChatSession.user_id == current_user.id)
        .order_by(AssistantChatSession.updated_at.desc())
    ).all()
    return [_session_summary(session) for session in sessions]


@router.get("/chat/sessions/{session_id}", response_model=ChatSessionDetail)
def get_chat_session(
    session_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> ChatSessionDetail:
    session = _owned_session(db, current_user.id, session_id)
    rows = db.scalars(
        select(AssistantChatMessage)
        .where(AssistantChatMessage.session_id == session.id)
        .order_by(AssistantChatMessage.created_at.asc(), AssistantChatMessage.id.asc())
    ).all()
    summary = _session_summary(session)
    return ChatSessionDetail(
        **summary.model_dump(),
        messages=[ChatMessage(role=row.role, content=row.content[:MAX_MESSAGE_CHARACTERS]) for row in rows],
    )


@router.patch("/chat/sessions/{session_id}", response_model=ChatSessionSummary)
def rename_chat_session(
    session_id: int,
    payload: ChatTitleRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> ChatSessionSummary:
    session = _owned_session(db, current_user.id, session_id)
    session.title = payload.title.strip()
    session.updated_at = datetime.now(UTC)
    db.commit()
    db.refresh(session)
    return _session_summary(session)


@router.delete(
    "/chat/sessions/{session_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    response_model=None,
    response_class=Response,
)
def delete_chat_session(
    session_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Response:
    session = _owned_session(db, current_user.id, session_id)
    db.execute(delete(AssistantChatMessage).where(AssistantChatMessage.session_id == session.id))
    db.delete(session)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
