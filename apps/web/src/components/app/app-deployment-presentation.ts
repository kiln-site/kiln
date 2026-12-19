import type { DeploymentView } from "@/server/app-deployments.server"
import type { IdentityStatusPresentation } from "@/components/identity-name"
import type {
  AppDeploymentStatus,
  AppDeploymentTrigger,
  DatabaseDeploymentTrigger,
  ServerDeploymentTrigger,
} from "@/effect/app-deployments"

// How a recorded deployment reads, on the Deployments page and an app's
// rail.

export function deploymentStatusPresentation(deployment: {
  error: string | null
  rolling: boolean | null
  status: AppDeploymentStatus
}): IdentityStatusPresentation {
  switch (deployment.status) {
    case "running":
      return { label: "Deploying", pulse: true, tone: "info" }
    case "failed":
      return {
        ...(deployment.error && { detail: deployment.error }),
        label: "Failed",
        tone: "danger",
      }
    // A push by an account its source doesn't trust.
    case "skipped":
      return {
        ...(deployment.error && { detail: deployment.error }),
        label: "Skipped",
        tone: "neutral",
      }
    case "unknown":
      return {
        ...(deployment.error && { detail: deployment.error }),
        label: "Unknown",
        tone: "warning",
      }
    case "succeeded":
      return {
        ...(deployment.rolling !== null && {
          detail: deployment.rolling
            ? "Switched over once the new containers were healthy"
            : "Replaced the running containers",
        }),
        label: "Deployed",
        tone: "success",
      }
  }
}

export const deploymentTriggerLabels: Record<AppDeploymentTrigger, string> = {
  manual: "Manual",
  poll: "New commit",
  push: "Push",
  redeploy: "Redeploy",
  // Its image's, or its Brick's.
  update: "Update",
}

export const serverDeploymentTriggerLabels: Record<
  ServerDeploymentTrigger,
  string
> = {
  brick: "Brick change",
  install: "Install",
  // Stored under the name it had before every kind deployed again.
  reinstall: "Redeploy",
  // A newer image, or a newer revision of its Brick.
  update: "Update",
}

export const databaseDeploymentTriggerLabels: Record<
  DatabaseDeploymentTrigger,
  string
> = {
  redeploy: "Redeploy",
  // A newer image, or a newer revision of its Brick.
  update: "Update",
}

/** An image digest as people compare them: its first 12 hex digits. */
export function shortDigest(digest: string): string {
  return digest.replace(/^sha256:/u, "").slice(0, 12)
}

/** How long it took, as in 1m 12s; null while it runs. */
export function deploymentDuration(deployment: {
  finishedAt: string | null
  startedAt: string
}): string | null {
  if (!deployment.finishedAt) return null
  return formatDuration(
    Date.parse(deployment.finishedAt) - Date.parse(deployment.startedAt)
  )
}

export function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1_000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  return `${minutes}m ${seconds % 60}s`
}

export function shortCommit(sha: string): string {
  return sha.slice(0, 7)
}

// A tunnel's deployments are on its own page.
export type Deployment = Exclude<DeploymentView, { kind: "gateway" }>
export type RequestDeployment = Exclude<Deployment, { kind: "app" }>

// What a game server's or a database's deployment is of.
export function requestTarget(deployment: RequestDeployment) {
  return deployment.kind === "server"
    ? {
        id: deployment.instanceId,
        idLabel: "Game server ID",
        name: deployment.serverName,
      }
    : {
        id: deployment.databaseId,
        idLabel: "Database ID",
        name: deployment.databaseName,
      }
}
export function triggerLabel(deployment: Deployment): string {
  return deployment.kind === "server"
    ? serverDeploymentTriggerLabels[deployment.trigger]
    : deployment.kind === "database"
      ? databaseDeploymentTriggerLabels[deployment.trigger]
      : deploymentTriggerLabels[deployment.trigger]
}

export function instanceName(deployment: Deployment): string {
  return deployment.kind === "app"
    ? deployment.appName
    : requestTarget(deployment).name
}

export function statusOf(deployment: Deployment) {
  return deploymentStatusPresentation(
    deployment.kind === "app" ? deployment : { ...deployment, rolling: null }
  )
}

export function deploymentInstanceId(deployment: Deployment) {
  return deployment.kind === "app"
    ? deployment.appId
    : requestTarget(deployment).id
}
