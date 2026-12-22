import { readFileSync } from "node:fs";
import path from "node:path";
import {
  CURRENT_PLUGIN_CONTRACT_VERSION,
  assertPluginManifestSafety,
  assertPluginPersistenceContract,
  assertSupportedPluginContractVersion,
  desktopCodePluginSchema,
  toPluginDescriptor,
  validatePluginConnectionConfig,
  validatePluginResourceState,
  type DesktopPluginCodeActionContext,
  type DesktopPluginCodeActionHandlerResult,
} from "@bitsentry/plugin-sdk";
import { isPlainRecord } from "@bitsentry/plugin-sdk/parsers";
import {
  createJsonResponse,
  createStubFetch,
  createTestActionContext,
  createTestOperationContext,
  createTextResponse,
  type StubFetch,
  type StubFetchStep,
} from "@bitsentry/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { plugin } from "./plugin.js";

const BASE_URL = "https://itop.example.com/itop";
const SECRET_TOKEN = "itop-secret-token-9f8e7d6c";
const SECRET_PASSWORD = "  p@ss&word,secret 123  ";

const OK_OBJECT_PAYLOAD = {
  code: 0,
  message: null,
  objects: {
    "UserRequest::1": {
      code: 0,
      message: "",
      class: "UserRequest",
      key: "1",
      fields: { title: "Disk full" },
    },
  },
};

const CREATED_IP_PAYLOAD = {
  code: 0,
  message: null,
  objects: {
    "IPv4Address::7": {
      code: 0,
      message: "created",
      class: "IPv4Address",
      key: "7",
      fields: { ip: "10.0.0.5" },
    },
  },
};

let originalFetch: typeof fetch;
let originalAllowlist: string | undefined;

beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalAllowlist = process.env.ITOP_ALLOWED_BASE_URLS;
  process.env.ITOP_ALLOWED_BASE_URLS = BASE_URL;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalAllowlist === undefined) {
    delete process.env.ITOP_ALLOWED_BASE_URLS;
  } else {
    process.env.ITOP_ALLOWED_BASE_URLS = originalAllowlist;
  }
});

function installFetch(steps: readonly StubFetchStep[]): StubFetch {
  const stub = createStubFetch(steps);
  globalThis.fetch = stub;
  return stub;
}

async function runAction(
  actionId: string,
  input: Record<string, unknown>,
  overrides?: Partial<DesktopPluginCodeActionContext>,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const target = plugin.actions.find((candidate) => candidate.id === actionId);
  expect(target).toBeDefined();
  const context = createTestActionContext({
    pluginId: plugin.id,
    actionId,
    input,
    auth: { baseUrl: BASE_URL, authToken: SECRET_TOKEN },
    ...overrides,
  });
  return target!.execute(context);
}

function sentForm(stub: StubFetch, index = 0): URLSearchParams {
  const call = stub.calls.at(index);
  expect(call).toBeDefined();
  return new URLSearchParams(call!.body ?? "");
}

function sentJsonData(stub: StubFetch, index = 0): unknown {
  const raw = sentForm(stub, index).get("json_data");
  expect(raw).not.toBeNull();
  return JSON.parse(raw!) as unknown;
}

function readPackageVersion(): string {
  const raw = readFileSync(path.resolve(__dirname, "../package.json"), "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainRecord(parsed) || typeof parsed.version !== "string") {
    throw new Error("package.json must declare a string version");
  }
  return parsed.version;
}

describe("iTop plugin contract and persistence", () => {
  it("satisfies SDK 0.2.0 schema, manifest safety, persistence contract, and version match", () => {
    const parsed = desktopCodePluginSchema.parse(plugin);
    assertPluginPersistenceContract(parsed);
    const descriptor = toPluginDescriptor(parsed);
    assertSupportedPluginContractVersion(descriptor);
    assertPluginManifestSafety(descriptor);
    expect(parsed.metadata?.contractVersion).toBe(
      CURRENT_PLUGIN_CONTRACT_VERSION,
    );
    expect(parsed.version).toBe(readPackageVersion());
  });

  it("normalizes persisted connection config endpoint, strips unknown keys, and rejects unsafe URLs", () => {
    const validated = validatePluginConnectionConfig(plugin, 1, {
      endpoint: "https://itop.example.com/itop///",
    });
    expect(validated).toEqual({ endpoint: "https://itop.example.com/itop" });
    expect(
      plugin.persistence!.validateConfig({
        endpoint: "https://itop.example.com/itop/",
        ticketMapping: { priority: "urgency" },
        unexpectedSecret: "should-not-persist",
      }),
    ).toEqual({
      endpoint: "https://itop.example.com/itop",
      ticketMapping: { priority: "urgency" },
    });
    expect(() =>
      plugin.persistence!.validateConfig({
        endpoint: "http://itop.example.com/itop",
      }),
    ).toThrow(/https:/i);
    expect(() => plugin.persistence!.validateConfig({ endpoint: "" })).toThrow(
      /endpoint/i,
    );
  });

  it("validates ticket resource state and rejects wrong resourceType, version, or shape", () => {
    const state = { id: 42, ref: "R-000042" };
    expect(validatePluginResourceState(plugin, "ticket", 1, state)).toEqual(
      state,
    );
    expect(() =>
      plugin.persistence!.validateResourceState({
        resourceType: "incident",
        version: 1,
        state,
      }),
    ).toThrow(/Unsupported resource type/);
    expect(() =>
      plugin.persistence!.validateResourceState({
        resourceType: "ticket",
        version: 2,
        state,
      }),
    ).toThrow(/Unsupported ticket state version/);
    expect(() =>
      plugin.persistence!.validateResourceState({
        resourceType: "ticket",
        version: 1,
        state: ["not-an-object"],
      }),
    ).toThrow(/JSON object/);
  });
});

