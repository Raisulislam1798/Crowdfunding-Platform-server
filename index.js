/* =============================================================================
 * FundPulse — Single-File Express Server (JavaScript only)
 * -----------------------------------------------------------------------------
 * Sections:
 *   1. Environment & Dependencies
 *   2. Express App & Global Middleware
 *   3. MongoDB Atlas Connection (native MongoClient — NO Mongoose)
 *   4. Seed Data (idempotent seedInitialData)
 *   5. Health / Diagnostics Routes
 *   6. Server Bootstrap
 * ========================================================================== */

/* ----------------------------- 1. Environment ------------------------------ */
require("dotenv").config();

const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const { MongoClient, ObjectId } = require("mongodb");
// better-auth is ESM-only; load it via dynamic import() (see setupBetterAuth).
const Stripe = require("stripe");

const PORT = process.env.PORT || 5000;
const MONGODB_URI = process.env.MONGODB_URI || "";
const DB_NAME = process.env.DB_NAME || "fundpulse";
const JWT_SECRET =
  process.env.JWT_SECRET ||
  process.env.BETTER_AUTH_SECRET ||
  "dev-insecure-secret-change-me";
const CLIENT_URL = process.env.CLIENT_URL || "http://localhost:3000";
// Public origin of THIS API server (used to build exact OAuth redirect URIs).
const SERVER_URL =
  process.env.SERVER_URL || "https://crowdfunding-platform-server-jade.vercel.app";

// Allowed CORS origins (comma-separated env values supported). Includes the
// deployed Vercel client, local dev, and any CLIENT_URI/CLIENT_URL override.
const ALLOWED_ORIGINS = [
  ...new Set(
    [
      CLIENT_URL,
      process.env.CLIENT_URI,
      "http://localhost:3000",
      "https://crowdfunding-platform-client-rho.vercel.app",
    ]
      .filter(Boolean)
      .map((o) => o.trim())
  ),
];

/* ------------------------- 2. Express App & Middleware --------------------- */
const app = express();
// Honor X-Forwarded-* from Vercel so generated URLs use https and the real host.
app.set("trust proxy", 1);

