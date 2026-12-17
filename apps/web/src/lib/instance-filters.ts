import type { ResourceKind } from "@workspace/contracts"

export const instanceStatusFilters = ["running", "stopped", "problem"] as const
export type InstanceStatusFilter = (typeof instanceStatusFilters)[number]

export interface InstanceFilters {
  favorites?: boolean
  tag?: string
  group?: string
  kind?: ResourceKind
  relay?: string
  status?: InstanceStatusFilter
}
