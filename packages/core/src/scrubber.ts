import type {
  ScrubFinding,
  ScrubScope,
  SecretClass,
  SourceMetadata,
  SourceMetadataValue,
} from "./types.js";

interface Match {
  readonly start: number;
  readonly endExclusive: number;
  readonly secretClass: SecretClass;
  readonly replacement: string;
  readonly forceQuarantine: boolean;
  readonly priority: number;
}

export interface ScrubbedText {
  readonly text: string;
  readonly findings: readonly ScrubFinding[];
  readonly quarantined: boolean;
}

export interface ScrubbedMetadata {
  readonly metadata: SourceMetadata;
  readonly findings: readonly ScrubFinding[];
  readonly quarantined: boolean;
}

const PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu;
const URI_CREDENTIAL_PATTERN =
  /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@]+:[^\s/@]+@/giu;
const AUTHORIZATION_PATTERN =
  /\b(?:proxy-)?authorization\s*[:=]\s*(?:(?:bearer|basic|token)\s+)?[^\s,;]+/giu;
const COOKIE_PATTERN = /\b(?:set-cookie|cookie)\s*:\s*[^\r\n]+/giu;
const CONTEXTUAL_ASSIGNMENT_PATTERN =
  /["']?(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|auth[_ -]?token|client[_ -]?secret|password|passwd|credential|secret)["']?\s*[:=]\s*["']?[^\s,"';}\]]{8,}["']?/giu;
const TOKEN_SHAPE_PATTERN =
  /\b(?:api|access|auth|refresh|client|service)[_-]?(?:key|token|secret)[_-][a-z0-9_-]{16,}\b/giu;
const OPAQUE_CANDIDATE_PATTERN = /[A-Za-z0-9_-]{24,256}/gu;
const ENCODED_CANDIDATE_PATTERN =
  /(?:^|[^A-Za-z0-9+/])([A-Za-z0-9+/]{28,4096}={0,2})(?=$|[^A-Za-z0-9+/=])/gu;
const SENSITIVE_CONTEXT_PATTERN =
  /(?:api[_ -]?key|authorization|credential|password|secret|token)\s*(?:[:=]|is)?\s*$/iu;
const SENSITIVE_METADATA_KEY_PATTERN =
  /(?:api.?key|authorization|cookie|credential|password|private.?key|secret|token)/iu;

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function isMetadataArray(
  value: SourceMetadataValue,
): value is readonly SourceMetadataValue[] {
  return Array.isArray(value);
}

function collectPatternMatches(
  text: string,
  pattern: RegExp,
  secretClass: SecretClass,
  replacement: string,
  priority: number,
  forceQuarantine = false,
): Match[] {
  const matches: Match[] = [];
  pattern.lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index === undefined) continue;
    matches.push({
      start: match.index,
      endExclusive: match.index + match[0].length,
      secretClass,
      replacement,
      forceQuarantine,
      priority,
    });
  }
  return matches;
}

function decodeBase64Bounded(candidate: string): string | null {
  if (candidate.length % 4 === 1) return null;
  const unpadded = candidate.replace(/=+$/u, "");
  const bytes: number[] = [];
  let accumulator = 0;
  let bits = 0;

  for (const character of unpadded) {
    const value = BASE64_ALPHABET.indexOf(character);
    if (value < 0) return null;
    accumulator = (accumulator << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >>> bits) & 0xff);
      accumulator &= (1 << bits) - 1;
    }
  }

  let decoded = "";
  for (const byte of bytes) {
    if (byte === 0 || byte > 0x7e || (byte < 0x20 && byte !== 0x0a)) {
      return null;
    }
    decoded += String.fromCharCode(byte);
  }
  return decoded;
}

