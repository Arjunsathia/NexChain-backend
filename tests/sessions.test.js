// Authentication & session hardening (Phase 3)
jest.mock("../utils/emailService", () => ({
  sendEmail: jest.fn().mockResolvedValue(true),
  sendOTPEmail: jest.fn().mockResolvedValue(undefined),
}));

const http = require("http");
const WebSocket = require("ws");
const speakeasy = require("speakeasy");
const request = require("supertest");
const app = require("../server");
const User = require("../Models/userModel");
const OTP = require("../Models/otpModel");
const socketService = require("../services/socketService");
const { sendEmail, sendOTPEmail } = require("../utils/emailService");
const { signAccessToken } = require("../utils/tokens");
const { startDb, stopDb, clearDb, createUser } = require("./helpers");

beforeAll(startDb);
afterAll(stopDb);
afterEach(async () => {
  jest.restoreAllMocks();
  await clearDb();
});

const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const loginAgent = async (user, password, extra = {}) => {
  const agent = request.agent(app);
  const res = await agent.post("/api/auth/login").send({ email: user.email, password, ...extra });
  return { agent, res };
};
const refreshCookie = (res) =>
  res.headers["set-cookie"].find((c) => c.startsWith("refreshToken=")).split(";")[0];

describe("refresh tokens", () => {
  it("issues a new access token and rotates the refresh cookie", async () => {
    const { user, password } = await createUser();
    const { agent, res } = await loginAgent(user, password);

    const refreshed = await agent.post("/api/auth/refresh");
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.user.id).toBe(user.id);
    expect(refreshed.body.user).not.toHaveProperty("password");
    expect(refreshCookie(refreshed)).toEqual(expect.stringMatching(/^refreshToken=.+/));

    const me = await request(app).get(`/api/users/${user.id}`).set(bearer(refreshed.body.accessToken));
    expect(me.status).toBe(200);
    expect(res.status).toBe(200);
  });

  it.each([
    ["logout", (agent) => agent.post("/api/auth/logout")],
    ["password reset", async (agent, user) => {
      await agent.post("/api/auth/forgot-password").send({ email: user.email });
      const link = sendEmail.mock.calls.at(-1)[2].match(/token=([a-f0-9]+)&id=([\w-]+)/);
      await agent.post("/api/auth/reset-password").send({
        token: link[1], id: link[2], password: "NewPassword1", confirmPassword: "NewPassword1",
      });
    }],
    ["freeze by an admin", async (agent, user) => {
      const admin = await createUser({ role: "admin" });
      await request(app).put(`/api/users/${user.id}`).set(bearer(admin.token)).send({ isFrozen: true });
    }],
  ])("is revoked by %s, along with existing access tokens", async (_, action) => {
    const { user, password } = await createUser();
    const { agent, res } = await loginAgent(user, password);
    const accessToken = res.body.accessToken;

    await action(agent, user);

    expect((await agent.post("/api/auth/refresh")).status).toBe(401);
    expect((await request(app).get(`/api/users/${user.id}`).set(bearer(accessToken))).status).toBe(401);
  });

  it("a refresh token can't be used as an access token, or vice versa", async () => {
    const { user, password } = await createUser();
    const { res } = await loginAgent(user, password);
    const refreshJwt = refreshCookie(res).replace("refreshToken=", "");

    expect((await request(app).get(`/api/users/${user.id}`).set(bearer(refreshJwt))).status).toBe(401);
    const asRefresh = await request(app)
      .post("/api/auth/refresh")
      .set("Cookie", `refreshToken=${res.body.accessToken}`);
    expect(asRefresh.status).toBe(401);
  });

  it("a demoted admin loses admin access immediately", async () => {
    const superadmin = await createUser({ role: "superadmin" });
    const admin = await createUser({ role: "admin" });
    expect((await request(app).get("/api/users").set(bearer(admin.token))).status).toBe(200);

    await request(app).put(`/api/users/${admin.user.id}`).set(bearer(superadmin.token)).send({ role: "user" });
    expect((await request(app).get("/api/users").set(bearer(admin.token))).status).toBe(401);
  });

  it("changing your own password keeps you signed in with new tokens", async () => {
    const { user, password, token } = await createUser();
    const res = await request(app)
      .put(`/api/users/${user.id}`)
      .set(bearer(token))
      .send({ currentPassword: password, newPassword: "Another1pass", confirmPassword: "Another1pass" });

    expect(res.status).toBe(200);
    expect((await request(app).get(`/api/users/${user.id}`).set(bearer(token))).status).toBe(401);
    expect((await request(app).get(`/api/users/${user.id}`).set(bearer(res.body.accessToken))).status).toBe(200);
  });

  it("soft-deleted users can't log in", async () => {
    const { user, password } = await createUser({ isDeleted: true });
    const { res } = await loginAgent(user, password);
    expect(res.status).toBe(401);
  });
});

