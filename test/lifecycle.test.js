/* Phase 4 verification: campaign + contribution lifecycle via real routes. */
const http = require("http");
const assert = require("assert");
const { ObjectId } = require("mongodb");
const { _setDB, app, issueToken } = require("../index");

function matches(d, q) {
  return Object.entries(q || {}).every(([k, v]) => {
    if (v && typeof v === "object" && v.$gt) return d[k] > v.$gt;
    if (d[k] instanceof ObjectId || v instanceof ObjectId)
      return String(d[k]) === String(v);
    return d[k] === v;
  });
}
function cursor(arr) {
  let sortSpec = null;
  let lim = null;
  let skipN = 0;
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
            const av = a[k] ?? 0;
            const bv = b[k] ?? 0;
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
    async insertOne(d) {
      const _id = d._id || new ObjectId();
      a.push({ ...d, _id });
      return { insertedId: _id, insertedCount: 1 };
    },
    async insertMany(docs) {
      docs.forEach((d) => a.push({ ...d, _id: d._id || new ObjectId() }));
      return { insertedCount: docs.length };
    },
    async countDocuments(q) { return q ? a.filter((d) => matches(d, q)).length : a.length; },
    async updateOne(q, u) {
      const d = a.find((x) => matches(x, q));
      if (!d) return { matchedCount: 0 };
      if (u.$set) Object.assign(d, u.$set);
      if (u.$inc) for (const [k, v] of Object.entries(u.$inc)) d[k] = (d[k] || 0) + v;
      return { matchedCount: 1 };
    },
    async deleteOne(q) {
      const i = a.findIndex((x) => matches(x, q));
      if (i >= 0) { a.splice(i, 1); return { deletedCount: 1 }; }
      return { deletedCount: 0 };
    },
    async deleteMany(q) {
      const before = a.length;
      for (let i = a.length - 1; i >= 0; i--) if (matches(a[i], q)) a.splice(i, 1);
      return { deletedCount: before - a.length };
    },
    find(q) { return cursor(a.filter((d) => matches(d, q))); },
  };
};
_setDB({ collection });

const creator = { _id: new ObjectId(), name: "Creator One", email: "cre@x.dev", role: "creator", credits: 20, raised_credits: 0 };
const supporter = { _id: new ObjectId(), name: "Supporter One", email: "sup@x.dev", role: "supporter", credits: 100, raised_credits: 0 };
const campaign = {
  _id: new ObjectId(),
  campaign_title: "Test Solar Campaign",
  campaign_story: "A real story.",
  category: "Clean Technology",
  funding_goal: 100,
  minimum_Contribution: 10,
  amount_raised: 0,
  deadline: new Date(Date.now() + 30 * 86400000),
  reward_info: "A reward",
  campaign_image_url: "",
  creator_name: creator.name,
  creator_email: creator.email,
  status: "approved",
  createdAt: new Date(),
};
store.set("users", [creator, supporter]);
store.set("campaigns", [campaign]);
store.set("contributions", []);
store.set("notifications", []);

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
        res.on("end", () => {
          const buf = Buffer.concat(chunks).toString();
          let parsed = null;
          try { parsed = JSON.parse(buf); } catch {}
          r({ status: res.statusCode, body: parsed });
        });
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
  const contribs = () => store.get("contributions");
  const notifs = () => store.get("notifications");

  // 1. supporter contributes -> pending + credits deducted
  const c1 = await req(port, "POST", "/api/contributions", { campaign_id: String(campaign._id), Contribution_amount: 30, message: "Nice" }, supporterToken);
  check("contribute 201 pending", c1.status === 201 && c1.body.contribution.status === "pending");
  check("supporter credits deducted 100->70", users().find((u) => u.email === supporter.email).credits === 70);
  check("creator notified", notifs().some((n) => n.toEmail === creator.email));

  // 2. approve -> raised + status approved + creator raised_credits + notify supporter
  const id1 = c1.body.contribution._id;
  const ap = await req(port, "PATCH", `/api/contributions/${id1}/approve`, null, creatorToken);
  check("approve ok", ap.status === 200 && ap.body.ok);
  check("contribution approved", contribs().find((c) => String(c._id) === String(id1)).status === "approved");
  check("campaign raised 0->30", camps().find((c) => String(c._id) === String(campaign._id)).amount_raised === 30);
  check("creator raised_credits 0->30", users().find((u) => u.email === creator.email).raised_credits === 30);
  check("supporter notified approval", notifs().some((n) => n.toEmail === supporter.email && /approved/.test(n.message)));

  // 3. second contribution rejected -> refund
  const c2 = await req(port, "POST", "/api/contributions", { campaign_id: String(campaign._id), Contribution_amount: 20 }, supporterToken);
  const id2 = c2.body.contribution._id;
  check("second contribute pending", c2.status === 201);
  check("credits 70->50 after reserve", users().find((u) => u.email === supporter.email).credits === 50);
  const rj = await req(port, "PATCH", `/api/contributions/${id2}/reject`, null, creatorToken);
  check("reject ok", rj.status === 200 && rj.body.ok);
  check("rejected status", contribs().find((c) => String(c._id) === String(id2)).status === "rejected");
  check("refund 50->70", users().find((u) => u.email === supporter.email).credits === 70);

  // 4. creator adds campaign -> pending
  const add = await req(port, "POST", "/api/campaigns", { campaign_title: "New One", campaign_story: "Story", funding_goal: 50, minimum_Contribution: 5, category: "Creative Arts" }, creatorToken);
  check("add campaign 201 pending", add.status === 201 && add.body.campaign.status === "pending");

  // 5. my campaigns sorted deadline desc
  const mine = await req(port, "GET", "/api/creator/campaigns", null, creatorToken);
  const deadlines = mine.body.campaigns.map((c) => new Date(c.deadline).getTime());
  const sortedDesc = deadlines.every((d, i) => i === 0 || deadlines[i - 1] >= d);
  check("my campaigns sorted desc", sortedDesc && mine.body.campaigns.length === 2);

  // 6. update campaign
  const upd = await req(port, "PATCH", `/api/campaigns/${campaign._id}`, { campaign_title: "Updated Title" }, creatorToken);
  check("update ok", upd.status === 200 && camps().find((c) => String(c._id) === String(campaign._id)).campaign_title === "Updated Title");

  // 7. delete campaign refunds approved(30)+pending? none pending now -> refund 30, delete contributions
  const del = await req(port, "DELETE", `/api/campaigns/${campaign._id}`, null, creatorToken);
  check("delete ok", del.status === 200 && del.body.ok);
  check("campaign removed", !camps().some((c) => String(c._id) === String(campaign._id)));
  check("contributions removed", contribs().length === 0);
  check("supporter refunded +30 (70->100)", users().find((u) => u.email === supporter.email).credits === 100);
  check("creator raised reduced 30->0", users().find((u) => u.email === creator.email).raised_credits === 0);

  s.close();
  console.log(pass ? "LIFECYCLE TEST PASSED" : "LIFECYCLE TEST FAILED");
  process.exit(pass ? 0 : 1);
});