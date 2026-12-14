import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertPluginManifestSafety,
  assertPluginPersistenceContract,
  assertSupportedPluginContractVersion,
  desktopCodePluginSchema,
  toPluginDescriptor,
} from "@bitsentry/plugin-sdk";
import * as esbuild from "esbuild";

const require = createRequire(import.meta.url);
const rootDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const buildDir = path.join(rootDir, "build");

function validatePluginModule(rawPlugin, expectedVersion) {
  const plugin = desktopCodePluginSchema.parse(rawPlugin);
  if (plugin.version !== expectedVersion) {
    throw new Error("Plugin and package versions differ");
  }
  assertPluginPersistenceContract(plugin);
  const descriptor = toPluginDescriptor(plugin);
  assertSupportedPluginContractVersion(descriptor);
  assertPluginManifestSafety(descriptor);
  for (const verb of ["create", "get", "update", "delete"]) {
    if (!plugin.actions.some((action) => action.id.startsWith(`${verb}_`))) {
      throw new Error(`Missing CRUD action: ${verb}`);
    }
  }
  return { plugin, descriptor };
}

const metadata = JSON.parse(
  await readFile(path.join(rootDir, "package.json"), "utf8"),
);
const distModule = require(path.join(rootDir, "dist", "plugin.js"));
const { plugin, descriptor } = validatePluginModule(
  distModule.plugin,
  metadata.version,
);

const artifactName = `${plugin.id}.plugin.js`;
const artifactPath = path.join(buildDir, artifactName);
await mkdir(buildDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(rootDir, "src", "plugin.ts")],
  outfile: artifactPath,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: ["node22"],
  sourcemap: false,
  legalComments: "none",
  logLevel: "silent",
});

const bundledModule = require(artifactPath);
validatePluginModule(bundledModule.plugin, metadata.version);

const artifact = await readFile(artifactPath);
await writeFile(
  path.join(buildDir, "descriptor.json"),
  `${JSON.stringify(descriptor, null, 2)}\n`,
);
await writeFile(
  path.join(buildDir, "index.yaml"),
  `plugins:\n  ${plugin.id}:\n    description: ${JSON.stringify(plugin.description)}\n    artifactUrl: "./${artifactName}"\n`,
);
await writeFile(
  path.join(buildDir, "checksums.sha256"),
  `${createHash("sha256").update(artifact).digest("hex")}  ${artifactName}\n`,
);
process.stdout.write(
  `Validated SDK contract and built build/${artifactName}\n`,
);
