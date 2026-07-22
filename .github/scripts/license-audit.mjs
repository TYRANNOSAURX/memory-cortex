import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const allowed = new Set([
  "0BSD",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BlueOak-1.0.0",
  "CC0-1.0",
  "ISC",
  "MIT",
  "MIT-0",
  "Unlicense",
]);

const workspace = resolve(import.meta.dirname, "../..");
const cliRoot = resolve(workspace, "packages/cli");
const [sbomText, notices, packageText, binary] = await Promise.all([
  readFile(resolve(cliRoot, "dist/sbom.cdx.json"), "utf8"),
  readFile(resolve(cliRoot, "dist/THIRD_PARTY_NOTICES.txt"), "utf8"),
  readFile(resolve(cliRoot, "package.json"), "utf8"),
  readFile(resolve(cliRoot, "dist/bin.js")),
]);
const sbom = JSON.parse(sbomText);
const packageMetadata = JSON.parse(packageText);

if (
  sbom.bomFormat !== "CycloneDX" ||
  sbom.specVersion !== "1.5" ||
  sbom.version !== 1 ||
  !Array.isArray(sbom.components) ||
  sbom.components.length === 0 ||
  !Array.isArray(sbom.dependencies)
) {
  throw new Error("license audit: packaged SBOM is missing or invalid");
}
if (
  typeof packageMetadata.name !== "string" ||
  typeof packageMetadata.version !== "string" ||
  typeof packageMetadata.license !== "string"
)
  throw new Error("license audit: CLI package metadata is invalid");

verifyExpressionPolicy();

const rootRef = packagePurl(packageMetadata.name, packageMetadata.version);
const root = sbom.metadata?.component;
const binaryHash = createHash("sha256").update(binary).digest("hex");
if (
  root?.type !== "application" ||
  root["bom-ref"] !== rootRef ||
  root.name !== packageMetadata.name ||
  root.version !== packageMetadata.version ||
  root.purl !== rootRef ||
  !Array.isArray(root.licenses) ||
  root.licenses.length !== 1 ||
  root.licenses[0]?.expression !== packageMetadata.license ||
  !Array.isArray(root.hashes) ||
  !root.hashes.some(
    (hash) => hash?.alg === "SHA-256" && hash.content === binaryHash,
  )
)
  throw new Error("license audit: packaged SBOM root component is invalid");

const noticeInventory = parseNoticeInventory(notices);
const identities = new Set();
const componentRefs = [];
const unsupported = new Set();
for (const component of sbom.components) {
  if (
    component === null ||
    typeof component !== "object" ||
    component.type !== "library" ||
    typeof component.name !== "string" ||
    typeof component.version !== "string" ||
    !Array.isArray(component.licenses) ||
    component.licenses.length !== 1 ||
    typeof component.licenses[0]?.expression !== "string"
  ) {
    throw new Error("license audit: packaged SBOM component is invalid");
  }
  const identity = `${component.name}@${component.version}`;
  const componentRef = packagePurl(component.name, component.version);
  const expression = component.licenses[0].expression;
  if (identities.has(identity))
    throw new Error("license audit: packaged SBOM contains a duplicate");
  identities.add(identity);
  componentRefs.push(componentRef);
  const bundled = componentProperty(component, "memory-cortex:bundled");
  const optionalRuntime = componentProperty(
    component,
    "memory-cortex:optional-runtime",
  );
  const relationship =
    bundled === "true" && optionalRuntime === "false"
      ? "bundled"
      : bundled === "false" && optionalRuntime === "true"
        ? "optional-runtime"
        : null;
  if (
    component["bom-ref"] !== componentRef ||
    component.purl !== componentRef ||
    relationship === null
  )
    throw new Error(
      `license audit: SBOM component metadata is invalid: ${identity}`,
    );
  const notice = noticeInventory.get(identity);
  if (notice?.expression !== expression || notice.relationship !== relationship)
    throw new Error(
      `license audit: notice is missing or inconsistent: ${identity}`,
    );
  if (!acceptableExpression(expression)) unsupported.add(expression);
}

if (noticeInventory.size !== identities.size)
  throw new Error("license audit: notice and SBOM inventories differ");
for (const identity of noticeInventory.keys()) {
  if (!identities.has(identity))
    throw new Error(
      `license audit: notice has an undistributed component: ${identity}`,
    );
}

const sortedIdentities = [...identities].sort(compareText);
if (
  [...identities].some(
    (identity, index) => identity !== sortedIdentities[index],
  )
)
  throw new Error(
    "license audit: SBOM component inventory is not deterministic",
  );

validateDependencyGraph(sbom.dependencies, rootRef, componentRefs);

if (unsupported.size > 0) {
  console.error(
    `license audit: unsupported bundled license expressions: ${[...unsupported].sort(compareText).join(", ")}`,
  );
  process.exit(1);
}

console.log(
  `license audit: ${String(identities.size)} distributed component license expression(s) allowed and noticed`,
);

