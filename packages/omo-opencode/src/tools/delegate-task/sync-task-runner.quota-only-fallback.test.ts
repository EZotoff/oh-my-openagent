/// <reference types="bun-types" />
import { describe, expect, mock, test } from "bun:test"
import { isProviderExhaustionFallbackEligible } from "@oh-my-opencode/model-core"
import { tmpdir } from "node:os"
import { runSyncTaskLoop } from "./sync-task-runner"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import type { FallbackEntry } from "../../shared/model-requirements"
import type { ExecutorContext, ParentContext } from "./executor-types"
import type { SyncTaskDeps } from "./sync-task-deps"
import type { DelegatedModelConfig, DelegateTaskArgs, ToolContextWithMetadata } from "./types"

// Non-quota retryable poll error — the 2026-12-07 incident class (concurrency
// throttle, NOT quota exhaustion; must NOT create a fallback session).
const NON_QUOTA_RETRYABLE_MESSAGE = "Rate limit reached for requests"
// Quota-exhaustion poll error (matches the runtime-fallback classifier regexes).
const QUOTA_MESSAGE = "Subscription quota exceeded. You can continue using free models."

const originalModel: DelegatedModelConfig = {
  providerID: "provider-a",
  modelID: "original-model",
}

const fallbackChain: FallbackEntry[] = [
  { model: "fallback-model-1", providers: ["provider-b"], variant: undefined },
]

const args: DelegateTaskArgs = {
  description: "test task",
  prompt: "test prompt",
  run_in_background: false,
  load_skills: [],
}

const toolContext: ToolContextWithMetadata = {
  sessionID: "ses_parent",
  messageID: "msg_parent",
  agent: "sisyphus",
  abort: new AbortController().signal,
}

function createRunnerInput(pollErrors: readonly string[]) {
  const createSyncSessionMock = mock(async () => ({ ok: true, sessionID: "ses_retry_1" }))
  const sendSyncPromptMock = mock(async () => null)
  const pollSyncSessionMock = mock(async () => pollErrors.shift() ?? null)
  const fetchSyncResultMock = mock(async () => ({ ok: true, textContent: "done" }))
  const deps: SyncTaskDeps = {
    createSyncSession: unsafeTestValue(createSyncSessionMock),
    sendSyncPrompt: unsafeTestValue(sendSyncPromptMock),
    pollSyncSession: unsafeTestValue(pollSyncSessionMock),
    fetchSyncResult: unsafeTestValue(fetchSyncResultMock),
    // Real classifier — proves the gate classifies real message shapes, not a mirror.
    isProviderExhaustionFallbackEligible,
  }
  const registerSyncSessionMock = mock(async () => {})
  const publishSyncMetadataMock = mock(async () => {})
  const cleanupRetrySessionMock = mock(() => {})
  const setSyncSessionIDMock = mock(() => {})

  const executorCtx = unsafeTestValue<ExecutorContext>({
    client: { session: {} },
    directory: tmpdir(),
    manager: undefined,
    sisyphusAgentConfig: undefined,
    syncPollTimeoutMs: undefined,
  })
  const parentContext: ParentContext = {
    sessionID: "ses_parent",
    messageID: "msg_parent",
    agent: "sisyphus",
    model: { providerID: "provider-a", modelID: "original-model" },
  }

  const result = runSyncTaskLoop({
    args,
    ctx: toolContext,
    executorCtx,
    parentContext,
    agentToUse: "sisyphus-junior",
    categoryModel: originalModel,
    fallbackChain,
    deps,
    sessionID: "ses_initial",
    spawnDepth: 1,
    taskId: "sync_test000",
    startTime: new Date(),
    syncPollTimeoutMs: undefined,
    systemContent: undefined,
    toastManager: undefined,
    modelInfo: undefined,
    registerSyncSession: registerSyncSessionMock,
    publishSyncMetadata: publishSyncMetadataMock,
    cleanupRetrySession: cleanupRetrySessionMock,
    setSyncSessionID: setSyncSessionIDMock,
  })

  return {
    result,
    mocks: {
      createSyncSessionMock,
      sendSyncPromptMock,
      fetchSyncResultMock,
      registerSyncSessionMock,
      publishSyncMetadataMock,
      cleanupRetrySessionMock,
      setSyncSessionIDMock,
    },
  }
}

describe("runSyncTaskLoop quota-only poll-error fallback gate (EZ-PATCH: quota-only-fallback-bg)", () => {
  test("non-quota retryable poll error (\"Rate limit reached for requests\") → no fallback session, pollError returned to parent", async () => {
    // when
    const { result, mocks } = createRunnerInput([NON_QUOTA_RETRYABLE_MESSAGE])
    const completion = await result

    // then
    expect(completion).toBe(NON_QUOTA_RETRYABLE_MESSAGE)
    expect(mocks.createSyncSessionMock).not.toHaveBeenCalled()
    expect(mocks.cleanupRetrySessionMock).not.toHaveBeenCalled()
    expect(mocks.registerSyncSessionMock).not.toHaveBeenCalled()
    expect(mocks.setSyncSessionIDMock).not.toHaveBeenCalled()
    expect(mocks.sendSyncPromptMock).toHaveBeenCalledTimes(1)
  })

  test("quota poll error (\"quota exceeded\") → fallback session created with next chain model (behavior unchanged)", async () => {
    // when: first poll fails with a quota error, second poll (retry session) succeeds
    const { result, mocks } = createRunnerInput([QUOTA_MESSAGE, ""])
    const completion = await result

    // then: original session cleaned up, retry session created with the chain's next model
    expect(mocks.cleanupRetrySessionMock).toHaveBeenCalledWith("ses_initial")
    expect(mocks.createSyncSessionMock).toHaveBeenCalledTimes(1)
    const createInput = mocks.createSyncSessionMock.mock.calls[0][1] as {
      categoryModel: DelegatedModelConfig
      parentSessionID: string
      agentToUse: string
    }
    expect(createInput.categoryModel.providerID).toBe("provider-b")
    expect(createInput.categoryModel.modelID).toBe("fallback-model-1")
    expect(createInput.parentSessionID).toBe("ses_parent")
    expect(mocks.registerSyncSessionMock).toHaveBeenCalledWith("ses_retry_1")
    expect(mocks.setSyncSessionIDMock).toHaveBeenCalledWith("ses_retry_1")

    // and: the retry session is re-prompted with the fallback model, then completes
    const promptInputs = mocks.sendSyncPromptMock.mock.calls.map((call) => call[1] as { categoryModel: DelegatedModelConfig | undefined })
    expect(promptInputs).toHaveLength(2)
    expect(promptInputs[1].categoryModel?.providerID).toBe("provider-b")
    expect(promptInputs[1].categoryModel?.modelID).toBe("fallback-model-1")
    expect(completion).toContain("done")
    expect(completion).toContain("fallback-model-1")
  })
})
