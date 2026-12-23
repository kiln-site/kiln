import { defaultAppConfig, type AppConfig } from "@workspace/contracts"
import { expect, it } from "vite-plus/test"
import { renderAppValues } from "@/lib/render-app-values.server"

const config: AppConfig = {
  ...defaultAppConfig,
  mounts: [
    {
      id: "abcdef00",
      readOnly: true,
      service: null,
      target: "/config",
      source: {
        type: "file",
        template: true,
        content: "token={{ env.FIRST }}",
      },
    },
  ],
}

it("refuses values that inject more environment lines", () => {
  expect(() =>
    renderAppValues(config, new Map([["FIRST", "anything\nOTHER=value"]]))
  ).toThrow(/FIRST/u)
})

// A value naming a secret its App wasn't given must stay plain text.
it("never expands a value again, in the environment or a file", () => {
  const sent = renderAppValues(
    { ...config, environment: "FIRST={{ primary-db.password }}" },
    new Map(),
    new Map([
      ["primary-db.password", "{{ private.password }}"],
      ["private.password", "secret"],
    ])
  )
  expect(sent.environment).toBe("FIRST={{ private.password }}")
  expect(sent.mounts[0]?.source).toMatchObject({
    content: "token={{ private.password }}",
  })
})
