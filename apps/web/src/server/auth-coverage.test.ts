import { resolve } from "node:path"

import {
  CliApi,
  CliAuthentication,
  CliChanges,
  CliRequests,
} from "@workspace/contracts"
import ts from "typescript"
import { describe, expect, it } from "vite-plus/test"

// Every server function is reachable by anyone who can send an HTTP request,
// so each handler must reach one of the session checks in `server/auth.ts`
// (directly or through the helpers it calls). Endpoints that are public on
// purpose are listed here with the reason.
const publicServerFunctions: Record<string, string> = {
  "auth.ts:getAuthState": "Tells signed-out visitors whether setup is done",
  "auth.ts:createInitialAdministrator":
    "First-run setup; refuses once an administrator exists",
  "auth.ts:replacePendingAccountEmail":
    "Checks the account password before changing an unverified email",
  "auth.ts:enableDevelopmentBypass": "Refuses unless the dev bypass is enabled",
  "auth.ts:disableDevelopmentBypass": "Only clears the dev bypass cookie",
  "runtime-config.ts:getPublicRuntimeConfig":
    "Returns the public Git repository",
  "users.ts:requestAccountClaim": "Signed-out account claim, rate limited",
  "users.ts:prepareAccountSignup": "Signed-out sign-up check, rate limited",
  "users.ts:getAccountClaimPreview": "Authorized by the emailed claim token",
  "users.ts:claimAccount": "Authorized by the emailed claim token",
  "users.ts:claimInvitedAccount":
    "Authorized by the invitation link's token or emailed key, rate limited",
  "browser-accounts.ts:getBrowserAccounts":
    "Lists only accounts this browser holds signed session cookies for",
  "browser-accounts.ts:switchBrowserAccountSession":
    "Authorized by this browser's signed cookie for the chosen session",
  "browser-accounts.ts:getActiveBrowserAccountId":
    "Returns only the id of the account this browser's cookie belongs to",
  "browser-accounts.ts:resumeBrowserAccountSession":
    "Activates a session this browser already holds a signed cookie for",
  "backup-downloads.ts:getBackupDownloadShare":
    "Authorized by the unguessable share link",
}

// Mutating CLI API calls that read-only CLI links may still make.
const readOnlyCliCalls: Record<string, string> = {
  getCliBackupDownloadEffect: "Prepares a download link; reads only",
  revokeCliCredentialEffect: "Signs this CLI out",
}

// CLI API endpoints (`group.endpoint`) that change something yet stay open
// to read-only credentials.
const readOnlyCliEndpoints: Record<string, string> = {
  "account.revoke": "Signs this CLI out: it takes away only its own access",
  "backups.download":
    "Signs a short-lived link to a backup the caller may download",
}

// CLI API endpoints that change something without running an operation.
const cliEndpointsNotOperations: Record<string, string> = {
  "servers.console":
    "Console input, which the Relay orders in the game server's lifecycle lane",
}

// Deleting a game server, database, App, or volume asks its name and the
// account password, from the browser and the CLI alike: each of these must
// reach the one check that does.
const confirmedDeletions = [
  // A game server, an App or a database.
  "instances.ts:deleteInstance",
  "instance-groups.ts:deleteInstanceGroup",
  "relay-volumes.ts:deleteRelayVolume",
  "resource-deletions.ts:retryResourceDeletion",
  // A move that deletes the old server it leaves.
  "resource-migrations.ts:startResourceMigration",
]
const confirmedCliDeletions = ["deleteCliServerEffect"]

