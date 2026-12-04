# Clinic360

Clinic360 is a role-based clinic management system. It covers patient registration and queue triage, OPD consultation, lab and imaging orders, pharmacy (prescription dispensing and walk-in sales), inpatient wards, appointments, billing and cashiering, accounting reports, HR and payroll, store inventory, and a tamper-evident audit log.

## Stack

- **Frontend:** React 19, Vite 8, Tailwind CSS 4, Recharts, lucide-react
- **Backend:** Express 4 in TypeScript (run with `tsx`), server-sent events for realtime updates
- **Database:** embedded SQLite (better-sqlite3) by default, or MySQL 8
- **Auth:** JWT in an HttpOnly cookie, bcrypt password hashes, role-based permissions, hash-chained audit log

## Getting started

Requires Node.js 22.12 or newer.

```bash
npm install
cp .env.example .env   # optional; defaults work for local development
npm run dev
```

Open http://localhost:3000. The Express server serves both the API (`/api`) and the Vite dev frontend on the same port.

On first run the server creates `clinic360.db` (SQLite) in the project root and seeds it. The database file is git-ignored; delete it to start over from a fresh seed.

### Demo accounts

Outside production (`NODE_ENV` not set to `production`, or `SEED_DEMO=true`), the seed creates one user per role, all with the password `Clinic360!`:

| Role | Email |
|---|---|
| Doctor | `doc@clinic360.local`, `doc2@clinic360.local` |
| Receptionist | `rec@clinic360.local` |
| Nurse | `nur@clinic360.local` |
| Cashier | `csh@clinic360.local` |
| Lab | `lab@clinic360.local` |
| Pharmacist | `pha@clinic360.local` |
| Accountant | `acc@clinic360.local` |
| Manager | `mgr@clinic360.local` |
| Admin | `adm@clinic360.local` |
| Auditor | `aud@clinic360.local` |

In production only a single admin (`BOOTSTRAP_ADMIN_EMAIL`, default `admin@clinic360.local`) is created, with a random password. Set `AUTH_CODE_DELIVERY=console` and use "Forgot password" to get a reset token in the server log.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Start the server with the Vite dev middleware on port 3000 |
| `npm run build` | Build the frontend into `dist/` |
| `npm start` | Run the server; with `NODE_ENV=production` it serves `dist/` |
| `npm run lint` | Type-check with `tsc --noEmit` |
| `npm test` | Run the API tests (real server, throwaway SQLite DB; see `tests/README.md`) |
| `npm run clean` | Remove build output |

Production run:

```bash
npm run build
NODE_ENV=production JWT_SECRET=<a long random secret> AUTH_CODE_DELIVERY=console npm start
```

## Configuration

Set these in `.env` (see `.env.example`):

| Variable | Purpose |
|---|---|
| `PORT` | HTTP port (default `3000`) |
| `JWT_SECRET` | Secret for signing session tokens. If unset (or left at the placeholder), one is generated and stored in the database. Set it explicitly in production. |
| `DB_CLIENT` | `auto` (MySQL if configured and reachable, else SQLite), `mysql`, or `sqlite` |
| `SQLITE_PATH` | Path to the SQLite file (default `./clinic360.db`) |
| `MYSQL_URL` or `MYSQL_HOST` / `MYSQL_PORT` / `MYSQL_USER` / `MYSQL_PASSWORD` / `MYSQL_DATABASE` / `MYSQL_SSL` | MySQL connection |
| `APP_URL`, `CORS_ORIGIN` | Extra allowed origins (comma-separated for `CORS_ORIGIN`) |
| `SEED_DEMO` | `true` to seed demo users even in production |
| `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_NAME` | First admin account in production |
| `AUTH_CODE_DELIVERY` | `console` writes 2FA codes and password-reset tokens to the server log. In local development they are shown on the login screen instead. In production without a channel, 2FA logins and resets are refused. |

## Project layout

```
server.ts                Express entry point
server/
  db.ts                  Schema, migrations, seed data, SQLite/MySQL adapter
  schema.mysql.sql       MySQL schema
  auth.ts                Sessions, permissions, audit chain
  routes.ts              Main API routes
  pharmacyRoutes.ts      Pharmacy API routes
  realtime.ts            Server-sent events
src/
  App.tsx, main.tsx      React entry
  components/            Views, per-role dashboards, admin and pharmacy panels
  lib/                   API client, auth context, realtime hook
  config/                Sidebar navigation per role
docs/                    Specs, gap analysis and review notes
```

## Docs

- [Modules and access specification](docs/modules-and-access-spec.md)
- [Role and workflow designs](docs/role-and-workflow-designs.md)
- [Pharmacy module specification](docs/pharmacy-module-spec.md)
- [Gap analysis (2026-11-23)](docs/gap-analysis-2026-11-23.md)
- [System audit prompt](docs/system-audit-master-prompt.md)
- [Security review summary](docs/security-review-summary.md)
