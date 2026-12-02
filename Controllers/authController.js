const User = require("../Models/userModel");
const OTP = require("../Models/otpModel");
const { sendEmail } = require("../utils/emailService");
const emailOtp = require("../services/emailOtp");
const { v4: uuidv4 } = require("uuid");
const bcrypt = require("bcrypt");
const asyncHandler = require("express-async-handler");
const { OAuth2Client } = require("google-auth-library");
const crypto = require("crypto");
const twoFactor = require("../services/twoFactor");
const demoService = require("../services/demoService");
const { isExpiredDemo } = require("../middleware/authMiddleware");
const {
  issueTokens,
  clearAuthCookies,
  sessionUser,
  verifyAccessToken,
  verifyRefreshToken,
  claimRefreshToken,
  endSession,
  isRecentAuth,
} = require("../utils/tokens");

const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

/** Revokes every outstanding access and refresh token for the user */
const revokeSessions = (userId) =>
  User.updateOne({ id: userId }, { $inc: { tokenVersion: 1 }, $set: { refreshSessions: [] } });

// A real bcrypt hash of a random string, compared against when an account has
// no password so every failed login costs the same time
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), 10);

/** Tells an existing owner that someone tried to sign up with their email */
const sendAccountExistsEmail = (email) => {
  const frontendUrl = process.env.CLIENT_URL || "http://localhost:5173";
  return sendEmail(
    email,
    "You already have a NexChain account",
    `
    <h1>You already have an account</h1>
    <p>Someone (hopefully you) tried to create a NexChain account with this email address, which is already registered.</p>
    <p>To sign in, go to <a href="${frontendUrl}/auth">${frontendUrl}/auth</a>. If you've forgotten your password, use "Forgot password" there.</p>
    <p>If this wasn't you, you can ignore this email. Nothing about your account has changed.</p>
  `,
  );
};

/**
 * Second factor for logins. Returns true when the request may proceed; otherwise
 * it has already responded (asking for a code, or rejecting a wrong one).
 */
const passSecondFactor = async (user, code, res) => {
  const withSecrets = await User.findOne({ id: user.id }).select(twoFactor.SECRET_SELECT);
  if (!twoFactor.isEnabled(withSecrets)) return true;

  if (!code) {
    res.json({
      success: false,
      require2FA: true,
      message: "Enter the 6-digit code from your authenticator app",
    });
    return false;
  }
  if (!twoFactor.verifyCode(withSecrets, String(code))) {
    res.status(401).json({ message: "Invalid authentication code", require2FA: true });
    return false;
  }
  return true;
};

/**
 * @desc    Register a new user
 * @route   POST /api/auth/register
 */
const register = asyncHandler(async (req, res) => {
  const { name, phone, password } = req.body;
  const email = req.body.email.toLowerCase();
  const user_name = req.body.user_name.toLowerCase();

  // Usernames are public, so saying one is taken reveals nothing
  if (await User.findOne({ user_name })) {
    res.status(400).json({ message: "Username already taken" });
    return;
  }

  // The response is the same whether or not the email is registered, so signup
  // can't be used to find out who has an account. An existing owner gets an
  // email instead of a code; no second account, and no change to theirs.
  const passwordHash = await bcrypt.hash(password, 10);
  const existing = await User.findOne({ email });
  if (existing) {
    await sendAccountExistsEmail(email);
  } else {
    await User.create({
      id: uuidv4(),
      name,
      email,
      phone,
      user_name,
      password: passwordHash,
      role: "user", // never taken from the request
      emailVerified: false,
    });
    await emailOtp.sendCode(email);
  }

  res.status(201).json({
    success: true,
    message: "Registration successful. Please verify your email.",
    email,
  });
});

/**
 * @desc    Verify Email OTP (Signup Flow)
 * @route   POST /api/auth/verify-email-otp
 */
