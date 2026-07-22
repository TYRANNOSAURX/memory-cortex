import { BackupIntegrityError } from "./types.js";

const NEWLINE = 0x0a;

/** Runtime-neutral UTF-8 encoding without Node or DOM globals. */
export function encodeUtf8(value: string): Uint8Array {
  let byteLength = 0;
  for (let index = 0; index < value.length; index += 1) {
    const point = normalizedCodePoint(value, index);
    index += point.width - 1;
    byteLength +=
      point.codePoint <= 0x7f
        ? 1
        : point.codePoint <= 0x7ff
          ? 2
          : point.codePoint <= 0xffff
            ? 3
            : 4;
  }
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (let index = 0; index < value.length; index += 1) {
    const point = normalizedCodePoint(value, index);
    const codePoint = point.codePoint;
    index += point.width - 1;
    if (codePoint <= 0x7f) {
      bytes[offset] = codePoint;
      offset += 1;
    } else if (codePoint <= 0x7ff) {
      bytes[offset] = 0xc0 | (codePoint >> 6);
      bytes[offset + 1] = 0x80 | (codePoint & 0x3f);
      offset += 2;
    } else if (codePoint <= 0xffff) {
      bytes[offset] = 0xe0 | (codePoint >> 12);
      bytes[offset + 1] = 0x80 | ((codePoint >> 6) & 0x3f);
      bytes[offset + 2] = 0x80 | (codePoint & 0x3f);
      offset += 3;
    } else {
      bytes[offset] = 0xf0 | (codePoint >> 18);
      bytes[offset + 1] = 0x80 | ((codePoint >> 12) & 0x3f);
      bytes[offset + 2] = 0x80 | ((codePoint >> 6) & 0x3f);
      bytes[offset + 3] = 0x80 | (codePoint & 0x3f);
      offset += 4;
    }
  }
  return bytes;
}

function normalizedCodePoint(
  value: string,
  index: number,
): { readonly codePoint: number; readonly width: 1 | 2 } {
  const first = value.charCodeAt(index);
  if (first >= 0xd800 && first <= 0xdbff) {
    const low = value.charCodeAt(index + 1);
    if (low >= 0xdc00 && low <= 0xdfff) {
      return {
        codePoint: 0x10000 + ((first - 0xd800) << 10) + (low - 0xdc00),
        width: 2,
      };
    }
    return { codePoint: 0xfffd, width: 1 };
  }
  if (first >= 0xdc00 && first <= 0xdfff) {
    return { codePoint: 0xfffd, width: 1 };
  }
  return { codePoint: first, width: 1 };
}

export function decodeUtf8(bytes: Uint8Array): string {
  const parts: string[] = [];
  const codeUnits = new Uint16Array(4_096);
  let codeUnitCount = 0;
  const append = (codeUnit: number): void => {
    codeUnits[codeUnitCount] = codeUnit;
    codeUnitCount += 1;
    if (codeUnitCount === codeUnits.byteLength / 2) {
      parts.push(codeUnitsToString(codeUnits, codeUnitCount));
      codeUnitCount = 0;
    }
  };
  for (let index = 0; index < bytes.length; index += 1) {
    const first = bytes[index];
    if (first === undefined) break;
    if (first <= 0x7f) {
      append(first);
      continue;
    }

    const width =
      first >= 0xc2 && first <= 0xdf
        ? 2
        : first >= 0xe0 && first <= 0xef
          ? 3
          : first >= 0xf0 && first <= 0xf4
            ? 4
            : 0;
    if (width === 0 || index + width > bytes.length) {
      throw new BackupIntegrityError(
        "framing",
        "Backup contains invalid UTF-8",
      );
    }
    let codePoint = first & (0x7f >> width);
    for (let offset = 1; offset < width; offset += 1) {
      const next = bytes[index + offset];
      if (next === undefined || (next & 0xc0) !== 0x80) {
        throw new BackupIntegrityError(
          "framing",
          "Backup contains invalid UTF-8",
        );
      }
      codePoint = (codePoint << 6) | (next & 0x3f);
    }
    if (
      (width === 2 && codePoint < 0x80) ||
      (width === 3 && codePoint < 0x800) ||
      (width === 4 && codePoint < 0x10000) ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
      codePoint > 0x10ffff
    ) {
      throw new BackupIntegrityError(
        "framing",
        "Backup contains invalid UTF-8",
      );
    }
    if (codePoint <= 0xffff) {
      append(codePoint);
    } else {
      const adjusted = codePoint - 0x10000;
      append(0xd800 + (adjusted >> 10));
      append(0xdc00 + (adjusted & 0x3ff));
    }
    index += width - 1;
  }
  if (codeUnitCount > 0) {
    parts.push(codeUnitsToString(codeUnits, codeUnitCount));
  }
  return parts.join("");
}

