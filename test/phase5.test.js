/* Phase 5 verification: payments, withdrawals, admin via real routes. */
const http = require("http");
const { ObjectId } = require("mongodb");
const { _setDB, app, issueToken } = require("../index");

// Force simulated payments so the test never calls the real Stripe API.
process.env.STRIPE_SECRET_KEY = "";

function matches(d, q) {
  return Object.entries(q || {}).every(([k, v]) => {
    if (v && typeof v === "object" && v.$gt) return d[k] > v.$gt;
    if (d[k] instanceof ObjectId || v instanceof ObjectId) return String(d[k]) === String(v);
    return d[k] === v;
  });
}
function cursor(arr) {
  let sortSpec = null, lim = null, skipN = 0;
  const api = {
    sort(s) { sortSpec = s; return api; },
    limit(n) { lim = n; return api; },
    skip(n) { skipN = n; return api; },
    async toArray() {
      let out = arr.slice();
      if (sortSpec) {
        const keys = Object.keys(sortSpec);
        out.sort((a, b) => {
          for (const k of keys) {
            const dir = sortSpec[k];
            const av = a[k] ?? 0, bv = b[k] ?? 0;
            if (av < bv) return -1 * dir;
            if (av > bv) return 1 * dir;
          }
          return 0;
        });
      }
      if (skipN) out = out.slice(skipN);
      if (lim) out = out.slice(0, lim);
      return out;
    },
  };
  return api;
}
const store = new Map();
const collection = (n) => {
  if (!store.has(n)) store.set(n, []);
  const a = store.get(n);
  return {
    async findOne(q) { return a.find((d) => matches(d, q)) || null; },
    async insertOne(d) { const _id = d._id || new ObjectId(); a.push({ ...d, _id }); return { insertedId: _id, insertedCount: 1 }; },
    async insertMany(docs) { docs.forEach((d) => a.push({ ...d, _id: d._id || new ObjectId() })); return { insertedCount: docs.length }; },
    async countDocuments(q) { return q ? a.filter((d) => matches(d, q)).length : a.length; },
    async updateOne(q, u) {
      const d = a.find((x) => matches(x, q));
      if (!d) return { matchedCount: 0 };
      if (u.$set) Object.assign(d, u.$set);
      if (u.$inc) for (const [k, v] of Object.entries(u.$inc)) d[k] = (d[k] || 0) + v;
      return { matchedCount: 1 };
    },
    async deleteOne(q) { const i = a.findIndex((x) => matches(x, q)); if (i >= 0) { a.splice(i, 1); return { deletedCount: 1 }; } return { deletedCount: 0 }; },
    async deleteMany(q) { const before = a.length; for (let i = a.length - 1; i >= 0; i--) if (matches(a[i], q)) a.splice(i, 1); return { deletedCount: before - a.length }; },
    find(q) { return cursor(a.filter((d) => matches(d, q))); },
  };
};
_setDB({ collection });

const admin = { _id: new ObjectId(), name: "Admin", email: "adm@x.dev", role: "admin", credits: 500, raised_credits: 0 };
const creator = { _id: new ObjectId(), name: "Creator", email: "cre@x.dev", role: "creator", credits: 20, raised_credits: 500 };
const supporter = { _id: new ObjectId(), name: "Sup", email: "sup@x.dev", role: "supporter", credits: 100, raised_credits: 0 };
const pending1 = { _id: new ObjectId(), campaign_title: "Pending One", creator_email: creator.email, creator_name: creator.name, status: "pending", amount_raised: 0, funding_goal: 100, deadline: new Date(Date.now() + 86400000) };
const pending2 = { _id: new ObjectId(), campaign_title: "Pending Two", creator_email: creator.email, creator_name: creator.name, status: "pending", amount_raised: 0, funding_goal: 100, deadline: new Date(Date.now() + 86400000) };
const liveCampaign = { _id: new ObjectId(), campaign_title: "Live One", creator_email: creator.email, creator_name: creator.name, status: "approved", amount_raised: 0, funding_goal: 100, deadline: new Date(Date.now() + 86400000) };
const pendingWithdrawal = { _id: new ObjectId(), creator_email: creator.email, creator_name: creator.name, withdrawal_credit: 240, withdrawal_amount: 12, payment_system: "Stripe", account_number: "acc", withdraw_date: new Date(), status: "pending" };
const report = { _id: new ObjectId(), campaign_id: String(liveCampaign._id), campaign_title: liveCampaign.campaign_title, reporter_email: supporter.email, reporter_name: supporter.name, reason: "Misleading", status: "open", createdAt: new Date() };

store.set("users", [admin, creator, supporter]);
store.set("campaigns", [pending1, pending2, liveCampaign]);
store.set("withdrawals", [pendingWithdrawal]);
store.set("reports", [report]);
store.set("payments", []);
store.set("contributions", []);
store.set("notifications", []);

const adminToken = issueToken(admin);
const creatorToken = issueToken(creator);
const supporterToken = issueToken(supporter);

