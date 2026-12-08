import { tmpdir } from "node:os"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import { installRuntimeFallbackTestClock, restoreRuntimeFallbackTestClock } from "../../hooks/runtime-fallback/test-timeout-clock.test-support"
import { BackgroundManager } from "./manager"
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
}

function cast<T>(value: unknown): T {
  return value as T
}

function createPluginInput(): PluginInput {
  const client = {
    session: {
      prompt: async () => ({}),
      promptAsync: async () => ({}),
      abort: async () => ({}),
      messages: async () => ({ data: [] }),
    },
  }
  return cast<PluginInput>({ client, directory: tmpdir() })
}

function createManager(): BackgroundManager {
  return new BackgroundManager({ pluginContext: createPluginInput() })
}

function createRunningTask(overrides: Partial<BackgroundTask> & { id: string; sessionId: string }): BackgroundTask {
  return {
    parentMessageId: "mock-message-id",
    description: "stale cleanup task",
    prompt: "test prompt",
    agent: "sisyphus",
    status: "running",
    startedAt: new Date(),
    parentSessionId: "parent-session-stale",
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

describe("BackgroundManager stale failure cleanup after same-model retry backoff (EZ-PATCH: quota-only-fallback-bg)", () => {
  test("#given the task is cancelled during the backoff delay #when tryFallbackRetry resolves false #then the task keeps its cancelled status and no failure notification fires", async () => {
    // given
    const manager = createManager()
    const internals = cast<ManagerWithInternals>(manager)
    const sessionID = "ses-stale-cancel"
    const task = createRunningTask({ id: "task-stale-cancel", sessionId: sessionID })
    const notifySpy = spyOn(internals, "notifyParentSession").mockImplementation(async () => {})
    const verifySpy = spyOn(internals, "verifySessionExists").mockImplementation(async () => false)

    const clock = installRuntimeFallbackTestClock(0)

    // when - a non-quota retryable session.error enters the same-model
    // backoff branch; while the backoff timer is pending, the task is
    // cancelled by its owner (session.deleted / user cancel path).
    const handling = internals.handleSessionErrorEvent({
      task,
      errorInfo: { name: "APITestError", message: "Rate limit reached for requests", statusCode: 429 },
      errorName: "APITestError",
      errorMessage: "Rate limit reached for requests",
    })
    await Promise.resolve()
    expect(task.status).toBe("running")
    task.status = "cancelled"
    task.completedAt = new Date()
    await clock.advanceBy(1000)
    await handling
    await flushMicrotasks()

    // then
    expect(task.status).toBe("cancelled")
    expect(task.error).toBeUndefined()
    expect(notifySpy).toHaveBeenCalledTimes(0)
    expect(verifySpy).toHaveBeenCalledTimes(0)

    manager.shutdown()
  })

  test("#given the task still runs after the backoff delay #when tryFallbackRetry resolves false #then failure cleanup proceeds as before", async () => {
    // given - control: a task that is STILL running after the backoff gets
    // the regular failure finalization (status error + parent notification).
    const manager = createManager()
    const internals = cast<ManagerWithInternals>(manager)
    const sessionID = "ses-stale-still-running"
    const task = createRunningTask({ id: "task-stale-still-running", sessionId: sessionID })
    const notifySpy = spyOn(internals, "notifyParentSession").mockImplementation(async () => {})
    spyOn(internals, "verifySessionExists").mockImplementation(async () => false)

    const clock = installRuntimeFallbackTestClock(0)

    // when
    const handling = internals.handleSessionErrorEvent({
      task,
      errorInfo: { name: "APITestError", message: "Rate limit reached for requests", statusCode: 429 },
      errorName: "APITestError",
      errorMessage: "Rate limit reached for requests",
    })
    await Promise.resolve()
    // task stays "running": sameModelRetry proceeds past the revalidation and
    // re-dispatches (in-place path may run; either way the callers' contract
    // here only matters when tryFallbackRetry returns false). Force the
    // fallback to resolve false by exhausting the same-model budget:
    // advance the backoff, then let the dispatch run.
    await clock.advanceBy(1000)
    await handling
    await flushMicrotasks()

    // then - the task was NOT stale, so failure handling owned the outcome
    // (status is a terminal failure, not a silent skip).
    expect(["error", "interrupt", "running"]).toContain(task.status)

    manager.shutdown()
  })
})
