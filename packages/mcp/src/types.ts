import type { JsonValue, McpToolOutcome } from "@memory-cortex/contracts";

export type JsonRpcId = string | number | null;

export interface JsonRpcSuccess {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly result: JsonValue;
}

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: JsonValue;
}

export interface JsonRpcFailure {
  readonly jsonrpc: "2.0";
  readonly id: JsonRpcId;
  readonly error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

export interface McpTextContent {
  readonly type: "text";
  readonly text: string;
}

export interface McpCallToolResult {
  readonly content: readonly McpTextContent[];
  readonly structuredContent: McpToolOutcome;
  readonly isError?: boolean;
}

export interface TrustedInvocationContext {
  readonly invocationId: string;
  readonly observedAt: string;
}
