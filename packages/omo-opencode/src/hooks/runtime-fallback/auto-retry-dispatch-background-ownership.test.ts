import { afterEach, describe, expect, test } from "bun:test"

import { releaseAllPromptAsyncReservationsForTesting } from "../../shared/prompt-async-gate"
import { clearBackgroundTaskRegistryForTesting, rememberBackgroundTask } from "../../features/background-agent/task-registry"
import type { BackgroundTask } from "../../features/background-agent/types"
import { createAutoRetryHelpers } from "./auto-retry"
import { installRuntimeFallbackTestClock, restoreRuntimeFallbackTestClock } from "./test-timeout-clock.test-support"
import type { HookDeps, RuntimeFallbackPluginInput } from "./types"

const USER_MESSAGES_PAYLOAD = {
  data: [
    {
      info: { role: "user" },
      parts: [{ type: "text", text: "retry this" }],
    },
  ],
}

function createContext(promptCalls: { count: number }): RuntimeFallbackPluginInput {
  const session = {
    abort: async () => ({}),
    messages: async () => USER_MESSAGES_PAYLOAD,
    promptAsync: async () => {
      promptCalls.count += 1
      return {}
    },
    status: async () => ({ data: {} }),
  }
  return {
    client: {
      session,
      tui: {
        showToast: async () => ({}),
      },
    },
    directory: "/test/dir",
  }
}

function createDeps(promptCalls: { count: number }): HookDeps {
  return {
    ctx: createContext(promptCalls),
    config: {
      enabled: true,
      retry_on_errors: [429, 503, 529],
      max_fallback_attempts: 3,
      cooldown_seconds: 60,
      timeout_seconds: 0,
      notify_on_fallback: false,
      restore_primary_after_cooldown: false,
    },
    options: undefined,
    pluginConfig: undefined,
    sessionStates: new Map(),
    sessionLastAccess: new Map(),
    sessionRetryInFlight: new Set(),
    sessionAwaitingFallbackResult: new Set(),
    sessionFallbackTimeouts: new Map(),
    sessionStatusRetryKeys: new Map(),
    internallyAbortedSessions: new Set(),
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

async function flushMicrotasks(rounds = 40): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve()
  }
}

afterEach(() => {
  releaseAllPromptAsyncReservationsForTesting()
  restoreRuntimeFallbackTestClock()
  clearBackgroundTaskRegistryForTesting()
})

describe("createAutoRetryDispatcher dispatch-time background-task ownership (EZ-PATCH: quota-only-fallback-bg, F3-fix round-3)", () => {
  test("#given the same-model hook's message-history fetch is pending #when a background task acquires the session during the fetch #then the dispatch is aborted (no promptAsync, double-drive prevented)", async () => {
    // given
    const promptCalls = { count: 0 }
    const deps = createDeps(promptCalls)
    let messagesCalls = 0
    let resolveMessages: (payload: unknown) => void = () => {}
    const pendingMessages = new Promise<unknown>((resolve) => { resolveMessages = resolve })
    ;(deps.ctx.client.session as { messages: () => Promise<unknown> }).messages = () => {
      messagesCalls += 1
      return messagesCalls === 1 ? pendingMessages : Promise.resolve(USER_MESSAGES_PAYLOAD)
    }
    const helpers = createAutoRetryHelpers(deps)
    const sessionID = "session-bg-fetch-race"
    installRuntimeFallbackTestClock(0)

    // when - the timer's fire-time ownership check passed (no owner yet);
    // the awaited message-history fetch is in flight.
    const outcomePromise = helpers.autoRetryWithFallback(sessionID, "openai/gpt-5.4", undefined, "session.error.same-model")
    await flushMicrotasks(10)
    expect(messagesCalls).toBe(1)
    // a background resume acquires the session meanwhile
    rememberBackgroundTask(createManagedTask({ id: "task-bg-fetch-race", sessionId: sessionID }))
    resolveMessages(USER_MESSAGES_PAYLOAD)
    const outcome = await outcomePromise

    // then - dispatch-time gate aborts: no prompt submitted for the session
    expect(promptCalls.count).toBe(0)
    expect(outcome.accepted).toBe(false)
  })

  test("#given the first (defer) gate call reports the session active #when a background task acquires the session during that gate await #then the active-queue submission is aborted (no queued prompt)", async () => {
    // given
    const promptCalls = { count: 0 }
    const deps = createDeps(promptCalls)
    const sessionID = "session-bg-active-queue-race"
    let statusCalls = 0
    let resolveGateStatus: (payload: unknown) => void = () => {}
    const pendingGateStatus = new Promise<unknown>((resolve) => { resolveGateStatus = resolve })
    ;(deps.ctx.client.session as { status: () => Promise<unknown> }).status = () => {
      statusCalls += 1
      return statusCalls === 1 ? pendingGateStatus : Promise.resolve({ data: {} })
    }
    const helpers = createAutoRetryHelpers(deps)
    installRuntimeFallbackTestClock(0)

    // when
    const outcomePromise = helpers.autoRetryWithFallback(sessionID, "openai/gpt-5.4", undefined, "session.error.same-model")
    await flushMicrotasks(10)
    expect(statusCalls).toBe(1)
    // a background task acquires the session while the gate await is pending
    rememberBackgroundTask(createManagedTask({ id: "task-bg-active-queue-race", sessionId: sessionID }))
    // the gate reports the session ACTIVE — the current code would submit a
    // queued prompt for a session the manager now owns
    resolveGateStatus({ data: { [sessionID]: { type: "running" } } })
    const outcome = await outcomePromise

    // then - no queued prompt submitted for the manager-owned session
    expect(promptCalls.count).toBe(0)
    expect(outcome.accepted).toBe(false)
  })

  test("control: quota-path source with a background task registered during the fetch still dispatches (quota path byte-identical)", async () => {
    // given
    const promptCalls = { count: 0 }
    const deps = createDeps(promptCalls)
    let messagesCalls = 0
    let resolveMessages: (payload: unknown) => void = () => {}
    const pendingMessages = new Promise<unknown>((resolve) => { resolveMessages = resolve })
    ;(deps.ctx.client.session as { messages: () => Promise<unknown> }).messages = () => {
      messagesCalls += 1
      return messagesCalls === 1 ? pendingMessages : Promise.resolve(USER_MESSAGES_PAYLOAD)
    }
    const helpers = createAutoRetryHelpers(deps)
    const sessionID = "session-quota-control-race"
    installRuntimeFallbackTestClock(0)

    // when - quota-path source; the dispatch-time ownership gate must be
    // vacuous here (the quota dispatcher already guards with
    // isTaskManagedSession BEFORE entry).
    const outcomePromise = helpers.autoRetryWithFallback(sessionID, "openai/gpt-5.4", undefined, "session.error")
    await flushMicrotasks(10)
    expect(messagesCalls).toBe(1)
    rememberBackgroundTask(createManagedTask({ id: "task-quota-control-race", sessionId: sessionID }))
    resolveMessages(USER_MESSAGES_PAYLOAD)
    const outcome = await outcomePromise

    // then - the quota dispatch path is unchanged
    expect(promptCalls.count).toBe(1)
    expect(outcome.accepted).toBe(true)
  })
})
