/* Phase 3 verification: MongoDB image storage + public campaign/stats endpoints. */
const http = require("http");
const assert = require("assert");
const { ObjectId } = require("mongodb");
const { _setDB, app } = require("../index");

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
  const api = {
    sort(s) {
      sortSpec = s;
      return api;
    },
    limit(n) {
      lim = n;
      return api;
    },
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
    async findOne(q) {
      return a.find((d) => matches(d, q)) || null;
    },
    async insertOne(d) {
      const _id = new ObjectId();
      a.push({ ...d, _id });
      return { insertedId: _id };
    },
    async countDocuments(q) {
      return q ? a.filter((d) => matches(d, q)).length : a.length;
    },
    find(q) {
      return cursor(a.filter((d) => matches(d, q)));
    },
  };
};
_setDB({ collection });

// seed minimal dataset
const now = new Date();
store.get("campaigns") ||
  store.set("campaigns", [
    { _id: "c1", campaign_title: "A", status: "approved", amount_raised: 100, funding_goal: 200, deadline: new Date(now.getTime() + 86400000) },
    { _id: "c2", campaign_title: "B", status: "approved", amount_raised: 300, funding_goal: 400, deadline: new Date(now.getTime() + 86400000) },
    { _id: "c3", campaign_title: "C", status: "pending", amount_raised: 0, funding_goal: 100, deadline: new Date(now.getTime() + 86400000) },
  ]);
store.set("users", [{ role: "creator" }, { role: "creator" }, { role: "supporter" }]);
store.set("payments", [{}, {}]);

const req = (port, method, path, body) =>
  new Promise((r) => {
    const data = body ? JSON.stringify(body) : null;
    const rq = http.request(
      { port, path, method, headers: { "Content-Type": "application/json" } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          let parsed = null;
          try {
            parsed = JSON.parse(buf.toString());
          } catch {}
          r({ status: res.statusCode, body: parsed, raw: buf, headers: res.headers });
        });
      }
    );
    if (data) rq.write(data);
    rq.end();
  });

const s = app.listen(0, async () => {
  const port = s.address().port;
  let pass = true;
  const check = (name, cond) => {
    console.log((cond ? "PASS " : "FAIL ") + name);
    if (!cond) pass = false;
  };

  // image upload + retrieval
  const img = await req(port, "POST", "/api/images", {
    filename: "a.png",
    contentType: "image/png",
    data: Buffer.from("hello-image").toString("base64"),
  });
  check("image POST 201", img.status === 201 && img.body.ok);
  const imgUrl = img.body.url;
  const getImg = await req(port, "GET", imgUrl);
  check(
    "image GET bytes+type",
    getImg.status === 200 &&
      getImg.headers["content-type"] === "image/png" &&
      getImg.raw.toString() === "hello-image"
  );

  // campaigns sorted + filtered
  const camps = await req(port, "GET", "/api/campaigns?sort=raised");
  check(
    "campaigns approved only + sorted desc",
    camps.body.campaigns.length === 2 &&
      camps.body.campaigns[0].amount_raised === 300
  );

  const top = await req(port, "GET", "/api/campaigns/top");
  check("top returns approved", top.body.campaigns.length === 2);

  const stats = await req(port, "GET", "/api/stats");
  check(
    "stats totals",
    stats.body.stats.totalCreditsFunded === 400 &&
      stats.body.stats.projectsLaunched === 2 &&
      stats.body.stats.verifiedCreators === 2 &&
      stats.body.stats.paymentsProcessed === 2
  );

  s.close();
  console.log(pass ? "PUBLIC TEST PASSED" : "PUBLIC TEST FAILED");
  process.exit(pass ? 0 : 1);
});