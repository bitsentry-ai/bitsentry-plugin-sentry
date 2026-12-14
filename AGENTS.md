# Sentry plugin

`@bitsentry/plugin-sentry` reads Sentry organizations, projects, issues and issue events. Its action ids, field keys and result fields are a contract with hosts and saved runbooks: add, never rename.

## Hard stops

- Read-only data queries: all organization, project, issue, and event actions plus `build_authorize_url` are `riskLevel: "read"`. OAuth token-minting actions (`exchange_code_for_token`, `refresh_token`) are `riskLevel: "write"` per `@bitsentry/plugin-sdk` 0.2.0 manifest safety. Add other write actions only when a maintainer asks.
- Never call a real Sentry organization unless asked. Tests in `src/plugin.spec.ts` stub `fetch`.
- Keep `accessToken`, `refreshToken`, `clientSecret` and `codeVerifier` out of logs, errors and summaries. Only the OAuth exchange and refresh actions return tokens, in `data`, for the host.
- Requests go only over HTTPS to `sentry.io` or a host in `SENTRY_ALLOWED_BASE_URLS`, with redirects refused.

## Verify

CI (`ci.yml`, `knip.yml`):

```sh
pnpm install --frozen-lockfile && pnpm run format && pnpm run lint && pnpm run typecheck && pnpm test && pnpm run build && pnpm pack --dry-run && pnpm knip
```

## Commits and PRs

- `change-guardrails.yml` checks the PR title and every commit subject: lowercase `type(scope): description`, the description starting with `a-z` and using only `a-z`, `0-9`, spaces and `. ( ) / _ -`. Example: `fix(sentry): page issue events with the link header`.
- Never push to `main`. Branch from the latest `origin/main` and open a draft PR only when asked. Body: `## Problem`, `## Change`, `## Verification`.
- Push a `v*` tag or run `release.yml` only when asked. Bump `version` in `package.json` and the `src/plugin.ts` descriptor together.
- No `Co-Authored-By` lines or AI attribution. Do not request reviewers or assign anyone.
