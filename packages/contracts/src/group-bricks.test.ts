import { describe, expect, it } from "vite-plus/test"

import { groupConnectionEnvironment } from "./group-bricks"

const web = {
  kind: "app",
  deploy: { type: "image", image: "ghcr.io/acme/analytics:{{ tag }}" },
  connect: {
    database: {
      DATABASE_URL: "{{ connection }}",
      DATABASE_HOST: "{{ host }}:{{ port }}",
      REGION: "{{ region }}",
    },
  },
}

describe("a group Brick", () => {
  it("gives an App what reaching each database takes, and the group's answers", () => {
    const connection = {
      connection: "postgresql://kiln:secret@database-1:5432/kiln",
      host: "database-1",
      name: "kiln",
      password: "secret",
      port: "5432",
      username: "kiln",
    }
    expect(
      groupConnectionEnvironment(
        web,
        { database: connection },
        { region: "eu" }
      )
    ).toEqual({
      environment: {
        DATABASE_HOST: "database-1:5432",
        DATABASE_URL: connection.connection,
        REGION: "eu",
      },
    })
    // A database that wasn't made gives nothing to connect with.
    expect(groupConnectionEnvironment(web, {}, {})).toEqual({
      problem: "database wasn't made",
    })
    // One variable can't smuggle in another.
    expect(
      groupConnectionEnvironment(
        web,
        { database: { ...connection, host: "x\nADMIN=1" } },
        { region: "eu" }
      )
    ).toEqual({ problem: "DATABASE_HOST can't hold a line break" })
  })
})
