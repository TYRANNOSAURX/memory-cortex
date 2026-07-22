export type OllamaErrorCode =
  | "ollama-invalid-input"
  | "ollama-invalid-output"
  | "ollama-provider-failed"
  | "ollama-timeout";

/** Fixed, non-provider-derived errors prevent model output and response bodies leaking. */
export class OllamaAdapterError extends Error {
  constructor(
    readonly code: OllamaErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OllamaAdapterError";
  }
}

export function invalidInput(operation: string): OllamaAdapterError {
  return new OllamaAdapterError(
    "ollama-invalid-input",
    `Ollama ${operation} request is invalid`,
  );
}

export function invalidOutput(operation: string): OllamaAdapterError {
  return new OllamaAdapterError(
    "ollama-invalid-output",
    `Ollama ${operation} output is invalid`,
  );
}

export function providerFailed(operation: string): OllamaAdapterError {
  return new OllamaAdapterError(
    "ollama-provider-failed",
    `Ollama ${operation} failed`,
  );
}

export function timeoutError(operation: string): OllamaAdapterError {
  return new OllamaAdapterError(
    "ollama-timeout",
    `Ollama ${operation} timed out`,
  );
}
