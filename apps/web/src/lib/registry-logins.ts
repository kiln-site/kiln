import { relayIdSchema } from "@workspace/contracts/instance-id"
import {
  MAXIMUM_APP_REGISTRY_LOGINS,
  registryHostSchema,
  registryPasswordSchema,
  registryUsernameSchema,
} from "@workspace/contracts/registry-logins"
import { z } from "zod"

// Saved logins for private registries, as pages and the CLI read and write
// them. A login's password is written and never read back.

/** A saved login, as those who may use it see it. */
export interface RegistryLoginView {
  /** Every Relay's Apps may use it, those added later too. */
  allRelays: boolean
  /** How many Apps use it, of those the viewer may see. */
  appCount: number
  /** Whether the viewer may change or delete it. */
  canManage: boolean
  id: string
  name: string
  registry: string
  /** The Relays whose Apps may use it, of those the viewer may see. */
  relayIds: ReadonlyArray<string>
  /** Changes whenever the login does. */
  revision: number
  username: string
}

/** A login an App uses, as those who manage the App see it. */
export interface AppRegistryLoginView {
  id: string
  name: string
  registry: string
  username: string
}

const name = z.string().trim().min(1, "Enter a name").max(100)
/** Every Relay, or the ones named. */
const relays = z.union([
  z.literal("all"),
  z
    .array(relayIdSchema)
    .min(1, "Choose at least one Relay")
    .max(1_000)
    .transform((ids) => [...new Set(ids)].sort()),
])

export const createRegistryLoginSchema = z.strictObject({
  name,
  password: registryPasswordSchema,
  registry: registryHostSchema,
  relays,
  username: registryUsernameSchema,
})
export type CreateRegistryLogin = z.infer<typeof createRegistryLoginSchema>

// What is left out stays as it's saved, whatever that is by then. Its
// registry stays as it was made: another registry's is another login.
export const updateRegistryLoginSchema = z.strictObject({
  id: z.uuid(),
  name: name.optional(),
  /** Needed with another username. */
  password: registryPasswordSchema.optional(),
  relays: relays.optional(),
  /**
   * The one it was edited from. Refused if it has changed since, so a new
   * password only goes to the Relays its editor saw.
   */
  revision: z.number().int().optional(),
  username: registryUsernameSchema.optional(),
})
export type UpdateRegistryLogin = z.infer<typeof updateRegistryLoginSchema>

/** The saved logins an App uses, by ID. */
export const appRegistryLoginIdsSchema = z
  .array(z.uuid())
  .max(MAXIMUM_APP_REGISTRY_LOGINS)

/** Whether Apps on a Relay may use a login. */
export function loginOnRelay(
  login: Pick<RegistryLoginView, "allRelays" | "relayIds">,
  relayId: string
): boolean {
  return login.allRelays || login.relayIds.includes(relayId)
}
