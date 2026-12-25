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


def resp(code, **body):
    return resolution.BackendResponse(code, body)


def parse_sse(text: str) -> list[tuple[str, dict]]:
    events: list[tuple[str, dict]] = []
    for block in text.replace("\r\n", "\n").split("\n\n"):
        if not block.strip():
            continue
        name, data = "", []
        for line in block.split("\n"):
            if line.startswith("event:"):
                name = line[6:].strip()
            elif line.startswith("data:"):
                data.append(line[5:].strip())
        events.append((name, json.loads("\n".join(data))))
    return events


class FakeStream:
    def __init__(self, chunks, *, error=None):
        self._chunks, self._error, self.closed = list(chunks), error, False

    def __iter__(self):
        yield from self._chunks
        if self._error is not None:
            raise self._error

    def close(self):
        self.closed = True


def chunk(*, content=None, reasoning_content=None, tool_calls=None):
    return SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(
        content=content, reasoning_content=reasoning_content, tool_calls=tool_calls,
    ))])


def tool_delta(index, *, call_id=None, name=None, arguments=None):
    return SimpleNamespace(
        index=index, id=call_id, type="function" if call_id else None,
        function=SimpleNamespace(name=name, arguments=arguments),
    )


class FakeBackend:
    def __init__(self):
        self.sessions = {}
        self.tokens = {"token": "alice", "other": "bob"}
        self.fail_user_save = False

    def request(self, method, path, *, json_body=None, access_token=None, query=None):
        user = self.tokens.get(access_token)
        if not user:
            return resp(401, error={"code": "TOKEN_REVOKED"})
        if path == "/api/auth/me":
            return resp(200, data={"user": {"id": user}})
        if path == "/api/airports/search":
            return resp(200, data={"airports": [{"iataCode": "PEK"}]})
        if path == "/api/bookings":
            return resp(201, data={"booking": {"bookingReference": "BK123"}})
        if path.startswith("/api/bookings/") and path.endswith("/cancel"):
            return resp(200, data={"booking": {"id": path.split("/")[3], "status": "CANCELLED"}})
        if path == "/api/sessions":
            if method == "GET":
                return resp(200, data={"sessions": [
                    {k: v for k, v in s.items() if k not in {"user", "messages"}}
                    for s in self.sessions.values() if s["user"] == user
                ]})
            sid = json_body["sessionId"]
            existing = self.sessions.get(sid)
            if existing and existing["user"] != user:
                return resp(409, error={"code": "SESSION_ID_CONFLICT"})
            if not existing:
                self.sessions[sid] = {
                    "sessionId": sid, "title": "New conversation", "user": user, "messages": [],
                    "createdAt": "2026-09-20T00:00:00Z", "updatedAt": "2026-09-20T00:00:00Z",
                    "lastAccess": "2026-09-20T00:00:00Z",
                }
            return resp(200 if existing else 201, data={"session": {}}, meta={"alreadyExists": bool(existing)})

        parts = path.split("/")
        session = self.sessions.get(parts[3])
        if not session or session["user"] != user:
            return resp(204) if method == "DELETE" else resp(404, error={"code": "SESSION_NOT_FOUND"})
        if method == "DELETE":
            del self.sessions[parts[3]]
            return resp(204)
        if method == "GET":
            return resp(200, data={"session": copy.deepcopy({k: v for k, v in session.items() if k != "user"})})
        if len(parts) == 5 and parts[4] == "messages":
            if json_body["role"] == "user":
                if self.fail_user_save:
                    raise resolution.BackendConnectionError("backend unavailable")
                msg = {
                    "id": str(uuid.uuid4()), "sequence": len(session["messages"]) + 1,
                    "role": "user", "content": json_body["content"].strip(),
                    "createdAt": "2026-09-20T00:00:01Z",
                }
                if msg["sequence"] == 1:
                    session["title"] = msg["content"][:80]
            else:
                llm = copy.deepcopy(json_body["llmMessages"])
                fns = {c["id"]: c["function"]["name"] for m in llm for c in (m.get("tool_calls") or [])}
                msg = {
                    "id": str(uuid.uuid4()), "sequence": len(session["messages"]) + 1,
                    "role": "assistant", "content": llm[-1]["content"].strip(),
                    "events": [{"tool": fns[m["tool_call_id"]], "result": json.loads(m["content"])}
                               for m in llm if m["role"] == "tool"],
                    "llmMessages": llm, "createdAt": "2026-09-20T00:00:02Z",
                }
            session["messages"].append(msg)
            return resp(201, data={"message": copy.deepcopy(msg)})
        return resp(404, error={"code": "ROUTE_NOT_FOUND"})