describe("two-factor authentication", () => {
  const codeFor = (secret) => speakeasy.totp({ secret, encoding: "base32" });

  const enroll = async (token, password) => {
    const setup = await request(app).post("/api/2fa/setup").set(bearer(token)).send({ password });
    expect(setup.status).toBe(200);
    expect(setup.body.qrCode).toMatch(/^data:image\/png;base64,/);
    const verify = await request(app).post("/api/2fa/verify").set(bearer(token)).send({ token: codeFor(setup.body.secret) });
    expect(verify.status).toBe(200);
    return setup.body.secret;
  };

  it("enrolls, then requires a valid code at login", async () => {
    const { user, password, token } = await createUser();
    const secret = await enroll(token, password);

    const stored = await User.findOne({ id: user.id }).select("+twoFactorSecret");
    expect(stored.twoFactorEnabled).toBe(true);
    expect(stored.twoFactorSecret).not.toContain(secret); // encrypted at rest

    const noCode = await loginAgent(user, password);
    expect(noCode.res.body).toMatchObject({ require2FA: true });
    expect(noCode.res.body.accessToken).toBeUndefined();

    expect((await loginAgent(user, password, { totp: "000000" })).res.status).toBe(401);

    const ok = await loginAgent(user, password, { totp: codeFor(secret) });
    expect(ok.res.status).toBe(200);
    expect(ok.res.body.user.twoFactorEnabled).toBe(true);
  });

  it("replacing or disabling 2FA requires a current code", async () => {
    const { token, password } = await createUser();
    const secret = await enroll(token, password);

    expect((await request(app).post("/api/2fa/setup").set(bearer(token))).status).toBe(400);
    expect((await request(app).post("/api/2fa/disable").set(bearer(token)).send({ token: "123456" })).status).toBe(400);

    const disabled = await request(app).post("/api/2fa/disable").set(bearer(token)).send({ token: codeFor(secret) });
    expect(disabled.status).toBe(200);
  });

  it("legacy plaintext admin secrets still satisfy the admin 2FA check", async () => {
    const secret = speakeasy.generateSecret().base32;
    const superadmin = await createUser({ role: "superadmin", adminTotpSecret: { base32: secret } });
    const target = await createUser();

    const noCode = await request(app).delete(`/api/users/${target.user.id}`).set(bearer(superadmin.token));
    expect(noCode.body.require2FA).toBe(true);

    const ok = await request(app)
      .delete(`/api/users/${target.user.id}`)
      .set(bearer(superadmin.token))
      .set("X-Admin-2FA-Code", codeFor(secret));
    expect(ok.status).toBe(200);
  });
});