app.use(
  cors({
    origin(origin, callback) {
      // Allow same-origin/no-origin requests and any allowlisted origin.
      if (!origin || ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
      return callback(null, false);
    },
    credentials: true,
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    optionsSuccessStatus: 204,
  })
);

// Explicit preflight handling for any route.
app.options("*", cors());
app.use(express.json({ limit: "2mb" }));

// Root status/health route so hitting the API root confirms it is live.
app.get("/", (req, res) => {
  res.json({ ok: true, service: "FundPulse API", status: "running" });
});

// Ensure the DB is connected before handling any request (serverless cold starts).
app.use(async (req, res, next) => {
  try {
    if (!db) await connectDB();
    next();
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* --------------------- 3. MongoDB Atlas Connection ------------------------- */
let mongoClient = null;
let db = null;

async function connectDB(uri = MONGODB_URI, dbName = DB_NAME) {
  if (!uri) {
    throw new Error(
      "MONGODB_URI is missing. Set it in server/.env (see .env.example)."
    );
  }
  // Reuse a cached client across hot reloads / serverless invocations so we
  // don't leak connections or hang in a cloud environment.
  if (!global.__fundpulseMongoClient) {
    global.__fundpulseMongoClient = new MongoClient(uri, {
      maxPoolSize: 5,
      serverSelectionTimeoutMS: 10000,
    });
  }
  mongoClient = global.__fundpulseMongoClient;
  if (db) return db;
  await mongoClient.connect();
  db = mongoClient.db(dbName);
  console.log(`[db] connected to database "${dbName}"`);
  return db;
}

function getDB() {
  if (!db) throw new Error("Database not connected. Call connectDB() first.");
  return db;
}

/* ---------------------- Balance safety (clamp at 0) ------------------------ */
// Read-modify-write so a balance can never go below zero (works on any driver).
async function adjustCredits(database, email, delta) {
  const u = await database.collection("users").findOne({ email });
  if (!u) return 0;
  const next = Math.max(0, (u.credits || 0) + delta);
  await database
    .collection("users")
    .updateOne({ email }, { $set: { credits: next } });
  return next;
}

async function adjustRaised(database, email, delta) {
  const u = await database.collection("users").findOne({ email });
  if (!u) return 0;
  const next = Math.max(0, (u.raised_credits || 0) + delta);
  await database
    .collection("users")
    .updateOne({ email }, { $set: { raised_credits: next } });
  return next;
}

// One-time normalization of any negative balances to 0.
async function normalizeBalances(database) {
  const r1 = await database
    .collection("users")
    .updateMany({ credits: { $lt: 0 } }, { $set: { credits: 0 } });
  const r2 = await database
    .collection("users")
    .updateMany({ raised_credits: { $lt: 0 } }, { $set: { raised_credits: 0 } });
  const n = (r1.modifiedCount || 0) + (r2.modifiedCount || 0);
  if (n) console.log(`[normalize] clamped ${n} negative balance field(s) to 0`);
  return n;
}

/* --------------------------- 4. Seed Data ---------------------------------- */
const DAY = 24 * 60 * 60 * 1000;
const future = (days) => new Date(Date.now() + days * DAY);
const past = (days) => new Date(Date.now() - days * DAY);

async function seedInitialData(database = getDB()) {
  const usersCount = await database.collection("users").countDocuments();
  if (usersCount > 0) {
    console.log("[seed] users collection already populated — skipping seed");
    return { seeded: false, reason: "users collection not empty" };
  }

  const hash = (plain) => bcrypt.hashSync(plain, 10);

  /* ---- users ---- */
  const users = [
    {
      name: "Amina Rahman",
      email: "admin@fundpulse.app",
      passwordHash: hash("Admin@123456"),
      photo_url:
        "/avatar.svg",
      role: "admin",
      credits: 500,
      raised_credits: 0,
      createdAt: past(120),
    },
    {
      name: "Tanvir Ahmed",
      email: "tanvir.creator@fundpulse.app",
      passwordHash: hash("Creator@123456"),
      photo_url: "/avatar.svg",
      role: "creator",
      credits: 20,
      raised_credits: 640,
      createdAt: past(110),
    },
    {
      name: "Nusrat Jahan",
      email: "nusrat.creator@fundpulse.app",
      passwordHash: hash("Creator@123456"),
      photo_url: "/avatar.svg",
      role: "creator",
      credits: 20,
      raised_credits: 480,
      createdAt: past(105),
    },
    {
      name: "Rafiul Islam",
      email: "rafiul.creator@fundpulse.app",
      passwordHash: hash("Creator@123456"),
      photo_url: "/avatar.svg",
      role: "creator",
      credits: 20,
      raised_credits: 310,
      createdAt: past(100),
    },
    {
      name: "Sadia Chowdhury",
      email: "sadia.supporter@fundpulse.app",
      passwordHash: hash("Supporter@123456"),
      photo_url: "/avatar.svg",
      role: "supporter",
      credits: 450,
      raised_credits: 0,
      createdAt: past(95),
    },
    {
      name: "Mehedi Hasan",
      email: "mehedi.supporter@fundpulse.app",
      passwordHash: hash("Supporter@123456"),
      photo_url: "/avatar.svg",
      role: "supporter",
      credits: 320,
      raised_credits: 0,
      createdAt: past(90),
    },
    {
      name: "Farhana Yasmin",
      email: "farhana.supporter@fundpulse.app",
      passwordHash: hash("Supporter@123456"),
      photo_url: "/avatar.svg",
      role: "supporter",
      credits: 180,
      raised_credits: 0,
      createdAt: past(85),
    },
  ];

  /* ---- campaigns ---- */
  const campaigns = [
    {
      campaign_title: "Solar Microgrid for Coastal Primary Schools",
      campaign_story:
        "Coastal primary schools in Satkhira lose power for days after every cyclone season, forcing children to study by kerosene lamps. This project installs a 12-panel solar microgrid with battery storage across four schools, keeping classrooms lit, fans running, and a shared charging point for the wider village. Funds cover panels, inverters, installation, and a two-year maintenance training program for local technicians.",
      category: "Clean Technology",
      funding_goal: 1200,
      minimum_Contribution: 25,
      amount_raised: 890,
      deadline: future(38),
      reward_info:
        "Backers receive a digital impact report with panel-by-panel energy output, plus a printed thank-you note from the students of each partner school.",
      campaign_image_url: "/campaign.svg",
      creator_name: "Tanvir Ahmed",
      creator_email: "tanvir.creator@fundpulse.app",
      status: "approved",
      createdAt: past(60),
    },
    {
      campaign_title: "Open-Source Bangla Braille Learning Kit",
      campaign_story:
        "There are fewer than a dozen certified Bangla Braille instructors in the country. We are building an open-source, 3D-printable Braille learning kit with tactile Bangla letter tiles and an audio companion, so any school can run a low-cost literacy program. Every kit is released under a Creative Commons license and includes teacher training videos in Bangla.",
      category: "Education & Literacy",
      funding_goal: 900,
      minimum_Contribution: 20,
      amount_raised: 740,
      deadline: future(45),
      reward_info:
        "Supporters get early access to the full open-source kit files and a Bengali-language teacher guide, plus a community shout-out in the release notes.",
      campaign_image_url: "/campaign.svg",
      creator_name: "Nusrat Jahan",
      creator_email: "nusrat.creator@fundpulse.app",
      status: "approved",
      createdAt: past(55),
    },
    {
      campaign_title: "Clean Drinking Water Filtration Units for Flood Zones",
      campaign_story:
        "Recurring floods in Kurigram leave tube wells contaminated for months. We are deploying 25 community-scale gravity filtration units that remove arsenic and bacteria without electricity. Each unit serves roughly 80 families and is maintained by a trained local water committee.",
      category: "Community Health",
      funding_goal: 1500,
      minimum_Contribution: 30,
      amount_raised: 680,
      deadline: future(30),
      reward_info:
        "Backers receive quarterly water-quality test results from each site and a photo map of every installed unit with the committee that maintains it.",
      campaign_image_url: "/campaign.svg",
      creator_name: "Rafiul Islam",
      creator_email: "rafiul.creator@fundpulse.app",
      status: "approved",
      createdAt: past(50),
    },
    {
      campaign_title: "Urban Rooftop Hydroponics Training Hub",
      campaign_story:
        "Dhaka's rooftops sit empty while vegetables travel hundreds of kilometres to reach markets. We are converting a 2,000 sq ft rooftop in Mirpur into a hydroponics training hub where urban youth learn soil-free farming and start micro-enterprises. The hub runs a six-week certification and a shared seedling nursery.",
      category: "Local Agriculture",
      funding_goal: 800,
      minimum_Contribution: 15,
      amount_raised: 520,
      deadline: future(52),
      reward_info:
        "Supporters receive a starter hydroponics guide, a bag of rooftop-grown salad greens at the launch event, and an invitation to the graduation showcase.",
      campaign_image_url: "/campaign.svg",
      creator_name: "Tanvir Ahmed",
      creator_email: "tanvir.creator@fundpulse.app",
      status: "approved",
      createdAt: past(48),
    },
    {
      campaign_title: "Mobile Maternal Health Clinic Van",
      campaign_story:
        "In rural Sylhet, expectant mothers travel over an hour to reach a clinic, and many skip antenatal checkups entirely. This project outfits a van with an ultrasound, a lab bench, and a private examination area, staffed by a midwife and a nurse, rotating through six villages on a fixed weekly schedule.",
      category: "Community Health",
      funding_goal: 2000,
      minimum_Contribution: 50,
      amount_raised: 460,
      deadline: future(60),
      reward_info:
        "Backers receive the van's weekly route map, anonymised antenatal visit statistics, and a personal note from the midwife team at the six-month mark.",
      campaign_image_url: "/campaign.svg",
      creator_name: "Nusrat Jahan",
      creator_email: "nusrat.creator@fundpulse.app",
      status: "approved",
      createdAt: past(40),
    },
    {
      campaign_title: "Indie Documentary: Craftspeople of Sonargaon",
      campaign_story:
        "Sonargaon's master weavers and brass casters are the last of their generation, and none of their techniques have been filmed in high resolution. This independent documentary records 12 artisans across a full production cycle, capturing the craft, the economics, and the apprenticeships at risk of disappearing.",
      category: "Creative Arts",
      funding_goal: 700,
      minimum_Contribution: 20,
      amount_raised: 390,
      deadline: future(25),
      reward_info:
        "Supporters are credited in the film, receive a digital copy on release, and get an invite to the Dhaka premiere screening.",
      campaign_image_url: "/campaign.svg",
      creator_name: "Rafiul Islam",
      creator_email: "rafiul.creator@fundpulse.app",
      status: "approved",
      createdAt: past(35),
    },
    {
      campaign_title: "Smart Cold-Storage Box for Small Vegetable Farmers",
      campaign_story:
        "Smallholder vegetable farmers lose up to 40% of their harvest because they cannot keep produce cool before it reaches market. We are piloting a solar-powered smart cold-storage box that holds 50kg at 4°C, with a mobile app that alerts farmers when the temperature drifts. This first batch of 15 units will be tested with farmer cooperatives in Bogura.",
      category: "Local Agriculture",
      funding_goal: 1100,
      minimum_Contribution: 25,
      amount_raised: 0,
      deadline: future(70),
      reward_info:
        "Early backers receive the pilot test data, a temperature-monitoring dashboard walkthrough, and first access to the open hardware design files.",
      campaign_image_url: "/campaign.svg",
      creator_name: "Tanvir Ahmed",
      creator_email: "tanvir.creator@fundpulse.app",
      status: "pending",
      createdAt: past(5),
    },
  ];

  /* ---- contributions (6 approved, 3 pending, 1 rejected) ---- */
  const contributions = [
    {
      campaign_id: null,
      campaign_title: "Solar Microgrid for Coastal Primary Schools",
      Contribution_amount: 120,
      Supporter_email: "sadia.supporter@fundpulse.app",
      Supporter_name: "Sadia Chowdhury",
      creator_name: "Tanvir Ahmed",
      creator_email: "tanvir.creator@fundpulse.app",
      message:
        "My mother taught at a coastal primary school for 18 years. Lighting these classrooms is deeply personal for me.",
      current_date: past(20),
      status: "approved",
    },
    {
      campaign_id: null,
      campaign_title: "Open-Source Bangla Braille Learning Kit",
      Contribution_amount: 80,
      Supporter_email: "mehedi.supporter@fundpulse.app",
      Supporter_name: "Mehedi Hasan",
      creator_name: "Nusrat Jahan",
      creator_email: "nusrat.creator@fundpulse.app",
      message:
        "Open-source education resources are exactly the kind of work that should be amplified. Keep going.",
      current_date: past(18),
      status: "approved",
    },
    {
      campaign_id: null,
      campaign_title: "Clean Drinking Water Filtration Units for Flood Zones",
      Contribution_amount: 150,
      Supporter_email: "farhana.supporter@fundpulse.app",
      Supporter_name: "Farhana Yasmin",
      creator_name: "Rafiul Islam",
      creator_email: "rafiul.creator@fundpulse.app",
      message:
        "Clean water should never depend on the season. Proud to back community-owned infrastructure.",
      current_date: past(15),
      status: "approved",
    },
    {
      campaign_id: null,
      campaign_title: "Urban Rooftop Hydroponics Training Hub",
      Contribution_amount: 60,
      Supporter_email: "sadia.supporter@fundpulse.app",
      Supporter_name: "Sadia Chowdhury",
      creator_name: "Tanvir Ahmed",
      creator_email: "tanvir.creator@fundpulse.app",
      message:
        "Training urban youth to grow food locally is a practical, scalable idea. Count me in.",
      current_date: past(12),
      status: "approved",
    },
    {
      campaign_id: null,
      campaign_title: "Mobile Maternal Health Clinic Van",
      Contribution_amount: 200,
      Supporter_email: "mehedi.supporter@fundpulse.app",
      Supporter_name: "Mehedi Hasan",
      creator_name: "Nusrat Jahan",
      creator_email: "nusrat.creator@fundpulse.app",
      message:
        "Antenatal care that actually reaches people is the whole point. Wishing the team safe travels.",
      current_date: past(10),
      status: "approved",
    },
    {
      campaign_id: null,
      campaign_title: "Indie Documentary: Craftspeople of Sonargaon",
      Contribution_amount: 40,
      Supporter_email: "farhana.supporter@fundpulse.app",
      Supporter_name: "Farhana Yasmin",
      creator_name: "Rafiul Islam",
      creator_email: "rafiul.creator@fundpulse.app",
      message:
        "These crafts deserve to be documented properly. I will be first in line for the premiere.",
      current_date: past(8),
      status: "approved",
    },
    {
      campaign_id: null,
      campaign_title: "Solar Microgrid for Coastal Primary Schools",
      Contribution_amount: 90,
      Supporter_email: "farhana.supporter@fundpulse.app",
      Supporter_name: "Farhana Yasmin",
      creator_name: "Tanvir Ahmed",
      creator_email: "tanvir.creator@fundpulse.app",
      message:
        "Adding a little more for the battery storage — the maintenance training is what makes this last.",
      current_date: past(2),
      status: "pending",
    },
    {
      campaign_id: null,
      campaign_title: "Open-Source Bangla Braille Learning Kit",
      Contribution_amount: 50,
      Supporter_email: "sadia.supporter@fundpulse.app",
      Supporter_name: "Sadia Chowdhury",
      creator_name: "Nusrat Jahan",
      creator_email: "nusrat.creator@fundpulse.app",
      message:
        "Happy to support the teacher training videos. Accessible education is a right, not a privilege.",
      current_date: past(1),
      status: "pending",
    },
    {
      campaign_id: null,
      campaign_title: "Mobile Maternal Health Clinic Van",
      Contribution_amount: 75,
      Supporter_email: "mehedi.supporter@fundpulse.app",
      Supporter_name: "Mehedi Hasan",
      creator_name: "Nusrat Jahan",
      creator_email: "nusrat.creator@fundpulse.app",
      message:
        "A second contribution for the lab bench. Please keep the route map public so we can follow impact.",
      current_date: past(1),
      status: "pending",
    },
    {
      campaign_id: null,
      campaign_title: "Indie Documentary: Craftspeople of Sonargaon",
      Contribution_amount: 30,
      Supporter_email: "farhana.supporter@fundpulse.app",
      Supporter_name: "Farhana Yasmin",
      creator_name: "Rafiul Islam",
      creator_email: "rafiul.creator@fundpulse.app",
      message:
        "Withdrawing this pledge for now — I need to rework my monthly giving budget. All the best with the film.",
      current_date: past(6),
      status: "rejected",
    },
  ];

  /* ---- withdrawals (1 approved, 1 pending) ---- */
  const withdrawals = [
    {
      creator_email: "tanvir.creator@fundpulse.app",
      creator_name: "Tanvir Ahmed",
      withdrawal_credit: 300,
      withdrawal_amount: 15,
      payment_system: "Stripe",
      account_number: "acct_tanvir_stripe_0001",
      withdraw_date: past(25),
      status: "approved",
    },
    {
      creator_email: "nusrat.creator@fundpulse.app",
      creator_name: "Nusrat Jahan",
      withdrawal_credit: 240,
      withdrawal_amount: 12,
      payment_system: "Stripe",
      account_number: "acct_nusrat_stripe_0002",
      withdraw_date: past(1),
      status: "pending",
    },
  ];

  /* ---- payments (4 supporter credit purchases) ---- */
  const payments = [
    {
      user_email: "sadia.supporter@fundpulse.app",
      user_name: "Sadia Chowdhury",
      credits_purchased: 300,
      amount_usd: 25,
      transaction_id: "pi_seed_sadia_300",
      payment_method: "Stripe",
      createdAt: past(40),
    },
    {
      user_email: "mehedi.supporter@fundpulse.app",
      user_name: "Mehedi Hasan",
      credits_purchased: 800,
      amount_usd: 60,
      transaction_id: "pi_seed_mehedi_800",
      payment_method: "Stripe",
      createdAt: past(33),
    },
    {
      user_email: "farhana.supporter@fundpulse.app",
      user_name: "Farhana Yasmin",
      credits_purchased: 100,
      amount_usd: 10,
      transaction_id: "pi_seed_farhana_100",
      payment_method: "Stripe",
      createdAt: past(26),
    },
    {
      user_email: "sadia.supporter@fundpulse.app",
      user_name: "Sadia Chowdhury",
      credits_purchased: 100,
      amount_usd: 10,
      transaction_id: "pi_seed_sadia_100",
      payment_method: "Stripe",
      createdAt: past(14),
    },
  ];

  /* ---- notifications (4) ---- */
  const notifications = [
    {
      message:
        "Your contribution of 120 credits to Solar Microgrid for Coastal Primary Schools was approved by Tanvir Ahmed.",
      toEmail: "sadia.supporter@fundpulse.app",
      actionRoute: "/supporter/dashboard",
      time: past(19),
      read: true,
    },
    {
      message:
        "Your contribution of 60 credits to Urban Rooftop Hydroponics Training Hub was approved by Tanvir Ahmed.",
      toEmail: "sadia.supporter@fundpulse.app",
      actionRoute: "/supporter/contributions",
      time: past(11),
      read: false,
    },
    {
      message:
        "Sadia Chowdhury submitted a new contribution of 50 credits to Open-Source Bangla Braille Learning Kit.",
      toEmail: "tanvir.creator@fundpulse.app",
      actionRoute: "/creator/dashboard",
      time: past(1),
      read: false,
    },
    {
      message:
        "Farhana Yasmin submitted a new contribution of 90 credits to Solar Microgrid for Coastal Primary Schools.",
      toEmail: "tanvir.creator@fundpulse.app",
      actionRoute: "/creator/dashboard",
      time: past(2),
      read: false,
    },
  ];

  /* ---- insert in dependency order ---- */
  const userDocs = await database.collection("users").insertMany(users);

  const campaignDocs = campaigns.map((c, i) => ({
    ...c,
    _id: `seed_campaign_${i + 1}`,
  }));
  await database.collection("campaigns").insertMany(campaignDocs);

  const contributionDocs = contributions.map((c, i) => ({
    ...c,
    campaign_id: campaignDocs[i % campaignDocs.length]._id,
  }));
  await database.collection("contributions").insertMany(contributionDocs);

  await database.collection("withdrawals").insertMany(withdrawals);
  await database.collection("payments").insertMany(payments);
  await database.collection("notifications").insertMany(notifications);

  console.log(
    `[seed] inserted ${users.length} users, ${campaigns.length} campaigns, ` +
      `${contributions.length} contributions, ${withdrawals.length} withdrawals, ` +
      `${payments.length} payments, ${notifications.length} notifications`
  );

  return {
    seeded: true,
    users: userDocs.insertedCount,
    campaigns: campaignDocs.length,
    contributions: contributionDocs.length,
    withdrawals: withdrawals.length,
    payments: payments.length,
    notifications: notifications.length,
  };
}

/* ------------------- 4.5 Auth Services (JWT + Better Auth) ------------------ */
const INITIAL_CREDITS = { supporter: 20, creator: 50 };

// Single source of truth for role normalization + starting credits.
function normalizeRole(raw) {
  return String(raw ?? "").trim().toLowerCase();
}
function creditsForRole(raw) {
  return INITIAL_CREDITS[normalizeRole(raw)] ?? 0;
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STRONG_PW = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;

const hashPassword = (plain) => bcrypt.hashSync(plain, 10);
const verifyPassword = (plain, hash) => bcrypt.compareSync(plain, hash || "");

function issueToken(user) {
  return jwt.sign(
    {
      id: String(user._id),
      email: user.email,
      role: user.role,
      name: user.name,
    },
    JWT_SECRET,
    { expiresIn: "7d" }
  );
}

function publicUser(u) {
  return {
    _id: String(u._id),
    name: u.name,
    email: u.email,
    photo_url: u.photo_url || "",
    role: u.role,
    credits: Math.max(0, u.credits ?? 0),
    raised_credits: Math.max(0, u.raised_credits ?? 0),
    createdAt: u.createdAt,
  };
}

function validateRegister({ name, email, password, role }) {
  if (!name || name.trim().length < 2)
    return "Name must be at least 2 characters.";
  if (!EMAIL_RE.test(email || "")) return "A valid email is required.";
  if (!STRONG_PW.test(password || ""))
    return "Password must be 8+ characters with upper, lower, number and symbol.";
  if (!["supporter", "creator"].includes(normalizeRole(role)))
    return "Role must be either supporter or creator.";
  return null;
}

async function registerUser(database, payload) {
  const role = normalizeRole(payload.role);
  const invalid = validateRegister({ ...payload, role });
  if (invalid) throw new Error(invalid);
  const email = payload.email.trim().toLowerCase();
  const existing = await database.collection("users").findOne({ email });
  if (existing) throw new Error("An account with this email already exists.");

  const doc = {
    name: payload.name.trim(),
    email,
    passwordHash: hashPassword(payload.password),
    photo_url: payload.photo_url || "",
    role,
    // Exact role-based starting credits, granted ONCE on creation.
    credits: creditsForRole(role),
    raised_credits: 0,
    createdAt: new Date(),
  };
  const res = await database.collection("users").insertOne(doc);
  const user = { ...doc, _id: res.insertedId };
  return { token: issueToken(user), user: publicUser(user) };
}

async function loginUser(database, payload) {
  const email = (payload.email || "").trim().toLowerCase();
  const user = await database.collection("users").findOne({ email });
  if (!user || !verifyPassword(payload.password || "", user.passwordHash)) {
    throw new Error("Invalid email or password.");
  }
  return { token: issueToken(user), user: publicUser(user) };
}

// Google OAuth sync: find-or-create the user, then issue our own JWT.
async function googleSyncUser(database, payload) {
  const email = (payload.email || "").trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw new Error("A valid Google email is required.");

  let user = await database.collection("users").findOne({ email });
  if (!user) {
    const doc = {
      name: payload.name || email.split("@")[0],
      email,
      passwordHash: hashPassword(crypto.randomBytes(24).toString("hex")),
      photo_url: payload.photo_url || "",
      role: "supporter", // default role for Google sign-ups
      credits: creditsForRole("supporter"),
      raised_credits: 0,
      provider: "google",
      googleId: payload.googleId || null,
      createdAt: new Date(),
    };
    const res = await database.collection("users").insertOne(doc);
    user = { ...doc, _id: res.insertedId };
  } else {
    await database
      .collection("users")
      .updateOne(
        { email },
        { $set: { name: payload.name || user.name, photo_url: payload.photo_url || user.photo_url } }
      );
    user = { ...user, name: payload.name || user.name };
  }
  return { token: issueToken(user), user: publicUser(user) };
}

/* ----------------------- JWT & Role Middleware ----------------------------- */
function verifyJWT(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token)
    return res.status(401).json({ ok: false, error: "Authentication required." });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    return next();
  } catch {
    return res.status(401).json({ ok: false, error: "Invalid or expired token." });
  }
}

// Role guard validated against the MongoDB users collection.
function roleGuard(role) {
  return async (req, res, next) => {
    try {
      const database = getDB();
      const user = await database
        .collection("users")
        .findOne({ email: req.user.email });
      if (!user)
        return res.status(401).json({ ok: false, error: "User not found." });
      if (user.role !== role)
        return res
          .status(403)
          .json({ ok: false, error: "Forbidden: insufficient role." });
      req.dbUser = user;
      return next();
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  };
}

const withRole = (role) => (req, res, next) =>
  verifyJWT(req, res, () => roleGuard(role)(req, res, next));

const verifySupporter = withRole("supporter");
const verifyCreator = withRole("creator");
const verifyAdmin = withRole("admin");

/* --------------------------- Auth API Routes ------------------------------- */
app.post("/api/auth/register", async (req, res) => {
  try {
    const result = await registerUser(getDB(), req.body || {});
    res.status(201).json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const result = await loginUser(getDB(), req.body || {});
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(401).json({ ok: false, error: err.message });
  }
});

app.post("/api/auth/google", async (req, res) => {
  try {
    const result = await googleSyncUser(getDB(), req.body || {});
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

/* ------------------ Google OAuth 2.0 (redirect / callback) ------------------ */
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
const GOOGLE_REDIRECT_URI =
  process.env.GOOGLE_REDIRECT_URI || `${SERVER_URL}/api/auth/google/callback`;

// Resolve the exact callback for this request. If a localhost URI is configured
// but the request is HTTPS (Vercel), derive it from the real host so Google
// never sees http://localhost.
function resolveRedirectUri(req) {
  const base = `${req.protocol}://${req.get("host")}`;
  if (/localhost|127\.0\.0\.1/i.test(GOOGLE_REDIRECT_URI) && base.startsWith("https://")) {
    return `${base}/api/auth/google/callback`;
  }
  return GOOGLE_REDIRECT_URI;
}

app.get("/api/auth/google/start", (req, res) => {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    // Not configured: bounce the user back to the login page with a clear,
    // human-readable message instead of a raw 503 JSON page.
    const target = new URL("/login", CLIENT_URL);
    target.searchParams.set(
      "error",
      "Google sign-in is not configured yet. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to server/.env (see server/.env.example)."
    );
    return res.redirect(target.toString());
  }
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: resolveRedirectUri(req),
    response_type: "code",
    scope: "openid email profile",
    access_type: "online",
    prompt: "select_account",
  });
  res.redirect("https://accounts.google.com/o/oauth2/v2/auth?" + params.toString());
});

app.get("/api/auth/google/callback", async (req, res) => {
  try {
    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET)
      throw new Error(
        "Google sign-in is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in server/.env."
      );
    const redirectUri = resolveRedirectUri(req);
    const code = req.query.code;
    if (!code) throw new Error("Missing authorization code from Google.");

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: String(code),
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    });
    const tok = await tokenRes.json();
    if (!tok.access_token)
      throw new Error(tok.error_description || tok.error || "Google token exchange failed.");

    const infoRes = await fetch(
      "https://openidconnect.googleapis.com/v1/userinfo",
      { headers: { Authorization: `Bearer ${tok.access_token}` } }
    );
    const info = await infoRes.json();
    if (!info.email) throw new Error("Google did not return an email address.");

    // Find-or-create the user (credits granted once) and issue our own JWT.
    const result = await googleSyncUser(getDB(), {
      email: info.email,
      name: info.name,
      photo_url: info.picture,
      googleId: info.sub,
    });

    const target = new URL("/", CLIENT_URL);
    target.searchParams.set("token", result.token);
    target.searchParams.set("role", result.user.role);
    res.redirect(target.toString());
  } catch (err) {
    const target = new URL("/login", CLIENT_URL);
    target.searchParams.set("error", err.message || "Google sign-in failed.");
    res.redirect(target.toString());
  }
});

app.get("/api/auth/me", verifyJWT, async (req, res) => {
  try {
    const user = await getDB()
      .collection("users")
      .findOne({ email: req.user.email });
    if (!user)
      return res.status(404).json({ ok: false, error: "User not found." });
    res.json({ ok: true, user: publicUser(user) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* --------------------- Better Auth (Google OAuth) mount -------------------- */
let authInstance = null;
async function setupBetterAuth(database) {
  try {
    // Dynamic import keeps CommonJS happy while loading the ESM-only package.
    const [{ betterAuth }, { mongodbAdapter }, { toNodeHandler }] = await Promise.all([
      import("better-auth"),
      import("better-auth/adapters/mongodb"),
      import("better-auth/node"),
    ]);
    authInstance = betterAuth({
      database: mongodbAdapter(database),
      secret: process.env.BETTER_AUTH_SECRET || JWT_SECRET,
      baseURL: process.env.BETTER_AUTH_URL || SERVER_URL,
      basePath: "/api/auth/better",
      emailAndPassword: { enabled: true },
      socialProviders: {
        google: {
          clientId: process.env.GOOGLE_CLIENT_ID || "",
          clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
        },
      },
    });
    app.all("/api/auth/better/*", toNodeHandler(authInstance));
    console.log("[auth] Better Auth mounted at /api/auth/better/*");
  } catch (err) {
    console.warn("[auth] Better Auth not mounted:", err.message);
  }
}

/* ------------------- 4.6 Image Storage (MongoDB) --------------------------- */
// Images are stored directly in MongoDB (no external image hosting).
// POST /api/images  body: { filename, contentType, data(base64) } -> { url }
app.post("/api/images", async (req, res) => {
  try {
    const { filename, contentType, data } = req.body || {};
    if (!data || typeof data !== "string")
      return res.status(400).json({ ok: false, error: "Image data is required." });
    const base64 = data.replace(/^data:[^;]+;base64,/, "");
    const doc = {
      filename: filename || "upload",
      contentType: contentType || "image/jpeg",
      data: base64,
      createdAt: new Date(),
    };
    const result = await getDB().collection("images").insertOne(doc);
    res.status(201).json({
      ok: true,
      id: String(result.insertedId),
      url: `/api/images/${result.insertedId}`,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/images/:id", async (req, res) => {
  try {
    let _id;
    try {
      _id = new ObjectId(req.params.id);
    } catch {
      return res.status(400).json({ ok: false, error: "Invalid image id." });
    }
    const doc = await getDB().collection("images").findOne({ _id });
    if (!doc) return res.status(404).json({ ok: false, error: "Image not found." });
    const buffer = Buffer.from(doc.data, "base64");
    res.set("Content-Type", doc.contentType || "application/octet-stream");
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* --------------------- 4.7 Public Campaign & Stats API --------------------- */
app.get("/api/campaigns", async (req, res) => {
  try {
    const now = new Date();
    const query = { status: "approved", deadline: { $gt: now } };
    let cursor = getDB().collection("campaigns").find(query);
    if (req.query.sort === "raised")
      cursor = cursor.sort({ amount_raised: -1 });
    else cursor = cursor.sort({ createdAt: -1 });
    if (req.query.limit) cursor = cursor.limit(parseInt(req.query.limit, 10) || 0);
    const campaigns = await cursor.toArray();
    res.json({ ok: true, campaigns });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/campaigns/top", async (req, res) => {
  try {
    const now = new Date();
    const campaigns = await getDB()
      .collection("campaigns")
      .find({ status: "approved", deadline: { $gt: now } })
      .sort({ amount_raised: -1 })
      .limit(6)
      .toArray();
    res.json({ ok: true, campaigns });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/stats", async (req, res) => {
  try {
    const database = getDB();
    const campaigns = await database
      .collection("campaigns")
      .find({ status: "approved" })
      .toArray();
    const totalCreditsFunded = campaigns.reduce(
      (sum, c) => sum + (c.amount_raised || 0),
      0
    );
    const creators = await database
      .collection("users")
      .countDocuments({ role: "creator" });
    const supporters = await database
      .collection("users")
      .countDocuments({ role: "supporter" });
    const payments = await database.collection("payments").countDocuments();
    res.json({
      ok: true,
      stats: {
        totalCreditsFunded,
        projectsLaunched: campaigns.length,
        verifiedCreators: creators,
        supporters,
        paymentsProcessed: payments,
      },
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ------------- 4.8 Campaign & Contribution Lifecycle API ------------------- */
async function notify(database, { message, toEmail, actionRoute }) {
  await database.collection("notifications").insertOne({
    message,
    toEmail,
    actionRoute,
    time: new Date(),
    read: false,
  });
}

function toObjectId(id) {
  try {
    return new ObjectId(id);
  } catch {
    return null;
  }
}

async function getCampaign(database, id) {
  const oid = toObjectId(id);
  if (oid) {
    const byOid = await database.collection("campaigns").findOne({ _id: oid });
    if (byOid) return byOid;
  }
  return database.collection("campaigns").findOne({ _id: id });
}

/* ---- Creator: add campaign (status pending) ---- */
app.post("/api/campaigns", verifyCreator, async (req, res) => {
  try {
    const b = req.body || {};
    const funding_goal = Number(b.funding_goal);
    const minimum_Contribution = Number(b.minimum_Contribution);
    if (!b.campaign_title || !b.campaign_story)
      return res.status(400).json({ ok: false, error: "Title and story are required." });
    if (!(funding_goal > 0))
      return res.status(400).json({ ok: false, error: "Funding goal must be positive." });
    if (!(minimum_Contribution > 0))
      return res.status(400).json({ ok: false, error: "Minimum contribution must be positive." });

    const doc = {
      campaign_title: b.campaign_title,
      campaign_story: b.campaign_story,
      category: b.category || "Community Health",
      funding_goal,
      minimum_Contribution,
      amount_raised: 0,
      deadline: b.deadline ? new Date(b.deadline) : new Date(Date.now() + 30 * 86400000),
      reward_info: b.reward_info || "",
      campaign_image_url: b.campaign_image_url || "",
      creator_name: req.dbUser.name,
      creator_email: req.dbUser.email,
      status: "pending",
      createdAt: new Date(),
    };
    const result = await getDB().collection("campaigns").insertOne(doc);
    res.status(201).json({ ok: true, campaign: { ...doc, _id: result.insertedId } });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Creator: my campaigns (deadline desc) ---- */
app.get("/api/creator/campaigns", verifyCreator, async (req, res) => {
  try {
    const campaigns = await getDB()
      .collection("campaigns")
      .find({ creator_email: req.dbUser.email })
      .sort({ deadline: -1 })
      .toArray();
    res.json({ ok: true, campaigns });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Creator: update campaign (title/story/reward_info) ---- */
app.patch("/api/campaigns/:id", verifyCreator, async (req, res) => {
  try {
    const campaign = await getCampaign(getDB(), req.params.id);
    if (!campaign) return res.status(404).json({ ok: false, error: "Campaign not found." });
    if (campaign.creator_email !== req.dbUser.email)
      return res.status(403).json({ ok: false, error: "Forbidden." });
    const b = req.body || {};
    const set = {};
    if (b.campaign_title !== undefined) set.campaign_title = b.campaign_title;
    if (b.campaign_story !== undefined) set.campaign_story = b.campaign_story;
    if (b.reward_info !== undefined) set.reward_info = b.reward_info;
    await getDB()
      .collection("campaigns")
      .updateOne({ _id: campaign._id }, { $set: set });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Creator: delete campaign + refund supporters ---- */
app.delete("/api/campaigns/:id", verifyCreator, async (req, res) => {
  try {
    const database = getDB();
    const campaign = await getCampaign(database, req.params.id);
    if (!campaign) return res.status(404).json({ ok: false, error: "Campaign not found." });
    if (campaign.creator_email !== req.dbUser.email)
      return res.status(403).json({ ok: false, error: "Forbidden." });

    const contributions = await database
      .collection("contributions")
      .find({ campaign_id: String(campaign._id) })
      .toArray();

    let refundedApproved = 0;
    for (const c of contributions) {
      if (c.status === "approved" || c.status === "pending") {
        await adjustCredits(database, c.Supporter_email, c.Contribution_amount);
        if (c.status === "approved") refundedApproved += c.Contribution_amount;
      }
    }

    if (refundedApproved > 0) {
      await adjustRaised(database, campaign.creator_email, -refundedApproved);
    }

    await database
      .collection("contributions")
      .deleteMany({ campaign_id: String(campaign._id) });
    await database.collection("campaigns").deleteOne({ _id: campaign._id });

    res.json({ ok: true, refunded: contributions.length });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Creator: pending contributions to review ---- */
app.get("/api/creator/pending-contributions", verifyCreator, async (req, res) => {
  try {
    const contributions = await getDB()
      .collection("contributions")
      .find({ creator_email: req.dbUser.email, status: "pending" })
      .sort({ current_date: -1 })
      .toArray();
    res.json({ ok: true, contributions });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Creator: approve contribution ---- */
app.patch("/api/contributions/:id/approve", verifyCreator, async (req, res) => {
  try {
    const database = getDB();
    const oid = toObjectId(req.params.id);
    const contribution = await database
      .collection("contributions")
      .findOne(oid ? { _id: oid } : { _id: req.params.id });
    if (!contribution)
      return res.status(404).json({ ok: false, error: "Contribution not found." });
    if (contribution.creator_email !== req.dbUser.email)
      return res.status(403).json({ ok: false, error: "Forbidden." });
    if (contribution.status !== "pending")
      return res.status(400).json({ ok: false, error: "Contribution is not pending." });

    await database
      .collection("contributions")
      .updateOne({ _id: contribution._id }, { $set: { status: "approved" } });

    const campaign = await getCampaign(database, contribution.campaign_id);
    if (campaign) {
      await database
        .collection("campaigns")
        .updateOne(
          { _id: campaign._id },
          { $inc: { amount_raised: contribution.Contribution_amount } }
        );
    }
    // Approved contributions increase the creator's spendable balance (and record raised).
    await adjustCredits(database, contribution.creator_email, contribution.Contribution_amount);
    await adjustRaised(database, contribution.creator_email, contribution.Contribution_amount);

    // Return the creator's fresh balances so the client can sync the topbar
    // credit badge instantly (no reload), always clamped at 0.
    const updatedCreator = await database
      .collection("users")
      .findOne(
        { email: contribution.creator_email },
        { projection: { credits: 1, raised_credits: 1 } }
      );
    const credits = Math.max(0, updatedCreator?.credits || 0);
    const raisedCredits = Math.max(0, updatedCreator?.raised_credits || 0);

    await notify(database, {
      message: `Your contribution of ${contribution.Contribution_amount} credits to ${contribution.campaign_title} was approved by ${req.dbUser.name}.`,
      toEmail: contribution.Supporter_email,
      actionRoute: "/supporter/dashboard",
    });

    res.json({ ok: true, credits, raised_credits: raisedCredits });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Creator: reject contribution (refund supporter) ---- */
app.patch("/api/contributions/:id/reject", verifyCreator, async (req, res) => {
  try {
    const database = getDB();
    const oid = toObjectId(req.params.id);
    const contribution = await database
      .collection("contributions")
      .findOne(oid ? { _id: oid } : { _id: req.params.id });
    if (!contribution)
      return res.status(404).json({ ok: false, error: "Contribution not found." });
    if (contribution.creator_email !== req.dbUser.email)
      return res.status(403).json({ ok: false, error: "Forbidden." });
    if (contribution.status !== "pending")
      return res.status(400).json({ ok: false, error: "Contribution is not pending." });

    await database
      .collection("contributions")
      .updateOne({ _id: contribution._id }, { $set: { status: "rejected" } });

    // Refund the reserved credits back to the supporter.
    await adjustCredits(database, contribution.Supporter_email, contribution.Contribution_amount);

    await notify(database, {
      message: `Your contribution of ${contribution.Contribution_amount} credits to ${contribution.campaign_title} was rejected by ${req.dbUser.name}. The credits were refunded to your account.`,
      toEmail: contribution.Supporter_email,
      actionRoute: "/supporter/contributions",
    });

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Public: campaign details ---- */
app.get("/api/campaigns/:id", async (req, res) => {
  try {
    const campaign = await getCampaign(getDB(), req.params.id);
    if (!campaign) return res.status(404).json({ ok: false, error: "Campaign not found." });
    res.json({ ok: true, campaign });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Supporter: create contribution (pending) ---- */
app.post("/api/contributions", verifySupporter, async (req, res) => {
  try {
    const database = getDB();
    const b = req.body || {};
    const amount = Number(b.Contribution_amount);
    const campaign = await getCampaign(database, b.campaign_id);
    if (!campaign)
      return res.status(404).json({ ok: false, error: "Campaign not found." });
    if (campaign.status !== "approved" || new Date(campaign.deadline) <= new Date())
      return res.status(400).json({ ok: false, error: "Campaign is not active." });
    if (!(amount >= campaign.minimum_Contribution))
      return res
        .status(400)
        .json({ ok: false, error: `Minimum contribution is ${campaign.minimum_Contribution} credits.` });

    const supporter = await database
      .collection("users")
      .findOne({ email: req.dbUser.email });
    if (amount > supporter.credits)
      return res.status(400).json({ ok: false, error: "Insufficient credits." });

    // Reserve (deduct) credits now; refunded if the creator rejects.
    const remaining = await adjustCredits(database, supporter.email, -amount);

    const doc = {
      campaign_id: String(campaign._id),
      campaign_title: campaign.campaign_title,
      Contribution_amount: amount,
      Supporter_email: supporter.email,
      Supporter_name: supporter.name,
      creator_name: campaign.creator_name,
      creator_email: campaign.creator_email,
      message: b.message || "",
      current_date: new Date(),
      status: "pending",
    };
    const result = await database.collection("contributions").insertOne(doc);

    await notify(database, {
      message: `${supporter.name} submitted a new contribution of ${amount} credits to ${campaign.campaign_title}.`,
      toEmail: campaign.creator_email,
      actionRoute: "/creator/dashboard",
    });

    res.status(201).json({
      ok: true,
      credits: remaining,
      contribution: { ...doc, _id: result.insertedId },
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Supporter: my contributions (paginated) ---- */
app.get("/api/supporter/contributions", verifySupporter, async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(50, Math.max(1, parseInt(req.query.pageSize, 10) || 10));
    const query = { Supporter_email: req.dbUser.email };
    const total = await getDB().collection("contributions").countDocuments(query);
    const contributions = await getDB()
      .collection("contributions")
      .find(query)
      .sort({ current_date: -1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .toArray();
    res.json({ ok: true, contributions, total, page, pageSize });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Supporter: dashboard stats + approved table ---- */
app.get("/api/supporter/dashboard", verifySupporter, async (req, res) => {
  try {
    const database = getDB();
    const email = req.dbUser.email;
    const all = await database
      .collection("contributions")
      .find({ Supporter_email: email })
      .toArray();
    const approved = all.filter((c) => c.status === "approved");
    const stats = {
      totalContributions: all.length,
      pendingContributions: all.filter((c) => c.status === "pending").length,
      totalContributedCredits: approved.reduce(
        (s, c) => s + c.Contribution_amount,
        0
      ),
    };
    res.json({ ok: true, stats, approved });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Supporter: report a campaign ---- */
app.post("/api/reports", verifySupporter, async (req, res) => {
  try {
    const database = getDB();
    const b = req.body || {};
    const campaign = await getCampaign(database, b.campaign_id);
    if (!campaign)
      return res.status(404).json({ ok: false, error: "Campaign not found." });
    if (!b.reason)
      return res.status(400).json({ ok: false, error: "A reason is required." });
    const result = await database.collection("reports").insertOne({
      campaign_id: String(campaign._id),
      campaign_title: campaign.campaign_title,
      reporter_email: req.dbUser.email,
      reporter_name: req.dbUser.name,
      reason: b.reason,
      status: "open",
      createdAt: new Date(),
    });
    res.status(201).json({ ok: true, id: result.insertedId });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ------------- 4.9 Payments, Withdrawals & Admin API ----------------------- */
const CREDIT_PACKAGES = { 100: 10, 300: 25, 800: 60, 1500: 110 };
const WITHDRAW_MIN_CREDITS = 200;
const CREDITS_PER_USD = 20; // 20 credits = $1 (creator withdrawal)

/* ---- Supporter: create credit purchase (Stripe or simulated) ---- */
app.post("/api/payments/create", verifySupporter, async (req, res) => {
  try {
    const credits = Number(req.body?.credits);
    const amount = CREDIT_PACKAGES[credits];
    if (!amount)
      return res.status(400).json({ ok: false, error: "Invalid credit package." });

    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) {
      // No Stripe key: clean simulated completion handled by /complete.
      return res.json({ ok: true, simulated: true, credits, amount });
    }
    const stripe = new Stripe(key);
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [
        {
          price_data: {
            currency: "usd",
            product_data: { name: `${credits} FundPulse credits` },
            unit_amount: amount * 100,
          },
          quantity: 1,
        },
      ],
      success_url: `${CLIENT_URL}/supporter/payment-history?success=1`,
      cancel_url: `${CLIENT_URL}/supporter/purchase-credit`,
    });
    res.json({ ok: true, simulated: false, url: session.url, sessionId: session.id, credits, amount });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Supporter: complete purchase (adds credits + records payment) ---- */
app.post("/api/payments/complete", verifySupporter, async (req, res) => {
  try {
    const database = getDB();
    const credits = Number(req.body?.credits);
    const amount = CREDIT_PACKAGES[credits];
    if (!amount)
      return res.status(400).json({ ok: false, error: "Invalid credit package." });

    const transaction_id = req.body?.transaction_id || `sim_${crypto.randomUUID()}`;
    await adjustCredits(database, req.dbUser.email, credits);
    await database.collection("payments").insertOne({
      user_email: req.dbUser.email,
      user_name: req.dbUser.name,
      credits_purchased: credits,
      amount_usd: amount,
      transaction_id,
      payment_method: req.body?.payment_method || "Stripe",
      createdAt: new Date(),
    });
    res.json({ ok: true, credits, amount, transaction_id });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Supporter: payment history ---- */
app.get("/api/supporter/payments", verifySupporter, async (req, res) => {
  try {
    const payments = await getDB()
      .collection("payments")
      .find({ user_email: req.dbUser.email })
      .sort({ createdAt: -1 })
      .toArray();
    res.json({ ok: true, payments });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Creator: withdrawable summary ---- */
app.get("/api/creator/withdrawable", verifyCreator, async (req, res) => {
  try {
    const creator = await getDB()
      .collection("users")
      .findOne({ email: req.dbUser.email });
    const credits = Math.max(0, creator?.credits || 0);
    res.json({
      ok: true,
      withdrawable_credit: credits,
      withdrawable_amount: credits / CREDITS_PER_USD,
      canWithdraw: credits >= WITHDRAW_MIN_CREDITS,
      minimum: WITHDRAW_MIN_CREDITS,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Creator: create withdrawal request (pending) ---- */
app.post("/api/withdrawals", verifyCreator, async (req, res) => {
  try {
    const database = getDB();
    const b = req.body || {};
    const credits = Number(b.withdrawal_credit);
    const creator = await database
      .collection("users")
      .findOne({ email: req.dbUser.email });
    if (credits < WITHDRAW_MIN_CREDITS)
      return res
        .status(400)
        .json({ ok: false, error: `Minimum withdrawal is ${WITHDRAW_MIN_CREDITS} credits.` });
    if (credits > (creator.credits || 0))
      return res.status(400).json({ ok: false, error: "Insufficient credits." });
    if (!b.payment_system)
      return res.status(400).json({ ok: false, error: "Payment system is required." });
    if (!b.account_number)
      return res.status(400).json({ ok: false, error: "Account number is required." });

    const doc = {
      creator_email: creator.email,
      creator_name: creator.name,
      withdrawal_credit: credits,
      withdrawal_amount: credits / CREDITS_PER_USD,
      payment_system: b.payment_system,
      account_number: b.account_number,
      withdraw_date: new Date(),
      status: "pending",
    };
    const result = await database.collection("withdrawals").insertOne(doc);
    res.status(201).json({ ok: true, withdrawal: { ...doc, _id: result.insertedId } });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Creator: withdrawal / payment history ---- */
app.get("/api/creator/withdrawals", verifyCreator, async (req, res) => {
  try {
    const withdrawals = await getDB()
      .collection("withdrawals")
      .find({ creator_email: req.dbUser.email })
      .sort({ withdraw_date: -1 })
      .toArray();
    res.json({ ok: true, withdrawals });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ======================= ADMIN ======================= */
/* ---- Admin: dashboard stats ---- */
app.get("/api/admin/stats", verifyAdmin, async (req, res) => {
  try {
    const database = getDB();
    const users = await database.collection("users").find({}).toArray();
    const supporters = users.filter((u) => u.role === "supporter").length;
    const creators = users.filter((u) => u.role === "creator").length;
    const totalCredits = users.reduce((s, u) => s + (u.credits || 0), 0);
    const paymentsProcessed = await database.collection("payments").countDocuments();
    res.json({
      ok: true,
      stats: { supporters, creators, totalCredits, paymentsProcessed },
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Admin: manage users ---- */
app.get("/api/admin/users", verifyAdmin, async (req, res) => {
  try {
    const users = await getDB()
      .collection("users")
      .find({})
      .sort({ createdAt: -1 })
      .toArray();
    res.json({ ok: true, users: users.map(publicUser) });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.patch("/api/admin/users/:id/role", verifyAdmin, async (req, res) => {
  try {
    const role = req.body?.role;
    if (!["admin", "creator", "supporter"].includes(role))
      return res.status(400).json({ ok: false, error: "Invalid role." });
    const oid = toObjectId(req.params.id);
    const result = await getDB()
      .collection("users")
      .updateOne(oid ? { _id: oid } : { _id: req.params.id }, { $set: { role } });
    if (!result.matchedCount)
      return res.status(404).json({ ok: false, error: "User not found." });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete("/api/admin/users/:id", verifyAdmin, async (req, res) => {
  try {
    const oid = toObjectId(req.params.id);
    const result = await getDB()
      .collection("users")
      .deleteOne(oid ? { _id: oid } : { _id: req.params.id });
    if (!result.deletedCount)
      return res.status(404).json({ ok: false, error: "User not found." });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Admin: manage campaigns ---- */
app.get("/api/admin/campaigns", verifyAdmin, async (req, res) => {
  try {
    const campaigns = await getDB()
      .collection("campaigns")
      .find({})
      .sort({ createdAt: -1 })
      .toArray();
    res.json({ ok: true, campaigns });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.patch("/api/admin/campaigns/:id/approve", verifyAdmin, async (req, res) => {
  try {
    const database = getDB();
    const campaign = await getCampaign(database, req.params.id);
    if (!campaign) return res.status(404).json({ ok: false, error: "Campaign not found." });
    await database
      .collection("campaigns")
      .updateOne({ _id: campaign._id }, { $set: { status: "approved" } });
    await notify(database, {
      message: `Your campaign "${campaign.campaign_title}" was approved by an admin and is now live.`,
      toEmail: campaign.creator_email,
      actionRoute: "/creator/my-campaigns",
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.patch("/api/admin/campaigns/:id/reject", verifyAdmin, async (req, res) => {
  try {
    const database = getDB();
    const campaign = await getCampaign(database, req.params.id);
    if (!campaign) return res.status(404).json({ ok: false, error: "Campaign not found." });
    await database
      .collection("campaigns")
      .updateOne({ _id: campaign._id }, { $set: { status: "rejected" } });
    await notify(database, {
      message: `Your campaign "${campaign.campaign_title}" was rejected by an admin. Please review and resubmit.`,
      toEmail: campaign.creator_email,
      actionRoute: "/creator/my-campaigns",
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete("/api/admin/campaigns/:id", verifyAdmin, async (req, res) => {
  try {
    const database = getDB();
    const campaign = await getCampaign(database, req.params.id);
    if (!campaign) return res.status(404).json({ ok: false, error: "Campaign not found." });
    const contributions = await database
      .collection("contributions")
      .find({ campaign_id: String(campaign._id) })
      .toArray();
    let refundedApproved = 0;
    for (const c of contributions) {
      if (c.status === "approved" || c.status === "pending") {
        await database
          .collection("users")
          .updateOne({ email: c.Supporter_email }, { $inc: { credits: c.Contribution_amount } });
        if (c.status === "approved") refundedApproved += c.Contribution_amount;
      }
    }
    if (refundedApproved > 0)
      await adjustRaised(database, campaign.creator_email, -refundedApproved);
    await database.collection("contributions").deleteMany({ campaign_id: String(campaign._id) });
    await database.collection("campaigns").deleteOne({ _id: campaign._id });
    res.json({ ok: true, refunded: contributions.length });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Admin: withdrawal requests ---- */
app.get("/api/admin/withdrawals", verifyAdmin, async (req, res) => {
  try {
    const withdrawals = await getDB()
      .collection("withdrawals")
      .find({ status: "pending" })
      .sort({ withdraw_date: -1 })
      .toArray();
    res.json({ ok: true, withdrawals });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.patch("/api/admin/withdrawals/:id/approve", verifyAdmin, async (req, res) => {
  try {
    const database = getDB();
    const oid = toObjectId(req.params.id);
    const withdrawal = await database
      .collection("withdrawals")
      .findOne(oid ? { _id: oid } : { _id: req.params.id });
    if (!withdrawal)
      return res.status(404).json({ ok: false, error: "Withdrawal not found." });
    if (withdrawal.status !== "pending")
      return res.status(400).json({ ok: false, error: "Withdrawal is not pending." });

    await database
      .collection("withdrawals")
      .updateOne({ _id: withdrawal._id }, { $set: { status: "approved" } });
    // Deduct the withdrawn credits from the creator's balance (clamped at 0).
    await adjustCredits(database, withdrawal.creator_email, -withdrawal.withdrawal_credit);
    await notify(database, {
      message: `Your withdrawal of ${withdrawal.withdrawal_credit} credits (${withdrawal.withdrawal_amount} USD via ${withdrawal.payment_system}) was approved.`,
      toEmail: withdrawal.creator_email,
      actionRoute: "/creator/payment-history",
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---- Admin: reports ---- */
app.get("/api/admin/reports", verifyAdmin, async (req, res) => {
  try {
    const reports = await getDB()
      .collection("reports")
      .find({})
      .sort({ createdAt: -1 })
      .toArray();
    res.json({ ok: true, reports });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.patch("/api/admin/reports/:id/suspend", verifyAdmin, async (req, res) => {
  try {
    const database = getDB();
    const oid = toObjectId(req.params.id);
    const report = await database
      .collection("reports")
      .findOne(oid ? { _id: oid } : { _id: req.params.id });
    if (!report) return res.status(404).json({ ok: false, error: "Report not found." });
    await database
      .collection("campaigns")
      .updateOne({ _id: toObjectId(report.campaign_id) || report.campaign_id }, { $set: { status: "suspended" } });
    await database
      .collection("reports")
      .updateOne({ _id: report._id }, { $set: { status: "resolved" } });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete("/api/admin/reports/:id", verifyAdmin, async (req, res) => {
  try {
    const database = getDB();
    const oid = toObjectId(req.params.id);
    const report = await database
      .collection("reports")
      .findOne(oid ? { _id: oid } : { _id: req.params.id });
    if (!report) return res.status(404).json({ ok: false, error: "Report not found." });
    const campaign = await getCampaign(database, report.campaign_id);
    if (campaign) {
      const contributions = await database
        .collection("contributions")
        .find({ campaign_id: String(campaign._id) })
        .toArray();
      for (const c of contributions) {
        if (c.status === "approved" || c.status === "pending")
          await adjustCredits(database, c.Supporter_email, c.Contribution_amount);
      }
      await database.collection("contributions").deleteMany({ campaign_id: String(campaign._id) });
      await database.collection("campaigns").deleteOne({ _id: campaign._id });
    }
    await database.collection("reports").deleteOne({ _id: report._id });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

/* ---------------------- 5. Health / Diagnostics Routes --------------------- */
app.get("/api/notifications", verifyJWT, async (req, res) => {
  try {
    const notifications = await getDB()
      .collection("notifications")
      .find({ toEmail: req.user.email })
      .sort({ time: -1 })
      .toArray();
    res.json({ ok: true, notifications });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    service: "fundpulse-server",
    db: db ? DB_NAME : "disconnected",
    time: new Date().toISOString(),
  });
});

app.get("/api/seed-status", async (req, res) => {
  try {
    const database = getDB();
    const counts = {};
    for (const name of [
      "users",
      "campaigns",
      "contributions",
      "withdrawals",
      "payments",
      "notifications",
      "reports",
      "images",
    ]) {
      counts[name] = await database.collection(name).countDocuments();
    }
    res.json({ ok: true, counts });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 404 fallback for unknown API routes
app.use("/api", (req, res) => {
  res.status(404).json({ ok: false, error: "Route not found" });
});

/* --------------------- 5.1 Legacy Image URL Migration ---------------------- */
// Replaces any legacy external image URLs (imgbb) in an existing database with
// local, MongoDB-app-served placeholders so no broken images ever render.
async function migrateLegacyImages(database) {
  const legacyRe = "i\\.ibb\\.co|imgbb\\.com";
  let changed = 0;
  const users = await database
    .collection("users")
    .find({ photo_url: { $regex: legacyRe } })
    .toArray();
  for (const u of users) {
    await database
      .collection("users")
      .updateOne({ _id: u._id }, { $set: { photo_url: "/avatar.svg" } });
    changed++;
  }
  const campaigns = await database
    .collection("campaigns")
    .find({ campaign_image_url: { $regex: legacyRe } })
    .toArray();
  for (const c of campaigns) {
    await database
      .collection("campaigns")
      .updateOne({ _id: c._id }, { $set: { campaign_image_url: "/campaign.svg" } });
    changed++;
  }
  if (changed) console.log(`[migrate] replaced ${changed} legacy image URL(s)`);
  return changed;
}

/* ------------------------- 6. Server Bootstrap ----------------------------- */
async function startServer() {
  await connectDB();
  await seedInitialData();
  await migrateLegacyImages(db);
  await normalizeBalances(db);
  await setupBetterAuth(db);
  app.listen(PORT, () => {
    console.log(`[server] FundPulse API listening on http://localhost:${PORT}`);
  });
}

// Test hook: inject a database (used by test/seed + test/auth without a live Atlas).
function _setDB(database) {
  db = database;
}

// Export the Express app as the serverless handler, with helpers attached for tests.
module.exports = Object.assign(app, {
  app,
  connectDB,
  seedInitialData,
  startServer,
  getDB,
  _setDB,
  // auth services & middleware (exported for testing)
  registerUser,
  loginUser,
  googleSyncUser,
  issueToken,
  verifyJWT,
  roleGuard,
  verifySupporter,
  verifyCreator,
  verifyAdmin,
  INITIAL_CREDITS,
  migrateLegacyImages,
  adjustCredits,
  adjustRaised,
  normalizeBalances,
});
module.exports.default = app;

if (require.main === module) {
  startServer().catch((err) => {
    console.error("[server] failed to start:", err.message);
    process.exit(1);
  });
}