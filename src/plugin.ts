import type {
  DesktopCodePlugin,
  DesktopPluginCodeActionContext,
  DesktopPluginCodeActionHandlerResult,
  DesktopPluginOperationContext,
  DesktopPluginPersistedDataSourceSetup,
  DesktopPluginResolveDataSourceSetupContext,
} from "@bitsentry/plugin-sdk";
import {
  checkOperationDeadline,
  extractJsonErrorField,
  fetchJson,
  parseLinkHeader,
  redactText,
  resolveAllowedBaseUrl,
  type FetchJsonResult,
} from "@bitsentry/plugin-sdk/http";
import { createPkceOAuthActions } from "@bitsentry/plugin-sdk/oauth";
import {
  boundedInteger,
  parseIsoDate,
  readOptionalString,
  readRecord,
  readScalarString,
  readString,
  readStringArray,
  requireRecordArray,
  requireString,
} from "@bitsentry/plugin-sdk/parsers";
import {
  CURRENT_PLUGIN_CONTRACT_VERSION,
  createDataSourceAuthBuilders,
  pluginField,
  pluginSuccess,
} from "@bitsentry/plugin-sdk/runtime";

const SENTRY_DEFAULT_ORIGIN = "https://sentry.io";
const SENTRY_API_PATH = "/api/0";
const SENTRY_ALLOWED_ENV = "SENTRY_ALLOWED_BASE_URLS";
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const PAGINATION_TIMEOUT_MS = 120_000;
const MAX_PAGINATION_PAGES = 100;
const ORG_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ISSUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const ISO_TIME_PART = /[T ]\d{2}:\d{2}/i;
const ISO_TZ_SUFFIX = /(?:Z|[+-]\d{2}:?\d{2})$/i;

function requirePattern(
  value: unknown,
  field: string,
  pattern: RegExp,
  invalidMessage: string,
): string {
  const normalized = readScalarString(value);
  if (normalized.length === 0) {
    throw new Error(`${field} is required.`);
  }
  if (!pattern.test(normalized)) {
    throw new Error(invalidMessage);
  }
  return normalized;
}

function requireOrgSlug(value: unknown): string {
  return requirePattern(
    value,
    "orgSlug",
    ORG_SLUG_PATTERN,
    "orgSlug must be a valid Sentry organization slug.",
  );
}

function readSentryOrigin(auth: Record<string, unknown>): string {
  const rawBase = readOptionalString(auth.apiBase) ?? auth.baseUrl;
  return resolveAllowedBaseUrl(rawBase, {
    defaultBaseUrl: SENTRY_DEFAULT_ORIGIN,
    builtinOrigins: [SENTRY_DEFAULT_ORIGIN],
    envVars: [SENTRY_ALLOWED_ENV],
    allowBareEnvHosts: true,
    preservePath: false,
    allowedPaths: ["/", SENTRY_API_PATH],
    serviceName: "Sentry",
  });
}

function formatSentryFailure(
  result: Extract<FetchJsonResult, { ok: false }>,
  secrets: readonly string[],
): string {
  if (result.status === 0 || (result.status >= 200 && result.status < 300)) {
    return redactText(result.error, { secrets });
  }
  const detail =
    extractJsonErrorField(result.bodyText, {
      combineOAuthError: true,
      secrets,
    }) ??
    /"detail"\s*:\s*\{\s*"code"\s*:\s*"([a-z-]{1,60})"/.exec(
      result.bodyText ?? "",
    )?.[1];
  return `Sentry API ${String(result.status)}: ${detail ?? "Unknown Sentry API error"}`;
}

function parseNextCursor(linkHeader: string | null): {
  nextCursor?: string;
  hasMore: boolean;
} {
  const next = parseLinkHeader(linkHeader).find((entry) =>
    entry.rels.includes("next"),
  );
  if (next === undefined) {
    return { hasMore: false };
  }
  let resultsParam = "";
  if (Object.hasOwn(next.params, "results")) {
    resultsParam = next.params.results;
  }
  const hasMore = resultsParam.toLowerCase() === "true";
  let cursor = readOptionalString(next.params.cursor);
  if (cursor === undefined) {
    try {
      cursor = readOptionalString(
        new URL(next.url, "https://placeholder.invalid").searchParams.get(
          "cursor",
        ),
      );
    } catch {
      cursor = undefined;
    }
  }
  return cursor === undefined ? { hasMore } : { nextCursor: cursor, hasMore };
}

function parseOptionalIsoDate(
  value: unknown,
  fieldName: string,
): Date | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "string" && value.trim().length === 0) {
    return undefined;
  }
  const parsed = parseIsoDate(value);
  if (parsed === undefined) {
    throw new Error(`${fieldName} must be a valid ISO-8601 date or timestamp.`);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (ISO_TIME_PART.test(trimmed) && !ISO_TZ_SUFFIX.test(trimmed)) {
      throw new Error(
        `${fieldName} must include a timezone offset (for example 2026-01-10T08:00:00Z).`,
      );
    }
  }
  return parsed;
}

