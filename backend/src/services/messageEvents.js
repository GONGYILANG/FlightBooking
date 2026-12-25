// Pairs assistant `tool_calls` with tool result messages and deduplicates `search_airports`
// options by IATA code across the reply without mutating the saved transcript.
export function toMessageEvents(llmMessages) {
  const calls = new Map();
  const seenAirports = new Set();
  const events = [];
  for (const message of llmMessages) {
    for (const call of message.tool_calls ?? []) calls.set(call.id, call.function);
    if (message.role !== "tool") continue;
    const call = calls.get(message.tool_call_id);
    if (!call) continue;
    let result = JSON.parse(message.content);
    if (call.name === "search_airports" && result.ok) {
      const airports = (result.data?.airports ?? []).filter(({ iataCode }) => {
        if (seenAirports.has(iataCode)) return false;
        seenAirports.add(iataCode);
        return true;
      });
      if (!airports.length) continue;
      result = { ...result, data: { ...result.data, airports } };
    }
    events.push({ tool: call.name, result });
  }
  return events;
}
