import { invalidRequest } from "../errors.js";
import { toMessageEvents } from "../services/messageEvents.js";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function requestBody(request) {
  if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) {
    throw invalidRequest([{ field: "body", message: "A JSON object is required" }]);
  }
  return request.body;
}

function rejectUnknownFields(body, allowed, fields) {
  for (const field of Object.keys(body)) {
    if (!allowed.has(field)) {
      fields.push({ field, message: `${field} is not allowed` });
    }
  }
}

function parseUuid(value, field, fields) {
  const parsed = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!uuidPattern.test(parsed)) {
    fields.push({ field, message: `${field} must be a canonical UUID` });
  }
  return parsed;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateCreateSession(request, _response, next) {
  const body = requestBody(request);
  const fields = [];
  rejectUnknownFields(body, new Set(["sessionId"]), fields);
  const sessionId = parseUuid(body.sessionId, "sessionId", fields);
  if (fields.length > 0) {
    throw invalidRequest(fields);
  }
  request.validatedBody = { sessionId };
  next();
}

export function validateSessionId(request, _response, next) {
  const fields = [];
  request.params.sessionId = parseUuid(request.params.sessionId, "sessionId", fields);
  if (fields.length > 0) {
    return next(invalidRequest(fields));
  }
  return next();
}

// Validate assistant/tool message transcripts at the persistence boundary; keep SDK extras intact.
function parseAssistantTranscript(llmMessages) {
  function invalid(message) {
    throw invalidRequest([{ field: "llmMessages", message }]);
  }
  if (!Array.isArray(llmMessages) || llmMessages.length < 1 || llmMessages.length > 100) {
    invalid("llmMessages must contain 1 to 100 model messages");
  }
  const pending = new Map();
  const seen = new Set();
  for (const message of llmMessages) {
    if (!isObject(message)) invalid("Each message must be a JSON object");
    if (message.role === "assistant") {
      if (pending.size) invalid("Tool results must precede the next assistant message");
      if (message.content !== null && typeof message.content !== "string") {
        invalid("Assistant content must be a string or null");
      }
      const calls = message.tool_calls ?? [];
      if (!Array.isArray(calls)) invalid("tool_calls must be an array or null");
      for (const call of calls) {
        if (
          !isObject(call) ||
          typeof call.id !== "string" ||
          !call.id ||
          seen.has(call.id) ||
          call.type !== "function" ||
          !isObject(call.function) ||
          typeof call.function.name !== "string" ||
          !call.function.name.trim() ||
          typeof call.function.arguments !== "string"
        ) {
          invalid("Each tool call needs a unique id, function name, and argument string");
        }
        seen.add(call.id);
        pending.set(call.id, call.function.name);
      }
    } else if (message.role === "tool") {
      if (!pending.has(message.tool_call_id) || typeof message.content !== "string") {
        invalid("Each tool result must match an unanswered tool call");
      }
      let result;
      try {
        result = JSON.parse(message.content);
      } catch {
        invalid("Tool content must be a JSON-encoded result object");
      }
      if (!isObject(result)) invalid("Tool content must encode a result object");
      pending.delete(message.tool_call_id);
    } else {
      invalid("llmMessages may only contain assistant and tool messages");
    }
  }
  const last = llmMessages.at(-1);
  const finalText =
    last.role === "assistant" && !last.tool_calls?.length && typeof last.content === "string"
      ? last.content.trim()
      : null;
  if (pending.size || !finalText) {
    invalid("An assistant message must resolve every tool call and end with assistant text");
  }
  return {
    content: finalText,
    events: toMessageEvents(llmMessages),
  };
}

export function validateCreateMessage(request, _response, next) {
  const body = requestBody(request);
  const fields = [];
  if (body.role === "user") {
    rejectUnknownFields(body, new Set(["role", "content"]), fields);
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!content || content.length > 4000) {
      fields.push({ field: "content", message: "content must contain 1 to 4000 characters" });
    }
    if (fields.length) throw invalidRequest(fields);
    request.validatedBody = { role: "user", content };
    return next();
  }
  if (body.role === "assistant") {
    rejectUnknownFields(body, new Set(["role", "llmMessages"]), fields);
    if (fields.length) throw invalidRequest(fields);
    const { content, events } = parseAssistantTranscript(body.llmMessages);
    request.validatedBody = {
      role: "assistant",
      content,
      events,
      llmMessages: body.llmMessages,
    };
    return next();
  }
  throw invalidRequest([{ field: "role", message: "role must be user or assistant" }]);
}
