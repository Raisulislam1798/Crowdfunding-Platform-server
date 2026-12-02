/* Phase 2 verification: register/login/google/me + JWT + role guards.
 * Uses an in-memory mock of the native MongoDB collection API (no live Atlas). */
const assert = require("assert");
const crypto = require("crypto");
const {
  registerUser,
  loginUser,
  googleSyncUser,
  verifyJWT,
  roleGuard,
  INITIAL_CREDITS,
  _setDB,
} = require("../index");

function matches(doc, query) {
  return Object.entries(query || {}).every(([k, v]) => doc[k] === v);
}

function createMockDB() {
  const store = new Map();
  const collection = (name) => {
    if (!store.has(name)) store.set(name, []);
    const arr = store.get(name);
    return {
      async countDocuments(query) {
        if (!query) return arr.length;
        return arr.filter((d) => matches(d, query)).length;
      },
      async insertOne(doc) {
        const _id = doc._id || crypto.randomUUID();
        arr.push({ ...doc, _id });
        return { insertedId: _id };
      },
      async insertMany(docs) {
        const ids = docs.map((d) => d._id || crypto.randomUUID());
        docs.forEach((d, i) => arr.push({ ...d, _id: ids[i] }));
        return { insertedCount: docs.length };
      },
      async findOne(query) {
        return arr.find((d) => matches(d, query)) || null;
      },
      async updateOne(query, update) {
        const doc = arr.find((d) => matches(d, query));
        if (doc) Object.assign(doc, update.$set || {});
        return { matchedCount: doc ? 1 : 0 };
      },
    };
  };
  return { collection, _store: store };
}

// Minimal req/res runner for middleware.
function runMiddleware(mw, req) {
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(c) {
        this.statusCode = c;
        return this;
      },
      json(b) {
        resolve({ status: this.statusCode, body: b });
      },
    };
    mw(req, res, () => resolve({ next: true, req }));
  });
}

(async () => {
  const db = createMockDB();
  _setDB(db);
  const col = db.collection;

  // --- register supporter -> 20 credits ---
  const s = await registerUser(db, {
    name: "Test Supporter",
    email: "sup@test.dev",
    password: "Supporter@123",
    role: "supporter",
  });
  assert.ok(s.token, "supporter gets token");
  assert.strictEqual(s.user.role, "supporter");
  assert.strictEqual(s.user.credits, INITIAL_CREDITS.supporter, "supporter 20 credits");

  // --- register creator -> 50 credits ---
  const c = await registerUser(db, {
    name: "Test Creator",
    email: "cre@test.dev",
    password: "Creator@123",
    role: "creator",
  });
  assert.strictEqual(c.user.credits, INITIAL_CREDITS.creator, "creator 50 credits");

  // --- duplicate email rejected ---
  await assert.rejects(
    () =>
      registerUser(db, {
        name: "Dup",
        email: "sup@test.dev",
        password: "Supporter@123",
        role: "supporter",
      }),
    /already exists/,
    "duplicate email rejected"
  );

  // --- weak password rejected ---
  await assert.rejects(
    () =>
      registerUser(db, {
        name: "Weak",
        email: "weak@test.dev",
        password: "weak",
        role: "supporter",
      }),
    /Password must be/,
    "weak password rejected"
  );

  // --- login success / failure ---
  const login = await loginUser(db, { email: "sup@test.dev", password: "Supporter@123" });
  assert.ok(login.token, "login returns token");
  await assert.rejects(
    () => loginUser(db, { email: "sup@test.dev", password: "wrong" }),
    /Invalid email or password/,
    "bad login rejected"
  );

  // --- google sync creates new supporter with 20 credits ---
  const g = await googleSyncUser(db, {
    email: "goog@test.dev",
    name: "Google User",
    googleId: "g-123",
  });
  assert.strictEqual(g.user.role, "supporter");
  assert.strictEqual(g.user.credits, INITIAL_CREDITS.supporter, "google new user 20 credits");
  // second sync must not duplicate or re-grant credits
  const g2 = await googleSyncUser(db, { email: "goog@test.dev", name: "Google User" });
  assert.strictEqual(await col("users").countDocuments({ email: "goog@test.dev" }), 1);
  assert.strictEqual(g2.user.credits, INITIAL_CREDITS.supporter, "no double credit grant");

  // --- verifyJWT accepts valid token, rejects missing/garbage ---
  const okReq = { headers: { authorization: `Bearer ${s.token}` } };
  const r1 = await runMiddleware(verifyJWT, okReq);
  assert.ok(r1.next, "valid token passes verifyJWT");

  const r2 = await runMiddleware(verifyJWT, { headers: {} });
  assert.strictEqual(r2.status, 401, "missing token 401");

  const r3 = await runMiddleware(verifyJWT, { headers: { authorization: "Bearer garbage" } });
  assert.strictEqual(r3.status, 401, "garbage token 401");

  // --- role guard: supporter allowed, creator blocked (403) ---
  const guard = roleGuard("supporter");
  const gReq = { headers: { authorization: `Bearer ${s.token}` } };
  await runMiddleware(verifyJWT, gReq); // populate req.user
  const gr = await runMiddleware(guard, gReq);
  assert.ok(gr.next, "supporter passes supporter guard");

  const cReq = { headers: { authorization: `Bearer ${c.token}` } };
  await runMiddleware(verifyJWT, cReq); // populate req.user
  const gr2 = await runMiddleware(guard, cReq);
  assert.strictEqual(gr2.status, 403, "creator blocked from supporter guard");

  console.log("AUTH TEST PASSED");
  process.exit(0);
})().catch((err) => {
  console.error("AUTH TEST FAILED:", err);
  process.exit(1);
});