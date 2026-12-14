import {
  pluginError,
  type DesktopPluginCodeActionHandlerResult,
} from "@bitsentry/plugin-sdk";
import {
  formatRedactedHttpError,
  parseJsonSafely,
  type FetchJsonResult,
} from "@bitsentry/plugin-sdk/http";
import {
  isPlainRecord,
  readOptionalString,
} from "@bitsentry/plugin-sdk/parsers";

type ErrorCategory = "auth" | "not_found" | "validation" | "upstream";

type ClassifiedError = {
  status: number;
  category: ErrorCategory;
};

type ObjectErrorMeta = {
  objectKey?: string;
  className?: string;
  key?: unknown;
};

type FailedFetchJsonResult = Extract<FetchJsonResult, { ok: false }>;

const REDACT_PREFIX = "HTTP 0: ";
const MAX_ERROR_MESSAGE_CHARS = 500;
const AUTH_FORM_FIELD_PATTERN = /\b(auth_pwd|auth_token)=([^&\s"',;]+)/gi;
const STATE_TRANSITION_PATTERN =
  /\b(?:not\s+allowed\s+to\s+transition|stimulus\b[^.\n]*\bnot\s+allowed|invalid\s+stimulus|not\s+in\s+state)\b/i;
const AUTH_UNAUTHORIZED_PATTERN =
  /\b(?:invalid\s+(?:login|credentials?|token|auth(?:entication)?)|authentication\s+failed|missing\s+auth(?:entication)?|not\s+authenticated|unauthorized|bad\s+credentials?)\b/i;
const AUTH_FORBIDDEN_PATTERN =
  /\b(?:not\s+allowed|permission\s+denied|access\s+denied|forbidden|insufficient\s+privileges?)\b/i;
const NOT_FOUND_PATTERN =
  /\b(?:not\s+found|does\s+not\s+exist|no\s+(?:such\s+)?object|cannot\s+find|unknown\s+id)\b/i;
const VALIDATION_PATTERN =
  /\b(?:(?:unknown|invalid|missing|mandatory|required)\s+(?:class|attribute|field|parameter|operation|stimulus|value|mask|oql|query|key)|is\s+not\s+a\s+valid\s+(?:class|attribute|field|object|value)|invalid\s+oql|syntax\s+error|cannot\s+be\s+(?:modified|empty|null|applied|deleted)|must\s+be\s+specified|no\s+free\s+(?:ip|subnet)|unexpected\s+value|duplicate|already\s+exists|object\s+could\s+not\s+be\s+written)\b/i;

const UNAUTHORIZED_CODES = new Set<unknown>([1, 5, 6]);
const VALIDATION_CODES = new Set<unknown>([2, 3, 4, 10, 11]);

/** Collects secret credential values from plugin auth for redaction. */
export function extractSecrets(auth: Record<string, unknown>): string[] {
  const secrets: string[] = [];
  if (typeof auth.authToken === "string" && auth.authToken.length > 0) {
    secrets.push(auth.authToken);
    const trimmed = auth.authToken.trim();
    if (trimmed.length > 0 && trimmed !== auth.authToken) {
      secrets.push(trimmed);
    }
  }
  if (typeof auth.password === "string" && auth.password.length > 0) {
    secrets.push(auth.password);
  }
  return secrets;
}

function redactErrorText(rawText: string, secrets: readonly string[]): string {
  const preRedacted = rawText.replace(AUTH_FORM_FIELD_PATTERN, "$1=[REDACTED]");
  const formatted = formatRedactedHttpError(0, preRedacted, {
    maxBodyChars: MAX_ERROR_MESSAGE_CHARS,
    secrets,
  });
  if (formatted.startsWith(REDACT_PREFIX)) {
    return formatted.slice(REDACT_PREFIX.length);
  }
  return "";
}

function classifyItopError(code: unknown, message: string): ClassifiedError {
  if (UNAUTHORIZED_CODES.has(code) || AUTH_UNAUTHORIZED_PATTERN.test(message)) {
    return { status: 401, category: "auth" };
  }
  if (STATE_TRANSITION_PATTERN.test(message)) {
    return { status: 400, category: "validation" };
  }
  if (code === 12 || AUTH_FORBIDDEN_PATTERN.test(message)) {
    return { status: 403, category: "auth" };
  }
  if (NOT_FOUND_PATTERN.test(message)) {
    return { status: 404, category: "not_found" };
  }
  if (VALIDATION_CODES.has(code) || VALIDATION_PATTERN.test(message)) {
    return { status: 400, category: "validation" };
  }
  return { status: 502, category: "upstream" };
}

function errorHeadline(classified: ClassifiedError): string {
  if (classified.status === 401) {
    return "iTop authentication failed";
  }
  if (classified.status === 403) {
    return "iTop authorization failed";
  }
  if (classified.category === "not_found") {
    return "iTop object not found";
  }
  if (classified.category === "validation") {
    return "iTop validation error";
  }
  return "iTop upstream error";
}

function formatCodeSuffix(code: unknown): string {
  if (typeof code === "number" || typeof code === "string") {
    return ` (code ${String(code)})`;
  }
  return "";
}

function buildErrorData(
  code: unknown,
  category: ErrorCategory,
  redactedMessage: string,
  secrets: readonly string[],
  objectMeta?: ObjectErrorMeta,
): Record<string, unknown> {
  const data: Record<string, unknown> = { code, category };
  if (redactedMessage.length > 0) {
    data.message = redactedMessage;
  }
  if (objectMeta?.objectKey !== undefined) {
    data.objectKey = redactErrorText(objectMeta.objectKey, secrets);
  }
  if (objectMeta?.className !== undefined) {
    data.class = redactErrorText(objectMeta.className, secrets);
  }
  if (objectMeta?.key !== undefined) {
    if (typeof objectMeta.key === "string") {
      data.key = redactErrorText(objectMeta.key, secrets);
    } else {
      data.key = objectMeta.key;
    }
  }
  return data;
}

/** Maps an iTop top-level or per-object error into a structured redacted result. */
export function buildItopApiError(
  code: unknown,
  rawMessage: unknown,
  secrets: readonly string[],
  objectMeta?: ObjectErrorMeta,
): DesktopPluginCodeActionHandlerResult {
  const rawString = readOptionalString(rawMessage);
  let redactedMessage = "";
  if (rawString !== undefined) {
    redactedMessage = redactErrorText(rawString, secrets);
  }
  const classified = classifyItopError(code, redactedMessage);
  let safeObjectKey = "";
  if (objectMeta?.objectKey !== undefined) {
    safeObjectKey = ` for ${redactErrorText(objectMeta.objectKey, secrets)}`;
  }
  const codeSuffix = formatCodeSuffix(code);
  const detailSuffix = redactedMessage.length > 0 ? `: ${redactedMessage}` : "";
  const summary = `${errorHeadline(classified)}${safeObjectKey}${codeSuffix}${detailSuffix}`;
  const data = buildErrorData(
    code,
    classified.category,
    redactedMessage,
    secrets,
    objectMeta,
  );
  return pluginError(classified.status, summary, data);
}

function classifyHttpStatus(status: number): ErrorCategory {
  if (status === 401 || status === 403) {
    return "auth";
  }
  if (status === 404) {
    return "not_found";
  }
  if (status === 400 || status === 422) {
    return "validation";
  }
  return "upstream";
}

function extractJsonMessageFromBody(
  bodyText: string | undefined,
  secrets: readonly string[],
): string {
  if (bodyText === undefined || bodyText.trim().length === 0) {
    return "";
  }
  const parsed = parseJsonSafely(bodyText, "iTop error response");
  if (!parsed.ok || !isPlainRecord(parsed.value)) {
    return "";
  }
  const message = readOptionalString(parsed.value.message);
  if (message === undefined) {
    return "";
  }
  return redactErrorText(message, secrets);
}

/** Maps a failed fetchJson result into a structured redacted plugin error. */
export function buildTransportOrHttpError(
  fetchResult: FailedFetchJsonResult,
  secrets: readonly string[],
): DesktopPluginCodeActionHandlerResult {
  const safeError = redactErrorText(fetchResult.error, secrets);
  if (fetchResult.status >= 200 && fetchResult.status < 300) {
    return pluginError(502, safeError || "iTop returned invalid JSON.", {
      category: "upstream",
      httpStatus: fetchResult.status,
      attempts: fetchResult.attempts,
    });
  }
  if (fetchResult.status >= 400) {
    const jsonMessage = extractJsonMessageFromBody(
      fetchResult.bodyText,
      secrets,
    );
    let summary = `iTop failed (${safeError || `HTTP ${String(fetchResult.status)}`})`;
    if (jsonMessage.length > 0) {
      summary = `iTop failed (HTTP ${String(fetchResult.status)}): ${jsonMessage}`;
    }
    return pluginError(fetchResult.status, summary, {
      category: classifyHttpStatus(fetchResult.status),
      attempts: fetchResult.attempts,
    });
  }
  if (fetchResult.timedOut === true) {
    return pluginError(
      504,
      `iTop request timed out: ${safeError || "operation timed out."}`,
      {
        category: "upstream",
        timedOut: true,
        attempts: fetchResult.attempts,
      },
    );
  }
  return pluginError(
    502,
    `iTop request failed: ${safeError || "network error."}`,
    {
      category: "upstream",
      attempts: fetchResult.attempts,
    },
  );
}
