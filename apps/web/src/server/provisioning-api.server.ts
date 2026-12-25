import { INSTANCE_ID_PATTERN } from "@workspace/contracts"
import { Effect, Schema } from "effect"
import { z } from "zod"

import {
  InvalidRequestError,
  ResourceNotFoundError,
  StateConflictError,
} from "@/effect/errors"
import { findProvisioningTokenEffect } from "@/effect/workspace-changes"
import {
  provisionablePlansEffect,
  provisionedAllowanceEffect,
  provisionedWorkspaceEffect,
} from "@/effect/workspaces"
import { promiseEffect } from "@/effect/promise"
import { readLimitedText } from "@/lib/request-body"
import { emailSchema, nameSchema, quantitySchema } from "@/lib/workspaces"
import { OperationBusyError, runOperation } from "@/operations/operation"
import {
  provisionAllowance,
  provisionWorkspace,
} from "@/server/workspaces.server"

// What connectors, such as a billing service, set workspaces up with
// (docs/workspaces.md). Their token opens this and nothing else in Hearth.
// They say how things are now rather than what happened, under references of
// their own, so saying anything again is safe.

const basePath = "/api/provisioning/v1/"
const maxBodyBytes = 16 * 1024

const refSchema = z
  .string()
  .regex(
    /^[\w.:-]{1,128}$/u,
    "A reference is up to 128 letters, numbers and . _ : -"
  )
const idSchema = z
  .string()
  .regex(
    INSTANCE_ID_PATTERN,
    "A workspace's ID is the 12 characters Hearth gave it"
  )
const workspaceSchema = z.strictObject({
  email: emailSchema,
  name: nameSchema.optional(),
})
const allowanceSchema = z.strictObject({
  manageUrl: z
    .url({ protocol: /^https$/u })
    .max(2_048)
    .nullable()
    .default(null),
  plan: z.string().min(1).max(64),
  quantity: quantitySchema.default(1),
  status: z.enum(["active", "ended"]),
  workspaceId: idSchema,
})

const answer = (body: unknown, status = 200, headers = {}) =>
  Response.json(body, {
    headers: { "Cache-Control": "no-store", ...headers },
    status,
  })
const refuse = (status: number, message: string, headers = {}) =>
  answer({ error: { message } }, status, headers)

const invalid = (message: string) => new InvalidRequestError({ message })

const parsed = <A>(schema: z.ZodType<A>, value: unknown) => {
  const result = schema.safeParse(value)
  if (result.success) return Effect.succeed(result.data)
  const [issue] = result.error.issues
  const at = issue?.path.join(".")
  return Effect.fail(
    invalid(`${at ? `${at}: ` : ""}${issue?.message ?? "Invalid request"}`)
  )
}

const bodyOf = Effect.fnUntraced(function* <A>(
  request: Request,
  schema: z.ZodType<A>
) {
  const text = yield* promiseEffect(() =>
    readLimitedText(request, maxBodyBytes)
  )
  if (text === null) return yield* invalid("The request is too large.")
  const value = yield* Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: () => invalid("The request isn't JSON."),
  })
  return yield* parsed(schema, value)
})

// Whoever set the connector up reads these, so they say what to change.
// Anything unexpected is logged and tells them nothing.
const refusalFor = (error: unknown) => {
  if (Schema.is(InvalidRequestError)(error)) return refuse(400, error.message)
  if (Schema.is(ResourceNotFoundError)(error)) return refuse(404, error.message)
  if (Schema.is(StateConflictError)(error)) return refuse(409, error.message)
  if (Schema.is(OperationBusyError)(error))
    return refuse(503, error.message, { "Retry-After": "5" })
  return null
}

const system = { user: null } as const

const route = Effect.fnUntraced(function* (request: Request) {
  const path = new URL(request.url).pathname.slice(basePath.length)
  const [kind, name, ...rest] = path.split("/")
  if (rest.length) return refuse(404, "Not found")
  const { method } = request
  if (kind === "plans" && name === undefined && method === "GET")
    return answer({ plans: yield* provisionablePlansEffect() })
  if (name === undefined || (method !== "GET" && method !== "PUT"))
    return refuse(404, "Not found")
  if (kind === "workspaces") {
    if (method === "GET")
      return answer(
        yield* provisionedWorkspaceEffect(yield* parsed(idSchema, name))
      )
    const ref = yield* parsed(refSchema, name)
    const body = yield* bodyOf(request, workspaceSchema)
    const { created, id } = yield* runOperation(
      provisionWorkspace,
      {
        email: body.email,
        ref,
        ...(body.name === undefined ? {} : { name: body.name }),
      },
      system
    )
    return answer(yield* provisionedWorkspaceEffect(id), created ? 201 : 200)
  }
  if (kind === "allowances") {
    const ref = yield* parsed(refSchema, name)
    if (method === "PUT") {
      const body = yield* bodyOf(request, allowanceSchema)
      yield* runOperation(provisionAllowance, { ...body, ref }, system)
    }
    return answer(yield* provisionedAllowanceEffect(ref))
  }
  return refuse(404, "Not found")
})

/** Answers a connector, once its token says it's one. */
export const answerProvisioning = Effect.fn("Provisioning.request")(function* (
  request: Request
) {
  const token = /^Bearer (kiln_prov_[\w-]{43})$/u.exec(
    request.headers.get("authorization") ?? ""
  )?.[1]
  const known = token ? yield* findProvisioningTokenEffect(token) : null
  if (!known)
    return refuse(401, "This needs a provisioning token.", {
      "WWW-Authenticate": "Bearer",
    })
  yield* Effect.annotateCurrentSpan({ "provisioning.token_id": known.id })
  return yield* route(request).pipe(
    Effect.catch((error) => {
      const refusal = refusalFor(error)
      return refusal
        ? Effect.succeed(refusal)
        : Effect.logError("A provisioning request failed", error).pipe(
            Effect.as(refuse(500, "Something went wrong in Hearth."))
          )
    })
  )
})
