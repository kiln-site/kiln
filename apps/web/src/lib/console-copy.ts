import type { RelayBrowserResourceKind } from "@workspace/contracts"

// What the UI calls a resource's console output. Servers have a console;
// other kinds of resource only show their logs.
export interface ConsoleCopy {
  // The search field's placeholder and label.
  readonly search: string
  // The stream, lowercase, as in "the console stream".
  readonly stream: string
}

export const consoleCopy: Record<RelayBrowserResourceKind, ConsoleCopy> = {
  app: { search: "Search logs", stream: "log stream" },
  database: { search: "Search logs", stream: "log stream" },
  instance: {
    search: "Search console",
    stream: "console stream",
  },
  platform: { search: "Search logs", stream: "log stream" },
  tunnel: { search: "Search logs", stream: "log stream" },
  relay: { search: "Search logs", stream: "log stream" },
}
