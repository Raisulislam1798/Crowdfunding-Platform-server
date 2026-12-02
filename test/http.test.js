/* Phase 2 HTTP-level test: real Express routes with mock DB injected. */
const http = require("http");
const crypto = require("crypto");
const { _setDB, app } = require("../index");

function matches(d, q) {
  return Object.entries(q || {}).every(([k, v]) => d[k] === v);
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
      const _id = crypto.randomUUID();
      a.push({ ...d, _id });
      return { insertedId: _id };
    },
    async countDocuments(q) {
      return q ? a.filter((d) => matches(d, q)).length : a.length;
    },
    async updateOne(q, u) {
      const d = a.find((x) => matches(x, q));
      if (d) Object.assign(d, (u && u.$set) || {});
      return { matchedCount: d ? 1 : 0 };
    },
  };
};
_setDB({ collection });

const req = (port, method, path, body, token) =>
  new Promise((r) => {
    const data = body ? JSON.stringify(body) : null;
    const rq = http.request(
      {
        port,
        path,
        method,
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: "Bearer " + token } : {}),
        },
      },
      (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => r({ status: res.statusCode, body: d ? JSON.parse(d) : null }));
      }
    );
    if (data) rq.write(data);
    rq.end();
  });

const s = app.listen(0, async () => {
  const port = s.address().port;
  const reg = await req(port, "POST", "/api/auth/register", {
    name: "HTTP Supporter",
    email: "http@test.dev",
    password: "Supporter@123",
    role: "supporter",
  });
  console.log("register", reg.status, "credits=", reg.body.user && reg.body.user.credits);
  const token = reg.body.token;

  const login = await req(port, "POST", "/api/auth/login", {
    email: "http@test.dev",
    password: "Supporter@123",
  });
  console.log("login", login.status, "token=", !!login.body.token);

  const bad = await req(port, "POST", "/api/auth/login", {
    email: "http@test.dev",
    password: "nope",
  });
  console.log("badlogin", bad.status);

  const me = await req(port, "GET", "/api/auth/me", null, token);
  console.log("me", me.status, me.body.user && me.body.user.email);

  const noauth = await req(port, "GET", "/api/auth/me");
  console.log("me-noauth", noauth.status);

  s.close();
  process.exit(0);
});