describe("iTop destination allowlist and HTTPS enforcement", () => {
  async function attemptDestination(
    baseUrl: string,
  ): Promise<{ error: unknown; callCount: number }> {
    const stub = installFetch([createJsonResponse(OK_OBJECT_PAYLOAD)]);
    let caught: unknown;
    try {
      await runAction(
        "get_object",
        { id: 1 },
        { auth: { baseUrl, authToken: SECRET_TOKEN } },
      );
    } catch (error: unknown) {
      caught = error;
    }
    return { error: caught, callCount: stub.calls.length };
  }

  it("refuses a base URL that is not listed", async () => {
    process.env.ITOP_ALLOWED_BASE_URLS = BASE_URL;
    const outcome = await attemptDestination("https://other.example.com/itop");
    expect(outcome.error).toBeInstanceOf(Error);
    expect(String(outcome.error)).toMatch(/ITOP_ALLOWED_BASE_URLS/);
    expect(String(outcome.error)).not.toContain(SECRET_TOKEN);
    expect(outcome.callCount).toBe(0);
  });

  it("refuses every base URL when the allowlist is empty or unset", async () => {
    delete process.env.ITOP_ALLOWED_BASE_URLS;
    const unsetOutcome = await attemptDestination(BASE_URL);
    expect(String(unsetOutcome.error)).toMatch(/ITOP_ALLOWED_BASE_URLS/);
    expect(unsetOutcome.callCount).toBe(0);

    process.env.ITOP_ALLOWED_BASE_URLS = " , ";
    const emptyOutcome = await attemptDestination(BASE_URL);
    expect(String(emptyOutcome.error)).toMatch(/ITOP_ALLOWED_BASE_URLS/);
    expect(String(emptyOutcome.error)).not.toContain(SECRET_TOKEN);
    expect(emptyOutcome.callCount).toBe(0);
  });

  it("refuses another path or subpath on a listed host", async () => {
    process.env.ITOP_ALLOWED_BASE_URLS = BASE_URL;
    const otherPath = await attemptDestination(
      "https://itop.example.com/other",
    );
    expect(String(otherPath.error)).toMatch(/ITOP_ALLOWED_BASE_URLS/);
    expect(otherPath.callCount).toBe(0);

    const subPath = await attemptDestination(
      "https://itop.example.com/itop/sub",
    );
    expect(String(subPath.error)).toMatch(/ITOP_ALLOWED_BASE_URLS/);
    expect(subPath.callCount).toBe(0);
  });

  it("reads a listed base URL at the exact REST endpoint with redirect error and POST", async () => {
    process.env.ITOP_ALLOWED_BASE_URLS =
      "https://first.example.com, https://itop.example.com/itop/";
    const stub = installFetch([createJsonResponse(OK_OBJECT_PAYLOAD)]);
    const result = await runAction(
      "get_object",
      { id: 1 },
      {
        auth: {
          baseUrl: "https://itop.example.com/itop/",
          authToken: SECRET_TOKEN,
        },
      },
    );
    expect(result.ok).toBe(true);
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]?.url).toBe(
      "https://itop.example.com/itop/webservices/rest.php",
    );
    expect(stub.calls[0]?.redirect).toBe("error");
    expect(stub.calls[0]?.method).toBe("POST");
  });

  it("prefers config.endpoint over legacy auth.baseUrl", async () => {
    const configUrl = "https://configured.example.com/itop";
    process.env.ITOP_ALLOWED_BASE_URLS = `${BASE_URL}, ${configUrl}`;
    const stub = installFetch([createJsonResponse(OK_OBJECT_PAYLOAD)]);
    const result = await runAction(
      "get_object",
      { id: 1 },
      {
        config: { endpoint: `${configUrl}/` },
        auth: { baseUrl: BASE_URL, authToken: SECRET_TOKEN },
      },
    );
    expect(result.ok).toBe(true);
    expect(stub.calls[0]?.url).toBe(`${configUrl}/webservices/rest.php`);
  });

  it.each([
    ["plain http", "http://itop.example.com/itop"],
    ["embedded credentials", "https://user:pass@itop.example.com/itop"],
    ["a query string", "https://itop.example.com/itop?debug=1"],
    ["a fragment", "https://itop.example.com/itop#top"],
  ])(
    "refuses a listed host when the base URL uses %s",
    async (_label, badUrl) => {
      process.env.ITOP_ALLOWED_BASE_URLS = BASE_URL;
      const outcome = await attemptDestination(badUrl);
      expect(outcome.error).toBeInstanceOf(Error);
      expect(String(outcome.error)).not.toContain(SECRET_TOKEN);
      expect(outcome.callCount).toBe(0);
    },
  );

  it("refuses an allowlist entry that is not a safe HTTPS URL", async () => {
    process.env.ITOP_ALLOWED_BASE_URLS = "http://itop.example.com/itop";
    const outcome = await attemptDestination(BASE_URL);
    expect(outcome.error).toBeInstanceOf(Error);
    expect(String(outcome.error)).toMatch(/ITOP_ALLOWED_BASE_URLS/);
    expect(String(outcome.error)).not.toContain(SECRET_TOKEN);
    expect(outcome.callCount).toBe(0);
  });

  it("returns an upstream error when the server responds with a redirect", async () => {
    const stub = installFetch([
      { status: 302, headers: { location: "https://evil.example.com" } },
    ]);
    const result = await runAction("get_object", { id: 1 });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(502);
    expect(result.summary).toMatch(/redirect/i);
    expect(stub.calls).toHaveLength(1);
  });
});

