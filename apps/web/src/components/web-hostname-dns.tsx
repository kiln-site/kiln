import type { ResourceType } from "@workspace/contracts"
import * as React from "react"

import { Button } from "@workspace/ui/components/button"
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@workspace/ui/components/tooltip"

export interface WebHostnameResourceRef {
  relayId: string
  resourceId: string
  resourceType: ResourceType
}

/** Offers to hand a hostname's existing record to Kiln, in a row's actions. */
export const AdoptRecordButton = React.memo(function AdoptRecordButton({
  compact = false,
  disabled,
  hostname,
  onClick,
}: {
  /** Just "Manage", where the row has no room for more. */
  compact?: boolean
  disabled?: boolean
  hostname: string
  onClick: () => void
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          aria-label={`Allow Kiln to manage the record for ${hostname}`}
          disabled={disabled}
          size="xs"
          type="button"
          variant="outline"
          onClick={onClick}
        >
          {compact ? (
            "Manage"
          ) : (
            <>
              <span className="sm:hidden">Manage</span>
              <span className="max-sm:hidden">Allow Kiln to manage</span>
            </>
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        Allow Kiln to manage this record
      </TooltipContent>
    </Tooltip>
  )
})
