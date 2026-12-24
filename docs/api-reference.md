# Flight Booking Backend API Reference

HTTP API reference for the Node.js backend (`backend/src`).

- **Default base URL:** `http://localhost:3000`
- **Content type:** `Content-Type: application/json`
- **Request body limit:** `100 KiB` (up to `2 MiB` for `/api/sessions/*`)

---

## Endpoint Overview

| Resource | Method | Path | Auth |
| --- | --- | --- | --- |
| Health | `GET` | `/api/health` | Public |
| Auth | `POST` | `/api/auth/register` | Public |
| Auth | `POST` | `/api/auth/login` | Public |
| Auth | `POST` | `/api/auth/logout` | User |
| Auth | `GET` | `/api/auth/me` | User |
| Airports | `GET` | `/api/airports/search` | Public |
| Airlines | `GET` | `/api/airlines` | Public |
| Flights | `GET` | `/api/flights/search` | Public |
| Flights | `GET` | `/api/flights/:flightId` | Public |
| Flights | `GET` | `/api/flights/:flightId/seats` | Public |
| Bookings | `POST` | `/api/bookings` | User |
| Bookings | `GET` | `/api/bookings/me` | User |
| Bookings | `GET` | `/api/bookings/:bookingId` | User |
| Bookings | `PATCH` | `/api/bookings/:bookingId/cancel` | User |
| Sessions | `POST` | `/api/sessions` | User |
| Sessions | `GET` | `/api/sessions` | User |
| Sessions | `GET` | `/api/sessions/:sessionId` | User |
| Sessions | `POST` | `/api/sessions/:sessionId/turns` | User |
| Sessions | `DELETE` | `/api/sessions/:sessionId` | User |
| Admin | `GET` | `/api/admin/users` | Admin |
| Admin | `GET` | `/api/admin/users/:userId` | Admin |
| Admin | `PATCH` | `/api/admin/users/:userId/status` | Admin |
| Admin | `GET` | `/api/admin/bookings` | Admin |
| Admin | `PATCH` | `/api/admin/bookings/:bookingId/cancel` | Admin |
| Admin | `GET` | `/api/admin/flights` | Admin |
| Admin | `GET` | `/api/admin/flights/:flightId` | Admin |
| Admin | `PATCH` | `/api/admin/flights/:flightId/schedule` | Admin |
| Admin | `PATCH` | `/api/admin/flights/:flightId` | Admin |

---

## Conventions

- **Authentication:** Protected endpoints require `Authorization: Bearer <accessToken>` (24h JWT). Invalid/missing/expired/revoked tokens return `401`. Locked or disabled users return `403 ACCOUNT_NOT_ACTIVE`. Admin endpoints require `role = ADMIN` and `status = ACTIVE` (`403 ADMIN_REQUIRED` otherwise).
- **Timestamps & Dates:** All timestamps are ISO 8601 UTC strings (e.g. `2026-12-08T00:30:00.000Z`). Flight search dates (`YYYY-MM-DD`) are interpreted in the origin airport's local time zone (`MORNING`: `[00:00, 12:00)`, `AFTERNOON`: `[12:00, 24:00)`).
- **Money:** Currency is `USD`; amounts are fixed two-decimal strings (e.g. `"380.00"`).
- **Pagination:** 1-indexed pages returning `{ page, limit, totalItems, totalPages }`.
- **Error Envelope:**
  ```json
  {
    "error": {
      "code": "INVALID_REQUEST",
      "message": "One or more request fields are invalid",
      "details": {
        "fields": [{ "field": "origin", "message": "origin must be a three-letter IATA airport code" }]
      }
    }
  }
  ```
  `details.fields` is included only for validation errors.

---

## Data Objects

### User

```json
{
  "id": "66a1b2c3d4e5f67890123456",
  "email": "student@example.com",
  "displayName": "Student",
  "status": "ACTIVE",
  "role": "USER"
}
```

- `status`: `ACTIVE` | `LOCKED` | `DISABLED`
- `role`: `USER` | `ADMIN`

### Airport

