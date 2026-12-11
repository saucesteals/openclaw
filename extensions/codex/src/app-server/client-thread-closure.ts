import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { defineCodexBuildState } from "../build-state.js";
import type { CodexAppServerClient } from "./client.js";
import { isJsonObject } from "./protocol.js";
import { CodexAppServerScopedRequestRejectedError } from "./rpc-error.js";

/**
 * Codex emits thread/closed only after the unloaded thread's shutdown_and_wait finishes,
 * and treats shutdown as slow only after 10s (app-server thread_lifecycle.rs,
 * unload_thread_without_subscribers). Live teardown with MCP servers takes about 2s.
 */
export const CODEX_THREAD_UNLOAD_CONFIRMATION_TIMEOUT_MS = 10_000;

const MAX_CLOSED_THREAD_RECEIPTS = 256;
const closureState = defineCodexBuildState("openclaw.codexAppServerClosedThreads", () => ({
  closedThreadsByClient: new WeakMap<CodexAppServerClient, Set<string>>(),
  observedClients: new WeakSet<CodexAppServerClient>(),
}))();

function recordCodexAppServerThreadClosed(client: CodexAppServerClient, threadId: string): void {
  const receipts = closureState.closedThreadsByClient.get(client) ?? new Set<string>();
  receipts.delete(threadId);
  receipts.add(threadId);
  while (receipts.size > MAX_CLOSED_THREAD_RECEIPTS) {
    receipts.delete(receipts.values().next().value!);
  }
  closureState.closedThreadsByClient.set(client, receipts);
}

export function ensureCodexAppServerThreadClosureTracking(client: CodexAppServerClient): void {
  if (closureState.observedClients.has(client)) {
    return;
  }
  closureState.observedClients.add(client);
  client.addNotificationHandler((notification) => {
    const params = notification.params;
    const threadId =
      typeof params === "object" && params !== null && "threadId" in params
        ? params.threadId
        : undefined;
    if (notification.method === "thread/closed" && typeof threadId === "string") {
      recordCodexAppServerThreadClosed(client, threadId);
    }
  });
  client.addCloseHandler(() => closureState.closedThreadsByClient.delete(client));
}

export function clearCodexAppServerThreadClosed(
  client: CodexAppServerClient,
  threadId: string,
): void {
  closureState.closedThreadsByClient.get(client)?.delete(threadId);
}

export function wasCodexAppServerThreadClosed(
  client: CodexAppServerClient,
  threadId: string,
): boolean {
  return closureState.closedThreadsByClient.get(client)?.has(threadId) === true;
}

/** Observe shutdown before releasing a binding; unsubscribe alone only detaches it. */
export async function waitForCodexThreadUnload(params: {
  client: CodexAppServerClient;
  threadId: string;
  assertCurrent?: () => void;
  withCurrent?: (write: () => void) => Promise<void>;
  release: () => Promise<void>;
}): Promise<void> {
  const signal = AbortSignal.timeout(CODEX_THREAD_UNLOAD_CONFIRMATION_TIMEOUT_MS);
  const completion = Promise.withResolvers<void>();
  let unloaded = wasCodexAppServerThreadClosed(params.client, params.threadId);
  const confirm = () => {
    unloaded = true;
    completion.resolve();
  };
  const stopWatching = params.client.addNotificationHandler((notification) => {
    if (
      notification.method === "thread/closed" &&
      isJsonObject(notification.params) &&
      notification.params.threadId === params.threadId
    ) {
      confirm();
    }
  });
  const stopExit = params.client.addTransportExitHandler(confirm);
  try {
    await params.release();
    if (!unloaded) {
      try {
        // An idle owner may have unloaded before observation started. Only the
        // idempotent notLoaded response proves shutdown in that case.
        const response = await params.client.request(
          "thread/unsubscribe",
          { threadId: params.threadId },
          { signal, assertCurrent: params.assertCurrent, withCurrent: params.withCurrent },
        );
        if (isJsonObject(response) && response.status === "notLoaded") {
          confirm();
        }
      } catch (error) {
        if (!unloaded || error instanceof CodexAppServerScopedRequestRejectedError) {
          throw error;
        }
      }
    }
    if (!unloaded) {
      await racePromiseWithAbortSignal(completion.promise, signal, (aborted) => aborted.reason);
    }
  } finally {
    stopWatching();
    stopExit();
  }
}
