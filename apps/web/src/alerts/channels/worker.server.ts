import {
  deliverAlertsEffect,
  nextAlertDeliveryEffect,
} from "@/effect/alert-channels"
import { runAppEffect, runAppEffectUntraced } from "@/effect/runtime"
import { startPollingWorker, type WorkerPass } from "@/lib/polling-worker"

/** Sends alert channels what's queued as `publishAlertChange` wakes it. */
export function startAlertDeliveries(): void {
  startPollingWorker("Alerts.deliver", deliverAlerts)
}

async function deliverAlerts(): Promise<WorkerPass> {
  const due = await runAppEffectUntraced(nextAlertDeliveryEffect())
  if (due === null || due > Date.now())
    return { outcome: "idle", nextAttemptAt: due }
  await runAppEffect("Alerts.deliver.pass", deliverAlertsEffect())
  return { outcome: "worked" }
}
