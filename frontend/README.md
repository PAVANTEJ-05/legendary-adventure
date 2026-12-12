# Frontend

The customer app for the AI Film Assets Platform: Next.js 16 (App Router), React 19 and TypeScript. It came from the
Adcuesta Audio prototype (plain HTML and ES modules); the port kept the design pixel for pixel and the data layer
talks to this repository's backend.

## Run

Use the Node and pnpm versions pinned in the repository (`.nvmrc`, `packageManager`).

```
pnpm install --frozen-lockfile
cp .env.example .env.local   # then set NEXT_PUBLIC_AUTH_MODE
pnpm dev                     # http://localhost:3000
pnpm build && pnpm start     # production build
```

Checks (the same as `.github/workflows/frontend-ci.yml`): `pnpm openapi` (regenerates `src/api/generated/schema.ts`
from `../docs/openapi.yaml`), `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm build`.

## Modes (`NEXT_PUBLIC_AUTH_MODE`)

| Mode | API | Sign-in |
|---|---|---|
| `mock` (default) | Built-in fake API in `lib/mock.ts`, kept in this browser | Pick a seeded user |
| `local` | The local backend stack, through this server (`next.config.ts` rewrites) | The local gateway's test token |
| `cognito` | `NEXT_PUBLIC_API_URL` | Cognito managed email/password sign-in, code + PKCE |

`NEXT_PUBLIC_*` values are built into the browser code at build time: rebuild after changing them.

### Against the local backend

1. Start the stack and give it data, from the repository root (see `LOCAL_DEVELOPMENT.md`):
   `scripts/local up`, then `scripts/local seed-scenarios`.
2. Here: `NEXT_PUBLIC_AUTH_MODE=local` in `.env.local`, then `pnpm dev`, and open http://localhost:3000.
3. Press "Local owner". The gateway signs every token for one synthetic user, which is the seeded Ravi account
   after `seed-scenarios`. Tokens last five minutes and are renewed automatically.

The dev server forwards `/v1`, `/local` and `/health` to the gateway (`LOCAL_API`, default
`http://127.0.0.1:5001`). Audio links signed for the local S3 (`https://127.0.0.1:9297`, self-signed) are rewritten
to `/s3-local/...` and served by `app/s3-local/[...path]/route.ts` (local mode only; `LOCAL_S3` to change the host).

Local mode retains the existing workspace behavior. Cognito mode is read-only and blocks workspace writes at
the API adapter boundary. Speak shows the model picker and Generate faded in both modes.

## How the UI talks to the backend

The pages use one contract (v0), which `lib/mock.ts` implements in the browser. Outside mock mode, `lib/backend.ts`
sends each v0 call to the matching route of the real API (`../docs/openapi.yaml`) and reshapes the answer. It makes
nothing up: data the backend does not return stays empty, and routes it does not have are not called.

Features the backend cannot serve yet are shown faded (greyed out, not clickable, "Not available yet" on hover).
Each has a flag in `SUPPORTS` in `lib/config.ts`. When the backend adds the route, set the flag to `true`.

| Flag | Missing in the API | Faded in the UI |
|---|---|---|
| `catalog` | `GET /v1/catalog` (models, prices, limits) | Model picker and Generate. Without a model nothing can be generated. |
| `voiceLibrary` | `GET /v1/catalog/voices` | Voices page library, voice choice on Speak |
| `dialogue` | Speakers and turns in TTS input | Add block, Import script, New speaker |
| `jobDetails` | Script, voices and input on jobs and clips | Script and voice on takes, clips and jobs; Reuse |
| `jobStatusFilter` | `?status=` on the jobs list | Not shown: a running job is not picked up again after a reload |
| `jobAsset` | `asset_id` on a finished job | Not shown: the new take does not autoplay |
| `creditHistory` | `GET .../credits/ledger` | Recent activity and the Credits page history |
| `clipSearch` | `?q=` on the assets list | Clip search box |
| `moveClips` | `project_id` in `PATCH .../assets/:id` | Move to project |
| `clipCounts` | `asset_count`, `unfiled_count` | Not shown: clip counts in the sidebar |

The backend also has features the UI does not use yet: the recycle bin (restore and purge for projects and
clips), clip titles, and project trash (`DELETE` on a project).

## Where things live

| Path | What it does |
|---|---|
| `app/layout.tsx` | Fonts, `globals.css` (the original stylesheet, unchanged), the icon sprite |
| `app/(studio)/` | One catch-all route; its layout renders `components/Studio.tsx` |
| `components/Studio.tsx` | Shell: sign-in gate, sidebar, topbar, routing by path, org switch |
| `components/pages/` | One component per page. All stay mounted and are hidden when not current, so a page keeps its state (an unsaved script, a running job) while you move around |
| `components/speak/` | Speak's blocks, script editor and take cards |
| `components/ui.tsx` | `Icon`, `Menu`, `Dialog`, faded helpers |
| `components/Player.tsx` | Waveform player |
| `lib/config.ts` | `NEXT_PUBLIC_` settings; `SUPPORTS` lists what the real API can do |
| `lib/api.ts` | API client, error codes and their messages, cursor paging |
| `lib/backend.ts` | Sends the UI's calls to the real API and reshapes the answers |
| `lib/auth.ts` | Sign-in for the three modes |
| `lib/org.ts` | `/v1/me`, current organization, per-user and per-org storage |
| `lib/bus.ts` | Events between pages (`useOn` in components) |
| `lib/catalog.ts`, `lib/jobs.ts`, `lib/credits.ts`, `lib/projects.ts`, `lib/voices.ts` | Data and state per area |
| `lib/design.ts` | Voice design rules: catalog limits, form checks, the estimate line, variant slots, the pick confirmation, expiry countdowns |
| `lib/mock.ts` | Mock API (mock mode only; loaded on demand) |

Routes: `/speak` (also `/`), `/design`, `/sfx`, `/music`, `/voices?tab=`, `/clips?project=`,
`/settings/account|credits|jobs`. Unknown paths open Speak, as the old hash routes did.

Vercel builds from the linked GitHub repository with `frontend/` as its project root. See the
[operator handoff](../docs/frontend-auth-handoff.md) for the exact public build variables, stable-domain selection,
Cognito callback and logout URLs, API and S3 CORS, and the post-push browser checklist.

## Local browser auth smoke

Use Node 26, pnpm 11, a local Chromium binary and an installed `playwright-core` module.
Build against the fixture and start Next.js on loopback from `frontend/`.

```sh
NEXT_PUBLIC_AUTH_MODE=cognito \
NEXT_PUBLIC_API_URL=http://127.0.0.1:4101 \
NEXT_PUBLIC_AWS_REGION=ap-southeast-2 \
NEXT_PUBLIC_COGNITO_USER_POOL_ID=ap-southeast-2_mock \
NEXT_PUBLIC_COGNITO_CLIENT_ID=fixture-client \
NEXT_PUBLIC_COGNITO_DOMAIN=login.fixture.test \
pnpm build
pnpm start --hostname 127.0.0.1
```

In a second terminal from `frontend/`, run the smoke with absolute paths to the browser and Playwright entry
point. The script serves the API fixture on loopback port 4101 and intercepts Cognito traffic inside the browser.

```sh
PLAYWRIGHT_MODULE=/path/to/playwright-core/index.mjs \
CHROMIUM_PATH=/path/to/chromium \
node scripts/auth-smoke.mjs
```
