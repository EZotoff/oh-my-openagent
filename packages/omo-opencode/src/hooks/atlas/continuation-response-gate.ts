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
 * incident ses_e6bd7cff6ffeQE2D16rwYSVN1q). This gate assesses — at idle time,
 * once per injected directive — whether the target session actually responded
 * to the previous directive with dispatchable work:
 *
 * - **State change** (plan + boulder.json content hash) resets everything: an
 *   agent that edits the plan is making progress, however it spends its turns.
 * - A **no-op directive** is one after which the session tail shows no tangible
 *   tool activity (bash/edit/write). Tool rounds do not reset the no-op count —
 *   only a state change does — so alternating tool/no-tool degenerate rounds
 *   still accumulate. Ceiling: 4 no-op directives since the last state change.
 * - A **frozen directive** is one after which plan/boulder state is unchanged,
 *   regardless of tools. Ceiling: 6 frozen directives since the last state
 *   change (hard bound on loops that keep firing tools without ever moving
 *   plan state; generous enough for legitimate multi-round tasks).
 *
 * Reaching either ceiling stalls continuation as needs-operator (sticky until
 * plan change, same as the existing stall guard) and surfaces a toast.
 */

export const MAX_NO_OP_DIRECTIVES_SINCE_STATE_CHANGE = 4
export const MAX_FROZEN_DIRECTIVES_SINCE_STATE_CHANGE = 6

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
    // A read failure must never stall a session on its own: treat as activity
    // so the no-op counter does not accrue on infrastructure errors.
    log("[continuation-gate] Failed to read session messages for tool activity", {
      sessionID,
      error: error instanceof Error ? error.message : String(error),
    })
    return true
  }
}

/**
 * Assess the response to the last injected continuation directive. Must be
 * called at most once per directive (the `assessed` flag enforces this); a new
 * successful injection re-arms the gate via `noteContinuationDirectiveInjected`.
 */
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
  if (!last || last.assessed) {
    return "proceed"
  }
  last.assessed = true

  const stateHash = hashFileContents([input.planPath, input.boulderStatePath])
  if (last.stateHash !== stateHash) {
    sessionState.noOpContinuationsSinceStateChange = 0
    sessionState.frozenContinuationsSinceStateChange = 0
    return "proceed"
  }

  const toolsSinceLastDirective = await sessionHasTangibleToolActivitySince(
    input.client,
    input.sessionID,
    last.injectedAt,
  )

  sessionState.frozenContinuationsSinceStateChange =
    (sessionState.frozenContinuationsSinceStateChange ?? 0) + 1
  if (!toolsSinceLastDirective) {
    sessionState.noOpContinuationsSinceStateChange =
      (sessionState.noOpContinuationsSinceStateChange ?? 0) + 1
  }

  if (
    (sessionState.noOpContinuationsSinceStateChange ?? 0)
    >= MAX_NO_OP_DIRECTIVES_SINCE_STATE_CHANGE
  ) {
    log("[continuation-gate] Stalling continuation: no-op directives since last state change", {
      sessionID: input.sessionID,
      plan: input.planName,
      noOpContinuations: sessionState.noOpContinuationsSinceStateChange,
    })
    return "needs_operator"
  }

  if (
    (sessionState.frozenContinuationsSinceStateChange ?? 0)
    >= MAX_FROZEN_DIRECTIVES_SINCE_STATE_CHANGE
  ) {
    log("[continuation-gate] Stalling continuation: plan state frozen across directives", {
      sessionID: input.sessionID,
      plan: input.planName,
      frozenContinuations: sessionState.frozenContinuationsSinceStateChange,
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
    assessed: false,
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
