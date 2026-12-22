import type {
  DesktopCodePlugin,
  DesktopCodePluginAction,
  DesktopPluginActionRiskLevel,
  DesktopPluginCodeActionContext,
  DesktopPluginCodeActionHandlerResult,
  DesktopPluginFieldDefinition,
} from "@bitsentry/plugin-sdk";
import {
  checkOperationDeadline,
  collectSecrets,
  fetchJson,
  formatNormalizedBaseUrl,
  resolveAllowedBaseUrl,
  validateBaseUrl,
} from "@bitsentry/plugin-sdk/http";
import {
  isPlainRecord,
  readOptionalString,
  requireRecord,
  requireSafeInt,
  requireString,
} from "@bitsentry/plugin-sdk/parsers";
import {
  CURRENT_PLUGIN_CONTRACT_VERSION,
  pluginError,
  pluginField,
  pluginSuccess,
} from "@bitsentry/plugin-sdk/runtime";
import { buildItopApiError, buildTransportOrHttpError } from "./errors.js";

const PLUGIN_VERSION = "0.3.0";
const ITOP_REST_API_VERSION = "1.4";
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
  ...[...TEEMIP_PARENT_CLASSES.keys()].filter((op) => op !== COUNT_SUBNET_IPS),
]);

const DELETE_OK_CODES = new Set<unknown>([0, 2, 5]);

function normalizeBaseUrl(value: unknown, label: string): string {
  return formatNormalizedBaseUrl(
    validateBaseUrl(requireString(value, label), { preservePath: true }),
  );
}

function defaultComment(input: Record<string, unknown>): string {
  return requireString(input.comment ?? "BitSentry runbook action", "comment");
}

function resolveEndpointUrl(value: unknown): string {
  const base = resolveAllowedBaseUrl(value, {
    envVars: ["ITOP_ALLOWED_BASE_URLS"],
    exactMatch: true,
    requireAllowlist: true,
    serviceName: "iTop",
    fieldName: "baseUrl",
  });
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
      key = requireSafeInt(input.id, "id");
    }
    return { operation, class: className, key };
  }
  const key = requireSafeInt(input.id, "id");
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
    comment: defaultComment(input),
  };
}

function buildMutationParameters(
  input: Record<string, unknown>,
  operation: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    comment: defaultComment(input),
  };
  if (operation === "core/delete") {
    if (input.simulate !== undefined && typeof input.simulate !== "boolean") {
      throw new Error("simulate must be a boolean");
    }
    const simulate = input.simulate ?? true;
    body.simulate = simulate;
    if (!simulate && input.confirmDelete !== true) {
      throw new Error("confirmDelete must be true for actual deletion");
    }
    return body;
  }
  body.output_fields = requireString(input.outputFields ?? "*", "outputFields");
  const fields = requireRecord(input.fields ?? {}, "fields");
  if (operation !== "core/apply_stimulus" && Object.keys(fields).length === 0) {
    throw new Error("fields cannot be empty");
  }
  body.fields = fields;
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
      body.key = requireSafeInt(input.id, "id");
    }
    body.limit = requireSafeInt(input.limit, "limit", {
      fallback: 25,
      max: 100,
    });
    body.page = requireSafeInt(input.page, "page", { fallback: 1 });
    body.output_fields = requireString(
      input.outputFields ?? "*",
      "outputFields",
    );
    return body;
  }
  if (operation === "core/get_related") {
    const direction = input.direction ?? "down";
    if (direction !== "up" && direction !== "down") {
      throw new Error("direction must be up or down");
    }
    return {
      ...body,
      key: requireSafeInt(input.id, "id"),
      output_fields: requireString(input.outputFields ?? "*", "outputFields"),
      relation: requireString(input.relation ?? "impacts", "relation"),
      depth: requireSafeInt(input.depth, "depth", { fallback: 1, max: 10 }),
      direction,
    };
  }
  if (operation !== "core/create") {
    body.key = requireSafeInt(input.id, "id");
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
  if (typeof auth.password !== "string" || auth.password.length === 0) {
    throw new Error("password is required");
  }
  form.set("auth_pwd", auth.password);
}

