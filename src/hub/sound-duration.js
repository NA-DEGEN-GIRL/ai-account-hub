import { z } from "zod";

// JSON Schema multipleOf: 0.1 becomes a floating-point division in many
// clients. Check the integer number of tenths instead, including in Hub.
export const soundDuration = z
  .number()
  .min(0.1)
  .max(180)
  .refine((seconds) => Math.round(seconds * 10) / 10 === seconds, "Use 0.1-second increments.");
