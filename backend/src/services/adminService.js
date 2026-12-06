import mongoose from "mongoose";
import { invalidRequest, serviceError } from "../errors.js";
import Airline from "../models/Airline.js";
import Airport from "../models/Airport.js";
import Booking from "../models/Booking.js";
import Flight from "../models/Flight.js";
import User from "../models/User.js";
import {
  assertBookingWritesEnabled,
  cancelBookingRecord,
  cancelFlightBookings,
  toBookingResponse,
  toIsoString,
} from "./bookingService.js";
import {
  bookableFlightStatuses,
  flightPopulate,
  toFlightResponse,
} from "./flightService.js";

const allowedStatusTransitions = new Map([
  ["SCHEDULED", new Set(["DELAYED", "CANCELLED", "DEPARTED"])],
  ["DELAYED", new Set(["SCHEDULED", "CANCELLED", "DEPARTED"])],
  ["DEPARTED", new Set(["ARRIVED"])],
  ["CANCELLED", new Set()],
  ["ARRIVED", new Set()],
]);
// Safe User fields exposed to administrators when a user reference is populated
// (never includes passwordHash / tokens).
const userSummaryFields = "email displayName status role";
const flightAuditPopulate = [
  ...flightPopulate,
  { path: "statusUpdatedBy", select: userSummaryFields },
  { path: "scheduleUpdatedBy", select: userSummaryFields },
  { path: "scheduleChanges.changedBy", select: userSummaryFields },
];
// Booking owner, cancelling actor and the flight (with airline/airports) for admin booking DTOs.
const bookingPopulate = [
  { path: "user", select: userSummaryFields },
  { path: "cancelledBy", select: userSummaryFields },
  { path: "flight", populate: flightPopulate },
];

