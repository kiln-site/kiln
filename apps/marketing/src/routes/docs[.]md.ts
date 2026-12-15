import { createFileRoute } from "@tanstack/react-router"
import { markdownResponse } from "~/lib/guides.server"
export const Route = createFileRoute("/docs.md")({
  server: { handlers: { GET: () => markdownResponse("/") } },
})