describe("iTop input validation, CRUD, and delete confirmation", () => {
  it("validates OQL class names and numeric bounds strictly before contacting iTop", async () => {
    const stub = installFetch([createJsonResponse(OK_OBJECT_PAYLOAD)]);
    for (const badClass of [
      "UserRequest; DROP TABLE ticket",
      "123UserRequest",
      "User-Request",
      "UserRequest WHERE 1=1",
    ]) {
      await expect(
        runAction("list_objects", { class: badClass }),
      ).rejects.toThrow(/class must be one iTop class name/);
    }
    await expect(runAction("list_objects", { limit: 101 })).rejects.toThrow(
      /limit must be an integer between 1 and 100/,
    );
    await expect(runAction("list_objects", { limit: "25" })).rejects.toThrow(
      /limit must be an integer between 1 and 100/,
    );
    await expect(runAction("list_objects", { page: 0 })).rejects.toThrow(
      /page must be an integer/,
    );
    await expect(runAction("list_objects", { page: "2" })).rejects.toThrow(
      /page must be an integer/,
    );
    await expect(
      runAction("get_related", { id: 1, depth: 11 }),
    ).rejects.toThrow(/depth must be an integer between 1 and 10/);
    await expect(
      runAction("get_related", { id: 1, depth: 1.5 }),
    ).rejects.toThrow(/depth must be an integer between 1 and 10/);
    expect(stub.calls).toHaveLength(0);
  });

  it("defaults delete_object to simulate: true, requires confirmDelete, and accepts cascade delete codes 0/2/5", async () => {
    const cascadePayload = {
      code: 0,
      message: "Deleted: 1",
      objects: {
        "UserRequest::12": {
          code: 0,
          message: "deleted",
          class: "UserRequest",
          key: "12",
        },
        "Attachment::31": {
          code: 2,
          message: "Deleted automatically",
          class: "Attachment",
          key: "31",
        },
        "Ticket::45": {
          code: 5,
          message: "Reset external keys: parent_request_id",
          class: "Ticket",
          key: "45",
        },
      },
    };
    const stub = installFetch([
      createJsonResponse(cascadePayload),
      createJsonResponse(cascadePayload),
    ]);

    const previewResult = await runAction("delete_object", { id: 12 });
    expect(previewResult.ok).toBe(true);
    expect(sentJsonData(stub, 0)).toEqual({
      operation: "core/delete",
      class: "UserRequest",
      key: 12,
      simulate: true,
      comment: "BitSentry runbook action",
    });

    await expect(
      runAction("delete_object", { id: 12, simulate: "false" }),
    ).rejects.toThrow(/simulate must be a boolean/);
    await expect(
      runAction("delete_object", { id: 12, simulate: false }),
    ).rejects.toThrow(/confirmDelete must be true/);
    expect(stub.calls).toHaveLength(1);

    const confirmedResult = await runAction("delete_object", {
      id: 12,
      simulate: false,
      confirmDelete: true,
      comment: "Cleanup confirmed",
    });
    expect(confirmedResult.ok).toBe(true);
    expect(sentJsonData(stub, 1)).toEqual({
      operation: "core/delete",
      class: "UserRequest",
      key: 12,
      simulate: false,
      comment: "Cleanup confirmed",
    });
  });

  it("maps top-level and per-object code 12 UNSAFE to 409 and preserves dependent objects plan", async () => {
    const dependentObjects = {
      "Server::7": {
        code: 12,
        message: "Cannot delete Server::7 because of manual dependencies",
        class: "Server",
        key: "7",
      },
      "lnkApplicationSolutionToFunctionalCI::9": {
        code: 12,
        message: "Must be deleted manually",
        class: "lnkApplicationSolutionToFunctionalCI",
        key: "9",
      },
    };
    installFetch([
      createJsonResponse({
        code: 12,
        message:
          "Deletion not completed, some objects must be deleted or updated manually",
        objects: dependentObjects,
      }),
      createJsonResponse({
        code: 0,
        message: null,
        objects: dependentObjects,
      }),
    ]);

    const topLevelUnsafe = await runAction("delete_object", {
      class: "Server",
      id: 7,
    });
    expect(topLevelUnsafe.ok).toBe(false);
    expect(topLevelUnsafe.status).toBe(409);
    expect(topLevelUnsafe.summary).toContain("blocked by dependent objects");
    expect(topLevelUnsafe.data).toMatchObject({
      code: 12,
      category: "validation",
      objects: dependentObjects,
    });

    const objectUnsafe = await runAction("delete_object", {
      class: "Server",
      id: 7,
    });
    expect(objectUnsafe.ok).toBe(false);
    expect(objectUnsafe.status).toBe(409);
    expect(objectUnsafe.summary).toContain("blocked by dependent objects");
    expect(objectUnsafe.data).toMatchObject({
      code: 12,
      category: "validation",
      objectKey: "Server::7",
      objects: dependentObjects,
    });
  });

  it("supports core CRUD, list_objects pagination, apply_stimulus, get_related, and username/password auth", async () => {
    const stub = installFetch([
      createJsonResponse({ code: 0, message: "Found: 0", objects: [] }),
      createJsonResponse(OK_OBJECT_PAYLOAD),
      createJsonResponse(OK_OBJECT_PAYLOAD),
      createJsonResponse(OK_OBJECT_PAYLOAD),
    ]);

    const listResult = await runAction(
      "list_objects",
      { class: "Incident", limit: 100, page: 2, outputFields: "id,ref" },
      {
        auth: { baseUrl: BASE_URL, username: "ops", password: SECRET_PASSWORD },
      },
    );
    expect(listResult.ok).toBe(true);
    expect(sentJsonData(stub, 0)).toEqual({
      operation: "core/get",
      class: "Incident",
      key: "SELECT Incident",
      limit: 100,
      page: 2,
      output_fields: "id,ref",
    });
    const authForm = sentForm(stub, 0);
    expect(authForm.get("auth_user")).toBe("ops");
    expect(authForm.get("auth_pwd")).toBe(SECRET_PASSWORD);

    const createResult = await runAction("create_object", {
      fields: { title: "Outage" },
      comment: "Incident created",
    });
    expect(createResult.ok).toBe(true);
    expect(sentJsonData(stub, 1)).toEqual({
      operation: "core/create",
      class: "UserRequest",
      fields: { title: "Outage" },
      output_fields: "*",
      comment: "Incident created",
    });

    const stimulusResult = await runAction("apply_stimulus", {
      id: 1,
      stimulus: "ev_assign",
    });
    expect(stimulusResult.ok).toBe(true);
    expect(sentJsonData(stub, 2)).toEqual({
      operation: "core/apply_stimulus",
      class: "UserRequest",
      key: 1,
      fields: {},
      output_fields: "*",
      comment: "BitSentry runbook action",
      stimulus: "ev_assign",
    });

    const relatedResult = await runAction("get_related", {
      id: 1,
      depth: 10,
      direction: "up",
    });
    expect(relatedResult.ok).toBe(true);
    expect(sentJsonData(stub, 3)).toEqual({
      operation: "core/get_related",
      class: "UserRequest",
      key: 1,
      output_fields: "*",
      relation: "impacts",
      depth: 10,
      direction: "up",
    });

    await expect(
      runAction("get_related", { id: 1, direction: "sideways" }),
    ).rejects.toThrow(/direction must be up or down/);
    await expect(
      runAction("update_object", { id: 1, fields: {} }),
    ).rejects.toThrow(/fields cannot be empty/);
  });

  it("returns 404 when get_object finds no objects (empty object or PHP empty array)", async () => {
    installFetch([
      createJsonResponse({ code: 0, message: "Found: 0", objects: {} }),
      createJsonResponse({ code: 0, message: "Found: 0", objects: [] }),
    ]);

    const emptyObjectResult = await runAction("get_object", { id: 999 });
    expect(emptyObjectResult.ok).toBe(false);
    expect(emptyObjectResult.status).toBe(404);

    const emptyArrayResult = await runAction("get_object", { id: 999 });
    expect(emptyArrayResult.ok).toBe(false);
    expect(emptyArrayResult.status).toBe(404);
  });
});