describe("Google sign-in", () => {
  it("rejects an access token issued to another app", async () => {
    jest.spyOn(global, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ aud: "some-other-app", sub: "1", email: "victim@test.com", email_verified: "true" }),
    });
    await createUser({ email: "victim@test.com" });

    const res = await request(app).post("/api/auth/google").send({ googleAccessToken: "stolen" });
    expect(res.status).toBe(401);
    expect(res.body.accessToken).toBeUndefined();
  });

  it("accepts a token issued to this app", async () => {
    jest.spyOn(global, "fetch").mockImplementation(async (url) => ({
      ok: true,
      json: async () =>
        String(url).includes("tokeninfo")
          ? { aud: process.env.GOOGLE_CLIENT_ID, sub: "42" }
          : { sub: "42", email: "New.Person@Gmail.com", email_verified: true, name: "New Person" },
    }));

    const res = await request(app).post("/api/auth/google").send({ googleAccessToken: "valid" });
    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe("new.person@gmail.com");
  });

  const mockGoogle = (email, sub = "77") =>
    jest.spyOn(global, "fetch").mockImplementation(async (url) => ({
      ok: true,
      json: async () =>
        String(url).includes("tokeninfo")
          ? { aud: process.env.GOOGLE_CLIENT_ID, sub }
          : { sub, email, email_verified: true, name: "Owner" },
    }));

  it("drops the password of an unverified signup when the real owner signs in with Google", async () => {
    const { password } = await createUser({ email: "owner@gmail.com", emailVerified: false });
    mockGoogle("owner@gmail.com");

    const res = await request(app).post("/api/auth/google").send({ googleAccessToken: "valid" });
    expect(res.status).toBe(200);

    const stored = await User.findOne({ email: "owner@gmail.com" });
    expect(stored.emailVerified).toBe(true);
    expect(stored.password).toBeUndefined();

    const login = await request(app).post("/api/auth/login").send({ email: "owner@gmail.com", password });
    expect(login.status).toBe(401);
  });

  it("keeps the password of an already verified account", async () => {
    await createUser({ email: "verified@gmail.com" });
    mockGoogle("verified@gmail.com");

    const res = await request(app).post("/api/auth/google").send({ googleAccessToken: "valid" });
    expect(res.status).toBe(200);
    expect((await User.findOne({ email: "verified@gmail.com" })).password).toBeTruthy();
  });

  it("picks a new username when the email's name is taken", async () => {
    await createUser({ user_name: "taken" });
    mockGoogle("taken@gmail.com");

    const res = await request(app).post("/api/auth/google").send({ googleAccessToken: "valid" });
    expect(res.status).toBe(200);
    const created = await User.findOne({ email: "taken@gmail.com" });
    expect(created.user_name).toMatch(/^taken\d+$/);
  });
});

