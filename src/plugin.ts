import {
  CURRENT_PLUGIN_CONTRACT_VERSION,
  pluginSuccess,
  type DesktopCodePlugin,
  type DesktopPluginBuildDataSourceAuthContext,
  type DesktopPluginBuildDataSourceProbeAuthContext,
  type DesktopPluginCodeActionContext,
  type DesktopPluginCodeActionHandlerResult,
  type DesktopPluginOperationContext,
  type DesktopPluginPersistedDataSourceSetup,
  type DesktopPluginResolveDataSourceSetupContext,
} from "@bitsentry/plugin-sdk";
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_MAX_BODY_BYTES,
  fetchJson,
  parseAllowedBaseUrls,
  parseJsonSafely,
  validateBaseUrl,
  type FetchJsonResult,
} from "@bitsentry/plugin-sdk/http";
import {
  boundedInteger,
  isPlainRecord,
  parseIsoDate,
  readOptionalString,
  readRecord,
  readString,
  readStringArray,
  requireString,
} from "@bitsentry/plugin-sdk/parsers";

const SENTRY_DEFAULT_ORIGIN = "https://sentry.io";
const SENTRY_API_PATH = "/api/0";
const DEFAULT_ISSUES_LIMIT = 50;
const DEFAULT_EVENTS_LIMIT = 50;
const MAX_ISSUES_LIMIT = 100;
const MAX_EVENTS_LIMIT = 100;
const SENTRY_ALLOWED_BASE_URLS_ENV = "SENTRY_ALLOWED_BASE_URLS";
const SENTRY_REQUEST_TIMEOUT_MS = DEFAULT_HTTP_TIMEOUT_MS;
const PAGINATION_TIMEOUT_MS = 120_000;
const DEFAULT_GET_MAX_RETRIES = 4;
const SENTRY_BASE_BACKOFF_MS = 250;
const SENTRY_MAX_BACKOFF_MS = 30_000;
const MAX_PAGINATION_PAGES = 100;
const MAX_ERROR_DETAIL_CHARS = 300;
const ORG_SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ISSUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const ISO_TIME_PART_PATTERN = /[T ]\d{2}:\d{2}/i;
const ISO_TIMEZONE_SUFFIX_PATTERN = /(?:Z|[+-]\d{2}:?\d{2})$/i;
const LINK_PLACEHOLDER_ORIGIN = "https://placeholder.invalid";
const LINK_RESULTS_PATTERN = /results="([^"]+)"/i;
const LINK_CURSOR_PATTERN = /cursor="([^"]+)"/i;
const LINK_SEGMENT_PATTERN = /^<([^>]+)>(.*)$/;
const LINK_NEXT_PATTERN = /rel="next"/i;

type SentryRequestOptions = {
  url: string;
  method?: "GET" | "POST";
  headers?: HeadersInit;
  body?: string;
  operation?: DesktopPluginOperationContext;
  secrets?: readonly string[];
  label: string;
  maxRetries?: number;
};

type SentryJsonResponse = {
  status: number;
  headers: Headers;
  data: unknown;
};

type SentryPageCursor = {
  nextCursor?: string;
  hasMore: boolean;
};

type ValidatedDateRange = {
  sinceIso?: string;
  untilIso?: string;
};

