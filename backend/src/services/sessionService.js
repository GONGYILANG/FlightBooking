import { serviceError } from "../errors.js";
import Message from "../models/Message.js";
import Session from "../models/Session.js";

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

function toMessageResponse(message) {
  const result = {
    id: message._id.toString(),
    sequence: message.sequence,
    role: message.role,
    content: message.content,
    createdAt: toIsoString(message.createdAt),
  };
  if (message.role === "assistant") {
    result.events = message.events ?? [];
    result.llmMessages = message.llmMessages ?? [];
  }
  return result;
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
  // Return all summaries for sidebar restoration; paginate if histories grow large.
  const sessions = await Session.find({ user: userId, deleting: { $ne: true } })
    .select("sessionId title createdAt updatedAt lastAccess")
    .sort({ lastAccess: -1, _id: -1 })
    .lean();
  return { sessions: sessions.map(toSessionSummary) };
}

// Refreshes `lastAccess` and returns the session summary with messages ordered by sequence.
export async function getSessionForUser({ userId, sessionId }) {
  const session = await Session.findOneAndUpdate(
    { sessionId, user: userId, deleting: { $ne: true } },
    { $set: { lastAccess: new Date() } },
    { returnDocument: "after" },
  ).lean();
  if (!session) {
    throw sessionNotFound();
  }
  const messages = await Message.find({ session: session._id }).sort({ sequence: 1 }).lean();
  return { ...toSessionSummary(session), messages: messages.map(toMessageResponse) };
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

// Allocates a monotonic sequence number and appends a single user or assistant message.
export async function createMessage({ userId, sessionId, role, content, events, llmMessages }) {
  const session = await ownedSession(userId, sessionId);
  const allocated = await Session.findOneAndUpdate(
    { _id: session._id, deleting: { $ne: true } },
    { $inc: { nextSequence: 1 } },
    { returnDocument: "after" },
  ).lean();
  if (!allocated) throw sessionNotFound();

  const doc = {
    session: session._id,
    sequence: allocated.nextSequence,
    role,
    content,
  };
  if (role === "assistant") {
    doc.events = events;
    doc.llmMessages = llmMessages;
  }
  const message = (await Message.create(doc)).toObject();

  const changes = { lastAccess: new Date() };
  // Title is decided strictly by the first user message (sequence 1) and never changed thereafter.
  if (role === "user" && message.sequence === 1) {
    changes.title = content.slice(0, 80);
  }
  const updated = await Session.updateOne(
    { _id: session._id, deleting: { $ne: true } },
    { $set: changes },
  );
  if (!updated.matchedCount) {
    // A concurrent delete can finish before an in-flight message insert does.
    await Message.deleteOne({ _id: message._id });
    throw sessionNotFound();
  }

  return { message: toMessageResponse(message) };
}

export async function deleteSessionForUser({ userId, sessionId }) {
  // The marker also fences in-flight message writes in createMessage, so a delete
  // cannot leave orphan messages. Keep it even though Atlas supports transactions.
  const session = await Session.findOneAndUpdate(
    { sessionId, user: userId },
    { $set: { deleting: true } },
    { returnDocument: "after" },
  ).lean();
  if (!session) return;
  await Message.deleteMany({ session: session._id });
  await Session.deleteOne({ _id: session._id });
}
