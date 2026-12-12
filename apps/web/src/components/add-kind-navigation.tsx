import { CatalogNavigation } from "./catalog-picker"

import { addableKindNames, type AddableKind } from "@/components/brick-kinds"
import { instanceKindIcons } from "@/components/instance-kind-icon"

/** The Add dialog's choice of kind, shown when there's more than one. */
export function AddKindNavigation({
  disabled,
  kind,
  kinds,
  onKindChange,
}: {
  disabled: boolean
  kind: AddableKind
  kinds: ReadonlyArray<AddableKind>
  onKindChange: ((kind: AddableKind) => void) | undefined
}) {
  if (kinds.length <= 1 || !onKindChange) return null
  return (
    <CatalogNavigation
      label="Kind"
      ariaLabel="Kind of instance"
      kind={kind}
      disabled={disabled}
      items={kinds.map((id) => {
        const { name, instanceKind } = addableKindNames[id]
        return { id, name, icon: instanceKindIcons[instanceKind] }
      })}
      onChange={onKindChange}
    />
  )
}
