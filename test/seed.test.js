/* Phase 1 verification: seed data integrity + idempotency.
 * Uses a lightweight in-memory mock of the native MongoDB collection API so the
 * test runs anywhere without a live mongod/Atlas instance. */
const assert = require("assert");
const bcrypt = require("bcryptjs");
const { seedInitialData } = require("../index");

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
      async insertMany(docs) {
        arr.push(...docs);
        return { insertedCount: docs.length };
      },
      async findOne(query) {
        return arr.find((d) => matches(d, query)) || null;
      },
    };
  };
  return { collection, _store: store };
}

(async () => {
  const db = createMockDB();

  const first = await seedInitialData(db);
  assert.strictEqual(first.seeded, true, "first seed should run");
  assert.strictEqual(first.users, 7, "7 users");
  assert.strictEqual(first.campaigns, 7, "7 campaigns");
  assert.strictEqual(first.contributions, 10, "10 contributions");
  assert.strictEqual(first.withdrawals, 2, "2 withdrawals");
  assert.strictEqual(first.payments, 4, "4 payments");
  assert.strictEqual(first.notifications, 4, "4 notifications");

  const col = db.collection;
  assert.strictEqual(
    await col("campaigns").countDocuments({ status: "approved" }),
    6,
    "6 approved campaigns"
  );
  assert.strictEqual(
    await col("campaigns").countDocuments({ status: "pending" }),
    1,
    "1 pending campaign"
  );
  assert.strictEqual(
    await col("contributions").countDocuments({ status: "pending" }),
    3,
    "3 pending contributions"
  );
  assert.strictEqual(
    await col("contributions").countDocuments({ status: "approved" }),
    6,
    "6 approved contributions"
  );
  assert.strictEqual(
    await col("contributions").countDocuments({ status: "rejected" }),
    1,
    "1 rejected contribution"
  );

  // Idempotency: second run must not duplicate.
  const second = await seedInitialData(db);
  assert.strictEqual(second.seeded, false, "second seed must skip");
  assert.strictEqual(
    await col("users").countDocuments(),
    7,
    "users not duplicated"
  );

  // Password hashes verify for every demo account.
  const cases = [
    ["admin@fundpulse.app", "Admin@123456"],
    ["tanvir.creator@fundpulse.app", "Creator@123456"],
    ["nusrat.creator@fundpulse.app", "Creator@123456"],
    ["rafiul.creator@fundpulse.app", "Creator@123456"],
    ["sadia.supporter@fundpulse.app", "Supporter@123456"],
    ["mehedi.supporter@fundpulse.app", "Supporter@123456"],
    ["farhana.supporter@fundpulse.app", "Supporter@123456"],
  ];
  for (const [email, plain] of cases) {
    const u = await col("users").findOne({ email });
    assert.ok(u, `user ${email} exists`);
    assert.ok(
      await bcrypt.compare(plain, u.passwordHash),
      `password verifies for ${email}`
    );
  }

  // No Lorem ipsum anywhere in seeded text fields.
  const loremRe = /lorem ipsum/i;
  for (const name of [
    "users",
    "campaigns",
    "contributions",
    "withdrawals",
    "payments",
    "notifications",
  ]) {
    const docs = db._store.get(name) || [];
    for (const d of docs) {
      for (const v of Object.values(d)) {
        if (typeof v === "string") {
          assert.ok(!loremRe.test(v), `no lorem ipsum in ${name}`);
        }
      }
    }
  }

  console.log("SEED TEST PASSED");
  process.exit(0);
})().catch((err) => {
  console.error("SEED TEST FAILED:", err);
  process.exit(1);
});