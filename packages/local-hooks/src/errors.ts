export type LocalHookErrorCode =
  | "hook-state-invalid"
  | "hook-state-unavailable"
  | "spool-claim-invalid"
  | "transcript-refused";

/** Fixed local error whose message cannot disclose a path, transcript, or provider. */
export class LocalHookError extends Error {
  constructor(readonly code: LocalHookErrorCode) {
    super(
      code === "transcript-refused"
        ? "Local transcript was refused"
        : code === "spool-claim-invalid"
          ? "Local session spool claim is invalid"
          : code === "hook-state-invalid"
            ? "Local hook state is invalid"
            : "Local hook state is unavailable",
    );
    this.name = "LocalHookError";
    Object.freeze(this);
  }
}
