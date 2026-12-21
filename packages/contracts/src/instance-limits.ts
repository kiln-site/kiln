export const MAXIMUM_INSTANCE_NAME_LENGTH = 32
/** How long a game server's port's name is, trimmed, as its Relay keeps it. */
export const MAXIMUM_PORT_NAME_LENGTH = 32
export const MINIMUM_INSTANCE_DISK_LIMIT_BYTES = Math.round(0.1 * 1024 ** 3)

export const BRICK_INSTANCE_NAME_SUFFIX = " Server"
export const RECOMMENDED_MAXIMUM_BRICK_ID_LENGTH =
  MAXIMUM_INSTANCE_NAME_LENGTH - BRICK_INSTANCE_NAME_SUFFIX.length

export function brickIdExceedsRecommendedLength(id: string): boolean {
  return id.length > RECOMMENDED_MAXIMUM_BRICK_ID_LENGTH
}
