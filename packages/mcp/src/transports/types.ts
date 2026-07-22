import type { TrustedInvocationContext } from "../types.js";

export interface McpMessageEngine {
  handle(
    input: unknown,
    invocation?: TrustedInvocationContext,
  ): Promise<unknown | null>;
}

export interface TransportDiagnostic {
  readonly severity: "warning" | "error";
  readonly code:
    | "stdio_input_failed"
    | "stdio_output_failed"
    | "stdio_invalid_utf8"
    | "stdio_line_oversized"
    | "stdio_incomplete_line"
    | "remote_fetch_failed"
    | "remote_credential_failed"
    | "remote_response_invalid"
    | "remote_session_lost"
    | "remote_timeout"
    | "remote_rate_limited"
    | "remote_redirect_denied"
    | "remote_input_failed"
    | "remote_output_failed"
    | "remote_line_oversized";
}

export interface TransportDiagnosticSink {
  report(diagnostic: TransportDiagnostic): void | Promise<void>;
}
