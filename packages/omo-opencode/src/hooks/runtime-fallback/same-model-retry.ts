import type { AutoRetryDispatchOutcome, RuntimeFallbackTimeout } from "./types"
import { HOOK_NAME } from "./constants"
import { log } from "../../shared/logger"
import { findRunningBackgroundTaskBySessionID } from "../../features/background-agent/task-registry"

declare function setTimeout(callback: () => void | Promise<void>, delay?: number): RuntimeFallbackTimeout
declare function clearTimeout(timeout: RuntimeFallbackTimeout): void

const BASE_DELAY_MS = 1_000
const MAX_DELAY_MS = 120_000

export function createSameModelRetryHelpers(
  attempts: Map<string, number>,
  timeouts: Map<string, RuntimeFallbackTimeout>,
  dispatch: (
    sessionID: string,
    model: string,
    resolvedAgent: string | undefined,
    source: string,
  ) => Promise<AutoRetryDispatchOutcome>,
) {
  const clear = (sessionID: string): void => {
    const timeout = timeouts.get(sessionID)
    if (timeout !== undefined) {
      clearTimeout(timeout)
      timeouts.delete(sessionID)
    }
    attempts.delete(sessionID)
  }

  const schedule = (sessionID: string, model: string, resolvedAgent: string | undefined): void => {
    if (timeouts.has(sessionID)) return

    const attempt = attempts.get(sessionID) ?? 0
    const delay = Math.min(BASE_DELAY_MS * 2 ** attempt, MAX_DELAY_MS)
    const timeout = setTimeout(async () => {
      timeouts.delete(sessionID)
      // EZ-PATCH: quota-only-fallback-bg — the timer may have been armed
      // before the session became owned by a running background task; at
      // fire time the manager owns the retry, so the hook must not dispatch
      // (double-drive guard).
      if (findRunningBackgroundTaskBySessionID(sessionID)) {
        attempts.delete(sessionID)
        log(`[${HOOK_NAME}] EZ-PATCH: quota-only-fallback-bg — background-managed session at timer fire, manager owns same-model retry`, { sessionID })
        return
      }
      attempts.set(sessionID, attempt + 1)
      const outcome = await dispatch(sessionID, model, resolvedAgent, "session.error.same-model")
      if (!outcome.accepted) {
        schedule(sessionID, model, resolvedAgent)
      }
    }, delay)
    timeouts.set(sessionID, timeout)
  }

  return { clear, schedule }
}