function readIdString(value: unknown, fallback = ""): string {
  const text = readOptionalString(value);
  if (text !== undefined) {
    return text;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  return fallback;
}

function requireOrgSlug(value: unknown): string {
  const orgSlug = requireString(value, "orgSlug");
  if (!ORG_SLUG_PATTERN.test(orgSlug)) {
    throw new Error("orgSlug must be a valid Sentry organization slug.");
  }

  return orgSlug;
}

function requireIssueId(value: unknown): string {
  const issueId = readIdString(value);
  if (issueId.length === 0) {
    throw new Error("issueId is required.");
  }

  if (!ISSUE_ID_PATTERN.test(issueId)) {
    throw new Error("issueId must be a valid Sentry issue ID.");
  }

  return issueId;
}

function readSentryAllowedBaseUrlsEnv(): string {
  if (typeof process === "undefined") {
    return "";
  }

  return readString(process.env[SENTRY_ALLOWED_BASE_URLS_ENV]);
}

function normalizeAllowedBaseUrlInput(rawEntry: string): string {
  const trimmed = rawEntry.trim();
  if (trimmed.length === 0) {
    return "";
  }

  if (trimmed.includes("://")) {
    return trimmed;
  }

  return `https://${trimmed}`;
}

function readAllowedSentryOrigins(): string[] {
  const rawEnv = readSentryAllowedBaseUrlsEnv();
  const normalizedEntries = rawEnv
    .split(",")
    .map(normalizeAllowedBaseUrlInput)
    .filter((entry) => entry.length > 0);
  const parsedAllowed = parseAllowedBaseUrls(normalizedEntries.join(","), [
    SENTRY_DEFAULT_ORIGIN,
  ]);
  const origins = new Set<string>([SENTRY_DEFAULT_ORIGIN]);

  for (const entry of parsedAllowed) {
    const parsed = new URL(entry);
    if (parsed.protocol !== "https:") {
      throw new Error(
        `${SENTRY_ALLOWED_BASE_URLS_ENV} entry "${entry}" must use https:.`,
      );
    }

    const cleanPath = parsed.pathname.replace(/\/+$/, "") || "/";
    if (cleanPath !== "/" && cleanPath !== SENTRY_API_PATH) {
      throw new Error(
        `${SENTRY_ALLOWED_BASE_URLS_ENV} entry "${entry}" has unsupported path "${cleanPath}"; use the host root or ${SENTRY_API_PATH}.`,
      );
    }

    origins.add(parsed.origin);
  }

  return [...origins];
}

function readSentryOrigin(auth: Record<string, unknown>): string {
  const configured =
    readOptionalString(auth.apiBase) ?? readOptionalString(auth.baseUrl);
  if (configured === undefined) {
    return SENTRY_DEFAULT_ORIGIN;
  }

  let parsed: URL;
  try {
    parsed = validateBaseUrl(configured, {
      allowedOrigins: readAllowedSentryOrigins(),
      allowHttp: false,
      preservePath: true,
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("not in the allowed origins list")
    ) {
      throw new Error(
        `${error.message} Set ${SENTRY_ALLOWED_BASE_URLS_ENV} to allow this Sentry host.`,
        { cause: error },
      );
    }

    throw error;
  }

  if (parsed.pathname !== "/" && parsed.pathname !== SENTRY_API_PATH) {
    throw new Error(
      `Sentry base URL path "${parsed.pathname}" is not supported; use the host root or ${SENTRY_API_PATH}.`,
    );
  }

  return parsed.origin;
}

function readApiBase(auth: Record<string, unknown>): string {
  return `${readSentryOrigin(auth)}${SENTRY_API_PATH}`;
}

function readWebBase(auth: Record<string, unknown>): string {
  return readSentryOrigin(auth);
}

function buildOAuthUrl(
  auth: Record<string, unknown>,
  pathname: string,
): string {
  const url = new URL(pathname, `${readWebBase(auth)}/`);
  return url.toString();
}

function authHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };
}

function requireRecordArray(
  payload: unknown,
  label: string,
): Record<string, unknown>[] {
  if (!Array.isArray(payload)) {
    throw new Error(`Expected ${label} response to be a JSON array.`);
  }

  const records: Record<string, unknown>[] = [];
  for (const item of payload) {
    if (!isPlainRecord(item)) {
      throw new Error(
        `Expected every item in ${label} response to be a JSON object.`,
      );
    }

    records.push(item);
  }

  return records;
}

function resolveSentryErrorSourceSetup(
  context: DesktopPluginResolveDataSourceSetupContext,
): DesktopPluginPersistedDataSourceSetup {
  const setupValues = readRecord(context.setupValues);
  const authToken = readOptionalString(setupValues.authToken);
  const orgSlug = readOptionalString(setupValues.orgSlug);
  const projectSlugs = readStringArray(setupValues.projectSlugs);
  const configuration: Record<string, unknown> = {};
  if (orgSlug !== undefined) {
    configuration.orgSlug = orgSlug;
  }
  if (projectSlugs.length > 0) {
    configuration.projectSlugs = projectSlugs;
  }

  return {
    accessTokenRef: authToken,
    configuration,
  };
}

