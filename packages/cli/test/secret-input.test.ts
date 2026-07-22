import { EventEmitter } from "node:events";

import { describe, expect, it } from "vitest";

import { MaskedTtySecretInput } from "../src/secret-input.js";

describe("masked TTY secret input", () => {
  it("enters raw mode before making the prompt visible", async () => {
    const events: string[] = [];
    const source = new EventEmitter() as EventEmitter & {
      isRaw: boolean;
      isTTY: boolean;
      pause(): void;
      resume(): void;
      setRawMode(value: boolean): void;
    };
    source.isRaw = false;
    source.isTTY = true;
    source.setRawMode = (value) => {
      source.isRaw = value;
      events.push(`raw:${String(value)}`);
    };
    source.resume = () => events.push("resume");
    source.pause = () => events.push("pause");
    const output = {
      isTTY: true,
      write(value: string) {
        events.push(`write:${value}`);
        if (value === "Secret: ") expect(source.isRaw).toBe(true);
        return true;
      },
    };
    const reader = new MaskedTtySecretInput(source as never, output as never);
    const pending = reader.read("Secret: ");
    queueMicrotask(() => {
      source.emit("data", Buffer.from("durable-secret\r", "utf8"));
    });

    await expect(pending).resolves.toEqual(
      new TextEncoder().encode("durable-secret"),
    );
    expect(events.slice(0, 3)).toEqual([
      "raw:true",
      "resume",
      "write:Secret: ",
    ]);
    expect(events).not.toContain("write:durable-secret");
    expect(events.at(-2)).toBe("raw:false");
    expect(events.at(-1)).toBe("pause");
  });
});
