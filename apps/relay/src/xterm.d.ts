// The xterm packages' ES module builds, which the Relay imports so bundlers
// and compilers see them: their packages name only the UMD bundles.
declare module "@xterm/headless/lib-headless/xterm-headless.mjs" {
  export { Terminal } from "@xterm/headless"
}

// Typed here: the addon's own typings import the browser @xterm/xterm,
// which would bring DOM types into the Relay.
declare module "@xterm/addon-serialize/lib/addon-serialize.mjs" {
  import type { ITerminalAddon, Terminal } from "@xterm/headless"

  export class SerializeAddon implements ITerminalAddon {
    activate(terminal: Terminal): void
    dispose(): void
    serialize(options?: { scrollback?: number }): string
  }
}