function codeUnitsToString(units: Uint16Array, length: number): string {
  let value = "";
  for (let index = 0; index < length; index += 1) {
    value += String.fromCharCode(units[index] ?? 0);
  }
  return value;
}

export function encodeJsonLine(value: unknown): Uint8Array {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError("Backup record is not JSON serializable");
  }
  return encodeUtf8(`${serialized}\n`);
}

export function encodeJson(value: unknown): Uint8Array {
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new TypeError("Backup object is not JSON serializable");
  }
  return encodeUtf8(serialized);
}

export interface DecodedLine {
  readonly value: unknown;
  readonly bytes: number;
}

/** Decodes one bounded NDJSON record at a time. */
export async function* decodeNdjson(
  source: AsyncIterable<Uint8Array>,
  maxLineBytes: number,
): AsyncIterable<DecodedLine> {
  const line = new BoundedBytes(maxLineBytes);
  for await (const chunk of source) {
    for (const byte of chunk) {
      if (byte === NEWLINE) {
        if (line.length === 0) {
          throw new BackupIntegrityError("framing", "Backup has an empty line");
        }
        const bytes = line.length;
        yield { value: parseJson(decodeUtf8(line.view())), bytes: bytes + 1 };
        line.clear();
        continue;
      }
      if (!line.push(byte)) {
        throw new BackupIntegrityError(
          "framing",
          "Backup record exceeds the configured line limit",
        );
      }
    }
  }
  if (line.length !== 0) {
    throw new BackupIntegrityError(
      "truncated",
      "Backup ends without a newline",
    );
  }
}

export async function readBoundedJson(
  source: AsyncIterable<Uint8Array>,
  maxBytes: number,
  onChunk?: (chunk: Uint8Array) => void,
): Promise<unknown> {
  const bytes = new BoundedBytes(maxBytes);
  for await (const chunk of source) {
    onChunk?.(chunk);
    for (const byte of chunk) {
      if (!bytes.push(byte)) {
        throw new BackupIntegrityError(
          "manifest-invalid",
          "Backup metadata exceeds its size limit",
        );
      }
    }
  }
  return parseJson(decodeUtf8(bytes.view()));
}

class BoundedBytes {
  readonly #maximum: number;
  #bytes: Uint8Array;
  #length = 0;

  constructor(maximum: number) {
    this.#maximum = maximum;
    this.#bytes = new Uint8Array(Math.min(maximum, 4_096));
  }

  get length(): number {
    return this.#length;
  }

  push(byte: number): boolean {
    if (this.#length >= this.#maximum) return false;
    if (this.#length === this.#bytes.byteLength) {
      const nextLength = Math.min(
        this.#maximum,
        Math.max(this.#bytes.byteLength * 2, 1),
      );
      const grown = new Uint8Array(nextLength);
      grown.set(this.#bytes);
      this.#bytes = grown;
    }
    this.#bytes[this.#length] = byte;
    this.#length += 1;
    return true;
  }

  view(): Uint8Array {
    return this.#bytes.subarray(0, this.#length);
  }

  clear(): void {
    this.#length = 0;
  }
}

function parseJson(value: string): unknown {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed;
  } catch {
    throw new BackupIntegrityError("framing", "Backup contains invalid JSON");
  }
}