describe("auth flow hardening", () => {
  const lastCodeSentTo = (email) =>
    sendOTPEmail.mock.calls.filter(([to]) => to === email).at(-1)?.[1];

  it("an email change only takes effect after the code sent to the new address", async () => {
    const { user, password, token } = await createUser();
    const pending = await request(app)
      .put(`/api/users/${user.id}`)
      .set(bearer(token))
      .send({ email: "next@test.com", currentPassword: password });
    expect(pending.body.pendingEmail).toBe("next@test.com");
    expect((await User.findOne({ id: user.id })).email).toBe(user.email);

    const wrong = await request(app)
      .post(`/api/users/${user.id}/confirm-email`)
      .set(bearer(token))
      .send({ otp: lastCodeSentTo("next@test.com") === "000000" ? "111111" : "000000" });
    expect(wrong.status).toBe(400);

    const ok = await request(app)
      .post(`/api/users/${user.id}/confirm-email`)
      .set(bearer(token))
      .send({ otp: lastCodeSentTo("next@test.com") });
    expect(ok.status).toBe(200);
    expect(ok.body.user.email).toBe("next@test.com");
  });

  it("an unconfirmed email change doesn't let the address's owner land in the account", async () => {
    const { user, password, token } = await createUser();
    await request(app)
      .put(`/api/users/${user.id}`)
      .set(bearer(token))
      .send({ email: "victim@gmail.com", currentPassword: password });

    jest.spyOn(global, "fetch").mockImplementation(async (url) => ({
      ok: true,
      json: async () =>
        String(url).includes("tokeninfo")
          ? { aud: process.env.GOOGLE_CLIENT_ID, sub: "9" }
          : { sub: "9", email: "victim@gmail.com", email_verified: true, name: "Victim" },
    }));
    const res = await request(app).post("/api/auth/google").send({ googleAccessToken: "valid" });
    expect(res.status).toBe(200);
    expect(res.body.user.id).not.toBe(user.id);
  });

  it("the access token is never accepted from a cookie", async () => {
    const { user, password } = await createUser();
    const { res } = await loginAgent(user, password);
    const setCookies = res.headers["set-cookie"].join("\n");
    expect(setCookies).not.toMatch(/(^|\n)token=[^;]+/);

    const viaCookie = await request(app)
      .get(`/api/users/${user.id}`)
      .set("Cookie", `token=${res.body.accessToken}`);
    expect(viaCookie.status).toBe(401);
  });

  it("reusing a refresh token after the grace period ends every session", async () => {
    const { user, password } = await createUser();
    const { res } = await loginAgent(user, password);
    const first = refreshCookie(res);

    const rotated = await request(app).post("/api/auth/refresh").set("Cookie", first);
    expect(rotated.status).toBe(200);
    const second = refreshCookie(rotated);

    // Another tab refreshing with the same token a moment later is fine
    expect((await request(app).post("/api/auth/refresh").set("Cookie", first)).status).toBe(200);

    // Past the grace period, the old token means someone else has a copy
    await User.updateOne(
      { id: user.id },
      { $set: { "refreshSessions.$[s].replacedAt": new Date(Date.now() - 60_000) } },
      { arrayFilters: [{ "s.replacedAt": { $ne: null } }] },
    );
    expect((await request(app).post("/api/auth/refresh").set("Cookie", first)).status).toBe(401);
    expect((await request(app).post("/api/auth/refresh").set("Cookie", second)).status).toBe(401);
  });

  it("a Google-only account gets a clear message instead of a crash when setting a password", async () => {
    const { user, token } = await createUser({ password: undefined, provider: "google" });
    await User.updateOne({ id: user.id }, { $unset: { password: 1 } });

    const res = await request(app)
      .put(`/api/users/${user.id}`)
      .set(bearer(token))
      .send({ currentPassword: "", newPassword: "Another1pass", confirmPassword: "Another1pass" });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Forgot password/);
  });

  it("the profile reports whether a Google account has set a password", async () => {
    const { user, token } = await createUser({ provider: "google" });
    await User.updateOne({ id: user.id }, { $unset: { password: 1 } });
    const before = await request(app).get(`/api/users/${user.id}`).set(bearer(token));
    expect(before.body.hasPassword).toBe(false);
    expect(before.body).not.toHaveProperty("password");

    await request(app).post("/api/auth/forgot-password").send({ email: user.email });
    const link = sendEmail.mock.calls.at(-1)[2].match(/token=([a-f0-9]+)&id=([\w-]+)/);
    await request(app).post("/api/auth/reset-password").send({
      token: link[1], id: link[2], password: "NewPassword1", confirmPassword: "NewPassword1",
    });

    const login = await request(app).post("/api/auth/login").send({ email: user.email, password: "NewPassword1" });
    const after = await request(app).get(`/api/users/${user.id}`).set(bearer(login.body.accessToken));
    expect(after.body.hasPassword).toBe(true);
  });

  it("resetting the password marks the email as verified", async () => {
    const { user } = await createUser({ emailVerified: false });
    await request(app).post("/api/auth/forgot-password").send({ email: user.email });
    const link = sendEmail.mock.calls.at(-1)[2].match(/token=([a-f0-9]+)&id=([\w-]+)/);
    await request(app).post("/api/auth/reset-password").send({
      token: link[1], id: link[2], password: "NewPassword1", confirmPassword: "NewPassword1",
    });

    const login = await request(app).post("/api/auth/login").send({ email: user.email, password: "NewPassword1" });
    expect(login.status).toBe(200);
  });

  it("parallel guesses can't get past the 3-attempt limit on an email code", async () => {
    await request(app).post("/api/auth/register").send({
      name: "Guess", email: "guess@test.com", phone: "5550001", user_name: "guesser",
      password: "Password123", confirm_password: "Password123",
    });
    const code = lastCodeSentTo("guess@test.com");
    const wrong = code === "123456" ? "654321" : "123456";

    const guesses = await Promise.all(
      Array.from({ length: 8 }, () =>
        request(app).post("/api/auth/verify-email-otp").send({ email: "guess@test.com", otp: wrong }),
      ),
    );
    expect(guesses.filter((r) => r.body.attemptsLeft !== undefined)).toHaveLength(3);

    const right = await request(app).post("/api/auth/verify-email-otp").send({ email: "guess@test.com", otp: code });
    expect(right.status).toBe(400);
  });
});

