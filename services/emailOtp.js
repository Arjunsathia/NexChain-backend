const crypto = require("crypto");
const OTP = require("../Models/otpModel");
const { generateOTP, hashOTP } = require("../utils/otpUtils");
const { sendOTPEmail } = require("../utils/emailService");

const CODE_TTL_MS = 10 * 60 * 1000;
const ATTEMPTS = 3;

const PURPOSE = { SIGNUP: "signup", EMAIL_CHANGE: "email-change" };

// Codes saved before `purpose` existed have none and count as signup codes
const purposeFilter = (purpose) =>
  purpose === PURPOSE.SIGNUP ? { purpose: { $in: [PURPOSE.SIGNUP, null] } } : { purpose };

const scope = (email, purpose, userId) => ({
  email,
  ...purposeFilter(purpose),
  ...(userId ? { userId } : {}),
});

/**
 * Emails a fresh 6-digit code. Earlier unused codes for the same email and
 * purpose stop working, so only one code can be guessed at a time.
 */
const sendCode = async (email, { purpose = PURPOSE.SIGNUP, userId } = {}) => {
  await OTP.updateMany({ ...scope(email, purpose, userId), used: false }, { $set: { used: true } });
  const otp = generateOTP();
  await OTP.create({
    email,
    purpose,
    userId,
    otpHash: hashOTP(otp, process.env.OTP_SECRET),
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
    attemptsLeft: ATTEMPTS,
  });
  await sendOTPEmail(email, otp);
};

/** Seconds until another code may be sent (0 when allowed); one code per minute */
const resendWait = async (email, { purpose = PURPOSE.SIGNUP, userId } = {}) => {
  const latest = await OTP.findOne(scope(email, purpose, userId)).sort({ createdAt: -1 });
  if (!latest) return 0;
  const elapsed = (Date.now() - new Date(latest.createdAt).getTime()) / 1000;
  return elapsed < 60 ? Math.ceil(60 - elapsed) : 0;
};

/**
 * Checks a code. Each guess uses up an attempt in the same database update that
 * finds the code, so parallel guesses can't get past the attempt limit.
 * @returns {Promise<{ ok: true } | { ok: false, attemptsLeft?: number }>}
 */
const verifyCode = async (email, code, { purpose = PURPOSE.SIGNUP, userId } = {}) => {
  const record = await OTP.findOneAndUpdate(
    {
      ...scope(email, purpose, userId),
      used: false,
      expiresAt: { $gt: new Date() },
      attemptsLeft: { $gt: 0 },
    },
    { $inc: { attemptsLeft: -1 } },
    { sort: { createdAt: -1 }, new: true },
  );
  if (!record) return { ok: false };

  const given = hashOTP(String(code), process.env.OTP_SECRET);
  const matches =
    record.otpHash.length === given.length &&
    crypto.timingSafeEqual(Buffer.from(record.otpHash), Buffer.from(given));
  if (!matches) return { ok: false, attemptsLeft: record.attemptsLeft };

  // Single use, even if two correct guesses race
  const claimed = await OTP.updateOne({ _id: record._id, used: false }, { $set: { used: true } });
  return claimed.modifiedCount === 1 ? { ok: true } : { ok: false };
};

module.exports = { PURPOSE, sendCode, resendWait, verifyCode };
