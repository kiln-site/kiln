import { scopeTypeSchema } from "@workspace/contracts/instance-kind"
import { kilnOutageKindSchema } from "@workspace/contracts/kiln-watch"
import { z } from "zod"

const releaseUrlSchema = z.url({ protocol: /^https$/ })

const notificationResourceSchema = z.object({
  id: z.string(),
  name: z.string(),
  relayId: z.string(),
  type: scopeTypeSchema.exclude(["tunnel"]),
})

// What was moved or duplicated: an instance, or a volume, which has no page
// of its own.
const migratedResourceSchema = notificationResourceSchema.extend({
  type: z.enum(["instance", "database", "app", "volume"]),
})
export type MigratedNotificationResource = z.infer<
  typeof migratedResourceSchema
>

const severitySchema = z.enum([
  "critical",
  "high",
  "medium",
  "low",
  "negligible",
])

// An alert's notification: which one, since when, and when it ended, in the
// one that says it did.
const alertFields = {
  alertId: z.string(),
  // What is wrong, in a line, where the title doesn't say it all.
  detail: z.string().nullable(),
  openedAt: z.number(),
  resolvedAt: z.number().nullable(),
}

/**
 * What a notification says, stored as the row's `kind` plus JSON `data`.
 * Rows are kept across Kiln versions: only add kinds or optional fields, and
 * readers drop kinds they don't know.
 */
export const notificationContentSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("kiln.release"),
    name: z.string(),
    url: releaseUrlSchema,
    version: z.string(),
  }),
  // Kiln moved to a newer version: Hearth, unless `hearth` says otherwise, and
  // `relays`. Each person has one, showing what they can update. A newer
  // update replaces it, adding in what it said while it's unread.
  z.object({
    hearth: z.boolean().optional(),
    kind: z.literal("kiln.updated"),
    relays: z.array(notificationResourceSchema).optional(),
    // Release names, e.g. "v0.1.0 Nightly #17", when GitHub listed them.
    name: z.string().optional(),
    previousName: z.string().optional(),
    previousVersion: z.string(),
    url: releaseUrlSchema.nullable(),
    version: z.string(),
  }),
  // Kiln hasn't been backed up off its machine for a while, or ever. It goes
  // away once it has.
  z.object({
    kind: z.literal("kiln.backup-overdue"),
    lastAt: z.number().nullable(),
  }),
  z.object({
    actorName: z.string(),
    invitationId: z.string(),
    kind: z.literal("access.invited"),
    // How the invitation ended: answered by the user, cancelled, or expired.
    outcome: z
      .enum(["accepted", "declined", "cancelled", "expired"])
      .optional(),
    resource: notificationResourceSchema,
  }),
  z.object({
    actorName: z.string(),
    kind: z.literal("access.removed"),
    resource: notificationResourceSchema,
  }),
  // An instance's data outgrew its disk limit. Instances that keep running
  // past it, such as databases, warn this way. `usedBytes` stays current, and
  // it goes away once the data fits again.
  z.object({
    kind: z.literal("resource.disk-limit"),
    limitBytes: z.number(),
    resource: notificationResourceSchema,
    usedBytes: z.number(),
  }),
  // An instance's image tag names a newer image than the one it runs: an
  // App's, a database's, a game server's. What happens next, deploying it
  // or not, is on its page.
  z.object({
    digest: z.string(),
    image: z.string(),
    kind: z.literal("instance.image-update"),
    resource: notificationResourceSchema,
  }),
  // The Brick an instance was installed from has a newer revision of its
  // recipe. Taking it, or not, is on the instance's page.
  z.object({
    brickName: z.string(),
    // Older rows lack lineage and cannot safely merge on display name.
    revisionKey: z.string().optional(),
    kind: z.literal("instance.brick-update"),
    resource: notificationResourceSchema,
    revision: z.number().int().positive(),
  }),
  // An app finished deploying when someone else, or Kiln itself, started
  // it. `update` marks an image update, which says the app was updated. The
  // newest deployment replaces the App's last one, and `count` and `failures`
  // add in what the replaced one said while it was unread.
  z.object({
    count: z.number().int().positive().optional(),
    deploymentId: z.string(),
    failures: z.number().int().positive().optional(),
    kind: z.literal("app.deployed"),
    resource: notificationResourceSchema,
    status: z.enum(["succeeded", "failed"]),
    update: z.boolean(),
  }),
  // Grype found vulnerabilities the user hadn't heard of in what they can
  // fix, as one report for everything. A newer report replaces it, adding in
  // what this one said while it's unread. The Security page has the details.
  z.object({
    count: z.number().int().positive(),
    kind: z.literal("security.report"),
    knownExploited: z.number().int().nonnegative(),
    resources: z.array(notificationResourceSchema).min(1),
    severity: severitySchema,
  }),
  // A resource finished copying to a new one, as a duplicate or a move to
  // another Relay. A finished move offers to delete the one it left;
  // `sourceDeleting` marks one the move deletes itself after a final backup,
  // and `sourceDeleted` one that's gone.
  z.object({
    destination: migratedResourceSchema,
    error: z.string().optional(),
    kind: z.literal("resource.migration"),
    migrationId: z.string(),
    mode: z.enum(["duplicate", "migrate"]),
    outcome: z.enum(["completed", "failed", "cancelled"]),
    source: migratedResourceSchema,
    sourceDeleted: z.boolean().optional(),
    sourceDeleting: z.boolean().optional(),
  }),
  // An instance fails its health check, or is down and nobody stopped it.
  z.object({
    ...alertFields,
    kind: z.literal("instance.unhealthy"),
    resource: notificationResourceSchema,
    state: z.enum(["down", "unhealthy"]),
  }),
  // An instance's newest deployment failed. An App's is told of by
  // `app.deployed` instead.
  z.object({
    ...alertFields,
    kind: z.literal("instance.deploy-failed"),
    resource: notificationResourceSchema,
  }),
  // An instance's newest backup, or one of its copies, failed.
  z.object({
    ...alertFields,
    kind: z.literal("instance.backup-failed"),
    resource: notificationResourceSchema,
  }),
  // An App's visitors can't reach it, as other Relays see it.
  z.object({
    ...alertFields,
    kind: z.literal("instance.unreachable"),
    resource: notificationResourceSchema,
    url: z.string(),
  }),
  // Hearth can't reach a Relay, so nothing on it can be managed.
  z.object({
    ...alertFields,
    kind: z.literal("relay.offline"),
    resource: notificationResourceSchema,
  }),
  // A Relay's host has little disk space or memory left.
  z.object({
    ...alertFields,
    kind: z.literal("relay.disk-low"),
    resource: notificationResourceSchema,
  }),
  z.object({
    ...alertFields,
    kind: z.literal("relay.memory-low"),
    resource: notificationResourceSchema,
  }),
  // A schedule's newest run failed, or part of it did. `kiln` marks one of
  // Kiln's own, or of no instance, only Kiln, Relays or shared volumes.
  z.object({
    ...alertFields,
    kiln: z.boolean(),
    kind: z.literal("schedule.failed"),
    name: z.string(),
    scheduleId: z.string(),
  }),
  // Hearth stopped working, or people can't reach it, as a Relay saw it. Told
  // by that Relay while it lasts (docs/kiln-watch.md), and by Hearth after.
  z.object({
    ...alertFields,
    kind: z.literal("kiln.unreachable"),
    seenBy: z.string(),
    state: kilnOutageKindSchema,
  }),
  // The newest update of a Relay failed, or of Hearth, which names none.
  z.object({
    ...alertFields,
    kind: z.literal("kiln.update-failed"),
    resource: notificationResourceSchema.optional(),
    version: z.string(),
  }),
  // The newest backup of Kiln itself failed, or of a volume no one App owns.
  z.object({
    ...alertFields,
    kind: z.literal("kiln.backup-failed"),
    name: z.string(),
    target: z.enum(["kiln", "volume"]),
  }),
  // A Relay's old backups can't be deleted.
  z.object({
    ...alertFields,
    kind: z.literal("kiln.backup-cleanup-failed"),
    resource: notificationResourceSchema,
  }),
])

