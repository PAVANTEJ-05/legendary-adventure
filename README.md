# AI Film Assets Platform

The workspace includes a local Express API, a Next.js starter, isolated PostgreSQL and a Phase 1 AWS CDK stack for Sydney. The product and deployment gates are in PROJECT_CONTEXT.md. The AWS instructions cover local synthesis and the operator’s dev deployment and verification steps. [Phase 1 AWS handoff](infra/README.md)

Start with the [developer handbook](docs/developer-handbook.md) for local setup, platform admin tasks, production operations, and troubleshooting.

## Develop with Neon

With your development credentials in backend/.env, run `pnpm --dir backend dev:neon`. Startup verifies a TLS connection with a read-only SELECT 1, closes the probe connection, then starts Express with the environment file loaded. To check connectivity alone, run `pnpm --dir backend db:check`. DATABASE_URL_POOLED takes precedence over DATABASE_URL. Docker is only needed for the isolated integration test. The Phase 0 health endpoint remains process-only.

## Run locally

For authenticated API requests, mock job admission, and manual verification, start with the [API developer guide](docs/api-developer-guide.md).

Use Node 26.14.0 (run `nvm use` from the root if using nvm), pnpm 11.25.0 and a running Docker engine with Compose. Install pnpm with `npm install --global pnpm@11.25.0` if needed. Run from the repository root:

```sh
pnpm --dir backend install --frozen-lockfile
pnpm --dir frontend install --frozen-lockfile
pnpm --dir infra install --frozen-lockfile
docker compose up -d --wait postgres
pnpm --dir backend test:integration
pnpm --dir backend dev
```

In another terminal run `curl -fsS http://127.0.0.1:5000/health` for process liveness and `pnpm --dir frontend dev` for the starter at http://localhost:3000. Stop dev servers with Ctrl-C. Use `docker compose stop postgres` to stop PostgreSQL and retain its data. If Docker Desktop is unavailable on Linux and the system engine is running, use `docker --context default compose` for these commands.

## Database and services

For Phase 0 the only service to start is local PostgreSQL. Compose binds it to 127.0.0.1:55432 with database, username and local-only password all set to film_local. The integration test explicitly uses this connection. The API's health route has no database dependency. Both work without loading a private environment file. The API reads optional PORT, PROVIDER_MODE and LIVE_GENERATION_ENABLED from its process environment. Only mock mode with live generation disabled is accepted.

For the existing Neon project, keep credentials in the ignored backend/.env for the development connection. In the Neon console select **Connect**, select the intended development branch, database and role, then copy the pooled connection string into DATABASE_URL. With connection pooling turned off, copy the direct string into DATABASE_DIRECT_URL for controlled migrations later. Preserve Neon’s TLS parameters. These values stay server-side. Keep any existing .env when consulting backend/.env.example. No remote migrations or cloud service setup are required for Phase 0. See [Neon's connection guide](https://neon.com/docs/connect/connect-from-any-app).

## Verify

```sh
for pkg in backend frontend infra; do
  pnpm --dir "$pkg" format:check && pnpm --dir "$pkg" lint && pnpm --dir "$pkg" typecheck && pnpm --dir "$pkg" build || exit 1
done
pnpm --dir backend test
pnpm --dir backend test:lambda
pnpm --dir infra test
pnpm --dir infra synth
pnpm --dir backend test:integration
pnpm --dir backend openapi
pnpm --dir frontend openapi
git diff --exit-code -- docs/openapi.yaml frontend/src/api/generated/schema.ts
```

Contract drift is checked against the reviewed Git version in CI. Each package has its own lockfile. CI runs local verification only. No provider budget or deployment authorization has been granted. OAuth configuration, regional quotas, pricing and retention decisions remain open in PROJECT_CONTEXT.md §2.

For daily development use the isolated [Phase 1B environment](LOCAL_DEVELOPMENT.md).