function extractObjects(
  rawObjects: unknown,
): [string, Record<string, unknown>][] | undefined {
  if (rawObjects === null || rawObjects === undefined) {
    return [];
  }
  if (Array.isArray(rawObjects)) {
    return rawObjects.length === 0 ? [] : undefined;
  }
  if (!isPlainRecord(rawObjects)) {
    return undefined;
  }
  const entries: [string, Record<string, unknown>][] = [];
  for (const [key, value] of Object.entries(rawObjects)) {
    if (!isPlainRecord(value)) {
      return undefined;
    }
    entries.push([key, value]);
  }
  return entries;
}

function postWriteWarning(
  operation: string,
  status: number,
  payload: Record<string, unknown>,
  confirmedObjectCount: number | null,
): DesktopPluginCodeActionHandlerResult {
  let desc = "an unrecognized objects shape";
  if (confirmedObjectCount !== null) {
    desc = `${String(confirmedObjectCount)} modified objects`;
  }
  return pluginSuccess(
    `iTop ${operation} completed with warning: response confirmed ${desc}; verify in iTop before retrying.`,
    {
      ...payload,
      warning: "POST_WRITE_CONFIRMATION_AMBIGUOUS",
      warningMessage: `iTop returned code 0 for ${operation} with ${desc}. Verify state in iTop before retrying.`,
      confirmedObjectCount,
      reconcileRequired: true,
    },
    status,
  );
}

function findObjectError(
  operation: string,
  entries: readonly [string, Record<string, unknown>][],
  rawObjects: unknown,
  secrets: readonly string[],
): DesktopPluginCodeActionHandlerResult | undefined {
  for (const [objectKey, record] of entries) {
    let ok = record.code === 0;
    if (operation === "core/delete") {
      ok = DELETE_OK_CODES.has(record.code);
    }
    if (!ok) {
      return buildItopApiError(record.code, record.message, secrets, {
        objectKey,
        className: readOptionalString(record.class),
        key: record.key,
        objects: operation === "core/delete" ? rawObjects : undefined,
      });
    }
  }
  return undefined;
}

function evaluateItopPayload(
  actionId: string,
  operation: string,
  requestBody: Record<string, unknown>,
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
    return buildItopApiError(rawData.code, rawData.message, secrets, {
      objects: operation === "core/delete" ? rawData.objects : undefined,
    });
  }
  const realDelete =
    operation === "core/delete" && requestBody.simulate === false;
  const entries = extractObjects(rawData.objects);
  if (entries === undefined) {
    if (SINGLE_OBJECT_WRITES.has(operation) || realDelete) {
      return postWriteWarning(operation, httpStatus, rawData, null);
    }
    return pluginError(
      502,
      "iTop response contained an invalid objects structure.",
      {
        category: "upstream",
      },
    );
  }
  if (actionId === "get_object" && entries.length === 0) {
    return pluginError(404, "iTop object was not found.", {
      category: "not_found",
    });
  }
  const objectError = findObjectError(
    operation,
    entries,
    rawData.objects,
    secrets,
  );
  if (objectError !== undefined) {
    return objectError;
  }
  if (SINGLE_OBJECT_WRITES.has(operation) && entries.length !== 1) {
    return postWriteWarning(operation, httpStatus, rawData, entries.length);
  }
  if (realDelete && entries.length === 0) {
    return postWriteWarning(operation, httpStatus, rawData, 0);
  }
  return pluginSuccess(`iTop ${operation} succeeded`, rawData, httpStatus);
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
    requireSafeInt(context.input.id, "id");
  }
  const body = buildParameters(context.input, operation);
  const form = new URLSearchParams({
    version: ITOP_REST_API_VERSION,
    json_data: JSON.stringify(body),
  });
  applyCredentials(form, context.auth);
  const { authToken, username, password } = context.auth;
  const secrets = collectSecrets(authToken, username, password);

  const preflight = checkOperationDeadline(context.operation);
  if (preflight !== undefined) {
    const isTimeout = preflight.kind === "timeout";
    let summary = "iTop request was cancelled.";
    if (isTimeout) {
      summary = "iTop operation deadline exceeded.";
    }
    return pluginError(isTimeout ? 504 : 502, summary, {
      category: "upstream",
      ...(isTimeout ? { timedOut: true } : { cancelled: true }),
      attempts: 0,
    });
  }

  const isRead = riskLevel === "read";
  const result = await fetchJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
    operation: context.operation,
    idempotent: isRead,
    secrets,
    label: "iTop response",
  });

  if (!result.ok) {
    return buildTransportOrHttpError(result, secrets, !isRead);
  }
  return evaluateItopPayload(
    context.actionId,
    operation,
    body,
    result.status,
    result.data,
    secrets,
  );
}

