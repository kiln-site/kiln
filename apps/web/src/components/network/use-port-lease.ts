import * as React from "react"
import { Effect } from "effect"
import type {
  RelayInstancePortLease,
  RelayInstancePortProtocol,
} from "@workspace/contracts"

import { forkPromise } from "@/effect/promise"
import { releaseInstancePort, reserveInstancePort } from "@/server/relay"

/**
 * A game server's public port, held for the Add Route dialog while it's
 * open: the Relay picks one, keeps it reserved, and swaps it for another the
 * person types. Closing the dialog gives it back.
 */
export function usePortLease({
  enabled,
  initialPort,
  instanceId,
  protocol,
  relayId,
}: {
  enabled: boolean
  initialPort?: number
  instanceId: string
  protocol: RelayInstancePortProtocol
  relayId: string
}) {
  const [error, setError] = React.useState<string | null>(null)
  const [lease, setLease] = React.useState<RelayInstancePortLease | null>(null)
  const [pending, setPending] = React.useState(enabled)
  const [portValue, setPortValueState] = React.useState("")
  const [sealed, setSealed] = React.useState(false)
  const generation = React.useRef(0)
  const leasePromiseRef = React.useRef<Promise<RelayInstancePortLease> | null>(
    null
  )
  const leaseRef = React.useRef<RelayInstancePortLease | null>(null)
  const portDirty = React.useRef(false)
  const portValueRef = React.useRef("")
  const sealedRef = React.useRef(false)
  const initialReservationProtocol =
    initialPort === undefined ? protocol : undefined

  React.useEffect(() => {
    const currentGeneration = generation.current + 1
    generation.current = currentGeneration
    if (!enabled) {
      leasePromiseRef.current = null
      leaseRef.current = null
      setError(null)
      setLease(null)
      setPending(false)
      setPortValueState("")
      portValueRef.current = ""
      sealedRef.current = false
      setSealed(false)
      return
    }

    setError(null)
    setLease(null)
    setPending(initialPort === undefined)
    setPortValueState(initialPort === undefined ? "" : String(initialPort))
    portDirty.current = false
    portValueRef.current = initialPort === undefined ? "" : String(initialPort)
    sealedRef.current = false
    setSealed(false)
    if (initialPort !== undefined) {
      return () => {
        generation.current += 1
        leasePromiseRef.current = null
        const currentLease = leaseRef.current
        leaseRef.current = null
        portValueRef.current = ""
        if (currentLease) {
          forkPromise(() =>
            releaseInstancePort({
              data: { instanceId, leaseId: currentLease.id, relayId },
            })
          )
        }
      }
    }
    if (initialReservationProtocol === undefined) return
    const leasePromise = reserveInstancePort({
      data: { instanceId, protocol: initialReservationProtocol, relayId },
    })
    leasePromiseRef.current = leasePromise
    Effect.runFork(
      Effect.tryPromise({
        try: () => leasePromise,
        catch: (cause) => cause,
      }).pipe(
        Effect.tap((nextLease) =>
          Effect.sync(() => {
            if (generation.current !== currentGeneration) {
              forkPromise(() =>
                releaseInstancePort({
                  data: { instanceId, leaseId: nextLease.id, relayId },
                })
              )
              return
            }
            leaseRef.current = nextLease
            setLease(nextLease)
            portValueRef.current = String(nextLease.externalPort)
            setPortValueState(portValueRef.current)
          })
        ),
        Effect.catch((cause) =>
          Effect.sync(() => {
            if (generation.current === currentGeneration) {
              setError(errorMessage(cause))
            }
          })
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (generation.current === currentGeneration) {
              leasePromiseRef.current = null
              setPending(false)
            }
          })
        )
      )
    )

    return () => {
      generation.current += 1
      leasePromiseRef.current = null
      const currentLease = leaseRef.current
      leaseRef.current = null
      portValueRef.current = ""
      if (currentLease) {
        forkPromise(() =>
          releaseInstancePort({
            data: { instanceId, leaseId: currentLease.id, relayId },
          })
        )
      }
    }
  }, [enabled, initialPort, initialReservationProtocol, instanceId, relayId])

  React.useEffect(() => {
    if (!enabled || !lease || sealed) return
    let cancelled = false
    let timer = window.setTimeout(renew, 30_000)

    async function renew() {
      const currentLease = leaseRef.current
      if (!currentLease || currentLease.id !== lease?.id || sealedRef.current) {
        return
      }
      await Effect.runPromise(
        Effect.tryPromise({
          try: () =>
            reserveInstancePort({
              data: {
                instanceId,
                leaseId: currentLease.id,
                protocol,
                relayId,
              },
            }),
          catch: (cause) => cause,
        }).pipe(
          Effect.tap((nextLease) =>
            Effect.sync(() => {
              if (sealedRef.current) {
                if (nextLease.id !== currentLease.id) {
                  forkPromise(() =>
                    releaseInstancePort({
                      data: { instanceId, leaseId: nextLease.id, relayId },
                    })
                  )
                }
                return
              }
              if (cancelled || leaseRef.current?.id !== currentLease.id) {
                // A renewal that outlived its effect, as one in flight
                // when a save sealed the reservation. One the dialog still
                // holds, kept after that save was refused, stays held:
                // only a reservation nothing holds any more is given back.
                if (leaseRef.current?.id !== nextLease.id) {
                  forkPromise(() =>
                    releaseInstancePort({
                      data: { instanceId, leaseId: nextLease.id, relayId },
                    })
                  )
                }
                return
              }
              leaseRef.current = nextLease
              setLease(nextLease)
              if (!portDirty.current) {
                portValueRef.current = String(nextLease.externalPort)
                setPortValueState(portValueRef.current)
              }
              setError(null)
            })
          ),
          Effect.catch((cause) =>
            Effect.sync(() => {
              if (!cancelled && !sealedRef.current) {
                setError(errorMessage(cause))
                timer = window.setTimeout(renew, 10_000)
              }
            })
          )
        )
      )
    }

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [enabled, instanceId, lease, protocol, relayId, sealed])

  const setPortValue = React.useCallback((value: string) => {
    portDirty.current = true
    portValueRef.current = value
    setPortValueState(value)
  }, [])

  const commit = React.useCallback(async () => {
    let currentLease = leaseRef.current
    const currentGeneration = generation.current
    if (!currentLease && leasePromiseRef.current) {
      await leasePromiseRef.current
      if (generation.current !== currentGeneration) {
        throw new Error("Port reservation dialog was closed")
      }
      currentLease = leaseRef.current
    }
    if (!currentLease && initialPort === undefined) {
      throw new Error("Public port is still being reserved")
    }
    const externalPort = Number(portValueRef.current)
    if (
      !Number.isInteger(externalPort) ||
      externalPort < 1 ||
      externalPort > 65_535
    ) {
      throw new Error("Public port must be between 1 and 65535")
    }
    if (
      (currentLease && externalPort === currentLease.externalPort) ||
      (!currentLease && externalPort === initialPort)
    ) {
      portDirty.current = false
      return currentLease
    }

    setPending(true)
    setError(null)
    return Effect.runPromise(
      Effect.tryPromise({
        try: async () => {
          const nextLease = await reserveInstancePort({
            data: {
              instanceId,
              protocol,
              relayId,
              externalPort,
              ...(currentLease ? { leaseId: currentLease.id } : {}),
            },
          })
          if (generation.current !== currentGeneration) {
            forkPromise(() =>
              releaseInstancePort({
                data: { instanceId, leaseId: nextLease.id, relayId },
              })
            )
            throw new Error("Port reservation dialog was closed")
          }
          leaseRef.current = nextLease
          portDirty.current = false
          setLease(nextLease)
          portValueRef.current = String(nextLease.externalPort)
          setPortValueState(portValueRef.current)
          return nextLease
        },
        catch: (cause) => cause,
      }).pipe(
        Effect.tapError((cause) =>
          Effect.sync(() => {
            if (generation.current === currentGeneration) {
              setError(errorMessage(cause))
            }
          })
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (generation.current === currentGeneration) {
              setPending(false)
            }
          })
        )
      )
    )
  }, [initialPort, instanceId, protocol, relayId])

  const commitForSubmit = React.useCallback(async () => {
    const currentGeneration = generation.current
    sealedRef.current = true
    setSealed(true)
    return Effect.runPromise(
      Effect.tryPromise({ try: commit, catch: (cause) => cause }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            if (generation.current === currentGeneration) {
              sealedRef.current = false
              setSealed(false)
            }
          })
        )
      )
    )
  }, [commit])

  // A save that failed leaves the dialog open with its reservation, which
  // is renewed again until it's saved or the dialog closes.
  const resume = React.useCallback(() => {
    sealedRef.current = false
    setSealed(false)
  }, [])

  return {
    commit,
    commitForSubmit,
    error,
    lease,
    pending,
    portValue,
    resume,
    setPortValue,
  }
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : "The network change failed."
}
