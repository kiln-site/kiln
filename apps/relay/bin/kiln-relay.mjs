#!/nodejs/bin/node

// Every Relay entry is a role of this one executable; see src/kiln-relay.ts.
await import("/app/dist/src/kiln-relay.mjs")
