import type { RelayConsoleLevel, RelayConsoleLine } from "@workspace/contracts"

// A deterministic Paper server log, so the demo reads like a real busy
// server without shipping a recording.
const players = [
  "mossy_mae",
  "redstone_ryan",
  "cobblequeen",
  "tnt_tom",
  "pixelpaws",
  "Steve_42",
  "glowberry",
  "deepslate_dan",
  "amethyst_ari",
  "nether_nik",
  "creeperkeeper",
  "oak_and_ash",
]
const chat = [
  "anyone want to raid the ocean monument?",
  "lag is gone since the move, nice",
  "who left the furnace on at spawn lol",
  "trading mending books at the village",
  "brb, dinner",
  "found a mineshaft under the base",
  "the farm finally works",
  "gg",
  "how do i set a home again",
  "server feels so fast now",
]
const advancements = [
  "Stone Age",
  "Getting an Upgrade",
  "Diamonds!",
  "We Need to Go Deeper",
  "Monster Hunter",
  "Sweet Dreams",
  "Hot Topic",
  "Ice Bucket Challenge",
]
const deaths = [
  "was blown up by Creeper",
  "fell from a high place",
  "tried to swim in lava",
  "was slain by Zombie",
  "drowned",
  "was shot by Skeleton",
]

export function createRandom(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

type Random = ReturnType<typeof createRandom>

function pick<T>(random: Random, items: ReadonlyArray<T>): T {
  return items[Math.floor(random() * items.length)]!
}

function coordinate(random: Random, spread: number) {
  return (random() * spread * 2 - spread).toFixed(2)
}

function nextEntry(random: Random): [RelayConsoleLevel, string] {
  const roll = random()
  const player = pick(random, players)
  if (roll < 0.22) return ["info", `<${player}> ${pick(random, chat)}`]
  if (roll < 0.32) return ["info", `${player} joined the game`]
  if (roll < 0.42) return ["info", `${player} left the game`]
  if (roll < 0.5)
    return [
      "info",
      `${player} has made the advancement [${pick(random, advancements)}]`,
    ]
  if (roll < 0.56) return ["info", `${player} ${pick(random, deaths)}`]
  if (roll < 0.66)
    return [
      "info",
      `${player}[/10.0.${Math.floor(random() * 255)}.${Math.floor(random() * 255)}:${49152 + Math.floor(random() * 16000)}] logged in with entity id ${Math.floor(random() * 90000)} at ([world]${coordinate(random, 3000)}, ${Math.floor(random() * 120) - 20}.0, ${coordinate(random, 3000)})`,
    ]
  if (roll < 0.74)
    return ["info", `UUID of player ${player} is ${uuid(random)}`]
  if (roll < 0.8)
    return [
      "info",
      `[LuckPerms] ${player} was granted permission essentials.home`,
    ]
  if (roll < 0.88) return ["info", "Saving the game (this may take a moment!)"]
  if (roll < 0.94)
    return [
      "info",
      `Saved the game in ${Math.floor(40 + random() * 160)}ms, ${Math.floor(800 + random() * 4000)} chunks across 3 worlds`,
    ]
  if (roll < 0.97)
    return [
      "warn",
      `${player} moved too quickly! ${coordinate(random, 12)},${coordinate(random, 4)},${coordinate(random, 12)}`,
    ]
  if (roll < 0.985)
    return [
      "warn",
      `Can't keep up! Is the server overloaded? Running ${Math.floor(2000 + random() * 3000)}ms or ${Math.floor(40 + random() * 60)} ticks behind`,
    ]
  return [
    "error",
    `Could not pass event EntityDamageByEntityEvent to SimpleClaims v2.4.1: claim at (${Math.floor(random() * 2000)}, ${Math.floor(random() * 2000)}) has no owner`,
  ]
}

function uuid(random: Random) {
  const hex = () =>
    Math.floor(random() * 0x10000)
      .toString(16)
      .padStart(4, "0")
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-a${hex().slice(1)}-${hex()}${hex()}${hex()}`
}

const levelLabels: Record<RelayConsoleLevel, string> = {
  debug: "DEBUG",
  error: "ERROR",
  info: "INFO",
  trace: "TRACE",
  warn: "WARN",
}

const pad = (value: number) => (value < 10 ? `0${value}` : String(value))

// Paper prints its host's time, which here runs on UTC like most servers, so
// the page's HTML and the browser agree on every line.
function clockTime(at: number) {
  const seconds = Math.floor(at / 1_000) % 86_400
  return `${pad(Math.floor(seconds / 3_600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`
}

function printed(level: RelayConsoleLevel, text: string, at: number) {
  return `[${clockTime(at)} ${levelLabels[level]}]: ${text}`
}

// The history's lines, evenly spaced over about the server's uptime.
const lineSpacing = 270

export interface LogHistory {
  // How many lines came before `now`.
  length: number
  now: number
}

// Each line of the history comes from its position alone, so a million of
// them take no memory: whatever shows or searches a line writes it then.
export function historyEntry(
  history: LogHistory,
  index: number
): { level: RelayConsoleLevel; text: string } {
  const [level, text] = nextEntry(
    createRandom(Math.imul(index + 1, 0x9e3779b1))
  )
  const at = history.now - (history.length - index) * lineSpacing
  return { level, text: printed(level, text, at) }
}

export function createServerLog(history: LogHistory) {
  const random = createRandom(7)
  let nextId = history.length

  // Paper prints its own time and level on each line, as Hearth shows it, so
  // Hearth's timestamps stay off.
  function line(level: RelayConsoleLevel, text: string): RelayConsoleLine {
    nextId += 1
    return {
      id: String(nextId),
      level,
      text: printed(level, text, Date.now()),
      timestamp: null,
    }
  }

  return {
    history,
    at: (index: number): RelayConsoleLine => ({
      ...historyEntry(history, index),
      id: String(index + 1),
      timestamp: null,
    }),
    next: () => line(...nextEntry(random)),
    line,
  }
}

export type ServerLog = ReturnType<typeof createServerLog>