function validateDateRange(
  since: unknown,
  until: unknown,
): {
  sinceIso?: string;
  untilIso?: string;
} {
  const sinceDate = parseOptionalIsoDate(since, "since");
  const untilDate = parseOptionalIsoDate(until, "until");
  if (
    sinceDate !== undefined &&
    untilDate !== undefined &&
    sinceDate.getTime() > untilDate.getTime()
  ) {
    throw new Error("since must be earlier than or equal to until.");
  }
  return {
    sinceIso: sinceDate?.toISOString(),
    untilIso: untilDate?.toISOString(),
  };
}

async function sentryGet(
  url: string,
  accessToken: string,
  label: string,
  operation?: DesktopPluginOperationContext,
): Promise<{ headers: Headers; data: unknown }> {
  const preflight = checkOperationDeadline(operation);
  if (preflight !== undefined) {
    throw new Error(preflight.message);
  }
  const result = await fetchJson(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
    operation,
    maxRetries: 4,
    maxBackoffMs: 30_000,
    secrets: [accessToken],
    label,
  });
  if (!result.ok) {
    throw new Error(formatSentryFailure(result, [accessToken]));
  }
  return { headers: result.headers, data: result.data };
}

async function fetchPaginatedRecords(
  baseUrl: URL,
  accessToken: string,
  label: string,
  operation?: DesktopPluginOperationContext,
): Promise<Record<string, unknown>[]> {
  let pageOp: DesktopPluginOperationContext = {
    ...operation,
    deadlineAt: Date.now() + PAGINATION_TIMEOUT_MS,
  };
  if (
    operation?.deadlineAt !== undefined &&
    Number.isFinite(operation.deadlineAt)
  ) {
    pageOp = operation;
  }
  const records: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;

  for (let page = 1; page <= MAX_PAGINATION_PAGES; page += 1) {
    const pageUrl = new URL(baseUrl.toString());
    if (cursor !== undefined) {
      pageUrl.searchParams.set("cursor", cursor);
    }
    const response = await sentryGet(
      pageUrl.toString(),
      accessToken,
      label,
      pageOp,
    );
    records.push(...requireRecordArray(response.data, `${label} response`));
    const next = parseNextCursor(response.headers.get("link"));
    if (!next.hasMore) {
      return records;
    }
    if (next.nextCursor === undefined) {
      throw new Error(
        `${label} pagination indicated more results without a next cursor.`,
      );
    }
    if (seen.has(next.nextCursor)) {
      throw new Error(`${label} pagination returned a repeated cursor.`);
    }
    seen.add(next.nextCursor);
    cursor = next.nextCursor;
  }
  throw new Error(
    `${label} pagination exceeded maximum of ${String(MAX_PAGINATION_PAGES)} pages.`,
  );
}

async function listOrganizations(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const token = requireString(context.auth.accessToken, "accessToken");
  const records = await fetchPaginatedRecords(
    new URL(
      `${readSentryOrigin(context.auth)}${SENTRY_API_PATH}/organizations/`,
    ),
    token,
    "Sentry organizations",
    context.operation,
  );
  const organizations = records.map((item) => {
    const slug = readString(item.slug, readScalarString(item.id));
    return { slug, name: readString(item.name, slug) };
  });
  return pluginSuccess(
    `Fetched ${String(organizations.length)} Sentry organizations.`,
    organizations,
  );
}

async function listProjects(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const token = requireString(context.auth.accessToken, "accessToken");
  const orgSlug = requireOrgSlug(context.input.orgSlug);
  const records = await fetchPaginatedRecords(
    new URL(
      `${readSentryOrigin(context.auth)}${SENTRY_API_PATH}/organizations/${encodeURIComponent(orgSlug)}/projects/`,
    ),
    token,
    "Sentry projects",
    context.operation,
  );
  const projects = records.map((item) => {
    const id = readScalarString(item.id);
    const slug = readString(item.slug, id);
    return {
      id,
      slug,
      name: readString(item.name, slug),
      organizationId: orgSlug,
    };
  });
  return pluginSuccess(
    `Fetched ${String(projects.length)} Sentry projects.`,
    projects,
  );
}

