import { randomUUID } from "node:crypto"

import {
  isInstanceId,
  MAXIMUM_CLI_GROUPED,
  type CliGroupInfo,
} from "@workspace/contracts"
import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"

import { asking, Hearth, longRequest, RequestTimeout } from "../api.js"
import { usageError } from "../errors.js"
import { Json } from "../globals.js"
import { noun } from "../kinds.js"
import { answer, line, lines, tableOr } from "../output.js"
import { accountPassword } from "./verbs.js"

// `kiln groups list` and `kiln group ...`: groups of game servers, Apps and
// databases, on any Relay, as a group's page in Hearth changes them. Members
// are named by their instance IDs alone; each instance is in one group at
// most, so one put in a group leaves any it was in, and a group ends when
// its last member leaves.

const idExpectation = (what: string, run: string) =>
  `${what}'s full 12-character ID, such as a7c39f204bd1. Run \`${run}\` to find it`

const groupId = Argument.String("group-id").pipe(
  Argument.withDescription("The group's 12-character ID"),
  Argument.filter(
    (value: string) => isInstanceId(value),
    () => idExpectation("a group", "kiln groups list")
  )
)

const memberId = Argument.String("instance-id").pipe(
  Argument.withDescription(
    "The 12-character ID of a game server, an App or a database"
  ),
  Argument.filter(
    (value: string) => isInstanceId(value),
    () => idExpectation("an instance", "kiln list")
  )
)

const memberIds = memberId.pipe(Argument.between(1, MAXIMUM_CLI_GROUPED))

const checkedName = (value: string) => value.length >= 1 && value.length <= 120
const nameExpectation = () => "a name of 1 to 120 characters"

const groupName = Argument.String("name").pipe(
  Argument.withDescription("The group's name"),
  Argument.map((name) => name.trim()),
  Argument.filter(checkedName, nameExpectation)
)

type Member = CliGroupInfo["members"][number]

const memberRows = (members: ReadonlyArray<Member>) =>
  members.map((member) => [
    noun(member.kind),
    member.name ?? member.id,
    member.relayId,
    member.id,
  ])

const hiddenLine = (hidden: number) =>
  hidden === 0
    ? []
    : [`${hidden} more ${hidden === 1 ? "member" : "members"} you may not see.`]

const memberCount = (count: number) =>
  `${count} ${count === 1 ? "member" : "members"}`

function describe(group: CliGroupInfo): string {
  return (
    lines([
      `Name: ${group.name}`,
      `ID: ${group.id}`,
      ...(group.brick ? [`Brick: ${group.brick}`] : []),
      "",
    ]) +
    tableOr(
      "No members you may see.",
      ["KIND", "NAME", "RELAY", "ID"],
      memberRows(group.members)
    ) +
    lines(hiddenLine(group.hidden))
  )
}

const list = Command.make(
  "list",
  {},
  asking(() =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const listed = yield* api.groups.list()
      return answer(listed, ({ groups }) =>
        tableOr(
          "No groups found.",
          ["NAME", "MEMBERS", "ID"],
          groups.map((group) => [
            group.name,
            group.hidden === 0
              ? String(group.members.length)
              : `${group.members.length} (+${group.hidden} hidden)`,
            group.id,
          ])
        )
      )
    })
  )
).pipe(
  Command.withDescription(
    "List the groups with a member you may see, and how many members each has"
  )
)

const info = Command.make(
  "info",
  { id: groupId },
  asking(({ id }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const found = yield* api.groups.info({ params: { id } })
      return answer(found, describe)
    })
  )
).pipe(Command.withDescription("Show a group and the members you may see"))

const create = Command.make(
  "create",
  { name: groupName, members: memberIds },
  asking(({ members, name }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const created = yield* api.groups.create({
        payload: { name, members, idempotencyKey: randomUUID() },
      })
      return answer(created, (group) =>
        line(
          `Created group ${group.name} (${group.id}) with ${memberCount(group.members.length + group.hidden)}.`
        )
      )
    })
  )
).pipe(
  Command.withShortDescription("Group game servers, Apps and databases"),
  Command.withDescription(
    "Make a group of game servers, Apps and databases you have, on any Relay, by their IDs. Each leaves any group it was in. It takes the permission that renames each one."
  ),
  Command.withExamples([
    {
      command: "kiln group create Survival <server-id> <database-id>",
      description: "Keep a game server and its database together",
    },
  ])
)

const add = Command.make(
  "add",
  { id: groupId, members: memberIds },
  asking(({ id, members }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const changed = yield* api.groups.add({
        params: { id },
        payload: { members },
      })
      return answer(changed, (group) =>
        line(
          `Added ${members.join(", ")} to ${group.name}; it has ${memberCount(group.members.length + group.hidden)} now.`
        )
      )
    })
  )
).pipe(
  Command.withDescription(
    "Put game servers, Apps or databases in a group; each leaves any group it was in"
  )
)

