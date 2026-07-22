import type { ReadStream, WriteStream } from "node:tty";

import { cliError } from "./errors.js";

const MAX_SECRET_BYTES = 8 * 1_024;

export interface SecretInput {
  read(prompt: string): Promise<Uint8Array>;
}

export class MaskedTtySecretInput implements SecretInput {
  constructor(
    private readonly input: ReadStream,
    private readonly output: WriteStream,
  ) {}

  async read(prompt: string): Promise<Uint8Array> {
    if (
      !this.input.isTTY ||
      !this.output.isTTY ||
      typeof this.input.setRawMode !== "function"
    )
      throw cliError("credential-unavailable");
    const bytes: number[] = [];
    const wasRaw = this.input.isRaw;
    this.input.setRawMode(true);
    this.input.resume();
    try {
      // Enter raw mode before exposing the prompt. Automated TTY drivers can
      // answer as soon as the prompt becomes visible; prompting first leaves a
      // small echo window in which the secret is still handled by cooked TTY
      // input and can be written into the terminal transcript.
      this.output.write(prompt);
      return await new Promise<Uint8Array>((resolve, reject) => {
        const cleanup = () => {
          this.input.off("data", onData);
        };
        const onData = (chunk: Buffer) => {
          for (const byte of chunk) {
            if (byte === 3) {
              cleanup();
              this.output.write("\n");
              reject(cliError("input-cancelled"));
              return;
            }
            if (byte === 13 || byte === 10) {
              cleanup();
              this.output.write("\n");
              if (bytes.length < 8) reject(cliError("credential-unavailable"));
              else resolve(Uint8Array.from(bytes));
              return;
            }
            if (byte === 8 || byte === 127) {
              bytes.pop();
              continue;
            }
            if (byte < 0x20 || bytes.length >= MAX_SECRET_BYTES) continue;
            bytes.push(byte);
          }
        };
        this.input.on("data", onData);
      });
    } finally {
      this.input.setRawMode(wasRaw);
      this.input.pause();
    }
  }
}
