import {
  Check,
  Search,
  ChevronDown,
  CloudUpload,
  CircleCheck,
} from "lucide-react"
import { Button } from "@workspace/ui/components/button"
import { Input } from "@workspace/ui/components/input"
import { AddKindNavigation } from "@/components/add-kind-navigation"
import { pickableBrickKinds, type AddableKind } from "@/components/brick-kinds"
import { CatalogChoice, CatalogLayout } from "@/components/catalog-picker"
import {
  AppKindIcon,
  DatabaseKindIcon,
  ServerKindIcon,
  TunnelKindIcon,
} from "@/components/instance-kind-icon"
import { BackupIcon } from "@/components/backup-icon"
import { BrickMark, officialBricks } from "~/components/brick-mark"
import { HearthFrame } from "./hearth-frame"
import { Walkthrough, type Scene } from "./walkthrough"

interface Example {
  kind: AddableKind | "backup"
  title: string
  action: string
  choices: string[]
  fields: [string, string][]
  steps: string[]
  result: string
}
const examples = {
  app: {
    kind: "app",
    title: "Add App",
    action: "Deploy",
    choices: ["Dockerfile", "Docker Image", "Compose", "Observability"],
    fields: [
      ["Name", "scores"],
      ["Relay", "K100"],
      ["Repository", "owner/scores"],
      ["Branch", "main"],
      ["Port", "3000"],
    ],
    steps: [
      "Select the Dockerfile Brick.",
      "Choose the repository and branch.",
      "Set the listening port and deploy.",
      "Check the deployed commit.",
    ],
    result: "scores   ·   main   ·   91ac36b",
  },
  game: {
    kind: "game-server",
    title: "Add Game Server",
    action: "Create",
    choices: ["Paper", "Fabric", "Velocity", "Folia"],
    fields: [
      ["Name", "survival"],
      ["Relay", "K100"],
      ["Game version", "Latest"],
      ["Memory", "4 GiB"],
      ["Disk", "25 GiB"],
    ],
    steps: [
      "Choose Paper for Minecraft.",
      "Name your world and pick a Relay.",
      "Set limits and create the game server.",
      "Check Console for the ready message.",
    ],
    result: '[Server thread/INFO]: Done (8.4s)! For help, type "help"',
  },
  database: {
    kind: "database",
    title: "Add Database",
    action: "Create",
    choices: ["PostgreSQL", "MySQL", "MariaDB", "Redis", "Valkey"],
    fields: [
      ["Name", "scores-db"],
      ["Relay", "K100"],
      ["Alias", "scores-db"],
      ["Username", "Generated"],
      ["Password", "••••••••••••"],
    ],
    steps: [
      "Choose PostgreSQL.",
      "Use the App’s Relay.",
      "Review the generated login and create.",
      "Verify that scores-db is running.",
    ],
    result: "scores-db   ·   PostgreSQL   ·   K100",
  },
  tunnel: {
    kind: "tunnel",
    title: "Add tunnel",
    action: "Create",
    choices: ["Tailscale"],
    fields: [
      ["Name", "Studio"],
      ["Private domain", "lab.internal"],
      ["Client ID", "••••••••••"],
      ["Client secret", "••••••••••"],
      ["Device tag", "tag:kiln"],
    ],
    steps: [
      "Choose Tailscale.",
      "Pick a private DNS suffix.",
      "Enter OAuth details and create.",
      "Open Connected to add a member.",
    ],
    result: "Studio   ·   Connected   ·   0 members",
  },
  backup: {
    kind: "backup",
    title: "New Backup",
    action: "Create backup",
    choices: ["survival", "scores-db", "uploads", "Kiln"],
    fields: [
      ["Target", "survival"],
      ["Destination", "Offsite S3"],
      ["Mode", "Full"],
    ],
    steps: [
      "Choose the survival game server.",
      "Select offsite storage.",
      "Create a full backup.",
      "Confirm completion in Runs.",
    ],
    result: "survival   ·   Full   ·   Offsite S3",
  },
} satisfies Record<string, Example>

const icons = {
  app: AppKindIcon,
  "game-server": ServerKindIcon,
  database: DatabaseKindIcon,
  tunnel: TunnelKindIcon,
  backup: BackupIcon,
}
const width = 1024
const height = 640

