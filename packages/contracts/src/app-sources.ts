import { z } from "zod"

// GitHub builds a Dockerfile or runs a Compose file from a repository. Hearth
// keeps which repository; the Relay gets the commit to deploy with each
// deployment.
export const appSourceTypeSchema = z.enum([
  "image",
  "dockerfile",
  "compose",
  "github",
])

export const appGitHubBuildSchema = z.enum(["dockerfile", "compose"])

/** Where a repository's file of each kind is when no one says. */
export const appGitHubBuildPaths = {
  compose: "compose.yaml",
  dockerfile: "Dockerfile",
} as const satisfies Record<z.infer<typeof appGitHubBuildSchema>, string>
export type AppSourceType = z.infer<typeof appSourceTypeSchema>
export type AppGitHubBuild = z.infer<typeof appGitHubBuildSchema>
