import "dotenv/config";
import { connectDatabase, disconnectDatabase } from "../config/database.js";
import Booking from "../models/Booking.js";
import Flight from "../models/Flight.js";
import Message from "../models/Message.js";
import SeatClaim from "../models/SeatClaim.js";
import Session from "../models/Session.js";
import User from "../models/User.js";

async function createIndexes() {
  await connectDatabase();
  await Promise.all([
    Flight.createIndexes(),
    SeatClaim.createIndexes(),
    Booking.createIndexes(),
    Session.createIndexes(),
    Message.createIndexes(),
    User.createIndexes(),
  ]);
  console.log("Flight, SeatClaim, Booking, Session, Message, and User indexes created");
}

try {
  await createIndexes();
} catch (error) {
  console.error("Index creation failed:", error);
  process.exitCode = 1;
} finally {
  await disconnectDatabase();
}
