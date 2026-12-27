# Campus 300 ETB Challenge

An independent campaign application for the Campus 300 ETB Challenge. It is a TypeScript npm workspace with a React/Vite participant experience, Fastify API, and a dedicated PostgreSQL schema. It has no connection to the separate Campus application or its production infrastructure.

## Current campaign readiness

The initial database migration creates a single **upcoming** campaign with three generic service-guess prompts. Logic question 2 is seeded with its approved wording and answer `4`; logic question 1 and all three private service-answer criteria intentionally remain unconfigured. The campaign cannot open until every question has reviewed private criteria. The schedule and all question criteria are frozen when it opens. Never put service names, features, or answer keys in public copy.

## Local development

Requirements: Node.js 20+ and PostgreSQL 14+. From the repository root:

1. Copy `.env.example` to `.env` and set a local `DATABASE_URL`. Set the Telegram variables only when testing against a separately configured bot/channel.
2. Install dependencies: `npm ci`.
3. Apply schema migrations: `npm run migrate`.
4. Start the API: `npm run dev:api`.
5. In another terminal, start Vite: `npm run dev`.

Vite proxies `/api` requests to `http://localhost:3000`. Public campaign status and rules load without Telegram. Submission and administration require the app to run in Telegram with valid raw `WebApp.initData`; browser-provided identity and `initDataUnsafe` are never trusted. Local non-Telegram testing cannot submit an entry.

## Configuration

All values are server-side. Do not add Telegram tokens, database credentials, admin IDs, or session secrets to `VITE_*` variables or browser code.

| Variable | Visibility / purpose |
| --- | --- |
| `NODE_ENV`, `PORT` | Server runtime; private deployment configuration |
| `DATABASE_URL` | Private PostgreSQL connection string |
| `TELEGRAM_BOT_TOKEN` | **Secret** Telegram bot token; server only |
| `TELEGRAM_BOT_USERNAME` | Bot handle for setup/reference |
| `TELEGRAM_CHANNEL_ID` | Server-side Telegram channel identifier |
| `TELEGRAM_CHANNEL_URL` | Public channel join URL |
| `TELEGRAM_WEBHOOK_SECRET` | **Secret** Telegram webhook verification token |
| `TELEGRAM_ADMIN_IDS` | Private comma-separated numeric Telegram user IDs |
| `MINI_APP_URL`, `PUBLIC_APP_URL` | Allowed application origins; public URLs |
| `APP_TIMEZONE` | Display/entry-code timezone; defaults to `Africa/Addis_Ababa` |
| `SESSION_SECRET` | Reserved deployment secret; generate a unique value |

## Database and migrations

Migrations are ordered SQL files in `apps/api/migrations` and recorded in `schema_migrations`. Run `npm run migrate` against a **new, dedicated** PostgreSQL database (for example, a newly created Supabase project). The migration does not connect to or alter the Campus app database. Back up before applying future migrations. PostgreSQL stores timestamps as `TIMESTAMPTZ` in UTC; operator and participant displays use `Africa/Addis_Ababa`.

Entries and their answers are immutable at the database layer. Score reviews, tie decisions, winner selections, rewards, membership observations, and administrator actions are separately persisted. If an additional tie question does not produce one uniquely top-scored answer, its top-scored participants (or the full group when none score one point) carry forward to another question; campaign scores freeze when tie resolution begins. Equal-split rewards record the same amount per winner at six-decimal ETB precision; any smaller fractional remainder may remain undistributed. Retention is not automated: after closure and 30 days from reward distribution, an administrator must follow applicable obligations, review whether finance/legal records must be preserved, and carry out any approved retention action manually. No destructive cleanup job is installed.

## Deploying to Render

`render.yaml` describes one Render web service that builds the monorepo, runs database migrations at service start, serves the API and Vite build from one origin, and checks `/api/health`. Create a new service and a separate PostgreSQL database; provide the private environment values from `.env.example` in the Render dashboard. Configure the final public URL in `MINI_APP_URL` and `PUBLIC_APP_URL`. Keep the Render start command and migration logs under operator review.

## Dedicated Supabase and domain setup

