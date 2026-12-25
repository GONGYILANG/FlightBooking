import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { errorHandler } from "../src/middleware/errorHandler.js";
import Message from "../src/models/Message.js";
import Session from "../src/models/Session.js";
import User from "../src/models/User.js";

process.env.JWT_SECRET ||= "test-secret-key-at-least-32-bytes-long-for-unit-tests";
process.env.JWT_EXPIRES_IN ||= "1h";
const { default: sessionRoutes } = await import("../src/routes/sessionRoutes.js");

function leanOf(value) {
  return { lean: async () => value };
}

function buildTestApp() {
  const app = express();
  app.use("/api/sessions", express.json({ limit: "2mb" }));
  app.use("/api/sessions", sessionRoutes);
  app.use((req, res) => {
    res.status(404).json({ error: { code: "ROUTE_NOT_FOUND", message: req.originalUrl } });
  });
  app.use(errorHandler);
  return app;
}

test("full /api/sessions route lifecycle: create, append user/assistant, restore, validate, and delete", async (t) => {
  process.env.JWT_SECRET ||= "test-secret-key-at-least-32-bytes-long-for-unit-tests";
  const userId = "66a1b2c3d4e5f67890123456";
  const token = jwt.sign({ type: "access" }, process.env.JWT_SECRET, {
    subject: userId,
    expiresIn: "1h",
    jwtid: randomUUID(),
  });
  const authHeader = { Authorization: `Bearer ${token}` };

  const sessions = new Map();
  const messages = [];

  t.mock.method(User, "findById", (id) => ({
    select: async () =>
      id === userId ? { _id: userId, status: "ACTIVE", role: "USER", tokens: [token] } : null,
  }));
  t.mock.method(Session, "create", async ({ sessionId, user }) => {
    if (sessions.has(sessionId)) {
      throw Object.assign(new Error("duplicate"), { code: 11000 });
    }
    const now = new Date("2026-09-20T00:00:00.000Z");
    const doc = {
      _id: `oid-${sessionId}`,
      sessionId,
      user,
      title: "New conversation",
      nextSequence: 0,
      deleting: false,
      createdAt: now,
      updatedAt: now,
      lastAccess: now,
    };
    sessions.set(sessionId, doc);
    return doc;
  });
  t.mock.method(Session, "find", (filter) => ({
    select: () => ({
      sort: () =>
        leanOf(
          [...sessions.values()].filter(
            (s) => s.user === filter.user && !s.deleting,
          ),
        ),
    }),
  }));
  t.mock.method(Session, "findOne", (filter) => {
    const found = [...sessions.values()].find(
      (s) =>
        (!filter.sessionId || s.sessionId === filter.sessionId) &&
        (!filter.user || s.user === filter.user) &&
        (!filter.deleting || !s.deleting),
    );
    return leanOf(found ?? null);
  });
  t.mock.method(Session, "findOneAndUpdate", (filter, update) => {
    const found = [...sessions.values()].find(
      (s) =>
        (!filter._id || s._id === filter._id) &&
        (!filter.sessionId || s.sessionId === filter.sessionId) &&
        (!filter.user || s.user === filter.user) &&
        (!filter.deleting || !s.deleting),
    );
    if (!found) return leanOf(null);
    if (update.$inc?.nextSequence) found.nextSequence += update.$inc.nextSequence;
    if (update.$set) Object.assign(found, update.$set);
    return leanOf({ ...found });
  });
  t.mock.method(Session, "updateOne", async (filter, update) => {
    const found = [...sessions.values()].find((s) => s._id === filter._id && !s.deleting);
    if (!found) return { matchedCount: 0 };
    if (update.$set) Object.assign(found, update.$set);
    return { matchedCount: 1 };
  });
  t.mock.method(Session, "deleteOne", async (filter) => {
    for (const [key, value] of sessions.entries()) {
      if (value._id === filter._id) sessions.delete(key);
    }
  });
  t.mock.method(Message, "create", async (doc) => {
    const now = new Date("2026-09-20T00:00:01.000Z");
    const record = {
      ...doc,
      _id: `msg-${doc.sequence}`,
      createdAt: now,
      updatedAt: now,
    };
    messages.push(record);
    return { toObject: () => record };
  });
  t.mock.method(Message, "find", (filter) => ({
    sort: () =>
      leanOf(
        messages
          .filter((m) => m.session === filter.session)
          .sort((a, b) => a.sequence - b.sequence),
      ),
  }));
  t.mock.method(Message, "deleteMany", async (filter) => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].session === filter.session) messages.splice(i, 1);
    }
  });

  const app = buildTestApp();
  const sessionId = randomUUID();

  // Create session idempotently
  await request(app).post("/api/sessions").set(authHeader).send({ sessionId }).expect(201);
  const replay = await request(app)
    .post("/api/sessions")
    .set(authHeader)
    .send({ sessionId })
    .expect(200);
  assert.equal(replay.body.meta.alreadyExists, true);

  // Append first user message -> sets title
  const firstUser = await request(app)
    .post(`/api/sessions/${sessionId}/messages`)
    .set(authHeader)
    .send({ role: "user", content: "  Find Beijing flights  " })
    .expect(201);
  assert.equal(firstUser.body.data.message.sequence, 1);
  assert.equal(firstUser.body.data.message.content, "Find Beijing flights");
  assert.equal(firstUser.body.data.message.events, undefined);
  assert.equal(firstUser.body.data.message.llmMessages, undefined);

  // Append assistant message with tool calls + airport deduplication
  const llmMessages = [
    {
      role: "assistant",
      content: null,
      reasoning_content: "Resolve Beijing airport",
      tool_calls: [
        { id: "c1", type: "function", function: { name: "search_airports", arguments: '{"query":"Beijing"}' } },
        { id: "c2", type: "function", function: { name: "search_airports", arguments: '{"query":"PEK"}' } },
      ],
    },
    { role: "tool", tool_call_id: "c1", content: '{"ok":true,"status":200,"data":{"airports":[{"iataCode":"PEK"}]}}' },
    { role: "tool", tool_call_id: "c2", content: '{"ok":true,"status":200,"data":{"airports":[{"iataCode":"PEK"}]}}' },
    { role: "assistant", content: "Found PEK." },
  ];
  const assistantRes = await request(app)
    .post(`/api/sessions/${sessionId}/messages`)
    .set(authHeader)
    .send({ role: "assistant", llmMessages })
    .expect(201);
  assert.equal(assistantRes.body.data.message.sequence, 2);
  assert.equal(assistantRes.body.data.message.content, "Found PEK.");
  assert.equal(assistantRes.body.data.message.events.length, 1);

  // Second user message leaves title untouched
  await request(app)
    .post(`/api/sessions/${sessionId}/messages`)
    .set(authHeader)
    .send({ role: "user", content: "Second prompt" })
    .expect(201);

  // Invalid payloads rejected with 400
  for (const invalid of [
    { role: "system", content: "No" },
    { role: "user", content: "   " },
    { role: "user", content: "Hi", events: [] },
    { role: "assistant", llmMessages: [] },
    { role: "assistant", llmMessages: [llmMessages[0]] },
    { role: "assistant", llmMessages: [{ role: "user", content: "Bad" }, llmMessages[3]] },
    { role: "assistant", llmMessages, content: "Duplicate" },
  ]) {
    await request(app)
      .post(`/api/sessions/${sessionId}/messages`)
      .set(authHeader)
      .send(invalid)
      .expect(400);
  }

  // Legacy /turns endpoint returns 404
  await request(app)
    .post(`/api/sessions/${sessionId}/turns`)
    .set(authHeader)
    .send({ turnId: randomUUID(), messages: [] })
    .expect(404);

  // GET session returns title from first user message + ordered messages
  const detail = await request(app)
    .get(`/api/sessions/${sessionId}`)
    .set(authHeader)
    .expect(200);
  assert.equal(detail.body.data.session.title, "Find Beijing flights");
  assert.deepEqual(
    detail.body.data.session.messages.map((m) => [m.sequence, m.role]),
    [
      [1, "user"],
      [2, "assistant"],
      [3, "user"],
    ],
  );

  // DELETE cascades messages and hides session
  await request(app).delete(`/api/sessions/${sessionId}`).set(authHeader).expect(204);
  assert.equal(messages.length, 0);
  await request(app).get(`/api/sessions/${sessionId}`).set(authHeader).expect(404);
});
