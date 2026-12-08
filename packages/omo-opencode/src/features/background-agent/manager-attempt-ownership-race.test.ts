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
  notifyParentSession: (task: BackgroundTask) => Promise<void>
  verifySessionExists: (sessionID: string) => Promise<boolean>
  tryFallbackRetry: (
    task: BackgroundTask,
    errorInfo: { name?: string; message?: string; statusCode?: number },
    source: string,
  ) => Promise<{ retried: boolean; deferred: boolean; stale: boolean }>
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
      // inactive session: the ownership probe reports no re-activation
      status: async () => ({ data: {} }),
    },
  }
  return cast<PluginInput>({ client, directory: tmpdir() })
}

function createRunningTask(overrides: Partial<BackgroundTask> & { id: string; sessionId: string }): BackgroundTask {
  return {
    parentMessageId: "mock-message-id",
    description: "attempt-race task",
    prompt: "test prompt",
    agent: "sisyphus",
    status: "running",
    startedAt: new Date(),
    parentSessionId: "parent-session-race",
    model: { providerID: "provider-a", modelID: "original-model" },
    fallbackChain: [
      { model: "fallback-model-1", providers: ["provider-b"], variant: undefined },
    ],
    attemptCount: 0,
    ...overrides,
  }
}

function createReplacementAttempt(sessionID: string): BackgroundTask["attempts"] {
  return [
    {
      attemptId: "attempt-2",
      attemptNumber: 2,
      sessionId: sessionID,
      providerId: "provider-a",
      modelId: "original-model",
      status: "running",
      startedAt: new Date(),
    },
  ]
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 12; i++) {
    await Promise.resolve()
  }
}

afterEach(() => {
  restoreRuntimeFallbackTestClock()
})

