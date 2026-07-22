export type SourceMetadataValue =
  | boolean
  | number
  | string
  | null
  | readonly SourceMetadataValue[]
  | { readonly [key: string]: SourceMetadataValue };

export type SourceMetadata = Readonly<Record<string, SourceMetadataValue>>;

export type SessionRole = "user" | "assistant";

export interface ProseSourceContent {
  readonly kind: "prose";
  readonly text: string;
  /** Context is included in embedding input, but never in stored text. */
  readonly contextHeader?: string;
}

export interface TableSourceContent {
  readonly kind: "table";
  readonly header: string;
  readonly rows: readonly string[];
  /** Context is included in embedding input, but never in stored text. */
  readonly contextHeader?: string;
}

export interface SessionTurn {
  readonly role: SessionRole;
  readonly text: string;
}

export interface SessionSourceContent {
  readonly kind: "session";
  readonly turns: readonly SessionTurn[];
  /** Context is included in embedding input, but never in stored text. */
  readonly contextHeader?: string;
}

export type RawSourceContent =
  ProseSourceContent | TableSourceContent | SessionSourceContent;

export interface OutboundSourceDescriptor {
  readonly sourceId: string;
  readonly filename: string;
  readonly label?: string;
  readonly errorSummary?: string;
  readonly metadata?: SourceMetadata;
}

export interface OutboundSourceRequest extends OutboundSourceDescriptor {
  /** Invoked only after the filename policy accepts the descriptor. */
  readonly load: () => Promise<RawSourceContent>;
}

export interface ChunkOptions {
  readonly targetChars: number;
  readonly maxChars: number;
  readonly overlapChars: number;
  readonly maxTableRows?: number;
}

export interface ProseChunkLocation {
  readonly kind: "prose";
  readonly start: number;
  readonly endExclusive: number;
}

export interface TableRowSpan {
  readonly rowIndex: number;
  readonly start: number;
  readonly endExclusive: number;
}

export interface TableChunkLocation {
  readonly kind: "table";
  readonly rows: readonly TableRowSpan[];
}

export interface SessionChunkLocation {
  readonly kind: "session";
  readonly turnIndex: number;
  readonly role: SessionRole;
  readonly start: number;
  readonly endExclusive: number;
}

export type ChunkLocation =
  ProseChunkLocation | TableChunkLocation | SessionChunkLocation;

export interface PreparedChunk {
  readonly id: string;
  readonly ordinal: number;
  readonly storedText: string;
  readonly embeddingText: string;
  readonly location: ChunkLocation;
}

/** Runtime-neutral hashing capability. Implementations may use Web Crypto. */
export interface ChunkHasher {
  digestJson(value: unknown, algorithm: "sha-256"): Promise<string>;
}

export type SecretClass =
  | "authorization"
  | "contextual-secret"
  | "cookie"
  | "encoded-secret"
  | "high-entropy-secret"
  | "private-key"
  | "token-shape"
  | "uri-credentials";

export type ScrubScope =
  | "body"
  | "context"
  | "error-summary"
  | "filename"
  | "label"
  | "metadata"
  | "source-id";

export interface ScrubFinding {
  readonly secretClass: SecretClass;
  readonly scope: ScrubScope;
  readonly action: "redacted" | "quarantined";
}

export interface PreparedSourceManifest {
  readonly sourceId: string;
  readonly filename: string;
  readonly label?: string;
  readonly errorSummary?: string;
  readonly metadata: SourceMetadata;
  readonly kind: RawSourceContent["kind"];
}

export interface FilenameDenial {
  readonly code: "denied-filename";
  readonly category:
    "credential-config" | "credential-store" | "environment" | "private-key";
}

export type OutboundPreparationResult =
  | {
      readonly outcome: "denied";
      readonly denial: FilenameDenial;
      readonly chunks: readonly [];
    }
  | {
      readonly outcome: "quarantined";
      readonly findings: readonly ScrubFinding[];
      readonly chunks: readonly [];
    }
  | {
      readonly outcome: "prepared";
      readonly manifest: PreparedSourceManifest;
      readonly findings: readonly ScrubFinding[];
      readonly chunks: readonly PreparedChunk[];
    };
