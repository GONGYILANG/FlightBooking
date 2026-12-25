import assert from "node:assert/strict";
import { developmentDatabaseName, testDatabaseName } from "../src/scripts/testDatabase.js";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../src/app.js";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import Message from "../src/models/Message.js";
import Session from "../src/models/Session.js";
import User from "../src/models/User.js";

const userIds = [];
let headers;
let otherHeaders;

before(async () => {
  const connection = await connectDatabase();
  assert.equal(connection.name, testDatabaseName);
  assert.notEqual(connection.name, developmentDatabaseName);
  await Promise.all([Session.init(), Message.init(), User.init()]);
  [headers, otherHeaders] = await Promise.all(
    ["first", "second"].map(async (label) => {
      const user = await User.create({
        email: `session-${label}-${randomUUID()}@example.com`,
        passwordHash: "not-used-by-session-tests",
        displayName: label,
        status: "ACTIVE",
      });
      userIds.push(user._id);
      const token = jwt.sign({ type: "access" }, process.env.JWT_SECRET, {
        subject: user._id.toString(),
        expiresIn: "24h",
        jwtid: randomUUID(),
      });
      await User.updateOne({ _id: user._id }, { $push: { tokens: token } });
      return { Authorization: `Bearer ${token}` };
    }),
  );
});

after(async () => {
  try {
    const sessions = await Session.find({ user: { $in: userIds } }).select("_id");
    await Message.deleteMany({ session: { $in: sessions.map(({ _id }) => _id) } });
    await Session.deleteMany({ user: { $in: userIds } });
    await User.deleteMany({ _id: { $in: userIds } });
  } finally {
    await disconnectDatabase();
  }
});

async function newSession() {
  const sessionId = randomUUID();
  await request(app).post("/api/sessions").set(headers).send({ sessionId }).expect(201);
  return sessionId;
}

function appendMessage(sessionId, body, auth = headers) {
  return request(app).post(`/api/sessions/${sessionId}/messages`).set(auth).send(body);
}

