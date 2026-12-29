import { z } from 'zod';

/**
 * Schema helpers for payloads a service pushes to the hub (webhooks): the service decides their
 * shape, and a field it adds, drops or sends in another type must cost only that field, never the
 * whole webhook (a webhook that fails is answered 500 and sent again and again).
 */

/** An optional field: a value of the wrong type reads as absent. */
export const opt = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);

/** A list that keeps the items matching `schema` and drops the rest (anything but a list is empty). */
export const listOf = <T extends z.ZodType>(schema: T) =>
  z
    .array(z.unknown())
    .catch([])
    .transform((items) =>
      items.flatMap((item) => {
        const parsed = schema.safeParse(item);
        return parsed.success ? [parsed.data as z.output<T>] : [];
      }),
    );

/** Seconds since 1970 that make a valid date (a number, or digits in a string). */
export const unixSeconds = z.coerce
  .number()
  .int()
  .min(0)
  .max(8_640_000_000_000)
  .refine((n) => n > 0);
