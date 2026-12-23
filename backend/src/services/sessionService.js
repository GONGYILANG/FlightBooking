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
    messages: turn.messages,
    view: turn.view,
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

// Allocates a monotonic sequence number and persists one completed turn in a single write.
export async function createTurn({ userId, sessionId, turnId, messages, view }) {
  const session = await ownedSession(userId, sessionId);
  const existing = await Turn.exists({ session: session._id, turnId });
  if (existing) {
    throw serviceError("TURN_ID_CONFLICT", "turnId already exists in this session", 409);
  }
  const allocated = await Session.findOneAndUpdate(
    { _id: session._id, deleting: { $ne: true } },
    { $inc: { nextSequence: 1 } },
    { returnDocument: "after" },
  ).lean();
  if (!allocated) throw sessionNotFound();
  let turn;
  try {
    turn = (
      await Turn.create({
        session: session._id,
        turnId,
        sequence: allocated.nextSequence,
        messages,
        view,
      })
    ).toObject();
  } catch (error) {
    if (error?.code === 11000) {
      throw serviceError("TURN_ID_CONFLICT", "turnId already exists in this session", 409);
    }
    throw error;
  }
  await touchSession(session, turn);
  return { turn: toTurnResponse(turn) };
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