```json
{
  "id": "66a1b2c3d4e5f67890120002",
  "iataCode": "PEK",
  "name": "Beijing Capital International Airport",
  "cityName": "Beijing",
  "countryCode": "CN",
  "timezone": "Asia/Shanghai"
}
```

### Flight

```json
{
  "id": "66a1b2c3d4e5f67890123456",
  "flightNumber": "CX101",
  "airline": { "id": "66a1b2c3d4e5f67890120001", "code": "CX", "name": "Cathay Pacific" },
  "originAirport": { "...": "Airport" },
  "destinationAirport": { "...": "Airport" },
  "departureAt": "2026-12-08T00:30:00.000Z",
  "arrivalAt": "2026-12-08T04:00:00.000Z",
  "scheduledDepartureAt": "2026-12-08T00:30:00.000Z",
  "scheduledArrivalAt": "2026-12-08T04:00:00.000Z",
  "scheduleChanged": false,
  "durationMinutes": 210,
  "price": { "amount": "380.00", "currency": "USD" },
  "totalSeats": 180,
  "availableSeats": 42,
  "status": "SCHEDULED"
}
```

- `status`: `SCHEDULED` | `DELAYED` | `CANCELLED` | `DEPARTED` | `ARRIVED` (only future `SCHEDULED` / `DELAYED` flights are bookable).
- `scheduledDepartureAt` / `scheduledArrivalAt` hold the original schedule; `departureAt` / `arrivalAt` hold the current effective schedule.

### Booking

```json
{
  "id": "66a1b2c3d4e5f67890123499",
  "bookingReference": "BK1A2B3C4D5E6",
  "flight": { "...": "Flight" },
  "seatCount": 2,
  "seatNumbers": ["1A", "1B"],
  "pricing": { "unitAmount": "380.00", "totalAmount": "760.00", "currency": "USD" },
  "source": "UI",
  "status": "CONFIRMED",
  "cancellation": null,
  "createdAt": "2026-08-24T10:00:00.000Z",
  "updatedAt": "2026-08-24T10:00:00.000Z",
  "cancelledAt": null
}
```

- `source`: `UI` | `AI`; `status`: `CONFIRMED` | `CANCELLED`.
- `pricing` is an immutable snapshot from booking creation. `seatNumbers` remains populated after cancellation.

### Session & Turn

Session summary:

```json
{
  "sessionId": "d15ed6e0-e750-4af7-b284-001462f33279",
  "title": "Find flights.",
  "createdAt": "2026-09-17T09:55:00.000Z",
  "updatedAt": "2026-09-17T09:55:10.000Z",
  "lastAccess": "2026-09-17T09:55:10.000Z"
}
```

Turn object (included in `session.turns[]` and `POST /api/sessions/:sessionId/turns`):

```json
{
  "turnId": "16deaf91-c2aa-48a9-b6cd-14d09ba50af9",
  "sequence": 1,
  "messages": [
    { "role": "user", "content": "Find flights." },
    {
      "role": "assistant",
      "content": null,
      "tool_calls": [
        { "id": "call-1", "type": "function", "function": { "name": "search_flights", "arguments": "{}" } }
      ]
    },
    { "role": "tool", "tool_call_id": "call-1", "content": "{\"ok\":true,\"status\":200,\"data\":{\"flights\":[]}}" },
    { "role": "assistant", "content": "No flights found." }
  ],
  "view": {
    "userMessage": "Find flights.",
    "assistantMessage": "No flights found.",
    "events": [
      { "tool": "search_flights", "result": { "ok": true, "status": 200, "data": { "flights": [] } } }
    ]
  },
  "createdAt": "2026-09-17T09:55:00.000Z",
  "updatedAt": "2026-09-17T09:55:10.000Z"
}
```

- `view` is derived server-side from `messages` (never submitted by callers). Within a turn, empty `search_airports` results are omitted and duplicate airport IATA codes are deduplicated.

---

## Health

### `GET /api/health`

Returns `200` when healthy, or `503` when the database is unavailable.

```json
{
  "status": "ok",
  "timestamp": "2026-08-24T10:00:00.000Z",
  "uptimeSeconds": 3600,
  "database": { "status": "connected", "name": "flightBookingDB" }
}
```

