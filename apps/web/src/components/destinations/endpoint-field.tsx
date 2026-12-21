import * as React from "react"
import { Cloud } from "lucide-react"
import { backupStorageProviderName } from "@workspace/contracts/backup-failures"
import {
  InstancePickerContent,
  type InstancePickerItem,
} from "@/components/instance-picker"
import {
  InstancePickerField,
  PickerCard,
  PickerPlaceholder,
  pickerCreateItem,
} from "@/components/instance-picker-field"
import type { EndpointPickerIdentity } from "@/lib/instance-picker-filters"
import { parseStorageEndpoint } from "@/lib/s3-endpoint"
import type { BackupStorage } from "./model"

export type Endpoint = Pick<BackupStorage, "endpoint" | "region"> & {
  forcePathStyle?: boolean
}

type Choice = InstancePickerItem<EndpointPickerIdentity> & { address: Endpoint }

function savedChoice({
  id,
  name,
  endpoint,
  region,
  forcePathStyle,
}: BackupStorage): Choice {
  return {
    key: id,
    identity: { kind: "endpoint", id },
    name,
    meta: endpoint,
    searchText: region,
    card: (
      <PickerCard
        name={name}
        meta={endpoint}
        icon={<Cloud className="size-4" />}
      />
    ),
    address: { endpoint, region, forcePathStyle },
  }
}

export function EndpointField({
  backups,
  value,
  disabled,
  onChange,
}: {
  backups: readonly BackupStorage[]
  value: string
  disabled: boolean
  onChange: (address: Endpoint) => void
}) {
  const items = React.useMemo(() => backups.map(savedChoice), [backups])
  const fromText = (text: string) => {
    const address = parseStorageEndpoint(text)
    if (!address) return null
    return (
      items.find((item) => item.address.endpoint === address.endpoint) ?? {
        ...pickerCreateItem({
          identity: { kind: "endpoint", id: "new" } as const,
          name: address.endpoint,
          meta: address.region || "New endpoint",
        }),
        address,
      }
    )
  }
  return (
    <>
      <input type="hidden" name="endpoint" value={value} />
      <InstancePickerField
        label="Endpoint"
        title="Choose an endpoint"
        disabled={disabled}
        labelClassName="mb-1.5 block text-xs font-medium"
        value={
          value ? (
            <PickerCard
              name={value}
              meta={backupStorageProviderName(value) ?? "S3 compatible"}
              metaClassName="font-sans"
              icon={<Cloud className="size-4" />}
            />
          ) : (
            <PickerPlaceholder
              name="Choose an endpoint"
              meta="Search or paste a URL"
              icon={<Cloud className="size-4" />}
            />
          )
        }
      >
        {(close) => {
          function choose(item: Choice) {
            onChange(item.address)
            close()
          }
          return (
            <InstancePickerContent<Choice>
              ariaLabel="Endpoints"
              items={items}
              favoritesFilter={false}
              filterBar={false}
              searchPlaceholder="Search or paste an endpoint"
              emptyMessage="Enter an HTTPS endpoint without a bucket or path."
              selectedKeys={
                new Set(
                  items
                    .filter((i) => i.address.endpoint === value)
                    .map((i) => i.key)
                )
              }
              searchItem={(text) => {
                const item = fromText(text)
                return item &&
                  (item.key === "new" ||
                    !item.address.endpoint
                      .toLowerCase()
                      .includes(text.toLowerCase()))
                  ? item
                  : null
              }}
              onSelect={choose}
              onSearchPaste={(event) => {
                const item = fromText(event.clipboardData.getData("text"))
                if (!item) return
                event.preventDefault()
                choose(item)
              }}
            />
          )
        }}
      </InstancePickerField>
    </>
  )
}
