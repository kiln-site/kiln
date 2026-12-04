import * as React from "react"
import { useQuery } from "@tanstack/react-query"
import type { AppConfig } from "@workspace/contracts"

import { carriedBy, type App } from "@/components/app/app-presentation"
import { composeProjectOf, runningComposeMount } from "@/lib/app-storage"
import type { ComposeMount } from "@/lib/compose-mounts"
import type { AppGitHubSourceView } from "@/server/app-deployments.server"
import {
  appConfigQueryOptions,
  appDeploymentSummaryQueryOptions,
  appGitHubSourceFileQueryOptions,
} from "@/lib/query-options"

export interface AppComposeMounts {
  // Null until the file and its parser load, and for a file that doesn't
  // read as Compose.
  mounts: ReadonlyArray<ComposeMount> | null
  // The Compose file's name, and whether it's edited here: a repository's
  // is changed in the repository.
  path: string
  editable: boolean
  // The Brick that carries it, by name. The file is the Brick's then, and
  // is only read here.
  brick: string | null
  // The repository file it reads, for opening it there.
  github: AppGitHubSourceView | null
}

// What the app's Compose file mounts: the pasted one, or the one its
// repository deploys, as its branch has it now.
export function useAppComposeMounts(
  app: App,
  config: Pick<AppConfig, "compose" | "sourceType">
): AppComposeMounts | null {
  const { data: source } = useQuery({
    ...appDeploymentSummaryQueryOptions(app.relayId, app.id),
    enabled: config.sourceType === "github",
    select: (summary) =>
      summary.source?.build === "compose" ? summary.source : null,
  })
  const github = config.sourceType === "github" ? (source ?? null) : null
  const { data: githubFile } = useQuery({
    ...appGitHubSourceFileQueryOptions(app.relayId, app.id, {
      branch: github?.branch ?? "",
      path: github?.path ?? "",
    }),
    enabled: github !== null,
    select: (file) => file.content,
  })
  const pasted = config.sourceType === "compose"
  const { data: brick = null } = useQuery({
    ...appConfigQueryOptions(app.relayId, app.id),
    enabled: pasted,
    select: carriedBy,
  })
  const text = pasted ? config.compose : (githubFile ?? null)
  const { data: module } = useQuery({
    queryKey: ["compose-mounts-module"],
    queryFn: () => import("@/lib/compose-mounts"),
    enabled: pasted || github !== null,
    staleTime: Infinity,
  })
  const project = composeProjectOf(app.id, app.containers)
  const mounts = React.useMemo(() => {
    if (!module || text === null) return null
    return (
      module
        .composeMounts(text, project)
        ?.map((mount) => runningComposeMount(app.containers, mount)) ?? null
    )
  }, [app.containers, module, project, text])
  if (!pasted && github === null) return null
  return {
    brick,
    editable: pasted,
    github,
    mounts,
    path: pasted ? "compose.yaml" : (github?.path ?? "compose.yaml"),
  }
}