const verifyEmailOTP = asyncHandler(async (req, res) => {
  const email = req.body.email.toLowerCase();

  const result = await emailOtp.verifyCode(email, req.body.otp);
  if (!result.ok) {
    res.status(400).json(
      result.attemptsLeft === undefined
        ? { message: "Invalid or expired OTP" }
        : { message: "Invalid OTP", attemptsLeft: result.attemptsLeft },
    );
    return;
  }

  const user = await User.findOne({ email });
  if (!user) {
    res.status(404).json({ message: "User not found" });
    return;
  }

  user.emailVerified = true;
  await user.save();

  res.json({ success: true, message: "Email verified successfully. You can now login." });
});

/**
 * @desc    Login with email or username + password (+ 2FA code when enabled)
 * @route   POST /api/auth/login
 */
const login = asyncHandler(async (req, res) => {
  const { password, totp } = req.body;
  const identifier = req.body.email.toLowerCase();

  const user = await User.findOne({
    $or: [{ email: identifier }, { user_name: identifier }],
  });

  // Compare against a dummy hash when there's no password, so a missing
  // account takes as long to reject as a wrong password
  const passwordOk = await bcrypt.compare(String(password), user?.password || DUMMY_HASH);
  if (!user || user.isDeleted || !user.password || !passwordOk) {
    res.status(401).json({ message: "Invalid email or password" });
    return;
  }

  if (user.isFrozen) {
    res.status(403).json({ message: "Your account has been frozen. Please contact support." });
    return;
  }

  if (!user.emailVerified) {
    res.status(403).json({ message: "Email not verified. Please verify your email first." });
    return;
  }

  if (!(await passSecondFactor(user, totp, res))) return;

  user.lastLogin = new Date();
  await user.save();

  const accessToken = await issueTokens(res, user);
  res.json({ success: true, user: sessionUser(user), accessToken });
});

/**
 * @desc    Start a fresh demo sandbox account and sign in as it
 * @route   POST /api/auth/demo
 */
const demoLogin = asyncHandler(async (req, res) => {
  if (!demoService.isEnabled()) {
    res.status(404).json({ message: "Demo accounts are turned off" });
    return;
  }
  const user = await demoService.createDemoUser();
  const accessToken = await issueTokens(res, user);
  res.status(201).json({ success: true, user: sessionUser(user), accessToken });
});

/**
 * @desc    Exchange the refresh cookie for a new access token (rotates the cookie)
 * @route   POST /api/auth/refresh
 */
const refresh = asyncHandler(async (req, res) => {
  const decoded = verifyRefreshToken(req.cookies.refreshToken);
  if (!decoded) {
    clearAuthCookies(res);
    res.status(401).json({ message: "Session expired, please log in again" });
    return;
  }

  const user = await User.findOne({ id: decoded.id });
  if (
    !user ||
    user.isDeleted ||
    user.isFrozen ||
    isExpiredDemo(user) ||
    (user.tokenVersion || 0) !== decoded.tv
  ) {
    clearAuthCookies(res);
    res.status(401).json({ message: "Session expired, please log in again" });
    return;
  }

  // Each refresh token works once. Seeing a used one again means someone else
  // has a copy, so every session of this user ends.
  if (!(await claimRefreshToken(user.id, decoded.jti))) {
    await revokeSessions(user.id);
    clearAuthCookies(res);
    res.status(401).json({ message: "Session expired, please log in again" });
    return;
  }

  // Same device: keep its session id and when it signed in
  const accessToken = await issueTokens(res, user, { sid: decoded.sid, auth: decoded.auth });
  res.json({ success: true, accessToken, user: sessionUser(user) });
});

/**
 * @typedef {import("express").Request & { user: { id: string, role: string } }} AuthRequest
 */

const loadWithSecrets = (req) =>
  User.findOne({ id: req.user.id }).select(twoFactor.SECRET_SELECT);

/**
 * @desc    Start authenticator-app enrollment. Replacing an active setup needs a current code.
 * @route   POST /api/2fa/setup, GET /api/auth/setup-totp (admin settings page)
 */