// Use the panel's catalog layout and choices with local example values.
// The real panes would query the user's infrastructure and submit changes.
function Catalog({ example, step }: { example: Example; step: number }) {
  const { kind, choices, fields, action } = example
  const Icon = icons[kind]
  const backup = kind === "backup"
  return (
    <div className="flex h-full flex-col bg-background p-4" inert>
      <div className="mb-4 flex items-center gap-3 text-lg font-semibold">
        <Icon className="size-5" />
        {example.title}
      </div>
      {step === 3 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-5 rounded-xl border bg-card">
          <CircleCheck className="size-12 text-emerald-400" />
          <span className="text-2xl font-semibold">
            {backup
              ? "Completed"
              : kind === "tunnel"
                ? "Created"
                : kind === "app"
                  ? "Deployed"
                  : "Running"}
          </span>
          <span className="rounded-lg border bg-background px-5 py-4 font-mono text-base">
            {example.result}
          </span>
        </div>
      ) : (
        <CatalogLayout
          className={backup ? "lg:grid-cols-[1fr_22rem]" : undefined}
        >
          {!backup && (
            <div className="border-r bg-card/60">
              <AddKindNavigation
                kind={kind}
                kinds={pickableBrickKinds}
                disabled={false}
                onKindChange={() => {}}
              />
            </div>
          )}
          <div className="space-y-3 p-4">
            <div className="flex items-center gap-2 rounded-lg border bg-card px-3 py-2.5 text-sm text-muted-foreground">
              <Search className="size-4" />
              {backup ? "Search targets" : "Search Bricks"}
            </div>
            {choices.map((title, i) => {
              const brick = Object.hasOwn(officialBricks, title)
                ? officialBricks[title as keyof typeof officialBricks]
                : undefined
              return (
                <div key={title} data-target={i === 0 ? "pick" : undefined}>
                  <CatalogChoice
                    disabled={false}
                    selected={i === 0 && step > 0}
                    title={title}
                    detail={
                      backup
                        ? "K100"
                        : kind === "game-server"
                          ? "Minecraft · Java"
                          : "Kiln"
                    }
                    icon={
                      brick ? (
                        <span style={{ color: brick.color }} className="flex">
                          <BrickMark icon={brick.icon} className="size-6" />
                        </span>
                      ) : (
                        <Icon className="size-5" />
                      )
                    }
                  >
                    {i === 0 && step > 0 ? (
                      <Check className="size-4 text-primary" />
                    ) : null}
                  </CatalogChoice>
                </div>
              )
            })}
          </div>
          <div className="flex flex-col gap-3 border-l bg-card/60 p-4">
            {step === 0 ? (
              <div className="m-auto text-sm text-muted-foreground">
                {backup ? "Select a target" : "Select a Brick"}
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2 font-semibold">
                  <Icon className="size-4" />
                  {choices[0]}
                </div>
                {fields.map(([label, value], i) => (
                  <div
                    key={label}
                    data-target={
                      i === (kind === "app" ? 2 : 1) ? "field" : undefined
                    }
                  >
                    <div className="mb-1.5 text-xs font-medium">{label}</div>
                    <div className="relative">
                      <Input
                        readOnly
                        value={
                          step === 1 && i > (kind === "app" ? 3 : 2)
                            ? ""
                            : value
                        }
                        className="bg-background"
                      />
                      {i === 1 ? (
                        <ChevronDown className="absolute top-2 right-2 size-4 text-muted-foreground" />
                      ) : null}
                    </div>
                  </div>
                ))}
                <Button data-target="submit" className="mt-auto">
                  {backup ? <CloudUpload /> : <Check />}
                  {action}
                </Button>
              </>
            )}
          </div>
        </CatalogLayout>
      )}
    </div>
  )
}

function sceneFor(example: Example): Scene<{ step: number }> {
  return {
    width,
    height,
    label: example.title,
    steps: example.steps,
    initial: { step: 0 },
    views: ["panel"],
    frames: [
      {
        step: 0,
        duration: 1300,
        scene: "panel",
        camera: { scale: 1 },
        cursor: { x: 420, y: 390 },
      },
      {
        step: 0,
        duration: 1300,
        scene: "panel",
        camera: { scale: 1.45, focus: { target: "pick" } },
        cursor: { target: "pick" },
      },
      {
        step: 0,
        duration: 400,
        scene: "panel",
        camera: { scale: 1.45, focus: { target: "pick" } },
        cursor: { target: "pick", click: true },
      },
      {
        step: 1,
        duration: 2700,
        scene: "panel",
        camera: { scale: 1.85, focus: { target: "field" } },
        cursor: { target: "field" },
        state: { step: 1 },
      },
      {
        step: 2,
        duration: 2200,
        scene: "panel",
        camera: { scale: 1.8, focus: { target: "submit" } },
        cursor: { target: "submit" },
        state: { step: 2 },
      },
      {
        step: 2,
        duration: 500,
        scene: "panel",
        camera: { scale: 1.8, focus: { target: "submit" } },
        cursor: { target: "submit", click: true },
      },
      {
        step: 3,
        duration: 3000,
        scene: "panel",
        camera: { scale: 1 },
        state: { step: 3 },
      },
    ],
    render: ({ state }) => (
      <HearthFrame width={width} height={height}>
        <Catalog example={example} step={state.step} />
      </HearthFrame>
    ),
  }
}

const scenes = new Map(
  Object.entries(examples).map(([name, example]) => [name, sceneFor(example)])
)
export default function CatalogWalkthrough({ name }: { name: string }) {
  const scene = scenes.get(name)
  return scene ? <Walkthrough scene={scene} /> : null
}
