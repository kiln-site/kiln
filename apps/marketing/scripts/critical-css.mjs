// Runs after the build. Writes the styles each part of the site needs to
// draw a page, which serve.mjs puts in its HTML, so a page paints without
// waiting for the whole stylesheet: Hearth's and the demos', about 240 KB.
//
// It renders every page the way the site serves it and keeps the rules whose
// classes appear in the HTML. The full stylesheet still loads and comes later
// in the page, so a rule left out here is only ever late, never lost.
import { readFile, writeFile } from "node:fs/promises"

import postcss from "postcss"

import { sectionOfPath, stylesheetLinks } from "./critical-css-page.mjs"

const dist = new URL("../dist/", import.meta.url)
const { default: app } = await import(new URL("server/server.js", dist).href)

async function get(path) {
  const response = await app.fetch(
    new Request(`http://localhost${path}`, { headers: { accept: "text/html" } })
  )
  if (!response.ok) throw new Error(`${path} answered ${response.status}`)
  return response.text()
}

const pathsIn = (sitemap) =>
  [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/gu)].map(
    ([, address]) => new URL(address).pathname
  )
const paths = new Set([
  ...pathsIn(await readFile(new URL("client/sitemap.xml", dist), "utf8")),
  ...pathsIn(await get("/docs/sitemap.xml")),
])

// The pages of a section, like the docs, share one set of styles.
const sections = new Map()
for (const path of [...paths].filter((path) => !path.endsWith(".xml"))) {
  const html = await get(path)
  const name = sectionOfPath(path)
  const section = sections.get(name) ?? {
    classes: new Set(),
    fonts: new Set(),
    stylesheets: stylesheetLinks(html).map(({ href }) => href),
  }
  for (const [, value] of html.matchAll(/\sclass="([^"]*)"/gu)) {
    for (const token of decode(value).split(/\s+/u)) section.classes.add(token)
  }
  for (const [, font] of html.matchAll(/href="([^"]+\.woff2)"/gu))
    section.fonts.add(font)
  sections.set(name, section)
}

const sheets = new Map()
async function sheet(href) {
  if (!sheets.has(href))
    sheets.set(
      href,
      postcss.parse(await readFile(new URL(`client${href}`, dist), "utf8"))
    )
  return sheets.get(href).clone()
}

const output = {}
for (const [name, section] of sections) {
  const parts = []
  for (const href of section.stylesheets) {
    const root = await sheet(href)
    root.walkAtRules("font-face", (rule) => {
      if (![...section.fonts].some((font) => rule.toString().includes(font)))
        rule.remove()
    })
    // The page is drawn before anyone points at it.
    root.walkAtRules("media", (rule) => {
      if (/hover:|print/u.test(rule.params)) rule.remove()
    })
    root.walkRules((rule) => {
      if (
        rule.parent?.type === "atrule" &&
        /keyframes$/u.test(rule.parent.name)
      )
        return
      const selectors = rule.selectors.filter((selector) =>
        drawn(selector, section.classes)
      )
      if (selectors.length === 0) rule.remove()
      else rule.selectors = selectors
    })
    parts.push(root)
  }
  const used = parts.map(String).join("")
  for (const root of parts) {
    root.walkAtRules((rule) => {
      if (rule.name === "property" && !used.includes(`var(${rule.params}`))
        rule.remove()
      if (
        /keyframes$/u.test(rule.name) &&
        !new RegExp(`animation[^;}]*\\b${rule.params}\\b`, "u").test(used)
      )
        rule.remove()
    })
    // Whatever removing rules left empty, inside out.
    for (let empty = true; empty;) {
      empty = false
      root.walkAtRules((rule) => {
        if (rule.nodes?.length === 0) {
          rule.remove()
          empty = true
        }
      })
    }
  }
  const css = parts.map(String).join("")
  if (css.includes("</")) throw new Error("A style would close its own tag")
  output[name] = css
  console.log(
    `critical css: ${name || "home"} ${Math.round(css.length / 1024)} KB`
  )
}
await writeFile(
  new URL("server/critical-css.json", dist),
  JSON.stringify(output)
)
// The app's telemetry runtime would keep the process open.
process.exit(0)

// Whether a selector can match the page as it's first drawn: all its classes
// are on the page, and it isn't for a state that comes later. What's inside
// `:not()` and the like is taken to match.
function drawn(selector, classes) {
  let plain = selector
  for (let previous; previous !== plain;) {
    previous = plain
    plain = plain.replace(/:(?:not|is|where|has)\((?:\\.|[^()\\])*\)/gu, "")
  }
  if (
    /(?<!\\):(?:hover|active|focus|focus-visible|focus-within)\b/u.test(plain)
  )
    return false
  for (const [, name] of plain.matchAll(/\.((?:\\.|[\w-]|\P{ASCII})+)/gu)) {
    if (!classes.has(unescape(name))) return false
  }
  return true
}

// `sm\:flex` to `sm:flex`, `\32 xl` to `2xl`.
function unescape(name) {
  return name.replace(/\\(?:([\da-f]{1,6})\s?|(.))/giu, (_, hex, character) =>
    hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : character
  )
}

function decode(value) {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
}