---

## Authentication

### `POST /api/auth/register`

Creates a `USER` account and issues an access token.

| Field | Required | Rules |
| --- | --- | --- |
| `email` | Yes | Valid email, trimmed & lowercased, max 320 chars. |
| `password` | Yes | 8–72 UTF-8 bytes. |
| `displayName` | Yes | Trimmed length 2–120 chars. |

- **Response (`201`):** `{ data: { user, accessToken, tokenType: "Bearer", expiresIn: "24h" } }`
- **Errors:** `400 INVALID_REQUEST`, `409 EMAIL_ALREADY_REGISTERED`

### `POST /api/auth/login`

Signs in with `{ email, password }`.

- **Response (`200`):** Same `data` shape as register.
- **Errors:** `400 INVALID_REQUEST`, `401 INVALID_CREDENTIALS`, `403 ACCOUNT_NOT_ACTIVE`

### `POST /api/auth/logout`

Revokes the current Bearer token only (other active sessions for the same user remain valid). No request body.

- **Response (`204`):** Empty body.

### `GET /api/auth/me`

Returns the authenticated user.

- **Response (`200`):** `{ data: { user } }`

---

## Airports & Airlines

### `GET /api/airports/search`

Searches airports by IATA code, airport name, or city name.

| Query | Required | Default | Rules |
| --- | --- | --- | --- |
| `q` | Yes | — | 1–80 chars, case-insensitive. |
| `limit` | No | `10` | Integer `1..20`. |
| `match` | No | `fuzzy` | `fuzzy` (substring, tolerates spaces inside city names) or `exact` (full IATA/city/name). |

- **Response (`200`):** `{ data: { airports: Airport[] } }` (ranked: exact IATA → IATA prefix → exact city → city prefix → airport name prefix).

### `GET /api/airlines`

Returns all active airlines ordered by name and code.

- **Response (`200`):** `{ data: { airlines: [{ code, name }] } }`

---

## Flights

### `GET /api/flights/search`

Searches bookable future direct flights (`SCHEDULED` or `DELAYED`) with sufficient available seats.

| Query | Required | Default | Rules |
| --- | --- | --- | --- |
| `origin` | Yes | — | 3-letter IATA code. |
| `destination` | Yes | — | 3-letter IATA code, `!= origin`. |
| `departureDate` | Date or range | — | `YYYY-MM-DD` (cannot be combined with range params). |
| `departureDateFrom` | With `To` | — | Inclusive start `YYYY-MM-DD`. |
| `departureDateTo` | With `From` | — | Inclusive end `YYYY-MM-DD`, `>= From`, span `<= 31` days. |
| `departurePeriod` | No | `null` | `MORNING` or `AFTERNOON`. |
| `airlineCode` | No | `null` | Enabled 2–3 char airline code. |
| `passengers` | No | `1` | Integer `1..9`. |
| `page` | No | `1` | Integer `1..10000`. |
| `limit` | No | `20` | Integer `1..50`. |
| `sortBy` | No | `departureAt` | `departureAt` \| `arrivalAt` \| `availableSeats` \| `price`. |
| `sortOrder` | No | `asc` | `asc` \| `desc`. |

- **Response (`200`):**
  ```json
  {
    "data": {
      "flights": [{ "...": "Flight" }],
      "pagination": { "page": 1, "limit": 20, "totalItems": 1, "totalPages": 1 },
      "search": {
        "origin": "PEK",
        "destination": "HKG",
        "departureDate": "2026-12-08",
        "departurePeriod": null,
        "departureTimezone": "Asia/Shanghai",
        "airlineCode": null,
        "passengers": 1,
        "sortBy": "departureAt",
        "sortOrder": "asc"
      }
    }
  }
  ```
  Range queries return `departureDateFrom` and `departureDateTo` instead of `departureDate` in `search`.
- **Errors:** `400 INVALID_REQUEST` (invalid params, unknown airport/airline).

### `GET /api/flights/:flightId`

Returns one flight by ID.

- **Response (`200`):** `{ data: { flight: Flight } }`
- **Errors:** `400 INVALID_REQUEST`, `404 FLIGHT_NOT_FOUND`