describe("account privacy, per-device logout and 2FA setup", () => {
  const signup = (email, user_name) =>
    request(app).post("/api/auth/register").send({
      name: "Someone", email, phone: `555${Math.floor(Math.random() * 1e7)}`, user_name,
      password: "Password123", confirm_password: "Password123",
    });

  it("signup answers the same for a registered email, and emails the owner instead", async () => {
    const { user } = await createUser({ email: "taken@test.com" });
    sendOTPEmail.mockClear();
    sendEmail.mockClear();

    const fresh = await signup("fresh@test.com", "freshuser");
    const dupe = await signup("taken@test.com", "dupeuser");
    expect(dupe.status).toBe(fresh.status);
    expect(dupe.body.message).toBe(fresh.body.message);

    expect(sendOTPEmail.mock.calls.map(([to]) => to)).toEqual(["fresh@test.com"]);
    expect(sendEmail.mock.calls.map(([to, subject]) => [to, subject])).toEqual([
      ["taken@test.com", "You already have a NexChain account"],
    ]);
    const owner = await User.findOne({ email: "taken@test.com" });
    expect(owner.id).toBe(user.id);
    expect(await User.exists({ user_name: "dupeuser" })).toBeNull();
  });

  it("signup doesn't reveal whether a phone number is registered", async () => {
    await createUser({ phone: "5551234" });
    const res = await request(app).post("/api/auth/register").send({
      name: "Someone", email: "samephone@test.com", phone: "5551234", user_name: "samephone",
      password: "Password123", confirm_password: "Password123",
    });
    expect(res.status).toBe(201);
    expect(res.body.message).toBe("Registration successful. Please verify your email.");
  });

  it("the old unique phone index is removed from existing databases", async () => {
    const { dropLegacyIndexes } = require("../config/db");
    await User.collection.createIndex({ phone: 1 }, { unique: true, sparse: true, name: "phone_1" });
    await dropLegacyIndexes();
    const names = (await User.collection.indexes()).map((i) => i.name);
    expect(names).not.toContain("phone_1");
    await expect(dropLegacyIndexes()).resolves.toBeUndefined(); // safe to run again
  });

  it("resending a code answers the same for unknown, verified and unverified emails", async () => {
    await createUser({ email: "done@test.com" });
    await signup("waiting@test.com", "waiting");
    // Past the one-code-a-minute wait
    await OTP.collection.updateMany({}, { $set: { createdAt: new Date(Date.now() - 120_000) } });
    sendOTPEmail.mockClear();

    const answers = await Promise.all(
      ["nobody@test.com", "done@test.com", "waiting@test.com"].map((email) =>
        request(app).post("/api/auth/resend-otp").send({ email }),
      ),
    );
    answers.forEach((r) => expect([r.status, r.body.message]).toEqual([answers[0].status, answers[0].body.message]));
    expect(sendOTPEmail.mock.calls.map(([to]) => to)).toEqual(["waiting@test.com"]);
  });

  it("forgot-password doesn't reveal an account when the email fails to send", async () => {
    const { user } = await createUser();
    sendEmail.mockResolvedValueOnce(false);
    const known = await request(app).post("/api/auth/forgot-password").send({ email: user.email });
    const unknown = await request(app).post("/api/auth/forgot-password").send({ email: "nobody@test.com" });
    expect([known.status, known.body]).toEqual([unknown.status, unknown.body]);
  });

  it("logging out ends only this device; 'everywhere' ends them all", async () => {
    const { user, password } = await createUser();
    const laptop = await loginAgent(user, password);
    const phone = await loginAgent(user, password);
    const tablet = await loginAgent(user, password);

    await laptop.agent.post("/api/auth/logout").set(bearer(laptop.res.body.accessToken));
    expect((await laptop.agent.post("/api/auth/refresh")).status).toBe(401);
    expect((await request(app).get(`/api/users/${user.id}`).set(bearer(laptop.res.body.accessToken))).status).toBe(401);

    expect((await request(app).get(`/api/users/${user.id}`).set(bearer(phone.res.body.accessToken))).status).toBe(200);
    expect((await phone.agent.post("/api/auth/refresh")).status).toBe(200);

    const all = await request(app).post("/api/auth/logout-all").set(bearer(tablet.res.body.accessToken));
    expect(all.status).toBe(200);
    expect((await phone.agent.post("/api/auth/refresh")).status).toBe(401);
    expect((await request(app).get(`/api/users/${user.id}`).set(bearer(phone.res.body.accessToken))).status).toBe(401);
  });

  it("setting up 2FA needs the password", async () => {
    const { token, password } = await createUser();
    const none = await request(app).post("/api/2fa/setup").set(bearer(token));
    expect([none.status, none.body.passwordRequired]).toEqual([400, true]);
    const wrong = await request(app).post("/api/2fa/setup").set(bearer(token)).send({ password: "Wrong1pass" });
    expect(wrong.status).toBe(400);
    const ok = await request(app).post("/api/2fa/setup").set(bearer(token)).send({ password });
    expect(ok.status).toBe(200);
  });

  it("a Google-only account needs a recent sign-in to set up 2FA", async () => {
    const { user, token } = await createUser({ email: "g@gmail.com", provider: "google" });
    await User.updateOne({ id: user.id }, { $unset: { password: 1 } });

    const stale = await request(app).post("/api/2fa/setup").set(bearer(token));
    expect([stale.status, stale.body.reauthRequired]).toEqual([403, true]);

    jest.spyOn(global, "fetch").mockImplementation(async (url) => ({
      ok: true,
      json: async () =>
        String(url).includes("tokeninfo")
          ? { aud: process.env.GOOGLE_CLIENT_ID, sub: "5" }
          : { sub: "5", email: "g@gmail.com", email_verified: true, name: "G" },
    }));
    const fresh = await request(app).post("/api/auth/google").send({ googleAccessToken: "valid" });
    const ok = await request(app).post("/api/2fa/setup").set(bearer(fresh.body.accessToken));
    expect(ok.status).toBe(200);
  });

  it("admin 2FA setup only accepts POST", async () => {
    const { token, password } = await createUser({ role: "admin" });
    expect((await request(app).get("/api/auth/setup-totp").set(bearer(token))).status).toBe(404);
    expect((await request(app).post("/api/auth/setup-totp").set(bearer(token)).send({ password })).status).toBe(200);
  });
});