describe("TeemIP REST commands", () => {
  it("marks commands that register IP addresses or subnets as writes", () => {
    const risk = Object.fromEntries(
      plugin.actions.map((item) => [item.id, item.riskLevel]),
    );
    expect(risk.get_teemip_version).toBe("read");
    expect(risk.get_teemip_subnet_ip_counts).toBe("read");
    expect(risk.create_teemip_ip_in_subnet).toBe("write");
    expect(risk.create_teemip_ip_in_range).toBe("write");
    expect(risk.create_teemip_subnet_in_block).toBe("write");
  });

  it("reads version and counts subnet IPs by numeric ID or OQL query", async () => {
    const stub = installFetch([
      createJsonResponse({
        code: 0,
        message: "TeemIp WEB Services version running is: 1.3",
      }),
      createJsonResponse({
        code: 0,
        message: "Found: 1",
        objects: {
          "IPv4Subnet::3": {
            code: 0,
            message: "computed",
            class: "IPv4Subnet",
            key: "3",
            fields: {},
          },
        },
      }),
      createJsonResponse({ code: 0, message: "Found: 0", objects: null }),
    ]);

    const versionResult = await runAction("get_teemip_version", {});
    expect(versionResult.ok).toBe(true);
    expect(sentJsonData(stub, 0)).toEqual({
      operation: "teemip/get_webservices_version",
    });

    const byIdResult = await runAction("get_teemip_subnet_ip_counts", {
      id: 3,
    });
    expect(byIdResult.ok).toBe(true);
    expect(sentJsonData(stub, 1)).toEqual({
      operation: "teemip/get_nb_of_registered_ips_in_subnet",
      class: "IPv4Subnet",
      key: 3,
    });

    const byQueryResult = await runAction("get_teemip_subnet_ip_counts", {
      class: "IPv6Subnet",
      query: "SELECT IPv6Subnet WHERE org_id = 2",
    });
    expect(byQueryResult.ok).toBe(true);
    expect(sentJsonData(stub, 2)).toEqual({
      operation: "teemip/get_nb_of_registered_ips_in_subnet",
      class: "IPv6Subnet",
      key: "SELECT IPv6Subnet WHERE org_id = 2",
    });
  });

  it("registers IPs in subnets/ranges and subnets in blocks, and validates inputs before calling iTop", async () => {
    const stub = installFetch([
      createJsonResponse(CREATED_IP_PAYLOAD),
      createJsonResponse(CREATED_IP_PAYLOAD),
      createJsonResponse({
        code: 0,
        message: null,
        objects: {
          "IPv4Subnet::11": {
            code: 0,
            message: "created",
            class: "IPv4Subnet",
            key: "11",
            fields: {},
          },
        },
      }),
    ]);

    const subnetResult = await runAction("create_teemip_ip_in_subnet", {
      id: 3,
      fields: { short_name: "web-01" },
      comment: "New web server",
    });
    expect(subnetResult.ok).toBe(true);
    expect(sentJsonData(stub, 0)).toEqual({
      operation: "teemip/pick_ip_address_in_subnet",
      class: "IPv4Subnet",
      key: 3,
      fields: { short_name: "web-01" },
      output_fields: "*",
      comment: "New web server",
    });

    const rangeResult = await runAction("create_teemip_ip_in_range", {
      class: "IPv6Range",
      id: 9,
    });
    expect(rangeResult.ok).toBe(true);
    expect(sentJsonData(stub, 1)).toEqual({
      operation: "teemip/pick_ip_address_in_range",
      class: "IPv6Range",
      key: 9,
      fields: {},
      output_fields: "*",
      comment: "BitSentry runbook action",
    });

    const blockResult = await runAction("create_teemip_subnet_in_block", {
      id: 4,
      fields: { mask: "255.255.255.0", name: "lab" },
    });
    expect(blockResult.ok).toBe(true);
    expect(sentJsonData(stub, 2)).toEqual({
      operation: "teemip/pick_subnet_in_block",
      class: "IPv4Block",
      key: 4,
      fields: { mask: "255.255.255.0", name: "lab" },
      output_fields: "*",
      comment: "BitSentry runbook action",
    });

    await expect(
      runAction("create_teemip_subnet_in_block", {
        id: 4,
        fields: { name: "lab" },
      }),
    ).rejects.toThrow(/mask/);
    await expect(
      runAction("create_teemip_ip_in_subnet", { class: "IPv4Block", id: 3 }),
    ).rejects.toThrow(/IPv4Subnet or IPv6Subnet/);
    await expect(
      runAction("get_teemip_subnet_ip_counts", { class: "UserRequest" }),
    ).rejects.toThrow(/IPv4Subnet or IPv6Subnet/);
    await expect(
      runAction("create_teemip_ip_in_subnet", { query: "SELECT IPv4Subnet" }),
    ).rejects.toThrow(/id must be an integer/);
    expect(stub.calls).toHaveLength(3);
  });
});