async function fetchIssues(
  context: DesktopPluginCodeActionContext,
  queryOverride: string,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const token = requireString(context.auth.accessToken, "accessToken");
  const orgSlug = requireOrgSlug(context.input.orgSlug);
  const url = new URL(
    `${readSentryOrigin(context.auth)}${SENTRY_API_PATH}/organizations/${encodeURIComponent(orgSlug)}/issues/`,
  );
  url.searchParams.set(
    "limit",
    String(boundedInteger(context.input.limit, DEFAULT_LIMIT, MAX_LIMIT)),
  );
  const cursor = readOptionalString(context.input.cursor);
  if (cursor !== undefined) {
    url.searchParams.set("cursor", cursor);
  }
  for (const id of readStringArray(context.input.projectIds)) {
    if (/^\d+$/.test(id)) {
      url.searchParams.append("project", id);
    }
  }
  for (const slug of readStringArray(context.input.projectSlugs)) {
    url.searchParams.append("project", slug);
  }
  const normalizedQuery = readOptionalString(queryOverride);
  if (normalizedQuery !== undefined) {
    url.searchParams.set("query", normalizedQuery);
  }
  const response = await sentryGet(
    url.toString(),
    token,
    "Sentry issues",
    context.operation,
  );
  const issues = requireRecordArray(response.data, "Sentry issues response");
  const page = parseNextCursor(response.headers.get("link"));
  return pluginSuccess(`Fetched ${String(issues.length)} Sentry issues.`, {
    issues,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
  });
}

async function listIssues(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const { sinceIso, untilIso } = validateDateRange(
    context.input.since,
    context.input.until,
  );
  const clauses: string[] = [];
  if (sinceIso !== undefined) {
    clauses.push(`lastSeen:>=${sinceIso}`);
  }
  if (untilIso !== undefined) {
    clauses.push(`lastSeen:<=${untilIso}`);
  }
  return fetchIssues(context, clauses.join(" "));
}

async function listIssueEvents(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const token = requireString(context.auth.accessToken, "accessToken");
  const orgSlug = requireOrgSlug(context.input.orgSlug);
  const issueId = requirePattern(
    context.input.issueId,
    "issueId",
    ISSUE_ID_PATTERN,
    "issueId must be a valid Sentry issue ID.",
  );
  const { sinceIso, untilIso } = validateDateRange(
    context.input.since,
    context.input.until,
  );
  const url = new URL(
    `${readSentryOrigin(context.auth)}${SENTRY_API_PATH}/organizations/${encodeURIComponent(orgSlug)}/issues/${encodeURIComponent(issueId)}/events/`,
  );
  url.searchParams.set(
    "limit",
    String(boundedInteger(context.input.limit, DEFAULT_LIMIT, MAX_LIMIT)),
  );
  const cursor = readOptionalString(context.input.cursor);
  if (cursor !== undefined) {
    url.searchParams.set("cursor", cursor);
  }
  if (sinceIso !== undefined) {
    url.searchParams.set("start", sinceIso);
  }
  if (untilIso !== undefined) {
    url.searchParams.set("end", untilIso);
  }
  const response = await sentryGet(
    url.toString(),
    token,
    "Sentry issue events",
    context.operation,
  );
  const events = requireRecordArray(
    response.data,
    "Sentry issue events response",
  );
  const page = parseNextCursor(response.headers.get("link"));
  return pluginSuccess(`Fetched ${String(events.length)} Sentry events.`, {
    events,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
  });
}

function resolveSetup(
  context: DesktopPluginResolveDataSourceSetupContext,
): DesktopPluginPersistedDataSourceSetup {
  const values = readRecord(context.setupValues);
  const orgSlug = readOptionalString(values.orgSlug);
  const projectSlugs = readStringArray(values.projectSlugs);
  const configuration: Record<string, unknown> = {};
  if (orgSlug !== undefined) {
    configuration.orgSlug = orgSlug;
  }
  if (projectSlugs.length > 0) {
    configuration.projectSlugs = projectSlugs;
  }
  return {
    accessTokenRef: readOptionalString(values.authToken),
    configuration,
  };
}

