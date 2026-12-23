import { lazy, Suspense, useState } from "react"
import { ArrowUpRight } from "lucide-react"
import {
  AppKindIcon,
  DatabaseKindIcon,
  RelayKindIcon,
  ServerKindIcon,
} from "@/components/instance-kind-icon"
import { withStyles } from "~/lib/styles-ready"

const RelayWalkthrough = lazy(async () => {
  const [{ Walkthrough }, { addRelay }] = await withStyles(() =>
    Promise.all([import("./walkthrough"), import("./add-relay")])
  )
  return { default: () => <Walkthrough scene={addRelay} /> }
})
const CatalogWalkthrough = lazy(() => withStyles(() => import("./catalog")))

const tours = [
  {
    name: "app",
    title: "App",
    icon: AppKindIcon,
    path: "apps",
    guide: "Deploy from GitHub",
  },
  {
    name: "game",
    title: "Game server",
    icon: ServerKindIcon,
    path: "game-servers",
    guide: "Start a game server",
  },
  {
    name: "database",
    title: "Database",
    icon: DatabaseKindIcon,
    path: "databases",
    guide: "Create a database",
  },
  {
    name: "add-relay",
    title: "Relay",
    icon: RelayKindIcon,
    path: "relays",
    guide: "Add a Relay",
  },
] as const

function Tour() {
  const [selected, select] = useState<(typeof tours)[number]>(tours[0])
  return (
    <>
      <div
        role="group"
        aria-label="Choose a walkthrough"
        className="grid grid-cols-2 gap-px border border-b-0 border-border bg-border sm:flex"
      >
        {tours.map((tour) => (
          <button
            type="button"
            key={tour.name}
            aria-pressed={selected === tour}
            className="flex flex-1 items-center justify-center gap-2 bg-background py-3 text-sm font-medium text-muted-foreground hover:bg-card hover:text-foreground aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-[inset_0_-2px_var(--primary)]"
            onClick={() => select(tour)}
          >
            <tour.icon className="size-4" />
            {tour.title}
          </button>
        ))}
      </div>
      <WalkthroughNamed name={selected.name} key={selected.name} />
      <div className="mt-3 flex justify-end text-sm">
        <a
          href={`/docs/${selected.path}`}
          className="inline-flex items-center gap-1.5"
        >
          {selected.guide}
          <ArrowUpRight className="size-4" />
        </a>
      </div>
    </>
  )
}

export function WalkthroughNamed({ name }: { name: string }) {
  if (name === "tour") return <Tour />
  return (
    <Suspense fallback={<div className="walkthrough-loading" />}>
      {name === "add-relay" ? (
        <RelayWalkthrough />
      ) : (
        <CatalogWalkthrough name={name} />
      )}
    </Suspense>
  )
}
