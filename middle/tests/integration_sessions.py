"""Opt-in REST/MongoDB contract check; run from middle with its venv Python.

Requires Node.js, installed backend dependencies, and backend/.env credentials.
Uses the existing isolated test-database guard, a temporary user, and no live LLM.
"""

import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import uuid
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "middle"))
import app as middle_app
import resolution


NODE_FIXTURE = """
import { randomUUID } from 'node:crypto';
import { testDatabaseName } from './src/scripts/testDatabase.js';
import app from './src/app.js';
import jwt from 'jsonwebtoken';
import { connectDatabase, disconnectDatabase } from './src/config/database.js';
import Message from './src/models/Message.js';
import Session from './src/models/Session.js';
import User from './src/models/User.js';
let user, server;
try {
  console.log(JSON.stringify({phase: 'Connecting to the isolated test database'}));
  const deadline = setTimeout(() => {
    console.error('Test database connection did not finish within 45 seconds');
    process.exit(2);
  }, 45000);
  const connection = await connectDatabase();
  clearTimeout(deadline);
  if (connection.name !== testDatabaseName) throw new Error('Wrong test database');
  console.log(JSON.stringify({phase: 'Creating indexes and a temporary test user'}));
  await Promise.all([Session.init(), Message.init(), User.init()]);
  user = await User.create({email: 'middle-integration-' + randomUUID() + '@example.com',
    displayName: 'Middle integration', passwordHash: 'unused', status: 'ACTIVE'});
  const token = jwt.sign({type: 'access'}, process.env.JWT_SECRET, {
    subject: user._id.toString(), expiresIn: '24h', jwtid: randomUUID()
  });
  await User.updateOne({_id: user._id}, {$push: {tokens: token}});
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  console.log(JSON.stringify({url: 'http://127.0.0.1:' + server.address().port, token}));
  await new Promise(resolve => { process.stdin.once('data', resolve); process.stdin.once('end', resolve); });
  process.stdin.pause();
} finally {
  if (server) await new Promise(resolve => server.close(resolve));
  if (user) {
    const sessions = await Session.find({user: user._id}).select('_id');
    await Message.deleteMany({session: {$in: sessions.map(item => item._id)}});
    await Session.deleteMany({user: user._id});
    await User.deleteOne({_id: user._id});
  }
  await disconnectDatabase();
}
"""


class FakeStream:
    def __init__(self, chunks, *, error=None):
        self._chunks = list(chunks)
        self._error = error

    def __iter__(self):
        for item in self._chunks:
            yield item
        if self._error is not None:
            raise self._error


def chunk(*, content=None, reasoning_content=None, tool_calls=None):
    return SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(
        content=content, reasoning_content=reasoning_content, tool_calls=tool_calls,
    ))])


def parse_sse(text: str) -> list[tuple[str, dict]]:
    events = []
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


def main():
    error_log = tempfile.TemporaryFile(mode="w+t", encoding="utf-8")
    process = subprocess.Popen(
        ["node", "--input-type=module", "-e", NODE_FIXTURE], cwd=ROOT / "backend",
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=error_log, text=True,
    )
    try:
        while True:
            line = process.stdout.readline()
            if not line:
                error_log.seek(0)
                raise RuntimeError("REST fixture failed: " + error_log.read()[-2000:])
            ready = json.loads(line)
            if "url" in ready:
                break
            print(ready["phase"], flush=True)
        print("Testing FastAPI SSE streaming against the real REST backend", flush=True)
        backend = resolution.BackendClient(ready["url"], timeout_seconds=30)
        captured = []
        tool_stream = FakeStream([
            chunk(reasoning_content="Read bookings before answering."),
            chunk(tool_calls=[SimpleNamespace(
                index=0, id="call-bookings", type="function",
                function=SimpleNamespace(name="list_my_bookings", arguments='{"page":1}'),
            )]),
        ])
        replies = iter([tool_stream, FakeStream([chunk(content="No "), chunk(content="bookings.")])])

        def completion(**kwargs):
            captured.append(copy.deepcopy(resolution.serialize_messages(kwargs["messages"])))
            return next(replies)

        model = Mock()
        model.create.side_effect = completion
        assistant = resolution.FlightBookingAssistant(
            deepseek_client=SimpleNamespace(chat=SimpleNamespace(completions=model)),
            tool_executor=resolution.ToolExecutor(backend),
        )
        middle_app.app.dependency_overrides[middle_app.get_backend] = lambda: backend
        with patch.object(middle_app, "_assistant", assistant), TestClient(middle_app.app) as client:
            headers = {"Authorization": "Bearer " + ready["token"]}
            session_id = str(uuid.uuid4())
            body = {"sessionId": session_id, "requestId": str(uuid.uuid4()), "message": "Show my bookings"}
            first = client.post("/api/chat", headers=headers, json=body)
            assert first.status_code == 200, first.text
            first_events = parse_sse(first.text)
            assert [name for name, _ in first_events] == ["tool_start", "delta", "delta", "done"], first_events
            stored = backend.get_session(session_id, ready["token"]).body["data"]["session"]
            assert [item["role"] for item in stored["messages"]] == ["user", "assistant"]
            llm_messages = stored["messages"][1]["llmMessages"]
            assert [item["role"] for item in llm_messages] == ["assistant", "tool", "assistant"]
            assert llm_messages[0]["reasoning_content"] == "Read bookings before answering."
            assert first_events[-1][1]["events"] == stored["messages"][1]["events"]

            # Follow-up restores full llmMessages context.
            replies = iter([FakeStream([chunk(content="There are no bookings to cancel.")])])
            body.update(requestId=str(uuid.uuid4()), message="Can I cancel the first one?")
            followup = client.post("/api/chat", headers=headers, json=body)
            assert followup.status_code == 200, followup.text
            assert captured[-1][2:-1] == llm_messages

            # Mid-stream failure leaves the user message saved and omits assistant.
            replies = iter([FakeStream([], error=resolution.AssistantResponseError("Test provider failure"))])
            body.update(requestId=str(uuid.uuid4()), message="Try again")
            failed = client.post("/api/chat", headers=headers, json=body)
            assert failed.status_code == 200, failed.text
            assert parse_sse(failed.text) == [("error", {"code": "AI_RESPONSE_ERROR", "message": "Test provider failure"})]

            view = client.get(f"/api/chat/sessions/{session_id}", headers=headers).json()["data"]["session"]
            assert [msg["role"] for msg in view["messages"]] == ["user", "assistant", "user", "assistant", "user"]
            assert all("sequence" not in msg and "llmMessages" not in msg for msg in view["messages"])
            assert "reasoning_content" not in json.dumps(view)
            listing = client.get("/api/chat/sessions", headers=headers).json()["data"]["sessions"]
            assert any(item["sessionId"] == session_id for item in listing)
            assert client.delete(f"/api/chat/{session_id}", headers=headers).status_code == 204
            assert backend.get_session(session_id, ready["token"]).status_code == 404
        print("PASS: real REST message persistence, SSE stream, SDK/tool transcript, context restore, failure and deletion")
    finally:
        middle_app.app.dependency_overrides.clear()
        try:
            process.communicate("stop\n", timeout=60)
        except subprocess.TimeoutExpired:
            process.kill()
            process.communicate()
            raise RuntimeError("REST fixture cleanup timed out")
        error_log.close()
        if process.returncode and sys.exc_info()[0] is None:
            raise RuntimeError("REST fixture or test-record cleanup failed")


if __name__ == "__main__":
    main()