const setup2FA = asyncHandler(async (/** @type {AuthRequest} */ req, res) => {
  const user = await loadWithSecrets(req);
  if (!user) {
    res.status(404).json({ message: "User not found" });
    return;
  }

  if (twoFactor.isEnabled(user)) {
    // Replacing an active setup needs a current code
    if (!twoFactor.verifyCode(user, String(req.body?.currentToken || ""))) {
      res.status(400).json({
        message: "2FA is already enabled. Enter a current code to replace it.",
        error: "2FA is already enabled. Enter a current code to replace it.",
      });
      return;
    }
  } else if (user.password) {
    // Turning it on needs the password, so a stolen session can't lock the owner out
    const password = req.body?.password;
    if (!password || !(await bcrypt.compare(String(password), user.password))) {
      const message = password ? "Incorrect password" : "Enter your password to set up 2FA";
      res.status(400).json({ message, error: message, passwordRequired: true });
      return;
    }
  } else if (!isRecentAuth(req.auth)) {
    // Google sign-ups have no password: ask for a fresh sign-in instead
    const message = "For your security, sign out and sign back in with Google, then set up 2FA within 15 minutes.";
    res.status(403).json({ message, error: message, reauthRequired: true });
    return;
  }

  const { secret, qrCode } = await twoFactor.startSetup(user);
  res.json({
    success: true,
    message: "Scan this QR code with your authenticator app",
    secret, // for manual entry if the QR can't be scanned
    qrCode,
  });
});

/**
 * @desc    Confirm enrollment with a code from the new secret (or re-check an active one)
 * @route   POST /api/2fa/verify, POST /api/auth/verify-totp (admin settings page)
 */
const verify2FA = asyncHandler(async (/** @type {AuthRequest} */ req, res) => {
  const code = String(req.body.token || "");
  const user = await loadWithSecrets(req);
  if (!user) {
    res.status(404).json({ message: "User not found" });
    return;
  }

  if (user.twoFactorPendingSecret) {
    if (await twoFactor.confirmSetup(user, code)) {
      res.json({ success: true, message: "2FA Enabled successfully" });
    } else {
      res.status(400).json({ success: false, message: "Invalid Authenticator Code", error: "Invalid Authenticator Code" });
    }
    return;
  }

  if (twoFactor.isEnabled(user) && twoFactor.verifyCode(user, code)) {
    res.json({ success: true, message: "Code valid" });
    return;
  }
  res.status(400).json({ success: false, message: "Invalid Authenticator Code", error: "Invalid Authenticator Code" });
});

/**
 * @desc    Turn off 2FA (requires a current code)
 * @route   POST /api/2fa/disable
 */
const disable2FA = asyncHandler(async (/** @type {AuthRequest} */ req, res) => {
  const user = await loadWithSecrets(req);
  if (!user || !twoFactor.isEnabled(user)) {
    res.status(400).json({ message: "2FA is not enabled", error: "2FA is not enabled" });
    return;
  }
  if (!twoFactor.verifyCode(user, String(req.body.token || ""))) {
    res.status(400).json({ message: "Invalid Authenticator Code", error: "Invalid Authenticator Code" });
    return;
  }
  await twoFactor.disable(user);
  res.json({ success: true, message: "2FA disabled" });
});

/**
 * Verifies a Google access token was issued to *this* app before trusting the
 * profile behind it; otherwise a token from any other Google app would log in.
 */
