import type { FilenameDenial } from "./types.js";

const CREDENTIAL_CONFIG_NAMES = new Set([
  ".git-credentials",
  ".netrc",
  ".npmrc",
  ".pypirc",
  "credentials.json",
  "service-account.json",
]);

const PRIVATE_KEY_NAMES = new Set([
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "id_rsa",
]);

const PRIVATE_KEY_SUFFIXES = [
  ".jks",
  ".key",
  ".keystore",
  ".p12",
  ".pem",
  ".pfx",
] as const;

/**
 * Pure filename policy. It intentionally returns no caller-supplied text, so a
 * denied filename cannot leak through an error or log payload.
 */
export function evaluateFilename(filename: string): FilenameDenial | null {
  const normalized = filename.normalize("NFKC").replaceAll("\\", "/");
  const segments = normalized
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.toLowerCase());
  const basename = segments.at(-1) ?? "";

  if (basename === ".env" || basename.startsWith(".env.")) {
    return { code: "denied-filename", category: "environment" };
  }

  if (CREDENTIAL_CONFIG_NAMES.has(basename)) {
    return { code: "denied-filename", category: "credential-config" };
  }

  if (
    basename === "config.json" &&
    segments.some((segment) => segment === ".docker" || segment === "docker")
  ) {
    return { code: "denied-filename", category: "credential-config" };
  }

  if (
    basename.includes("credential-store") ||
    basename.includes("secret-store") ||
    basename.endsWith(".kdbx")
  ) {
    return { code: "denied-filename", category: "credential-store" };
  }

  if (
    PRIVATE_KEY_NAMES.has(basename) ||
    PRIVATE_KEY_SUFFIXES.some((suffix) => basename.endsWith(suffix))
  ) {
    return { code: "denied-filename", category: "private-key" };
  }

  return null;
}
