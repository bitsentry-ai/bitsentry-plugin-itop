import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import pluginModule from "../dist/plugin.js";

const { plugin } = pluginModule;
const BASE_URL = "https://itop.example.com/itop";
const CREATED_IP = { code: 0, message: null, objects: { "IPv4Address::7": { code: 0, message: "created", class: "IPv4Address", key: "7", fields: { ip: "10.0.0.5" } } } };

let requests;
let reply;
let originalFetch;
let originalAllowlist;

beforeEach(() => {
  requests = [];
  reply = CREATED_IP;
  originalFetch = globalThis.fetch;
  originalAllowlist = process.env.ITOP_ALLOWED_BASE_URLS;
  process.env.ITOP_ALLOWED_BASE_URLS = BASE_URL;
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), form: new URLSearchParams(init.body) });
    return new Response(JSON.stringify(reply), { status: 200, headers: { "Content-Type": "application/json" } });
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalAllowlist === undefined) delete process.env.ITOP_ALLOWED_BASE_URLS;
  else process.env.ITOP_ALLOWED_BASE_URLS = originalAllowlist;
});

function run(actionId, input) {
  const action = plugin.actions.find((candidate) => candidate.id === actionId);
  assert.ok(action, `missing action ${actionId}`);
  return action.execute({ actionId, input, auth: { baseUrl: BASE_URL, authToken: "token" } });
}

function sentBody() {
  assert.equal(requests.length, 1);
  return JSON.parse(requests[0].form.get("json_data"));
}

describe("TeemIP REST commands", () => {
  it("marks the commands that register IP addresses or subnets as writes", () => {
    const risk = Object.fromEntries(plugin.actions.map((action) => [action.id, action.riskLevel]));
    assert.equal(risk.get_teemip_version, "read");
    assert.equal(risk.get_teemip_subnet_ip_counts, "read");
    assert.equal(risk.create_teemip_ip_in_subnet, "write");
    assert.equal(risk.create_teemip_ip_in_range, "write");
    assert.equal(risk.create_teemip_subnet_in_block, "write");
  });

  it("reads the TeemIP web services version", async () => {
    reply = { code: 0, message: "TeemIp WEB Services version running is: 1.3" };
    const result = await run("get_teemip_version", {});
    assert.equal(result.ok, true);
    assert.deepEqual(sentBody(), { operation: "teemip/get_webservices_version" });
  });

  it("counts the IPs of one subnet by numeric ID", async () => {
    reply = { code: 0, message: "Found: 1", objects: { "IPv4Subnet::3": { code: 0, message: "computed", class: "IPv4Subnet", key: "3", fields: {} } } };
    const result = await run("get_teemip_subnet_ip_counts", { id: 3 });
    assert.equal(result.ok, true);
    assert.deepEqual(sentBody(), { operation: "teemip/get_nb_of_registered_ips_in_subnet", class: "IPv4Subnet", key: 3 });
  });

  it("counts the IPs of the subnets an OQL query selects", async () => {
    reply = { code: 0, message: "Found: 0", objects: null };
    await run("get_teemip_subnet_ip_counts", { class: "IPv6Subnet", query: "SELECT IPv6Subnet WHERE org_id = 2" });
    assert.deepEqual(sentBody(), { operation: "teemip/get_nb_of_registered_ips_in_subnet", class: "IPv6Subnet", key: "SELECT IPv6Subnet WHERE org_id = 2" });
  });

  it("registers the next free IP in one subnet with the given attributes", async () => {
    const result = await run("create_teemip_ip_in_subnet", { id: 3, fields: { short_name: "web-01" }, comment: "New web server" });
    assert.equal(result.ok, true);
    assert.deepEqual(sentBody(), {
      operation: "teemip/pick_ip_address_in_subnet", class: "IPv4Subnet", key: 3,
      fields: { short_name: "web-01" }, output_fields: "*", comment: "New web server",
    });
  });

  it("registers the next free IP in one IP range", async () => {
    await run("create_teemip_ip_in_range", { class: "IPv6Range", id: 9 });
    assert.deepEqual(sentBody(), {
      operation: "teemip/pick_ip_address_in_range", class: "IPv6Range", key: 9,
      fields: {}, output_fields: "*", comment: "BitSentry runbook action",
    });
  });

  it("registers the next free subnet of the requested mask in one IP block", async () => {
    reply = { code: 0, message: null, objects: { "IPv4Subnet::11": { code: 0, message: "created", class: "IPv4Subnet", key: "11", fields: {} } } };
    await run("create_teemip_subnet_in_block", { id: 4, fields: { mask: "255.255.255.0", name: "lab" } });
    assert.deepEqual(sentBody(), {
      operation: "teemip/pick_subnet_in_block", class: "IPv4Block", key: 4,
      fields: { mask: "255.255.255.0", name: "lab" }, output_fields: "*", comment: "BitSentry runbook action",
    });
  });

  it("refuses a subnet request without a mask before contacting iTop", async () => {
    await assert.rejects(run("create_teemip_subnet_in_block", { id: 4, fields: { name: "lab" } }), /mask/);
    assert.deepEqual(requests, []);
  });

  it("refuses a parent class the TeemIP command does not accept before contacting iTop", async () => {
    await assert.rejects(run("create_teemip_ip_in_subnet", { class: "IPv4Block", id: 3 }), /IPv4Subnet or IPv6Subnet/);
    await assert.rejects(run("get_teemip_subnet_ip_counts", { class: "UserRequest" }), /IPv4Subnet or IPv6Subnet/);
    assert.deepEqual(requests, []);
  });

  it("refuses an OQL key for a command that registers objects", async () => {
    await assert.rejects(run("create_teemip_ip_in_subnet", { query: "SELECT IPv4Subnet" }), /id must be an integer/);
    assert.deepEqual(requests, []);
  });

  it("reports a TeemIP refusal such as a full subnet as a failure", async () => {
    reply = { code: 100, message: "There is no free IP in the subnet (above configured offset, if any)" };
    const result = await run("create_teemip_ip_in_subnet", { id: 3 });
    assert.equal(result.ok, false);
    assert.deepEqual(result.data, { code: 100 });
  });

  it("does not report success unless iTop confirms exactly one registered object", async () => {
    reply = { code: 0, message: null, objects: {} };
    await assert.rejects(run("create_teemip_ip_in_range", { id: 9 }), /exactly one/);
  });
});
