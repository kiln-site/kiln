// A mount being written, before it's saved.

export type DraftSource =
  | { type: "file"; content: string }
  | { type: "host"; path: string }
  // A volume this doesn't have an ID for yet is made when it's saved, so
  // cancelling leaves nothing behind.
  | { name: string; type: "volume"; volumeId: string | null }

export interface MountDraft {
  id: string
  readOnly: boolean
  service: string | null
  source: DraftSource
  target: string
}
