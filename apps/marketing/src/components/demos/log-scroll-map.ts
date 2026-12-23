// Browsers can't lay out an element much past 16 million device pixels, which
// a million rows are well over. A longer log gets a scroller of this height,
// which stays under that limit zoomed in on a phone.
const tallestScroller = 5_000_000
// This close to either end the two match, so the ends are always reachable.
const matchedEnds = 250_000

export const scrollerHeight = (logHeight: number) =>
  Math.min(logHeight, tallestScroller)

/** Where the scroller sits for a distance from the end of the log. */
export function toScrolled(distance: number, logHeight: number): number {
  if (logHeight <= tallestScroller || distance <= matchedEnds) return distance
  const fromTop = logHeight - distance
  if (fromTop <= matchedEnds) return tallestScroller - fromTop
  return (
    matchedEnds +
    (distance - matchedEnds) *
      ((tallestScroller - 2 * matchedEnds) / (logHeight - 2 * matchedEnds))
  )
}

/** The distance from the end of the log for where the scroller sits. */
export function toDistance(scrolled: number, logHeight: number): number {
  if (logHeight <= tallestScroller || scrolled <= matchedEnds) return scrolled
  const fromTop = tallestScroller - scrolled
  if (fromTop <= matchedEnds) return logHeight - fromTop
  return (
    matchedEnds +
    (scrolled - matchedEnds) *
      ((logHeight - 2 * matchedEnds) / (tallestScroller - 2 * matchedEnds))
  )
}