### `GET /api/flights/:flightId/seats`

Returns cabin layout and currently claimed seat numbers for rendering a seat map. Columns are fixed `A`–`F`, rows start at `1` up to `totalSeats`. Does not reserve seats.

- **Response (`200`):**
  ```json
  {
    "data": {
      "flightId": "66a1b2c3d4e5f67890123456",
      "totalSeats": 250,
      "availableSeats": 248,
      "layout": { "columns": ["A", "B", "C", "D", "E", "F"] },
      "claimedSeatNumbers": ["12A", "12B"]
    }
  }
  ```
- **Errors:** `400 INVALID_REQUEST`, `404 FLIGHT_NOT_FOUND`

---

## Bookings

All booking endpoints are scoped to the authenticated user.

### `POST /api/bookings`

Creates a booking, assigns seats (auto or manual), and decrements availability atomically.

| Field | Required | Default | Rules |
| --- | --- | --- | --- |
| `flightId` | Yes | — | Valid ID of a future `SCHEDULED` / `DELAYED` flight. |
| `seatCount` | No | `seatNumbers.length` or `1` | Integer `1..9`; must match `seatNumbers.length` if both provided. |
| `seatNumbers` | No | Auto-assigned (`1A`, `1B`, …) | 1–9 distinct seat codes (`A`–`F`) within flight capacity. |
| `source` | No | `UI` | `UI` \| `AI`. |
| `idempotencyKey` | Yes | — | Canonical UUID (scoped per user). |

- **Idempotency:** Reusing the same `idempotencyKey` with identical payload returns `200` with `meta.idempotentReplay = true` and the original booking (seat order in `seatNumbers` is ignored). Reusing the key with different fields returns `409 IDEMPOTENCY_KEY_CONFLICT`. On timeout or `500 BOOKING_CREATION_FAILED`, retry with the same `idempotencyKey`.
- **Response (`201` / `200`):** `{ data: { booking: Booking }, meta: { idempotentReplay: false } }`
- **Errors:** `400 INVALID_REQUEST`, `409 FLIGHT_NOT_FOUND_OR_SOLD_OUT`, `409 SEAT_UNAVAILABLE`, `409 IDEMPOTENCY_KEY_CONFLICT`, `409 BOOKING_CUTOFF_PASSED`, `500 BOOKING_CREATION_FAILED`, `500 BOOKING_CONSISTENCY_ERROR`, `503 BOOKING_WRITES_PAUSED`

### `GET /api/bookings/me`

Lists the current user's bookings ordered by `createdAt DESC`.

| Query | Required | Default | Rules |
| --- | --- | --- | --- |
| `page` | No | `1` | Integer `1..10000`. |
| `limit` | No | `20` | Integer `1..50`. |

- **Response (`200`):** `{ data: { bookings: Booking[], pagination } }`

### `GET /api/bookings/:bookingId`

Returns one booking owned by the current user.

- **Response (`200`):** `{ data: { booking: Booking } }`
- **Errors:** `400 INVALID_REQUEST`, `404 BOOKING_NOT_FOUND`

### `PATCH /api/bookings/:bookingId/cancel`

Cancels a confirmed booking on a future `SCHEDULED` or `DELAYED` flight and restores its seats. No request body required.

- **Idempotency:** Cancelling an already-cancelled booking returns `200` with `meta.alreadyCancelled = true`. On timeout or `500 BOOKING_CANCELLATION_FAILED`, retry safely.
- **Response (`200`):** `{ data: { booking: Booking }, meta: { alreadyCancelled: false } }`
- **Errors:** `400 INVALID_REQUEST`, `404 BOOKING_NOT_FOUND`, `409 BOOKING_NOT_CANCELLABLE`, `500 BOOKING_CANCELLATION_FAILED`, `500 BOOKING_CONSISTENCY_ERROR`, `503 BOOKING_WRITES_PAUSED`

---

## Sessions & Turns

All session endpoints are scoped to the authenticated user and reject unknown body fields.

### `POST /api/sessions`

Creates a conversation session (idempotent for the owner).