describe("BackgroundManager attempt-ownership race (EZ-PATCH: quota-only-fallback-bg, F3-fix round-3)", () => {
  test("#given a replacement attempt takes over during the retry backoff #when session.error failure handling resumes #then the replacement attempt is NOT finalized and no parent failure notification fires", async () => {
    // given
    const sessionID = "ses-attempt-race"
    const manager = new BackgroundManager({ pluginContext: createPluginInput(sessionID) })
    const internals = cast<ManagerWithInternals>(manager)
    const task = createRunningTask({
      id: "task-attempt-race",
      sessionId: sessionID,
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
    const verifySpy = spyOn(internals, "verifySessionExists").mockImplementation(async () => false)

    const clock = installRuntimeFallbackTestClock(0)

    // when - non-quota retryable session.error enters the same-model backoff;
    // the handler snapshots the owning attempt synchronously at entry.
    const handling = internals.handleSessionErrorEvent({
      task,
      errorInfo: { name: "APITestError", message: "Rate limit reached for requests", statusCode: 429 },
      errorName: "APITestError",
      errorMessage: "Rate limit reached for requests",
    })
    await Promise.resolve()
    // a competing retry owner (background resume) creates a replacement
    // attempt while our backoff timer is pending
    task.attempts = [...(task.attempts ?? []), ...createReplacementAttempt(sessionID)]
    task.currentAttemptID = "attempt-2"
    await clock.advanceBy(1000)
    await handling
    await flushMicrotasks()

    // then - the stale failure handling must not interrupt the replacement
    // attempt: no finalize, no error status, no parent failure notification.
    expect(task.status).toBe("running")
    expect(task.error).toBeUndefined()
    expect(task.attempts?.[1]?.status).toBe("running")
    expect(notifySpy).toHaveBeenCalledTimes(0)
    expect(verifySpy).toHaveBeenCalledTimes(0)

    manager.shutdown()
  })

  test("#given a replacement attempt takes over during the resume retry backoff #when the promptAsync.resume failure handling resumes #then the task is NOT interrupted and no parent notification fires", async () => {
    // given
    const sessionID = "ses-resume-attempt-race"
    const promptAsyncMock = async () => {
      throw new Error("Rate limit reached for requests")
    }
    const statusCalls: unknown[] = []
    let resolveProbeStatus: (payload: unknown) => void = () => {}
    const pendingProbeStatus = new Promise<unknown>((resolve) => { resolveProbeStatus = resolve })
    const statusMock = async () => {
      statusCalls.push(1)
      // call 1: the resume dispatch's gate liveness probe (inactive)
      // call 2: the same-model handler's post-backoff ownership probe (parks)
      return statusCalls.length === 2 ? pendingProbeStatus : { data: {} }
    }
    const client = {
      session: {
        get: async () => ({ data: { directory: tmpdir() } }),
        create: async () => ({ data: { id: sessionID } }),
        promptAsync: promptAsyncMock,
        abort: async () => ({}),
        messages: async () => ({ data: [] }),
        status: statusMock,
      },
    }
    const manager = new BackgroundManager({ pluginContext: cast<PluginInput>({ client, directory: tmpdir() }) })
    const internals = cast<ManagerWithInternals>(manager)
    const task = createRunningTask({
      id: "task-resume-attempt-race",
      sessionId: sessionID,
      status: "completed",
      completedAt: new Date(),
      attempts: [
        {
          attemptId: "attempt-1",
          attemptNumber: 1,
          sessionId: sessionID,
          providerId: "provider-a",
          modelId: "original-model",
          status: "completed",
          startedAt: new Date(),
        },
      ],
      currentAttemptID: "attempt-1",
    })
    cast<{ tasks: Map<string, BackgroundTask> }>(manager).tasks.set(task.id, task)
    const notifySpy = spyOn(internals, "notifyParentSession").mockImplementation(async () => {})

    const clock = installRuntimeFallbackTestClock(0)

    // when - resume dispatches the continuation prompt; promptAsync throws a
    // non-quota retryable error, entering the same-model backoff.
    const resumed = await manager.resume({
      sessionId: sessionID,
      prompt: "continue",
      parentSessionId: "parent-session-race",
      parentMessageId: "parent-message-race",
    })
    expect(resumed.status).toBe("running")
    // drive the failure-handling microtask chain: dispatch fails → catch →
    // same-model backoff armed (all mocks resolve immediately; long bounded
    // flush so the backoff timer is armed before advancing)
    for (let i = 0; i < 40 && statusCalls.length < 1; i += 1) {
      await Promise.resolve()
    }
    for (let i = 0; i < 200; i += 1) {
      await Promise.resolve()
    }
    await clock.advanceBy(1000)
    // the handler's post-backoff ownership probe is pending — park there
    for (let i = 0; i < 40 && statusCalls.length < 2; i += 1) {
      await Promise.resolve()
    }
    expect(statusCalls.length).toBe(2)
    // a competing retry owner creates a replacement attempt while the probe
    // is in flight
    task.attempts = [...(task.attempts ?? []), ...createReplacementAttempt(sessionID)]
    task.currentAttemptID = "attempt-2"
    resolveProbeStatus({ data: {} })
    await flushMicrotasks()

    // then - stale failure handling: no interrupt, no error, no notification.
    expect(task.status).toBe("running")
    expect(task.error).toBeUndefined()
    expect(task.attempts?.[1]?.status).toBe("running")
    expect(notifySpy).toHaveBeenCalledTimes(0)

    manager.shutdown()
  })

  test("#given ownership is lost during the same-model probe #when the manager wrapper is called directly #then it resolves { retried: false, deferred: false, stale: true }", async () => {
    // given
    const sessionID = "ses-wrapper-stale"
    const manager = new BackgroundManager({ pluginContext: createPluginInput(sessionID) })
    const internals = cast<ManagerWithInternals>(manager)
    const task = createRunningTask({
      id: "task-wrapper-stale",
      sessionId: sessionID,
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

    const clock = installRuntimeFallbackTestClock(0)

    // when
    const outcomePromise = internals.tryFallbackRetry(
      task,
      { name: "APITestError", message: "Rate limit reached for requests", statusCode: 429 },
      "session.error",
    )
    await Promise.resolve()
    // replacement attempt created while the backoff is pending
    task.attempts = [...(task.attempts ?? []), ...createReplacementAttempt(sessionID)]
    task.currentAttemptID = "attempt-2"
    await clock.advanceBy(1000)
    const outcome = await outcomePromise

    // then - the stale outcome is distinguishable from a plain failure
    expect(outcome.retried).toBe(false)
    expect(outcome.deferred).toBe(false)
    expect(outcome.stale).toBe(true)

    manager.shutdown()
  })
})
