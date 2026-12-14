import {
  CURRENT_PLUGIN_CONTRACT_VERSION,
  pluginError,
  pluginSuccess,
  type DesktopCodePlugin,
  type DesktopCodePluginAction,
  type DesktopPluginActionRiskLevel,
  type DesktopPluginCodeActionContext,
  type DesktopPluginCodeActionHandlerResult,
  type DesktopPluginFieldDefinition,
} from "@bitsentry/plugin-sdk";
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  deadlineSignal,
  fetchJson,
  validateBaseUrl,
} from "@bitsentry/plugin-sdk/http";
import {
  boundedInteger,
  isPlainRecord,
  readOptionalString,
  requireString,
} from "@bitsentry/plugin-sdk/parsers";
import {
  buildItopApiError,
  buildTransportOrHttpError,
  extractSecrets,
} from "./errors.js";

const PLUGIN_VERSION = "0.3.0";
const ITOP_REST_API_VERSION = "1.4";
const READ_MAX_RETRIES = 2;
const CLASS_NAME_PATTERN = /^[A-Za-z]\w*$/;

const COUNT_SUBNET_IPS = "teemip/get_nb_of_registered_ips_in_subnet";
const PICK_SUBNET = "teemip/pick_subnet_in_block";

const TEEMIP_PARENT_CLASSES = new Map<string, readonly string[]>([
  [COUNT_SUBNET_IPS, ["IPv4Subnet", "IPv6Subnet"]],
  ["teemip/pick_ip_address_in_subnet", ["IPv4Subnet", "IPv6Subnet"]],
  ["teemip/pick_ip_address_in_range", ["IPv4Range", "IPv6Range"]],
  [PICK_SUBNET, ["IPv4Block", "IPv6Block"]],
]);

const SINGLE_OBJECT_WRITES = new Set([
  "core/create",
  "core/update",
  "core/apply_stimulus",
  ...[...TEEMIP_PARENT_CLASSES.keys()].filter(
    (operation) => operation !== COUNT_SUBNET_IPS,
  ),
]);

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainRecord(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value;
}

function requirePositiveId(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(
      `${label} must be an integer between 1 and ${String(Number.MAX_SAFE_INTEGER)}`,
    );
  }
  return value;
}

function normalizeBaseUrl(value: unknown, label = "baseUrl"): string {
  const raw = requireString(value, label);
  const parsed = validateBaseUrl(raw, { preservePath: true });
  if (parsed.pathname === "/") {
    return parsed.origin;
  }
  return `${parsed.origin}${parsed.pathname}`;
}