describe("iTop error preservation, cause mapping, and secret redaction", () => {
  it("preserves actionable API error messages and maps real iTop causes accurately", async () => {
    installFetch([
      createJsonResponse({ code: 1, message: "Error: Invalid login" }),
      createJsonResponse({
        code: 1,
        message:
          "The current user does not have enough permissions for updating data of class UserRequest",
      }),
      createJsonResponse({
        code: 100,
        message: "Error: Invalid object UserRequest::999",
      }),
      createJsonResponse({
        code: 100,
        message:
          "Error: key: No item found for query: SELECT UserRequest WHERE id = 999",
      }),
      createJsonResponse({
        code: 100,
        message:
          "Error: Object could not be written: Unexpected value for attribute 'impact': Value not allowed [99]",
      }),
      createJsonResponse({
        code: 100,
        message: "Unexpected value for attribute 'caller_id': Null not allowed",
      }),
      createJsonResponse({
        code: 100,
        message: "Object not allowed to transition with stimulus ev_assign",
      }),
      createJsonResponse({
        code: 100,
        message:
          "There is no free IP in the subnet (above configured offset, if any)",
      }),
      createJsonResponse({
        code: 100,
        message: "MySQL server has gone away",
      }),
    ]);

    const invalidLogin = await runAction("list_operations", {});
    expect(invalidLogin.ok).toBe(false);
    expect(invalidLogin.status).toBe(401);
    expect(invalidLogin.summary).toContain("Invalid login");

    const insufficientPerms = await runAction("update_object", {
      id: 1,
      fields: { title: "X" },
    });
    expect(insufficientPerms.ok).toBe(false);
    expect(insufficientPerms.status).toBe(403);
    expect(insufficientPerms.summary).toContain(
      "does not have enough permissions",
    );

    const invalidObj = await runAction("update_object", {
      id: 999,
      fields: { title: "X" },
    });
    expect(invalidObj.ok).toBe(false);
    expect(invalidObj.status).toBe(404);
    expect(invalidObj.summary).toContain("Invalid object UserRequest::999");

    const noItem = await runAction("update_object", {
      id: 999,
      fields: { title: "X" },
    });
    expect(noItem.ok).toBe(false);
    expect(noItem.status).toBe(404);
    expect(noItem.summary).toContain("No item found");

    const valueNotAllowed = await runAction("create_object", {
      fields: { impact: 99 },
    });
    expect(valueNotAllowed.ok).toBe(false);
    expect(valueNotAllowed.status).toBe(400);
    expect(valueNotAllowed.summary).toContain("Value not allowed");

    const nullNotAllowed = await runAction("create_object", {
      fields: { title: "Missing caller" },
    });
    expect(nullNotAllowed.ok).toBe(false);
    expect(nullNotAllowed.status).toBe(400);
    expect(nullNotAllowed.summary).toContain("Null not allowed");

    const transitionErr = await runAction("apply_stimulus", {
      id: 1,
      stimulus: "ev_assign",
    });
    expect(transitionErr.ok).toBe(false);
    expect(transitionErr.status).toBe(400);
    expect(transitionErr.summary).toContain("not allowed to transition");

    const fullSubnet = await runAction("create_teemip_ip_in_subnet", { id: 3 });
    expect(fullSubnet.ok).toBe(false);
    expect(fullSubnet.status).toBe(400);
    expect(fullSubnet.data).toEqual({
      code: 100,
      category: "validation",
      message:
        "There is no free IP in the subnet (above configured offset, if any)",
    });

    const upstreamErr = await runAction("list_operations", {});
    expect(upstreamErr.ok).toBe(false);
    expect(upstreamErr.status).toBe(502);
    expect(upstreamErr.summary).toContain("MySQL server has gone away");
  });

  it("preserves per-object error messages and does not apply top-level auth code sets to object codes", async () => {
    installFetch([
      createJsonResponse({
        code: 0,
        objects: {
          "UserRequest::42": {
            code: 100,
            message:
              "Object could not be written: missing mandatory attribute 'org_id'",
            class: "UserRequest",
            key: "42",
          },
        },
      }),
      createJsonResponse({
        code: 0,
        objects: {
          "UserRequest::42": {
            code: 5,
            message: "Unexpected object engine error",
            class: "UserRequest",
            key: "42",
          },
        },
      }),
    ]);

    const validationResult = await runAction("update_object", {
      id: 42,
      fields: { title: "Broken" },
    });
    expect(validationResult.ok).toBe(false);
    expect(validationResult.status).toBe(400);
    expect(validationResult.summary).toContain("UserRequest::42");
    expect(validationResult.data).toEqual({
      code: 100,
      category: "validation",
      message:
        "Object could not be written: missing mandatory attribute 'org_id'",
      objectKey: "UserRequest::42",
      class: "UserRequest",
      key: "42",
    });

    const objectCodeFive = await runAction("update_object", {
      id: 42,
      fields: { title: "Broken" },
    });
    expect(objectCodeFive.ok).toBe(false);
    expect(objectCodeFive.status).toBe(502);
    expect(objectCodeFive.summary).not.toContain("authentication failed");
  });

  it.each([401, 500])(
    "never repeats the request when an HTTP %i answer echoes it",
    async (status) => {
      const echo = `Refused: auth_user=night.operator&auth_pwd=${encodeURIComponent(SECRET_PASSWORD)}&json_data={"comment":"Change for the network team"}`;
      installFetch([
        createTextResponse(echo, status),
        createJsonResponse({ code: 1, message: echo }, status),
      ]);

      for (let answer = 0; answer < 2; answer += 1) {
        const result = await runAction(
          "update_object",
          {
            id: 1,
            fields: { title: "X" },
            comment: "Change for the network team",
          },
          {
            auth: {
              baseUrl: BASE_URL,
              username: "night.operator",
              password: SECRET_PASSWORD,
            },
          },
        );
        expect(result.status).toBe(status);
        expect(result.summary).toContain(
          `iTop failed (HTTP ${String(status)})`,
        );
        expect(JSON.stringify(result)).not.toMatch(
          /night\.operator|auth_|network team/,
        );
      }
    },
  );

  it("redacts a login inside returned objects, and a login that is a common word keeps the category", async () => {
    const auth = {
      baseUrl: BASE_URL,
      username: "user",
      password: SECRET_PASSWORD,
    };
    installFetch([
      createJsonResponse({
        code: 12,
        message: "Blocked",
        objects: { "Server::7": { message: `Refused ${SECRET_PASSWORD}` } },
      }),
      createJsonResponse({
        code: 0,
        objects: {
          "Server::7": { code: 100, message: "The user is not allowed" },
        },
      }),
    ]);

    const blocked = await runAction(
      "delete_object",
      { class: "Server", id: 7 },
      { auth },
    );
    expect(blocked.data).toMatchObject({
      code: 12,
      objects: { "Server::7": { message: "Refused [REDACTED]" } },
    });
    const denied = await runAction(
      "update_object",
      { class: "Server", id: 7, fields: { name: "X" } },
      { auth },
    );
    expect(denied.status).toBe(403);
  });

  it("never leaks tokens or passwords with delimiters, spaces, trimmed variants, or string codes", async () => {
    installFetch([
      createJsonResponse({
        code: `ERR-${SECRET_TOKEN}`,
        message: `Rejected auth_token=${SECRET_TOKEN} and Bearer ${SECRET_TOKEN}`,
      }),
      createJsonResponse({
        code: 0,
        objects: {
          "UserRequest::1": {
            code: 100,
            message: `Echoed ops and auth_pwd=${SECRET_PASSWORD} and trimmed '${SECRET_PASSWORD.trim()}' and {"auth_pwd":"fallback-secret"}`,
            class: "UserRequest",
            key: "1",
          },
        },
      }),
      createTextResponse(
        `Upstream rejected token ${SECRET_TOKEN} and password ${SECRET_PASSWORD.trim()}`,
        500,
      ),
    ]);

    const apiError = await runAction("list_operations", {});
    expect(apiError.ok).toBe(false);
    expect(JSON.stringify(apiError)).not.toContain(SECRET_TOKEN);
    expect(apiError.summary).toContain("[REDACTED]");

    const objectError = await runAction(
      "update_object",
      { id: 1, fields: { title: "X" } },
      {
        auth: { baseUrl: BASE_URL, username: "ops", password: SECRET_PASSWORD },
      },
    );
    expect(objectError.ok).toBe(false);
    const serializedObjectError = JSON.stringify(objectError);
    expect(objectError.summary).toContain("Echoed [REDACTED] and");
    expect(serializedObjectError).not.toContain(SECRET_PASSWORD);
    expect(serializedObjectError).not.toContain(SECRET_PASSWORD.trim());
    expect(serializedObjectError).not.toContain("word,secret");
    expect(serializedObjectError).not.toContain("fallback-secret");

    const httpError = await runAction(
      "update_object",
      { id: 1, fields: { title: "X" } },
      {
        auth: {
          baseUrl: BASE_URL,
          authToken: SECRET_TOKEN,
          password: SECRET_PASSWORD,
        },
      },
    );
    expect(httpError.ok).toBe(false);
    expect(httpError.status).toBe(500);
    expect(JSON.stringify(httpError)).not.toContain(SECRET_TOKEN);
    expect(JSON.stringify(httpError)).not.toContain(SECRET_PASSWORD.trim());
  });
});

