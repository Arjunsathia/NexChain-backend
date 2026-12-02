const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const User = require("../Models/userModel");

const ACCESS_TTL = "15m";
const REFRESH_TTL = "30d";
const REFRESH_MAX_AGE = 30 * 24 * 60 * 60 * 1000;
// A used refresh token still works this long, so several open tabs can refresh
// at the same moment without the second one looking like a stolen token
const REFRESH_REUSE_GRACE_MS = 30 * 1000;
const MAX_REFRESH_SESSIONS = 50;

// Cross-site in production (Vercel frontend, Render API), so SameSite=None + Secure
const cookieOptions = () => ({
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: process.env.NODE_ENV === "production" ? "none" : "strict",
});

// `typ` keeps the two token kinds from being used in place of each other, and
// `tv` (tokenVersion) lets the server revoke every outstanding token for a user.
// `sid` names one signed-in device, so it can be signed out on its own, and
// `auth` is when that device last proved who it is (password, Google or demo),
// in seconds; refreshing keeps it, so sensitive changes can ask for a recent one.
const signAccessToken = (user, session = {}) =>
  jwt.sign(
    { id: user.id, role: user.role, tv: user.tokenVersion || 0, typ: "access", sid: session.sid, auth: session.auth },
    process.env.JWT_SECRET,
    { expiresIn: ACCESS_TTL },
  );

// `jti` names this one token so the server can accept it only once
const signRefreshToken = (user, jti, session) =>
  jwt.sign(
    { id: user.id, tv: user.tokenVersion || 0, typ: "refresh", jti, sid: session.sid, auth: session.auth },
    process.env.JWT_REFRESH_SECRET,
    { expiresIn: REFRESH_TTL },
  );

/** @returns {{ id: string, role: string, tv: number } | null} */
const verifyAccessToken = (token) => {
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    return decoded && decoded.typ === "access" && decoded.id ? decoded : null;
  } catch {
    return null;
  }
};

/** @returns {{ id: string, tv: number, jti?: string } | null} */
const verifyRefreshToken = (token) => {
  try {
    const decoded = jwt.verify(token, process.env.JWT_REFRESH_SECRET);
    return decoded && decoded.typ === "refresh" && decoded.id ? decoded : null;
  } catch {
    return null;
  }
};

/**
 * Records a new refresh token for the user, dropping expired entries and used
 * ones past the grace period, in a single update.
 */
const recordRefreshToken = (userId, jti, sid) => {
  const now = new Date();
  const graceCutoff = new Date(now.getTime() - REFRESH_REUSE_GRACE_MS);
  const entry = { jti, sid, expiresAt: new Date(now.getTime() + REFRESH_MAX_AGE) };
  return User.updateOne({ id: userId }, [
    {
      $set: {
        refreshSessions: {
          $slice: [
            {
              $concatArrays: [
                {
                  $filter: {
                    input: { $ifNull: ["$refreshSessions", []] },
                    cond: {
                      $and: [
                        { $gt: ["$$this.expiresAt", now] },
                        {
                          $or: [
                            { $eq: [{ $ifNull: ["$$this.replacedAt", null] }, null] },
                            { $gt: ["$$this.replacedAt", graceCutoff] },
                          ],
                        },
                      ],
                    },
                  },
                },
                [{ $literal: entry }],
              ],
            },
            -MAX_REFRESH_SESSIONS,
          ],
        },
      },
    },
  ]);
};

/**
 * Marks a refresh token as used. Returns false when it was already used before
 * the grace period, or is unknown: the caller must then treat it as stolen.
 */
const claimRefreshToken = async (userId, jti) => {
  if (!jti) return false; // issued before single-use tokens existed
  const now = new Date();
  const claimed = await User.updateOne(
    { id: userId, refreshSessions: { $elemMatch: { jti, replacedAt: null, expiresAt: { $gt: now } } } },
    { $set: { "refreshSessions.$.replacedAt": now } },
  );
  if (claimed.modifiedCount === 1) return true;

  // Another tab may have used it a moment ago
  const user = await User.findOne({ id: userId }).select("+refreshSessions").lean();
  const entry = user?.refreshSessions?.find((s) => s.jti === jti);
  return !!entry?.replacedAt && now - new Date(entry.replacedAt) <= REFRESH_REUSE_GRACE_MS;
};

/**
 * Sets the httpOnly refresh cookie and returns the access token, which the
 * frontend keeps in memory and sends as a Bearer header. There is deliberately
 * no access-token cookie: with SameSite=None, other sites could send it.
 * Without `session` this is a fresh sign-in: a new device session, proven now.
 * @param {{ sid?: string, auth?: number }} [session] kept when refreshing
 */
const issueTokens = async (res, user, session = {}) => {
  const current = {
    sid: session.sid || crypto.randomUUID(),
    auth: session.auth || Math.floor(Date.now() / 1000),
  };
  const jti = crypto.randomUUID();
  await recordRefreshToken(user.id, jti, current.sid);
  res.cookie("refreshToken", signRefreshToken(user, jti, current), { ...cookieOptions(), maxAge: REFRESH_MAX_AGE });
  // Remove the access-token cookie older versions set
  res.clearCookie("token", cookieOptions());
  return signAccessToken(user, current);
};

/**
 * Extra query conditions that only match a user whose session `sid` is still
 * signed in. Tokens without a sid (signed directly, e.g. in tests) only rely on
 * tokenVersion and their 15-minute lifetime.
 */
const activeSessionFilter = (sid) =>
  sid
    ? { refreshSessions: { $elemMatch: { sid, replacedAt: null, expiresAt: { $gt: new Date() } } } }
    : {};

/** Signs out one device: its refresh tokens stop working, and so do its access tokens */
const endSession = (userId, sid) =>
  User.updateOne({ id: userId }, { $pull: { refreshSessions: { sid } } });

const RECENT_AUTH_SECONDS = 15 * 60;
/** True when the token's device proved who it is within the last 15 minutes */
const isRecentAuth = (decoded) =>
  !!decoded?.auth && Math.floor(Date.now() / 1000) - decoded.auth <= RECENT_AUTH_SECONDS;

const clearAuthCookies = (res) => {
  res.clearCookie("token", cookieOptions());
  res.clearCookie("refreshToken", cookieOptions());
};

/** The fields the frontend keeps about the logged-in user */
const sessionUser = (user) => ({
  id: user.id,
  name: user.name,
  email: user.email,
  role: user.role,
  user_name: user.user_name,
  image: user.image,
  phone: user.phone,
  twoFactorEnabled: !!user.twoFactorEnabled,
  isDemo: !!user.isDemo,
  demoExpiresAt: user.isDemo ? user.demoExpiresAt : undefined,
  createdAt: user.createdAt,
});

module.exports = {
  signAccessToken,
  verifyAccessToken,
  verifyRefreshToken,
  claimRefreshToken,
  issueTokens,
  activeSessionFilter,
  endSession,
  isRecentAuth,
  clearAuthCookies,
  sessionUser,
};