function parseAllowlistEntries(rawAllowlist: string | undefined): string[] {
  const rawEntries = (rawAllowlist ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return rawEntries.map((entry) => {
    try {
      return normalizeBaseUrl(entry, "ITOP_ALLOWED_BASE_URLS entry");
    } catch (cause) {
      throw new Error(
        "ITOP_ALLOWED_BASE_URLS must contain only safe HTTPS base URLs without credentials, query, or fragment",
        { cause },
      );
    }
  });
}

function resolveEndpointUrl(value: unknown): string {
  const base = normalizeBaseUrl(value, "baseUrl");
  const allowed = parseAllowlistEntries(process.env.ITOP_ALLOWED_BASE_URLS);
  if (!allowed.includes(base)) {
    throw new Error(
      "Add the exact iTop baseUrl to ITOP_ALLOWED_BASE_URLS on the host",
    );
  }
  return `${base}/webservices/rest.php`;
}

function buildTeemipParameters(
  input: Record<string, unknown>,
  operation: string,
): Record<string, unknown> {
  const classes = TEEMIP_PARENT_CLASSES.get(operation);
  if (classes === undefined) {
    return { operation };
  }
  const className = requireString(input.class ?? classes[0], "class");
  if (!classes.includes(className)) {
    throw new Error(`class must be ${classes.join(" or ")}`);
  }
  if (operation === COUNT_SUBNET_IPS) {
    let key: string | number;
    if (input.id === undefined) {
      key = requireString(input.query ?? `SELECT ${className}`, "query");
    } else {
      key = requirePositiveId(input.id, "id");
    }
    return { operation, class: className, key };
  }
  const key = requirePositiveId(input.id, "id");
  const fields = requireRecord(input.fields ?? {}, "fields");
  if (
    operation === PICK_SUBNET &&
    (fields.mask === undefined || fields.mask === null || fields.mask === "")
  ) {
    throw new Error(
      "fields.mask is required: an IPv4 mask such as 255.255.255.0, or an IPv6 prefix length",
    );
  }
  return {
    operation,
    class: className,
    key,
    fields,
    output_fields: requireString(input.outputFields ?? "*", "outputFields"),
    comment: requireString(
      input.comment ?? "BitSentry runbook action",
      "comment",
    ),
  };
}

function buildMutationParameters(
  input: Record<string, unknown>,
  operation: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (operation === "core/delete") {
    if (input.simulate !== undefined && typeof input.simulate !== "boolean") {
      throw new Error("simulate must be a boolean");
    }
    const simulate = input.simulate ?? true;
    body.simulate = simulate;
    if (!simulate && input.confirmDelete !== true) {
      throw new Error("confirmDelete must be true for actual deletion");
    }
  } else {
    body.output_fields = requireString(
      input.outputFields ?? "*",
      "outputFields",
    );
  }
  if (
    operation === "core/create" ||
    operation === "core/update" ||
    operation === "core/apply_stimulus"
  ) {
    const fields = requireRecord(input.fields ?? {}, "fields");
    if (
      operation !== "core/apply_stimulus" &&
      Object.keys(fields).length === 0
    ) {
      throw new Error("fields cannot be empty");
    }
    body.fields = fields;
  }
  body.comment = requireString(
    input.comment ?? "BitSentry runbook action",
    "comment",
  );
  if (operation === "core/apply_stimulus") {
    body.stimulus = requireString(input.stimulus, "stimulus");
  }
  return body;
}

function buildParameters(
  input: Record<string, unknown>,
  operation: string,
): Record<string, unknown> {
  if (operation === "list_operations") {
    return { operation };
  }
  if (operation.startsWith("teemip/")) {
    return buildTeemipParameters(input, operation);
  }
  const className = requireString(input.class ?? "UserRequest", "class");
  if (!CLASS_NAME_PATTERN.test(className)) {
    throw new Error("class must be one iTop class name");
  }
  const body: Record<string, unknown> = { operation, class: className };
  if (operation === "core/get") {
    if (input.id === undefined) {
      body.key = requireString(input.query ?? `SELECT ${className}`, "query");
    } else {
      body.key = requirePositiveId(input.id, "id");
    }
    body.limit = boundedInteger(input.limit, 25, 100, 1);
    body.page = boundedInteger(input.page, 1, Number.MAX_SAFE_INTEGER, 1);
    body.output_fields = requireString(
      input.outputFields ?? "*",
      "outputFields",
    );
    return body;
  }
  if (operation === "core/get_related") {
    body.key = requirePositiveId(input.id, "id");
    body.output_fields = requireString(
      input.outputFields ?? "*",
      "outputFields",
    );
    body.relation = requireString(input.relation ?? "impacts", "relation");
    body.depth = boundedInteger(input.depth, 1, 10, 1);
    const direction = input.direction ?? "down";
    if (direction !== "up" && direction !== "down") {
      throw new Error("direction must be up or down");
    }
    body.direction = direction;
    return body;
  }
  if (operation !== "core/create") {
    body.key = requirePositiveId(input.id, "id");
  }
  return { ...body, ...buildMutationParameters(input, operation) };
}

function applyCredentials(
  form: URLSearchParams,
  auth: Record<string, unknown>,
): void {
  if (auth.authToken !== undefined) {
    form.set("auth_token", requireString(auth.authToken, "authToken"));
    return;
  }
  form.set("auth_user", requireString(auth.username, "username"));
  const password = auth.password;
  if (typeof password !== "string" || password.length === 0) {
    throw new Error("password is required");
  }
  form.set("auth_pwd", password);
}

type ExtractedObjects =
  | { kind: "entries"; entries: [string, Record<string, unknown>][] }
  | { kind: "invalid" };

function extractObjects(rawObjects: unknown): ExtractedObjects {
  if (rawObjects === null || rawObjects === undefined) {
    return { kind: "entries", entries: [] };
  }
  if (Array.isArray(rawObjects)) {
    if (rawObjects.length === 0) {
      return { kind: "entries", entries: [] };
    }
    return { kind: "invalid" };
  }
  if (!isPlainRecord(rawObjects)) {
    return { kind: "invalid" };
  }
  const entries: [string, Record<string, unknown>][] = [];
  for (const [objectKey, value] of Object.entries(rawObjects)) {
    if (!isPlainRecord(value)) {
      return { kind: "invalid" };
    }
    entries.push([objectKey, value]);
  }
  return { kind: "entries", entries };
}

function buildPostWriteWarningResult(
  operation: string,
  status: number,
  payload: Record<string, unknown>,
  confirmedObjectCount: number,
): DesktopPluginCodeActionHandlerResult {
  const warningMessage = `iTop returned code 0 for ${operation} but confirmed ${String(confirmedObjectCount)} modified objects instead of 1. Verify state in iTop before retrying.`;
  const summary = `iTop ${operation} completed with warning: response confirmed ${String(confirmedObjectCount)} modified objects instead of 1; verify in iTop before retrying.`;
  return pluginSuccess(
    summary,
    {
      ...payload,
      warning: "POST_WRITE_CONFIRMATION_AMBIGUOUS",
      warningMessage,
      confirmedObjectCount,
      reconcileRequired: true,
    },
    status,
  );
}

function evaluateItopPayload(
  context: DesktopPluginCodeActionContext,
  operation: string,
  httpStatus: number,
  rawData: unknown,
  secrets: readonly string[],
): DesktopPluginCodeActionHandlerResult {
  if (!isPlainRecord(rawData)) {
    return pluginError(502, "iTop response must be a JSON object.", {
      category: "upstream",
    });
  }
  if (rawData.code !== 0) {
    return buildItopApiError(rawData.code, rawData.message, secrets);
  }
  const extracted = extractObjects(rawData.objects);
  if (extracted.kind === "invalid") {
    if (SINGLE_OBJECT_WRITES.has(operation)) {
      return buildPostWriteWarningResult(operation, httpStatus, rawData, 0);
    }
    return pluginError(
      502,
      "iTop response contained an invalid objects structure.",
      {
        category: "upstream",
      },
    );
  }
  if (context.actionId === "get_object" && extracted.entries.length === 0) {
    return pluginError(404, "iTop object was not found.", {
      category: "not_found",
    });
  }
  for (const [objectKey, objectRecord] of extracted.entries) {
    if (objectRecord.code !== 0) {
      return buildItopApiError(
        objectRecord.code,
        objectRecord.message,
        secrets,
        {
          objectKey,
          className: readOptionalString(objectRecord.class),
          key: objectRecord.key,
        },
      );
    }
  }
  if (SINGLE_OBJECT_WRITES.has(operation) && extracted.entries.length !== 1) {
    return buildPostWriteWarningResult(
      operation,
      httpStatus,
      rawData,
      extracted.entries.length,
    );
  }
  return pluginSuccess(`iTop ${operation} succeeded`, rawData, httpStatus);
}

function checkOperationBeforeSend(
  operation: DesktopPluginCodeActionContext["operation"],
): DesktopPluginCodeActionHandlerResult | undefined {
  if (operation?.signal?.aborted === true) {
    return pluginError(502, "iTop request was cancelled.", {
      category: "upstream",
      cancelled: true,
      attempts: 0,
    });
  }
  const deadline = deadlineSignal(operation, DEFAULT_HTTP_TIMEOUT_MS);
  try {
    if (deadline.remainingMs <= 0) {
      return pluginError(504, "iTop operation deadline exceeded.", {
        category: "upstream",
        timedOut: true,
        attempts: 0,
      });
    }
  } finally {
    deadline.cleanup();
  }
  return undefined;
}

async function executeOperation(
  context: DesktopPluginCodeActionContext,
  operation: string,
  riskLevel: DesktopPluginActionRiskLevel,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const url = resolveEndpointUrl(
    context.config?.endpoint ?? context.auth.baseUrl,
  );
  if (context.actionId === "get_object") {
    requirePositiveId(context.input.id, "id");
  }
  const body = buildParameters(context.input, operation);
  const form = new URLSearchParams({
    version: ITOP_REST_API_VERSION,
    json_data: JSON.stringify(body),
  });
  applyCredentials(form, context.auth);
  const secrets = extractSecrets(context.auth);

  const preflightError = checkOperationBeforeSend(context.operation);
  if (preflightError !== undefined) {
    return preflightError;
  }

  const isRead = riskLevel === "read";
  const fetchResult = await fetchJson(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: form.toString(),
    operation: context.operation,
    timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
    idempotent: isRead,
    maxRetries: isRead ? READ_MAX_RETRIES : 0,
    secrets,
    label: "iTop response",
  });

  if (!fetchResult.ok) {
    return buildTransportOrHttpError(fetchResult, secrets);
  }
  return evaluateItopPayload(
    context,
    operation,
    fetchResult.status,
    fetchResult.data,
    secrets,
  );
}

