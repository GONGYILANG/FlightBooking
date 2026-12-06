import { DateTime, IANAZone } from "luxon";
import { invalidRequest, serviceError } from "../errors.js";
import Airline from "../models/Airline.js";
import Airport from "../models/Airport.js";
import Flight from "../models/Flight.js";

export const bookableFlightStatuses = ["SCHEDULED", "DELAYED"];
export const flightPopulate = [
  { path: "airline", select: "code name" },
  {
    path: "originAirport",
    select: "iataCode name cityName countryCode timezone",
  },
  {
    path: "destinationAirport",
    select: "iataCode name cityName countryCode timezone",
  },
];

// Converts a populated reference's `_id` to `id` and picks only public fields.
function safeReference(document, fields) {
  if (!document) {
    return null;
  }
  return {
    id: document._id.toString(),
    ...Object.fromEntries(fields.map((field) => [field, document[field]])),
  };
}

// Formats integer USD cents as a fixed two-decimal string (e.g. 38005 -> "380.05").
export function formatUsdAmount(priceCents) {
  const dollars = Math.floor(priceCents / 100);
  const remainder = String(priceCents % 100).padStart(2, "0");
  return `${dollars}.${remainder}`;
}

// Maps a Flight document to its public DTO; flags whether live times differ from original schedule.
export function toFlightResponse(flight) {
  const departureAt = new Date(flight.departureAt);
  const arrivalAt = new Date(flight.arrivalAt);
  const scheduledDepartureAt = new Date(
    flight.scheduledDepartureAt ?? flight.departureAt,
  );
  const scheduledArrivalAt = new Date(
    flight.scheduledArrivalAt ?? flight.arrivalAt,
  );

  return {
    id: flight._id.toString(),
    flightNumber: flight.flightNumber,
    airline: safeReference(flight.airline, ["code", "name"]),
    originAirport: safeReference(flight.originAirport, [
      "iataCode",
      "name",
      "cityName",
      "countryCode",
      "timezone",
    ]),
    destinationAirport: safeReference(flight.destinationAirport, [
      "iataCode",
      "name",
      "cityName",
      "countryCode",
      "timezone",
    ]),
    departureAt: departureAt.toISOString(),
    arrivalAt: arrivalAt.toISOString(),
    scheduledDepartureAt: scheduledDepartureAt.toISOString(),
    scheduledArrivalAt: scheduledArrivalAt.toISOString(),
    scheduleChanged:
      departureAt.getTime() !== scheduledDepartureAt.getTime() ||
      arrivalAt.getTime() !== scheduledArrivalAt.getTime(),
    durationMinutes: Math.round(
      (arrivalAt.getTime() - departureAt.getTime()) / 60000,
    ),
    price: {
      amount: formatUsdAmount(flight.priceCents),
      currency: "USD",
    },
    totalSeats: flight.totalSeats,
    availableSeats: flight.availableSeats,
    status: flight.status,
  };
}

function toSearchMetadata(criteria, departureTimezone) {
  return {
    origin: criteria.origin,
    destination: criteria.destination,
    departureDate: criteria.departureDate,
    departureDateFrom: criteria.departureDateFrom,
    departureDateTo: criteria.departureDateTo,
    departurePeriod: criteria.departurePeriod,
    departureTimezone,
    airlineCode: criteria.airlineCode,
    passengers: criteria.passengers,
    sortBy: criteria.sortBy,
    sortOrder: criteria.sortOrder,
  };
}

