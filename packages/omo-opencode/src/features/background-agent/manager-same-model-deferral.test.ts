import { tmpdir } from "node:os"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { installRuntimeFallbackTestClock, restoreRuntimeFallbackTestClock } from "../../hooks/runtime-fallback/test-timeout-clock.test-support"
import { BackgroundManager } from "./manager"
import { subagentSessions } from "../claude-code-session-state"
import type { BackgroundTask } from "./types"

type ManagerWithInternals = {
  handleSessionErrorEvent: (args: {
    task: BackgroundTask
    errorInfo: { name?: string; message?: string; statusCode?: number }
    errorName: string | undefined
    errorMessage: string | undefined
  }) => Promise<void>
  verifySessionExists: (sessionID: string) => Promise<boolean>
  notifyParentSession: (task: BackgroundTask) => Promise<void>
  clearSessionOutputObserved: (sessionID: string) => void
  tryFallbackRetry: (
    task: BackgroundTask,
    errorInfo: { name?: string; message?: string; statusCode?: number },
    source: string,
  ) => Promise<{ retried: boolean; deferred: boolean }>
}

function cast<T>(value: unknown): T {
  return value as T
}

function createPluginInput(sessionID: string): PluginInput {
  const client = {
    session: {
      prompt: async () => ({}),
      promptAsync: async () => ({}),
      abort: async () => ({}),
      messages: async () => ({ data: [] }),
      // session.status payload marking the failed session ACTIVE — makes the
      // real isSessionActive probe report "re-activated by another retry owner".
      status: async () => ({ data: { [sessionID]: { type: "running" } } }),
    },
  }
  return cast<PluginInput>({ client, directory: tmpdir() })
}

function createRunningTask(overrides: Partial<BackgroundTask> & { id: string; sessionId: string }): BackgroundTask {
  return {
    parentMessageId: "mock-message-id",
    description: "deferral task",
    prompt: "test prompt",
    agent: "sisyphus",
    status: "running",
    startedAt: new Date(),
    parentSessionId: "parent-session-defer",
    model: { providerID: "provider-a", modelID: "original-model" },
    fallbackChain: [
      { model: "fallback-model-1", providers: ["provider-b"], variant: undefined },
    ],
    attemptCount: 0,
    ...overrides,
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await Promise.resolve()
  }
}

afterEach(() => {
  restoreRuntimeFallbackTestClock()
})