const req = (port, method, path, body, token) =>
  new Promise((r) => {
    const data = body ? JSON.stringify(body) : null;
    const rq = http.request(
      { port, path, method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => { const buf = Buffer.concat(chunks).toString(); let parsed = null; try { parsed = JSON.parse(buf); } catch {} r({ status: res.statusCode, body: parsed }); });
      }
    );
    if (data) rq.write(data);
    rq.end();
  });

const s = app.listen(0, async () => {
  const port = s.address().port;
  let pass = true;
  const check = (name, cond) => { console.log((cond ? "PASS " : "FAIL ") + name); if (!cond) pass = false; };
  const users = () => store.get("users");
  const camps = () => store.get("campaigns");
  const notifs = () => store.get("notifications");

  // Supporter purchase (simulated)
  const create = await req(port, "POST", "/api/payments/create", { credits: 300 }, supporterToken);
  check("purchase create simulated", create.status === 200 && create.body.simulated === true);
  const complete = await req(port, "POST", "/api/payments/complete", { credits: 300 }, supporterToken);
  check("purchase complete ok", complete.status === 200 && complete.body.ok);
  check("supporter credits 100->400", users().find((u) => u.email === supporter.email).credits === 400);
  const payHist = await req(port, "GET", "/api/supporter/payments", null, supporterToken);
  check("supporter payment history has 1", payHist.body.payments.length === 1 && payHist.body.payments[0].credits_purchased === 300);

  // Creator withdrawable
  const wd0 = await req(port, "GET", "/api/creator/withdrawable", null, creatorToken);
  check("withdrawable 500 & can", wd0.body.withdrawable_credit === 500 && wd0.body.canWithdraw === true && wd0.body.withdrawable_amount === 25);

  // Withdrawal validations
  const wmin = await req(port, "POST", "/api/withdrawals", { withdrawal_credit: 100, payment_system: "Stripe", account_number: "a" }, creatorToken);
  check("withdraw below min rejected", wmin.status === 400);
  const wover = await req(port, "POST", "/api/withdrawals", { withdrawal_credit: 9999, payment_system: "Stripe", account_number: "a" }, creatorToken);
  check("withdraw over balance rejected", wover.status === 400);
  const wok = await req(port, "POST", "/api/withdrawals", { withdrawal_credit: 240, payment_system: "Bkash", account_number: "01712" }, creatorToken);
  check("withdraw 240 pending", wok.status === 201 && wok.body.withdrawal.status === "pending" && wok.body.withdrawal.withdrawal_amount === 12);
  const creatorHist = await req(port, "GET", "/api/creator/withdrawals", null, creatorToken);
  check("creator history has 2", creatorHist.body.withdrawals.length === 2);

  // Admin stats
  const stats = await req(port, "GET", "/api/admin/stats", null, adminToken);
  check("admin stats", stats.body.stats.supporters === 1 && stats.body.stats.creators === 1 && stats.body.stats.paymentsProcessed === 1);

  // Admin users role + remove
  const roleRes = await req(port, "PATCH", `/api/admin/users/${supporter._id}/role`, { role: "creator" }, adminToken);
  check("admin role change", roleRes.status === 200 && users().find((u) => u.email === supporter.email).role === "creator");
  const delUser = await req(port, "DELETE", `/api/admin/users/${supporter._id}`, null, adminToken);
  check("admin remove user", delUser.status === 200 && !users().some((u) => u.email === supporter.email));

  // Admin campaigns approve/reject
  const ap1 = await req(port, "PATCH", `/api/admin/campaigns/${pending1._id}/approve`, null, adminToken);
  check("admin approve campaign", ap1.status === 200 && camps().find((c) => String(c._id) === String(pending1._id)).status === "approved");
  check("creator notified approval", notifs().some((n) => n.toEmail === creator.email && /approved/.test(n.message)));
  const rj2 = await req(port, "PATCH", `/api/admin/campaigns/${pending2._id}/reject`, null, adminToken);
  check("admin reject campaign", rj2.status === 200 && camps().find((c) => String(c._id) === String(pending2._id)).status === "rejected");

  // Admin withdrawal approval deducts raised + notify
  const wApprove = await req(port, "PATCH", `/api/admin/withdrawals/${pendingWithdrawal._id}/approve`, null, adminToken);
  check("admin approve withdrawal", wApprove.status === 200);
  check("creator raised 500->260", users().find((u) => u.email === creator.email).raised_credits === 260);
  check("creator notified withdrawal", notifs().some((n) => n.toEmail === creator.email && /withdrawal/.test(n.message)));

  // Admin reports suspend + delete
  const susp = await req(port, "PATCH", `/api/admin/reports/${report._id}/suspend`, null, adminToken);
  check("report suspend -> campaign suspended", susp.status === 200 && camps().find((c) => String(c._id) === String(liveCampaign._id)).status === "suspended");
  const repDel = await req(port, "DELETE", `/api/admin/reports/${report._id}`, null, adminToken);
  check("report delete removes campaign", repDel.status === 200 && !camps().some((c) => String(c._id) === String(liveCampaign._id)));

  s.close();
  console.log(pass ? "PHASE5 TEST PASSED" : "PHASE5 TEST FAILED");
  process.exit(pass ? 0 : 1);
});