import * as React from "react"
import type { RelayConsoleLine } from "@workspace/contracts"
import {
  Check,
  CornerDownLeft,
  LoaderCircle,
  Share2,
  TriangleAlert,
} from "lucide-react"

import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"

import {
  ConsoleLevelMenu,
  ConsoleSearchControl,
  consoleToolbarClassName,
} from "@/components/console/console-filters"
import { createConsoleUiStore } from "@/components/console/console-stores"
import { ConsoleTooltip } from "@/components/console/console-tooltip"
import {
  ConsoleRedactButton,
  ConsoleSelectionControl,
  ConsoleTimestampButton,
  ConsoleWrapButton,
} from "@/components/console/console-toolbar-actions"
import {
  mclogsShareLabel,
  mclogsShareTooltip,
} from "@/components/use-mclogs-share-action"

import { useDemoShare } from "~/components/demos/demo-share"
import type { DemoServer } from "~/components/demos/demo-server"
import type { StatsStore } from "~/components/demos/console-stats"
import { createLogView } from "~/components/demos/log-view"
import { LogViewport } from "~/components/demos/log-viewport"
import { createServerLog } from "~/components/demos/server-log"
import { trackDemoReady } from "~/lib/analytics"

const streamInterval = 700
// How long the console streams with nobody touching it.
const idleLimit = 2 * 60_000

// Hearth's console page, reading a simulated server's output: a million lines
// of history, new lines while it runs, and replies to a few commands.
export default function ConsoleView({
  now,
  running,
  server,
  statsStore,
}: {
  now: number
  running: boolean
  server: DemoServer
  statsStore: StatsStore
}) {
  const [startedAt] = React.useState(() => performance.now())
  const [log] = React.useState(() =>
    createServerLog({ length: statsStore.get().lines, now })
  )
  const [view] = React.useState(() => createLogView(log))
  const [uiStore] = React.useState(createConsoleUiStore)
  const sectionRef = React.useRef<HTMLElement>(null)
  const runningRef = React.useRef(running)
  runningRef.current = running

  const append = React.useCallback(
    (added: Array<RelayConsoleLine>) => {
      view.append(added)
      statsStore.set({ lines: view.total(), matches: view.matches() })
    },
    [statsStore, view]
  )

  React.useEffect(
    () => server.attachConsole(log.line, append),
    [append, log, server]
  )

  React.useEffect(() => {
    statsStore.set({ loadedIn: performance.now() - startedAt })
    trackDemoReady()
    return view.dispose
  }, [startedAt, statsStore, view])

  // Searches as the filters change.
  React.useEffect(() => {
    let applied = uiStore.getFilterSnapshot()
    uiStore.setFilteredLines(view.list)
    return uiStore.subscribe(() => {
      const filters = uiStore.getFilterSnapshot()
      if (filters === applied) return
      applied = filters
      uiStore.setFilteredLines(view.list)
      const searchedAt = performance.now()
      const searching = filters.query.trim() !== ""
      statsStore.set({ searchedIn: null, searching })
      view.filter(filters, () => {
        statsStore.set({
          matches: view.matches(),
          searchedIn: searching ? performance.now() - searchedAt : null,
          searching: false,
        })
      })
    })
  }, [statsStore, uiStore, view])

  // New output arrives while the server runs and the console is on screen,
  // until nobody has touched it for a while, so a page left open rests. Any
  // interaction, scrolling back to it, or starting the server resumes it.
  const wakeRef = React.useRef<() => void>(undefined)
  React.useEffect(() => {
    const section = sectionRef.current
    if (!section) return
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return
    let timer: number | undefined
    let visible = false
    let lastActive = performance.now()
    function schedule() {
      window.clearTimeout(timer)
      timer = window.setTimeout(tick, streamInterval)
    }
    function tick() {
      timer = undefined
      if (performance.now() - lastActive > idleLimit) return
      if (runningRef.current && !document.hidden) {
        const added = [log.next()]
        if (Math.random() < 0.35) added.push(log.next())
        append(added)
      }
      schedule()
    }
    function wake() {
      lastActive = performance.now()
      if (visible && timer === undefined) schedule()
    }
    wakeRef.current = wake
    const activity = ["pointerdown", "pointermove", "keydown", "wheel"]
    for (const type of activity) {
      section.addEventListener(type, wake, { passive: true })
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? false
      window.clearTimeout(timer)
      timer = undefined
      if (visible) wake()
    })
    observer.observe(section)
    return () => {
      observer.disconnect()
      for (const type of activity) section.removeEventListener(type, wake)
      window.clearTimeout(timer)
      wakeRef.current = undefined
    }
  }, [append, log])

  React.useEffect(() => {
    wakeRef.current?.()
  }, [running])

  return (
    <section
      ref={sectionRef}
      aria-label="Console"
      className="flex min-h-0 flex-1 flex-col bg-card"
    >
      <div className={consoleToolbarClassName}>
        <ConsoleSearchControl uiStore={uiStore} />
        <ConsoleLevelMenu uiStore={uiStore} />
        <div className="ml-auto flex items-center gap-1.5">
          <ShareButton />
          <ConsoleSelectionControl active uiStore={uiStore} />
          <ConsoleRedactButton uiStore={uiStore} />
          <ConsoleWrapButton uiStore={uiStore} />
          <ConsoleTimestampButton uiStore={uiStore} />
        </div>
      </div>
      <LogViewport uiStore={uiStore} view={view} />
      <ConsoleCommand log={log} onOutput={append} running={running} />
    </section>
  )
}

