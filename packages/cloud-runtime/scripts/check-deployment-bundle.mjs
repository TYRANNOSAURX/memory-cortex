import { loadCloudRuntimeDeploymentBundle } from "../deployment/loader.mjs";
import { TextDecoder } from "node:util";

const bundle = await loadCloudRuntimeDeploymentBundle();
if (
  bundle.manifest.format !== "memory-cortex/cloudflare-deployment/v1" ||
  bundle.workers.core.bytes.byteLength < 1_000 ||
  bundle.workers.edge.bytes.byteLength < 1_000 ||
  bundle.migrations.length !== 1 ||
  bundle.migrations[0]?.bytes.byteLength < 1_000 ||
  bundle.manifest.runtimeProfiles.length !== 3 ||
  bundle.manifest.cronTriggers.length !== 1 ||
  bundle.manifest.cronTriggers[0]?.cron !== "*/1 * * * *" ||
  bundle.manifest.httpEndpoints.length !== 4
) {
  throw new Error("Cloud runtime deployment bundle is incomplete");
}
const exact = bundle.manifest.runtimeProfiles.find(
  ({ id }) => id === "exact-only",
);
const connectorLedger = bundle.manifest.httpEndpoints.find(
  ({ path }) => path === "/connectors/v1/ledger",
);
const backup = bundle.manifest.httpEndpoints.find(
  ({ path }) => path === "/backups/v1/execute",
);
if (
  exact === undefined ||
  exact.coreBindingNames.includes("AI") ||
  exact.coreBindingNames.includes("VECTOR") ||
  bundle.manifest.workers.some(
    ({ plainTextVariables }) =>
      !plainTextVariables.includes("MEMORY_CORTEX_OWNERSHIP"),
  ) ||
  bundle.manifest.runtimeProfiles.some(
    ({ coreVariableNames }) =>
      !coreVariableNames.includes("MEMORY_CORTEX_OWNERSHIP"),
  ) ||
  !bundle.manifest.durableObjectMigrations[0]?.newSqliteClasses.includes(
    "MemoryCortexHookSession",
  )
) {
  throw new Error("Cloud runtime deployment profile manifest is invalid");
}
if (
  backup?.method !== "POST" ||
  backup.requiredRole !== "backup" ||
  backup.maxRequestBytes !== 16_384 ||
  backup.profiles.join(",") !== "cloud-native,codex-hybrid,exact-only" ||
  bundle.manifest.runtimeProfiles.some(
    ({ credentialRoles }) => !credentialRoles.includes("backup"),
  )
) {
  throw new Error("Cloud runtime backup endpoint manifest is invalid");
}
if (
  connectorLedger?.method !== "POST" ||
  connectorLedger.requiredRole !== "ingest" ||
  connectorLedger.maxRequestBytes !== 4_194_304 ||
  connectorLedger.profiles.join(",") !==
    "cloud-native,codex-hybrid,exact-only" ||
  bundle.manifest.runtimeProfiles.some(
    ({ credentialRoles }) => !credentialRoles.includes("ingest"),
  )
) {
  throw new Error("Cloud runtime connector ledger manifest is invalid");
}
for (const worker of Object.values(bundle.workers)) {
  const text = new TextDecoder().decode(worker.bytes);
  if (text.includes('from "@memory-cortex/'))
    throw new Error(
      "Cloud runtime Worker bundle has an unresolved workspace import",
    );
  if (!/^sha256:[a-f0-9]{64}$/.test(worker.sha256))
    throw new Error("Cloud runtime Worker checksum is invalid");
}
const coreText = new TextDecoder().decode(bundle.workers.core.bytes);
const edgeText = new TextDecoder().decode(bundle.workers.edge.bytes);
const edgeDiagnosticMarkers = [
  "memory-cortex-edge-failure",
  "access-assertion",
  "access-verification",
  "internal-request",
  "core-binding",
  "authentication_failed",
  "runtime_unavailable",
  "access-jwks-unavailable",
  "access-signature-invalid",
  "access-claims-invalid",
  "access-credential-ambiguous",
];
if (
  !coreText.includes("scheduled") ||
  !coreText.includes("MEMORY_CORTEX_OWNERSHIP") ||
  !coreText.includes("/backups/v1/execute") ||
  !edgeText.includes("MEMORY_CORTEX_OWNERSHIP") ||
  edgeDiagnosticMarkers.some((marker) => !edgeText.includes(marker)) ||
  !edgeText.includes("/backups/v1/execute")
)
  throw new Error("Cloud runtime worker bundle is missing an executable route");
