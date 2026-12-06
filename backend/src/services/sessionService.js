import { isDeepStrictEqual } from "node:util";
import { serviceError } from "../errors.js";
import Session from "../models/Session.js";
import Turn from "../models/Turn.js";

function toIsoString(value) {
  return new Date(value).toISOString();
}

function toSessionSummary(session) {
  return {
    sessionId: session.sessionId,
    title: session.title ?? "New conversation",
    createdAt: toIsoString(session.createdAt),
    updatedAt: toIsoString(session.updatedAt),
    lastAccess: toIsoString(session.lastAccess),
  };
}

function toTurnResponse(turn) {
  return {
    turnId: turn.turnId,
    sequence: turn.sequence,
    status: turn.status,
    messages: turn.messages,
    view: turn.view,
    error: turn.error,
    createdAt: toIsoString(turn.createdAt),
    updatedAt: toIsoString(turn.updatedAt),
  };
}

function sessionNotFound() {
  return serviceError("SESSION_NOT_FOUND", "Session was not found", 404);
}

// Idempotent for the owning user; returns 409 if the UUID belongs to another user or is being deleted.
export async function createSession({ userId, sessionId }) {
  try {
    const session = await Session.create({ sessionId, user: userId });
    return { session: toSessionSummary(session), alreadyExists: false };
  } catch (error) {
    if (error?.code !== 11000) {
      throw error;
    }

    const existing = await Session.findOne({
      sessionId,
      user: userId,
      deleting: { $ne: true },
    }).lean();
    if (existing) {
      return { session: toSessionSummary(existing), alreadyExists: true };
    }
    throw serviceError("SESSION_ID_CONFLICT", "sessionId is unavailable", 409);
  }
}

export async function listSessionsForUser({ userId }) {
  // return all summaries for sidebar restoration; paginate if histories grow large.
  const sessions = await Session.find({ user: userId, deleting: { $ne: true } })
    .select("sessionId title createdAt updatedAt lastAccess")
    .sort({ lastAccess: -1, _id: -1 })
    .lean();
  return { sessions: sessions.map(toSessionSummary) };
}

// Refreshes `lastAccess` and returns the session summary with turns ordered by creation sequence.
export async function getSessionForUser({ userId, sessionId }) {
  const session = await Session.findOneAndUpdate(
    { sessionId, user: userId, deleting: { $ne: true } },
    { $set: { lastAccess: new Date() } },
    { returnDocument: "after" },
  ).lean();
  if (!session) {
    throw sessionNotFound();
  }
  const turns = await Turn.find({ session: session._id }).sort({ sequence: 1 }).lean();
  return { ...toSessionSummary(session), turns: turns.map(toTurnResponse) };
}

async function ownedSession(userId, sessionId) {
  const session = await Session.findOne({
    sessionId,
    user: userId,
    deleting: { $ne: true },
  }).lean();
  if (!session) throw sessionNotFound();
  return session;
}

async function touchSession(session, turn) {
  const changes = { lastAccess: new Date() };
  if (turn.sequence === 1) changes.title = turn.view.userMessage.slice(0, 80);
  const updated = await Session.updateOne(
    { _id: session._id, deleting: { $ne: true } },
    { $set: changes },
  );
  if (!updated.matchedCount) {
    // A concurrent delete can finish before an in-flight turn insert does.
    await Turn.deleteOne({ _id: turn._id });
    throw sessionNotFound();
  }
}

function assertSameInput(turn, message) {
  if (turn.view.userMessage !== message) {
    throw serviceError("TURN_ID_CONFLICT", "turnId was used for a different user message", 409);
  }
}

// Allocates a monotonic sequence number and deduplicates concurrent/retried turn starts.
export async function startTurn({ userId, sessionId, turnId, message }) {
  const session = await ownedSession(userId, sessionId);
  const filter = { session: session._id, turnId };
  let turn = await Turn.findOne(filter).lean();
  let alreadyExists = Boolean(turn);
  if (!turn) {
    const allocated = await Session.findOneAndUpdate(
      { _id: session._id, deleting: { $ne: true } },
      { $inc: { nextSequence: 1 } },
      { returnDocument: "after" },
    ).lean();
    if (!allocated) throw sessionNotFound();
    try {
      turn = (
        await Turn.create({
          ...filter,
          sequence: allocated.nextSequence,
          messages: [{ role: "user", content: message }],
          view: { userMessage: message, assistantMessage: null, events: [] },
        })
      ).toObject();
    } catch (error) {
      if (error?.code !== 11000) throw error;
      turn = await Turn.findOne(filter).lean();
      if (!turn) throw error;
      alreadyExists = true;
    }
  }
  assertSameInput(turn, message);
  await touchSession(session, turn);
  return { turn: toTurnResponse(turn), alreadyExists };
}

// Atomically completes or fails a turn when `userMessage` matches; falls back to `findOne`
// only to distinguish missing turns (404), input mismatches (409), and identical replays.
export async function finishTurn({ userId, sessionId, turnId, status, messages, view, error }) {
  const session = await ownedSession(userId, sessionId);
  const filter = { session: session._id, turnId };
  let turn = await Turn.findOneAndUpdate(
    { ...filter, "view.userMessage": messages[0].content, status: { $ne: "completed" } },
    { $set: { status, messages, view, error } },
    { returnDocument: "after", runValidators: true },
  ).lean();
  const alreadyCompleted = !turn;
  if (!turn) {
    turn = await Turn.findOne(filter).lean();
    if (!turn) throw serviceError("TURN_NOT_FOUND", "Turn was not found", 404);
    assertSameInput(turn, messages[0].content);
    // Compare only raw { status, messages, error },
    // ignoring derived `view` which may change across code updates.
    if (
      !isDeepStrictEqual(
        { status: turn.status, messages: turn.messages, error: turn.error },
        { status, messages, error },
      )
    ) {
      throw serviceError("TURN_ALREADY_COMPLETED", "A completed turn cannot be overwritten", 409);
    }
  }
  await touchSession(session, turn);
  return { turn: toTurnResponse(turn), alreadyCompleted };
}

export async function deleteSessionForUser({ userId, sessionId }) {
  // The marker also fences in-flight turn writes through touchSession, so a delete
  // cannot leave orphan turns. Keep it even though Atlas supports transactions.
  const session = await Session.findOneAndUpdate(
    { sessionId, user: userId },
    { $set: { deleting: true } },
    { returnDocument: "after" },
  ).lean();
  if (!session) return;
  await Turn.deleteMany({ session: session._id });
  await Session.deleteOne({ _id: session._id });
}
