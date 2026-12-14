import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CURRENT_PLUGIN_CONTRACT_VERSION,
  assertPluginManifestSafety,
  desktopCodePluginSchema,
  toPluginDescriptor,
  type DesktopCodePluginAction,
} from "@bitsentry/plugin-sdk";
import { DEFAULT_MAX_BODY_BYTES } from "@bitsentry/plugin-sdk/http";
import { readRecord } from "@bitsentry/plugin-sdk/parsers";
import {
  createJsonResponse,
  createStubFetch,
  createTestActionContext,
  createTestOperationContext,
  createTextResponse,
} from "@bitsentry/plugin-sdk/testing";
import plugin from "./plugin";

function action(id: string): DesktopCodePluginAction {
  const match = plugin.actions.find((candidate) => candidate.id === id);
  if (match === undefined) {
    throw new Error(`Missing Sentry plugin action: ${id}`);
  }

  return match;
}

function sentryContext(
  actionId: string,
  overrides: {
    auth?: Record<string, unknown>;
    input?: Record<string, unknown>;
    operation?: ReturnType<typeof createTestOperationContext>;
  } = {},
) {
  return createTestActionContext({
    pluginId: plugin.id,
    actionId,
    auth: overrides.auth ?? {
      accessToken: "sentry-token",
      baseUrl: "https://sentry.example.com",
    },
    input: overrides.input ?? {},
    operation: overrides.operation,
  });
}