// Escapes user input so it is matched literally inside a RegExp (prevents regex injection).
function escapeRegularExpression(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Builds a Mongo filter from optional criteria: entries whose value is null/undefined
// (i.e. filters the client did not send) are dropped.
function compactFilter(conditions) {
  return Object.fromEntries(
    // Filter out null/undefined values, but keep falsy values like 0 or ""
    Object.entries(conditions).filter(([, value]) => value != null),
  );
}

// Inclusive date range condition, or null when neither bound is given.
function dateRange(from, to) {
  if (!from && !to) {
    return null;
  }
  return compactFilter({ $gte: from, $lte: to });
}

// Shared offset pagination for admin list endpoints. The page query and the total
// count run in parallel; `_id` in `sort` acts as a tiebreaker for stable ordering.
async function paginate(Model, filter, { sort, page, limit, populate }) {
  let query = Model.find(filter)
    .sort(sort)
    .skip((page - 1) * limit)
    .limit(limit);
  if (populate) {
    query = query.populate(populate);
  }
  const [items, totalItems] = await Promise.all([
    query.lean(),
    Model.countDocuments(filter),
  ]);
  return {
    items,
    pagination: {
      page,
      limit,
      totalItems,
      totalPages: Math.ceil(totalItems / limit),
    },
  };
}

function assertUserFound(user) {
  if (!user) {
    throw serviceError("USER_NOT_FOUND", "User was not found", 404);
  }
  return user;
}

// Null-safe user summary for admin DTOs and audit references:
// - null / a dangling reference (populate yields null)  -> null
// - an unpopulated ObjectId                             -> { id }
// - a populated User document                           -> full safe summary
function toAdminUserSummary(user) {
  if (!user) {
    return null;
  }
  if (!user.email) {
    return { id: (user._id ?? user).toString() };
  }
  return {
    id: user._id.toString(),
    email: user.email,
    displayName: user.displayName,
    status: user.status,
    role: user.role,
  };
}

// Administrator User object returned by the /api/admin/users endpoints.
function toAdminUserResponse(user) {
  return {
    ...toAdminUserSummary(user),
    createdAt: toIsoString(user.createdAt),
    updatedAt: toIsoString(user.updatedAt),
  };
}

// Public Booking DTO + owner summary + who cancelled it (admin-only fields).
// Expects a booking populated with `bookingPopulate`.
function toAdminBookingResponse(booking) {
  const response = toBookingResponse(booking);
  return {
    ...response,
    user: toAdminUserSummary(booking.user),
    cancellation: response.cancellation && {
      ...response.cancellation,
      cancelledBy: toAdminUserSummary(booking.cancelledBy),
    },
  };
}

function toScheduleChangeResponse(change) {
  return {
    revision: change.revision,
    previousDepartureAt: toIsoString(change.previousDepartureAt),
    previousArrivalAt: toIsoString(change.previousArrivalAt),
    departureAt: toIsoString(change.departureAt),
    arrivalAt: toIsoString(change.arrivalAt),
    changedAt: toIsoString(change.changedAt),
    changedBy: toAdminUserSummary(change.changedBy),
    reason: change.reason,
  };
}

function toAdminFlightResponse(flight, { includeScheduleHistory = false } = {}) {
  const response = {
    ...toFlightResponse(flight),
    priceCents: flight.priceCents,
    statusUpdatedAt: toIsoString(flight.statusUpdatedAt),
    statusUpdatedBy: toAdminUserSummary(flight.statusUpdatedBy),
    statusReason: flight.statusReason ?? null,
    scheduleVersion: flight.scheduleVersion ?? 0,
    scheduleUpdatedAt: toIsoString(flight.scheduleUpdatedAt),
    scheduleUpdatedBy: toAdminUserSummary(flight.scheduleUpdatedBy),
    scheduleReason: flight.scheduleReason ?? null,
  };
  if (includeScheduleHistory) {
    response.scheduleChanges = (flight.scheduleChanges ?? []).map(
      toScheduleChangeResponse,
    );
  }
  return response;
}

async function loadAdminFlight(flightId) {
  const flight = await Flight.findById(flightId)
    .populate(flightAuditPopulate)
    .lean();
  if (!flight) {
    throw serviceError("FLIGHT_NOT_FOUND", "Flight was not found", 404);
  }
  return toAdminFlightResponse(flight, { includeScheduleHistory: true });
}

function adminConsistencyError(operation, context = {}) {
  console.error("Administrator operation consistency failure", {
    operation,
    userId: context.userId?.toString(),
    bookingId: context.bookingId?.toString(),
    flightId: context.flightId?.toString(),
  });
  return serviceError(
    "ADMIN_CONSISTENCY_ERROR",
    "The administrator operation is incomplete and requires reconciliation",
    500,
  );
}

/**
 * GET /api/admin/users
 * Paginated user list, newest first. `query` is a case-insensitive substring match
 * on email or display name; `status` / `role` are exact filters. All criteria are
 * already validated and normalised by `validateAdminUserList`.
 */
export async function listAdminUsers({ query, status, role, page, limit }) {
  const expression = query && new RegExp(escapeRegularExpression(query), "i");
  const filter = compactFilter({
    $or: expression && [{ email: expression }, { displayName: expression }],
    status,
    role,
  });

  const { items, pagination } = await paginate(User, filter, {
    sort: { createdAt: -1, _id: -1 },
    page,
    limit,
  });
  return { users: items.map(toAdminUserResponse), pagination };
}

/**
 * GET /api/admin/users/:userId
 * User detail + latest status change (who/when/why) + booking counts by status.
 */
export async function getAdminUser(userId) {
  // The user lookup and the booking statistics are independent, so run them in parallel.
  // A single $group aggregation replaces three countDocuments round trips.
  // aggregate() does not auto-cast like find(), hence the explicit ObjectId.
  const [user, statusCounts] = await Promise.all([
    User.findById(userId)
      .populate({ path: "statusUpdatedBy", select: userSummaryFields })
      .lean(),
    Booking.aggregate([
      { $match: { user: new mongoose.Types.ObjectId(userId) } },
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
  ]);
  assertUserFound(user);

  // e.g. [{ _id: "CONFIRMED", count: 7 }, { _id: "CANCELLED", count: 3 }]
  const countByStatus = Object.fromEntries(
    statusCounts.map(({ _id, count }) => [_id, count]),
  );
  return {
    user: toAdminUserResponse(user),
    // null until an administrator has changed this user's status at least once.
    statusChange: user.statusUpdatedAt
      ? {
        updatedAt: toIsoString(user.statusUpdatedAt),
        updatedBy: toAdminUserSummary(user.statusUpdatedBy),
        reason: user.statusReason ?? null,
      }
      : null,
    bookingSummary: {
      total: statusCounts.reduce((sum, { count }) => sum + count, 0),
      confirmed: countByStatus.CONFIRMED ?? 0,
      cancelled: countByStatus.CANCELLED ?? 0,
    },
  };
}

/**
 * PATCH /api/admin/users/:userId/status
 * Locks, disables or reactivates a user and records the audit fields.
 * Idempotent: requesting the current status returns `changed: false`.
 */
export async function updateAdminUserStatus({
  actorId,
  userId,
  status,
  reason,
}) {
  const user = assertUserFound(await User.findById(userId).lean());
  if (user.status === status) {
    return { user: toAdminUserResponse(user), changed: false };
  }
  // The target status differs from the current one, so for an ACTIVE administrator
  // this is necessarily a lock/disable, which is forbidden (including on oneself).
  if (user.role === "ADMIN" && user.status === "ACTIVE") {
    throw serviceError(
      "ADMIN_STATUS_CHANGE_FORBIDDEN",
      "The status of active administrators cannot be changed by other administrators",
      409,
    );
  }

  // Optimistic concurrency: only apply the update if the status is still the one
  // validated above (compare-and-set on `status`).
  const updated = await User.findOneAndUpdate(
    { _id: user._id, status: user.status },
    {
      $set: {
        status,
        statusUpdatedAt: new Date(),
        statusUpdatedBy: actorId,
        statusReason: reason,
      },
    },
    { returnDocument: "after", runValidators: true },
  ).lean();
  if (updated) {
    return { user: toAdminUserResponse(updated), changed: true };
  }

  // The compare-and-set missed: someone changed the status in between. If they already
  // set the status we wanted, treat it as an idempotent replay; otherwise report a conflict.
  const current = assertUserFound(await User.findById(userId).lean());
  if (current.status === status) {
    return { user: toAdminUserResponse(current), changed: false };
  }
  throw serviceError(
    "USER_STATUS_CONFLICT",
    "The user status changed concurrently; retry the request",
    409,
  );
}

/**
 * GET /api/admin/bookings
 * Paginated list of all users' bookings, newest first. Every criterion is optional
 * (null when absent) and already validated by `validateAdminBookingList`.
 */
export async function listAdminBookings(criteria) {
  const filter = compactFilter({
    user: criteria.userId,
    flight: criteria.flightId,
    bookingReference: criteria.bookingReference,
    status: criteria.status,
    source: criteria.source,
    createdAt: dateRange(criteria.createdFrom, criteria.createdTo),
  });

  const { items, pagination } = await paginate(Booking, filter, {
    sort: { createdAt: -1, _id: -1 },
    page: criteria.page,
    limit: criteria.limit,
    populate: bookingPopulate,
  });
  return { bookings: items.map(toAdminBookingResponse), pagination };
}

export async function listAdminFlights(criteria) {
  const requestedAirportCodes = [criteria.origin, criteria.destination].filter(
    Boolean,
  );
  const [airline, airports] = await Promise.all([
    criteria.airlineCode
      ? Airline.findOne({ code: criteria.airlineCode }).select("_id code").lean()
      : Promise.resolve(null),
    requestedAirportCodes.length > 0
      ? Airport.find({ iataCode: { $in: requestedAirportCodes } })
        .select("_id iataCode")
        .lean()
      : Promise.resolve([]),
  ]);

  const airportByCode = new Map(
    airports.map((airport) => [airport.iataCode, airport]),
  );
  const invalidFields = [];
  if (criteria.airlineCode && !airline) {
    invalidFields.push({
      field: "airlineCode",
      message: "airlineCode must identify an existing airline",
    });
  }
  if (criteria.origin && !airportByCode.has(criteria.origin)) {
    invalidFields.push({
      field: "origin",
      message: "origin must identify an existing airport",
    });
  }
  if (criteria.destination && !airportByCode.has(criteria.destination)) {
    invalidFields.push({
      field: "destination",
      message: "destination must identify an existing airport",
    });
  }
  if (invalidFields.length > 0) {
    throw invalidRequest(
      invalidFields,
      "One or more request parameters are invalid",
    );
  }

  const filter = {};
  if (criteria.flightNumber) {
    filter.flightNumber = criteria.flightNumber;
  }
  if (airline) {
    filter.airline = airline._id;
  }
  if (criteria.origin) {
    filter.originAirport = airportByCode.get(criteria.origin)._id;
  }
  if (criteria.destination) {
    filter.destinationAirport = airportByCode.get(criteria.destination)._id;
  }
  if (criteria.status) {
    filter.status = criteria.status;
  }
  const departureRange = dateRange(criteria.departureFrom, criteria.departureTo);
  if (departureRange) {
    filter.departureAt = departureRange;
  }

  const direction = criteria.sortOrder === "asc" ? 1 : -1;
  const sortField = criteria.sortBy === "price" ? "priceCents" : criteria.sortBy;
  const { items, pagination } = await paginate(Flight, filter, {
    sort: { [sortField]: direction, _id: direction },
    page: criteria.page,
    limit: criteria.limit,
    populate: flightPopulate,
  });
  return {
    flights: items.map((flight) => toAdminFlightResponse(flight)),
    pagination,
  };
}

export async function getAdminFlight(flightId) {
  return loadAdminFlight(flightId);
}

/**
 * PATCH /api/admin/bookings/:bookingId/cancel
 * Reuses the owner cancellation transaction (seat release + inventory restore) with an
 * unrestricted filter (any user's booking) and ADMIN audit fields. `alreadyCancelled`
 * is true when the booking was cancelled before, in which case seats are not restored again.
 */
export async function cancelAdminBooking({ actorId, bookingId, reason }) {
  const alreadyCancelled = await cancelBookingRecord(
    { _id: bookingId },
    { cancellationSource: "ADMIN", cancelledBy: actorId, cancellationReason: reason },
  );
  const booking = await Booking.findById(bookingId)
    .populate(bookingPopulate)
    .lean();
  return { booking: toAdminBookingResponse(booking), alreadyCancelled };
}

function assertStatusTransition(currentStatus, requestedStatus) {
  if (requestedStatus === currentStatus) {
    return;
  }
  if (!allowedStatusTransitions.get(currentStatus)?.has(requestedStatus)) {
    throw serviceError(
      "INVALID_STATUS_TRANSITION",
      `Flight status cannot change from ${currentStatus} to ${requestedStatus}`,
      409,
    );
  }
}

async function cancelBookingsForFlight({ flight, actorId, reason }) {
  try {
    return await cancelFlightBookings({ flight, actorId, reason });
  } catch (_error) {
    throw adminConsistencyError("FLIGHT_CANCEL_BOOKINGS", {
      flightId: flight._id,
    });
  }
}

export async function updateAdminFlightSchedule({
  actorId,
  flightId,
  departureAt,
  arrivalAt,
  expectedScheduleVersion,
  reason,
}) {
  assertBookingWritesEnabled();

  const current = await Flight.findById(flightId);
  if (!current) {
    throw serviceError("FLIGHT_NOT_FOUND", "Flight was not found", 404);
  }
  if (!bookableFlightStatuses.includes(current.status)) {
    throw serviceError(
      "FLIGHT_SCHEDULE_NOT_EDITABLE",
      "Only scheduled or delayed flights can have their schedule changed",
      409,
    );
  }

  const currentVersion = current.scheduleVersion ?? 0;
  if (expectedScheduleVersion !== currentVersion) {
    throw serviceError(
      "FLIGHT_SCHEDULE_CONFLICT",
      "The flight schedule changed concurrently; reload it and retry",
      409,
    );
  }

  const changedAt = new Date();
  if (departureAt <= changedAt) {
    throw serviceError(
      "FLIGHT_SCHEDULE_IN_PAST",
      "The updated departure time must be in the future",
      409,
    );
  }
  const currentDepartureAt = new Date(current.departureAt);
  const currentArrivalAt = new Date(current.arrivalAt);
  if (
    currentDepartureAt.getTime() === departureAt.getTime() &&
    currentArrivalAt.getTime() === arrivalAt.getTime()
  ) {
    return {
      flight: await loadAdminFlight(flightId),
      changed: false,
      changedFields: [],
      affectedBookings: 0,
    };
  }

  const scheduledDepartureAt = new Date(
    current.scheduledDepartureAt ?? current.departureAt,
  );
  const scheduledArrivalAt = new Date(
    current.scheduledArrivalAt ?? current.arrivalAt,
  );
  const nextVersion = currentVersion + 1;
  const markDelayed =
    current.status === "SCHEDULED" && departureAt > scheduledDepartureAt;
  const changedFields = ["departureAt", "arrivalAt"];
  const values = {
    departureAt,
    arrivalAt,
    scheduledDepartureAt,
    scheduledArrivalAt,
    scheduleVersion: nextVersion,
    scheduleUpdatedAt: changedAt,
    scheduleUpdatedBy: actorId,
    scheduleReason: reason,
  };
  if (markDelayed) {
    changedFields.push("status");
    Object.assign(values, {
      status: "DELAYED",
      statusUpdatedAt: changedAt,
      statusUpdatedBy: actorId,
      statusReason: reason,
    });
  }

  const concurrencyFilter = {
    _id: current._id,
    status: current.status,
    departureAt: current.departureAt,
    arrivalAt: current.arrivalAt,
  };
  if (currentVersion === 0) {
    concurrencyFilter.$or = [
      { scheduleVersion: 0 },
      { scheduleVersion: null },
      { scheduleVersion: { $exists: false } },
    ];
  } else {
    concurrencyFilter.scheduleVersion = currentVersion;
  }

  let updated;
  try {
    updated = await Flight.findOneAndUpdate(
      concurrencyFilter,
      {
        $set: values,
        $push: {
          scheduleChanges: {
            revision: nextVersion,
            previousDepartureAt: currentDepartureAt,
            previousArrivalAt: currentArrivalAt,
            departureAt,
            arrivalAt,
            changedAt,
            changedBy: actorId,
            reason,
          },
        },
      },
      { returnDocument: "after", runValidators: true },
    );
  } catch (error) {
    if (error?.code === 11000) {
      throw serviceError(
        "FLIGHT_SCHEDULE_CONFLICT",
        "The requested time conflicts with another flight instance",
        409,
      );
    }
    throw adminConsistencyError("FLIGHT_SCHEDULE_UPDATE_RESULT_UNKNOWN", {
      flightId: current._id,
    });
  }
  if (!updated) {
    throw serviceError(
      "FLIGHT_SCHEDULE_CONFLICT",
      "The flight schedule changed concurrently; reload it and retry",
      409,
    );
  }

  const affectedBookings = await Booking.countDocuments({
    flight: flightId,
    status: "CONFIRMED",
  });
  return {
    flight: await loadAdminFlight(flightId),
    changed: true,
    changedFields,
    affectedBookings,
  };
}

export async function updateAdminFlight({ actorId, flightId, update }) {
  assertBookingWritesEnabled();

  const current = await Flight.findById(flightId);
  if (!current) {
    throw serviceError("FLIGHT_NOT_FOUND", "Flight was not found", 404);
  }

  if (
    update.hasPriceCents &&
    !bookableFlightStatuses.includes(current.status)
  ) {
    throw serviceError(
      "FLIGHT_PRICE_NOT_EDITABLE",
      "Only scheduled or delayed flights can have their price changed",
      409,
    );
  }
  if (update.hasStatus) {
    assertStatusTransition(current.status, update.status);
  }

  const changedFields = [];
  const values = {};
  const statusChanged = update.hasStatus && update.status !== current.status;
  const priceChanged =
    update.hasPriceCents && update.priceCents !== current.priceCents;
  const changedAt = new Date();

  if (statusChanged) {
    changedFields.push("status");
    Object.assign(values, {
      status: update.status,
      statusUpdatedAt: changedAt,
      statusUpdatedBy: actorId,
      statusReason: update.reason,
    });
  }
  if (priceChanged) {
    changedFields.push("priceCents");
    values.priceCents = update.priceCents;
  }

  let updated = current;
  if (changedFields.length > 0) {
    try {
      updated = await Flight.findOneAndUpdate(
        {
          _id: current._id,
          status: current.status,
          priceCents: current.priceCents,
        },
        { $set: values },
        { returnDocument: "after", runValidators: true },
      );
    } catch (_error) {
      throw adminConsistencyError("FLIGHT_UPDATE_RESULT_UNKNOWN", {
        flightId: current._id,
      });
    }
    if (!updated) {
      throw serviceError(
        "FLIGHT_UPDATE_CONFLICT",
        "The flight changed concurrently; retry the request",
        409,
      );
    }
  }

  let affectedBookings = 0;
  const finalStatus = statusChanged ? update.status : current.status;
  if (update.hasStatus && finalStatus === "CANCELLED") {
    affectedBookings = await cancelBookingsForFlight({
      flight: updated,
      actorId,
      reason: update.reason,
    });
  }

  return {
    flight: await loadAdminFlight(flightId),
    changed: changedFields.length > 0,
    changedFields,
    affectedBookings,
  };
}
