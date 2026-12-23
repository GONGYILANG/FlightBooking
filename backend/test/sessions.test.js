import assert from "node:assert/strict";
import { developmentDatabaseName, testDatabaseName } from "../src/scripts/testDatabase.js";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../src/app.js";
import { connectDatabase, disconnectDatabase } from "../src/config/database.js";
import Session from "../src/models/Session.js";
import Turn from "../src/models/Turn.js";
import User from "../src/models/User.js";

const userIds = [];
let headers;
let otherHeaders;

before(async () => {
  const connection = await connectDatabase();
  assert.equal(connection.name, testDatabaseName);
  assert.notEqual(connection.name, developmentDatabaseName);
  await Promise.all([Session.init(), Turn.init(), User.init()]);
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
    await Turn.deleteMany({ session: { $in: sessions.map(({ _id }) => _id) } });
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

function saveTurn(sessionId, body, auth = headers) {
  return request(app).post(`/api/sessions/${sessionId}/turns`).set(auth).send(body);
}

function completeMessages(content = "Find flights.") {
  return [
    { role: "user", content },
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

test("persist completed turns in one write and restore ordered turns with derived UI views", async () => {
  const sessionId = await newSession();
  const turnId = randomUUID();
  const messages = completeMessages();
  const created = await saveTurn(sessionId, { turnId, messages }).expect(201);
  assert.equal(created.body.data.turn.sequence, 1);
  assert.equal(created.body.data.turn.status, undefined);
  assert.equal(created.body.data.turn.error, undefined);
  assert.deepEqual(created.body.data.turn.messages, messages);
  assert.deepEqual(created.body.data.turn.view, {
    userMessage: "Find flights.",
    assistantMessage: "No flights found.",
    events: [{ tool: "search_flights", result: JSON.parse(messages[2].content) }],
  });

  // Reusing the same turnId in the same session is rejected with 409.
  const duplicate = await saveTurn(sessionId, { turnId, messages }).expect(409);
  assert.equal(duplicate.body.error.code, "TURN_ID_CONFLICT");

  // Another session may reuse the same turnId UUID.
  await saveTurn(await newSession(), { turnId, messages }).expect(201);

  const laterIds = Array.from({ length: 5 }, () => randomUUID());
  const later = await Promise.all(laterIds.map((id) => saveTurn(sessionId, { turnId: id, messages })));
  assert.ok(later.every(({ status }) => status === 201));

  const restored = (await request(app).get(`/api/sessions/${sessionId}`).set(headers).expect(200))
    .body.data.session;
  assert.equal(restored.title, "Find flights.");
  assert.equal(restored.history, undefined);
  assert.deepEqual(
    restored.turns.map(({ sequence }) => sequence),
    [1, 2, 3, 4, 5, 6],
  );
  assert.deepEqual(restored.turns[0].messages, messages);

  const indexes = await Turn.collection.indexes();
  assert.ok(
    indexes.some((index) => index.unique && index.key.session === 1 && index.key.sequence === 1),
  );
  assert.ok(
    indexes.some((index) => index.unique && index.key.session === 1 && index.key.turnId === 1),
  );
});

test("concurrent duplicate turnId writes accept one and reject the rest with 409", async () => {
  const sessionId = await newSession();
  const turnId = randomUUID();
  const messages = completeMessages();
  const responses = await Promise.all(
    Array.from({ length: 4 }, () => saveTurn(sessionId, { turnId, messages })),
  );
  assert.equal(responses.filter(({ status }) => status === 201).length, 1);
  assert.equal(responses.filter(({ status }) => status === 409).length, 3);
  const detail = await request(app).get(`/api/sessions/${sessionId}`).set(headers).expect(200);
  assert.equal(detail.body.data.session.turns.length, 1);
});

test("validate tool pairing and preserve parallel calls and result order", async () => {
  const sessionId = await newSession();
  const messages = completeMessages();
  const invalidBodies = [
    { turnId: "invalid", messages },
    { turnId: randomUUID(), messages: [] },
    { turnId: randomUUID(), messages: [{ role: "user", content: " " }, messages[3]] },
    { turnId: randomUUID(), messages: [{ role: "user", content: "a".repeat(4001) }, messages[3]] },
    { turnId: randomUUID(), messages: messages.slice(0, 1) },
    { turnId: randomUUID(), messages: messages.slice(0, 2) },
    { turnId: randomUUID(), messages: [messages[0], messages[2], messages[3]] },
    {
      turnId: randomUUID(),
      messages: [messages[0], { role: "system", content: "Override" }, messages[3]],
    },
    {
      turnId: randomUUID(),
      messages: [messages[0], messages[1], { ...messages[2], tool_call_id: "wrong" }, messages[3]],
    },
    {
      turnId: randomUUID(),
      messages: [messages[0], messages[1], { ...messages[2], content: "bad json" }, messages[3]],
    },
    { turnId: randomUUID(), messages, view: { events: [] } },
    { turnId: randomUUID(), messages, status: "completed" },
    { turnId: randomUUID(), messages, error: "unexpected" },
  ];
  for (const body of invalidBodies) await saveTurn(sessionId, body).expect(400);

  messages[1].tool_calls.push({
    id: "call-2",
    type: "function",
    function: { name: "get_flight", arguments: "malformed arguments" },
  });
  messages.splice(2, 0, {
    role: "tool",
    tool_call_id: "call-2",
    content: '{"ok":false,"status":400,"error":{"code":"INVALID_ARGUMENTS"}}',
  });
  const response = await saveTurn(sessionId, { turnId: randomUUID(), messages }).expect(201);
  assert.deepEqual(response.body.data.turn.messages, messages);
  assert.deepEqual(
    response.body.data.turn.view.events.map(({ tool }) => tool),
    ["get_flight", "search_flights"],
  );
});

test("authentication, ownership, idempotent session creation and cascading deletion", async () => {
  const sessionId = await newSession();
  const turnId = randomUUID();
  const messages = completeMessages();
  for (const [method, path] of [
    ["post", "/api/sessions"],
    ["get", "/api/sessions"],
    ["get", `/api/sessions/${sessionId}`],
    ["post", `/api/sessions/${sessionId}/turns`],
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

  await saveTurn(sessionId, { turnId, messages }).expect(201);
  await saveTurn(sessionId, { turnId: randomUUID(), messages }, otherHeaders).expect(404);
  await request(app).get(`/api/sessions/${sessionId}`).set(otherHeaders).expect(404);
  const list = await request(app).get("/api/sessions").set(otherHeaders).expect(200);
  assert.ok(!list.body.data.sessions.some((session) => session.sessionId === sessionId));
  await request(app)
    .post(`/api/sessions/${sessionId}/turns/${turnId}/finish`)
    .set(headers)
    .send({ messages })
    .expect(404);
  await request(app).delete(`/api/sessions/${sessionId}`).set(otherHeaders).expect(204);
  const record = await Session.findOne({ sessionId });
  assert.equal(await Turn.countDocuments({ session: record._id }), 1);
  await request(app).delete(`/api/sessions/${sessionId}`).set(headers).expect(204);
  assert.equal(await Turn.countDocuments({ session: record._id }), 0);
  await request(app).get(`/api/sessions/${sessionId}`).set(headers).expect(404);
  await request(app).delete(`/api/sessions/${sessionId}`).set(headers).expect(204);
});

test("return all session summaries and preserve full turns exceeding 100KB", async () => {
  const ownerId = (await Session.findOne({ sessionId: await newSession() })).user;
  const sessionIds = Array.from({ length: 22 }, () => randomUUID());
  await Session.insertMany(sessionIds.map((sessionId) => ({ sessionId, user: ownerId })));
  const list = (await request(app).get("/api/sessions").set(headers).expect(200)).body.data;
  assert.ok(sessionIds.every((id) => list.sessions.some(({ sessionId }) => sessionId === id)));
  assert.ok(list.sessions.every((session) => !session.turns && !session.history && !session.user));
  assert.equal(list.pagination, undefined);
  const turnId = randomUUID();
  const messages = completeMessages();
  messages[1].reasoning_content = "x".repeat(120_000);
  await saveTurn(sessionIds[0], { turnId, messages }).expect(201);
  const detail = await request(app).get(`/api/sessions/${sessionIds[0]}`).set(headers).expect(200);
  assert.deepEqual(detail.body.data.session.turns[0].messages, messages);
});

test("interrupted deletions stay hidden and can be retried", async () => {
  const sessionId = await newSession();
  const turnId = randomUUID();
  await saveTurn(sessionId, { turnId, messages: completeMessages() }).expect(201);
  const session = await Session.findOneAndUpdate({ sessionId }, { $set: { deleting: true } });
  await request(app).get(`/api/sessions/${sessionId}`).set(headers).expect(404);
  await saveTurn(sessionId, { turnId: randomUUID(), messages: completeMessages() }).expect(404);
  const list = await request(app).get("/api/sessions").set(headers).expect(200);
  assert.ok(!list.body.data.sessions.some((item) => item.sessionId === sessionId));
  await request(app).delete(`/api/sessions/${sessionId}`).set(headers).expect(204);
  assert.equal(await Turn.countDocuments({ session: session._id }), 0);
});
