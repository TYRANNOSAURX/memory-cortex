export type OpenAiCompatibleErrorCode =
  | "openai-compatible-invalid-input"
  | "openai-compatible-invalid-output"
  | "openai-compatible-provider-failed"
  | "openai-compatible-timeout";

/** Fixed messages prevent endpoint responses, credentials, and model output leaking. */
export class OpenAiCompatibleAdapterError extends Error {
  constructor(
    readonly code: OpenAiCompatibleErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OpenAiCompatibleAdapterError";
  }
}

export function invalidInput(operation: string): OpenAiCompatibleAdapterError {
  return new OpenAiCompatibleAdapterError(
    "openai-compatible-invalid-input",
    `OpenAI-compatible ${operation} request is invalid`,
  );
}

export function invalidOutput(operation: string): OpenAiCompatibleAdapterError {
  return new OpenAiCompatibleAdapterError(
    "openai-compatible-invalid-output",
    `OpenAI-compatible ${operation} output is invalid`,
  );
}

export function providerFailed(
  operation: string,
): OpenAiCompatibleAdapterError {
  return new OpenAiCompatibleAdapterError(
    "openai-compatible-provider-failed",
    `OpenAI-compatible ${operation} failed`,
  );
}

export function timeoutError(operation: string): OpenAiCompatibleAdapterError {
  return new OpenAiCompatibleAdapterError(
    "openai-compatible-timeout",
    `OpenAI-compatible ${operation} timed out`,
  );
}

export function invalidConfiguration(): TypeError {
  return new TypeError("OpenAI-compatible adapter configuration is invalid");
}
