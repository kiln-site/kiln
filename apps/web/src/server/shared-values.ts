import { z } from "zod"
import { instanceIdSchema, instanceAliasSchema } from "@workspace/contracts"
import {
  changeAlias,
  readAlias,
  visibleAliases,
  variableScopes,
} from "@/server/value-catalog.server"
import { createServerFn } from "@tanstack/react-start"
import { linkChange, pasteSchema, variableChange } from "@/lib/shared-values"
import { requireEligibleResourceUser } from "@/server/auth"
import { runAppEffect } from "@/effect/runtime"
import { runOperationPromise } from "@/operations/operation"
import {
  valueLibrary,
  changeLink,
  variableTable,
} from "@/server/shared-values.server"
import { changeVariable, revealValue } from "@/server/value-catalog.server"

export const getVariableTable = createServerFn({ method: "GET" }).handler(
  async () =>
    runAppEffect(
      "variables.table",
      variableTable(await requireEligibleResourceUser())
    )
)
export const getVariableScopes = createServerFn({ method: "GET" }).handler(
  async () =>
    runAppEffect(
      "variables.scopes",
      variableScopes(await requireEligibleResourceUser())
    )
)

export const getValueLibrary = createServerFn({ method: "GET" }).handler(
  async () =>
    runAppEffect(
      "variables.list",
      valueLibrary(await requireEligibleResourceUser())
    )
)
export const saveVariable = createServerFn({ method: "POST" })
  .validator(variableChange)
  .handler(async ({ data }) =>
    runOperationPromise(changeVariable, data, {
      user: await requireEligibleResourceUser(),
    })
  )
export const saveValueLink = createServerFn({ method: "POST" })
  .validator(linkChange)
  .handler(async ({ data }) =>
    runOperationPromise(changeLink, data, {
      user: await requireEligibleResourceUser(),
    })
  )
export const getValueForPaste = createServerFn({ method: "POST" })
  .validator(pasteSchema)
  .handler(async ({ data }) =>
    runOperationPromise(revealValue, data, {
      user: await requireEligibleResourceUser(),
    })
  )
export const getVisibleAliases = createServerFn({ method: "GET" }).handler(
  async () =>
    runAppEffect(
      "instance.alias.list",
      visibleAliases(await requireEligibleResourceUser())
    )
)
export const getInstanceAlias = createServerFn({ method: "GET" })
  .validator(instanceIdSchema)
  .handler(async ({ data }) =>
    runAppEffect(
      "instance.alias.read",
      readAlias(await requireEligibleResourceUser(), data)
    )
  )

export const saveInstanceAlias = createServerFn({ method: "POST" })
  .validator(
    z.strictObject({ id: instanceIdSchema, alias: instanceAliasSchema })
  )
  .handler(async ({ data }) =>
    runOperationPromise(changeAlias, data, {
      user: await requireEligibleResourceUser(),
    })
  )