const classField = pluginField(
  "class",
  "iTop class (UserRequest, Incident, or another installed class)",
  { defaultValue: "UserRequest" },
);
const idField = pluginField("id", "Object ID", {
  type: "number",
  required: true,
});
const fieldsField = pluginField("fields", "iTop attributes (JSON)", {
  type: "json",
  required: true,
});
const outputField = pluginField("outputFields", "Returned attributes", {
  defaultValue: "*",
});
const commentField = pluginField("comment", "Audit comment");
const teemipFieldsField = pluginField(
  "fields",
  "Attributes of the new IP address (JSON, optional)",
  { type: "json" },
);

function teemipClassField(operation: string): DesktopPluginFieldDefinition {
  const classes = [...(TEEMIP_PARENT_CLASSES.get(operation) ?? [])];
  return pluginField("class", `Parent class (${classes.join(" or ")})`, {
    enumValues: classes,
    defaultValue: classes[0],
  });
}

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
        pluginField("endpoint", "Instance URL", { required: true }),
        pluginField("ticketMapping", "Ticket fields and lifecycle mapping", {
          type: "json",
        }),
      ],
      resources: [
        { type: "ticket", stateVersion: 1, readActionId: "get_object" },
      ],
      eventChannels: [],
    },
  },
  persistence: {
    validateConfig(config) {
      const normalized: Record<string, unknown> = {
        endpoint: normalizeBaseUrl(config.endpoint, "endpoint"),
      };
      if (config.ticketMapping !== undefined) {
        normalized.ticketMapping = config.ticketMapping;
      }
      return normalized;
    },
    validateResourceState({ resourceType, version, state }) {
      if (resourceType !== "ticket") {
        throw new Error(`Unsupported resource type: ${resourceType}`);
      }
      if (version !== 1) {
        throw new Error(`Unsupported ticket state version: ${String(version)}`);
      }
      return requireRecord(state, "Resource state");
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
      pluginField(
        "baseUrl",
        "Legacy runbook instance URL (named connections use configuration)",
      ),
      pluginField("authToken", "iTop application/personal token", {
        secret: true,
      }),
      pluginField("username", "Username (when not using a token)"),
      pluginField("password", "Password (when not using a token)", {
        secret: true,
      }),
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
        pluginField("query", "OQL query"),
        outputField,
        pluginField("limit", "Page size (1-100)", {
          type: "number",
          defaultValue: 25,
        }),
        pluginField("page", "Page (starts at 1)", {
          type: "number",
          defaultValue: 1,
        }),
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
        pluginField("simulate", "Preview deletion and dependent objects", {
          type: "boolean",
          defaultValue: true,
        }),
        pluginField("confirmDelete", "Confirm actual deletion", {
          type: "boolean",
          defaultValue: false,
        }),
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
        pluginField("stimulus", "Lifecycle stimulus (for example ev_assign)", {
          required: true,
        }),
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
        pluginField("relation", "Relation (default impacts)"),
        pluginField("depth", "Relation depth (1-10)", {
          type: "number",
          defaultValue: 1,
        }),
        pluginField("direction", "Direction", {
          enumValues: ["up", "down"],
          defaultValue: "down",
        }),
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
        pluginField("id", "Subnet ID (or use an OQL query)", {
          type: "number",
        }),
        pluginField("query", "OQL query selecting subnets"),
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
