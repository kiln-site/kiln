import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"

import { CliWhoami } from "./schemas.js"
import { CliAuthentication, CliRequests } from "./security.js"

// The CLI API (docs/cli-api.md), defined once: Hearth builds its handlers
// from it and the CLI its client. Every endpoint is authenticated by its
// credential, and every one that changes something is marked `CliChanges`;
// `CliRequests` comes last, so it wraps them both.

export class CliAccountApi extends HttpApiGroup.make("account").add(
  HttpApiEndpoint.get("whoami", "/whoami", { success: CliWhoami })
) {}

export class CliApi extends HttpApi.make("kiln-cli")
  .add(CliAccountApi)
  .middleware(CliAuthentication)
  .middleware(CliRequests)
  .prefix("/api/cli/v2") {}
