"use strict";

const { LzyumiResponseError } = require("./lzyumi-client.cjs");

function isLzyumiSessionError(error) {
  return error instanceof LzyumiResponseError && String(error.code) === "6";
}

function shouldFallbackToLzyumiBrowser(error) {
  return error instanceof LzyumiResponseError && ["6", "8"].includes(String(error.code));
}

function summarizeLzyumiTokenStatus(response) {
  const code = response?.code == null ? null : String(response.code).slice(0, 32);
  const endTime = typeof response?.data?.endTime === "string"
    ? response.data.endTime.trim().slice(0, 64)
    : null;

  return {
    code,
    authenticated: code === "1" || code === "2",
    loginRequired: code === "6",
    providerFailure: code === "8",
    endTime,
  };
}

function waitForLzyumiHistoryPage(page, url, timeout) {
  const { origin, pathname } = new URL(url);
  return page.waitForFunction(
    (expected) => location.origin === expected.origin && location.pathname === expected.pathname
      && typeof window.findOrderSeleMe === "function" && typeof window.$ === "function",
    { origin, pathname },
    { timeout },
  );
}

async function warmLzyumiHistoryPage(page, url, timeout) {
  try {
    await waitForLzyumiHistoryPage(page, url, timeout);
  } catch (error) {
    if (error?.name !== "TimeoutError") throw error;

    // Keep the authenticated tab and share one timeout between navigation and readiness.
    const deadline = performance.now() + timeout;
    await page.goto(url, { waitUntil: "domcontentloaded", timeout });
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw error;
    await waitForLzyumiHistoryPage(page, url, remaining);
  }
}

function createSerializedOperationQueue() {
  let tail = Promise.resolve();

  return (operation) => {
    const current = tail.then(operation, operation);
    tail = current.catch(() => undefined);
    return current;
  };
}

function createSharedExclusiveOperationGate() {
  let exclusiveTail = Promise.resolve();
  const activeShared = new Set();

  const settle = (promise) => promise.then(
    () => undefined,
    () => undefined,
  );

  return {
    runShared(operation) {
      const current = exclusiveTail.then(operation);
      const tracked = settle(current);
      activeShared.add(tracked);
      tracked.finally(() => activeShared.delete(tracked));
      return current;
    },
    runExclusive(operation) {
      const current = Promise.all([exclusiveTail, ...activeShared]).then(operation);
      exclusiveTail = settle(current);
      return current;
    },
  };
}

async function withLzyumiSessionRecovery({
  operation,
  recoverSession,
  onRetry = () => {},
}) {
  try {
    return await operation();
  } catch (error) {
    if (!isLzyumiSessionError(error)) throw error;

    await onRetry(error);
    await recoverSession();
    return operation();
  }
}

module.exports = {
  createSharedExclusiveOperationGate,
  createSerializedOperationQueue,
  isLzyumiSessionError,
  shouldFallbackToLzyumiBrowser,
  summarizeLzyumiTokenStatus,
  waitForLzyumiHistoryPage,
  warmLzyumiHistoryPage,
  withLzyumiSessionRecovery,
};
