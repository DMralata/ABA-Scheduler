# Netlify Production Env Vars — Paste-Ready Checklist

For each row: open Netlify → Site settings → Environment variables → Add variable. Set the same Key/Value as below. Copy the actual VALUE from your local `.env.local` (or where noted, regenerate / use the Production Zoom credentials).

---

## Database (Supabase)

| Key | Value source | Production notes |
|---|---|---|
| `DATABASE_URL` | Supabase → Project Settings → Database → **Connection pooling** → Transaction mode → **Connection string (Transaction)** | ⚠️ MUST use the POOLED URL on port `6543` (transaction mode), NOT the direct port `5432`. Serverless cold starts will exhaust direct connection limits. |
| `DIRECT_URL` | Supabase → Project Settings → Database → **Connection string** (direct, port 5432) | Used by Prisma migrations only. Already in `.env.local`. |
| `NEXT_PUBLIC_SUPABASE_URL` | Same as local `.env.local` | Public — safe to expose to client. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Same as local `.env.local` | Public — safe to expose to client. |
| `SUPABASE_SERVICE_ROLE_KEY` | Same as local `.env.local` | ⚠️ Server-side only. Never exposed to client. |

## Zoom — Chat App (User-Managed, ZOOM_BOT_*)

You currently have BOTH dev and Production credentials in `.env.local`. **Use the Production values for Netlify.**

| Key | Value to paste in Netlify |
|---|---|
| `ZOOM_BOT_CLIENT_ID` | Value from local `ZOOM_BOT_CLIENT_ID_PRODUCTION` |
| `ZOOM_BOT_CLIENT_SECRET` | Value from local `ZOOM_BOT_CLIENT_SECRET_PRODUCTION` |
| `ZOOM_CHAT_WEBHOOK_SECRET_TOKEN` | Value from local `ZOOM_BOT_SECRET_TOKEN_PRODUCTION` |
| `ZOOM_BOT_JID` | Same as local — bot JID stays the same dev↔prod |

> ⚠️ Local dev keeps using the Development credentials in `.env.local`. Production-only keys live in Netlify.

## Zoom — Phone App (S2S OAuth)

| Key | Value source |
|---|---|
| `ZOOM_ACCOUNT_ID` | Same as local `.env.local` |
| `ZOOM_CLIENT_ID` | Same as local `.env.local` |
| `ZOOM_CLIENT_SECRET` | Same as local `.env.local` |
| `ZOOM_WEBHOOK_SECRET_TOKEN` | Same as local `.env.local` |
| `ZOOM_PHONE_NUMBER` | Same as local `.env.local` |

## Google Maps

The original project (`master-scheduler-491217`) was suspended and sits in a former employee's Google account, so it can't be appealed or recovered. Maps runs on a **new Google Cloud project owned by an ATA account** (a shared admin account, not a personal one, so this can't happen again).

New projects can't enable the legacy Distance Matrix API or the legacy Places Autocomplete, so the code uses their replacements. **Enable exactly these APIs** on the new project:

| API | Used for |
|---|---|
| **Routes API** | Drive times (`computeRouteMatrix`, server side) |
| **Places API (New)** | Address autocomplete suggestions and place details |
| **Maps JavaScript API** | Loads the Places library in the browser |

Create two keys:

| Key | Netlify variable | Restrictions |
|---|---|---|
| Server | `GOOGLE_MAPS_API_KEY` | API restriction: **Routes API** only. No application restriction — Netlify functions have no fixed IPs. |
| Browser | `NEXT_PUBLIC_GOOGLE_MAPS_API_KEY` | Application restriction: **HTTP referrers** `https://scheduler.alltogetherautism.com/*` (and `http://localhost:3000/*` for dev). API restriction: **Places API (New)** and **Maps JavaScript API**. |

After setting both, redeploy with **Clear cache and deploy site** — `NEXT_PUBLIC_` values are baked in at build time.

Set a **budget alert** (Billing → Budgets & alerts) on the new project.

Without these keys the app still works: addresses are plain text fields, and drive times are estimated from stored coordinates (straight line × 1.3 at 35 mph).

## Anthropic (AI features)

| Key | Value source |
|---|---|
| `ANTHROPIC_API_KEY` | Same as local `.env.local` |

## Practice Branding

| Key | Value source |
|---|---|
| `PRACTICE_NAME` | Same as local — `All Together Autism` |

---

## Optional — Set after deploy

| Key | When to add | Why |
|---|---|---|
| `SENTRY_DSN` | After Task #24 (Sentry setup) | Production error monitoring |
| `NODE_ENV` | Auto-set by Netlify to `production` | Don't set manually |

---

## Pre-flight checklist

Before clicking "Deploy" in Netlify:

- [ ] All keys above set in Netlify env vars panel
- [ ] `DATABASE_URL` uses POOLED port (6543), not direct (5432)
- [ ] Production Zoom credentials used (not dev) for `ZOOM_BOT_*`
- [ ] No env values committed to git (verify: `git ls-files | xargs grep -l "AKIA\|sk_\|secret"` returns nothing — already verified clean)

---

## Local file reminder

When you finish deploying, add both Maps keys to your local `.env.local` so drive times and address autocomplete work in dev too (the browser key's referrer list must include `http://localhost:3000/*`).