- **Request:** `{ "sessionId": "<canonical UUID>" }`
- **Response (`201` new / `200` existing):** `{ data: { session: SessionSummary }, meta: { alreadyExists: false } }`
- **Notes:** Initial `title` is `"New conversation"`; saving the first turn (`sequence = 1`) sets `title` to the first 80 characters of the user message.
- **Errors:** `400 INVALID_REQUEST`, `409 SESSION_ID_CONFLICT` (UUID belongs to another user or is being deleted)

### `GET /api/sessions`

Lists all session summaries for the current user, ordered by `lastAccess DESC`.

- **Response (`200`):** `{ data: { sessions: SessionSummary[] } }`

### `GET /api/sessions/:sessionId`

Returns a session and all of its turns ordered by `sequence ASC`. Refreshes `lastAccess`.

- **Response (`200`):** `{ data: { session: { ...SessionSummary, turns: Turn[] } } }`
- **Errors:** `400 INVALID_REQUEST`, `404 SESSION_NOT_FOUND`

### `POST /api/sessions/:sessionId/turns`

Persists one completed conversation turn in a single write.

- **Request:**
  ```json
  {
    "turnId": "16deaf91-c2aa-48a9-b6cd-14d09ba50af9",
    "messages": [
      { "role": "user", "content": "Hello." },
      { "role": "assistant", "content": "How can I help with your flight?" }
    ]
  }
  ```
- **Validation rules:**
  - `turnId`: canonical UUID, unique within the session.
  - `messages`: array of 1–100 message objects starting with a nonblank `user` message (max 4000 chars), followed only by `assistant` and `tool` messages.
  - Every `tool_calls` entry must have a unique `id`, `type: "function"`, `function.name`, and string `function.arguments`; all tool calls must be answered by matching `tool` messages (containing JSON objects) before the next `assistant` message.
  - The final message must be an `assistant` message with nonblank text and no unanswered `tool_calls`.
- **Response (`201`):** `{ data: { turn: Turn } }`
- **Errors:** `400 INVALID_REQUEST`, `404 SESSION_NOT_FOUND`, `409 TURN_ID_CONFLICT`

### `DELETE /api/sessions/:sessionId`

Permanently deletes the session and all associated turns.

- **Response (`204`):** Empty body (also returned if the session does not exist or belongs to another user).

---

## Administration

All `/api/admin/*` endpoints require an active `ADMIN` account (`403 ADMIN_REQUIRED` for normal users).

### `GET /api/admin/users`

Lists users ordered by `createdAt DESC`.

| Query | Required | Default | Rules |
| --- | --- | --- | --- |
| `q` | No | — | Case-insensitive email/displayName substring, 1–100 chars. |
| `status` | No | — | `ACTIVE` \| `LOCKED` \| `DISABLED`. |
| `role` | No | — | `USER` \| `ADMIN`. |
| `page` / `limit` | No | `1` / `20` | `1..10000` / `1..50`. |

- **Response (`200`):** `{ data: { users: AdminUser[], pagination } }`

### `GET /api/admin/users/:userId`

Returns user details, latest status change, and booking summary.

- **Response (`200`):** `{ data: { user, statusChange, bookingSummary: { total, confirmed, cancelled } } }`
- **Errors:** `400 INVALID_REQUEST`, `404 USER_NOT_FOUND`

### `PATCH /api/admin/users/:userId/status`

Updates a non-admin user's status (`ACTIVE` | `LOCKED` | `DISABLED`).

- **Request:** `{ "status": "LOCKED", "reason": "Suspicious account activity" }` (`reason`: 3–500 trimmed chars).
- **Rules:** Cannot lock/disable oneself or another admin. Replaying the current status returns `meta.changed = false`.
- **Response (`200`):** `{ data: { user, statusChange }, meta: { changed: true } }`

### `GET /api/admin/bookings`

Lists all users' bookings ordered by `createdAt DESC`. Each booking includes a `user` summary.

