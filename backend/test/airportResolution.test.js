import assert from "node:assert/strict";
import { test } from "node:test";
import request from "supertest";
import express from "express";
import airportRoutes from "../src/routes/airportRoutes.js";
import { errorHandler } from "../src/middleware/errorHandler.js";
import Airport from "../src/models/Airport.js";
import { toTurnEvents } from "../src/services/turnEvents.js";

const app = express();
app.use("/api/airports", airportRoutes);
app.use(errorHandler);

const airports = [
  ["PEK", "Beijing", "Beijing Capital International Airport"],
  ["PKX", "Beijing", "Beijing Daxing International Airport"],
  ["PVG", "Shanghai", "Shanghai Pudong International Airport"],
  ["IXC", "Chandigarh", "Shaheed Bhagat Singh International Airport"],
  ["BWI", "Baltimore", "Baltimore/Washington International Thurgood Marshall Airport"],
].map(([iataCode, cityName, name], index) => ({
  _id: String(index),
  id: String(index),
  iataCode,
  cityName,
  name,
  countryCode: "XX",
  timezone: "UTC",
}));

test("explicit matching supports partial airport names and avoids code substring collisions", async (t) => {
  t.mock.method(Airport, "aggregate", async (pipeline) => {
    const conditions = pipeline[0].$match.$or;
    const limit = pipeline.find((stage) => stage.$limit).$limit;
    return airports
      .filter((airport) =>
        conditions.some((condition) =>
          Object.entries(condition).some(([field, regex]) => regex.test(airport[field])),
        ),
      )
      .slice(0, limit);
  });
  const codes = async (q, match) => {
    const response = await request(app)
      .get("/api/airports/search")
      .query({ q, ...(match && { match }) })
      .expect(200);
    return response.body.data.airports.map((airport) => airport.iataCode);
  };
  assert.deepEqual(
    await codes("SHA"),
    ["PVG", "IXC", "BWI"],
    "Reproduces the screenshot's unrelated matches",
  );
  assert.deepEqual(await codes("SHA", "exact"), []);
  assert.deepEqual(await codes("Shanghai", "exact"), ["PVG"]);
  assert.deepEqual(await codes("Beijing", "exact"), ["PEK", "PKX"]);
  assert.deepEqual(await codes("pek", "exact"), ["PEK"]);
  assert.deepEqual(await codes("Bei"), ["PEK", "PKX"]);
  assert.deepEqual(await codes("Pudong", "fuzzy"), ["PVG"]);
  assert.deepEqual(await codes("Pudong", "exact"), []);
  assert.deepEqual(await codes("shang hai"), ["PVG"]);
  assert.deepEqual(await codes("  bei   jing  "), ["PEK", "PKX"]);
  assert.deepEqual(await codes("Beijing Capital"), ["PEK"]);
  assert.deepEqual(await codes("shang hai", "exact"), []);
  assert.deepEqual(await codes("Bei.* jing"), []);
  assert.deepEqual(await codes(".*", "exact"), []);
  await request(app)
    .get("/api/airports/search")
    .query({ q: "Shanghai", match: "unknown" })
    .expect(400);
});

test("toTurnEvents deduplicates repeated airports across a turn and skips empty airport events", () => {
  const messages = [
    { role: "user", content: "Find flights from Shanghai" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "c1", type: "function", function: { name: "search_airports", arguments: '{"query":"Pudong"}' } },
        { id: "c2", type: "function", function: { name: "search_airports", arguments: '{"query":"Shanghai"}' } },
        { id: "c3", type: "function", function: { name: "search_airports", arguments: '{"query":"PVG"}' } },
        { id: "c4", type: "function", function: { name: "search_airports", arguments: '{"query":"Unlisted"}' } },
      ],
    },
    { role: "tool", tool_call_id: "c1", content: JSON.stringify({ ok: true, status: 200, data: { airports: [airports[2]] } }) },
    { role: "tool", tool_call_id: "c2", content: JSON.stringify({ ok: true, status: 200, data: { airports: [airports[2], airports[0]] } }) },
    { role: "tool", tool_call_id: "c3", content: JSON.stringify({ ok: true, status: 200, data: { airports: [airports[2]] } }) },
    { role: "tool", tool_call_id: "c4", content: JSON.stringify({ ok: true, status: 200, data: { airports: [] } }) },
  ];
  const events = toTurnEvents(messages);
  assert.deepEqual(
    events.map((event) => event.result.data.airports.map((a) => a.iataCode)),
    [["PVG"], ["PEK"]],
  );
});
