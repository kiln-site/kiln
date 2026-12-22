import { HEALTH_CHECK_NO_CLIENT } from "@workspace/contracts"

/** What Docker keeps of a container's health check. */
export interface ContainerHealth {
  Status: string
  Log?: Array<{ ExitCode: number; Output?: string }> | null
}

/**
 * Why a health check failed, when its output says so in a way Kiln knows. A
 * probe may print credentials, its command or an entire response, so its
 * output itself is never passed on.
 */
export function probeDiagnostic(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null
  const output = raw.slice(0, 4_096)
  const status =
    /\b(?:HTTP(?:\/\d(?:\.\d)?)?|The requested URL returned error:)\s+([345]\d{2})\b/iu.exec(
      output
    )
  if (status) return `HTTP ${status[1]}`
  if (output.includes(HEALTH_CHECK_NO_CLIENT))
    return "it has no curl or wget to make an HTTP check with"
  if (/connection refused|ECONNREFUSED/iu.test(output))
    return "connection refused"
  if (/timed out|exceeded timeout|ETIMEDOUT/iu.test(output)) return "timed out"
  if (/failed to connect|couldn't connect/iu.test(output))
    return "connection failed"
  if (/could not resolve host|bad address|ENOTFOUND/iu.test(output))
    return "host lookup failed"
  if (
    /command not found|executable file not found|(?:curl|wget): not found/iu.test(
      output
    )
  )
    return "command not found"
  return null
}