function field(
  key: string,
  label: string,
  required = false,
): DesktopPluginFieldDefinition {
  return { key, label, type: "string", required };
}

const classField: DesktopPluginFieldDefinition = {
  ...field(
    "class",
    "iTop class (UserRequest, Incident, or another installed class)",
  ),
  defaultValue: "UserRequest",
};
const idField: DesktopPluginFieldDefinition = {
  key: "id",
  label: "Object ID",
  type: "number",
  required: true,
};
const fieldsField: DesktopPluginFieldDefinition = {
  key: "fields",
  label: "iTop attributes (JSON)",
  type: "json",
  required: true,
};
const outputField: DesktopPluginFieldDefinition = {
  ...field("outputFields", "Returned attributes"),
  defaultValue: "*",
};
const commentField = field("comment", "Audit comment");

function teemipClassField(operation: string): DesktopPluginFieldDefinition {
  const classes = [...(TEEMIP_PARENT_CLASSES.get(operation) ?? [])];
  return {
    ...field("class", `Parent class (${classes.join(" or ")})`),
    enumValues: classes,
    defaultValue: classes[0],
  };
}

const teemipFieldsField: DesktopPluginFieldDefinition = {
  key: "fields",
  label: "Attributes of the new IP address (JSON, optional)",
  type: "json",
  required: false,
};