| Query | Required | Default | Rules |
| --- | --- | --- | --- |
| `userId` / `flightId` | No | — | Valid ID. |
| `bookingReference` | No | — | Exact booking reference (e.g. `BK1A2B3C4D5E6`). |
| `status` | No | — | `CONFIRMED` \| `CANCELLED`. |
| `source` | No | — | `UI` \| `AI`. |
| `createdFrom` / `createdTo` | No | — | ISO 8601 timestamps. |
| `page` / `limit` | No | `1` / `20` | `1..10000` / `1..50`. |

- **Response (`200`):** `{ data: { bookings: AdminBooking[], pagination } }`

### `PATCH /api/admin/bookings/:bookingId/cancel`

Cancels a confirmed booking on a future `SCHEDULED` or `DELAYED` flight (`cancellation.source = "ADMIN"`).

- **Request:** `{ "reason": "Cancelled after customer support request" }` (`reason`: 3–500 trimmed chars).
- **Response (`200`):** `{ data: { booking: AdminBooking }, meta: { alreadyCancelled: false } }`

### `GET /api/admin/flights`

Lists all flights (including past, `CANCELLED`, `DEPARTED`, and `ARRIVED`).

| Query | Required | Default | Rules |
| --- | --- | --- | --- |
| `flightNumber` | No | — | Exact 2–12 char alphanumeric code. |
| `airlineCode` | No | — | Existing 2–3 char airline code. |
| `origin` / `destination` | No | — | Existing 3-letter IATA codes (`origin != destination`). |
| `status` | No | — | Any flight status. |
| `departureFrom` / `departureTo` | No | — | Inclusive ISO 8601 timestamps (`To >= From`). |
| `sortBy` / `sortOrder` | No | `departureAt` / `asc` | `departureAt` \| `arrivalAt` \| `availableSeats` \| `price` \| `createdAt`; `asc` \| `desc`. |
| `page` / `limit` | No | `1` / `20` | `1..10000` / `1..50`. |

- **Response (`200`):** `{ data: { flights: AdminFlightSummary[], pagination } }`

### `GET /api/admin/flights/:flightId`

Returns full admin flight details, extending `Flight` with `priceCents`, `statusUpdatedAt`, `statusUpdatedBy`, `statusReason`, `scheduleVersion`, and `scheduleChanges[]`.

- **Response (`200`):** `{ data: { flight: AdminFlight } }`
- **Errors:** `400 INVALID_REQUEST`, `404 FLIGHT_NOT_FOUND`

### `PATCH /api/admin/flights/:flightId/schedule`

Updates the effective departure/arrival schedule of a future `SCHEDULED` or `DELAYED` flight using optimistic concurrency (`expectedScheduleVersion`).

- **Request:**
  ```json
  {
    "departureAt": "2026-12-08T02:30:00.000Z",
    "arrivalAt": "2026-12-08T06:00:00.000Z",
    "expectedScheduleVersion": 0,
    "reason": "Operational delay"
  }
  ```
- **Rules:** Timestamps must include timezone offset/`Z`, `departureAt` must be in the future, `arrivalAt > departureAt`. Delaying a `SCHEDULED` flight transitions it to `DELAYED`. Replaying identical times and version returns `meta.changed = false`.
- **Response (`200`):** `{ data: { flight: AdminFlight }, meta: { changed: true, affectedBookings: 0 } }`
- **Errors:** `400 INVALID_REQUEST`, `400 INVALID_FLIGHT_SCHEDULE`, `409 FLIGHT_SCHEDULE_CONFLICT`, `409 FLIGHT_SCHEDULE_IN_PAST`, `409 FLIGHT_SCHEDULE_NOT_EDITABLE`

### `PATCH /api/admin/flights/:flightId`

Updates flight `status`, `priceCents`, or both.

- **Request:** `{ "status": "DELAYED", "priceCents": 42000, "reason": "Operational delay" }`
- **Rules:**
  - At least one of `status` or `priceCents` is required.
  - `priceCents` must be a positive integer and is editable only on `SCHEDULED` / `DELAYED` flights (does not affect existing bookings).
  - Status changes require `reason` (3–500 chars). Allowed transitions: `SCHEDULED → DELAYED | CANCELLED | DEPARTED`, `DELAYED → SCHEDULED | CANCELLED | DEPARTED`, `DEPARTED → ARRIVED`. `CANCELLED` and `ARRIVED` are terminal.
  - Transitioning to `CANCELLED` automatically cancels all confirmed bookings on the flight and restores seats (safe to retry on `500 ADMIN_CONSISTENCY_ERROR`).