Create a separate Supabase project for this campaign. In its Connect dialog, copy the PostgreSQL connection string for the connection method reachable from Render. Set it as `DATABASE_URL` in the Render service environment. Use the database password from project setup and URL-encode special characters in the password. Never commit it. The application runs its SQL migrations at startup. For a manual migration, run `npm run migrate` with the same environment.

In Render, create a Node web service from this repository's `main` branch. Use `npm ci --include=dev && npm run build` as the build command and `npm run migrate && npm run start --workspace @challenge/api` as the start command. Set the health check to `/api/health`. Set the remaining variables from the configuration table above in the service environment. Use the final HTTPS origin for both `MINI_APP_URL` and `PUBLIC_APP_URL`.

Add `challenge.urhidu.com` as a custom domain on the Render service. In the Cloudflare DNS zone for `urhidu.com`, add the CNAME target supplied by Render for the `challenge` hostname. Complete domain verification in Render and check the HTTPS URL and health endpoint. Leave existing Campus records unchanged.

The Telegram SDK in `apps/web/public/telegram-web-app.js` is sourced from https://telegram.org/js/telegram-web-app.js. Refresh it from that source when updating the SDK.

## Retention operations

After the campaign closes and all winner payments are recorded, wait 30 days from the later of closure or final payment. Record an approved manual review with notes in the admin retention panel. An administrator can then remove a participant's contact details and Telegram identifiers individually. The action is audited and retains the entry and its answers. Review free-text answers, payee information and audit records separately for any personal information that must be retained or handled through an approved process. No automatic deletion runs.

## Telegram setup and verification (manual)

No external bot, channel, webhook, database, hosting service, or domain is created or configured by this repository.

1. Create/dedicate a Telegram bot and channel for this campaign. Add the bot as a channel administrator with permission to verify members and create invite links. Store the bot token only in the server environment.
2. Set `TELEGRAM_BOT_USERNAME`, `TELEGRAM_CHANNEL_ID`, and the channel URL. Add approved administrator numeric Telegram IDs to `TELEGRAM_ADMIN_IDS`.
3. Set the Mini App URL in BotFather. The web app requires HTTPS outside local development.
4. Once deployed and reachable, register `POST https://<app-host>/api/telegram/webhook` with Telegram `setWebhook`, a randomly generated `secret_token` matching `TELEGRAM_WEBHOOK_SECRET`, and `allowed_updates` including `message`, `chat_member`, and `my_chat_member`. Verify Telegram's `getWebhookInfo`; never put the bot token in public code or logs.
5. Verify `/start`, `/challenge`, `/rules`, `/status`, and `/help`; open the Mini App from Telegram; verify the bot identity/signature and expired `initData` rejection; verify member and non-member `getChatMember` behavior; verify the webhook secret; and test post-commit confirmation plus retry while Telegram is unavailable.
6. In the admin Mini App, configure and review the unfinished logic question and each private service criterion. Use generic prompts only. Review all five before setting the opening schedule. Verify the campaign stays upcoming if any prompt/key is missing, opens when ready, and ends 72 hours after the actual server opening time.

Membership baselines can only be recorded for users the app has observed before opening; Telegram does not expose a channel-wide member list through Bot API. Campaign invite attribution is recorded only when Telegram sends a `chat_member` update containing an invite link created and tracked by the admin endpoint. Do not infer historical membership or invite attribution without those observations.

## API outline

- Public: `GET /api/health`, `GET /api/campaign` (status, rules, non-sensitive question prompts only).
- Participant (raw `X-Telegram-Init-Data` required): `GET /api/participants/me`, `POST /api/submissions`, notification retry, additional tie-answer submission, and split-consent routes.
- Telegram: secret-protected `POST /api/telegram/webhook`.
- Admin (verified initData plus allowlist check on every call): campaign/questions, end-early, overview, searchable submissions/details/score history, rankings, tie resolution, winner/reward records, invite links, membership observations, retention reviews, and audit routes under `/api/admin`.

## Checks

Run `npm run typecheck`, `npm test`, and `npm run build`. Campaign transitions/deadline, public-question privacy, Telegram signature/freshness, and submission/tie/reward validation tests are included. Database-backed API and migration integration tests require a disposable PostgreSQL instance and configured Telegram credentials; external verification remains an operator setup task.