function action(
  id: string,
  title: string,
  operation: string,
  fields: DesktopPluginFieldDefinition[],
  riskLevel: DesktopPluginActionRiskLevel,
): DesktopCodePluginAction {
  return {
    id,
    title,
    description: title,
    riskLevel,
    fields,
    execute: (context) => executeOperation(context, operation, riskLevel),
  };
}

/** BitSentry Desktop and Dashboard plugin for iTop REST/JSON CRUD, lifecycle, and TeemIP operations. */
export const plugin: DesktopCodePlugin = {
  metadata: {
    contractVersion: CURRENT_PLUGIN_CONTRACT_VERSION,
    persistence: {
      configVersion: 1,
      destinationField: "endpoint",
      configFields: [
        {
          key: "endpoint",
          label: "Instance URL",
          type: "string",
          required: true,
        },
        {
          key: "ticketMapping",
          label: "Ticket fields and lifecycle mapping",
          type: "json",
          required: false,
        },
      ],
      resources: [
        { type: "ticket", stateVersion: 1, readActionId: "get_object" },
      ],
      eventChannels: [],
    },
  },
  persistence: {
    validateConfig(config) {
      return {
        ...config,
        endpoint: normalizeBaseUrl(config.endpoint, "endpoint"),
      };
    },
    validateResourceState({ resourceType, version, state }) {
      if (resourceType !== "ticket") {
        throw new Error(`Unsupported resource type: ${resourceType}`);
      }
      if (version !== 1) {
        throw new Error(`Unsupported ticket state version: ${String(version)}`);
      }
      if (!isPlainRecord(state)) {
        throw new Error("Resource state must be a JSON object");
      }
      return state;
    },
  },
  id: "itop",
  name: "iTop",
  version: PLUGIN_VERSION,
  type: "data_source",
  description:
    "CRUD for iTop tickets, requests, and CMDB objects, with lifecycle transitions, related-object lookup, and TeemIP IP registration.",
  auth: {
    requiredSets: [["authToken"], ["username", "password"]],
    fields: [
      field(
        "baseUrl",
        "Legacy runbook instance URL (named connections use configuration)",
      ),
      {
        ...field("authToken", "iTop application/personal token"),
        secret: true,
      },
      field("username", "Username (when not using a token)"),
      {
        ...field("password", "Password (when not using a token)"),
        secret: true,
      },
    ],
  },
  actions: [
    action(
      "list_operations",
      "Discover supported iTop operations",
      "list_operations",
      [],
      "read",
    ),
    action(
      "create_object",
      "Create iTop ticket, request, or object",
      "core/create",
      [classField, fieldsField, outputField, commentField],
      "write",
    ),
    action(
      "get_object",
      "Read iTop ticket, request, or object",
      "core/get",
      [classField, idField, outputField],
      "read",
    ),
    action(
      "list_objects",
      "Search iTop tickets, requests, or objects",
      "core/get",
      [
        classField,
        field("query", "OQL query"),
        outputField,
        {
          key: "limit",
          label: "Page size (1-100)",
          type: "number",
          required: false,
          defaultValue: 25,
        },
        {
          key: "page",
          label: "Page (starts at 1)",
          type: "number",
          required: false,
          defaultValue: 1,
        },
      ],
      "read",
    ),
    action(
      "update_object",
      "Update iTop ticket, request, or object",
      "core/update",
      [classField, idField, fieldsField, outputField, commentField],
      "write",
    ),
    action(
      "delete_object",
      "Delete iTop ticket, request, or object",
      "core/delete",
      [
        classField,
        idField,
        commentField,
        {
          key: "simulate",
          label: "Preview deletion and dependent objects",
          type: "boolean",
          required: false,
          defaultValue: true,
        },
        {
          key: "confirmDelete",
          label: "Confirm actual deletion",
          type: "boolean",
          required: false,
          defaultValue: false,
        },
      ],
      "write",
    ),
    action(
      "apply_stimulus",
      "Transition an iTop ticket or object",
      "core/apply_stimulus",
      [
        classField,
        idField,
        field("stimulus", "Lifecycle stimulus (for example ev_assign)", true),
        { ...fieldsField, required: false },
        outputField,
        commentField,
      ],
      "write",
    ),
    action(
      "get_related",
      "Read related iTop objects",
      "core/get_related",
      [
        classField,
        idField,
        field("relation", "Relation (default impacts)"),
        {
          key: "depth",
          label: "Relation depth (1-10)",
          type: "number",
          required: false,
          defaultValue: 1,
        },
        {
          ...field("direction", "Direction"),
          enumValues: ["up", "down"],
          defaultValue: "down",
        },
      ],
      "read",
    ),
    action(
      "get_teemip_version",
      "Read the TeemIP web services version",
      "teemip/get_webservices_version",
      [],
      "read",
    ),
    action(
      "get_teemip_subnet_ip_counts",
      "Count registered and free IP addresses in TeemIP subnets",
      COUNT_SUBNET_IPS,
      [
        teemipClassField(COUNT_SUBNET_IPS),
        {
          key: "id",
          label: "Subnet ID (or use an OQL query)",
          type: "number",
          required: false,
        },
        field("query", "OQL query selecting subnets"),
      ],
      "read",
    ),
    action(
      "create_teemip_ip_in_subnet",
      "Register the next free IP address in a TeemIP subnet",
      "teemip/pick_ip_address_in_subnet",
      [
        teemipClassField("teemip/pick_ip_address_in_subnet"),
        { ...idField, label: "Subnet ID" },
        teemipFieldsField,
        outputField,
        commentField,
      ],
      "write",
    ),
    action(
      "create_teemip_ip_in_range",
      "Register the next free IP address in a TeemIP IP range",
      "teemip/pick_ip_address_in_range",
      [
        teemipClassField("teemip/pick_ip_address_in_range"),
        { ...idField, label: "IP range ID" },
        teemipFieldsField,
        outputField,
        commentField,
      ],
      "write",
    ),
    action(
      "create_teemip_subnet_in_block",
      "Register the next free subnet in a TeemIP IP block",
      PICK_SUBNET,
      [
        teemipClassField(PICK_SUBNET),
        { ...idField, label: "IP block ID" },
        {
          ...fieldsField,
          label:
            "New subnet attributes (JSON), including mask: 255.255.255.0 for IPv4 or a prefix length for IPv6",
        },
        outputField,
        commentField,
      ],
      "write",
    ),
  ],
};

export default plugin;
