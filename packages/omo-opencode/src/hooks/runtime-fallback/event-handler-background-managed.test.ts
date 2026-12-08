import { afterEach, describe, expect, it } from "bun:test"
import type { HookDeps, RuntimeFallbackPluginInput } from "./types"
import type { AutoRetryHelpers } from "./auto-retry"
import { createFallbackState } from "./fallback-state"
import { createEventHandler } from "./event-handler"
import { createMessageUpdateHandler } from "./message-update-handler"
import { createSameModelRetryHelpers } from "./same-model-retry"
import { installRuntimeFallbackTestClock, restoreRuntimeFallbackTestClock } from "./test-timeout-clock.test-support"
import { clearBackgroundTaskRegistryForTesting, rememberBackgroundTask } from "../../features/background-agent/task-registry"
import type { BackgroundTask } from "../../features/background-agent/types"

function createContext(): RuntimeFallbackPluginInput {
  return {
    client: {
      session: {
        abort: async () => ({}),
        messages: async () => ({ data: [] }),
        promptAsync: async () => ({}),
      },
      tui: {
        showToast: async () => ({}),
      },
    },
    directory: "/test/dir",
  }
}

function createDeps(): HookDeps {
  return {
    ctx: createContext(),
    config: {
      enabled: true,
      retry_on_errors: [429, 503, 529],
      max_fallback_attempts: 3,
      cooldown_seconds: 60,
      timeout_seconds: 30,
      notify_on_fallback: false,
      restore_primary_after_cooldown: false,
    },
    options: undefined,
    pluginConfig: {},
    sessionStates: new Map(),
    sessionLastAccess: new Map(),
    sessionRetryInFlight: new Set(),
    sessionAwaitingFallbackResult: new Set(),
    sessionFallbackTimeouts: new Map(),
    sessionStatusRetryKeys: new Map(),
    internallyAbortedSessions: new Set(),
  }
}

function createHelpers(sameModelCalls: string[]): AutoRetryHelpers {
  return {
    abortSessionRequest: async () => {},
    clearSessionFallbackTimeout: () => {},
    scheduleSessionFallbackTimeout: () => {},
    autoRetryWithFallback: async () => {},
    resolveAgentForSessionFromContext: async () => undefined,
    cleanupStaleSessions: () => {},
    clearSameModelRetry: (sessionID: string) => {
      sameModelCalls.push(`clear:${sessionID}`)
    },
    scheduleSameModelRetry: (sessionID: string, model: string) => {
      sameModelCalls.push(`schedule:${sessionID}:${model}`)
    },
  }
}

function createManagedTask(overrides: Partial<BackgroundTask> & { id: string; sessionId: string }): BackgroundTask {
  return {
    parentMessageId: "mock-message-id",
    description: "managed task",
    prompt: "test prompt",
    agent: "sisyphus",
    status: "running",
    startedAt: new Date(),
    parentSessionId: "parent-session-1",
    ...overrides,
  }
}

afterEach(() => {
  restoreRuntimeFallbackTestClock()
  clearBackgroundTaskRegistryForTesting()
})

describe("createEventHandler non-quota session.error — background-managed sessions", () => {
  it("#given a running background task owns the session #when a non-quota retryable session.error fires #then the hook defers same-model retry to the manager (no scheduleSameModelRetry)", async () => {
    // given
    const sessionID = "session-bg-managed"
    const deps = createDeps()
    deps.sessionStates.set(sessionID, createFallbackState("openai/gpt-5.4"))
    const sameModelCalls: string[] = []
    const handler = createEventHandler(deps, createHelpers(sameModelCalls))
    rememberBackgroundTask(createManagedTask({ id: "task-bg-managed", sessionId: sessionID }))

    // when
    await handler({
      event: {
        type: "session.error",
        properties: {
          sessionID,
          model: "openai/gpt-5.4",
          error: { statusCode: 429, message: "Rate limit reached for requests" },
        },
      },
    })

    // then
    expect(sameModelCalls).toEqual([])
  })

  it("#given a terminal (cancelled) background task owns the session #when a non-quota retryable session.error fires #then the hook still schedules its own same-model retry", async () => {
    // given - the guard is scoped to RUNNING tasks: a cancelled/completed task
    // no longer has a manager retry owner, so the hook's same-model retry
    // must fire as before.
    const sessionID = "session-bg-cancelled"
    const deps = createDeps()
    deps.sessionStates.set(sessionID, createFallbackState("openai/gpt-5.4"))
    const sameModelCalls: string[] = []
    const handler = createEventHandler(deps, createHelpers(sameModelCalls))
    rememberBackgroundTask(createManagedTask({ id: "task-bg-cancelled", sessionId: sessionID, status: "cancelled" }))

    // when
    await handler({
      event: {
        type: "session.error",
        properties: {
          sessionID,
          model: "openai/gpt-5.4",
          error: { statusCode: 429, message: "Rate limit reached for requests" },
        },
      },
    })

    // then
    expect(sameModelCalls).toEqual([`schedule:${sessionID}:openai/gpt-5.4`])
  })

  it("#given no background task owns the session #when a non-quota retryable session.error fires #then the hook schedules its own same-model retry", async () => {
    // given
    const sessionID = "session-unmanaged"
    const deps = createDeps()
    deps.sessionStates.set(sessionID, createFallbackState("openai/gpt-5.4"))
    const sameModelCalls: string[] = []
    const handler = createEventHandler(deps, createHelpers(sameModelCalls))

    // when
    await handler({
      event: {
        type: "session.error",
        properties: {
          sessionID,
          model: "openai/gpt-5.4",
          error: { statusCode: 429, message: "Rate limit reached for requests" },
        },
      },
    })

    // then
    expect(sameModelCalls).toEqual([`schedule:${sessionID}:openai/gpt-5.4`])
  })
})

