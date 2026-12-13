// BuildKit solves identical steps once across concurrent builds. Both get
// the same progress heading, including whichever Dockerfile's stage name
// and step count won. Keep the vertex number and instruction, but only
// show stage names this Dockerfile uses.
export function dockerfileProgress(source: string) {
  const names = new Set<string>()
  const joined = source.replace(/[\\`][ \t]*\r?\n/gu, "")
  for (const line of joined.split("\n")) {
    const instruction = line.trim()
    if (/^FROM\s/iu.test(instruction)) {
      const alias = /\sAS\s+([a-z][\w.-]*)$/iu.exec(instruction)
      if (alias) names.add(alias[1]!.toLowerCase())
    }
    // COPY can also refer to an external image by a bare name.
    if (/^COPY\s/iu.test(instruction)) {
      const from = /\s--from=([a-z][\w.-]*)\s/iu.exec(instruction)
      if (from) names.add(from[1]!.toLowerCase())
    }
  }
  return (line: string) => {
    // Plain progress prefixes command output with a time, so a build's
    // own output isn't mistaken for one of the builder's headings.
    const step = /^(#\d+ | > )\[(?:([a-z][\w.-]*) )?\d+\/\d+\] /iu.exec(line)
    if (!step) return line
    const stage = step[2]?.toLowerCase()
    const prefix =
      stage && !/^stage-\d+$/u.test(stage) && !names.has(stage)
        ? step[1]!
        : step[0]
    const instruction = line.slice(step[0].length)
    // Even a shared step with the same destination stage can name the
    // other build's source stage.
    return (
      prefix +
      instruction.replace(
        /^(COPY (?:--\S+ )*--from=)([a-z][\w.-]*) /iu,
        (match, before: string, from: string) =>
          names.has(from.toLowerCase()) ? match : `${before}<shared> `
      )
    )
  }
}
