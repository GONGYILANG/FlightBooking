import bcrypt from "bcryptjs";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { authConfig } from "../config/auth.js";
import { serviceError } from "../errors.js";
import User from "../models/User.js";

// Strips credentials and session tokens, exposing only safe public fields.
export function toSafeUser(user) {
  return {
    id: user._id.toString(),
    email: user.email,
    displayName: user.displayName,
    status: user.status,
    role: user.role,
  };
}

function issueAccessToken(user) {
  return jwt.sign(
    { type: "access" },
    authConfig.jwtSecret,
    {
      subject: user._id.toString(),
      expiresIn: authConfig.jwtExpiresIn,
      jwtid: randomUUID(),
    },
  );
}

// Issues a fresh JWT, prunes expired tokens, and persists the raw token for revocation checks.
async function authResult(user) {
  const accessToken = issueAccessToken(user);
  // prune expired strings on login; use a session collection if history grows large.
  const nowSeconds = Date.now() / 1000;
  const expiredTokens = (user.tokens ?? []).filter(
    (token) => !(jwt.decode(token)?.exp > nowSeconds),
  );
  if (expiredTokens.length) {
    await User.updateOne(
      { _id: user._id },
      { $pull: { tokens: { $in: expiredTokens } } },
    );
  }
  await User.updateOne(
    { _id: user._id },
    { $push: { tokens: accessToken } },
  );
  return {
    user: toSafeUser(user),
    accessToken,
    tokenType: "Bearer",
    expiresIn: authConfig.jwtExpiresIn,
  };
}

// Hashes the password, creates an ACTIVE user, and signs them in immediately.
export async function registerUser({ email, password, displayName }) {
  const passwordHash = await bcrypt.hash(password, authConfig.bcryptCost);

  try {
    const user = await User.create({ email, passwordHash, displayName });
    return authResult(user);
  } catch (error) {
    if (error?.code === 11000) {
      throw serviceError(
        "EMAIL_ALREADY_REGISTERED",
        "An account with this email already exists",
        409,
      );
    }
    throw error;
  }
}

// Returns the same 401 error for unknown emails and wrong passwords to prevent enumeration.
export async function loginUser({ email, password }) {
  const user = await User.findOne({ email })
    .select("+passwordHash +tokens")
    .lean();
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
    throw serviceError(
      "INVALID_CREDENTIALS",
      "Email or password is incorrect",
      401,
    );
  }

  if (user.status !== "ACTIVE") {
    throw serviceError(
      "ACCOUNT_NOT_ACTIVE",
      "This account is not active",
      403,
    );
  }

  return authResult(user);
}

// Separates JWT signature/expiry verification from required payload claim checks.
export function verifyAccessToken(token) {
  let payload;
  try {
    payload = jwt.verify(token, authConfig.jwtSecret);
  } catch (error) {
    if (error?.name === "TokenExpiredError") {
      throw serviceError("TOKEN_EXPIRED", "Access token has expired", 401);
    }
    throw serviceError("INVALID_TOKEN", "Access token is invalid", 401);
  }

  if (
    payload?.type !== "access" ||
    typeof payload.sub !== "string" ||
    !Number.isInteger(payload.exp)
  ) {
    throw serviceError("INVALID_TOKEN", "Access token is invalid", 401);
  }

  return payload;
}

// Revokes only the current token so other logged-in sessions remain valid.
export async function logoutUser(user, accessToken) {
  await User.updateOne({ _id: user._id }, { $pull: { tokens: accessToken } });
}
