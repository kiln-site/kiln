import { defaultAppConfig, type AppConfig } from "@workspace/contracts"
import { expect, it } from "vite-plus/test"
import { renderAppValues } from "@/lib/render-app-values.server"

const config: AppConfig = {
  ...defaultAppConfig,
  environment: "SECOND=private",
  mounts: [true, false].map((template, i) => ({
    id: "abcdef0" + i,
    readOnly: true,
    service: null,
    target: "/config" + i,
    source: { type: "file", template, content: "token={{ env.FIRST }}" },
  })),
}
it("only renders opted-in files once, without changing the saved template", () => {
  const token = "{{ env.SECOND }}"
  const sent = renderAppValues(config, new Map([["FIRST", token]]))
  expect(sent.mounts[0]?.source).toEqual({
    type: "file",
    content: "token=" + token,
  })
  expect(sent.mounts[1]).toEqual(config.mounts[1])
  expect(config.mounts[0]?.source).toMatchObject({
    content: "token={{ env.FIRST }}",
  })
})
it("refuses missing inputs and values that inject more environment lines", () => {
  expect(() => renderAppValues(config, new Map())).toThrow(/FIRST/u)
  expect(() =>
    renderAppValues(config, new Map([["FIRST", "anything\nOTHER=value"]]))
  ).toThrow(/FIRST/u)
})

it("resolves only approved App inputs in environment assignments and never expands their values twice", () => {
  const request = {
    ...defaultAppConfig,
    environment: "NETWORK={{ var.NETWORK }}\nALIAS={{ var.NETWORK }}",
  }
  expect(() => renderAppValues(request, new Map())).toThrow(/NETWORK/u)
  const sent = renderAppValues(
    request,
    new Map([
      ["NETWORK", "{{ var.PRIVATE }}"],
      ["PRIVATE", "secret"],
    ])
  )
  expect(sent.environment).toContain("ALIAS={{ var.PRIVATE }}")
  expect(sent.environment).toContain("NETWORK={{ var.PRIVATE }}")
})

it("renders authorized fields once in both environments and template mounts", () => {
  const request = { ...config, environment: "FIRST={{ primary-db.password }}" }
  const refs = new Map([
    ["primary-db.password", "{{ private.password }}"],
    ["private.password", "secret"],
  ])
  expect(() => renderAppValues(request, new Map())).toThrow(
    /primary-db.password/u
  )
  const sent = renderAppValues(request, new Map(), refs)
  expect(sent.environment).toBe("FIRST={{ private.password }}")
  expect(sent.mounts[0]?.source).toMatchObject({
    content: "token={{ private.password }}",
  })
})
