"""FastAPI chat orchestration backed by the Node.js Session and Turn APIs."""

from __future__ import annotations

import json
import logging
import os
import threading
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any
from weakref import WeakValueDictionary

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, HTTPException, Response, Security
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, ConfigDict, Field

try:
    from .resolution import (
        AssistantResponseError, BackendClient, BackendConnectionError,
        BackendResponse, ConfigurationError, FlightBookingAssistant,
        ToolLoopLimitError, build_assistant_from_env, serialize_messages,
    )
except ImportError:  # Supports "uvicorn app:app" from the middle directory.
    from resolution import (
        AssistantResponseError, BackendClient, BackendConnectionError,
        BackendResponse, ConfigurationError, FlightBookingAssistant,
        ToolLoopLimitError, build_assistant_from_env, serialize_messages,
    )

load_dotenv(Path(__file__).with_name(".env"))
LOGGER = logging.getLogger(__name__)
WRITE_TOOLS = frozenset({"create_booking", "cancel_booking"})


class ChatRequest(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    message: str = Field(min_length=1, max_length=4000)
    session_id: uuid.UUID | None = Field(default=None, alias="sessionId")
    request_id: uuid.UUID | None = Field(default=None, alias="requestId")


class ChatResponse(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    session_id: uuid.UUID = Field(alias="sessionId")
    request_id: uuid.UUID = Field(alias="requestId")
    message: str
    events: list[dict[str, Any]] = Field(default_factory=list)


_assistant: FlightBookingAssistant | None = None
_assistant_lock = threading.Lock()
# Locks are process-local; use one worker/replica to serialize writes per session.
_session_locks: WeakValueDictionary = WeakValueDictionary()
_session_locks_guard = threading.Lock()


@contextmanager
def session_lock(user_id: str, session_id: str):
    """Keep only execution locks in memory; release entries after the last waiter."""
    with _session_locks_guard:
        lock = _session_locks.setdefault((user_id, session_id), threading.Lock())
    with lock:
        yield


def get_assistant() -> FlightBookingAssistant:
    global _assistant
    if _assistant is None:
        with _assistant_lock:
            if _assistant is None:
                _assistant = build_assistant_from_env()
    return _assistant


def get_backend() -> BackendClient:
    try:
        return BackendClient(
            os.getenv("BACKEND_BASE_URL", "http://localhost:3000"),
            timeout_seconds=float(os.getenv("BACKEND_TIMEOUT_SECONDS", "10")),
        )
    except (ValueError, ConfigurationError) as error:
        raise HTTPException(503, detail={
            "code": "BACKEND_UNAVAILABLE", "message": "The booking service is unavailable",
        }) from error


def backend_result(response: BackendResponse) -> dict[str, Any]:
    if not 200 <= response.status_code < 300:
        raise HTTPException(response.status_code, detail=response.body.get("error", {}))
    return response.body


bearer_scheme = HTTPBearer(
    bearerFormat="JWT", auto_error=False,
    description="JWT returned by the Node.js /api/auth/login endpoint",
)


def require_token(
    credentials: HTTPAuthorizationCredentials | None = Security(bearer_scheme),
) -> str:
    if credentials is None:
        raise HTTPException(401, detail={
            "code": "AUTH_REQUIRED", "message": "Sign in to use the assistant",
        })
    return credentials.credentials


def current_user_id(
    token: str = Depends(require_token), backend: BackendClient = Depends(get_backend),
) -> str:
    """Revalidate before processing, restoring, or deleting a conversation."""
    return backend_result(backend.get_me(token))["data"]["user"]["id"]


app = FastAPI(
    title="Flight Booking AI Middle Layer", version="0.1.0",
    description="Natural-language chat orchestration for the FlightBooking REST API.",
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=[os.getenv("CORS_ORIGINS", "http://localhost:5173")],
    allow_credentials=True,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)


@app.exception_handler(BackendConnectionError)
async def backend_unavailable(_request, _error):
    return JSONResponse(status_code=503, content={"detail": {
        "code": "BACKEND_UNAVAILABLE", "message": "The booking service is unavailable",
    }})


@app.get("/health")
def health() -> dict[str, Any]:
    try:
        response = get_backend().health()
        backend = {"reachable": True, "status": response.status_code, "body": response.body}
    except (HTTPException, BackendConnectionError):
        backend = {"reachable": False, "message": "The booking service is unavailable"}
    return {"status": "ok", "backend": backend}


def has_succeeded_write_tool(messages: list[dict[str, Any]]) -> bool:
    """Return True if a booking create/cancel tool succeeded during this turn."""
    tool_names: dict[str, str] = {}
    for message in messages:
        for call in message.get("tool_calls") or []:
            call_id = call.get("id")
            name = (call.get("function") or {}).get("name")
            if call_id and name:
                tool_names[call_id] = name
        if message.get("role") != "tool":
            continue
        if tool_names.get(message.get("tool_call_id")) not in WRITE_TOOLS:
            continue
        try:
            result = json.loads(message.get("content") or "")
        except (TypeError, json.JSONDecodeError):
            continue
        if isinstance(result, dict) and result.get("ok") is True:
            return True
    return False


def process_chat(
    backend: BackendClient, token: str, session_id: str, request_id: str, message: str,
) -> ChatResponse:
    session_response = backend.get_session(session_id, token)
    if session_response.status_code == 404:
        session_exists = False
        turns: list[dict[str, Any]] = []
    else:
        session_exists = True
        turns = backend_result(session_response)["data"]["session"]["turns"]
        if any(turn["turnId"] == request_id for turn in turns):
            raise HTTPException(409, detail={
                "code": "TURN_ID_CONFLICT",
                "message": "requestId was already used in this session",
            })

    try:
        assistant = get_assistant()
    except ConfigurationError as error:
        raise HTTPException(503, detail={
            "code": "MIDDLE_LAYER_NOT_CONFIGURED", "message": str(error),
        }) from error

    history = assistant.new_history()
    for previous in turns:
        history.extend(previous["messages"])
    original_length = len(history)

    try:
        assistant.respond(history, message, access_token=token, request_id=request_id)
    except Exception as error:
        turn_messages = serialize_messages(history[original_length:])
        if isinstance(error, (AssistantResponseError, ToolLoopLimitError)):
            code, explanation = "AI_RESPONSE_ERROR", str(error)
        else:
            LOGGER.exception("DeepSeek request failed")
            code, explanation = "AI_PROVIDER_UNAVAILABLE", "The AI provider could not complete the request"
        if has_succeeded_write_tool(turn_messages):
            explanation = (
                "Your booking action completed, but I could not generate a summary. "
                "Please check My trips."
            )
        raise HTTPException(502, detail={"code": code, "message": explanation}) from error

    if not session_exists:
        backend_result(backend.create_session(session_id, token))
    saved = backend_result(
        backend.save_turn(
            session_id, request_id, serialize_messages(history[original_length:]), token,
        )
    )["data"]["turn"]
    return ChatResponse(
        sessionId=session_id,
        requestId=saved["turnId"],
        message=saved["view"]["assistantMessage"],
        events=saved["view"]["events"],
    )


@app.post("/api/chat", response_model=ChatResponse)
def chat(
    request: ChatRequest, user_id: str = Depends(current_user_id),
    token: str = Depends(require_token), backend: BackendClient = Depends(get_backend),
) -> ChatResponse:
    session_id = str(request.session_id or uuid.uuid4())
    request_id = str(request.request_id or uuid.uuid4())
    message = request.message.strip()
    if not message:
        raise HTTPException(422, detail={"code": "EMPTY_MESSAGE", "message": "message cannot be blank"})
    try:
        with session_lock(user_id, session_id):
            return process_chat(backend, token, session_id, request_id, message)
    except BackendConnectionError as error:
        raise HTTPException(503, detail={
            "code": "BACKEND_UNAVAILABLE", "message": "The booking service is unavailable",
            "sessionId": session_id, "requestId": request_id,
        }) from error
    except HTTPException as error:
        error.detail = {**error.detail, "sessionId": session_id, "requestId": request_id}
        raise


@app.get("/api/chat/sessions")
def list_sessions(
    _user_id: str = Depends(current_user_id), token: str = Depends(require_token),
    backend: BackendClient = Depends(get_backend),
) -> dict[str, Any]:
    return backend_result(backend.list_sessions(token))


@app.get("/api/chat/sessions/{session_id}")
def get_session(
    session_id: uuid.UUID, _user_id: str = Depends(current_user_id),
    token: str = Depends(require_token), backend: BackendClient = Depends(get_backend),
) -> dict[str, Any]:
    session = backend_result(backend.get_session(str(session_id), token))["data"]["session"]
    # UI restoration exposes saved views, never model reasoning or raw tool arguments.
    fields = ("turnId", "sequence", "view", "createdAt", "updatedAt")
    return {"data": {"session": {
        **session, "turns": [{key: turn[key] for key in fields} for turn in session["turns"]],
    }}}


@app.delete("/api/chat/{session_id}", status_code=204)
def delete_session(
    session_id: uuid.UUID, user_id: str = Depends(current_user_id),
    token: str = Depends(require_token), backend: BackendClient = Depends(get_backend),
) -> Response:
    with session_lock(user_id, str(session_id)):
        backend_result(backend.delete_session(str(session_id), token))
    return Response(status_code=204)
