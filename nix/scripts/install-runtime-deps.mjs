// Copies the runtime dependency closure of the server and desktop bundles from
// the workspace node_modules into the packaged app, keeping pnpm's isolated layout.
// Usage: node install-runtime-deps.mjs <workspace root> <destination root>

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const [workspaceRoot, destinationRoot] = process.argv.slice(2).map((p) => NodePath.resolve(p));
if (!workspaceRoot || !destinationRoot) {
  console.error("usage: install-runtime-deps.mjs <workspace root> <destination root>");
  process.exit(1);
}

const importUpstream = (file) =>
  import(NodeURL.pathToFileURL(NodePath.join(workspaceRoot, "scripts/lib", file)).href);

const { isRuntimeExternalCliDependency } = await importUpstream("cli-external-packages.ts");
const { isDesktopRuntimeExternalDependency } = await importUpstream("desktop-external-packages.ts");

const readJson = (file) => JSON.parse(NodeFS.readFileSync(file, "utf8"));

const workspaces = [
  { directory: "apps/server", isRuntimeDependency: isRuntimeExternalCliDependency },
  { directory: "apps/desktop", isRuntimeDependency: isDesktopRuntimeExternalDependency },
];

const storeRoot = NodeFS.realpathSync(NodePath.join(workspaceRoot, "node_modules/.pnpm"));
const storeEntryOf = (packageDirectory) => {
  const relative = NodePath.relative(storeRoot, packageDirectory);
  if (relative.startsWith("..") || NodePath.isAbsolute(relative)) {
    throw new Error(`${packageDirectory} is not inside ${storeRoot}`);
  }
  return relative.split(NodePath.sep)[0];
};

const typeOnlyPeers = new Set(["typescript"]);

const storeEntries = new Set();
const visited = new Set();
const roots = new Map();

const visit = (nodeModulesDirectory, name, optional) => {
  const link = NodePath.join(nodeModulesDirectory, name);
  if (!NodeFS.existsSync(link)) {
    if (optional) return undefined;
    throw new Error(`Missing required dependency ${name} in ${nodeModulesDirectory}`);
  }

  const packageDirectory = NodeFS.realpathSync(link);
  if (visited.has(packageDirectory)) return packageDirectory;
  visited.add(packageDirectory);
  storeEntries.add(storeEntryOf(packageDirectory));

  const manifest = readJson(NodePath.join(packageDirectory, "package.json"));
  const siblings = NodePath.join(packageDirectory, ...name.split("/").map(() => ".."));
  const optionalPeers = new Set(
    Object.entries(manifest.peerDependenciesMeta ?? {})
      .filter(([, meta]) => meta?.optional)
      .map(([peer]) => peer),
  );

  for (const dependency of Object.keys(manifest.dependencies ?? {})) {
    visit(siblings, dependency, false);
  }
  for (const dependency of Object.keys(manifest.optionalDependencies ?? {})) {
    visit(siblings, dependency, true);
  }
  for (const dependency of Object.keys(manifest.peerDependencies ?? {})) {
    if (typeOnlyPeers.has(dependency)) continue;
    visit(siblings, dependency, optionalPeers.has(dependency));
  }

  return packageDirectory;
};

for (const { directory, isRuntimeDependency } of workspaces) {
  const manifest = readJson(NodePath.join(workspaceRoot, directory, "package.json"));
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    if (!isRuntimeDependency(name)) continue;
    const packageDirectory = visit(
      NodePath.join(workspaceRoot, directory, "node_modules"),
      name,
      false,
    );
    if (roots.has(name) && roots.get(name) !== packageDirectory) {
      throw new Error(`${name} resolves to different packages across workspaces`);
    }
    roots.set(name, packageDirectory);
  }
}

const destinationNodeModules = NodePath.join(destinationRoot, "node_modules");
const destinationStore = NodePath.join(destinationNodeModules, ".pnpm");
NodeFS.mkdirSync(destinationStore, { recursive: true });

for (const entry of [...storeEntries].sort()) {
  NodeFS.cpSync(NodePath.join(storeRoot, entry), NodePath.join(destinationStore, entry), {
    recursive: true,
    verbatimSymlinks: true,
  });
}

for (const [name, packageDirectory] of [...roots].sort(([a], [b]) => a.localeCompare(b))) {
  const link = NodePath.join(destinationNodeModules, name);
  const target = NodePath.join(destinationStore, NodePath.relative(storeRoot, packageDirectory));
  NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
  NodeFS.symlinkSync(NodePath.relative(NodePath.dirname(link), target), link);
}

console.log(
  `Installed ${roots.size} runtime dependencies (${storeEntries.size} packages): ${[...roots.keys()].sort().join(", ")}`,
);