function buildSentryErrorSourceAuthFromParts(
  accessTokenRef: unknown,
  configuration: unknown,
): Record<string, unknown> {
  const config = readRecord(configuration);
  const auth: Record<string, unknown> = { ...config };
  const accessToken = readOptionalString(accessTokenRef);
  if (accessToken !== undefined) {
    auth.accessToken = accessToken;
  }

  return auth;
}

function buildSentryErrorSourceAuth(
  context: DesktopPluginBuildDataSourceAuthContext,
): Record<string, unknown> {
  const source = readRecord(context.source);
  return buildSentryErrorSourceAuthFromParts(
    source.accessTokenRef,
    source.configuration,
  );
}

function buildSentryErrorSourceProbeAuth(
  context: DesktopPluginBuildDataSourceProbeAuthContext,
): Record<string, unknown> {
  const persistedSetup = readRecord(context.persistedSetup);
  return buildSentryErrorSourceAuthFromParts(
    persistedSetup.accessTokenRef,
    persistedSetup.configuration,
  );
}

function extractSentryErrorDetail(
  bodyText: string | undefined,
): string | undefined {
  if (bodyText === undefined || bodyText.length === 0) {
    return undefined;
  }

  const parsed = parseJsonSafely(bodyText, "Sentry error response");
  if (!parsed.ok || !isPlainRecord(parsed.value)) {
    return undefined;
  }

  const detail = readOptionalString(parsed.value.detail);
  const errorCode = readOptionalString(parsed.value.error);
  const errorDescription = readOptionalString(parsed.value.error_description);
  let rawDetail = detail;
  if (rawDetail === undefined) {
    if (errorCode !== undefined && errorDescription !== undefined) {
      rawDetail = `${errorCode}: ${errorDescription}`;
    } else {
      rawDetail = errorDescription ?? errorCode;
    }
  }
  if (rawDetail === undefined) {
    return undefined;
  }

  const collapsed = rawDetail.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_ERROR_DETAIL_CHARS) {
    return collapsed;
  }

  return `${collapsed.slice(0, MAX_ERROR_DETAIL_CHARS)}...`;
}

function formatSentryFailure(
  result: Extract<FetchJsonResult, { ok: false }>,
): string {
  if (result.status === 0 || (result.status >= 200 && result.status < 300)) {
    return result.error;
  }

  const detail = extractSentryErrorDetail(result.bodyText);
  if (detail !== undefined) {
    return `Sentry API ${String(result.status)}: ${detail}`;
  }

  const normalizedError = result.error.replace(/^HTTP\s+/i, "");
  return `Sentry API ${normalizedError}`;
}

function getLinkMatchValue(
  segment: string,
  pattern: RegExp,
): string | undefined {
  const match = pattern.exec(segment);
  const value = match?.[1];
  if (typeof value === "string" && value.length > 0) {
    return value;
  }

  return undefined;
}

function withOptionalNextCursor(
  cursor: string | null | undefined,
  hasMore: boolean,
): SentryPageCursor {
  if (cursor !== null && cursor !== undefined && cursor.length > 0) {
    return { nextCursor: cursor, hasMore };
  }

  return { hasMore };
}

function splitLinkSegment(
  segment: string,
): { targetUrl: string; params: string } | undefined {
  const match = LINK_SEGMENT_PATTERN.exec(segment);
  const targetUrl = match?.[1];
  const params = match?.[2];
  if (
    typeof targetUrl !== "string" ||
    targetUrl.length === 0 ||
    typeof params !== "string"
  ) {
    return undefined;
  }

  return { targetUrl, params };
}

function parseCursorFromLinkUrl(
  targetUrl: string,
  hasMore: boolean,
): SentryPageCursor {
  try {
    return withOptionalNextCursor(
      new URL(targetUrl, LINK_PLACEHOLDER_ORIGIN).searchParams.get("cursor"),
      hasMore,
    );
  } catch {
    return { hasMore };
  }
}