// Reads that stay POST, for an input too large or too secret for a URL,
// where it would land in proxy logs and request-line limits.
const readsOverPost: Record<string, string> = {
  "access.ts:getInvitationPreview":
    "Its token or key can set up the invited account, kept out of URLs",
  "bricks.ts:loadBrickRecipe": "Its source URL may be signed, kept out of URLs",
  "databases.ts:getManagedDatabaseRows":
    "Its filters carry row values, kept out of URLs",
  "domains.ts:discoverCloudflareDomains": "Carries the pasted API token",
  "icons.ts:fetchIconSource": "Its image URL may be signed, kept out of URLs",
  "icons.ts:readIconSourceFile":
    "A file path of up to 1,024 characters, too long for a URL",
  "icons.ts:readPictureSourceFile":
    "A file path of up to 1,024 characters, too long for a URL",
  "instance-inventory.ts:getInstanceInventory":
    "Up to 128 resources, too many for a URL",
  "kiln-database.ts:getKilnDatabaseRows":
    "Its filters carry row values, kept out of URLs",
  "relay-transfers.ts:preflightRelayTransfer":
    "Up to 5,000 paths, too many for a URL",
  "relay.ts:completeRelayConsoleCommand":
    "Carries what the person is typing, kept out of URLs",
  "relay.ts:getRelayDatabaseRows":
    "Its filters carry row values, kept out of URLs",
  "relay.ts:getRelayDirectorySizes": "Up to 128 paths, too many for a URL",
  "relays.ts:checkRelay":
    "Probes the Relay, recording only what it saw, as its connection does",
  "relays.ts:previewRelayPairing": "Carries the pairing link's secret",
  "tunnels.ts:previewTailscaleIntegration": "Carries the OAuth client secret",
}

// Server functions that change nothing an operation orders: sessions,
// keystrokes, and signing what the browser takes to a Relay.
const notOperations: Record<string, string> = {
  "browser-accounts.ts:rememberActiveBrowserAccountSession":
    "Sets this browser's account cookie",
  "github-sync.ts:startGitHubConnection":
    "Signs the state for GitHub's redirect; changes nothing",
  "relay-capability.ts:issueBrowserCapabilities":
    "Signs short-lived capabilities; changes nothing",
  "relay-capability.ts:issueFileCapability":
    "Signs a short-lived capability; changes nothing",
  "relay-capability.ts:issueFilePreviewCapability":
    "Signs a preview link that only reads one file; changes nothing",
  "relay-desktop.ts:openRelayDesktop":
    "Opens this person's desktop session, coordinated by the Relay's own registry",
  "relay-desktop.ts:closeRelayDesktop": "Ends this person's desktop session",
  "relay.ts:sendRelayConsoleCommand":
    "Console input, which the Relay orders in the game server's lifecycle lane",
  "terminals.ts:claimTerminal": "Takes over this person's terminal session",
  "terminals.ts:restartTerminal": "Restarts this person's terminal session",
  "terminals.ts:writeTerminal": "Keystrokes, streamed to the Relay",
}

// The session checks every handler must reach.
const sessionChecks = new Set([
  "getCurrentUser",
  "requireAuthenticatedUser",
  "requireAuthenticatedIdentity",
  "requireVerifiedUser",
  "requireEligibleResourceUser",
  "requireEligibleResourceIdentity",
])

const webRoot = resolve(import.meta.dirname, "../..")
const authFile = resolve(webRoot, "src/server/auth.ts")
const cliAccessFile = resolve(webRoot, "src/effect/cli-access.ts")
const operationFile = resolve(webRoot, "src/operations/operation.ts")
const durableOperationFile = resolve(webRoot, "src/operations/durable.ts")
const cliRouteFile = resolve(webRoot, "src/routes/api.cli.v1.$.ts")
const cliApiHandlersFile = resolve(
  webRoot,
  "src/server/cli-api/handlers.server.ts"
)
const deleteConfirmationFile = resolve(
  webRoot,
  "src/lib/delete-confirmation.server.ts"
)