const getGoogleProfileFromAccessToken = async (accessToken) => {
  const infoRes = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`,
  );
  if (!infoRes.ok) return null;
  const info = await infoRes.json();
  const audience = process.env.GOOGLE_CLIENT_ID;
  if (info.aud !== audience && info.azp !== audience) return null;

  const profileRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!profileRes.ok) return null;
  const profile = await profileRes.json();
  if (profile.sub !== info.sub) return null;
  return profile;
};

const isDuplicateKey = (err, field) => err?.code === 11000 && Boolean(err.keyPattern?.[field]);

/**
 * Creates a user for a first Google sign-in with a username derived from the
 * email. The unique index decides username clashes, so two sign-ins at once
 * retry with a new suffix instead of failing. Returns null if another request
 * created this email's account first.
 */
const createGoogleUser = async (email, profile) => {
  const baseName = email.split("@")[0].replace(/[^a-z0-9]/g, "") || "user";
  let userName = baseName;
  if (await User.exists({ user_name: userName })) {
    userName = `${baseName}${crypto.randomInt(1000, 1000000)}`;
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await User.create({
        id: uuidv4(),
        name: profile.name || userName,
        email,
        user_name: userName,
        role: "user",
        provider: "google",
        emailVerified: true,
        image: profile.picture,
      });
    } catch (err) {
      if (isDuplicateKey(err, "email")) return null;
      if (!isDuplicateKey(err, "user_name")) throw err;
      userName = `${baseName}${crypto.randomInt(1000, 1000000)}`;
    }
  }
  throw new Error("Could not create a unique username");
};

/**
 * @desc    Google Login
 * @route   POST /api/auth/google
 */
const googleLogin = asyncHandler(async (req, res) => {
  const { credential, googleAccessToken, totp } = req.body;

  let profile;
  if (typeof googleAccessToken === "string" && googleAccessToken) {
    // Access Token Flow (custom button)
    profile = await getGoogleProfileFromAccessToken(googleAccessToken);
  } else if (typeof credential === "string" && credential) {
    // ID Token Flow (Google button component)
    try {
      const ticket = await client.verifyIdToken({
        idToken: credential,
        audience: process.env.GOOGLE_CLIENT_ID,
      });
      profile = ticket.getPayload();
    } catch {
      profile = null;
    }
  } else {
    res.status(400).json({ message: "Google credential or access token is required" });
    return;
  }

  if (!profile) {
    res.status(401).json({ message: "Google sign-in could not be verified" });
    return;
  }
  const email_verified = profile.email_verified === true || profile.email_verified === "true";
  if (!email_verified || !profile.email) {
    res.status(400).json({ message: "Google email not verified" });
    return;
  }

  const email = profile.email.toLowerCase();
  let user = await User.findOne({ email });

  if (user) {
    // Admins must use password (+ 2FA)
    if (user.role === "admin" || user.role === "superadmin") {
      res.status(403).json({ message: "Admins must login via password/2FA" });
      return;
    }
    if (user.isDeleted) {
      res.status(403).json({ message: "This account has been deactivated." });
      return;
    }
    if (user.isFrozen) {
      res.status(403).json({ message: "Your account has been frozen. Please contact support." });
      return;
    }
    if (!(await passSecondFactor(user, totp, res))) return;

    // An unverified signup for this email was never proven to belong to its
    // owner. Google has now proven ownership, so drop the unverified password
    // (someone else may know it) and any pending signup codes.
    if (!user.emailVerified) {
      user.emailVerified = true;
      user.password = undefined;
      await OTP.updateMany({ email, used: false }, { $set: { used: true } });
    }
  } else {
    user = await createGoogleUser(email, profile);
    if (!user) {
      res.status(409).json({ message: "Sign-in is already in progress, please try again" });
      return;
    }
  }

  user.lastLogin = new Date();
  await user.save();

  const accessToken = await issueTokens(res, user);
  res.json({ success: true, user: sessionUser(user), accessToken });
});

/**
 * @desc    Resend Email OTP
 * @route   POST /api/auth/resend-otp
 */
const resendOTP = asyncHandler(async (req, res) => {
  const email = req.body.email.toLowerCase();

  // Same answer for unknown, verified and unverified emails, so this can't be
  // used to find accounts. A code only goes out for an unverified account, at
  // most once a minute (the page enforces the same wait).
  const user = await User.findOne({ email });
  if (user && !user.emailVerified && !user.isDeleted && (await emailOtp.resendWait(email)) === 0) {
    await emailOtp.sendCode(email);
  }
  res.json({ success: true, message: "If that email is waiting to be verified, we've sent a new code." });
});

/**
 * @desc    Forgot Password (Send Reset Link)
 * @route   POST /api/auth/forgot-password
 */
const forgotPassword = asyncHandler(async (req, res) => {
  const user = await User.findOne({ email: req.body.email.toLowerCase() });

  // Same response either way, so the endpoint can't be used to find accounts
  const genericResponse = { success: true, message: "If registered, a reset link has been sent." };
  if (!user || user.isDeleted) {
    res.json(genericResponse);
    return;
  }

  const resetToken = crypto.randomBytes(32).toString("hex");
  user.resetPasswordToken = crypto.createHash("sha256").update(resetToken).digest("hex");
  user.resetPasswordExpires = new Date(Date.now() + 30 * 60 * 1000); // 30 minutes
  await user.save();

  const frontendUrl = process.env.CLIENT_URL || "http://localhost:5173";
  const resetUrl = `${frontendUrl}/reset-password?token=${resetToken}&id=${user.id}`;

  const message = `
    <h1>Password Reset Request</h1>
    <p>You requested a password reset. Please click the link below to reset your password:</p>
    <a href="${resetUrl}" clicktracking=off>${resetUrl}</a>
    <p>This link expires in 30 minutes.</p>
  `;

  const emailSent = await sendEmail(user.email, "Password Reset Request", message);
  if (!emailSent) {
    // Logged, not reported: an error here would reveal that the account exists
    console.error("Password reset email could not be sent for user", user.id);
    user.resetPasswordToken = undefined;
    user.resetPasswordExpires = undefined;
    await user.save();
  }

  res.json(genericResponse);
});

/**
 * @desc    Reset Password (also signs the user out everywhere)
 * @route   POST /api/auth/reset-password
 */
const resetPassword = asyncHandler(async (req, res) => {
  const { token, id, password } = req.body;
  const hashedToken = crypto.createHash("sha256").update(token).digest("hex");

  const user = await User.findOne({
    id,
    resetPasswordToken: hashedToken,
    resetPasswordExpires: { $gt: Date.now() },
  });

  if (!user) {
    res.status(400).json({ message: "Invalid or expired token" });
    return;
  }

  user.password = await bcrypt.hash(password, 10);
  // The link was emailed to this address, so opening it proves the inbox is theirs
  user.emailVerified = true;
  user.resetPasswordToken = undefined;
  user.resetPasswordExpires = undefined;
  user.tokenVersion = (user.tokenVersion || 0) + 1;
  user.refreshSessions = [];
  await user.save();

  res.json({ success: true, message: "Password updated successfully" });
});

/**
 * @desc    Logout on this device only; other devices stay signed in
 * @route   POST /api/auth/logout (also POST /api/users/logout)
 */
const logout = asyncHandler(async (req, res) => {
  const bearer = req.headers.authorization?.startsWith("Bearer ")
    ? req.headers.authorization.split(" ")[1]
    : null;
  const decoded =
    verifyRefreshToken(req.cookies.refreshToken) ||
    verifyAccessToken(bearer);

  if (decoded?.sid) await endSession(decoded.id, decoded.sid);
  clearAuthCookies(res);

  res.status(200).json({ success: true, message: "Logged out successfully" });
});

/**
 * @desc    Sign out on every device, including this one
 * @route   POST /api/auth/logout-all
 */
const logoutAll = asyncHandler(async (/** @type {AuthRequest} */ req, res) => {
  await revokeSessions(req.user.id);
  clearAuthCookies(res);
  res.json({ success: true, message: "Signed out on every device" });
});

module.exports = {
  register,
  verifyEmailOTP,
  login,
  demoLogin,
  googleLogin,
  refresh,
  setup2FA,
  verify2FA,
  disable2FA,
  resendOTP,
  forgotPassword,
  resetPassword,
  logout,
  logoutAll,
  revokeSessions,
};
