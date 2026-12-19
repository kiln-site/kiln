import * as React from "react"
import { Plus } from "lucide-react"
import { Button } from "@workspace/ui/components/button"
import {
  AddInstanceDialogHost,
  createAddInstanceDialogStore,
} from "@/components/add-instance-dialog"
import { useCreatableKinds } from "@/components/use-creatable-kinds"

export default function AddFirstInstance() {
  const [store] = React.useState(() =>
    createAddInstanceDialogStore("game-server")
  )
  const kind = useCreatableKinds()[0]
  if (!kind) return null
  return (
    <>
      <Button variant="outline" onClick={() => store.openOn(kind)}>
        <Plus />
        Add an instance
      </Button>
      <AddInstanceDialogHost store={store} />
    </>
  )
}
