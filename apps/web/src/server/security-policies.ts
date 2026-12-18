import { createServerFn } from "@tanstack/react-start"
import { getRequest } from "@tanstack/react-start/server"
import { instanceIdSchema } from "@workspace/contracts"
import { runAppEffect } from "@/effect/runtime"
import { policyMutation } from "@/lib/security-policies"
import { runOperationPromise } from "@/operations/operation"
import { requireEligibleResourceUser } from "@/server/auth"
import {
  changePolicy,
  instancePolicies,
  policyDirectory,
} from "./security-policies.server"

export const getSecurityPolicies = createServerFn({ method: "GET" }).handler(
  async () =>
    runAppEffect(
      "policies.list",
      policyDirectory(await requireEligibleResourceUser())
    )
)
export const getInstancePolicies = createServerFn({ method: "GET" })
  .validator(instanceIdSchema)
  .handler(async ({ data }) =>
    runAppEffect(
      "policies.instance",
      instancePolicies(await requireEligibleResourceUser(), data)
    )
  )
export const updateSecurityPolicy = createServerFn({ method: "POST" })
  .validator(policyMutation)
  .handler(async ({ data }) =>
    runOperationPromise(
      changePolicy,
      { ...data, headers: getRequest().headers },
      { user: await requireEligibleResourceUser() }
    )
  )