const remove = Command.make(
  "remove",
  { id: groupId, member: memberId },
  asking(({ id, member }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const removed = yield* api.groups.remove({
        params: { id, instanceId: member },
      })
      return answer(removed, (done) =>
        line(
          done.ended
            ? `Removed ${done.instanceId}, the last member of ${done.id}, which ended the group.`
            : `Removed ${done.instanceId} from ${done.id}; it is in no group now.`
        )
      )
    })
  )
).pipe(
  Command.withDescription(
    "Take one member out of a group, leaving it in none; the last one out ends the group"
  )
)

const split = Command.make(
  "split",
  {
    id: groupId,
    members: memberIds,
    name: Flag.String("name").pipe(
      Flag.withDescription("The new group's name"),
      Flag.map((name) => name.trim()),
      Flag.filter(checkedName, nameExpectation)
    ),
  },
  asking(({ id, members, name }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const split = yield* api.groups.split({
        params: { id },
        payload: { name, members, idempotencyKey: randomUUID() },
      })
      return answer(split, (done) =>
        lines([
          `Moved ${memberCount(members.length)} from ${done.from} to new group ${done.group.name} (${done.group.id}).`,
          ...(done.ended
            ? [`Every member left ${done.from}, which ended it.`]
            : []),
        ])
      )
    })
  )
).pipe(
  Command.withShortDescription("Move some of a group's members to a new group"),
  Command.withDescription(
    "Move some of a group's members into a new group of their own. What a Brick that made the group keeps stays with the old one."
  ),
  Command.withExamples([
    {
      command: "kiln group split <group-id> <app-id> --name Staging",
      description: "Move an App to a group of its own",
    },
  ])
)

const rename = Command.make(
  "rename",
  { id: groupId, name: groupName },
  asking(({ id, name }) =>
    Effect.gen(function* () {
      const { api } = yield* Hearth
      const renamed = yield* api.groups.rename({
        params: { id },
        payload: { name },
      })
      return answer(renamed, (done) =>
        line(`Renamed ${done.id} to ${done.name}.`)
      )
    })
  )
).pipe(
  Command.withDescription(
    "Rename a group; it takes the permission that renames every member"
  )
)

const deleteGroup = Command.make(
  "delete",
  {
    id: groupId,
    confirm: Flag.String("confirm").pipe(
      Flag.withDescription(
        "The group's name, exactly as `kiln group info` shows it"
      ),
      Flag.optional
    ),
    delete: Flag.String("delete").pipe(
      Flag.withDescription(
        "A member to permanently delete with the group, without a final backup; repeatable"
      ),
      Flag.filter(
        (value: string) => isInstanceId(value),
        () => idExpectation("a member", "kiln group info")
      ),
      Flag.atLeast(0)
    ),
    passwordStdin: Flag.Boolean("password-stdin").pipe(
      Flag.withDescription("Read your account password from standard input"),
      Flag.withoutNegation,
      Flag.withDefault(false)
    ),
  },
  asking((input) =>
    Effect.gen(function* () {
      const confirmation = Option.getOrUndefined(input.confirm)
      if (confirmation === undefined || confirmation === "") {
        return yield* usageError(
          "Deleting a group asks for its name. Type it with --confirm <name>."
        )
      }
      if (confirmation.length > 256) {
        return yield* usageError("--confirm is longer than any name.")
      }
      if (input.delete.length > MAXIMUM_CLI_GROUPED) {
        return yield* usageError(
          `Pass --delete at most ${MAXIMUM_CLI_GROUPED} times.`
        )
      }
      // With --json, stderr holds at most one JSON document, which a prompt
      // would break.
      if ((yield* Json) && !input.passwordStdin) {
        return yield* usageError(
          "With --json, pipe your account password with --password-stdin."
        )
      }
      const password = yield* accountPassword(input.passwordStdin)
      const { api } = yield* Hearth
      const deleted = yield* api.groups
        .delete({
          params: { id: input.id },
          payload: { confirmation, password, delete: input.delete },
        })
        .pipe(Effect.provideService(RequestTimeout, longRequest))
      return answer(deleted, (result) =>
        line(
          result.deleting === 0
            ? `Deleted group ${input.id}; its members stay, in no group.`
            : `Deleted group ${input.id}. Deleting ${memberCount(result.deleting)} goes on in the background; the rest stay, in no group.`
        )
      )
    })
  )
).pipe(
  Command.withShortDescription("Delete a group; asks for your password"),
  Command.withDescription(
    "Delete a group. Its members stay, in no group, except those named with --delete, which are permanently deleted with it, without a final backup. It takes the permission that deletes every member, the group's name with --confirm, and your account password."
  ),
  Command.withExamples([
    {
      command: "kiln group delete <group-id> --confirm Survival",
      description: "Ungroup its members and keep them",
    },
  ])
)

export const groups = Command.make("groups").pipe(
  Command.withDescription(
    "Groups: game servers, Apps and databases kept together"
  ),
  Command.withSubcommands([list])
)

export const group = Command.make("group").pipe(
  Command.withDescription("Commands for one group"),
  Command.withSubcommands([
    info,
    create,
    add,
    remove,
    split,
    rename,
    deleteGroup,
  ])
)
