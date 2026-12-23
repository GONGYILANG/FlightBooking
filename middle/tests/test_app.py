from __future__ import annotations

import copy
import json
import threading
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient
from openai.types.chat import ChatCompletionMessage

try:
    from middle import app as middle_app, resolution
except ImportError:
    import app as middle_app
    import resolution


def response(code, **body):
    return resolution.BackendResponse(code, body)


class BackendFixture:
    """Fake REST persistence outlives middle-layer assistant instances."""
    def __init__(self):
        self.sessions = {}
        self.tokens = {"token": "alice", "other": "bob"}
        self.calls = []
        self.save_failure = None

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
                    {key: value for key, value in item.items() if key not in {"user", "turns"}}
                    for item in self.sessions.values() if item["user"] == user
                ]})
            session_id = json_body["sessionId"]
            existing = self.sessions.get(session_id)
            if existing and existing["user"] != user:
                return response(409, error={"code": "SESSION_ID_CONFLICT"})
            if not existing:
                self.sessions[session_id] = {
                    "sessionId": session_id, "title": "New conversation",
                    "user": user, "turns": [], "createdAt": "2026-09-20T00:00:00Z",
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
        if len(parts) == 5 and parts[4] == "turns":
            if self.save_failure == "connection":
                raise resolution.BackendConnectionError("save unavailable")
            if isinstance(self.save_failure, int):
                return response(self.save_failure, error={"code": "SAVE_ERROR"})
            turn_id = json_body["turnId"]
            if any(turn["turnId"] == turn_id for turn in session["turns"]):
                return response(409, error={"code": "TURN_ID_CONFLICT"})
            messages = copy.deepcopy(json_body["messages"])
            functions = {
                call["id"]: call["function"]["name"] for message in messages
                for call in message.get("tool_calls") or []
            }
            last = messages[-1]
            turn = {
                "turnId": turn_id,
                "sequence": len(session["turns"]) + 1,
                "messages": messages,
                "view": {
                    "userMessage": messages[0]["content"],
                    "assistantMessage": last["content"],
                    "events": [
                        {"tool": functions[message["tool_call_id"]], "result": json.loads(message["content"])}
                        for message in messages if message["role"] == "tool"
                    ],
                },
                "createdAt": "2026-09-20T00:00:00Z",
                "updatedAt": "2026-09-20T00:00:00Z",
            }
            if turn["sequence"] == 1:
                session["title"] = turn["view"]["userMessage"][:80]
            session["turns"].append(turn)
            return response(201, data={"turn": copy.deepcopy(turn)})
        return response(404, error={"code": "ROUTE_NOT_FOUND"})


class ChatPersistenceTests(unittest.TestCase):
    def setUp(self):
        self.rest = BackendFixture()
        self.backend_patch = patch.object(resolution.BackendClient, "_request", side_effect=self.rest.request)
        self.backend_patch.start()
        self.addCleanup(self.backend_patch.stop)
        self.model = Mock()
        self.model.create.return_value = SimpleNamespace(choices=[SimpleNamespace(
            message=ChatCompletionMessage(role="assistant", content="Done", reasoning_content="private reasoning"),
        )])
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

    def post(self, *, request_id=None, message="Find airports"):
        return self.client.post("/api/chat", headers=self.headers, json={
            "sessionId": self.session_id, "requestId": request_id or self.request_id, "message": message,
        })

    def turns(self):
        return self.rest.sessions[self.session_id]["turns"]

    def tool_completion(self, name="search_airports", arguments='{"query":"Beijing","match":"fuzzy"}'):
        return SimpleNamespace(choices=[SimpleNamespace(message=ChatCompletionMessage(
            role="assistant", content=None, reasoning_content="Look up exact airport IDs.",
            tool_calls=[{"id": "call-1", "type": "function", "function": {"name": name, "arguments": arguments}}],
        ))])

    def test_turn_is_persisted_only_after_model_completes_with_derived_events(self):
        final = self.model.create.return_value
        def model_call(**kwargs):
            self.assertNotIn(self.session_id, self.rest.sessions)
            self.assertNotIn("Bearer token", json.dumps(resolution.serialize_messages(kwargs["messages"])))
            return self.tool_completion() if self.model.create.call_count == 1 else final
        self.model.create.side_effect = model_call
        result = self.post()
        self.assertEqual(result.status_code, 200, result.text)
        body = result.json()
        self.assertNotIn("replayed", body)
        turn = self.turns()[0]
        self.assertEqual([item["role"] for item in turn["messages"]], ["user", "assistant", "tool", "assistant"])
        self.assertEqual(turn["messages"][1]["reasoning_content"], "Look up exact airport IDs.")
        self.assertEqual(turn["messages"][2]["tool_call_id"], "call-1")
        self.assertEqual(body["events"], turn["view"]["events"])
        save_body = self.rest.calls[-1][2]
        self.assertEqual(set(save_body), {"turnId", "messages"})
        self.assertNotIn("system", [item["role"] for item in save_body["messages"]])

    def test_duplicate_request_id_is_rejected_without_calling_model(self):
        self.assertEqual(self.post().status_code, 200)
        duplicate = self.post()
        self.assertEqual(duplicate.status_code, 409)
        self.assertEqual(duplicate.json()["detail"]["code"], "TURN_ID_CONFLICT")
        self.assertEqual(self.model.create.call_count, 1)

    def test_next_turn_restores_full_history_with_new_system_instructions(self):
        self.model.create.side_effect = [self.tool_completion(), self.model.create.return_value]
        self.assertEqual(self.post().status_code, 200)
        transcript = copy.deepcopy(self.turns()[0]["messages"])
        observed = []
        def reply(**kwargs):
            observed.extend(copy.deepcopy(kwargs["messages"]))
            return SimpleNamespace(choices=[SimpleNamespace(message=ChatCompletionMessage(role="assistant", content="Second"))])
        self.model.create.side_effect = reply
        result = self.post(request_id=str(uuid.uuid4()), message="Use the first airport")
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(observed[0]["role"], "system")
        self.assertEqual(observed[1:-1], transcript)
        self.assertEqual(observed[-1]["content"], "Use the first airport")
        self.assertEqual(len(self.turns()[1]["messages"]), 2)
        # Follow-up turn on an existing session skips redundant session creation.
        session_creates = [call for call in self.rest.calls if call[:2] == ("POST", "/api/sessions")]
        self.assertEqual(len(session_creates), 1)

    def test_provider_failure_without_write_tool_discards_turn_and_returns_502(self):
        self.model.create.side_effect = [
            self.tool_completion("search_airports", '{"query":"Beijing","match":"fuzzy"}'),
            resolution.AssistantResponseError("Provider stopped"),
        ]
        failed = self.post()
        self.assertEqual(failed.status_code, 502, failed.text)
        self.assertEqual(failed.json()["detail"]["code"], "AI_RESPONSE_ERROR")
        self.assertEqual(failed.json()["detail"]["message"], "Provider stopped")
        self.assertNotIn(self.session_id, self.rest.sessions)

        # Sending a new message afterwards succeeds cleanly without failed-turn artifacts.
        self.model.create.side_effect = None
        recovered = self.post(request_id=str(uuid.uuid4()), message="Try again")
        self.assertEqual(recovered.status_code, 200, recovered.text)
        self.assertEqual(len(self.turns()), 1)

    def test_provider_failure_after_booking_write_tool_discards_turn_and_warns_user_to_check_trips(self):
        for tool_name, arguments in [
            ("create_booking", '{"flight_id":"507f1f77bcf86cd799439011","seat_count":1}'),
            ("cancel_booking", '{"booking_id":"507f1f77bcf86cd799439022"}'),
        ]:
            with self.subTest(tool=tool_name):
                self.model.create.side_effect = [
                    self.tool_completion(tool_name, arguments),
                    resolution.AssistantResponseError("Summary failed"),
                ]
                failed = self.post(request_id=str(uuid.uuid4()))
                self.assertEqual(failed.status_code, 502, failed.text)
                self.assertIn("My trips", failed.json()["detail"]["message"])
                self.assertNotIn(self.session_id, self.rest.sessions)

    def test_backend_save_connection_error_returns_503_with_ids(self):
        self.rest.save_failure = "connection"
        failed = self.post()
        self.assertEqual(failed.status_code, 503)
        self.assertEqual(failed.json()["detail"]["code"], "BACKEND_UNAVAILABLE")
        self.assertEqual(failed.json()["detail"]["sessionId"], self.session_id)
        self.assertEqual(failed.json()["detail"]["requestId"], self.request_id)

    def test_session_restoration_returns_views_without_status_or_messages_and_delete_uses_backend(self):
        self.assertEqual(self.post().status_code, 200)
        listing = self.client.get("/api/chat/sessions", headers=self.headers)
        self.assertEqual(listing.json()["data"]["sessions"][0]["sessionId"], self.session_id)
        detail = self.client.get(f"/api/chat/sessions/{self.session_id}", headers=self.headers)
        restored = detail.json()["data"]["session"]["turns"][0]
        self.assertEqual(restored["view"], self.turns()[0]["view"])
        self.assertEqual(set(restored), {"turnId", "sequence", "view", "createdAt", "updatedAt"})
        self.assertNotIn("messages", restored)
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
        self.rest.tokens.pop("token")
        self.assertEqual(self.post().status_code, 401)
        for method, route in routes:
            self.assertEqual(getattr(self.client, method)(route, headers=self.headers).status_code, 401)
        other = {"Authorization": "Bearer other"}
        self.assertEqual(self.client.get("/api/chat/sessions", headers=other).json()["data"]["sessions"], [])
        self.assertEqual(self.client.get(f"/api/chat/sessions/{self.session_id}", headers=other).status_code, 404)
        self.assertEqual(self.client.delete(f"/api/chat/{self.session_id}", headers=other).status_code, 204)
        self.assertIn(self.session_id, self.rest.sessions)
        self.assertEqual(self.model.create.call_count, 1)

    def test_session_lock_serializes_concurrent_turns_and_releases_locks(self):
        entered, release = threading.Event(), threading.Event()
        second_seen_history = []
        call_index = 0

        def reply(**kwargs):
            nonlocal call_index
            call_index += 1
            if call_index == 1:
                entered.set()
                self.assertTrue(release.wait(5))
                return SimpleNamespace(choices=[SimpleNamespace(
                    message=ChatCompletionMessage(role="assistant", content="First reply"),
                )])
            second_seen_history.extend(copy.deepcopy(kwargs["messages"]))
            return SimpleNamespace(choices=[SimpleNamespace(
                message=ChatCompletionMessage(role="assistant", content="Second reply"),
            )])

        self.model.create.side_effect = reply
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(self.post, request_id=str(uuid.uuid4()), message="First question")
            self.assertTrue(entered.wait(5))
            second = pool.submit(self.post, request_id=str(uuid.uuid4()), message="Second question")
            release.set()
            responses = [first.result(timeout=10), second.result(timeout=10)]
        self.assertEqual([item.status_code for item in responses], [200, 200])
        self.assertEqual(len(self.turns()), 2)
        self.assertTrue(any(item.get("content") == "First reply" for item in second_seen_history))
        self.assertEqual(len(middle_app._session_locks), 0)


if __name__ == "__main__":
    unittest.main()