describe("iTop post-write ambiguity, malformed JSON, retries, and deadlines", () => {
  it("returns completed-with-warning instead of throwing when single-object writes or real deletes have ambiguous confirmation", async () => {
    installFetch([
      createJsonResponse({ code: 0, message: null, objects: {} }),
      createJsonResponse({ code: 0, message: null, objects: [] }),
      createJsonResponse({ code: 0, message: null, objects: null }),
      createJsonResponse({
        code: 0,
        message: null,
        objects: {
          "UserRequest::1": { code: 0, class: "UserRequest", key: "1" },
          "UserRequest::2": { code: 0, class: "UserRequest", key: "2" },
        },
      }),
      createJsonResponse({
        code: 0,
        message: null,
        objects: "unexpected-shape",
      }),
      createJsonResponse({ code: 0, message: "Deleted: 0", objects: {} }),
    ]);

    const zeroResult = await runAction("create_teemip_ip_in_range", { id: 9 });
    expect(zeroResult.ok).toBe(true);
    expect(zeroResult.status).toBe(200);
    expect(zeroResult.summary).toMatch(/warning/i);
    expect(zeroResult.summary).toMatch(/verify in iTop before retrying/i);
    expect(zeroResult.data).toMatchObject({
      code: 0,
      warning: "POST_WRITE_CONFIRMATION_AMBIGUOUS",
      confirmedObjectCount: 0,
      reconcileRequired: true,
    });

    const emptyArrayResult = await runAction("create_object", {
      fields: { title: "Array objects" },
    });
    expect(emptyArrayResult.ok).toBe(true);
    expect(emptyArrayResult.data).toMatchObject({
      warning: "POST_WRITE_CONFIRMATION_AMBIGUOUS",
      confirmedObjectCount: 0,
      reconcileRequired: true,
    });

    const nullObjectsResult = await runAction("apply_stimulus", {
      id: 1,
      stimulus: "ev_close",
    });
    expect(nullObjectsResult.ok).toBe(true);
    expect(nullObjectsResult.data).toMatchObject({
      warning: "POST_WRITE_CONFIRMATION_AMBIGUOUS",
      confirmedObjectCount: 0,
      reconcileRequired: true,
    });

    const twoResult = await runAction("create_object", {
      fields: { title: "Dup check" },
    });
    expect(twoResult.ok).toBe(true);
    expect(twoResult.data).toMatchObject({
      warning: "POST_WRITE_CONFIRMATION_AMBIGUOUS",
      confirmedObjectCount: 2,
      reconcileRequired: true,
    });

    const badShapeResult = await runAction("update_object", {
      id: 1,
      fields: { title: "X" },
    });
    expect(badShapeResult.ok).toBe(true);
    expect(badShapeResult.data).toMatchObject({
      warning: "POST_WRITE_CONFIRMATION_AMBIGUOUS",
      confirmedObjectCount: null,
      reconcileRequired: true,
    });

    const realDeleteEmpty = await runAction("delete_object", {
      id: 12,
      simulate: false,
      confirmDelete: true,
    });
    expect(realDeleteEmpty.ok).toBe(true);
    expect(realDeleteEmpty.data).toMatchObject({
      warning: "POST_WRITE_CONFIRMATION_AMBIGUOUS",
      confirmedObjectCount: 0,
      reconcileRequired: true,
    });
  });

  it("marks ambiguous write transport, timeout, invalid-JSON, body-limit, and 5xx failures with reconcileRequired", async () => {
    const stub = installFetch([
      { error: new DOMException("Timed out", "TimeoutError") },
      { error: new TypeError("socket hang up") },
      createTextResponse("<b>PHP Notice:</b> broken", 200),
      createTextResponse("Bad Gateway", 502),
      createTextResponse("x".repeat(2 * 1024 * 1024 + 100), 200),
    ]);

    const writeTimeout = await runAction("create_object", {
      fields: { title: "Timeout" },
    });
    expect(writeTimeout.ok).toBe(false);
    expect(writeTimeout.status).toBe(504);
    expect(writeTimeout.summary).toMatch(/verify in iTop before retrying/i);
    expect(writeTimeout.data).toMatchObject({
      timedOut: true,
      reconcileRequired: true,
    });

    const writeNetwork = await runAction("create_object", {
      fields: { title: "Socket drop" },
    });
    expect(writeNetwork.ok).toBe(false);
    expect(writeNetwork.status).toBe(502);
    expect(writeNetwork.summary).toMatch(/verify in iTop before retrying/i);
    expect(writeNetwork.data).toMatchObject({
      attempts: 1,
      reconcileRequired: true,
    });

    const writeInvalidJson = await runAction("create_object", {
      fields: { title: "PHP Notice" },
    });
    expect(writeInvalidJson.ok).toBe(false);
    expect(writeInvalidJson.status).toBe(502);
    expect(writeInvalidJson.summary).toMatch(/verify in iTop before retrying/i);
    expect(writeInvalidJson.data).toMatchObject({
      httpStatus: 200,
      reconcileRequired: true,
    });

    const write502 = await runAction("create_object", {
      fields: { title: "Gateway" },
    });
    expect(write502.ok).toBe(false);
    expect(write502.status).toBe(502);
    expect(write502.data).toMatchObject({ reconcileRequired: true });

    const writeBodyLimit = await runAction("create_object", {
      fields: { title: "Huge response" },
    });
    expect(writeBodyLimit.ok).toBe(false);
    expect(writeBodyLimit.status).toBe(502);
    expect(writeBodyLimit.summary).toMatch(/Narrow outputFields or limit/i);
    expect(writeBodyLimit.data).toMatchObject({ reconcileRequired: true });
    expect(stub.calls).toHaveLength(5);
  });

  it("returns structured 502 errors for malformed JSON, HTML, empty body, non-object JSON, or oversized read body", async () => {
    installFetch([
      createTextResponse("<html><body>Login required</body></html>", 200, {
        "content-type": "text/html",
      }),
      createTextResponse("{not valid json", 200),
      createTextResponse("", 200),
      createJsonResponse(["not", "an", "object"], 200),
      createTextResponse("x".repeat(2 * 1024 * 1024 + 100), 200),
    ]);

    const htmlResult = await runAction("list_operations", {});
    expect(htmlResult.ok).toBe(false);
    expect(htmlResult.status).toBe(502);
    expect(htmlResult.summary).toMatch(/HTML instead of JSON/i);

    const invalidJsonResult = await runAction("list_operations", {});
    expect(invalidJsonResult.ok).toBe(false);
    expect(invalidJsonResult.status).toBe(502);
    expect(invalidJsonResult.summary).toMatch(/invalid JSON/i);

    const emptyResult = await runAction("list_operations", {});
    expect(emptyResult.ok).toBe(false);
    expect(emptyResult.status).toBe(502);
    expect(emptyResult.summary).toMatch(/empty/i);

    const arrayResult = await runAction("list_operations", {});
    expect(arrayResult.ok).toBe(false);
    expect(arrayResult.status).toBe(502);
    expect(arrayResult.summary).toMatch(/JSON object/i);

    const oversizedRead = await runAction("list_objects", {});
    expect(oversizedRead.ok).toBe(false);
    expect(oversizedRead.status).toBe(502);
    expect(oversizedRead.summary).toMatch(/Narrow outputFields or limit/i);
  });

  it("retries transient 503 and network errors for reads but never retries writes", async () => {
    const read503Stub = installFetch([
      createTextResponse("Service Unavailable", 503, { "retry-after": "0" }),
      createJsonResponse(OK_OBJECT_PAYLOAD),
    ]);
    const read503Result = await runAction("get_object", { id: 1 });
    expect(read503Result.ok).toBe(true);
    expect(read503Stub.calls).toHaveLength(2);

    const readNetStub = installFetch([
      { error: new TypeError("ECONNRESET") },
      createJsonResponse(OK_OBJECT_PAYLOAD),
    ]);
    const readNetResult = await runAction("get_object", { id: 1 });
    expect(readNetResult.ok).toBe(true);
    expect(readNetStub.calls).toHaveLength(2);

    const writeStub = installFetch([
      createTextResponse("Service Unavailable", 503, { "retry-after": "0" }),
      createJsonResponse(OK_OBJECT_PAYLOAD),
    ]);
    const writeResult = await runAction("create_object", {
      fields: { title: "No retry" },
    });
    expect(writeResult.ok).toBe(false);
    expect(writeResult.status).toBe(503);
    expect(writeStub.calls).toHaveLength(1);
  });

  it("handles expired deadlines, pre-aborted timeout/cancel signals, and mid-flight cancellation cleanly", async () => {
    const stub = installFetch([createJsonResponse(OK_OBJECT_PAYLOAD)]);

    const expiredResult = await runAction(
      "list_operations",
      {},
      {
        operation: createTestOperationContext({
          deadlineAt: Date.now() - 1000,
        }),
      },
    );
    expect(expiredResult.ok).toBe(false);
    expect(expiredResult.status).toBe(504);

    const nanDeadline = await runAction(
      "list_operations",
      {},
      { operation: createTestOperationContext({ deadlineAt: Number.NaN }) },
    );
    expect(nanDeadline.ok).toBe(false);
    expect(nanDeadline.status).toBe(504);

    const timeoutController = new AbortController();
    timeoutController.abort(new DOMException("Timed out", "TimeoutError"));
    const preTimedOut = await runAction(
      "list_operations",
      {},
      {
        operation: createTestOperationContext({
          signal: timeoutController.signal,
        }),
      },
    );
    expect(preTimedOut.ok).toBe(false);
    expect(preTimedOut.status).toBe(504);
    expect(preTimedOut.data).toMatchObject({ timedOut: true, attempts: 0 });

    const cancelController = new AbortController();
    cancelController.abort(new Error("user cancelled"));
    const preCancelled = await runAction(
      "list_operations",
      {},
      {
        operation: createTestOperationContext({
          signal: cancelController.signal,
        }),
      },
    );
    expect(preCancelled.ok).toBe(false);
    expect(preCancelled.status).toBe(502);
    expect(preCancelled.data).toMatchObject({ cancelled: true, attempts: 0 });
    expect(stub.calls).toHaveLength(0);

    const midFlightController = new AbortController();
    installFetch([{ delayMs: 200, json: OK_OBJECT_PAYLOAD }]);
    const pending = runAction(
      "list_operations",
      {},
      {
        operation: createTestOperationContext({
          signal: midFlightController.signal,
        }),
      },
    );
    setTimeout(() => {
      midFlightController.abort(new Error("stop"));
    }, 15);
    const midFlightResult = await pending;
    expect(midFlightResult.ok).toBe(false);
    expect(midFlightResult.status).toBe(502);
    expect(midFlightResult.data).toMatchObject({ cancelled: true });
  });
});
