import { invalidRequest, serviceError } from "../errors.js";
import Flight from "../models/Flight.js";
import SeatClaim from "../models/SeatClaim.js";

// Fixed 6-column cabin layout (rows start at 1; the final row may be partial).
export const seatColumns = Object.freeze(["A", "B", "C", "D", "E", "F"]);

export function seatInventoryError() {
  return serviceError(
    "BOOKING_CONSISTENCY_ERROR",
    "Booking inventory is temporarily inconsistent and requires repair",
    500,
  );
}

// Maps a 0-based seat index to its cabin label (e.g. 0 -> "1A", 6 -> "2A").
export function seatNumberAt(index) {
  return `${Math.floor(index / seatColumns.length) + 1}${seatColumns[index % seatColumns.length]}`;
}

// Checks that a seat label matches 1A..NF and falls within `totalSeats`.
export function isValidSeatNumber(seatNumber, totalSeats) {
  if (typeof seatNumber !== "string" || !/^[1-9]\d*[A-F]$/.test(seatNumber)) {
    return false;
  }
  const row = Number(seatNumber.slice(0, -1));
  const column = seatColumns.indexOf(seatNumber.slice(-1));
  return (row - 1) * seatColumns.length + column < totalSeats;
}

// Sorts seats by numeric row first, then column A..F (e.g. "2F" before "10A").
export function compareSeats(left, right) {
  return (
    Number(left.slice(0, -1)) - Number(right.slice(0, -1)) ||
    seatColumns.indexOf(left.slice(-1)) - seatColumns.indexOf(right.slice(-1))
  );
}

// Loads occupied seat labels for a flight; free seats are never pre-allocated in DB.
export async function loadClaimedSeats(flight, session = null) {
  const claims = await SeatClaim.find({ flightId: flight._id })
    .select("seatNumber -_id")
    .session(session)
    .lean();
  return new Set(claims.map(({ seatNumber }) => seatNumber));
}

// Validates manual seat picks or greedily assigns the first N free seats in row/column order.
export async function allocateSeats(flight, input, session) {
  const claimed = await loadClaimedSeats(flight, session);
  if (flight.totalSeats - claimed.size < input.seatCount)
    throw seatInventoryError();

  if (input.seatNumbers !== undefined) {
    if (
      input.seatNumbers.some((seat) => !isValidSeatNumber(seat, flight.totalSeats))
    ) {
      throw invalidRequest([
        {
          field: "seatNumbers",
          message: "Every seat must exist in the flight layout",
        },
      ]);
    }
    if (input.seatNumbers.some((seat) => claimed.has(seat))) {
      throw serviceError(
        "SEAT_UNAVAILABLE",
        "One or more selected seats are already occupied",
        409,
      );
    }
    return [...input.seatNumbers].sort(compareSeats);
  }

  const seats = [];
  for (
    let index = 0;
    index < flight.totalSeats && seats.length < input.seatCount;
    index++
  ) {
    const seat = seatNumberAt(index);
    if (!claimed.has(seat)) seats.push(seat);
  }
  return seats;
}

// Returns the public seat-map DTO with availability derived from capacity minus claims.
export async function getFlightSeats(flightId) {
  const flight = await Flight.findById(flightId).select("totalSeats").lean();
  if (!flight)
    throw serviceError("FLIGHT_NOT_FOUND", "Flight was not found", 404);
  const claimed = await loadClaimedSeats(flight);
  return {
    flightId: flight._id.toString(),
    totalSeats: flight.totalSeats,
    availableSeats: flight.totalSeats - claimed.size,
    layout: { columns: seatColumns },
    claimedSeatNumbers: [...claimed].sort(compareSeats),
  };
}
