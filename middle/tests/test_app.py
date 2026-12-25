from __future__ import annotations

import asyncio
import copy
import json
import threading
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient

try:
    from middle import app as middle_app, resolution
except ImportError:
    import app as middle_app
    import resolution


def response(code, **body):
    return resolution.BackendResponse(code, body)


def parse_sse(text: str) -> list[tuple[str, dict]]:
    events: list[tuple[str, dict]] = []
    for block in text.replace("\r\n", "\n").split("\n\n"):
        if not block.strip():
            continue
        event_name = ""
        data_lines = []
        for line in block.split("\n"):
            if line.startswith("event:"):
                event_name = line[len("event:"):].strip()
            elif line.startswith("data:"):
                data_lines.append(line[len("data:"):].strip())
        events.append((event_name, json.loads("\n".join(data_lines))))
    return events


class FakeStream:
    def __init__(self, chunks, *, error=None):
        self._chunks = list(chunks)
        self._error = error
        self.closed = False

    def __iter__(self):
        for item in self._chunks:
            yield item
        if self._error is not None:
            raise self._error

    def close(self):
        self.closed = True


def stream_chunk(*, content=None, reasoning_content=None, tool_calls=None):
    return SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(
        content=content, reasoning_content=reasoning_content, tool_calls=tool_calls,
    ))])


def tool_delta(index, *, call_id=None, name=None, arguments=None):
    return SimpleNamespace(
        index=index,
        id=call_id,
        type="function" if call_id else None,
        function=SimpleNamespace(name=name, arguments=arguments),
    )


class BackendFixture:
    """Fake REST persistence outlives middle-layer assistant instances."""
    def __init__(self):
        self.sessions = {}
        self.tokens = {"token": "alice", "other": "bob"}
        self.calls = []
        self.save_user_failure = None
        self.save_assistant_failure = None

    def request(self, method, path, *, json_body=None, access_token=None, query=None):
        self.calls.append((method, path, copy.deepcopy(json_body), access_token))
        user = self.tokens.get(access_token)
        if not user:
            return response(401, error={"code": "TOKEN_REVOKED"})
        if path == "/api/auth/me":
            return response(200, data={"user": {"id": user}})
        if path == "/api/airports/search":
            return response(200, data={"airports": [{"iataCode": "PEK"}]})
        if path == "/api/bookings":
            return response(201, data={"booking": {"bookingReference": "BK123"}})
        if path.startswith("/api/bookings/") and path.endswith("/cancel"):
            return response(200, data={"booking": {"id": path.split("/")[3], "status": "CANCELLED"}})
        if path == "/api/sessions":
            if method == "GET":
                return response(200, data={"sessions": [
                    {key: value for key, value in item.items() if key not in {"user", "messages"}}
                    for item in self.sessions.values() if item["user"] == user
                ]})
            session_id = json_body["sessionId"]
            existing = self.sessions.get(session_id)
            if existing and existing["user"] != user:
                return response(409, error={"code": "SESSION_ID_CONFLICT"})
            if not existing:
                self.sessions[session_id] = {
                    "sessionId": session_id, "title": "New conversation",
                    "user": user, "messages": [], "createdAt": "2026-09-20T00:00:00Z",
                    "updatedAt": "2026-09-20T00:00:00Z", "lastAccess": "2026-09-20T00:00:00Z",
                }
            return response(200 if existing else 201, data={"session": {}}, meta={"alreadyExists": bool(existing)})
        parts = path.split("/")
        session = self.sessions.get(parts[3])
        if not session or session["user"] != user:
            if method == "DELETE":
                return response(204)
            return response(404, error={"code": "SESSION_NOT_FOUND"})
        if method == "DELETE":
            del self.sessions[parts[3]]
            return response(204)
        if method == "GET":
            return response(200, data={"session": copy.deepcopy({
                key: value for key, value in session.items() if key != "user"
            })})
        if len(parts) == 5 and parts[4] == "messages":
            role = json_body["role"]
            if role == "user":
                if self.save_user_failure == "connection":
                    raise resolution.BackendConnectionError("user save unavailable")
                seq = len(session["messages"]) + 1
                msg = {
                    "id": str(uuid.uuid4()),
                    "sequence": seq,
                    "role": "user",
                    "content": json_body["content"].strip(),
                    "createdAt": "2026-09-20T00:00:01Z",
                }
                if seq == 1:
                    session["title"] = msg["content"][:80]
                session["messages"].append(msg)
                return response(201, data={"message": copy.deepcopy(msg)})
            if role == "assistant":
                if self.save_assistant_failure == "connection":
                    raise resolution.BackendConnectionError("assistant save unavailable")
                llm_messages = copy.deepcopy(json_body["llmMessages"])
                functions = {
                    call["id"]: call["function"]["name"] for item in llm_messages
                    for call in item.get("tool_calls") or []
                }
                msg = {
                    "id": str(uuid.uuid4()),
                    "sequence": len(session["messages"]) + 1,
                    "role": "assistant",
                    "content": llm_messages[-1]["content"].strip(),
                    "events": [
                        {"tool": functions[item["tool_call_id"]], "result": json.loads(item["content"])}
                        for item in llm_messages if item["role"] == "tool"
                    ],
                    "llmMessages": llm_messages,
                    "createdAt": "2026-09-20T00:00:02Z",
                }
                session["messages"].append(msg)
                return response(201, data={"message": copy.deepcopy(msg)})
        return response(404, error={"code": "ROUTE_NOT_FOUND"})