describe("API authentication", () => {
  const { program, checker } = loadProgram()

  it("authenticates every server function", { timeout: 60_000 }, () => {
    const reaches = reachabilityChecker(checker, isSessionCheck)
    const handlers = serverFunctionHandlers(program)
    expect(handlers.length).toBeGreaterThan(100)

    const unauthenticated = handlers
      .filter(
        ({ id, handler }) => !(id in publicServerFunctions) && !reaches(handler)
      )
      .map(({ id }) => id)
    expect(unauthenticated).toEqual([])

    const stale = Object.keys(publicServerFunctions).filter(
      (id) => !handlers.some((handler) => handler.id === id)
    )
    expect(stale).toEqual([])
  })

  // Every change runs as an operation (docs/hearth-operations.md), so it
  // takes its lanes, and is traced and audited, like every other.
  it("runs every change as an operation", { timeout: 60_000 }, () => {
    const reaches = reachabilityChecker(checker, isOperationRun)
    const handlers = serverFunctionHandlers(program).filter(
      (handler) => handler.mutating && !(handler.id in publicServerFunctions)
    )
    const runs = new Set(
      handlers.filter(({ handler }) => reaches(handler)).map(({ id }) => id)
    )
    expect(
      handlers
        .filter(
          ({ id }) =>
            !runs.has(id) && !(id in readsOverPost) && !(id in notOperations)
        )
        .map(({ id }) => id)
    ).toEqual([])
    // An exception that moved, went, or stopped being POST comes off its list.
    expect(
      [...Object.keys(readsOverPost), ...Object.keys(notOperations)].filter(
        (id) => runs.has(id) || !handlers.some((handler) => handler.id === id)
      )
    ).toEqual([])
  })

  // Read-only CLI links must not change anything, so every Effect the CLI
  // API runs for POST, PUT, PATCH, or DELETE must reach `requireCliWrite`.
  it("refuses read-only CLI links on mutating endpoints", () => {
    const reaches = reachabilityChecker(checker, isCliWriteCheck)
    const calls = mutatingCliCalls(program, checker)
    expect(calls.length).toBeGreaterThan(5)

    const unchecked = calls
      .filter(
        ({ name, declaration }) =>
          !(name in readOnlyCliCalls) && !reaches(declaration)
      )
      .map(({ name }) => name)
    expect(unchecked).toEqual([])
  })

  // The CLI API is defined once (docs/cli-api.md), so what each endpoint
  // requires is read from its definition rather than trusted to its handler.
  it("authenticates every CLI API endpoint", () => {
    const endpoints = cliApiEndpoints()
    expect(endpoints.length).toBeGreaterThan(10)
    expect(
      endpoints
        .filter(
          ({ endpoint }) =>
            !endpoint.middlewares.has(CliAuthentication) ||
            !endpoint.middlewares.has(CliRequests)
        )
        .map(({ id }) => id)
    ).toEqual([])
  })

  it("refuses read-only credentials on every CLI API change", () => {
    const changing = cliApiEndpoints().filter(({ changes }) => changes)
    expect(
      changing
        .filter(
          ({ endpoint, id }) =>
            !endpoint.middlewares.has(CliChanges) &&
            !(id in readOnlyCliEndpoints)
        )
        .map(({ id }) => id)
    ).toEqual([])
    // A GET is a read: one marked as changing something isn't one.
    expect(
      cliApiEndpoints()
        .filter(
          ({ changes, endpoint }) =>
            !changes && endpoint.middlewares.has(CliChanges)
        )
        .map(({ id }) => id)
    ).toEqual([])
    expect(
      Object.keys(readOnlyCliEndpoints).filter(
        (id) => !changing.some((endpoint) => endpoint.id === id)
      )
    ).toEqual([])
  })

  it("runs every CLI API change as an operation", { timeout: 60_000 }, () => {
    const reaches = reachabilityChecker(checker, isCliOperationRun)
    const handlers = cliApiHandlers(program)
    const endpoints = cliApiEndpoints()
    // Every endpoint's handler is found, so none escapes the check below.
    expect(
      endpoints.filter(({ id }) => !handlers.has(id)).map(({ id }) => id)
    ).toEqual([])
    const changing = endpoints.filter(({ changes }) => changes)
    expect(
      changing
        .filter(
          ({ id }) =>
            !(id in cliEndpointsNotOperations) && !reaches(handlers.get(id)!)
        )
        .map(({ id }) => id)
    ).toEqual([])
    expect(
      Object.keys(cliEndpointsNotOperations).filter(
        (id) => !changing.some((endpoint) => endpoint.id === id)
      )
    ).toEqual([])
  })

  it(
    "asks the same confirmation before every deletion",
    { timeout: 60_000 },
    () => {
      const reaches = reachabilityChecker(checker, isDeleteConfirmation)
      const handlers = serverFunctionHandlers(program)
      const unconfirmed = confirmedDeletions.filter((id) => {
        const handler = handlers.find((candidate) => candidate.id === id)
        return !handler || !reaches(handler.handler)
      })
      expect(unconfirmed).toEqual([])

      const cliCalls = mutatingCliCalls(program, checker)
      const unconfirmedCli = confirmedCliDeletions.filter((name) => {
        const call = cliCalls.find((candidate) => candidate.name === name)
        return !call || !reaches(call.declaration)
      })
      expect(unconfirmedCli).toEqual([])
    }
  )
})