function containsStrongSecretContext(text: string): boolean {
  const patterns = [
    PRIVATE_KEY_PATTERN,
    URI_CREDENTIAL_PATTERN,
    AUTHORIZATION_PATTERN,
    COOKIE_PATTERN,
    CONTEXTUAL_ASSIGNMENT_PATTERN,
  ];
  return patterns.some((pattern) => {
    pattern.lastIndex = 0;
    const matched = pattern.test(text);
    pattern.lastIndex = 0;
    return matched;
  });
}

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const character of value) {
    counts.set(character, (counts.get(character) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / value.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

function isOrdinaryIdentifier(value: string): boolean {
  return (
    /^[a-f0-9]{24,128}$/iu.test(value) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      value,
    )
  );
}

function collectEncodedMatches(text: string): Match[] {
  const matches: Match[] = [];
  ENCODED_CANDIDATE_PATTERN.lastIndex = 0;
  for (const match of text.matchAll(ENCODED_CANDIDATE_PATTERN)) {
    const candidate = match[1];
    if (match.index === undefined || candidate === undefined) continue;
    const decoded = decodeBase64Bounded(candidate);
    if (decoded === null || !containsStrongSecretContext(decoded)) continue;
    const offset = match[0].indexOf(candidate);
    const start = match.index + offset;
    matches.push({
      start,
      endExclusive: start + candidate.length,
      secretClass: "encoded-secret",
      replacement: "[REDACTED:encoded-secret]",
      forceQuarantine: false,
      priority: 80,
    });
  }
  return matches;
}

function collectEntropyMatches(text: string): Match[] {
  const matches: Match[] = [];
  OPAQUE_CANDIDATE_PATTERN.lastIndex = 0;
  for (const match of text.matchAll(OPAQUE_CANDIDATE_PATTERN)) {
    if (match.index === undefined) continue;
    const candidate = match[0];
    if (isOrdinaryIdentifier(candidate)) continue;
    if (!/[A-Za-z]/u.test(candidate) || !/[0-9]/u.test(candidate)) continue;
    if (shannonEntropy(candidate) < 3.8) continue;
    const context = text.slice(Math.max(0, match.index - 64), match.index);
    if (!SENSITIVE_CONTEXT_PATTERN.test(context)) continue;
    matches.push({
      start: match.index,
      endExclusive: match.index + candidate.length,
      secretClass: "high-entropy-secret",
      replacement: "[REDACTED:high-entropy-secret]",
      forceQuarantine: false,
      priority: 70,
    });
  }
  return matches;
}

function removeOverlaps(matches: readonly Match[]): Match[] {
  const ordered = [...matches].sort(
    (left, right) =>
      left.start - right.start ||
      right.priority - left.priority ||
      right.endExclusive - left.endExclusive,
  );
  const accepted: Match[] = [];
  for (const candidate of ordered) {
    const overlap = accepted.some(
      (existing) =>
        candidate.start < existing.endExclusive &&
        candidate.endExclusive > existing.start,
    );
    if (!overlap) accepted.push(candidate);
  }
  return accepted.sort((left, right) => left.start - right.start);
}

function findMatches(text: string): Match[] {
  return removeOverlaps([
    ...collectPatternMatches(
      text,
      PRIVATE_KEY_PATTERN,
      "private-key",
      "[REDACTED:private-key]",
      100,
      true,
    ),
    ...collectPatternMatches(
      text,
      URI_CREDENTIAL_PATTERN,
      "uri-credentials",
      "[REDACTED:uri-credentials]",
      90,
    ),
    ...collectPatternMatches(
      text,
      AUTHORIZATION_PATTERN,
      "authorization",
      "[REDACTED:authorization]",
      90,
    ),
    ...collectPatternMatches(
      text,
      COOKIE_PATTERN,
      "cookie",
      "[REDACTED:cookie]",
      90,
    ),
    ...collectPatternMatches(
      text,
      CONTEXTUAL_ASSIGNMENT_PATTERN,
      "contextual-secret",
      "[REDACTED:contextual-secret]",
      85,
    ),
    ...collectPatternMatches(
      text,
      TOKEN_SHAPE_PATTERN,
      "token-shape",
      "[REDACTED:token-shape]",
      75,
    ),
    ...collectEncodedMatches(text),
    ...collectEntropyMatches(text),
  ]);
}

function applyMatches(text: string, matches: readonly Match[]): string {
  if (matches.length === 0) return text;
  let output = "";
  let cursor = 0;
  for (const match of matches) {
    output += text.slice(cursor, match.start);
    output += match.replacement;
    cursor = match.endExclusive;
  }
  output += text.slice(cursor);
  return output;
}

export function scrubText(text: string, scope: ScrubScope): ScrubbedText {
  const matches = findMatches(text);
  const redactedCharacters = matches.reduce(
    (total, match) => total + match.endExclusive - match.start,
    0,
  );
  const densityQuarantine =
    matches.length >= 6 ||
    (text.length >= 256 && redactedCharacters / text.length >= 0.5);
  const quarantined =
    densityQuarantine || matches.some((match) => match.forceQuarantine);
  const findings = matches.map<ScrubFinding>((match) => ({
    secretClass: match.secretClass,
    scope,
    action: quarantined ? "quarantined" : "redacted",
  }));
  return {
    text: applyMatches(text, matches),
    findings,
    quarantined,
  };
}

function scrubMetadataValue(
  value: SourceMetadataValue,
  keyContext: string,
): {
  readonly value: SourceMetadataValue;
  readonly findings: readonly ScrubFinding[];
  readonly quarantined: boolean;
} {
  if (typeof value === "string") {
    const contentResult = scrubText(value, "metadata");
    if (contentResult.findings.length > 0) {
      return {
        value: contentResult.text,
        findings: contentResult.findings,
        quarantined: contentResult.quarantined,
      };
    }
    if (SENSITIVE_METADATA_KEY_PATTERN.test(keyContext) && value.length > 0) {
      return {
        value: "[REDACTED:contextual-secret]",
        findings: [
          {
            secretClass: "contextual-secret",
            scope: "metadata",
            action: "redacted",
          },
        ],
        quarantined: false,
      };
    }
    return {
      value,
      findings: [],
      quarantined: false,
    };
  }

  if (isMetadataArray(value)) {
    const values: SourceMetadataValue[] = [];
    const findings: ScrubFinding[] = [];
    let quarantined = false;
    for (const item of value) {
      const result = scrubMetadataValue(item, keyContext);
      values.push(result.value);
      findings.push(...result.findings);
      quarantined ||= result.quarantined;
    }
    return { value: values, findings, quarantined };
  }

  if (value !== null && typeof value === "object") {
    const output: Record<string, SourceMetadataValue> = {};
    const findings: ScrubFinding[] = [];
    let quarantined = false;
    for (const key of Object.keys(value).sort()) {
      const nested = value[key];
      if (nested === undefined) continue;
      const scrubbedKey = scrubText(key, "metadata");
      const result = scrubMetadataValue(nested, key);
      let safeKey = scrubbedKey.text;
      let collision = 1;
      while (Object.hasOwn(output, safeKey)) {
        collision += 1;
        safeKey = `${scrubbedKey.text}#${collision}`;
      }
      output[safeKey] = result.value;
      findings.push(...scrubbedKey.findings);
      findings.push(...result.findings);
      quarantined ||= scrubbedKey.quarantined;
      quarantined ||= result.quarantined;
    }
    return { value: output, findings, quarantined };
  }

  return { value, findings: [], quarantined: false };
}

export function scrubMetadata(metadata: SourceMetadata): ScrubbedMetadata {
  const result = scrubMetadataValue(metadata, "");
  if (
    result.value === null ||
    isMetadataArray(result.value) ||
    typeof result.value !== "object"
  ) {
    throw new TypeError("metadata must be an object");
  }
  return {
    metadata: result.value,
    findings: result.findings,
    quarantined: result.quarantined,
  };
}