// Computes the contiguous UTC [start, end) window in the origin airport's local timezone,
// clamping the start to `currentTime` so already-departed flights are excluded.
export function getDepartureWindow(
  criteria,
  timezone,
  currentTime = new Date(),
) {
  if (typeof timezone !== "string" || !IANAZone.isValidZone(timezone)) {
    throw serviceError(
      "INVALID_AIRPORT_TIMEZONE",
      `Origin airport has an invalid timezone: ${timezone}`,
      500,
    );
  }

  const localDayStart = DateTime.fromISO(criteria.departureDate ?? criteria.departureDateFrom, {
    zone: timezone,
  }).startOf("day");
  const localLastDayStart = DateTime.fromISO(criteria.departureDate ?? criteria.departureDateTo, {
    zone: timezone,
  }).startOf("day");

  const requestedStart =
    criteria.departurePeriod === "AFTERNOON"
      ? localDayStart.set({ hour: 12 })
      : localDayStart;
  const requestedEnd =
    criteria.departurePeriod === "MORNING"
      ? localLastDayStart.set({ hour: 12 })
      : localLastDayStart.plus({ days: 1 });

  const now = DateTime.fromJSDate(currentTime, { zone: timezone });
  if (now >= requestedEnd) {
    return {
      start: currentTime,
      end: currentTime,
    };
  }

  const effectiveStart = DateTime.max(now, requestedStart);
  return {
    start: effectiveStart.toUTC().toJSDate(),
    end: requestedEnd.toUTC().toJSDate(),
  };
}

// Resolves airport/airline codes, filters bookable flights within the local departure window,
// and paginates with `_id` as a deterministic tie-breaker.
export async function searchFlights(criteria) {
  const [airports, airline] = await Promise.all([
    Airport.find({
      iataCode: { $in: [criteria.origin, criteria.destination] },
    })
      .select("iataCode timezone")
      .lean(),
    criteria.airlineCode
      ? Airline.findOne({ code: criteria.airlineCode, active: true })
          .select("_id code")
          .lean()
      : Promise.resolve(null),
  ]);

  const airportByCode = new Map(
    airports.map((airport) => [airport.iataCode, airport]),
  );
  const originAirport = airportByCode.get(criteria.origin);
  const destinationAirport = airportByCode.get(criteria.destination);

  const invalidFields = [];
  if (!originAirport) {
    invalidFields.push({
      field: "origin",
      message: "origin must identify an existing airport",
    });
  }
  if (!destinationAirport) {
    invalidFields.push({
      field: "destination",
      message: "destination must identify an existing airport",
    });
  }
  if (criteria.airlineCode && !airline) {
    invalidFields.push({
      field: "airlineCode",
      message: "airlineCode must identify an active airline",
    });
  }
  if (invalidFields.length > 0) {
    throw invalidRequest(
      invalidFields,
      "One or more request parameters are invalid",
    );
  }

  const departureWindow = getDepartureWindow(criteria, originAirport.timezone);

  const filter = {
    originAirport: originAirport._id,
    destinationAirport: destinationAirport._id,
    departureAt: {
      $gte: departureWindow.start,
      $lt: departureWindow.end,
    },
    availableSeats: { $gte: criteria.passengers },
    status: { $in: bookableFlightStatuses },
  };
  if (airline) {
    filter.airline = airline._id;
  }
  if (criteria.departureDateFrom && criteria.departurePeriod) {
    // The range bounds alone cannot exclude the other half of each intervening day.
    filter.$expr = {
      [criteria.departurePeriod === "MORNING" ? "$lt" : "$gte"]: [
        { $hour: { date: "$departureAt", timezone: originAirport.timezone } },
        12,
      ],
    };
  }

  const direction = criteria.sortOrder === "asc" ? 1 : -1;
  const skip = (criteria.page - 1) * criteria.limit;
  const sortField =
    criteria.sortBy === "price" ? "priceCents" : criteria.sortBy;
  const sort = { [sortField]: direction, _id: direction };

  const [matchingFlights, totalItems] = await Promise.all([
    Flight.find(filter)
      .sort(sort)
      .skip(skip)
      .limit(criteria.limit)
      .populate(flightPopulate)
      .lean(),
    Flight.countDocuments(filter),
  ]);

  return {
    flights: matchingFlights.map(toFlightResponse),
    pagination: {
      page: criteria.page,
      limit: criteria.limit,
      totalItems,
      totalPages: Math.ceil(totalItems / criteria.limit),
    },
    search: toSearchMetadata(criteria, originAirport.timezone),
  };
}

export async function getFlightById(flightId) {
  const flight = await Flight.findById(flightId)
    .populate(flightPopulate)
    .lean();

  if (!flight) {
    throw serviceError("FLIGHT_NOT_FOUND", "Flight was not found", 404);
  }

  return toFlightResponse(flight);
}
