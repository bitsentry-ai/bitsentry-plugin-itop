import type { DesktopPluginCodeActionHandlerResult } from "@bitsentry/plugin-sdk";
import { redactText, type FetchJsonResult } from "@bitsentry/plugin-sdk/http";
import {
  isPlainRecord,
  readOptionalString,
} from "@bitsentry/plugin-sdk/parsers";
import { pluginError } from "@bitsentry/plugin-sdk/runtime";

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

const MAX_ERROR_CHARS = 500;
const AUTH_FORBIDDEN_RE =
  /\b(?:does\s+not\s+have\s+enough\s+permissions?|permission\s+denied|access\s+denied|forbidden|insufficient\s+privileges?|(?:user|account|profile)\b[^.\n]*\bnot\s+allowed\b|not\s+allowed\s+to\s+(?:access|create|read|view|list|modify|update|delete|write|perform|execute|use|call))\b/i;

const MESSAGE_RULES: readonly [RegExp, ClassifiedError][] = [
  [
    /\b(?:not\s+allowed\s+to\s+transition|stimulus\b[^.\n]*\bnot\s+allowed|invalid\s+stimulus|not\s+in\s+state|(?:value|null|empty\s+value)\s+not\s+allowed|unexpected\s+value|object\s+could\s+not\s+be\s+written|not\s+following\s+integrity\s+rules)\b/i,
    { status: 400, category: "validation" },
  ],
  [AUTH_FORBIDDEN_RE, { status: 403, category: "auth" }],
  [
    /\b(?:invalid\s+(?:login|credentials?|token|auth(?:entication)?)|authentication\s+failed|missing\s+auth(?:entication)?|not\s+authenticated|unauthorized|bad\s+credentials?)\b/i,
    { status: 401, category: "auth" },
  ],
  [
    /\b(?:not\s+found|does\s+not\s+exist|no\s+(?:such\s+)?(?:objects?|items?)|no\s+(?:objects?|items?)\s+found|cannot\s+find|unknown\s+id|invalid\s+object\s+[A-Za-z]\w*::\d+)\b/i,
    { status: 404, category: "not_found" },
  ],
  [
    /\b(?:(?:unknown|invalid|missing|mandatory|required)\s+(?:class|attribute|field|parameter|operation|stimulus|value|mask|oql|query|key)|is\s+not\s+a\s+valid\s+(?:class|attribute|field|object|value)|invalid\s+oql|syntax\s+error|cannot\s+be\s+(?:modified|empty|null|applied|deleted)|must\s+be\s+specified|no\s+free\s+(?:ip|subnet)|duplicate|already\s+exists)\b/i,
    { status: 400, category: "validation" },
  ],
];

const MISSING_AUTH_CODES = new Set<unknown>([5, 6]);
const VALIDATION_CODES = new Set<unknown>([2, 3, 4, 10, 11, 13]);

function clean(text: string, secrets: readonly string[]): string {
  return redactText(text, {
    secrets,
    collapseWhitespace: true,
    maxChars: MAX_ERROR_CHARS,
  });
}

function redactNestedText(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") {
    return clean(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactNestedText(entry, secrets));
  }
  if (!isPlainRecord(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      clean(key, secrets),
      redactNestedText(entry, secrets),
    ]),
  );
}

function classifyItopError(
  code: unknown,
  message: string,
  isObjectLevel: boolean,
): ClassifiedError {
  if (code === 12) {
    return { status: 409, category: "validation", blockedByDependencies: true };
  }
  if (!isObjectLevel) {
    if (code === 1) {
      if (AUTH_FORBIDDEN_RE.test(message)) {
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
  for (const [pattern, classified] of MESSAGE_RULES) {
    if (pattern.test(message)) {
      return classified;
    }
  }
  return { status: 502, category: "upstream" };
}

function headlineFor(classified: ClassifiedError): string {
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

/** Maps an iTop top-level or per-object error into a structured redacted result. */
export function buildItopApiError(
  code: unknown,
  rawMessage: unknown,
  secrets: readonly string[],
  meta?: ObjectErrorMeta,
): DesktopPluginCodeActionHandlerResult {
  const raw = readOptionalString(rawMessage);
  const message = raw === undefined ? "" : clean(raw, secrets);
  const safeCode = redactNestedText(code, secrets);
  const classified = classifyItopError(
    code,
    raw ?? "",
    meta?.objectKey !== undefined,
  );
  const cleanObjectKey =
    meta?.objectKey === undefined ? undefined : clean(meta.objectKey, secrets);
  const safeKey = cleanObjectKey === undefined ? "" : ` for ${cleanObjectKey}`;
  let codeSuffix = "";
  if (typeof safeCode === "number" || typeof safeCode === "string") {
    codeSuffix = ` (code ${String(safeCode)})`;
  }
  const detailSuffix = message.length > 0 ? `: ${message}` : "";
  const data: Record<string, unknown> = {
    code: safeCode,
    category: classified.category,
  };
  if (message.length > 0) {
    data.message = message;
  }
  if (cleanObjectKey !== undefined) {
    data.objectKey = cleanObjectKey;
  }
  if (meta?.className !== undefined) {
    data.class = clean(meta.className, secrets);
  }
  if (meta?.key !== undefined) {
    data.key = redactNestedText(meta.key, secrets);
  }
  if (meta?.objects !== undefined) {
    data.objects = redactNestedText(meta.objects, secrets);
  }
  return pluginError(
    classified.status,
    `${headlineFor(classified)}${safeKey}${codeSuffix}${detailSuffix}`,
    data,
  );
}

function httpCategory(status: number): ErrorCategory {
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

function appendReconcileHint(base: string, reconcile: boolean): string {
  if (!reconcile) {
    return base;
  }
  return `${base} The write may have been applied; verify in iTop before retrying.`;
}

/** Maps a failed fetchJson result into a structured redacted plugin error. */
export function buildTransportOrHttpError(
  result: Extract<FetchJsonResult, { ok: false }>,
  secrets: readonly string[],
  isWrite: boolean,
): DesktopPluginCodeActionHandlerResult {
  const safeError = clean(result.error, secrets);
  const reconcile =
    isWrite &&
    result.attempts >= 1 &&
    (result.status === 0 ||
      (result.status >= 200 && result.status < 300) ||
      result.status >= 500);
  const common = {
    attempts: result.attempts,
    ...(reconcile ? { reconcileRequired: true } : {}),
  };

  if (result.status >= 200 && result.status < 300) {
    return pluginError(
      502,
      appendReconcileHint(
        safeError || "iTop returned invalid JSON.",
        reconcile,
      ),
      { category: "upstream", httpStatus: result.status, ...common },
    );
  }
  if (result.status >= 400) {
    const base = `iTop failed (HTTP ${String(result.status)})`;
    return pluginError(result.status, appendReconcileHint(base, reconcile), {
      category: httpCategory(result.status),
      ...common,
    });
  }
  if (result.timedOut === true) {
    return pluginError(
      504,
      appendReconcileHint(
        `iTop request timed out: ${safeError || "operation timed out."}`,
        reconcile,
      ),
      { category: "upstream", timedOut: true, ...common },
    );
  }
  const cancelled =
    result.timedOut === false || /was cancelled/i.test(safeError);
  const detail = safeError.replace(
    /exceeded maximum allowed size.*/i,
    "$& Narrow outputFields or limit.",
  );
  return pluginError(
    502,
    appendReconcileHint(
      `iTop request failed: ${detail || "network error."}`,
      reconcile,
    ),
    {
      category: "upstream",
      ...(cancelled ? { cancelled: true } : {}),
      ...common,
    },
  );
}
