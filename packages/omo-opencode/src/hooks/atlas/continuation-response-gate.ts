import type { PluginInput } from "@opencode-ai/plugin"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

import { normalizeSDKResponse } from "../../shared"
import { log } from "../../shared/logger"
import { isTangibleProgressTool } from "./tool-progress"
import type { SessionState } from "./types"

/**
 * Content-aware continuation gate (continuation-nudge redesign Layers 1/2/4).
 *
 * The boulder continuation hook used to gate only on `getPlanProgress`; it never
 * looked at the session it injects into, so a plan whose checkboxes the parser
 * could not count produced an unbounded directive loop (upstream #6233, local
 * incident ses_e6bd7cff6ffeQE2D16rwYSVN1q). This gate reads the session tail
 * and the plan/boulder state before every injection:
 *
 * - A **no-op round** is a continuation round after which the session shows no
 *   tangible tool activity (bash/edit/write) AND the plan+boulder state is
 *   unchanged. Two consecutive no-op rounds stall continuation as
 *   needs-operator (the agent's terminal replies must actually terminate the
 *   loop, not feed it).
 * - A **plan-frozen round** is a round after which the plan+boulder state is
 *   unchanged, regardless of tool activity. Three consecutive frozen rounds
 *   stall continuation too (hard cap: even successful-looking tool loops that
 *   never move plan state degrade to at most 3 wasted directives).
 */

export const MAX_CONSECUTIVE_NO_OP_CONTINUATIONS = 2
export const MAX_CONSECUTIVE_FROZEN_PLAN_CONTINUATIONS = 3

export type ContinuationGateVerdict = "proceed" | "needs_operator"

type SessionMessagesClient = {
  session: {
    messages: (input: { path: { id: string } }) => Promise<unknown>
  }
}

type SessionMessage = {
  id?: string
  role?: string
  info?: { time?: { created?: number } }
  parts?: Array<{ type?: string; tool?: string; state?: unknown }>
}

export function hashFileContents(paths: Array<string | null | undefined>): string {
  const hash = createHash("sha256")
  for (const path of paths) {
    if (!path) {
      hash.update("<missing>")
      continue
    }
    try {
      hash.update(readFileSync(path, "utf-8"))
    } catch {
      hash.update("<unreadable>")
    }
  }
  return hash.digest("hex")
}

export async function sessionHasTangibleToolActivitySince(
  client: SessionMessagesClient,
  sessionID: string,
  sinceMs: number,
): Promise<boolean> {
  try {
    const response = await client.session.messages({ path: { id: sessionID } })
    const messages = normalizeSDKResponse(response, [] as SessionMessage[], {
      preferResponseOnMissingData: true,
    })
    for (const message of messages) {
      const createdAt = message.info?.time?.created
      if (typeof createdAt !== "number" || createdAt < sinceMs) {
        continue
      }
      for (const part of message.parts ?? []) {
        if (part.type === "tool" && typeof part.tool === "string" && isTangibleProgressTool(part.tool)) {
          return true
        }
      }
    }
    return false
  } catch (error) {
    // A read failure must never gate an injection open or shut on its own:
    // treat as activity so the counters reset rather than falsely stalling.
    log("[continuation-gate] Failed to read session messages for tool activity", {
      sessionID,
      error: error instanceof Error ? error.message : String(error),
    })
    return true
  }
}

export async function assessContinuationResponse(input: {
  client: SessionMessagesClient
  sessionID: string
  sessionState: SessionState
  planPath: string | null
  boulderStatePath: string
  planName: string
}): Promise<ContinuationGateVerdict> {
  const { sessionState } = input
  const last = sessionState.lastContinuationDirective
  if (!last) {
    return "proceed"
  }

  const stateHash = hashFileContents([input.planPath, input.boulderStatePath])
  if (last.stateHash !== stateHash) {
    sessionState.consecutiveNoOpContinuations = 0
    sessionState.consecutivePlanFrozenContinuations = 0
    return "proceed"
  }

  const toolsSinceLastDirective = await sessionHasTangibleToolActivitySince(
    input.client,
    input.sessionID,
    last.injectedAt,
  )

  sessionState.consecutivePlanFrozenContinuations =
    (sessionState.consecutivePlanFrozenContinuations ?? 0) + 1
  if (toolsSinceLastDirective) {
    sessionState.consecutiveNoOpContinuations = 0
  } else {
    sessionState.consecutiveNoOpContinuations = (sessionState.consecutiveNoOpContinuations ?? 0) + 1
  }

  if ((sessionState.consecutiveNoOpContinuations ?? 0) >= MAX_CONSECUTIVE_NO_OP_CONTINUATIONS) {
    log("[continuation-gate] Stalling continuation: consecutive no-op rounds", {
      sessionID: input.sessionID,
      plan: input.planName,
      consecutiveNoOpContinuations: sessionState.consecutiveNoOpContinuations,
    })
    return "needs_operator"
  }

  if (
    (sessionState.consecutivePlanFrozenContinuations ?? 0)
    >= MAX_CONSECUTIVE_FROZEN_PLAN_CONTINUATIONS
  ) {
    log("[continuation-gate] Stalling continuation: plan state frozen across rounds", {
      sessionID: input.sessionID,
      plan: input.planName,
      consecutivePlanFrozenContinuations: sessionState.consecutivePlanFrozenContinuations,
    })
    return "needs_operator"
  }

  return "proceed"
}

export function noteContinuationDirectiveInjected(input: {
  sessionState: SessionState
  planPath: string | null
  boulderStatePath: string
}): void {
  input.sessionState.lastContinuationDirective = {
    injectedAt: Date.now(),
    stateHash: hashFileContents([input.planPath, input.boulderStatePath]),
  }
}

export async function showContinuationToast(
  client: PluginInput["client"],
  body: {
    title?: string
    message: string
    variant: "info" | "success" | "warning" | "error"
    duration?: number
  },
): Promise<void> {
  try {
    await client.tui.showToast({ body })
  } catch (error) {
    log("[continuation-gate] Failed to show continuation toast", {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
