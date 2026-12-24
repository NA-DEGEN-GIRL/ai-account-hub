import { z } from "zod";

// Match the literal host before URL parsing. WHATWG also accepts integer,
// hexadecimal and shortened IPv4 spellings and normalizes dot segments.
export const localBaseUrl = z
  .string()
  .trim()
  .max(128)
  .regex(/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[1-9]\d{0,4})?\/v1\/?$/i)
  .refine((s) => URL.canParse(s) && /\/v1\/?$/.test(s))
  .transform((s) => new URL(s).origin + "/v1");

export const localModel = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+$/u);

export const normalizeLocalBaseUrl = (value) => localBaseUrl.parse(value);
export const normalizeLocalModel = (value) => localModel.parse(value);
// Only forward known values. Absence preserves the server's own default.
export const localEffort = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
