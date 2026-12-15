import * as React from "react"
import type { Brick } from "@workspace/contracts"

import type { AddableKind, PickableBrickKind } from "@/components/brick-kinds"
import {
  BrickCatalogBrowser,
  BrickCatalogUnavailable,
  type BrickSelection,
} from "@/components/brick-selector"

// Hearth offers a separate catalog for each kind. Open its setup form only
// after someone has chosen a Brick.

export function OfferedBrickBrowser({
  bricks,
  canAddCustomBrick = false,
  children,
  customBricks,
  disabled = false,
  emptyMessage,
  error,
  initial,
  kind,
  kinds,
  onKindChange,
  pending,
  resumeSource,
}: {
  /** The Bricks offered, once they have loaded. */
  bricks: Array<Brick> | undefined
  /** Whether this person may save a Brick from a link of their own. */
  canAddCustomBrick?: boolean
  /** Setup for the chosen Brick. */
  children: (brick: Brick | null) => React.ReactNode
  /** The ones they saved that way, for a kind that takes them. */
  customBricks?: Array<Brick> | undefined
  disabled?: boolean
  /** Shown when the catalogs offer none. */
  emptyMessage: string
  error: string | undefined
  /** The Brick to open on. Without one, the first. */
  initial?: (bricks: ReadonlyArray<Brick>) => Brick | undefined
  kind: PickableBrickKind
  kinds?: ReadonlyArray<AddableKind> | undefined
  onKindChange?: ((kind: AddableKind) => void) | undefined
  pending: boolean
  /** Reopen a saved draft only if its Brick is still the initial selection. */
  resumeSource?: string | undefined
}) {
  if (!bricks) {
    return (
      <BrickCatalogUnavailable
        error={error}
        kind={kind}
        kinds={kinds}
        pending={pending}
        onKindChange={onKindChange}
      />
    )
  }
  return (
    <LoadedBrickBrowser
      bricks={bricks}
      canAddCustomBrick={canAddCustomBrick}
      customBricks={customBricks}
      disabled={disabled}
      emptyMessage={emptyMessage}
      initial={initial}
      resumeSource={resumeSource}
      kind={kind}
      kinds={kinds}
      onKindChange={onKindChange}
    >
      {children}
    </LoadedBrickBrowser>
  )
}

function LoadedBrickBrowser({
  bricks,
  canAddCustomBrick,
  children,
  customBricks,
  disabled,
  emptyMessage,
  initial,
  kind,
  kinds,
  onKindChange,
  resumeSource,
}: {
  bricks: Array<Brick>
  canAddCustomBrick: boolean
  children: (brick: Brick | null) => React.ReactNode
  customBricks: Array<Brick> | undefined
  disabled: boolean
  emptyMessage: string
  initial: ((bricks: ReadonlyArray<Brick>) => Brick | undefined) | undefined
  kind: PickableBrickKind
  kinds: ReadonlyArray<AddableKind> | undefined
  onKindChange: ((kind: AddableKind) => void) | undefined
  resumeSource: string | undefined
}) {
  const [selection, setSelection] = React.useState<BrickSelection | null>(
    () => {
      const brick = initial?.(bricks) ?? bricks[0]
      return brick ? { kind: "catalog", brick } : null
    }
  )
  return (
    <BrickCatalogBrowser
      kind={kind}
      kinds={kinds}
      onKindChange={onKindChange}
      relayId=""
      bricks={bricks}
      canAddCustomBrick={canAddCustomBrick}
      customBricks={customBricks}
      selection={selection}
      initialSetup={
        selection?.kind === "catalog" && selection.brick.source === resumeSource
      }
      onSelectionChange={setSelection}
      disabled={disabled}
      className="h-full rounded-none border-0 bg-transparent"
      emptyMessage={
        bricks.length === 0 ? emptyMessage : "No bricks match these filters."
      }
      configuration={
        // Nothing is asked of a Brick that is still only a link.
        selection?.kind === "custom"
          ? undefined
          : children(selection?.kind === "catalog" ? selection.brick : null)
      }
    />
  )
}