function loadProgram() {
  const configPath = resolve(webRoot, "tsconfig.json")
  const config = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(
          ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")
        )
      },
    }
  )
  if (!config) throw new Error("Could not read apps/web/tsconfig.json")
  const program = ts.createProgram({
    rootNames: config.fileNames.filter(
      (file) => file.includes("/src/") && !/\.test\.tsx?$/.test(file)
    ),
    options: config.options,
  })
  return { program, checker: program.getTypeChecker() }
}

interface ServerFunctionHandler {
  readonly id: string
  readonly handler: ts.Node
  readonly mutating: boolean
}

function serverFunctionHandlers(program: ts.Program) {
  const handlers: Array<ServerFunctionHandler> = []
  for (const file of program.getSourceFiles()) {
    if (
      file.isDeclarationFile ||
      !file.fileName.startsWith(resolve(webRoot, "src"))
    ) {
      continue
    }
    const visit = (node: ts.Node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        createsServerFunction(node.initializer)
      ) {
        const handler = handlerArgument(node.initializer)
        if (!handler) throw new Error(`${node.name.text} has no handler`)
        handlers.push({
          id: `${file.fileName.split("/").at(-1)}:${node.name.text}`,
          handler,
          mutating: postsServerFunction(node.initializer),
        })
      }
      ts.forEachChild(node, visit)
    }
    visit(file)
  }
  return handlers
}

// `createServerFn({ method: "POST" })`, however it continues.
function postsServerFunction(node: ts.Expression): boolean {
  if (ts.isCallExpression(node)) {
    if (ts.isIdentifier(node.expression)) {
      const [options] = node.arguments
      return (
        node.expression.text === "createServerFn" &&
        options !== undefined &&
        ts.isObjectLiteralExpression(options) &&
        options.properties.some(
          (property) =>
            ts.isPropertyAssignment(property) &&
            ts.isIdentifier(property.name) &&
            property.name.text === "method" &&
            ts.isStringLiteral(property.initializer) &&
            property.initializer.text === "POST"
        )
      )
    }
    return postsServerFunction(node.expression)
  }
  return ts.isPropertyAccessExpression(node)
    ? postsServerFunction(node.expression)
    : false
}

function createsServerFunction(node: ts.Expression): boolean {
  if (ts.isCallExpression(node)) {
    if (ts.isIdentifier(node.expression)) {
      return node.expression.text === "createServerFn"
    }
    return createsServerFunction(node.expression)
  }
  if (ts.isPropertyAccessExpression(node)) {
    return createsServerFunction(node.expression)
  }
  return false
}

// `createServerFn(...).validator(...).handler(fn)` → fn
function handlerArgument(node: ts.Expression): ts.Node | undefined {
  if (!ts.isCallExpression(node)) return undefined
  const callee = node.expression
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === "handler") {
    return node.arguments[0]
  }
  return ts.isPropertyAccessExpression(callee)
    ? handlerArgument(callee.expression)
    : undefined
}

