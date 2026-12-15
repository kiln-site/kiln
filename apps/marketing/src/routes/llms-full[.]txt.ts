import { createFileRoute } from "@tanstack/react-router"
import { allGuides } from "~/lib/guides.server"
export const Route = createFileRoute("/llms-full.txt")({
  server: { handlers: { GET: () => allGuides() } },
})