function ConsoleCommand({
  log,
  onOutput,
  running,
}: {
  log: ReturnType<typeof createServerLog>
  onOutput: (lines: Array<RelayConsoleLine>) => void
  running: boolean
}) {
  const [command, setCommand] = React.useState("")

  function send(event: React.FormEvent) {
    event.preventDefault()
    const input = command.trim().replace(/^\//, "")
    if (!input || !running) return
    setCommand("")
    onOutput(respond(input).map(([level, text]) => log.line(level, text)))
  }

  return (
    <div className="shrink-0 border-t bg-background/80 px-3 py-3 sm:px-4">
      <form className="flex items-center gap-2" onSubmit={send}>
        <span className="hidden font-mono text-xs font-semibold text-primary-ink sm:inline">
          &gt;
        </span>
        <Input
          value={command}
          onChange={(event) => setCommand(event.target.value)}
          placeholder={
            running ? "Send a server command, like list" : "Server is stopped"
          }
          aria-label="Server command"
          autoComplete="off"
          spellCheck={false}
          disabled={!running}
          className="h-10 min-w-0 flex-1 border-border/80 bg-card font-mono text-base shadow-none sm:text-xs"
        />
        <Button
          type="submit"
          size="sm"
          className="h-10 gap-1.5 px-4 text-xs"
          disabled={!running || !command.trim()}
        >
          <CornerDownLeft />
          Send
        </Button>
      </form>
    </div>
  )
}

type Output = Array<["info" | "warn", string]>

const onlinePlayers = [
  "mossy_mae",
  "redstone_ryan",
  "cobblequeen",
  "pixelpaws",
  "glowberry",
  "tnt_tom",
  "oak_and_ash",
  "nether_nik",
]

function respond(input: string): Output {
  const [name = "", ...rest] = input.split(/\s+/)
  const argument = rest.join(" ")
  switch (name.toLowerCase()) {
    case "list":
      return [
        [
          "info",
          `There are ${onlinePlayers.length} of a max of 40 players online: ${onlinePlayers.join(", ")}`,
        ],
      ]
    case "say":
      return argument
        ? [["info", `[Server] ${argument}`]]
        : [["warn", "Usage: /say <message>"]]
    case "tps":
      return [["info", "TPS from last 1m, 5m, 15m: 20.0, 20.0, 20.0"]]
    case "time":
      return [["info", `Set the time to ${rest[1] === "night" ? 13000 : 1000}`]]
    case "weather":
      return [["info", `Set the weather to ${rest[0] ?? "clear"}`]]
    case "help":
      return [
        ["info", "Try list, say <message>, tps, time set day, or weather rain"],
      ]
    default:
      return [
        [
          "warn",
          `Unknown or incomplete command: ${name}. Type "help" for help.`,
        ],
      ]
  }
}

// Hearth's mclo.gs button. It shares the demo link, not the log.
function ShareButton() {
  const { share, state, canOpen, onPointerLeave } = useDemoShare()
  return (
    <ConsoleTooltip
      content={mclogsShareTooltip(state, canOpen)}
      keepOpen={canOpen}
    >
      <Button
        variant={
          state === "copied"
            ? "secondary"
            : state === "error"
              ? "destructive"
              : "ghost"
        }
        size="sm"
        className="type-control-sm h-8 gap-1.5 px-2.5"
        aria-disabled={state === "uploading"}
        aria-busy={state === "uploading"}
        aria-label={
          state === "copied" && canOpen
            ? "Link copied, press again to open on mclo.gs"
            : undefined
        }
        onClick={share}
        onPointerLeave={onPointerLeave}
      >
        {state === "uploading" ? (
          <LoaderCircle className="animate-spin" />
        ) : state === "copied" ? (
          <Check />
        ) : state === "error" ? (
          <TriangleAlert />
        ) : (
          <Share2 />
        )}
        {mclogsShareLabel(state)}
      </Button>
    </ConsoleTooltip>
  )
}
