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
  blockedByDependencies?: boolean;
};

type ObjectErrorMeta = {
  objectKey?: string;
  className?: string;
  key?: unknown;
  objects?: unknown;
};

type FailedFetchJsonResult = Extract<FetchJsonResult, { ok: false }>;

const REDACT_PREFIX = "HTTP 0: ";
const MAX_ERROR_MESSAGE_CHARS = 500;
const AUTH_FORM_FIELD_PATTERN = /\b(auth_pwd|auth_token)=([^&\s"',;]+)/gi;
const AUTH_PWD_JSON_PATTERN =
  /("auth_pwd"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi;
const AUTH_PWD_KV_PATTERN = /\b(auth_pwd\s*:\s*)([^\s"',;}\]]+)/gi;
const BODY_LIMIT_PATTERN = /exceeded maximum allowed size/i;
const CANCELLED_PATTERN = /was cancelled/i;

const STATE_TRANSITION_PATTERN =
  /\b(?:not\s+allowed\s+to\s+transition|stimulus\b[^.\n]*\bnot\s+allowed|invalid\s+stimulus|not\s+in\s+state)\b/i;
const OBJECT_VALIDATION_PATTERN =
  /\b(?:(?:value|null|empty\s+value)\s+not\s+allowed|unexpected\s+value|object\s+could\s+not\s+be\s+written|not\s+following\s+integrity\s+rules)\b/i;
const AUTH_UNAUTHORIZED_PATTERN =
  /\b(?:invalid\s+(?:login|credentials?|token|auth(?:entication)?)|authentication\s+failed|missing\s+auth(?:entication)?|not\s+authenticated|unauthorized|bad\s+credentials?)\b/i;
const AUTH_FORBIDDEN_PATTERN =
  /\b(?:does\s+not\s+have\s+enough\s+permissions?|permission\s+denied|access\s+denied|forbidden|insufficient\s+privileges?|(?:user|account|profile)\b[^.\n]*\bnot\s+allowed\b|not\s+allowed\s+to\s+(?:access|create|read|view|list|modify|update|delete|write|perform|execute|use|call))\b/i;
const NOT_FOUND_PATTERN =
  /\b(?:not\s+found|does\s+not\s+exist|no\s+(?:such\s+)?(?:objects?|items?)|no\s+(?:objects?|items?)\s+found|cannot\s+find|unknown\s+id|invalid\s+object\s+[A-Za-z]\w*::\d+)\b/i;
const VALIDATION_PATTERN =
  /\b(?:(?:unknown|invalid|missing|mandatory|required)\s+(?:class|attribute|field|parameter|operation|stimulus|value|mask|oql|query|key)|is\s+not\s+a\s+valid\s+(?:class|attribute|field|object|value)|invalid\s+oql|syntax\s+error|cannot\s+be\s+(?:modified|empty|null|applied|deleted)|must\s+be\s+specified|no\s+free\s+(?:ip|subnet)|duplicate|already\s+exists)\b/i;

const MISSING_AUTH_CODES = new Set<unknown>([5, 6]);
const VALIDATION_CODES = new Set<unknown>([2, 3, 4, 10, 11, 13]);

function pushSecretVariants(target: string[], raw: unknown): void {
  if (typeof raw !== "string" || raw.length === 0) {
    return;
  }
  target.push(raw);
  const trimmed = raw.trim();
  if (trimmed.length > 0 && trimmed !== raw) {
    target.push(trimmed);
  }
}

/** Collects secret credential values from plugin auth for redaction. */
export function extractSecrets(auth: Record<string, unknown>): string[] {
  const secrets: string[] = [];
  pushSecretVariants(secrets, auth.authToken);
  pushSecretVariants(secrets, auth.password);
  return secrets;
}

function redactErrorText(rawText: string, secrets: readonly string[]): string {
  const formatted = formatRedactedHttpError(0, rawText, {
    maxBodyChars: MAX_ERROR_MESSAGE_CHARS,
    secrets,
  });
  let body = "";
  if (formatted.startsWith(REDACT_PREFIX)) {
    body = formatted.slice(REDACT_PREFIX.length);
  }
  return body
    .replace(AUTH_PWD_JSON_PATTERN, "$1[REDACTED]$3")
    .replace(AUTH_PWD_KV_PATTERN, "$1[REDACTED]")
    .replace(AUTH_FORM_FIELD_PATTERN, "$1=[REDACTED]");
}

function classifyByMessage(message: string): ClassifiedError | undefined {
  if (
    STATE_TRANSITION_PATTERN.test(message) ||
    OBJECT_VALIDATION_PATTERN.test(message)
  ) {
    return { status: 400, category: "validation" };
  }
  if (AUTH_FORBIDDEN_PATTERN.test(message)) {
    return { status: 403, category: "auth" };
  }
  if (AUTH_UNAUTHORIZED_PATTERN.test(message)) {
    return { status: 401, category: "auth" };
  }
  if (NOT_FOUND_PATTERN.test(message)) {
    return { status: 404, category: "not_found" };
  }
  if (VALIDATION_PATTERN.test(message)) {
    return { status: 400, category: "validation" };
  }
  return undefined;
}

function classifyItopError(
  code: unknown,
  message: string,
  isObjectLevel: boolean,
): ClassifiedError {
  if (code === 12) {
    return {
      status: 409,
      category: "validation",
      blockedByDependencies: true,
    };
  }
  if (!isObjectLevel) {
    if (code === 1) {
      if (AUTH_FORBIDDEN_PATTERN.test(message)) {
        return { status: 403, category: "auth" };
      }
      return { status: 401, category: "auth" };
    }
    if (MISSING_AUTH_CODES.has(code)) {
      return { status: 401, category: "auth" };
    }
    if (VALIDATION_CODES.has(code)) {
      return { status: 400, category: "validation" };
    }
  }
  return classifyByMessage(message) ?? { status: 502, category: "upstream" };
}

function errorHeadline(classified: ClassifiedError): string {
  if (classified.blockedByDependencies === true) {
    return "iTop operation blocked by dependent objects";
  }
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

function sanitizeCode(code: unknown, secrets: readonly string[]): unknown {
  if (typeof code === "string") {
    return redactErrorText(code, secrets);
  }
  return code;
}

function formatCodeSuffix(safeCode: unknown): string {
  if (typeof safeCode === "number" || typeof safeCode === "string") {
    return ` (code ${String(safeCode)})`;
  }
  return "";
}

function buildErrorData(
  safeCode: unknown,
  category: ErrorCategory,
  redactedMessage: string,
  secrets: readonly string[],
  objectMeta?: ObjectErrorMeta,
): Record<string, unknown> {
  const data: Record<string, unknown> = { code: safeCode, category };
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
  if (objectMeta?.objects !== undefined) {
    data.objects = objectMeta.objects;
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
  const safeCode = sanitizeCode(code, secrets);
  const isObjectLevel = objectMeta?.objectKey !== undefined;
  const classified = classifyItopError(
    safeCode,
    redactedMessage,
    isObjectLevel,
  );
  let safeObjectKey = "";
  if (objectMeta?.objectKey !== undefined) {
    safeObjectKey = ` for ${redactErrorText(objectMeta.objectKey, secrets)}`;
  }
  const codeSuffix = formatCodeSuffix(safeCode);
  const detailSuffix = redactedMessage.length > 0 ? `: ${redactedMessage}` : "";
  const summary = `${errorHeadline(classified)}${safeObjectKey}${codeSuffix}${detailSuffix}`;
  const data = buildErrorData(
    safeCode,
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

function isAmbiguousWriteFailure(
  fetchResult: FailedFetchJsonResult,
  isWrite: boolean,
): boolean {
  if (!isWrite || fetchResult.attempts < 1) {
    return false;
  }
  return (
    fetchResult.status === 0 ||
    (fetchResult.status >= 200 && fetchResult.status < 300) ||
    fetchResult.status >= 500
  );
}

function formatTransportSummary(
  baseSummary: string,
  safeError: string,
  reconcileRequired: boolean,
): string {
  let summary = baseSummary;
  if (BODY_LIMIT_PATTERN.test(safeError)) {
    summary = `${summary} Narrow outputFields or limit.`;
  }
  if (reconcileRequired) {
    summary = `${summary} The write may have been applied; verify in iTop before retrying.`;
  }
  return summary;
}

/** Maps a failed fetchJson result into a structured redacted plugin error. */
export function buildTransportOrHttpError(
  fetchResult: FailedFetchJsonResult,
  secrets: readonly string[],
  isWrite: boolean,
): DesktopPluginCodeActionHandlerResult {
  const safeError = redactErrorText(fetchResult.error, secrets);
  const reconcileRequired = isAmbiguousWriteFailure(fetchResult, isWrite);
  const reconcileFields = reconcileRequired ? { reconcileRequired: true } : {};

  if (fetchResult.status >= 200 && fetchResult.status < 300) {
    const summary = formatTransportSummary(
      safeError || "iTop returned invalid JSON.",
      safeError,
      reconcileRequired,
    );
    return pluginError(502, summary, {
      category: "upstream",
      httpStatus: fetchResult.status,
      attempts: fetchResult.attempts,
      ...reconcileFields,
    });
  }
  if (fetchResult.status >= 400) {
    const jsonMessage = extractJsonMessageFromBody(
      fetchResult.bodyText,
      secrets,
    );
    let baseSummary = `iTop failed (${safeError || `HTTP ${String(fetchResult.status)}`})`;
    if (jsonMessage.length > 0) {
      baseSummary = `iTop failed (HTTP ${String(fetchResult.status)}): ${jsonMessage}`;
    }
    return pluginError(
      fetchResult.status,
      formatTransportSummary(baseSummary, safeError, reconcileRequired),
      {
        category: classifyHttpStatus(fetchResult.status),
        attempts: fetchResult.attempts,
        ...reconcileFields,
      },
    );
  }
  if (fetchResult.timedOut === true) {
    return pluginError(
      504,
      formatTransportSummary(
        `iTop request timed out: ${safeError || "operation timed out."}`,
        safeError,
        reconcileRequired,
      ),
      {
        category: "upstream",
        timedOut: true,
        attempts: fetchResult.attempts,
        ...reconcileFields,
      },
    );
  }
  let cancelledFields: Record<string, unknown> = {};
  if (fetchResult.timedOut === false || CANCELLED_PATTERN.test(safeError)) {
    cancelledFields = { cancelled: true };
  }
  return pluginError(
    502,
    formatTransportSummary(
      `iTop request failed: ${safeError || "network error."}`,
      safeError,
      reconcileRequired,
    ),
    {
      category: "upstream",
      attempts: fetchResult.attempts,
      ...cancelledFields,
      ...reconcileFields,
    },
  );
}