describe("BackgroundManager same-model retry deferral and verification race (EZ-PATCH: quota-only-fallback-bg, F3-fix round-2)", () => {
  test("#given the failed session is re-activated during the backoff #when the probe defers #then no detach, no bootstrap clearing, no parent failure notification, task keeps running", async () => {
    // given
    const sessionID = "ses-defer-active"
    const manager = new BackgroundManager({ pluginContext: createPluginInput(sessionID) })
    const internals = cast<ManagerWithInternals>(manager)
    const task = createRunningTask({ id: "task-defer-active", sessionId: sessionID })
    const notifySpy = spyOn(internals, "notifyParentSession").mockImplementation(async () => {})
    const verifySpy = spyOn(internals, "verifySessionExists").mockImplementation(async () => false)
    const detachSpy = spyOn(internals, "clearSessionOutputObserved").mockImplementation(() => {})
    subagentSessions.add(sessionID)

    const clock = installRuntimeFallbackTestClock(0)

    // when - non-quota retryable session.error enters the same-model backoff;
    // during the backoff another retry owner (native retry) re-activates the
    // failed session, so the post-delay probe defers.
    const handling = internals.handleSessionErrorEvent({
      task,
      errorInfo: { name: "APITestError", message: "Rate limit reached for requests", statusCode: 429 },
      errorName: "APITestError",
      errorMessage: "Rate limit reached for requests",
    })
    await Promise.resolve()
    expect(task.status).toBe("running")
    await clock.advanceBy(1000)
    await handling
    await flushMicrotasks()

    // then - deferral is bookkeeping-only: the active child keeps its
    // bootstrap/subagent registration, the task stays running, and the parent
    // is not notified of a failure that did not happen.
    expect(task.status).toBe("running")
    expect(task.error).toBeUndefined()
    expect(notifySpy).toHaveBeenCalledTimes(0)
    expect(verifySpy).toHaveBeenCalledTimes(0)
    expect(detachSpy).toHaveBeenCalledTimes(0)
    expect(subagentSessions.has(sessionID)).toBe(true)

    subagentSessions.delete(sessionID)
    manager.shutdown()
  })

  test("#given the manager wrapper reports the deferral distinguishably #when tryFallbackRetry is called directly #then it resolves { retried: false, deferred: true }", async () => {
    // given
    const sessionID = "ses-defer-wrapper"
    const manager = new BackgroundManager({ pluginContext: createPluginInput(sessionID) })
    const internals = cast<ManagerWithInternals>(manager)
    const task = createRunningTask({ id: "task-defer-wrapper", sessionId: sessionID })

    const clock = installRuntimeFallbackTestClock(0)

    // when
    const outcomePromise = internals.tryFallbackRetry(
      task,
      { name: "APITestError", message: "Rate limit reached for requests", statusCode: 429 },
      "session.error",
    )
    await clock.advanceBy(1000)
    const outcome = await outcomePromise

    // then
    expect(outcome.retried).toBe(false)
    expect(outcome.deferred).toBe(true)

    manager.shutdown()
  })

  test("#given a cancellation lands while verifySessionExists is pending #when the session.error handler resumes #then the cancellation is preserved, not overwritten with error", async () => {
    // given - quota error with NO fallback chain: the handler skips the
    // same-model branch AND chain advancement, so handling proceeds directly
    // to the verification await with no timers.
    const sessionID = "ses-verify-cancel"
    const manager = new BackgroundManager({ pluginContext: createPluginInput(sessionID) })
    const internals = cast<ManagerWithInternals>(manager)
    const task = createRunningTask({
      id: "task-verify-cancel",
      sessionId: sessionID,
      fallbackChain: undefined,
      attempts: [
        {
          attemptId: "attempt-1",
          attemptNumber: 1,
          sessionId: sessionID,
          providerId: "provider-a",
          modelId: "original-model",
          status: "running",
          startedAt: new Date(),
        },
      ],
      currentAttemptID: "attempt-1",
    })
    const notifySpy = spyOn(internals, "notifyParentSession").mockImplementation(async () => {})
    let resolveVerify: (alive: boolean) => void = () => {}
    const pendingVerify = new Promise<boolean>((resolve) => { resolveVerify = resolve })
    const verifySpy = spyOn(internals, "verifySessionExists").mockImplementation(() => pendingVerify)

    // when
    const handling = internals.handleSessionErrorEvent({
      task,
      errorInfo: { name: "APITestError", message: "Subscription quota exceeded. You can continue using free models.", statusCode: 429 },
      errorName: "APITestError",
      errorMessage: "Subscription quota exceeded. You can continue using free models.",
    })
    // drive the handler's microtask chain until it parks on the verification
    // await (bounded poll on the spy; no timers involved)
    for (let i = 0; i < 40 && verifySpy.mock.calls.length === 0; i++) {
      await Promise.resolve()
    }
    expect(verifySpy).toHaveBeenCalledTimes(1)
    // the owner cancels the task while the verification await is pending
    task.status = "cancelled"
    task.completedAt = new Date()
    resolveVerify(false)
    await handling
    await flushMicrotasks()

    // then - the second guard (after the verification await) keeps the
    // cancellation: no error finalization, no attempt overwrite, no parent
    // failure notification.
    expect(task.status).toBe("cancelled")
    expect(task.error).toBeUndefined()
    expect(task.attempts?.[0]?.status).toBe("running")
    expect(notifySpy).toHaveBeenCalledTimes(0)
    expect(verifySpy).toHaveBeenCalledTimes(1)

    manager.shutdown()
  })
})