export type NotificationContent = z.infer<typeof notificationContentSchema>
export type NotificationKind = NotificationContent["kind"]

/** The notifications that tell of an alert (`lib/alerts.ts`). */
export type AlertContent = Extract<NotificationContent, { alertId: string }>
export type AlertKind = AlertContent["kind"]

export function isAlertContent(
  content: NotificationContent
): content is AlertContent {
  return "alertId" in content
}

/**
 * The tag of whatever says Kiln is down or works again, so that what several
 * Relays say, and Hearth after them, is one notification on a device.
 */
export const kilnOutageTag = "kiln-unreachable"

/** The schedules these are about, which decide who may see them. */
export function scheduleIdsOf(
  contents: ReadonlyArray<NotificationContent>
): Array<string> {
  return contents.flatMap((content) =>
    content.kind === "schedule.failed" ? [content.scheduleId] : []
  )
}

// Before reports, Kiln told of vulnerabilities in one notification per
// resource. Ones still stored read as a report of their resource.
const legacyVulnerabilitiesSchema = z
  .object({
    count: z.number().int().positive(),
    kind: z.literal("security.vulnerabilities"),
    knownExploited: z.number().int().nonnegative(),
    resource: notificationResourceSchema,
    severity: severitySchema,
  })
  .transform(
    ({ count, knownExploited, resource, severity }): NotificationContent => ({
      count,
      kind: "security.report",
      knownExploited,
      resources: [resource],
      severity,
    })
  )

// Relay updates had a notification of their own, one per Relay. Ones still
// stored read as a Kiln update of their Relay.
const legacyRelayUpdatedSchema = z
  .object({
    kind: z.literal("relay.updated"),
    previousVersion: z.string(),
    resource: notificationResourceSchema,
    version: z.string(),
  })
  .transform(({ previousVersion, resource, version }): NotificationContent => ({
    hearth: false,
    kind: "kiln.updated",
    previousVersion,
    relays: [resource],
    url: null,
    version,
  }))

/** A stored notification's content, including kinds a newer one replaced. */
export const storedNotificationContentSchema = z.union([
  notificationContentSchema,
  legacyVulnerabilitiesSchema,
  legacyRelayUpdatedSchema,
])

/**
 * The kinds a kind replaced, whose stored rows and settings carry over to it.
 */
export const formerNotificationKinds: Partial<
  Record<NotificationKind, ReadonlyArray<string>>
> = {
  "instance.image-update": ["app.image-update"],
  "kiln.updated": ["relay.updated"],
  "security.report": ["security.vulnerabilities"],
}

export type NotificationResource = z.infer<typeof notificationResourceSchema>
export type InvitationOutcome = NonNullable<
  Extract<NotificationContent, { kind: "access.invited" }>["outcome"]
>

/** Names a resource in a person's notification settings. */
export function notificationResourceKey({
  id,
  relayId,
  type,
}: Pick<NotificationResource, "id" | "relayId" | "type">) {
  return `${type}:${relayId}:${id}`
}

export interface KilnNotification {
  content: NotificationContent
  createdAt: number
  id: string
  readAt: number | null
}

/** How many of the newest notifications a user's inbox holds. */
export const notificationHistoryLimit = 500