function parseCursorFromLinkSegment(
  targetUrl: string,
  params: string,
): SentryPageCursor {
  const hasMore =
    getLinkMatchValue(params, LINK_RESULTS_PATTERN)?.toLowerCase() === "true";
  const cursor = getLinkMatchValue(params, LINK_CURSOR_PATTERN);
  if (cursor !== undefined) {
    return { nextCursor: cursor, hasMore };
  }

  return parseCursorFromLinkUrl(targetUrl, hasMore);
}

function parseNextCursor(linkHeader: string | null): SentryPageCursor {
  if (linkHeader === null || linkHeader.length === 0) {
    return { hasMore: false };
  }

  const segments = linkHeader.split(/,(?=\s*<)/).map((part) => part.trim());
  for (const segment of segments) {
    const parsed = splitLinkSegment(segment);
    if (parsed !== undefined && LINK_NEXT_PATTERN.test(parsed.params)) {
      return parseCursorFromLinkSegment(parsed.targetUrl, parsed.params);
    }
  }

  return { hasMore: false };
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
    if (
      ISO_TIME_PART_PATTERN.test(trimmed) &&
      !ISO_TIMEZONE_SUFFIX_PATTERN.test(trimmed)
    ) {
      throw new Error(
        `${fieldName} must include a timezone offset (for example 2026-01-10T08:00:00Z).`,
      );
    }
  }

  return parsed;
}

