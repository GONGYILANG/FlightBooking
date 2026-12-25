"""FastAPI streaming chat orchestration backed by the Node.js Session and Message APIs."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import threading
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, AsyncIterator, Iterator
from weakref import WeakValueDictionary

import anyio
from dotenv import load_dotenv
from fastapi import Depends, FastAPI, HTTPException, Response, Security
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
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


_assistant: FlightBookingAssistant | None = None
_assistant_lock = threading.Lock()
# Locks are process-local; use one worker/replica to serialize writes per session.
_session_locks: WeakValueDictionary = WeakValueDictionary()
_session_locks_guard = threading.Lock()


def _get_session_lock(user_id: str, session_id: str) -> threading.Lock:
    with _session_locks_guard:
        return _session_locks.setdefault((user_id, session_id), threading.Lock())


@contextmanager
def session_lock(user_id: str, session_id: str):
    """Keep only execution locks in memory; release entries after the last waiter."""
    lock = _get_session_lock(user_id, session_id)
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
    description="Streaming natural-language chat orchestration for the FlightBooking REST API.",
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


_STREAM_END = object()


def _next_or_end(iterator: Iterator[Any]) -> Any:
    try:
        return next(iterator)
    except StopIteration:
        return _STREAM_END


def sse_event(event: str, data: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False, separators=(',', ':'))}\n\n"


def has_succeeded_write_tool(messages: list[dict[str, Any]]) -> bool:
    """Return True if a booking create/cancel tool succeeded during this reply."""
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


def build_llm_history(
    assistant: FlightBookingAssistant,
    saved_messages: list[dict[str, Any]],
) -> list[Any]:
    """Reconstruct alternating user/assistant history, skipping unanswered user prompts."""
    history = assistant.new_history()
    pending_user: dict[str, Any] | None = None
    for item in saved_messages:
        if item["role"] == "user":
            pending_user = {"role": "user", "content": item["content"]}
        elif item["role"] == "assistant":
            if pending_user is not None:
                history.append(pending_user)
                pending_user = None
            llm_messages = item.get("llmMessages") or [
                {"role": "assistant", "content": item["content"]}
            ]
            history.extend(llm_messages)
    return history


@app.post("/api/chat")
def chat(
    request: ChatRequest, user_id: str = Depends(current_user_id),
    token: str = Depends(require_token), backend: BackendClient = Depends(get_backend),
) -> StreamingResponse:
    session_id = str(request.session_id or uuid.uuid4())
    request_id = str(request.request_id or uuid.uuid4())
    message = request.message.strip()
    if not message:
        raise HTTPException(422, detail={
            "code": "EMPTY_MESSAGE", "message": "message cannot be blank",
            "sessionId": session_id, "requestId": request_id,
        })
    try:
        assistant = get_assistant()
    except ConfigurationError as error:
        raise HTTPException(503, detail={
            "code": "MIDDLE_LAYER_NOT_CONFIGURED", "message": str(error),
            "sessionId": session_id, "requestId": request_id,
        }) from error

    # Hold lock in a mutable list so exception tracebacks and closures never pin it after release.
    lock_holder = [_get_session_lock(user_id, session_id)]
    lock_holder[0].acquire()

    def release_lock() -> None:
        if lock_holder:
            lock_holder.pop().release()

    try:
        backend_result(backend.create_session(session_id, token))
        session = backend_result(backend.get_session(session_id, token))["data"]["session"]
        saved_messages = session["messages"]
        backend_result(backend.append_user_message(session_id, message, token))
    except BackendConnectionError as error:
        release_lock()
        raise HTTPException(503, detail={
            "code": "BACKEND_UNAVAILABLE", "message": "The booking service is unavailable",
            "sessionId": session_id, "requestId": request_id,
        }) from error
    except HTTPException as error:
        release_lock()
        error.detail = {**error.detail, "sessionId": session_id, "requestId": request_id}
        raise
    except BaseException:
        release_lock()
        raise

    history = build_llm_history(assistant, saved_messages)
    assistant_start = len(history) + 1

    async def event_stream() -> AsyncIterator[str]:
        stream_gen = assistant.respond_stream(
            history, message, access_token=token, request_id=request_id
        )
        try:
            while True:
                item = await anyio.to_thread.run_sync(_next_or_end, stream_gen)
                if item is _STREAM_END:
                    break
                if item["type"] == "tool_start":
                    yield sse_event("tool_start", {"tool": item["tool"]})
                elif item["type"] == "delta":
                    yield sse_event("delta", {"content": item["content"]})

            llm_messages = serialize_messages(history[assistant_start:])
            saved = await anyio.to_thread.run_sync(
                lambda: backend_result(
                    backend.append_assistant_message(session_id, llm_messages, token)
                )["data"]["message"]
            )
            yield sse_event("done", {
                "events": saved.get("events", []),
                "createdAt": saved["createdAt"],
            })
        except (asyncio.CancelledError, GeneratorExit):
            # Client aborted or clicked Stop: do not persist partial assistant output.
            raise
        except Exception as error:
            llm_messages = serialize_messages(history[assistant_start:])
            if isinstance(error, (AssistantResponseError, ToolLoopLimitError)):
                code, explanation = "AI_RESPONSE_ERROR", str(error)
            elif isinstance(error, BackendConnectionError):
                code, explanation = "BACKEND_UNAVAILABLE", "The booking service is unavailable"
            elif isinstance(error, HTTPException):
                detail = error.detail if isinstance(error.detail, dict) else {}
                code = detail.get("code", "BACKEND_ERROR")
                explanation = detail.get("message", "The request could not be completed")
            else:
                LOGGER.exception("DeepSeek streaming request failed")
                code, explanation = (
                    "AI_PROVIDER_UNAVAILABLE",
                    "The AI provider could not complete the request",
                )
            if has_succeeded_write_tool(llm_messages):
                explanation = (
                    "Your booking action completed, but I could not generate a summary. "
                    "Please check My trips."
                )
            yield sse_event("error", {"code": code, "message": explanation})
        finally:
            try:
                stream_gen.close()
            except ValueError:
                pass
            release_lock()

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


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
    # UI restoration exposes public message fields only (never sequence, reasoning, or raw tool args).
    public_messages = []
    for item in session["messages"]:
        msg: dict[str, Any] = {
            "id": item["id"],
            "role": item["role"],
            "content": item["content"],
            "createdAt": item["createdAt"],
        }
        if item["role"] == "assistant":
            msg["events"] = item.get("events", [])
        public_messages.append(msg)
    return {"data": {"session": {**session, "messages": public_messages}}}


@app.delete("/api/chat/{session_id}", status_code=204)
def delete_session(
    session_id: uuid.UUID, user_id: str = Depends(current_user_id),
    token: str = Depends(require_token), backend: BackendClient = Depends(get_backend),
) -> Response:
    with session_lock(user_id, str(session_id)):
        backend_result(backend.delete_session(str(session_id), token))
    return Response(status_code=204)