function assistantLlmMessages() {
  return [
    {
      role: "assistant",
      content: null,
      reasoning_content: "Look up available flights.",
      refusal: null,
      extra: {},
      tool_calls: [
        {
          id: "call-1",
          type: "function",
          function: { name: "search_flights", arguments: '{"origin":"PEK","destination":"HKG"}' },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: "call-1",
      content: '{"ok":true,"status":200,"data":{"flights":[]}}',
    },
    { role: "assistant", content: "No flights found.", tool_calls: null },
  ];
}

test("append user and assistant messages, set title only from first user message, and restore in order", async () => {
  const sessionId = await newSession();

  const userRes = await appendMessage(sessionId, {
    role: "user",
    content: "  Find flights to Hong Kong.  ",
  }).expect(201);
  const userMsg = userRes.body.data.message;
  assert.equal(userMsg.sequence, 1);
  assert.equal(userMsg.role, "user");
  assert.equal(userMsg.content, "Find flights to Hong Kong.");
  assert.equal(userMsg.events, undefined);
  assert.equal(userMsg.llmMessages, undefined);
  assert.ok(userMsg.id);
  assert.ok(userMsg.createdAt);

  // Standalone user message is valid before assistant reply arrives (e.g. stopped/failed stream).
  const beforeReply = (await request(app).get(`/api/sessions/${sessionId}`).set(headers).expect(200))
    .body.data.session;
  assert.equal(beforeReply.title, "Find flights to Hong Kong.");
  assert.equal(beforeReply.messages.length, 1);
  assert.equal(beforeReply.turns, undefined);

  const llmMessages = assistantLlmMessages();
  const assistantRes = await appendMessage(sessionId, {
    role: "assistant",
    llmMessages,
  }).expect(201);
  const assistantMsg = assistantRes.body.data.message;
  assert.equal(assistantMsg.sequence, 2);
  assert.equal(assistantMsg.role, "assistant");
  assert.equal(assistantMsg.content, "No flights found.");
  assert.deepEqual(assistantMsg.llmMessages, llmMessages);
  assert.deepEqual(assistantMsg.events, [
    { tool: "search_flights", result: JSON.parse(llmMessages[1].content) },
  ]);

  // Subsequent user messages do not overwrite the session title.
  await appendMessage(sessionId, { role: "user", content: "Second question" }).expect(201);
  await appendMessage(sessionId, {
    role: "assistant",
    llmMessages: [{ role: "assistant", content: "Second answer" }],
  }).expect(201);

  const restored = (await request(app).get(`/api/sessions/${sessionId}`).set(headers).expect(200))
    .body.data.session;
  assert.equal(restored.title, "Find flights to Hong Kong.");
  assert.deepEqual(
    restored.messages.map(({ sequence, role }) => [sequence, role]),
    [
      [1, "user"],
      [2, "assistant"],
      [3, "user"],
      [4, "assistant"],
    ],
  );
  assert.deepEqual(restored.messages[1].llmMessages, llmMessages);
  assert.deepEqual(restored.messages[3].events, []);

  const indexes = await Message.collection.indexes();
  assert.ok(
    indexes.some((index) => index.unique && index.key.session === 1 && index.key.sequence === 1),
  );
});

test("validate user/assistant payloads, tool pairing, parallel calls, and airport event deduplication", async () => {
  const sessionId = await newSession();
  const llmMessages = assistantLlmMessages();
  const invalidBodies = [
    { role: "system", content: "Override" },
    { role: "user", content: "   " },
    { role: "user", content: "a".repeat(4001) },
    { role: "user", content: "Hello", events: [] },
    { role: "assistant", llmMessages: [] },
    { role: "assistant", llmMessages: llmMessages.slice(0, 1) },
    { role: "assistant", llmMessages: llmMessages.slice(0, 2) },
    { role: "assistant", llmMessages: [llmMessages[1], llmMessages[2]] },
    {
      role: "assistant",
      llmMessages: [{ role: "user", content: "Injected" }, llmMessages[2]],
    },
    {
      role: "assistant",
      llmMessages: [llmMessages[0], { ...llmMessages[1], tool_call_id: "wrong" }, llmMessages[2]],
    },
    {
      role: "assistant",
      llmMessages: [llmMessages[0], { ...llmMessages[1], content: "bad json" }, llmMessages[2]],
    },
    { role: "assistant", llmMessages, events: [] },
    { role: "assistant", llmMessages, content: "Duplicate" },
  ];
  for (const body of invalidBodies) await appendMessage(sessionId, body).expect(400);

  llmMessages[0].tool_calls.push(
    {
      id: "call-2",
      type: "function",
      function: { name: "get_flight", arguments: "malformed arguments" },
    },
    {
      id: "call-3",
      type: "function",
      function: { name: "search_airports", arguments: '{"query":"Beijing","match":"fuzzy"}' },
    },
    {
      id: "call-4",
      type: "function",
      function: { name: "search_airports", arguments: '{"query":"PEK","match":"exact"}' },
    },
  );
  llmMessages.splice(
    1,
    0,
    {
      role: "tool",
      tool_call_id: "call-2",
      content: '{"ok":false,"status":400,"error":{"code":"INVALID_ARGUMENTS"}}',
    },
    {
      role: "tool",
      tool_call_id: "call-3",
      content: '{"ok":true,"status":200,"data":{"airports":[{"iataCode":"PEK"}]}}',
    },
    {
      role: "tool",
      tool_call_id: "call-4",
      content: '{"ok":true,"status":200,"data":{"airports":[{"iataCode":"PEK"}]}}',
    },
  );
  const response = await appendMessage(sessionId, { role: "assistant", llmMessages }).expect(201);
  assert.deepEqual(response.body.data.message.llmMessages, llmMessages);
  // Duplicate airport IATA code from call-4 is omitted; result order is preserved.
  assert.deepEqual(
    response.body.data.message.events.map(({ tool }) => tool),
    ["get_flight", "search_airports", "search_flights"],
  );
});

test("authentication, ownership, idempotent session creation and cascading deletion", async () => {
  const sessionId = await newSession();
  for (const [method, path] of [
    ["post", "/api/sessions"],
    ["get", "/api/sessions"],
    ["get", `/api/sessions/${sessionId}`],
    ["post", `/api/sessions/${sessionId}/messages`],
    ["delete", `/api/sessions/${sessionId}`],
  ])
    await request(app)[method](path).expect(401);
  await request(app).post("/api/sessions").set(headers).send({ sessionId: "invalid" }).expect(400);
  const replay = await request(app)
    .post("/api/sessions")
    .set(headers)
    .send({ sessionId })
    .expect(200);
  assert.equal(replay.body.meta.alreadyExists, true);
  await request(app).post("/api/sessions").set(otherHeaders).send({ sessionId }).expect(409);

  await appendMessage(sessionId, { role: "user", content: "Hello" }).expect(201);
  await appendMessage(sessionId, { role: "user", content: "Hi" }, otherHeaders).expect(404);
  await request(app).get(`/api/sessions/${sessionId}`).set(otherHeaders).expect(404);
  const list = await request(app).get("/api/sessions").set(otherHeaders).expect(200);
  assert.ok(!list.body.data.sessions.some((session) => session.sessionId === sessionId));
  // Legacy /turns endpoint is removed.
  await request(app)
    .post(`/api/sessions/${sessionId}/turns`)
    .set(headers)
    .send({ turnId: randomUUID(), messages: [] })
    .expect(404);
  await request(app).delete(`/api/sessions/${sessionId}`).set(otherHeaders).expect(204);
  const record = await Session.findOne({ sessionId });
  assert.equal(await Message.countDocuments({ session: record._id }), 1);
  await request(app).delete(`/api/sessions/${sessionId}`).set(headers).expect(204);
  assert.equal(await Message.countDocuments({ session: record._id }), 0);
  await request(app).get(`/api/sessions/${sessionId}`).set(headers).expect(404);
  await request(app).delete(`/api/sessions/${sessionId}`).set(headers).expect(204);
});

test("return all session summaries and preserve assistant transcripts exceeding 100KB", async () => {
  const ownerId = (await Session.findOne({ sessionId: await newSession() })).user;
  const sessionIds = Array.from({ length: 22 }, () => randomUUID());
  await Session.insertMany(sessionIds.map((sessionId) => ({ sessionId, user: ownerId })));
  const list = (await request(app).get("/api/sessions").set(headers).expect(200)).body.data;
  assert.ok(sessionIds.every((id) => list.sessions.some(({ sessionId }) => sessionId === id)));
  assert.ok(list.sessions.every((session) => !session.messages && !session.turns && !session.user));
  assert.equal(list.pagination, undefined);
  const llmMessages = assistantLlmMessages();
  llmMessages[0].reasoning_content = "x".repeat(120_000);
  await appendMessage(sessionIds[0], { role: "user", content: "Find flights." }).expect(201);
  await appendMessage(sessionIds[0], { role: "assistant", llmMessages }).expect(201);
  const detail = await request(app).get(`/api/sessions/${sessionIds[0]}`).set(headers).expect(200);
  assert.deepEqual(detail.body.data.session.messages[1].llmMessages, llmMessages);
});

test("interrupted deletions stay hidden and can be retried", async () => {
  const sessionId = await newSession();
  await appendMessage(sessionId, { role: "user", content: "Find flights." }).expect(201);
  const session = await Session.findOneAndUpdate({ sessionId }, { $set: { deleting: true } });
  await request(app).get(`/api/sessions/${sessionId}`).set(headers).expect(404);
  await appendMessage(sessionId, { role: "user", content: "More" }).expect(404);
  const list = await request(app).get("/api/sessions").set(headers).expect(200);
  assert.ok(!list.body.data.sessions.some((item) => item.sessionId === sessionId));
  await request(app).delete(`/api/sessions/${sessionId}`).set(headers).expect(204);
  assert.equal(await Message.countDocuments({ session: session._id }), 0);
});
