# FundPulse — Server

Single-file Express API (JavaScript only) backed by MongoDB Atlas via the native `mongodb` driver.

**Website Name:** FundPulse
**Live Site:** https://fundpulse.vercel.app _(update with your deployed URL)_
**Admin Login:** `admin@fundpulse.app` / `Admin@123456`

## Features

- Single `index.js` containing the entire API (no MVC folder split).
- Native MongoDB driver only (`MongoClient`) — no Mongoose.
- Better Auth (Google OAuth) + custom JWT issuance (`/api/auth/register`, `/login`, `/google`, `/me`).
- `verifyJWT` + `verifySupporter` / `verifyCreator` / `verifyAdmin` role middleware validated against MongoDB.
- Credit packages (100/$10, 300/$25, 800/$60, 1500/$110) with Stripe + simulated fallback.
- Withdrawals at 20 credits = $1, minimum 200 credits, admin approval deducts raised credits.
- Campaign & contribution lifecycle with approve/reject, refunds, and notifications.
- MongoDB-native image storage and retrieval (`/api/images`).
- Idempotent `seedInitialData()` with realistic demo data (zero Lorem ipsum).

## Stack

- Node.js + Express.js (single `index.js`)
- MongoDB Atlas (`mongodb`) — no Mongoose
- JWT (`jsonwebtoken`), `bcryptjs`, `cors`, `dotenv`, `stripe`, `better-auth`

## Scripts

- `npm start` — run server (auto-connects + seeds)
- `npm run dev` — run with watch
- `node test/seed.test.js` — verify seed data & idempotency (plus `auth`, `http`, `public`, `jwt`, `lifecycle`, `phase5` tests)

## Env

Copy `.env.example` to `.env` and fill values (`MONGODB_URI`, `DB_NAME`, `JWT_SECRET` or `BETTER_AUTH_SECRET`, optional `STRIPE_SECRET_KEY`).

## Demo Admin (seeded)

- Email: `admin@fundpulse.app`
- Password: `Admin@123456`