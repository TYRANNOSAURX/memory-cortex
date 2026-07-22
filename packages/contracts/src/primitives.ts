import { z } from "zod";

export type JsonPrimitive = boolean | number | string | null;
export type JsonValue =
  JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(JsonValueSchema),
  ]),
);

export const NonEmptyIdSchema = z.string().trim().min(1).max(512);
export const TimestampSchema = z.string().datetime({ offset: true });
export const HashSchema = z.string().regex(/^[a-z0-9][a-z0-9:+._-]{2,255}$/i);
export const ProtocolVersionSchema = z.literal(1);

export const ByteRangeSchema = z
  .object({
    start: z.number().int().nonnegative(),
    endExclusive: z.number().int().positive(),
  })
  .strict()
  .refine(({ start, endExclusive }) => endExclusive > start, {
    message: "endExclusive must be greater than start",
  });

export type ByteRange = z.infer<typeof ByteRangeSchema>;