function validateDateRange(since: unknown, until: unknown): ValidatedDateRange {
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

function buildLastSeenQuery(since: unknown, until: unknown): string {
  const { sinceIso, untilIso } = validateDateRange(since, until);
  const clauses: string[] = [];
  if (sinceIso !== undefined) {
    clauses.push(`lastSeen:>=${sinceIso}`);
  }
  if (untilIso !== undefined) {
    clauses.push(`lastSeen:<=${untilIso}`);
  }

  return clauses.join(" ");
}

function buildIssuesUrl(params: {
  apiBase: string;
  orgSlug: string;
  projectIds: unknown;
  projectSlugs: unknown;
  cursor: unknown;
  limit: number;
  query: unknown;
}): URL {
  const url = new URL(
    `${params.apiBase}/organizations/${encodeURIComponent(params.orgSlug)}/issues/`,
  );
  url.searchParams.set("limit", String(params.limit));

  const normalizedCursor = readOptionalString(params.cursor);
  if (normalizedCursor !== undefined) {
    url.searchParams.set("cursor", normalizedCursor);
  }

  for (const projectId of readStringArray(params.projectIds)) {
    if (/^\d+$/.test(projectId)) {
      url.searchParams.append("project", projectId);
    }
  }

  for (const projectSlug of readStringArray(params.projectSlugs)) {
    url.searchParams.append("project", projectSlug);
  }

  const normalizedQuery = readOptionalString(params.query);
  if (normalizedQuery !== undefined) {
    url.searchParams.set("query", normalizedQuery);
  }

  return url;
}

function isTimeoutErrorLike(reason: unknown): boolean {
  return (
    (reason instanceof DOMException || reason instanceof Error) &&
    reason.name === "TimeoutError"
  );
}

function assertWithinDeadline(
  operation: DesktopPluginOperationContext | undefined,
): void {
  if (operation?.signal?.aborted === true) {
    if (isTimeoutErrorLike(operation.signal.reason)) {
      throw new Error("Operation deadline exceeded.");
    }

    throw new Error("HTTP request was cancelled.");
  }

  if (
    operation?.deadlineAt !== undefined &&
    Number.isFinite(operation.deadlineAt) &&
    operation.deadlineAt <= Date.now()
  ) {
    throw new Error("Operation deadline exceeded.");
  }
}

function createPaginationOperation(
  operation: DesktopPluginOperationContext | undefined,
): DesktopPluginOperationContext {
  if (
    operation?.deadlineAt !== undefined &&
    Number.isFinite(operation.deadlineAt)
  ) {
    return operation;
  }

  return {
    ...operation,
    deadlineAt: Date.now() + PAGINATION_TIMEOUT_MS,
  };
}

async function requestSentryJson(
  options: SentryRequestOptions,
): Promise<SentryJsonResponse> {
  assertWithinDeadline(options.operation);

  const method = options.method ?? "GET";
  const maxRetries =
    method === "GET" ? (options.maxRetries ?? DEFAULT_GET_MAX_RETRIES) : 0;
  const result = await fetchJson(options.url, {
    method,
    headers: options.headers,
    body: options.body,
    operation: options.operation,
    timeoutMs: SENTRY_REQUEST_TIMEOUT_MS,
    maxBytes: DEFAULT_MAX_BODY_BYTES,
    maxRetries,
    baseBackoffMs: SENTRY_BASE_BACKOFF_MS,
    maxBackoffMs: SENTRY_MAX_BACKOFF_MS,
    secrets: options.secrets,
    label: options.label,
  });

  if (!result.ok) {
    throw new Error(formatSentryFailure(result));
  }

  return {
    status: result.status,
    headers: result.headers,
    data: result.data,
  };
}

async function fetchPaginatedSentryRecords(params: {
  baseUrl: URL;
  accessToken: string;
  operation: DesktopPluginOperationContext | undefined;
  label: string;
}): Promise<Record<string, unknown>[]> {
  const pageOperation = createPaginationOperation(params.operation);
  const records: Record<string, unknown>[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let page = 1; page <= MAX_PAGINATION_PAGES; page += 1) {
    assertWithinDeadline(pageOperation);

    const pageUrl = new URL(params.baseUrl.toString());
    if (cursor !== undefined) {
      pageUrl.searchParams.set("cursor", cursor);
    }

    const response = await requestSentryJson({
      url: pageUrl.toString(),
      headers: authHeaders(params.accessToken),
      operation: pageOperation,
      secrets: [params.accessToken],
      label: params.label,
    });
    records.push(...requireRecordArray(response.data, params.label));

    const nextPage = parseNextCursor(response.headers.get("link"));
    if (!nextPage.hasMore) {
      return records;
    }

    if (nextPage.nextCursor === undefined) {
      throw new Error(
        `${params.label} pagination indicated more results without a next cursor.`,
      );
    }

    if (seenCursors.has(nextPage.nextCursor)) {
      throw new Error(`${params.label} pagination returned a repeated cursor.`);
    }

    seenCursors.add(nextPage.nextCursor);
    cursor = nextPage.nextCursor;
  }

  throw new Error(
    `${params.label} pagination exceeded maximum of ${String(MAX_PAGINATION_PAGES)} pages.`,
  );
}

function normalizeTokenResponse(payload: unknown): {
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  scope?: string;
} {
  if (!isPlainRecord(payload)) {
    throw new Error("Sentry OAuth response must be a JSON object.");
  }

  const accessToken = readOptionalString(payload.access_token);
  if (accessToken === undefined) {
    throw new Error("Sentry OAuth response did not include an access token.");
  }

  const response: {
    accessToken: string;
    refreshToken?: string;
    expiresIn?: number;
    scope?: string;
  } = { accessToken };

  const refreshToken = readOptionalString(payload.refresh_token);
  if (refreshToken !== undefined) {
    response.refreshToken = refreshToken;
  }

  if (
    typeof payload.expires_in === "number" &&
    Number.isFinite(payload.expires_in) &&
    payload.expires_in >= 0
  ) {
    response.expiresIn = payload.expires_in;
  }

  const scope = readOptionalString(payload.scope);
  if (scope !== undefined) {
    response.scope = scope;
  }

  return response;
}

function collectSecrets(values: readonly (string | undefined)[]): string[] {
  return values.filter(
    (value): value is string => value !== undefined && value.length > 0,
  );
}

function buildAuthorizeUrl(
  context: DesktopPluginCodeActionContext,
): DesktopPluginCodeActionHandlerResult {
  const { auth, input } = context;
  const url = new URL(buildOAuthUrl(auth, "/oauth/authorize/"));
  url.searchParams.set("client_id", requireString(input.clientId, "clientId"));
  url.searchParams.set("response_type", "code");
  url.searchParams.set(
    "redirect_uri",
    requireString(input.redirectUri, "redirectUri"),
  );
  url.searchParams.set("scope", readStringArray(input.scopes).join(" "));
  url.searchParams.set("state", requireString(input.state, "state"));
  url.searchParams.set(
    "code_challenge",
    requireString(input.codeChallenge, "codeChallenge"),
  );
  url.searchParams.set("code_challenge_method", "S256");

  return pluginSuccess("Built Sentry OAuth authorize URL.", {
    authUrl: url.toString(),
  });
}

async function exchangeCodeForToken(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const { auth, input, operation } = context;
  const clientId = requireString(input.clientId, "clientId");
  const clientSecret = readOptionalString(input.clientSecret);
  const code = requireString(input.code, "code");
  const redirectUri = requireString(input.redirectUri, "redirectUri");
  const codeVerifier = requireString(input.codeVerifier, "codeVerifier");

  const payload = new URLSearchParams({
    client_id: clientId,
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });
  if (clientSecret !== undefined) {
    payload.set("client_secret", clientSecret);
  }

  const response = await requestSentryJson({
    url: buildOAuthUrl(auth, "/oauth/token/"),
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: payload.toString(),
    operation,
    maxRetries: 0,
    secrets: collectSecrets([clientSecret, code, codeVerifier]),
    label: "Sentry OAuth token exchange",
  });

  return pluginSuccess(
    "Exchanged Sentry OAuth code.",
    normalizeTokenResponse(response.data),
  );
}

async function refreshToken(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const { auth, input, operation } = context;
  const clientId = requireString(input.clientId, "clientId");
  const clientSecret = readOptionalString(input.clientSecret);
  const refreshTokenValue = requireString(input.refreshToken, "refreshToken");

  const payload = new URLSearchParams({
    client_id: clientId,
    grant_type: "refresh_token",
    refresh_token: refreshTokenValue,
  });
  if (clientSecret !== undefined) {
    payload.set("client_secret", clientSecret);
  }

  const response = await requestSentryJson({
    url: buildOAuthUrl(auth, "/oauth/token/"),
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: payload.toString(),
    operation,
    maxRetries: 0,
    secrets: collectSecrets([clientSecret, refreshTokenValue]),
    label: "Sentry OAuth token refresh",
  });

  return pluginSuccess(
    "Refreshed Sentry OAuth token.",
    normalizeTokenResponse(response.data),
  );
}

async function listOrganizations(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const { auth, operation } = context;
  const accessToken = requireString(auth.accessToken, "accessToken");
  const apiBase = readApiBase(auth);
  const records = await fetchPaginatedSentryRecords({
    baseUrl: new URL(`${apiBase}/organizations/`),
    accessToken,
    operation,
    label: "Sentry organizations",
  });

  const organizations = records.map((item) => {
    const slug = readString(item.slug, readIdString(item.id));
    return {
      slug,
      name: readString(item.name, slug),
    };
  });

  return pluginSuccess(
    `Fetched ${String(organizations.length)} Sentry organizations.`,
    organizations,
  );
}

async function listProjects(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const { auth, input, operation } = context;
  const accessToken = requireString(auth.accessToken, "accessToken");
  const orgSlug = requireOrgSlug(input.orgSlug);
  const apiBase = readApiBase(auth);
  const records = await fetchPaginatedSentryRecords({
    baseUrl: new URL(
      `${apiBase}/organizations/${encodeURIComponent(orgSlug)}/projects/`,
    ),
    accessToken,
    operation,
    label: "Sentry projects",
  });

  const projects = records.map((item) => {
    const id = readIdString(item.id);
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

async function queryIssues(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const { auth, input, operation } = context;
  return fetchIssues({
    auth,
    input: {
      ...input,
      query: readString(input.query),
    },
    operation,
  });
}

async function listIssues(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const { auth, input, operation } = context;
  return fetchIssues({
    auth,
    input: {
      ...input,
      query: buildLastSeenQuery(input.since, input.until),
    },
    operation,
  });
}

async function fetchIssues(params: {
  auth: Record<string, unknown>;
  input: Record<string, unknown>;
  operation: DesktopPluginOperationContext | undefined;
}): Promise<DesktopPluginCodeActionHandlerResult> {
  const { auth, input, operation } = params;
  const accessToken = requireString(auth.accessToken, "accessToken");
  const orgSlug = requireOrgSlug(input.orgSlug);
  const apiBase = readApiBase(auth);
  const limit = boundedInteger(
    input.limit,
    DEFAULT_ISSUES_LIMIT,
    MAX_ISSUES_LIMIT,
  );
  const url = buildIssuesUrl({
    apiBase,
    orgSlug,
    projectIds: input.projectIds,
    projectSlugs: input.projectSlugs,
    cursor: input.cursor,
    limit,
    query: input.query,
  });
  const response = await requestSentryJson({
    url: url.toString(),
    headers: authHeaders(accessToken),
    operation,
    secrets: [accessToken],
    label: "Sentry issues",
  });
  const issues = requireRecordArray(response.data, "Sentry issues");
  const page = parseNextCursor(response.headers.get("link"));

  return pluginSuccess(`Fetched ${String(issues.length)} Sentry issues.`, {
    issues,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
  });
}

async function listIssueEvents(
  context: DesktopPluginCodeActionContext,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const { auth, input, operation } = context;
  const accessToken = requireString(auth.accessToken, "accessToken");
  const orgSlug = requireOrgSlug(input.orgSlug);
  const issueId = requireIssueId(input.issueId);
  const apiBase = readApiBase(auth);
  const limit = boundedInteger(
    input.limit,
    DEFAULT_EVENTS_LIMIT,
    MAX_EVENTS_LIMIT,
  );
  const { sinceIso, untilIso } = validateDateRange(input.since, input.until);
  const url = new URL(
    `${apiBase}/organizations/${encodeURIComponent(orgSlug)}/issues/${encodeURIComponent(issueId)}/events/`,
  );
  url.searchParams.set("limit", String(limit));

  const cursor = readOptionalString(input.cursor);
  if (cursor !== undefined) {
    url.searchParams.set("cursor", cursor);
  }

  if (sinceIso !== undefined) {
    url.searchParams.set("start", sinceIso);
  }

  if (untilIso !== undefined) {
    url.searchParams.set("end", untilIso);
  }

  const response = await requestSentryJson({
    url: url.toString(),
    headers: authHeaders(accessToken),
    operation,
    secrets: [accessToken],
    label: "Sentry issue events",
  });
  const events = requireRecordArray(response.data, "Sentry issue events");
  const page = parseNextCursor(response.headers.get("link"));

  return pluginSuccess(`Fetched ${String(events.length)} Sentry events.`, {
    events,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
  });
}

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
    resolveSetup: resolveSentryErrorSourceSetup,
    buildAuth: buildSentryErrorSourceAuth,
    buildProbeAuth: buildSentryErrorSourceProbeAuth,
    probeProjectIdentity: "slug",
  },
  auth: {
    fields: [
      {
        key: "accessToken",
        label: "Sentry access token",
        type: "string",
        required: false,
        secret: true,
      },
      {
        key: "baseUrl",
        label: "Sentry base URL",
        type: "string",
        required: false,
      },
    ],
  },
  actions: [
    {
      id: "build_authorize_url",
      title: "Build Sentry OAuth authorize URL",
      description: "Build the Sentry OAuth PKCE authorize URL.",
      riskLevel: "read",
      fields: [
        {
          key: "clientId",
          label: "Client ID",
          type: "string",
          required: true,
        },
        {
          key: "redirectUri",
          label: "Redirect URI",
          type: "string",
          required: true,
        },
        {
          key: "scopes",
          label: "Scopes",
          type: "string_array",
          required: false,
          defaultValue: [],
        },
        {
          key: "state",
          label: "State",
          type: "string",
          required: true,
        },
        {
          key: "codeChallenge",
          label: "Code challenge",
          type: "string",
          required: true,
        },
      ],
      execute: buildAuthorizeUrl,
    },
    {
      id: "exchange_code_for_token",
      title: "Exchange Sentry OAuth code",
      description: "Exchange a Sentry OAuth authorization code for tokens.",
      riskLevel: "write",
      fields: [
        {
          key: "clientId",
          label: "Client ID",
          type: "string",
          required: true,
        },
        {
          key: "clientSecret",
          label: "Client secret",
          type: "string",
          required: false,
          defaultValue: "",
          secret: true,
        },
        {
          key: "code",
          label: "Code",
          type: "string",
          required: true,
          secret: true,
        },
        {
          key: "redirectUri",
          label: "Redirect URI",
          type: "string",
          required: true,
        },
        {
          key: "codeVerifier",
          label: "Code verifier",
          type: "string",
          required: true,
          secret: true,
        },
      ],
      execute: exchangeCodeForToken,
    },
    {
      id: "refresh_token",
      title: "Refresh Sentry OAuth token",
      description: "Refresh a Sentry OAuth access token.",
      riskLevel: "write",
      fields: [
        {
          key: "clientId",
          label: "Client ID",
          type: "string",
          required: true,
        },
        {
          key: "clientSecret",
          label: "Client secret",
          type: "string",
          required: false,
          defaultValue: "",
          secret: true,
        },
        {
          key: "refreshToken",
          label: "Refresh token",
          type: "string",
          required: true,
          secret: true,
        },
      ],
      execute: refreshToken,
    },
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
      fields: [
        {
          key: "orgSlug",
          label: "Organization slug",
          type: "string",
          required: true,
        },
      ],
      execute: listProjects,
    },
    {
      id: "query_issues",
      title: "Query Sentry issues",
      description: "Query issues for one or more Sentry projects.",
      riskLevel: "read",
      fields: [
        {
          key: "orgSlug",
          label: "Organization slug",
          type: "string",
          required: true,
        },
        {
          key: "projectIds",
          label: "Project IDs",
          type: "string_array",
          required: false,
          defaultValue: [],
        },
        {
          key: "projectSlugs",
          label: "Project slugs",
          type: "string_array",
          required: false,
          defaultValue: [],
        },
        {
          key: "query",
          label: "Query",
          type: "string",
          required: false,
          defaultValue: "",
        },
        {
          key: "limit",
          label: "Limit",
          type: "number",
          required: false,
          defaultValue: DEFAULT_ISSUES_LIMIT,
        },
        {
          key: "cursor",
          label: "Cursor",
          type: "string",
          required: false,
        },
      ],
      execute: queryIssues,
    },
    {
      id: "list_issues",
      title: "List Sentry issues",
      description: "List issues bounded by last-seen timestamps.",
      riskLevel: "read",
      fields: [
        {
          key: "orgSlug",
          label: "Organization slug",
          type: "string",
          required: true,
        },
        {
          key: "projectIds",
          label: "Project IDs",
          type: "string_array",
          required: false,
          defaultValue: [],
        },
        {
          key: "projectSlugs",
          label: "Project slugs",
          type: "string_array",
          required: false,
          defaultValue: [],
        },
        {
          key: "limit",
          label: "Limit",
          type: "number",
          required: false,
          defaultValue: DEFAULT_ISSUES_LIMIT,
        },
        {
          key: "cursor",
          label: "Cursor",
          type: "string",
          required: false,
        },
        {
          key: "since",
          label: "Since",
          type: "string",
          required: false,
        },
        {
          key: "until",
          label: "Until",
          type: "string",
          required: false,
        },
      ],
      execute: listIssues,
    },
    {
      id: "list_issue_events",
      title: "List Sentry issue events",
      description: "List events for a Sentry issue.",
      riskLevel: "read",
      fields: [
        {
          key: "orgSlug",
          label: "Organization slug",
          type: "string",
          required: true,
        },
        {
          key: "issueId",
          label: "Issue ID",
          type: "string",
          required: true,
        },
        {
          key: "limit",
          label: "Limit",
          type: "number",
          required: false,
          defaultValue: DEFAULT_EVENTS_LIMIT,
        },
        {
          key: "cursor",
          label: "Cursor",
          type: "string",
          required: false,
        },
        {
          key: "since",
          label: "Since",
          type: "string",
          required: false,
        },
        {
          key: "until",
          label: "Until",
          type: "string",
          required: false,
        },
      ],
      execute: listIssueEvents,
    },
  ],
};

export { plugin };
export default plugin;