const orgSlugField = pluginField("orgSlug", "Organization slug", {
  required: true,
});
const projectFilterFields = [
  pluginField("projectIds", "Project IDs", {
    type: "string_array",
    defaultValue: [],
  }),
  pluginField("projectSlugs", "Project slugs", {
    type: "string_array",
    defaultValue: [],
  }),
];
const limitField = pluginField("limit", "Limit", {
  type: "number",
  defaultValue: DEFAULT_LIMIT,
});
const cursorField = pluginField("cursor", "Cursor");
const dateRangeFields = [
  pluginField("since", "Since"),
  pluginField("until", "Until"),
];

const plugin: DesktopCodePlugin = {
  type: "data_source",
  id: "sentry",
  name: "Sentry",
  version: "0.1.0",
  description: "Queries Sentry organizations, projects, issues, and events.",
  metadata: {
    contractVersion: CURRENT_PLUGIN_CONTRACT_VERSION,
    dataSource: {
      sourceType: "sentry",
      setupFields: [
        {
          key: "authToken",
          label: "Sentry auth token",
          description: "User auth token or OAuth access token for Sentry.",
          required: true,
          control: "password",
        },
        {
          key: "orgSlug",
          label: "Organization slug",
          placeholder: "acme",
          required: true,
          control: "text",
        },
        {
          key: "projectSlugs",
          label: "Project slugs",
          placeholder: "api\nworker",
          required: false,
          control: "multiline_list",
        },
      ],
      oauth: {
        envClientIdName: "SENTRY_CLIENT_ID",
        envClientSecretName: "SENTRY_CLIENT_SECRET",
        envRedirectUriName: "SENTRY_REDIRECT_URI",
        defaultRedirectUri: "http://127.0.0.1:48174/oauth/sentry/callback",
        scopes: ["org:read", "project:read", "event:read"],
        publicClient: false,
      },
    },
  },
  dataSource: {
    resolveSetup,
    ...createDataSourceAuthBuilders((accessTokenRef, configuration) => {
      const auth: Record<string, unknown> = { ...readRecord(configuration) };
      const accessToken = readOptionalString(accessTokenRef);
      if (accessToken !== undefined) {
        auth.accessToken = accessToken;
      }
      return auth;
    }),
    probeProjectIdentity: "slug",
  },
  auth: {
    fields: [
      pluginField("accessToken", "Sentry access token", { secret: true }),
      pluginField("baseUrl", "Sentry base URL"),
    ],
  },
  actions: [
    ...createPkceOAuthActions({
      providerName: "Sentry",
      resolveAuthorizeUrl: (auth) =>
        `${readSentryOrigin(auth)}/oauth/authorize/`,
      resolveTokenUrl: (auth) => `${readSentryOrigin(auth)}/oauth/token/`,
      formatError: formatSentryFailure,
    }),
    {
      id: "list_organizations",
      title: "List Sentry organizations",
      description: "List organizations accessible to the Sentry token.",
      riskLevel: "read",
      fields: [],
      execute: listOrganizations,
    },
    {
      id: "list_projects",
      title: "List Sentry projects",
      description: "List projects for a Sentry organization.",
      riskLevel: "read",
      fields: [orgSlugField],
      execute: listProjects,
    },
    {
      id: "query_issues",
      title: "Query Sentry issues",
      description: "Query issues for one or more Sentry projects.",
      riskLevel: "read",
      fields: [
        orgSlugField,
        ...projectFilterFields,
        pluginField("query", "Query", { defaultValue: "" }),
        limitField,
        cursorField,
      ],
      execute: (context) =>
        fetchIssues(context, readString(context.input.query)),
    },
    {
      id: "list_issues",
      title: "List Sentry issues",
      description: "List issues bounded by last-seen timestamps.",
      riskLevel: "read",
      fields: [
        orgSlugField,
        ...projectFilterFields,
        limitField,
        cursorField,
        ...dateRangeFields,
      ],
      execute: listIssues,
    },
    {
      id: "list_issue_events",
      title: "List Sentry issue events",
      description: "List events for a Sentry issue.",
      riskLevel: "read",
      fields: [
        orgSlugField,
        pluginField("issueId", "Issue ID", { required: true }),
        limitField,
        cursorField,
        ...dateRangeFields,
      ],
      execute: listIssueEvents,
    },
  ],
};

export { plugin };
export default plugin;