- **Response (`200`):** `{ data: { flight: AdminFlight }, meta: { changed: true, changedFields: ["status", "priceCents"], affectedBookings: 0 } }`

---

## Error Codes

| Status | Code | Description |
| --- | --- | --- |
| 400 | `INVALID_REQUEST` | Request body, path, or query validation failed. |
| 400 | `INVALID_ID` | Malformed ObjectId or UUID. |
| 400 | `ADMIN_REASON_REQUIRED` | Missing or invalid reason for an admin action. |
| 400 | `INVALID_FLIGHT_SCHEDULE` | Arrival is not after departure. |
| 401 | `AUTH_REQUIRED` | Missing or malformed Bearer token. |
| 401 | `INVALID_CREDENTIALS` | Incorrect email or password. |
| 401 | `INVALID_TOKEN` | Invalid JWT signature or user reference. |
| 401 | `TOKEN_EXPIRED` | JWT has expired. |
| 401 | `TOKEN_REVOKED` | Token was revoked via logout. |
| 403 | `ACCOUNT_NOT_ACTIVE` | Account is locked or disabled. |
| 403 | `ADMIN_REQUIRED` | Endpoint requires an active administrator. |
| 404 | `USER_NOT_FOUND` | User does not exist. |
| 404 | `FLIGHT_NOT_FOUND` | Flight does not exist. |
| 404 | `BOOKING_NOT_FOUND` | Booking does not exist or belongs to another user. |
| 404 | `SESSION_NOT_FOUND` | Session does not exist or belongs to another user. |
| 404 | `ROUTE_NOT_FOUND` | Unknown HTTP method or path. |
| 409 | `EMAIL_ALREADY_REGISTERED` | Email is already in use. |
| 409 | `FLIGHT_NOT_FOUND_OR_SOLD_OUT` | Flight is not bookable or has insufficient seats. |
| 409 | `SEAT_UNAVAILABLE` | One or more requested seats are already taken. |
| 409 | `IDEMPOTENCY_KEY_CONFLICT` | Booking `idempotencyKey` was reused with different parameters. |
| 409 | `BOOKING_CUTOFF_PASSED` | Booking window for the flight has closed. |
| 409 | `BOOKING_NOT_CANCELLABLE` | Booking cannot be cancelled in its current state. |
| 409 | `SESSION_ID_CONFLICT` | Session UUID is unavailable (owned by another user or being deleted). |
| 409 | `TURN_ID_CONFLICT` | Turn UUID already exists in this session. |
| 409 | `INVALID_STATUS_TRANSITION` | Disallowed flight status transition. |
| 409 | `FLIGHT_PRICE_NOT_EDITABLE` | Flight status does not allow price changes. |
| 409 | `FLIGHT_SCHEDULE_NOT_EDITABLE` | Flight status does not allow schedule changes. |
| 409 | `FLIGHT_SCHEDULE_CONFLICT` | `expectedScheduleVersion` is stale. |
| 409 | `FLIGHT_SCHEDULE_IN_PAST` | New departure time is not in the future. |
| 409 | `USER_STATUS_CONFLICT` | Concurrent user status change conflict. |
| 409 | `FLIGHT_UPDATE_CONFLICT` | Concurrent flight update conflict. |
| 500 | `BOOKING_CREATION_FAILED` | Booking creation outcome uncertain; retry with the same `idempotencyKey`. |
| 500 | `BOOKING_CANCELLATION_FAILED` | Cancellation outcome uncertain; retry cancellation safely. |
| 500 | `BOOKING_CONSISTENCY_ERROR` | Booking/inventory consistency check failed. |
| 500 | `ADMIN_CONSISTENCY_ERROR` | Admin cancellation cleanup incomplete; retry request. |
| 503 | `BOOKING_WRITES_PAUSED` | Booking creation and cancellation are temporarily paused. |
