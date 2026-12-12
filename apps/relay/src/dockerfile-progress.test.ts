import { expect, it } from "vite-plus/test"

import { dockerfileProgress } from "./dockerfile-progress.js"

it("keeps a shared build step without attributing it to another Dockerfile's stage", () => {
  const build = (stage: string) =>
    dockerfileProgress(
      [
        `FROM alpine AS ${stage}`,
        "RUN echo example > /marker",
        "FROM scratch AS final",
        `COPY --from=${stage} /marker /marker`,
      ].join("\n")
    )
  // Simultaneous builds of the same instructions get one build's headings.
  const progress = [
    "#4 [compile 1/2] FROM docker.io/library/alpine@sha256:abc",
    "#5 [compile 2/2] RUN echo example > /marker",
    "#5 CACHED",
    "#6 [final 1/1] COPY --from=compile /marker /marker",
    " > [compile 2/2] RUN echo example > /marker:",
    " > [final 1/1] COPY --from=compile /marker /marker:",
  ]
  expect(progress.map(build("compile"))).toEqual(progress)
  expect(progress.map(build("generate"))).toEqual([
    "#4 FROM docker.io/library/alpine@sha256:abc",
    "#5 RUN echo example > /marker",
    "#5 CACHED",
    "#6 [final 1/1] COPY --from=<shared> /marker /marker",
    " > RUN echo example > /marker:",
    " > [final 1/1] COPY --from=<shared> /marker /marker:",
  ])
})

it("keeps the build's own output and external image names", () => {
  const progress = dockerfileProgress(
    "FROM --platform=$BUILDPLATFORM alpine as Build\nCOPY --from=tools /bin /bin"
  )
  for (const line of [
    "#2 [build 2/2] COPY --from=tools /bin /bin",
    "#3 [stage-1 1/2] COPY --from=build /bin /bin",
    "#4 0.104 [another 1/2] FROM scratch",
    "#5 [internal] load build definition from Dockerfile",
  ]) {
    expect(progress(line)).toBe(line)
  }
})