class StreamingChatTests(unittest.TestCase):
    def setUp(self):
        self.rest = BackendFixture()
        self.backend_patch = patch.object(resolution.BackendClient, "_request", side_effect=self.rest.request)
        self.backend_patch.start()
        self.addCleanup(self.backend_patch.stop)
        self.model = Mock()
        self.model.create.side_effect = lambda **_kwargs: FakeStream([
            stream_chunk(reasoning_content="private reasoning"),
            stream_chunk(content="Do"),
            stream_chunk(content="ne"),
        ])
        self.assistant = resolution.FlightBookingAssistant(
            deepseek_client=SimpleNamespace(chat=SimpleNamespace(completions=self.model)),
            tool_executor=resolution.ToolExecutor(resolution.BackendClient("http://backend")),
        )
        self.assistant_patch = patch.object(middle_app, "_assistant", self.assistant)
        self.assistant_patch.start()
        self.addCleanup(self.assistant_patch.stop)
        self.client = TestClient(middle_app.app)
        self.addCleanup(self.client.close)
        self.session_id = str(uuid.uuid4())
        self.request_id = str(uuid.uuid4())
        self.headers = {"Authorization": "Bearer token"}

    def post(self, *, request_id=None, message="Find airports", headers=None):
        return self.client.post("/api/chat", headers=headers or self.headers, json={
            "sessionId": self.session_id, "requestId": request_id or self.request_id, "message": message,
        })

    def messages(self):
        return self.rest.sessions[self.session_id]["messages"]

    def tool_stream(self, name="search_airports", arguments='{"query":"Beijing","match":"fuzzy"}'):
        return FakeStream([
            stream_chunk(reasoning_content="Look up exact airport IDs."),
            stream_chunk(tool_calls=[tool_delta(0, call_id="call-1", name=name, arguments=arguments[:10])]),
            stream_chunk(tool_calls=[tool_delta(0, arguments=arguments[10:])]),
        ])

    def test_streams_tool_start_deltas_and_done_persisting_user_before_and_assistant_after(self):
        def model_call(**kwargs):
            # User message is already persisted before the model runs; assistant is not yet saved.
            self.assertEqual([item["role"] for item in self.messages()], ["user"])
            self.assertNotIn("Bearer token", json.dumps(resolution.serialize_messages(kwargs["messages"])))
            if self.model.create.call_count == 1:
                return self.tool_stream()
            return FakeStream([stream_chunk(content="Found "), stream_chunk(content="PEK.")])

        self.model.create.side_effect = model_call
        result = self.post()
        self.assertEqual(result.status_code, 200, result.text)
        self.assertTrue(result.headers["content-type"].startswith("text/event-stream"))
        self.assertEqual(result.headers["x-accel-buffering"], "no")
        events = parse_sse(result.text)
        self.assertEqual([name for name, _ in events], ["tool_start", "delta", "delta", "done"])
        self.assertEqual(events[0][1], {"tool": "search_airports"})
        self.assertEqual(events[1][1], {"content": "Found "})
        self.assertEqual(events[2][1], {"content": "PEK."})
        self.assertEqual(events[3][1]["createdAt"], "2026-09-20T00:00:02Z")
        self.assertEqual(events[3][1]["events"][0]["tool"], "search_airports")

        stored = self.messages()
        self.assertEqual([item["role"] for item in stored], ["user", "assistant"])
        self.assertEqual(stored[0]["content"], "Find airports")
        self.assertEqual(stored[1]["content"], "Found PEK.")
        self.assertEqual(
            [item["role"] for item in stored[1]["llmMessages"]],
            ["assistant", "tool", "assistant"],
        )
        self.assertEqual(stored[1]["llmMessages"][0]["reasoning_content"], "Look up exact airport IDs.")
        self.assertEqual(len(middle_app._session_locks), 0)

    def test_next_message_restores_full_llm_context_and_skips_unanswered_user_messages(self):
        # First request fails mid-stream: user message remains in DB without an assistant reply.
        self.model.create.side_effect = lambda **_kwargs: FakeStream(
            [], error=resolution.AssistantResponseError("Provider stopped")
        )
        failed = self.post(request_id=str(uuid.uuid4()), message="Interrupted question")
        self.assertEqual(failed.status_code, 200)
        failed_events = parse_sse(failed.text)
        self.assertEqual(failed_events, [("error", {"code": "AI_RESPONSE_ERROR", "message": "Provider stopped"})])
        self.assertEqual([item["role"] for item in self.messages()], ["user"])

        # Second request succeeds and skips the unanswered first user message when calling DeepSeek.
        observed_second = []

        def second_call(**kwargs):
            observed_second.append(copy.deepcopy(kwargs["messages"]))
            if len(observed_second) == 1:
                return self.tool_stream()
            return FakeStream([stream_chunk(content="Use PEK.")])

        self.model.create.side_effect = second_call
        ok = self.post(request_id=str(uuid.uuid4()), message="Find Beijing airports")
        self.assertEqual([name for name, _ in parse_sse(ok.text)], ["tool_start", "delta", "done"])
        self.assertEqual([m["role"] for m in observed_second[0]], ["system", "user"])
        self.assertEqual(observed_second[0][1]["content"], "Find Beijing airports")

        # Third request restores the second turn's full assistant/tool llmMessages.
        observed_third = []

        def third_call(**kwargs):
            observed_third.extend(copy.deepcopy(kwargs["messages"]))
            return FakeStream([stream_chunk(content="Confirmed.")])

        self.model.create.side_effect = third_call
        followup = self.post(request_id=str(uuid.uuid4()), message="Use the first one")
        self.assertEqual([name for name, _ in parse_sse(followup.text)], ["delta", "done"])
        self.assertEqual(
            [m["role"] for m in observed_third],
            ["system", "user", "assistant", "tool", "assistant", "user"],
        )
        self.assertEqual(observed_third[-1]["content"], "Use the first one")

    def test_mid_stream_failure_after_write_tool_warns_user_to_check_trips_and_skips_assistant_save(self):
        for tool_name, arguments in [
            ("create_booking", '{"flight_id":"507f1f77bcf86cd799439011","seat_count":1}'),
            ("cancel_booking", '{"booking_id":"507f1f77bcf86cd799439022"}'),
        ]:
            with self.subTest(tool=tool_name):
                self.session_id = str(uuid.uuid4())
                streams = iter([
                    self.tool_stream(tool_name, arguments),
                    FakeStream([], error=resolution.AssistantResponseError("Summary failed")),
                ])
                self.model.create.side_effect = lambda **_kwargs: next(streams)
                res = self.post(request_id=str(uuid.uuid4()))
                events = parse_sse(res.text)
                self.assertEqual([name for name, _ in events], ["tool_start", "error"])
                self.assertIn("My trips", events[-1][1]["message"])
                # Only user message is persisted; partial assistant is discarded.
                self.assertEqual([item["role"] for item in self.messages()], ["user"])

    def test_client_abort_discards_partial_assistant_closes_upstream_and_releases_lock(self):
        upstream = FakeStream([stream_chunk(content="Part 1"), stream_chunk(content="Part 2")])
        self.model.create.side_effect = lambda **_kwargs: upstream

        # Exercise the streaming generator directly so abort happens deterministically after chunk 1.
        streaming_response = middle_app.chat(
            middle_app.ChatRequest(
                message="Long answer",
                sessionId=uuid.UUID(self.session_id),
                requestId=uuid.UUID(self.request_id),
            ),
            user_id="alice",
            token="token",
            backend=resolution.BackendClient("http://backend"),
        )
        async def consume_one_and_abort():
            gen = streaming_response.body_iterator
            first_chunk = await gen.__anext__()
            self.assertIn("Part 1", first_chunk)
            # Lock is still held while the stream is open.
            self.assertEqual(len(middle_app._session_locks), 1)
            await gen.aclose()

        asyncio.run(consume_one_and_abort())

        self.assertTrue(upstream.closed)
        # Option 1: only user message stays in DB; partial assistant output is not saved.
        self.assertEqual([item["role"] for item in self.messages()], ["user"])
        self.assertEqual(len(middle_app._session_locks), 0)

    def test_pre_stream_backend_error_returns_503_and_releases_lock(self):
        self.rest.save_user_failure = "connection"
        failed = self.post()
        self.assertEqual(failed.status_code, 503)
        self.assertEqual(failed.json()["detail"]["code"], "BACKEND_UNAVAILABLE")
        self.assertEqual(len(middle_app._session_locks), 0)

    def test_session_restoration_hides_internal_fields_and_delete_uses_backend(self):
        self.assertEqual(self.post().status_code, 200)
        listing = self.client.get("/api/chat/sessions", headers=self.headers)
        self.assertEqual(listing.json()["data"]["sessions"][0]["sessionId"], self.session_id)
        detail = self.client.get(f"/api/chat/sessions/{self.session_id}", headers=self.headers)
        msgs = detail.json()["data"]["session"]["messages"]
        self.assertEqual(len(msgs), 2)
        self.assertEqual(set(msgs[0]), {"id", "role", "content", "createdAt"})
        self.assertEqual(set(msgs[1]), {"id", "role", "content", "events", "createdAt"})
        self.assertNotIn("sequence", json.dumps(msgs))
        self.assertNotIn("llmMessages", json.dumps(msgs))
        self.assertNotIn("private reasoning", detail.text)
        self.assertEqual(self.client.delete(f"/api/chat/{self.session_id}", headers=self.headers).status_code, 204)
        self.assertNotIn(self.session_id, self.rest.sessions)
        self.assertEqual(self.client.get(f"/api/chat/sessions/{self.session_id}", headers=self.headers).status_code, 404)

    def test_authentication_and_ownership_apply_to_chat_restore_and_delete(self):
        self.assertEqual(self.post().status_code, 200)
        routes = [("get", "/api/chat/sessions"), ("get", f"/api/chat/sessions/{self.session_id}"),
                  ("delete", f"/api/chat/{self.session_id}")]
        for method, route in routes:
            self.assertEqual(getattr(self.client, method)(route).status_code, 401)
        other = {"Authorization": "Bearer other"}
        self.assertEqual(self.post(headers=other).status_code, 409)
        self.assertEqual(self.client.get("/api/chat/sessions", headers=other).json()["data"]["sessions"], [])
        self.assertEqual(self.client.get(f"/api/chat/sessions/{self.session_id}", headers=other).status_code, 404)
        self.assertEqual(self.client.delete(f"/api/chat/{self.session_id}", headers=other).status_code, 204)
        self.assertIn(self.session_id, self.rest.sessions)
        self.rest.tokens.pop("token")
        self.assertEqual(self.post().status_code, 401)
        for method, route in routes:
            self.assertEqual(getattr(self.client, method)(route, headers=self.headers).status_code, 401)

    def test_session_lock_serializes_concurrent_streams_and_releases_locks(self):
        entered, release = threading.Event(), threading.Event()
        second_seen_history = []
        call_index = 0

        def reply(**kwargs):
            nonlocal call_index
            call_index += 1
            if call_index == 1:
                entered.set()
                self.assertTrue(release.wait(5))
                return FakeStream([stream_chunk(content="First reply")])
            second_seen_history.extend(copy.deepcopy(kwargs["messages"]))
            return FakeStream([stream_chunk(content="Second reply")])

        self.model.create.side_effect = reply
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.post, request_id=str(uuid.uuid4()), message="First question")
            self.assertTrue(entered.wait(5))
            second = pool.submit(self.post, request_id=str(uuid.uuid4()), message="Second question")
            release.set()
            responses = [first.result(timeout=10), second.result(timeout=10)]
        self.assertEqual([item.status_code for item in responses], [200, 200])
        self.assertEqual(len(self.messages()), 4)
        self.assertTrue(any(item.get("content") == "First reply" for item in second_seen_history))
        self.assertEqual(len(middle_app._session_locks), 0)


if __name__ == "__main__":
    unittest.main()
