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
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("satisfies SDK 0.2.0 schema, manifest safety invariants, and OAuth secret metadata", () => {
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

    const exchangeFields = action("exchange_code_for_token").fields;
    expect(exchangeFields.find((field) => field.key === "code")?.secret).toBe(
      true,
    );
    expect(
      exchangeFields.find((field) => field.key === "codeVerifier")?.secret,
    ).toBe(true);
    expect(
      exchangeFields.find((field) => field.key === "clientSecret")?.secret,
    ).toBe(true);
  });

  it("resolves setup and builds auth and probe auth from dataSource hooks", () => {
    expect(plugin.dataSource).toBeDefined();
    const { host } = sentryContext("list_organizations");
    const resolved = plugin.dataSource?.resolveSetup?.({
      pluginId: plugin.id,
      setupValues: {
        authToken: "  sntry-token  ",
        orgSlug: " acme ",
        projectSlugs: [" api ", "", "worker"],
      },
      host,
    });
    expect(resolved).toEqual({
      accessTokenRef: "sntry-token",
      configuration: {
        orgSlug: "acme",
        projectSlugs: ["api", "worker"],
      },
    });

    const builtAuth = plugin.dataSource?.buildAuth?.({
      pluginId: plugin.id,
      source: {
        sourceType: "sentry",
        accessTokenRef: "sntry-token",
        configuration: { orgSlug: "acme", baseUrl: "https://sentry.io" },
      },
      host,
    });
    expect(builtAuth).toEqual({
      accessToken: "sntry-token",
      orgSlug: "acme",
      baseUrl: "https://sentry.io",
    });

    const probeAuth = plugin.dataSource?.buildProbeAuth?.({
      pluginId: plugin.id,
      persistedSetup: {
        accessTokenRef: "probe-token",
        configuration: { orgSlug: "acme" },
      },
      host,
    });
    expect(probeAuth).toEqual({
      accessToken: "probe-token",
      orgSlug: "acme",
    });
  });

  it("defaults to https://sentry.io when no baseUrl is configured", async () => {
    const fetchStub = createStubFetch([
      createJsonResponse([{ slug: "bitsentry", name: "BitSentry" }]),
    ]);
    vi.stubGlobal("fetch", fetchStub);

    const result = await action("list_organizations").execute(
      sentryContext("list_organizations", {
        auth: { accessToken: "sentry-token" },
      }),
    );

    expect(result).toMatchObject({
      ok: true,
      data: [{ slug: "bitsentry", name: "BitSentry" }],
    });
    expect(fetchStub.calls[0]?.url).toBe(
      "https://sentry.io/api/0/organizations/",
    );
  });

  it("rejects non-HTTPS, malformed, unallowlisted, credentialed, and unexpected-path base URLs", async () => {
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
    ).rejects.toThrow(
      /not in the allowed origins list.*SENTRY_ALLOWED_BASE_URLS/,
    );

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

  it("rejects invalid SENTRY_ALLOWED_BASE_URLS entries using http or unsupported paths", async () => {
    const fetchStub = createStubFetch([]);
    vi.stubGlobal("fetch", fetchStub);

    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "http://sentry.example.com");
    await expect(
      action("list_organizations").execute(sentryContext("list_organizations")),
    ).rejects.toThrow(
      'SENTRY_ALLOWED_BASE_URLS entry "http://sentry.example.com" must use https:.',
    );

    vi.stubEnv(
      "SENTRY_ALLOWED_BASE_URLS",
      "https://sentry.example.com/custom/prefix",
    );
    await expect(
      action("list_organizations").execute(sentryContext("list_organizations")),
    ).rejects.toThrow(
      'SENTRY_ALLOWED_BASE_URLS entry "https://sentry.example.com/custom/prefix" has unsupported path "/custom/prefix"',
    );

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

  it("aborts in-flight requests and rejects pre-aborted or expired deadlines before fetch", async () => {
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

    await expect(
      action("list_issues").execute(
        sentryContext("list_issues", {
          input: { orgSlug: "bitsentry" },
          operation: createTestOperationContext({
            deadlineAt: Date.now() - 100,
          }),
        }),
      ),
    ).rejects.toThrow("Operation deadline exceeded.");

    const abortedController = new AbortController();
    abortedController.abort("user-cancelled");
    await expect(
      action("list_issues").execute(
        sentryContext("list_issues", {
          input: { orgSlug: "bitsentry" },
          operation: createTestOperationContext({
            signal: abortedController.signal,
          }),
        }),
      ),
    ).rejects.toThrow("HTTP request was cancelled.");

    expect(expiredFetch.calls).toHaveLength(0);
  });

  it("validates ISO-8601 since/until dates, refuses search injection, and rejects naive timestamps", async () => {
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
            since: "2026-01-10T08:00:00",
          },
        }),
      ),
    ).rejects.toThrow("since must include a timezone offset");

    await expect(
      action("list_issue_events").execute(
        sentryContext("list_issue_events", {
          input: {
            orgSlug: "bitsentry",
            issueId: "42",
            until: "2026-01-10 08:00",
          },
        }),
      ),
    ).rejects.toThrow("until must include a timezone offset");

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
            issueId: 42,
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
    expect(eventsUrl.pathname).toBe(
      "/api/0/organizations/bitsentry/issues/42/events/",
    );
    expect(eventsUrl.searchParams.get("start")).toBe(
      "2026-01-10T08:00:00.000Z",
    );
    expect(eventsUrl.searchParams.get("end")).toBe("2026-01-11T00:00:00.000Z");
  });

  it("rejects dot-segments and path separators in orgSlug and issueId before fetch", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "sentry.example.com");
    const fetchStub = createStubFetch([]);
    vi.stubGlobal("fetch", fetchStub);

    for (const badOrgSlug of ["..", ".", "acme/../other", "acme/proj"]) {
      await expect(
        action("list_projects").execute(
          sentryContext("list_projects", { input: { orgSlug: badOrgSlug } }),
        ),
      ).rejects.toThrow("orgSlug must be a valid Sentry organization slug.");

      await expect(
        action("list_issues").execute(
          sentryContext("list_issues", { input: { orgSlug: badOrgSlug } }),
        ),
      ).rejects.toThrow("orgSlug must be a valid Sentry organization slug.");
    }

    for (const badIssueId of [
      "..",
      ".",
      "42/../events",
      "42/events",
      -1,
      1.5,
    ]) {
      await expect(
        action("list_issue_events").execute(
          sentryContext("list_issue_events", {
            input: { orgSlug: "acme", issueId: badIssueId },
          }),
        ),
      ).rejects.toThrow("issueId must be a valid Sentry issue ID.");
    }

    expect(fetchStub.calls).toHaveLength(0);
  });

  it("executes query_issues with raw query, cursor, clamped limit, and pagination metadata", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "sentry.example.com");
    const fetchStub = createStubFetch([
      createJsonResponse([{ id: "101", title: "Boom" }], 200, {
        link: '<https://sentry.example.com/api/0/organizations/acme/issues/?cursor=next-page>; rel="next"; results="true"; cursor="next-page"',
      }),
    ]);
    vi.stubGlobal("fetch", fetchStub);

    const result = await action("query_issues").execute(
      sentryContext("query_issues", {
        input: {
          orgSlug: "acme",
          projectIds: ["123", "not-numeric"],
          projectSlugs: ["api"],
          query: "is:unresolved level:error",
          limit: 500,
          cursor: "prev-page",
        },
      }),
    );

    expect(result).toMatchObject({
      ok: true,
      data: {
        issues: [{ id: "101", title: "Boom" }],
        nextCursor: "next-page",
        hasMore: true,
      },
    });
    const url = new URL(fetchStub.calls[0]?.url ?? "");
    expect(url.searchParams.get("query")).toBe("is:unresolved level:error");
    expect(url.searchParams.get("limit")).toBe("100");
    expect(url.searchParams.get("cursor")).toBe("prev-page");
    expect(url.searchParams.getAll("project")).toEqual(["123", "api"]);
  });

  it("forwards cursor, clamps limit, and returns pagination metadata for list_issue_events", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "sentry.example.com");
    const fetchStub = createStubFetch([
      createJsonResponse([{ eventID: "evt-1" }], 200, {
        link: '<https://sentry.example.com/api/0/organizations/acme/issues/42/events/?cursor=evt-next>; rel="next"; results="true"',
      }),
    ]);
    vi.stubGlobal("fetch", fetchStub);

    const result = await action("list_issue_events").execute(
      sentryContext("list_issue_events", {
        input: {
          orgSlug: "acme",
          issueId: "42",
          limit: 0,
          cursor: "evt-prev",
        },
      }),
    );

    expect(result).toMatchObject({
      ok: true,
      data: {
        events: [{ eventID: "evt-1" }],
        nextCursor: "evt-next",
        hasMore: true,
      },
    });
    const url = new URL(fetchStub.calls[0]?.url ?? "");
    expect(url.searchParams.get("limit")).toBe("1");
    expect(url.searchParams.get("cursor")).toBe("evt-prev");
  });

  it("follows Link pagination across organizations and projects without trusting Link hosts", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "sentry.example.com");
    const orgFetch = createStubFetch([
      createJsonResponse([{ slug: "org-1", name: "Org One" }], 200, {
        link: '<https://evil.example.com/api/0/organizations/?query=a,b&cursor=0:100:0>; rel="next"; results="true"; cursor="0:100:0"',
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
        link: '</api/0/organizations/acme/projects/?tags=a,b&cursor=p2>; rel="next"; results="true"',
      }),
      createJsonResponse([{ id: 2, slug: "worker", name: "Worker" }], 200, {
        link: '</api/0/organizations/acme/projects/?cursor=p3>; rel="next"; results="false"',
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
  });

  it("fails pagination on missing cursors, repeated cursors, page cap, and mid-pagination deadline expiry", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "sentry.example.com");

    vi.stubGlobal(
      "fetch",
      createStubFetch([
        createJsonResponse([{ slug: "org-1", name: "Org One" }], 200, {
          link: '<https://sentry.example.com/api/0/organizations/>; rel="next"; results="true"',
        }),
      ]),
    );
    await expect(
      action("list_organizations").execute(sentryContext("list_organizations")),
    ).rejects.toThrow("indicated more results without a next cursor");

    vi.stubGlobal(
      "fetch",
      createStubFetch([
        createJsonResponse([{ slug: "org-1", name: "Org One" }], 200, {
          link: '<https://sentry.example.com/api/0/organizations/?cursor=same>; rel="next"; results="true"; cursor="same"',
        }),
        createJsonResponse([{ slug: "org-2", name: "Org Two" }], 200, {
          link: '<https://sentry.example.com/api/0/organizations/?cursor=same>; rel="next"; results="true"; cursor="same"',
        }),
      ]),
    );
    await expect(
      action("list_organizations").execute(sentryContext("list_organizations")),
    ).rejects.toThrow("pagination returned a repeated cursor");

    let pageCounter = 0;
    const capFetch = createStubFetch(() => {
      pageCounter += 1;
      return createJsonResponse([{ slug: `org-${String(pageCounter)}` }], 200, {
        link: `<https://sentry.example.com/api/0/organizations/?cursor=c${String(pageCounter)}>; rel="next"; results="true"; cursor="c${String(pageCounter)}"`,
      });
    });
    vi.stubGlobal("fetch", capFetch);
    await expect(
      action("list_organizations").execute(sentryContext("list_organizations")),
    ).rejects.toThrow("pagination exceeded maximum of 100 pages");
    expect(capFetch.calls).toHaveLength(100);

    vi.useFakeTimers();
    const startMs = Date.UTC(2026, 0, 10, 12, 0, 0);
    vi.setSystemTime(startMs);
    const expiryFetch = createStubFetch(() => {
      vi.advanceTimersByTime(6_000);
      return createJsonResponse([{ slug: "org-1" }], 200, {
        link: '<https://sentry.example.com/api/0/organizations/?cursor=next>; rel="next"; results="true"; cursor="next"',
      });
    });
    vi.stubGlobal("fetch", expiryFetch);

    await expect(
      action("list_organizations").execute(
        sentryContext("list_organizations", {
          operation: createTestOperationContext({
            deadlineAt: startMs + 5_000,
          }),
        }),
      ),
    ).rejects.toThrow("Operation deadline exceeded.");
    expect(expiryFetch.calls).toHaveLength(1);
  });

  it("builds OAuth authorize URLs", async () => {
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
    const authUrl = new URL(String(readRecord(authorizeResult.data).authUrl));
    expect(authUrl.origin).toBe("https://sentry.example.com");
    expect(authUrl.pathname).toBe("/oauth/authorize/");
    expect(authUrl.searchParams.get("client_id")).toBe("client-1");
    expect(authUrl.searchParams.get("scope")).toBe("org:read project:read");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
  });

  it("exchanges OAuth codes with optional client_secret and never retries OAuth POST requests", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "sentry.example.com");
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
      createJsonResponse({ error: "server_error" }, 503),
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
        scope: "org:read",
      },
    });
    expect(
      new URLSearchParams(exchangeFetch.calls[0]?.body ?? "").get(
        "client_secret",
      ),
    ).toBe("secret-1");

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
    expect(
      new URLSearchParams(exchangeFetch.calls[1]?.body ?? "").has(
        "client_secret",
      ),
    ).toBe(false);
    expect(publicResult).toMatchObject({
      ok: true,
      data: { accessToken: "pkce-token" },
    });
    expect(publicResult.data).not.toHaveProperty("expiresIn");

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
    expect(exchangeFetch.calls).toHaveLength(3);
  });

  it("refreshes OAuth tokens with and without client_secret and formats OAuth error_description", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "sentry.example.com");
    const refreshFetch = createStubFetch([
      createJsonResponse({
        access_token: "fresh-access-token",
        refresh_token: "rotated-refresh-token",
        expires_in: 7200,
        scope: "org:read project:read",
      }),
      createJsonResponse(
        {
          error: "invalid_grant",
          error_description: "Grant has expired",
        },
        429,
        { "retry-after": "0" },
      ),
    ]);
    vi.stubGlobal("fetch", refreshFetch);

    await expect(
      action("refresh_token").execute(
        sentryContext("refresh_token", {
          auth: { baseUrl: "https://sentry.example.com" },
          input: {
            clientId: "client-1",
            clientSecret: "secret-1",
            refreshToken: "old-refresh-token",
          },
        }),
      ),
    ).resolves.toMatchObject({
      ok: true,
      data: {
        accessToken: "fresh-access-token",
        refreshToken: "rotated-refresh-token",
        expiresIn: 7200,
        scope: "org:read project:read",
      },
    });
    const firstBody = new URLSearchParams(refreshFetch.calls[0]?.body ?? "");
    expect(firstBody.get("grant_type")).toBe("refresh_token");
    expect(firstBody.get("client_secret")).toBe("secret-1");
    expect(firstBody.get("refresh_token")).toBe("old-refresh-token");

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
    ).rejects.toThrow("Sentry API 429: invalid_grant: Grant has expired");
    expect(refreshFetch.calls).toHaveLength(2);
    expect(
      new URLSearchParams(refreshFetch.calls[1]?.body ?? "").has(
        "client_secret",
      ),
    ).toBe(false);
  });

  it("redacts accessToken and OAuth secrets echoed in API error bodies", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "sentry.example.com");

    vi.stubGlobal(
      "fetch",
      createStubFetch([
        createJsonResponse(
          { detail: "Rejected token sntrys_supersecrettoken12345" },
          401,
        ),
        createJsonResponse(
          {
            error: "invalid_client",
            error_description:
              "bad secret-alpha code-beta verifier-gamma in payload",
          },
          400,
        ),
        createJsonResponse(
          {
            error: "invalid_grant",
            error_description: "unknown refresh-delta for secret-epsilon",
          },
          400,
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

    await expect(
      action("exchange_code_for_token").execute(
        sentryContext("exchange_code_for_token", {
          auth: { baseUrl: "https://sentry.example.com" },
          input: {
            clientId: "client-1",
            clientSecret: "secret-alpha",
            code: "code-beta",
            redirectUri: "http://127.0.0.1:48174/oauth/sentry/callback",
            codeVerifier: "verifier-gamma",
          },
        }),
      ),
    ).rejects.toThrow(
      "Sentry API 400: invalid_client: bad [REDACTED] [REDACTED] [REDACTED] in payload",
    );

    await expect(
      action("refresh_token").execute(
        sentryContext("refresh_token", {
          auth: { baseUrl: "https://sentry.example.com" },
          input: {
            clientId: "client-1",
            clientSecret: "secret-epsilon",
            refreshToken: "refresh-delta",
          },
        }),
      ),
    ).rejects.toThrow(
      "Sentry API 400: invalid_grant: unknown [REDACTED] for [REDACTED]",
    );
  });

  it("guards malformed JSON, HTML, unexpected shapes, non-JSON HTTP errors, and oversized responses", async () => {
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
        createTextResponse("Bad request: GET /organizations/ echoed", 400),
      ]),
    );
    await expect(
      action("list_organizations").execute(sentryContext("list_organizations")),
    ).rejects.toThrow(/^Sentry API 400: Unknown Sentry API error$/);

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
  });

  it("never shows an access token that has a line break in it", async () => {
    await expect(
      action("list_organizations").execute(
        sentryContext("list_organizations", {
          auth: { accessToken: "wrapped-key\n998877" },
        }),
      ),
    ).rejects.toThrow(/^(?!.*998877).*\[REDACTED\]/s);
  });

  it("names the code when Sentry refuses with an object", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "sentry.example.com");
    vi.stubGlobal(
      "fetch",
      createStubFetch([
        createJsonResponse(
          { detail: { code: "sso-required", message: "Must login via SSO" } },
          403,
        ),
      ]),
    );
    await expect(
      action("list_organizations").execute(sentryContext("list_organizations")),
    ).rejects.toThrow("Sentry API 403: sso-required");
  });

  it("honors Retry-After HTTP-dates and stops after exhausting GET retries on persistent 5xx", async () => {
    vi.stubEnv("SENTRY_ALLOWED_BASE_URLS", "sentry.example.com");
    vi.useFakeTimers();
    const baseMs = Date.UTC(2026, 0, 10, 12, 0, 0);
    vi.setSystemTime(baseMs);

    const httpDateRetry = new Date(baseMs + 2_000).toUTCString();
    const retryFetch = createStubFetch([
      createJsonResponse({ detail: "slow down" }, 429, {
        "retry-after": httpDateRetry,
      }),
      createJsonResponse([{ slug: "recovered", name: "Recovered" }], 200),
    ]);
    vi.stubGlobal("fetch", retryFetch);

    const pending = action("list_organizations").execute(
      sentryContext("list_organizations"),
    );

    await vi.advanceTimersByTimeAsync(1_500);
    expect(retryFetch.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toMatchObject({
      ok: true,
      data: [{ slug: "recovered", name: "Recovered" }],
    });
    expect(retryFetch.calls).toHaveLength(2);

    const failingFetch = createStubFetch(() =>
      createJsonResponse({ detail: "upstream unavailable" }, 503),
    );
    vi.stubGlobal("fetch", failingFetch);

    const failingOutcome = Promise.resolve()
      .then(() =>
        action("list_organizations").execute(
          sentryContext("list_organizations"),
        ),
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    await vi.advanceTimersByTimeAsync(15_000);
    const failure = await failingOutcome;
    expect(failure).toBeInstanceOf(Error);
    expect(failure instanceof Error ? failure.message : "").toContain(
      "Sentry API 503: upstream unavailable",
    );
    expect(failingFetch.calls).toHaveLength(5);
  });
});
