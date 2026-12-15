import { z } from "zod"

export const tagName = z
  .string()
  .trim()
  .min(1)
  .max(48)
  .regex(
    /^[\p{L}\p{N}][\p{L}\p{N} ._:-]*$/u,
    "Use letters, numbers, spaces, dots, dashes, underscores or colons."
  )

export const instanceTagsSchema = z.array(tagName).max(64)
