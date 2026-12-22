/** How long something lasted, to the nearest two units: "45s", "3h 5m". */
export function formatElapsed(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1_000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return units(hours, "h", minutes % 60, "m")
  return units(Math.floor(hours / 24), "d", hours % 24, "h")
}

const units = (large: number, name: string, small: number, unit: string) =>
  small ? `${large}${name} ${small}${unit}` : `${large}${name}`