describe("createMessageUpdateHandler non-quota message.updated — background-managed sessions", () => {
  it("#given a running background task owns the session #when a non-quota retryable assistant error arrives via message.updated #then the hook defers same-model retry to the manager (no scheduleSameModelRetry)", async () => {
    // given
    const sessionID = "session-mu-bg-managed"
    const deps = createDeps()
    deps.sessionStates.set(sessionID, createFallbackState("openai/gpt-5.4"))
    const sameModelCalls: string[] = []
    const handler = createMessageUpdateHandler(deps, createHelpers(sameModelCalls))
    rememberBackgroundTask(createManagedTask({ id: "task-mu-bg-managed", sessionId: sessionID }))

    // when
    await handler({
      sessionID,
      info: {
        role: "assistant",
        model: "openai/gpt-5.4",
        error: { statusCode: 429, message: "Rate limit reached for requests" },
      },
    })

    // then
    expect(sameModelCalls).toEqual([`clear:${sessionID}`])
  })

  it("#given a terminal (cancelled) background task owns the session #when a non-quota retryable assistant error arrives via message.updated #then the hook still schedules its own same-model retry", async () => {
    // given - the guard is scoped to RUNNING tasks: a cancelled/completed task
    // no longer has a manager retry owner, so the hook's same-model retry
    // must fire as before.
    const sessionID = "session-mu-bg-cancelled"
    const deps = createDeps()
    deps.sessionStates.set(sessionID, createFallbackState("openai/gpt-5.4"))
    const sameModelCalls: string[] = []
    const handler = createMessageUpdateHandler(deps, createHelpers(sameModelCalls))
    rememberBackgroundTask(createManagedTask({ id: "task-mu-bg-cancelled", sessionId: sessionID, status: "cancelled" }))

    // when
    await handler({
      sessionID,
      info: {
        role: "assistant",
        model: "openai/gpt-5.4",
        error: { statusCode: 429, message: "Rate limit reached for requests" },
      },
    })

    // then
    expect(sameModelCalls).toEqual([`clear:${sessionID}`, `schedule:${sessionID}:openai/gpt-5.4`])
  })

  it("#given no background task owns the session #when a non-quota retryable assistant error arrives via message.updated #then the hook schedules its own same-model retry", async () => {
    // given
    const sessionID = "session-mu-unmanaged"
    const deps = createDeps()
    deps.sessionStates.set(sessionID, createFallbackState("openai/gpt-5.4"))
    const sameModelCalls: string[] = []
    const handler = createMessageUpdateHandler(deps, createHelpers(sameModelCalls))

    // when
    await handler({
      sessionID,
      info: {
        role: "assistant",
        model: "openai/gpt-5.4",
        error: { statusCode: 429, message: "Rate limit reached for requests" },
      },
    })

    // then
    expect(sameModelCalls).toEqual([`clear:${sessionID}`, `schedule:${sessionID}:openai/gpt-5.4`])
  })
})

describe("createSameModelRetryHelpers timer fire — background-managed sessions", () => {
  it("#given a same-model retry timer armed before the session became background-managed #when the timer fires #then dispatch is skipped and the backoff state is cleared (manager stays the single retry owner)", async () => {
    // given - covers the F3 race: the timer was armed while unmanaged, the
    // session then became owned by a running background task, and the timer
    // fires after the manager's liveness check.
    const clock = installRuntimeFallbackTestClock(0)
    const attempts = new Map<string, number>()
    const timeouts = new Map<string, ReturnType<typeof setTimeout>>()
    let dispatchCount = 0
    const helpers = createSameModelRetryHelpers(attempts, timeouts, async () => {
      dispatchCount += 1
      return { accepted: true, status: "dispatched" }
    })
    helpers.schedule("session-bg-fire", "openai/gpt-5.4", undefined)
    rememberBackgroundTask(createManagedTask({ id: "task-bg-fire", sessionId: "session-bg-fire" }))

    // when
    await clock.advanceBy(1_000)

    // then
    expect(dispatchCount).toBe(0)
    expect(attempts.has("session-bg-fire")).toBe(false)
    expect(timeouts.has("session-bg-fire")).toBe(false)
  })
})
