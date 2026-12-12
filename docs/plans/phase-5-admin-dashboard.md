# Phase 5 admin dashboard

Provide a direct `/admins` page for signed-in platform admins. Keep workspace navigation unchanged and preserve the requested entry point through the existing Cognito callback. Verify the platform role on every admin API request.

- Add a bounded personal-workspace directory with exact email or ID lookup, account state, and credit balances. Reuse the existing audited grant and account-state endpoints.
- Add an overview of the UTC provider budget, provider controls, effective prices, and recent jobs and audit entries. Keep those operational views read-only until their mutation workflows are implemented.
- Use the existing admin API gate and restricted runtime grants. Keep provider identifiers, credentials, creative text, and job payloads out of the responses.
- Verify direct access, denial for non-admins, typed API responses, grant retry idempotency, and account mutations in local fixtures. Build the production frontend locally.

## Local verification

- The frontend production build emits a distinct `/admins` route. A local Chromium smoke visited it directly, verified the non-admin gate, signed in as the mock platform admin, granted 500 fixture credits, and confirmed the new balance and absence of an admin link in the studio.
- The isolated PostgreSQL test exercised the real API and `film_runtime` grants. It verified unauthenticated and non-admin denial, keyset pagination, exact lookup, a bigint credit grant that applied once across retries, account suspension and redacted audit projections.
- The dashboard uses the existing Cognito callback and access token. The admin API is deployed on `FilmAssets-prod`. Live health, unauthenticated route protection, and Vercel preflight for grants and account changes passed. Runtime grants and the migration chain already support the queries.

## Credit grant discoverability

The operator confirmed the Vercel release and found the credit grant difficult to locate. The updated Workspaces directory has a **Grant credits** button on each row. It opens a dialog showing the selected recipient, balance, amount and audit reason. **Manage access** stays separate. Desktop and mobile browser smoke passed with mock credits, including confirmation, receipt, refreshed balance and rejection for a non-admin. The updated frontend needs a Vercel release.
