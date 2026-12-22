# Health

Whether an instance is working is one question with one answer for every
kind. What differs is what is asked:

- **Apps and databases** have a **health check**. Docker runs it for as long
  as the container does, so it says when a deployment may switch to a new
  container and when a running one stops working.
- **Game servers** have a **ready check**: a log line, or their port
  answering. It says when a start has finished. After that a game server is
  working while its container runs, unless its image has a health check.

## An App's health check

Docker runs one check per container. The first of these a container has is
the one it gets:

1. The check saved in Kiln for it: `healthcheck` in the App's configuration,
   or `serviceHealthchecks.<service>` for a Compose project.
2. The `healthcheck` its Compose file gives it.
3. Its image's `HEALTHCHECK`.

A Brick's `ready` command and a Kiln file's `healthcheck` are saved as the
first of these, and hold it: Hearth refuses to change it by hand. A Compose
project's `serviceHealthchecks` are its owner's, whatever it was made from.

A check saved in Kiln (`packages/contracts/src/health-check.ts`) is one of:

- `{ command }`, run with the container's shell. It passes with exit code 0.
- `{ http, port }`, a request to the App from inside its container, which
  any answer under 400 passes. It becomes a command that uses `curl` or
  `wget`, whichever the image has, because Docker checks a container only
  from inside. An image with neither fails it, and the deployment log says
  why. A redirect passes with `curl`; `wget` can't be told to stop at one, so
  it follows it. Choose a path that doesn't redirect.

Either takes these, in seconds:

| Field                | Without it | What it does                               |
| -------------------- | ---------- | ------------------------------------------ |
| `intervalSeconds`    | 30         | How often it is checked once it passes     |
| `timeoutSeconds`     | 10         | How long one check may take                |
| `retries`            | 3          | Failures in a row that make it unhealthy   |
| `startPeriodSeconds` | 600        | How long failures don't count as it starts |

While it starts, a container is checked every two seconds, so it is ready as
soon as it answers. That takes Docker Engine 25; an older one checks at the
usual interval, and Kiln leaves the setting out of a Compose project, whose
`docker-compose` refuses it there.

## What Hearth knows

A Relay reports the health of every App and database it runs in each snapshot
(`WorkloadHealth`, `apps/relay/src/workload-health.ts`), from the container
listing it already takes every two seconds to sample usage. Hearth reads a
game server's from its own entry (`gameServerHealth`), so
`relayInstanceHealth` answers for every kind alike:

| State       | Means                                                              |
| ----------- | ------------------------------------------------------------------ |
| `healthy`   | Running, and passing its check if it has one                       |
| `starting`  | Not settled: starting, deploying, or in a container's first minute |
| `unhealthy` | Running, and failing its check                                     |
| `down`      | Not running, and nobody stopped it                                 |
| `stopped`   | Stopped by someone, or by its own process ending well              |

An App with several services is as bad as its worst, which is named.

A process may exit with an error when it is stopped, so the exit code alone
doesn't say whether it crashed. Docker brings a container with the
`unless-stopped` policy back whatever it exits with, so one that stays exited
was stopped by someone; one without a restart policy that exits with an error
is down. A kill and running out of memory both exit with 137, so the Relay asks
Docker which it was.

Health names every instance on the Relay, so Hearth keeps it out of what it
sends browsers. [Alerts](alerts.md) are made from it.