// Effects from other modules called by the CLI route's mutating handlers.
function mutatingCliCalls(program: ts.Program, checker: ts.TypeChecker) {
  const route = program.getSourceFile(cliRouteFile)
  if (!route) throw new Error("Missing the CLI API route")
  const calls = new Map<string, ts.Node>()
  const visitHandler = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      let symbol = checker.getSymbolAtLocation(node.expression)
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) {
        symbol = checker.getAliasedSymbol(symbol)
      }
      const declaration = symbol?.declarations?.[0]
      if (
        declaration &&
        node.expression.text.endsWith("Effect") &&
        declaration.getSourceFile() !== route &&
        isSourceDeclaration(declaration)
      ) {
        calls.set(node.expression.text, declaration)
      }
    }
    ts.forEachChild(node, visitHandler)
  }
  const visit = (node: ts.Node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      ["POST", "PUT", "PATCH", "DELETE"].includes(node.name.text)
    ) {
      visitHandler(node.initializer)
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(route)
  return [...calls].map(([name, declaration]) => ({ name, declaration }))
}

// Every endpoint of the CLI API, and whether its method changes something.
function cliApiEndpoints() {
  return Object.values(CliApi.groups).flatMap((group) =>
    Object.values(group.endpoints).map((endpoint) => ({
      id: `${group.identifier}.${endpoint.identifier}`,
      endpoint,
      changes: !["GET", "HEAD", "OPTIONS"].includes(endpoint.method),
    }))
  )
}

