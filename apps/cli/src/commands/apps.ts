import { Effect } from "effect"
import { Argument, Command } from "effect/cli"

import { asking, Hearth } from "../api.js"
import { answer, line } from "../output.js"
import { instanceId } from "../params.js"

// What only an App has: the repository it deploys from.

/** `kiln app auto-deploy <id> <on|off>`. */
export const autoDeploy = Command.make(
  "auto-deploy",
  {
    id: instanceId,
    state: Argument.Literals("state", ["on", "off"]).pipe(
      Argument.withDescription("on to deploy each push to its branch, or off")
    ),
  },
  asking(({ id, state }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const source = yield* api.apps.source({
        params: { id },
        payload: { autoDeploy: state === "on" },
      })
      return answer(source, (saved) =>
        line(
          `Deploy on push is ${saved.autoDeploy ? "on" : "off"} for ${saved.repository}, branch ${saved.branch}.`
        )
      )
    })
  )
).pipe(
  Command.withShortDescription(
    "Turn deploying each push to an App's branch on or off"
  ),
  Command.withDescription(
    "Turn deploying each push to an App's branch on or off. `kiln app info` shows which it is. The rest of its source stays as it is."
  )
)
