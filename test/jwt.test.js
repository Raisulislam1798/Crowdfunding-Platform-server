/* Verifies JWT_SECRET falls back to BETTER_AUTH_SECRET when empty. */
process.env.JWT_SECRET = "";
process.env.BETTER_AUTH_SECRET = "better-auth-fallback-secret";
const assert = require("assert");
const jwt = require("jsonwebtoken");
const { issueToken, verifyJWT } = require("../index");

const token = issueToken({ _id: "u1", email: "a@b.dev", role: "admin", name: "A" });
const decoded = jwt.verify(token, "better-auth-fallback-secret");
assert.strictEqual(decoded.email, "a@b.dev");

const req = { headers: { authorization: `Bearer ${token}` } };
const res = { status() { return this; }, json() { return this; } };
let called = false;
verifyJWT(req, res, () => (called = true));
assert.ok(called, "verifyJWT accepts token signed with fallback secret");
console.log("JWT FALLBACK TEST PASSED");
process.exit(0);