function acceptableExpression(expression) {
  const tokens = tokenizeExpression(expression);
  if (tokens === null || tokens.length === 0) return false;
  let index = 0;

  function parsePrimary() {
    const token = tokens[index];
    if (token === "(") {
      index += 1;
      const value = parseOr();
      if (value === null || tokens[index] !== ")") return null;
      index += 1;
      return value;
    }
    if (
      token === undefined ||
      token === ")" ||
      token === "AND" ||
      token === "OR"
    )
      return null;
    index += 1;
    return allowed.has(token);
  }

  function parseAnd() {
    let value = parsePrimary();
    if (value === null) return null;
    while (tokens[index] === "AND") {
      index += 1;
      const right = parsePrimary();
      if (right === null) return null;
      value = value && right;
    }
    return value;
  }

  function parseOr() {
    let value = parseAnd();
    if (value === null) return null;
    while (tokens[index] === "OR") {
      index += 1;
      const right = parseAnd();
      if (right === null) return null;
      value = value || right;
    }
    return value;
  }

  const result = parseOr();
  return result === true && index === tokens.length;
}

function tokenizeExpression(expression) {
  const tokens = [];
  let offset = 0;
  while (offset < expression.length) {
    const whitespace = /^\s+/u.exec(expression.slice(offset));
    if (whitespace !== null) {
      offset += whitespace[0].length;
      continue;
    }
    const character = expression[offset];
    if (character === "(" || character === ")") {
      tokens.push(character);
      offset += 1;
      continue;
    }
    const identifier = /^[A-Za-z0-9][A-Za-z0-9.+-]*/u.exec(
      expression.slice(offset),
    );
    if (identifier === null) return null;
    tokens.push(identifier[0]);
    offset += identifier[0].length;
  }
  return tokens;
}

function parseNoticeInventory(text) {
  const inventory = new Map();
  const pattern =
    /^(@[^/\s]+\/[^\s@]+|[^\s@]+)@([^\s]+)\nDistribution relationship: (bundled|optional-runtime)\nLicense expression: ([^\n]+)$/gmu;
  for (const match of text.matchAll(pattern)) {
    const identity = `${match[1]}@${match[2]}`;
    if (inventory.has(identity))
      throw new Error(
        `license audit: notice contains a duplicate: ${identity}`,
      );
    inventory.set(identity, {
      relationship: match[3],
      expression: match[4],
    });
  }
  const expressionLines = [...text.matchAll(/^License expression: /gmu)].length;
  const relationshipLines = [
    ...text.matchAll(/^Distribution relationship: /gmu),
  ].length;
  if (
    inventory.size === 0 ||
    inventory.size !== expressionLines ||
    inventory.size !== relationshipLines
  )
    throw new Error("license audit: notice inventory is malformed");
  return inventory;
}

function componentProperty(component, name) {
  if (!Array.isArray(component.properties)) return null;
  const values = component.properties
    .filter((property) => property?.name === name)
    .map((property) => property.value);
  return values.length === 1 && typeof values[0] === "string"
    ? values[0]
    : null;
}

function validateDependencyGraph(dependencies, rootComponentRef, libraryRefs) {
  const librarySet = new Set(libraryRefs);
  const graph = new Map();
  for (const dependency of dependencies) {
    if (
      dependency === null ||
      typeof dependency !== "object" ||
      typeof dependency.ref !== "string" ||
      !Array.isArray(dependency.dependsOn) ||
      !dependency.dependsOn.every((item) => typeof item === "string") ||
      (dependency.ref !== rootComponentRef &&
        !librarySet.has(dependency.ref)) ||
      new Set(dependency.dependsOn).size !== dependency.dependsOn.length ||
      dependency.dependsOn.some(
        (item) => item === dependency.ref || !librarySet.has(item),
      ) ||
      dependency.dependsOn.some(
        (item, index) =>
          item !== [...dependency.dependsOn].sort(compareText)[index],
      ) ||
      graph.has(dependency.ref)
    )
      throw new Error("license audit: SBOM dependency graph is invalid");
    graph.set(dependency.ref, dependency.dependsOn);
  }
  if (graph.size !== libraryRefs.length + 1)
    throw new Error("license audit: SBOM dependency graph is incomplete");
  const rootDependencies = graph.get(rootComponentRef);
  if (
    rootDependencies === undefined ||
    rootDependencies.length !== libraryRefs.length ||
    rootDependencies.some((item, index) => item !== libraryRefs[index])
  )
    throw new Error("license audit: SBOM root dependencies are inconsistent");
  for (const reference of libraryRefs) {
    const dependenciesForLibrary = graph.get(reference);
    if (dependenciesForLibrary === undefined)
      throw new Error(
        `license audit: SBOM library dependency is invalid: ${reference}`,
      );
  }
}

function verifyExpressionPolicy() {
  const cases = [
    ["MIT", true],
    ["(MIT OR EUPL-1.1+)", true],
    ["(MIT OR EUPL-1.1+) AND Apache-2.0", true],
    ["(MIT OR EUPL-1.1+) AND GPL-3.0-only", false],
    ["MIT WITH LLVM-exception", false],
    ["MIT OR", false],
  ];
  for (const [expression, expected] of cases) {
    if (acceptableExpression(expression) !== expected)
      throw new Error("license audit: SPDX policy parser self-check failed");
  }
}

function packagePurl(name, version) {
  const encodedName = name.startsWith("@")
    ? `%40${name.slice(1).split("/").map(encodeURIComponent).join("/")}`
    : encodeURIComponent(name);
  return `pkg:npm/${encodedName}@${encodeURIComponent(version)}`;
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}
