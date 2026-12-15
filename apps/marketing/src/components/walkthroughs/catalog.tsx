import {
  Plus,
  Tag,
  Check,
  Search,
  ChevronDown,
  Cloud,
  HardDrive,
  Play,
  Rocket,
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

type Example = {
  title: string
  steps: string[]
  result: string
} & (
  | { kind: "backup" }
  | {
      kind: AddableKind
      action: string
      choices: string[]
      fields: [string, string][]
      focus: string
    }
)

const examples = {
  app: {
    kind: "app",
    title: "Add App",
    action: "Deploy",
    choices: ["Dockerfile", "Docker image", "Docker Compose", "Observability"],
    focus: "Repository",
    fields: [
      ["Name", "scores"],
      ["Alias", "scores"],
      ["Web port", "3000"],
      ["Source", "owner"],
      ["Repository", "owner/scores"],
      ["Branch", "main"],
      ["Relay", "K100"],
    ],
    steps: [
      "Select the Dockerfile Brick.",
      "Set Web port and choose a repository and branch.",
      "Select a Relay and deploy.",
      "Check the deployed commit.",
    ],
    result: "scores   ·   main   ·   91ac36b",
  },
  game: {
    kind: "game-server",
    title: "Add Game Server",
    action: "Provision",
    choices: ["Paper", "Fabric", "Velocity", "Folia"],
    focus: "Relay",
    fields: [
      ["Server name", "survival"],
      ["Alias", "survival"],
      ["Relay", "K100"],
    ],
    steps: [
      "Choose Paper for Minecraft.",
      "Name the server, pick a Relay and choose Provision.",
      "Review Startup and choose Apply & Start.",
      "Check Console for the ready message.",
    ],
    result: '[Server thread/INFO]: Done (8.4s)! For help, type "help"',
  },
  database: {
    kind: "database",
    title: "Add Database",
    action: "Create",
    choices: ["PostgreSQL", "MySQL", "MariaDB", "Redis", "Valkey"],
    focus: "Version",
    fields: [
      ["Name", "scores-db"],
      ["Alias", "scores-db"],
      ["Version", "17"],
      ["Database name", "Generated"],
      ["Username", "Generated"],
      ["Relay", "K100"],
    ],
    steps: [
      "Choose PostgreSQL.",
      "Name the database and check the version.",
      "Choose the App’s Relay and select Create.",
      "Verify that scores-db is running.",
    ],
    result: "scores-db   ·   PostgreSQL   ·   K100",
  },
  tunnel: {
    kind: "tunnel",
    title: "Add tunnel",
    action: "Create",
    choices: ["Tailscale"],
    focus: "TLD",
    fields: [
      ["Name", "Studio"],
      ["TLD", "lab.internal"],
      ["OAuth client ID", "••••••••••"],
      ["Device tag", "tag:kiln"],
      ["OAuth client secret", "••••••••••"],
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
    steps: [
      "Choose the survival game server.",
      "Choose Full and the offsite S3 destination.",
      "Choose Create backup.",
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
  const { kind } = example
  const startup = kind === "game-server" && step === 2
  const Icon = icons[kind]
  const backup = kind === "backup"
  return (
    <div className="flex h-full flex-col bg-background p-4" inert>
      <div className="mb-4 flex items-center gap-3 text-lg font-semibold">
        <Icon className="size-5" />
        {startup
          ? "survival  /  Startup"
          : backup && step < 3
            ? "Create backup"
            : example.title}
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
      ) : backup ? (
        <BackupForm step={step} />
      ) : startup ? (
        <div className="m-auto w-full max-w-lg space-y-5 rounded-xl border bg-card p-6">
          <div className="flex items-center gap-2 font-semibold">
            <BrickMark icon={officialBricks.Paper.icon} /> Paper
          </div>
          <label className="block space-y-2 text-sm">
            Minecraft version
            <Input readOnly value="26.2" />
          </label>
          <label className="block space-y-2 text-sm">
            Java version
            <Input readOnly value="25" />
          </label>
          <Button data-target="submit" className="ml-auto flex">
            <Play />
            Apply &amp; Start
          </Button>
        </div>
      ) : (
        <CatalogLayout>
          <div className="border-r bg-card/60">
            <AddKindNavigation
              kind={kind}
              kinds={pickableBrickKinds}
              disabled={false}
              onKindChange={() => {}}
            />
          </div>
          <div className="space-y-3 p-4">
            <div className="flex items-center gap-2 rounded-lg border bg-card px-3 py-2.5 text-sm text-muted-foreground">
              <Search className="size-4" />
              Search Bricks
            </div>
            {example.choices.map((title, i) => {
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
                      kind === "game-server" ? "Minecraft · Java" : "Kiln"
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
          <div className="flex flex-col gap-2 border-l bg-card/60 p-4">
            {step === 0 ? (
              <div className="m-auto text-sm text-muted-foreground">
                Select a Brick
              </div>
            ) : (
              <>
                <div className="flex items-center gap-2 font-semibold">
                  <Icon className="size-4" />
                  {example.choices[0]}
                </div>
                {example.fields.map(([label, value]) => (
                  <div
                    key={label}
                    data-target={label === example.focus ? "field" : undefined}
                  >
                    <div className="mb-1.5 text-xs font-medium">{label}</div>
                    <div className="relative">
                      <Input
                        readOnly
                        placeholder={value === "Generated" ? value : undefined}
                        value={
                          value === "Generated" ||
                          (step === 1 &&
                            kind === "tunnel" &&
                            label.startsWith("OAuth"))
                            ? ""
                            : value
                        }
                        className="h-8 bg-background"
                      />
                      {[
                        "Relay",
                        "Source",
                        "Repository",
                        "Branch",
                        "Version",
                      ].includes(label) ? (
                        <ChevronDown className="absolute top-2 right-2 size-4 text-muted-foreground" />
                      ) : null}
                    </div>
                  </div>
                ))}
                <Button
                  data-target={kind === "game-server" ? "provision" : "submit"}
                  className="mt-auto"
                >
                  {kind === "game-server" ? <Rocket /> : <Check />}
                  {example.action}
                </Button>
              </>
            )}
          </div>
        </CatalogLayout>
      )}
    </div>
  )
}

// The backup dialog has a target picker and storage choices, not a Brick catalog.
function BackupForm({ step }: { step: number }) {
  return (
    <div className="m-auto w-full max-w-lg space-y-5 rounded-xl border bg-card p-6 text-sm">
      <label className="block space-y-2">
        Name
        <Input readOnly value="Before upgrade" />
      </label>
      <div className="space-y-2">
        <span>Targets</span>
        <div
          data-target="pick"
          className="flex items-center gap-2 rounded-md border bg-background p-2"
        >
          <ServerKindIcon className="size-4" />
          survival
          <ChevronDown className="ml-auto size-4" />
        </div>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <span className="col-span-2">Mode</span>
        <Button variant="outline">Incremental</Button>
        <Button variant="outline" className="border-primary">
          <Check />
          Full
        </Button>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <span className="col-span-2">Destinations</span>
        <Button
          variant="outline"
          className={step === 0 ? "border-primary" : ""}
        >
          <HardDrive />
          Local
        </Button>
        <Button
          data-target="field"
          variant="outline"
          className={step > 0 ? "border-primary" : ""}
        >
          <Cloud />
          S3 · Offsite {step > 0 && <Check />}
        </Button>
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="ghost">Cancel</Button>
        <Button data-target="submit">Create backup</Button>
      </div>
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
        camera: { scale: 1.55, focus: { target: "field" } },
        cursor: { target: "field" },
        state: { step: 1 },
      },
      ...(example.kind === "game-server"
        ? [
            {
              step: 1,
              duration: 1000,
              scene: "panel",
              camera: { scale: 1.8, focus: { target: "provision" } },
              cursor: { target: "provision", click: true },
            },
          ]
        : []),
      {
        step: 2,
        duration: 2400,
        scene: "panel",
        camera: {
          scale: example.kind === "game-server" ? 1.35 : 1.8,
          focus: { target: "submit" },
        },
        cursor: { target: "submit" },
        state: { step: 2 },
      },
      {
        step: 2,
        duration: 500,
        scene: "panel",
        camera: {
          scale: example.kind === "game-server" ? 1.35 : 1.8,
          focus: { target: "submit" },
        },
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
const tagScene: Scene<{ step: number }> = {
  width,
  height,
  label: "Include a game server in Nightly",
  steps: [
    "Tap the tag icon on Survival.",
    "Select production.",
    "Check the schedule and apply the tag.",
    "Check the matching game server in Nightly.",
  ],
  initial: { step: 0 },
  views: ["panel"],
  frames: [
    {
      step: 0,
      scene: "panel",
      duration: 1400,
      camera: { scale: 1 },
      cursor: { x: 320, y: 370 },
    },
    ...["add", "tag", "apply"].flatMap((target, step) =>
      [false, true].map((click) => ({
        step,
        scene: "panel",
        duration: click ? 450 : 2100,
        camera: { scale: 1.32, focus: { target } },
        cursor: { target, click },
        state: { step },
      }))
    ),
    {
      step: 3,
      scene: "panel",
      duration: 3200,
      camera: { scale: 1 },
      state: { step: 3 },
    },
  ],
  render: ({ state: { step } }) => (
    <HearthFrame width={width} height={height}>
      <div className="mx-auto mt-24 grid w-[660px] gap-4">
        <p className="type-technical-label text-muted-foreground">
          {step === 3
            ? "Automations / Schedules"
            : "Infrastructure / Instances"}
        </p>
        <h2 className="text-2xl font-semibold">
          {step === 3 ? "Nightly" : "Instances"}
        </h2>
        <div className="rounded-xl border bg-card">
          {step === 3 ? (
            <div className="grid gap-4 p-6">
              <div className="flex items-center gap-2">
                <BackupIcon className="size-5" />
                Full backup · Daily at 03:00
              </div>
              <Button variant="outline" className="justify-start">
                <Tag />
                production
              </Button>
              <p className="flex items-center gap-2 text-muted-foreground">
                <Check className="size-4 text-primary-ink" />
                Matched by tag · Survival
              </p>
            </div>
          ) : (
            <>
              <div className="flex items-center gap-2 border-b p-4 text-sm text-muted-foreground">
                <span className="flex-1">Name</span>
              </div>
              <div className="flex items-center gap-3 p-4">
                <ServerKindIcon className="size-6" />
                <span className="flex-1 font-medium">Survival</span>
                <Button
                  size="icon-sm"
                  aria-label="Tags"
                  data-target="add"
                  variant="ghost"
                >
                  <Tag />
                </Button>
              </div>
            </>
          )}
        </div>
        {step === 1 || step === 2 ? (
          <div className="ml-auto w-80 rounded-xl border bg-popover p-3 shadow-lg">
            <Input readOnly placeholder="Find or create a tag" />
            <div className="flex items-center gap-3 rounded-md border-b p-3">
              <span className="size-5 rounded border" />
              <Plus className="size-4 text-primary-ink" />
              <div>
                Create a tag
                <p className="text-xs text-muted-foreground">New tag</p>
              </div>
            </div>
            <div
              data-target="tag"
              className="flex items-center gap-3 rounded-md p-3"
            >
              <span className="grid size-5 place-items-center rounded border">
                {step === 2 ? (
                  <Check className="size-4 text-primary-ink" />
                ) : null}
              </span>
              <div>
                production
                <p className="text-xs text-muted-foreground">0 instances</p>
              </div>
            </div>
            {step === 2 ? (
              <div className="grid gap-3 border-t pt-3">
                <p className="text-sm">Will join Nightly</p>
                <Button data-target="apply">Apply production</Button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </HearthFrame>
  ),
}
scenes.set("tags", tagScene)

export default function CatalogWalkthrough({ name }: { name: string }) {
  const scene = scenes.get(name)
  return scene ? <Walkthrough scene={scene} /> : null
}