class StreamingChatTests(unittest.TestCase):
    def setUp(self):
        self.rest = FakeBackend()
        patcher = patch.object(resolution.BackendClient, "_request", side_effect=self.rest.request)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.model = Mock()
        self.model.create.side_effect = lambda **_kw: FakeStream([
            chunk(reasoning_content="private reasoning"), chunk(content="Do"), chunk(content="ne"),
        ])
        self.assistant = resolution.FlightBookingAssistant(
            deepseek_client=SimpleNamespace(chat=SimpleNamespace(completions=self.model)),
            tool_executor=resolution.ToolExecutor(resolution.BackendClient("http://backend")),
        )
        ap = patch.object(middle_app, "_assistant", self.assistant)
        ap.start()
        self.addCleanup(ap.stop)
        self.client = TestClient(middle_app.app)
        self.addCleanup(self.client.close)
        self.session_id = str(uuid.uuid4())
        self.headers = {"Authorization": "Bearer token"}

    def post(self, message="Find airports", headers=None):
        return self.client.post("/api/chat", headers=headers or self.headers, json={
            "sessionId": self.session_id, "requestId": str(uuid.uuid4()), "message": message,
        })

    def messages(self):
        return self.rest.sessions[self.session_id]["messages"]

    def tool_stream(self, name="search_airports", arguments='{"query":"Beijing","match":"fuzzy"}'):
        return FakeStream([
            chunk(reasoning_content="Look up airport."),
            chunk(tool_calls=[tool_delta(0, call_id="call-1", name=name, arguments=arguments[:10])]),
            chunk(tool_calls=[tool_delta(0, arguments=arguments[10:])]),
        ])

    def test_streaming_flow_and_persistence(self):
        def reply(**kwargs):
            self.assertEqual([m["role"] for m in self.messages()], ["user"])
            self.assertNotIn("Bearer token", json.dumps(kwargs["messages"]))
            if self.model.create.call_count == 1:
                return self.tool_stream()
            return FakeStream([chunk(content="Found "), chunk(content="PEK.")])

        self.model.create.side_effect = reply
        res = self.post()
        self.assertEqual(res.status_code, 200)
        self.assertTrue(res.headers["content-type"].startswith("text/event-stream"))
        self.assertEqual(res.headers["x-accel-buffering"], "no")
        events = parse_sse(res.text)
        self.assertEqual([e[0] for e in events], ["tool_start", "delta", "delta", "done"])
        self.assertEqual(events[3][1]["events"][0]["tool"], "search_airports")
        self.assertEqual([m["role"] for m in self.messages()], ["user", "assistant"])
        self.assertEqual([m["role"] for m in self.messages()[1]["llmMessages"]], ["assistant", "tool", "assistant"])

    def test_context_restoration_and_skipping_unanswered_users(self):
        self.model.create.side_effect = lambda **_kw: FakeStream([], error=resolution.AssistantResponseError("Stopped"))
        failed = parse_sse(self.post("Interrupted").text)
        self.assertEqual(failed, [("error", {"code": "AI_RESPONSE_ERROR", "message": "Stopped"})])
        self.assertEqual([m["role"] for m in self.messages()], ["user"])

        seen = []
        def reply(**kwargs):
            seen.append(copy.deepcopy(kwargs["messages"]))
            return self.tool_stream() if len(seen) == 1 else FakeStream([chunk(content="Use PEK.")])

        self.model.create.side_effect = reply
        self.assertEqual([e[0] for e in parse_sse(self.post("Find Beijing").text)], ["tool_start", "delta", "done"])
        self.assertEqual([m["role"] for m in seen[0]], ["system", "user"])
        self.assertEqual(seen[0][1]["content"], "Find Beijing")

        self.post("Use first")
        self.assertEqual([m["role"] for m in seen[-1]], ["system", "user", "assistant", "tool", "assistant", "user"])

    def test_write_tool_failure_warns_to_check_trips(self):
        for tool, args in [
            ("create_booking", '{"flight_id":"507f1f77bcf86cd799439011","seat_count":1}'),
            ("cancel_booking", '{"booking_id":"507f1f77bcf86cd799439022"}'),
        ]:
            with self.subTest(tool=tool):
                self.session_id = str(uuid.uuid4())
                streams = iter([self.tool_stream(tool, args), FakeStream([], error=resolution.AssistantResponseError("Fail"))])
                self.model.create.side_effect = lambda **_kw: next(streams)
                events = parse_sse(self.post().text)
                self.assertEqual([e[0] for e in events], ["tool_start", "error"])
                self.assertIn("My trips", events[-1][1]["message"])
                self.assertEqual([m["role"] for m in self.messages()], ["user"])

    def test_client_abort_closes_upstream_and_skips_assistant_save(self):
        upstream = FakeStream([chunk(content="Part 1"), chunk(content="Part 2")])
        self.model.create.side_effect = lambda **_kw: upstream
        res = middle_app.chat(
            middle_app.ChatRequest(message="Long", sessionId=uuid.UUID(self.session_id), requestId=uuid.uuid4()),
            user_id="alice", token="token", backend=resolution.BackendClient("http://backend"),
        )

        async def abort_after_first():
            self.assertIn("Part 1", await res.body_iterator.__anext__())
            await res.body_iterator.aclose()

        asyncio.run(abort_after_first())
        self.assertTrue(upstream.closed)
        self.assertEqual([m["role"] for m in self.messages()], ["user"])

    def test_restoration_auth_ownership_and_deletion(self):
        self.rest.fail_user_save = True
        self.assertEqual(self.post().status_code, 503)
        self.rest.fail_user_save = False
        self.assertEqual(self.post().status_code, 200)

        detail = self.client.get(f"/api/chat/sessions/{self.session_id}", headers=self.headers)
        msgs = detail.json()["data"]["session"]["messages"]
        self.assertEqual(set(msgs[0]), {"id", "role", "content", "createdAt"})
        self.assertEqual(set(msgs[1]), {"id", "role", "content", "events", "createdAt"})
        self.assertNotIn("private reasoning", detail.text)

        other = {"Authorization": "Bearer other"}
        self.assertEqual(self.client.get("/api/chat/sessions").status_code, 401)
        self.assertEqual(self.post(headers=other).status_code, 409)
        self.assertEqual(self.client.get(f"/api/chat/sessions/{self.session_id}", headers=other).status_code, 404)
        self.assertEqual(self.client.delete(f"/api/chat/{self.session_id}", headers=other).status_code, 204)
        self.assertIn(self.session_id, self.rest.sessions)

        self.assertEqual(self.client.delete(f"/api/chat/{self.session_id}", headers=self.headers).status_code, 204)
        self.assertEqual(self.client.get(f"/api/chat/sessions/{self.session_id}", headers=self.headers).status_code, 404)

    def test_concurrent_requests_serialize_per_session(self):
        entered, release = threading.Event(), threading.Event()
        second_history = []
        calls = 0

        def reply(**kwargs):
            nonlocal calls
            calls += 1
            if calls == 1:
                entered.set()
                self.assertTrue(release.wait(5))
                return FakeStream([chunk(content="First")])
            second_history.extend(copy.deepcopy(kwargs["messages"]))
            return FakeStream([chunk(content="Second")])

        self.model.create.side_effect = reply
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.post, "Q1")
            self.assertTrue(entered.wait(5))
            second = pool.submit(self.post, "Q2")
            release.set()
            self.assertEqual([first.result(timeout=10).status_code, second.result(timeout=10).status_code], [200, 200])
        self.assertEqual(len(self.messages()), 4)
        self.assertTrue(any(m.get("content") == "First" for m in second_history))


if __name__ == "__main__":
    unittest.main()