// Each CLI API endpoint's handler, by `group.endpoint`: the function given
// to `handlers.handle("endpoint", ...)` inside
// `HttpApiBuilder.group(CliApi, "group", ...)`.
function cliApiHandlers(program: ts.Program) {
  const file = program.getSourceFile(cliApiHandlersFile)
  if (!file) throw new Error("Missing the CLI API handlers")
  const handlers = new Map<string, ts.Node>()
  const visitGroup = (group: string, node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "handle"
    ) {
      const [name, handler] = node.arguments
      if (name && ts.isStringLiteral(name) && handler) {
        handlers.set(`${group}.${name.text}`, handler)
      }
    }
    ts.forEachChild(node, (child) => visitGroup(group, child))
  }
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "HttpApiBuilder" &&
      node.expression.name.text === "group"
    ) {
      const [, group, build] = node.arguments
      if (group && ts.isStringLiteral(group) && build) {
        visitGroup(group.text, build)
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return handlers
}

// Whether code reaches a target declaration through the functions it
// references, following imports (including `await import(...)`
// destructuring) across the app's source.
function reachabilityChecker(
  checker: ts.TypeChecker,
  isTarget: (declaration: ts.Node) => boolean
) {
  const memo = new Map<ts.Node, boolean>()

  const reaches = (root: ts.Node): boolean => {
    const cached = memo.get(root)
    if (cached !== undefined) return cached
    memo.set(root, false)
    let found = false
    const visit = (node: ts.Node) => {
      if (found) return
      if (ts.isIdentifier(node)) {
        for (const declaration of declarationsOf(node)) {
          if (isTarget(declaration) || reaches(declaration)) {
            found = true
            return
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(root)
    memo.set(root, found)
    return found
  }

  const declarationsOf = (identifier: ts.Identifier): Array<ts.Node> => {
    // Only follow references. A guard that is destructured or imported but
    // never used must not count as reaching it.
    if (isDeclarationName(identifier)) return []
    let symbol = checker.getSymbolAtLocation(identifier)
    if (!symbol) return []
    if (symbol.flags & ts.SymbolFlags.Alias)
      symbol = checker.getAliasedSymbol(symbol)
    return (symbol.declarations ?? []).flatMap((declaration) => {
      if (ts.isBindingElement(declaration)) {
        return dynamicImportExport(declaration)
      }
      return isSourceDeclaration(declaration) ? [declaration] : []
    })
  }

  // `const { name } = await import("@/x")`, or one entry of
  // `const [{ name }] = await Promise.all([import("@/x")])` → the export.
  const dynamicImportExport = (element: ts.BindingElement): Array<ts.Node> => {
    const importCall = dynamicImportFor(element.parent)
    if (!importCall) return []
    const moduleSymbol = checker.getSymbolAtLocation(importCall.arguments[0])
    if (!moduleSymbol) return []
    const exportName = (element.propertyName ?? element.name) as ts.Identifier
    let exported = checker
      .getExportsOfModule(moduleSymbol)
      .find((symbol) => symbol.name === exportName.text)
    if (!exported) return []
    if (exported.flags & ts.SymbolFlags.Alias) {
      exported = checker.getAliasedSymbol(exported)
    }
    return (exported.declarations ?? []).filter(isSourceDeclaration)
  }

  return reaches
}

function dynamicImportFor(
  pattern: ts.BindingPattern
): ts.CallExpression | undefined {
  const owner = pattern.parent
  if (ts.isVariableDeclaration(owner) && owner.initializer) {
    const value = awaited(owner.initializer)
    return isDynamicImport(value) ? value : undefined
  }
  if (ts.isBindingElement(owner) && ts.isArrayBindingPattern(owner.parent)) {
    const declaration = owner.parent.parent
    if (!ts.isVariableDeclaration(declaration) || !declaration.initializer) {
      return undefined
    }
    const all = awaited(declaration.initializer)
    const entries = ts.isCallExpression(all) ? all.arguments[0] : undefined
    if (!entries || !ts.isArrayLiteralExpression(entries)) return undefined
    const entry = entries.elements[owner.parent.elements.indexOf(owner)]
    return entry && isDynamicImport(entry) ? entry : undefined
  }
  return undefined
}

function awaited(expression: ts.Expression) {
  return ts.isAwaitExpression(expression) ? expression.expression : expression
}

function isDynamicImport(node: ts.Node): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    node.expression.kind === ts.SyntaxKind.ImportKeyword
  )
}

function isSourceDeclaration(node: ts.Node) {
  const file = node.getSourceFile()
  return (
    !file.isDeclarationFile && file.fileName.startsWith(resolve(webRoot, "src"))
  )
}

function isSessionCheck(declaration: ts.Node) {
  return (
    declaration.getSourceFile().fileName === authFile &&
    ts.isVariableDeclaration(declaration) &&
    ts.isIdentifier(declaration.name) &&
    sessionChecks.has(declaration.name.text)
  )
}

function isDeclarationName(identifier: ts.Identifier) {
  const parent = identifier.parent
  if (
    ts.isBindingElement(parent) ||
    ts.isImportSpecifier(parent) ||
    ts.isExportSpecifier(parent)
  ) {
    return parent.name === identifier || parent.propertyName === identifier
  }
  if (
    ts.isVariableDeclaration(parent) ||
    ts.isFunctionDeclaration(parent) ||
    ts.isParameter(parent) ||
    ts.isPropertyAssignment(parent) ||
    ts.isImportClause(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isPropertyAccessExpression(parent)
  ) {
    return parent.name === identifier
  }
  return false
}

function isOperationRun(declaration: ts.Node) {
  const file = declaration.getSourceFile().fileName
  const name =
    (ts.isVariableDeclaration(declaration) ||
      ts.isFunctionDeclaration(declaration)) &&
    declaration.name &&
    ts.isIdentifier(declaration.name)
      ? declaration.name.text
      : null
  return (
    (file === operationFile && name === "runOperationPromise") ||
    (file === durableOperationFile &&
      (name === "startDurableOperation" || name === "queueDurableOperation"))
  )
}

// The CLI API runs operations as effects, which a server function doesn't.
function isCliOperationRun(declaration: ts.Node) {
  return (
    isOperationRun(declaration) ||
    (declaration.getSourceFile().fileName === operationFile &&
      ts.isVariableDeclaration(declaration) &&
      ts.isIdentifier(declaration.name) &&
      declaration.name.text === "runOperation")
  )
}

function isCliWriteCheck(declaration: ts.Node) {
  return (
    declaration.getSourceFile().fileName === cliAccessFile &&
    ts.isFunctionDeclaration(declaration) &&
    declaration.name?.text === "requireCliWrite"
  )
}

function isDeleteConfirmation(declaration: ts.Node) {
  return (
    declaration.getSourceFile().fileName === deleteConfirmationFile &&
    ts.isVariableDeclaration(declaration) &&
    ts.isIdentifier(declaration.name) &&
    declaration.name.text === "requireDeleteConfirmationEffect"
  )
}
