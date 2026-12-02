const mongoose = require("mongoose");

const otpSchema = new mongoose.Schema(
  {
    email: {
      type: String,
      required: true,
      index: true,
    },
    otpHash: {
      type: String,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
    attemptsLeft: {
      type: Number,
      default: 3,
    },
    used: {
      type: Boolean,
      default: false,
    },
    // "signup" (verify a new account) or "email-change" (confirm a new address).
    // Codes created before this field existed are signup codes.
    purpose: {
      type: String,
      default: "signup",
    },
    // For email-change codes: the account the new address belongs to
    userId: {
      type: String,
    },
  },
  { timestamps: true },
);

// TTL Index to automatically delete expired OTPs
otpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("OTP", otpSchema);