describe("input and output hardening", () => {
  it("rejects weak passwords at registration with a readable message", async () => {
    const res = await request(app).post("/api/auth/register").send({
      name: "Weak", email: "weak@test.com", phone: "1", user_name: "weakling",
      password: "abcdefgh", confirm_password: "abcdefgh",
    });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/letter and one number/);
  });

  it("escapes user text in support emails", async () => {
    const { token } = await createUser({ name: "<b>Eve</b>" });
    await request(app)
      .post("/api/users/contact-support")
      .set(bearer(token))
      .send({ subject: "Help", message: '<a href="https://evil.example">Reset your password</a>' });

    const html = sendEmail.mock.calls.at(-1)[2];
    expect(html).not.toContain("<a href=");
    expect(html).toContain("&lt;a href=");
    expect(html).toContain("&lt;b&gt;Eve&lt;/b&gt;");
  });

  it("superadmins can't be modified or deleted by other admins", async () => {
    const superadmin = await createUser({ role: "superadmin" });
    const otherSuper = await createUser({ role: "superadmin" });
    const admin = await createUser({ role: "admin" });

    const freeze = await request(app).put(`/api/users/${superadmin.user.id}`).set(bearer(otherSuper.token)).send({ isFrozen: true });
    expect(freeze.status).toBe(403);

    const del = await request(app)
      .delete(`/api/users/${superadmin.user.id}`)
      .set(bearer(admin.token))
      .set("X-Admin-2FA-Code", "000000");
    expect(del.status).toBeGreaterThanOrEqual(400);
    expect((await User.findOne({ id: superadmin.user.id })).isDeleted).toBe(false);
  });

  it("the chatbot requires login", async () => {
    expect((await request(app).post("/api/chat").send({ message: "hi" })).status).toBe(401);
  });
});

describe("WebSocket authentication", () => {
  let server;
  let url;
  beforeAll((done) => {
    server = http.createServer(app);
    socketService.init(server);
    server.listen(0, () => {
      url = `ws://127.0.0.1:${server.address().port}`;
      done();
    });
  });
  afterAll((done) => {
    socketService.close();
    server.close(done);
  });

  const connect = (token) =>
    new Promise((resolve) => {
      const ws = new WebSocket(url);
      ws.on("open", () => ws.send(JSON.stringify({ type: "AUTH", token })));
      ws.on("message", (data) => {
        ws.close();
        resolve({ type: JSON.parse(data.toString()).type });
      });
      ws.on("close", (code) => resolve({ code }));
    });

  it("accepts a valid access token sent as the first message", async () => {
    const { token } = await createUser();
    expect(await connect(token)).toEqual({ type: "AUTH_OK" });
  });

  it("rejects revoked or wrong-type tokens", async () => {
    const { user } = await createUser();
    const stale = signAccessToken(user);
    await User.updateOne({ id: user.id }, { $inc: { tokenVersion: 1 } });
    expect(await connect(stale)).toEqual({ code: 4401 });
    expect(await connect("not-a-token")).toEqual({ code: 4401 });
  });
});
