import { Context } from "effect"
import { HttpApiMiddleware, HttpApiSecurity } from "effect/http-api"

import type { CliAccessMode } from "../cli.js"
import { CliForbidden, cliErrors } from "./errors.js"

/**
 * Who a CLI request is from: the credential it carries, what that credential
 * may do, and the person it acts for. Hearth's authentication gives every
 * request one; the CLI never sees it.
 */
export class CliCaller extends Context.Service<
  CliCaller,
  {
    readonly credentialId: string
    readonly mode: CliAccessMode
    readonly user: {
      readonly id: string
      readonly email: string
      readonly name: string
    }
  }
>()("@workspace/contracts/CliCaller") {}

/**
 * Every endpoint's authentication: the CLI credential as a bearer token.
 */
export class CliAuthentication extends HttpApiMiddleware.Service<
  CliAuthentication,
  { provides: CliCaller }
>()("@workspace/contracts/CliAuthentication", {
  error: cliErrors,
  requiredForClient: true,
  security: { bearer: HttpApiSecurity.bearer },
}) {}

/**
 * Every request, around everything else: whatever an endpoint fails with,
 * its input included, leaves as one of the API's errors, so the CLI decodes
 * the same refusals from every endpoint.
 */
export class CliRequests extends HttpApiMiddleware.Service<CliRequests>()(
  "@workspace/contracts/CliRequests",
  { error: cliErrors }
) {}

/**
 * Marks an endpoint or group as changing something, which a read-only
 * credential may not: Hearth refuses it before the endpoint runs. Add it to
 * every endpoint that isn't a GET (`server/auth-coverage.test.ts` checks).
 */
export class CliChanges extends HttpApiMiddleware.Service<
  CliChanges,
  { requires: CliCaller }
>()("@workspace/contracts/CliChanges", { error: CliForbidden }) {}
