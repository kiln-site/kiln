import { createFileRoute } from "@tanstack/react-router"
import { guideIndex } from "~/lib/guides.server"
export const Route = createFileRoute("/docs/llms.txt")({
  server: { handlers: { GET: () => guideIndex() } },
})