describe("Sentry plugin package", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("satisfies SDK 0.2.0 schema and manifest safety invariants", () => {
    desktopCodePluginSchema.parse(plugin);
    const descriptor = toPluginDescriptor(plugin);
    assertPluginManifestSafety(descriptor);

    expect(descriptor.metadata?.contractVersion).toBe(
      CURRENT_PLUGIN_CONTRACT_VERSION,
    );
    expect(descriptor.metadata?.dataSource?.oauth?.publicClient).toBe(false);
    expect(action("exchange_code_for_token").riskLevel).toBe("write");
    expect(action("refresh_token").riskLevel).toBe("write");
    expect(action("build_authorize_url").riskLevel).toBe("read");
    expect(action("list_organizations").riskLevel).toBe("read");
    expect(action("list_projects").riskLevel).toBe("read");
    expect(action("query_issues").riskLevel).toBe("read");
    expect(action("list_issues").riskLevel).toBe("read");
    expect(action("list_issue_events").riskLevel).toBe("read");
  });

  it("rejects non-HTTPS, malformed, unallowlisted, and unexpected-path base URLs", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "sentry.example.com");
    const fetchStub = createStubFetch([]);
    vi.stubGlobal("fetch", fetchStub);

    await expect(
      action("list_organizations").execute(
        sentryContext("list_organizations", {
          auth: { accessToken: "sentry-token", baseUrl: "file:///tmp/sentry" },
        }),
      ),
    ).rejects.toThrow('Base URL protocol "file:" is not allowed');

    await expect(
      action("list_organizations").execute(
        sentryContext("list_organizations", {
          auth: { accessToken: "sentry-token", baseUrl: "not-a-valid-url" },
        }),
      ),
    ).rejects.toThrow('Invalid base URL "not-a-valid-url"');

    await expect(
      action("list_organizations").execute(
        sentryContext("list_organizations", {
          auth: {
            accessToken: "sentry-token",
            baseUrl: "https://evil.example.com",
          },
        }),
      ),
    ).rejects.toThrow("not in the allowed origins list");

    await expect(
      action("list_organizations").execute(
        sentryContext("list_organizations", {
          auth: {
            accessToken: "sentry-token",
            baseUrl: "https://sentry.example.com/custom/path",
          },
        }),
      ),
    ).rejects.toThrow('Sentry base URL path "/custom/path" is not supported');

    await expect(
      action("list_organizations").execute(
        sentryContext("list_organizations", {
          auth: {
            accessToken: "sentry-token",
            baseUrl: "https://user:pass@sentry.example.com",
          },
        }),
      ),
    ).rejects.toThrow("must not contain embedded credentials");

    expect(fetchStub.calls).toHaveLength(0);
  });

  it("accepts /api/0 base URLs and refuses HTTP redirects", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "https://sentry.example.com/api/0");
    const okFetch = createStubFetch([
      createJsonResponse([{ slug: "bitsentry", name: "BitSentry" }]),
    ]);
    vi.stubGlobal("fetch", okFetch);

    const result = await action("list_organizations").execute(
      sentryContext("list_organizations", {
        auth: {
          accessToken: "sentry-token",
          baseUrl: "https://sentry.example.com/api/0/",
        },
      }),
    );

    expect(result).toMatchObject({
      ok: true,
      status: 200,
      data: [{ slug: "bitsentry", name: "BitSentry" }],
    });
    expect(okFetch.calls[0]?.url).toBe(
      "https://sentry.example.com/api/0/organizations/",
    );
    expect(okFetch.calls[0]?.redirect).toBe("error");
    expect(okFetch.calls[0]?.headers.get("authorization")).toBe(
      "Bearer sentry-token",
    );

    const redirectFetch = createStubFetch([
      {
        status: 302,
        headers: { location: "https://evil.example.com/steal" },
        text: "",
      },
    ]);
    vi.stubGlobal("fetch", redirectFetch);

    await expect(
      action("list_organizations").execute(sentryContext("list_organizations")),
    ).rejects.toThrow("HTTP redirects are not allowed.");
  });

  it("aborts in-flight requests on parent cancellation and rejects expired deadlines", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "sentry.example.com");
    const controller = new AbortController();
    let capturedSignal: AbortSignal | null | undefined;
    const fetchStub = createStubFetch((call) => {
      capturedSignal = call.signal;
      return new Promise<Response>((_resolve, reject) => {
        call.signal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("aborted", "AbortError"));
          },
          { once: true },
        );
      });
    });
    vi.stubGlobal("fetch", fetchStub);

    const pending = action("list_organizations").execute(
      sentryContext("list_organizations", {
        operation: createTestOperationContext({ signal: controller.signal }),
      }),
    );

    await vi.waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    controller.abort();

    await expect(pending).rejects.toThrow("HTTP request was cancelled.");
    expect(capturedSignal?.aborted).toBe(true);

    const expiredFetch = createStubFetch([]);
    vi.stubGlobal("fetch", expiredFetch);

    await expect(
      action("list_organizations").execute(
        sentryContext("list_organizations", {
          operation: createTestOperationContext({
            deadlineAt: Date.now() - 100,
          }),
        }),
      ),
    ).rejects.toThrow("Operation deadline exceeded.");
    expect(expiredFetch.calls).toHaveLength(0);
  });

  it("validates ISO-8601 since/until dates and refuses search query injection", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "sentry.example.com");
    const fetchStub = createStubFetch([
      createJsonResponse([]),
      createJsonResponse([]),
    ]);
    vi.stubGlobal("fetch", fetchStub);

    await expect(
      action("list_issues").execute(
        sentryContext("list_issues", {
          input: {
            orgSlug: "bitsentry",
            since: "2026-01-01T00:00:00Z OR assignedTo:me",
          },
        }),
      ),
    ).rejects.toThrow("since must be a valid ISO-8601 date or timestamp.");

    await expect(
      action("list_issues").execute(
        sentryContext("list_issues", {
          input: {
            orgSlug: "bitsentry",
            until: "2026-02-30",
          },
        }),
      ),
    ).rejects.toThrow("until must be a valid ISO-8601 date or timestamp.");

    await expect(
      action("list_issues").execute(
        sentryContext("list_issues", {
          input: {
            orgSlug: "bitsentry",
            since: "2026-01-15T00:00:00Z",
            until: "2026-01-10T00:00:00Z",
          },
        }),
      ),
    ).rejects.toThrow("since must be earlier than or equal to until.");

    await expect(
      action("list_issue_events").execute(
        sentryContext("list_issue_events", {
          input: {
            orgSlug: "bitsentry",
            issueId: "42",
            since: "not-a-date",
          },
        }),
      ),
    ).rejects.toThrow("since must be a valid ISO-8601 date or timestamp.");

    expect(fetchStub.calls).toHaveLength(0);

    await expect(
      action("list_issues").execute(
        sentryContext("list_issues", {
          input: {
            orgSlug: "bitsentry",
            projectIds: ["123"],
            projectSlugs: ["frontend"],
            since: "2026-01-10",
            until: "2026-01-12T12:00:00+02:00",
          },
        }),
      ),
    ).resolves.toMatchObject({
      ok: true,
      data: { issues: [] },
    });

    const issuesUrl = new URL(fetchStub.calls[0]?.url ?? "");
    expect(issuesUrl.searchParams.getAll("project")).toEqual([
      "123",
      "frontend",
    ]);
    expect(issuesUrl.searchParams.get("query")).toBe(
      "lastSeen:>=2026-01-10T00:00:00.000Z lastSeen:<=2026-01-12T10:00:00.000Z",
    );

    await expect(
      action("list_issue_events").execute(
        sentryContext("list_issue_events", {
          input: {
            orgSlug: "bitsentry",
            issueId: "42",
            since: "2026-01-10 08:00:00Z",
            until: "2026-01-11",
          },
        }),
      ),
    ).resolves.toMatchObject({
      ok: true,
      data: { events: [] },
    });

    const eventsUrl = new URL(fetchStub.calls[1]?.url ?? "");
    expect(eventsUrl.searchParams.get("start")).toBe(
      "2026-01-10T08:00:00.000Z",
    );
    expect(eventsUrl.searchParams.get("end")).toBe("2026-01-11T00:00:00.000Z");
  });

  it("follows Link pagination across organizations and projects without trusting Link hosts", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "sentry.example.com");
    const orgFetch = createStubFetch([
      createJsonResponse([{ slug: "org-1", name: "Org One" }], 200, {
        link: '<https://evil.example.com/api/0/organizations/?cursor=0:100:0>; rel="next"; results="true"; cursor="0:100:0"',
      }),
      createJsonResponse([{ slug: "org-2", name: "Org Two" }], 200, {
        link: '<https://sentry.example.com/api/0/organizations/?cursor=0:200:0>; rel="next"; results="false"; cursor="0:200:0"',
      }),
    ]);
    vi.stubGlobal("fetch", orgFetch);

    const orgResult = await action("list_organizations").execute(
      sentryContext("list_organizations"),
    );

    expect(orgResult).toMatchObject({
      ok: true,
      summary: "Fetched 2 Sentry organizations.",
      data: [
        { slug: "org-1", name: "Org One" },
        { slug: "org-2", name: "Org Two" },
      ],
    });
    expect(orgFetch.calls.map((call) => call.url)).toEqual([
      "https://sentry.example.com/api/0/organizations/",
      "https://sentry.example.com/api/0/organizations/?cursor=0%3A100%3A0",
    ]);

    const projectFetch = createStubFetch([
      createJsonResponse([{ id: "1", slug: "api", name: "API" }], 200, {
        link: '<https://sentry.example.com/api/0/organizations/acme/projects/?cursor=p2>; rel="next"; results="true"',
      }),
      createJsonResponse([{ id: 2, slug: "worker", name: "Worker" }], 200, {
        link: '<https://sentry.example.com/api/0/organizations/acme/projects/?cursor=p3>; rel="next"; results="false"',
      }),
    ]);
    vi.stubGlobal("fetch", projectFetch);

    const projectResult = await action("list_projects").execute(
      sentryContext("list_projects", { input: { orgSlug: "acme" } }),
    );

    expect(projectResult).toMatchObject({
      ok: true,
      summary: "Fetched 2 Sentry projects.",
      data: [
        { id: "1", slug: "api", name: "API", organizationId: "acme" },
        { id: "2", slug: "worker", name: "Worker", organizationId: "acme" },
      ],
    });
    expect(projectFetch.calls.map((call) => call.url)).toEqual([
      "https://sentry.example.com/api/0/organizations/acme/projects/",
      "https://sentry.example.com/api/0/organizations/acme/projects/?cursor=p2",
    ]);

    const loopFetch = createStubFetch([
      createJsonResponse([{ slug: "org-1", name: "Org One" }], 200, {
        link: '<https://sentry.example.com/api/0/organizations/?cursor=same>; rel="next"; results="true"; cursor="same"',
      }),
      createJsonResponse([{ slug: "org-2", name: "Org Two" }], 200, {
        link: '<https://sentry.example.com/api/0/organizations/?cursor=same>; rel="next"; results="true"; cursor="same"',
      }),
    ]);
    vi.stubGlobal("fetch", loopFetch);

    await expect(
      action("list_organizations").execute(sentryContext("list_organizations")),
    ).rejects.toThrow("pagination returned a repeated cursor");
  });

  it("builds OAuth authorize URLs, omits empty client_secret, and never retries OAuth POST requests", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "sentry.example.com");

    const authorizeResult = await action("build_authorize_url").execute(
      sentryContext("build_authorize_url", {
        auth: { baseUrl: "https://sentry.example.com" },
        input: {
          clientId: "client-1",
          redirectUri: "http://127.0.0.1:48174/oauth/sentry/callback",
          scopes: ["org:read", "project:read"],
          state: "state-1",
          codeChallenge: "challenge-1",
        },
      }),
    );

    expect(authorizeResult.ok).toBe(true);
    expect(readRecord(authorizeResult.data).authUrl).toContain(
      "https://sentry.example.com/oauth/authorize/",
    );

    const exchangeFetch = createStubFetch([
      createJsonResponse({
        access_token: "oauth-token",
        refresh_token: "refresh-token",
        expires_in: 3600,
        scope: "org:read",
      }),
      createJsonResponse({
        access_token: "pkce-token",
        expires_in: null,
      }),
    ]);
    vi.stubGlobal("fetch", exchangeFetch);

    await expect(
      action("exchange_code_for_token").execute(
        sentryContext("exchange_code_for_token", {
          auth: { baseUrl: "https://sentry.example.com" },
          input: {
            clientId: "client-1",
            clientSecret: "secret-1",
            code: "code-1",
            redirectUri: "http://127.0.0.1:48174/oauth/sentry/callback",
            codeVerifier: "verifier-1",
          },
        }),
      ),
    ).resolves.toMatchObject({
      ok: true,
      data: {
        accessToken: "oauth-token",
        refreshToken: "refresh-token",
        expiresIn: 3600,
      },
    });

    const firstBody = new URLSearchParams(exchangeFetch.calls[0]?.body ?? "");
    expect(firstBody.get("client_secret")).toBe("secret-1");

    const publicResult = await action("exchange_code_for_token").execute(
      sentryContext("exchange_code_for_token", {
        auth: { baseUrl: "https://sentry.example.com" },
        input: {
          clientId: "client-1",
          clientSecret: "   ",
          code: "code-2",
          redirectUri: "http://127.0.0.1:48174/oauth/sentry/callback",
          codeVerifier: "verifier-2",
        },
      }),
    );

    const secondBody = new URLSearchParams(exchangeFetch.calls[1]?.body ?? "");
    expect(secondBody.has("client_secret")).toBe(false);
    expect(publicResult).toMatchObject({
      ok: true,
      data: { accessToken: "pkce-token" },
    });
    expect(publicResult.data).not.toHaveProperty("expiresIn");

    const nonRetryFetch = createStubFetch([
      createJsonResponse({ error: "server_error" }, 503),
      createJsonResponse({ error: "rate_limited" }, 429, {
        "retry-after": "0",
      }),
    ]);
    vi.stubGlobal("fetch", nonRetryFetch);

    await expect(
      action("exchange_code_for_token").execute(
        sentryContext("exchange_code_for_token", {
          auth: { baseUrl: "https://sentry.example.com" },
          input: {
            clientId: "client-1",
            code: "code-3",
            redirectUri: "http://127.0.0.1:48174/oauth/sentry/callback",
            codeVerifier: "verifier-3",
          },
        }),
      ),
    ).rejects.toThrow("Sentry API 503: server_error");
    expect(nonRetryFetch.calls).toHaveLength(1);

    await expect(
      action("refresh_token").execute(
        sentryContext("refresh_token", {
          auth: { baseUrl: "https://sentry.example.com" },
          input: {
            clientId: "client-1",
            clientSecret: "",
            refreshToken: "refresh-secret-value",
          },
        }),
      ),
    ).rejects.toThrow("Sentry API 429: rate_limited");
    expect(nonRetryFetch.calls).toHaveLength(2);
    const refreshBody = new URLSearchParams(nonRetryFetch.calls[1]?.body ?? "");
    expect(refreshBody.has("client_secret")).toBe(false);
  });

  it("guards malformed JSON, unexpected shapes, oversized responses, and Retry-After HTTP-dates", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "sentry.example.com");

    vi.stubGlobal(
      "fetch",
      createStubFetch([createTextResponse("{not valid json", 200)]),
    );
    await expect(
      action("list_organizations").execute(sentryContext("list_organizations")),
    ).rejects.toThrow("Sentry organizations returned invalid JSON.");

    vi.stubGlobal(
      "fetch",
      createStubFetch([
        createTextResponse(
          "<!doctype html><html><body>Login</body></html>",
          200,
        ),
      ]),
    );
    await expect(
      action("list_organizations").execute(sentryContext("list_organizations")),
    ).rejects.toThrow("Sentry organizations returned HTML instead of JSON.");

    vi.stubGlobal(
      "fetch",
      createStubFetch([
        createJsonResponse({ detail: "unexpected object" }, 200),
      ]),
    );
    await expect(
      action("list_organizations").execute(sentryContext("list_organizations")),
    ).rejects.toThrow(
      "Expected Sentry organizations response to be a JSON array.",
    );

    vi.stubGlobal(
      "fetch",
      createStubFetch([createJsonResponse(["not-an-object"], 200)]),
    );
    await expect(
      action("list_issues").execute(
        sentryContext("list_issues", { input: { orgSlug: "acme" } }),
      ),
    ).rejects.toThrow(
      "Expected every item in Sentry issues response to be a JSON object.",
    );

    vi.stubGlobal(
      "fetch",
      createStubFetch([
        createTextResponse("x", 200, {
          "content-length": String(DEFAULT_MAX_BODY_BYTES + 1),
        }),
      ]),
    );
    await expect(
      action("list_organizations").execute(sentryContext("list_organizations")),
    ).rejects.toThrow("Response body exceeded maximum allowed size");

    const httpDateRetry = new Date(Date.now() + 50).toUTCString();
    const retryFetch = createStubFetch([
      createJsonResponse({ detail: "slow down" }, 429, {
        "retry-after": httpDateRetry,
      }),
      createJsonResponse([{ slug: "recovered", name: "Recovered" }], 200),
    ]);
    vi.stubGlobal("fetch", retryFetch);

    await expect(
      action("list_organizations").execute(sentryContext("list_organizations")),
    ).resolves.toMatchObject({
      ok: true,
      data: [{ slug: "recovered", name: "Recovered" }],
    });
    expect(retryFetch.calls).toHaveLength(2);

    vi.stubGlobal(
      "fetch",
      createStubFetch([
        createJsonResponse(
          { detail: "Rejected token sntrys_supersecrettoken12345" },
          401,
        ),
      ]),
    );
    await expect(
      action("list_organizations").execute(
        sentryContext("list_organizations", {
          auth: {
            accessToken: "sntrys_supersecrettoken12345",
            baseUrl: "https://sentry.example.com",
          },
        }),
      ),
    ).rejects.toThrow("Sentry API 401: Rejected token [REDACTED]");
  });
});
