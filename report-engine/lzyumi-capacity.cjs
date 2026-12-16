"use strict";

const { lzyumiEndpoints } = require("./lzyumi-client.cjs");

const publicCodes = new Set(["1", "2", "6", "7", "8"]);

function retrySeconds(value, now) {
  if (typeof value !== "string" && typeof value !== "number") return;
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) {
    const seconds = Number(raw);
    if (Number.isSafeInteger(seconds)) return seconds;
    return;
  }
  const deadline = new Date(raw);
  if (Number.isFinite(+deadline) && deadline.toUTCString() === raw) {
    return Math.max(0, Math.ceil((+deadline - now) / 1000));
  }
}

// This measures traffic on the shared provider session. Browser events include
// requests initiated by the page itself, even if no caller awaits their data.
function createLzyumiCapacity({ baseUrl, enabled, now = Date.now, emit }) {
  const disabled = { observeBrowser() {}, direct: (_url, request) => request() };
  if (!enabled) return disabled;

  let endpoints;
  try { endpoints = lzyumiEndpoints(baseUrl); } catch { return disabled; }
  const operations = new Map([
    [endpoints.info.pathname, "history"],
    [endpoints.detail.pathname, "detail"],
    [endpoints.recent.pathname, "stats"],
  ]);
  const observed = new WeakSet();

  function begin(url, transport) {
    try {
      const target = new URL(url);
      if (target.origin !== endpoints.info.origin) return;
      const operation = operations.get(target.pathname);
      if (operation) return { operation, transport, startedAtMs: now() };
    } catch { /* Ignore unrelated and invalid requests. */ }
  }

  function finish(sample, ended, status, failed, headers, code) {
    try {
      const delay = retrySeconds(headers?.["retry-after"] ?? headers?.["Retry-After"], ended);
      const known = typeof code === "number" || typeof code === "string" ? String(code) : "";
      const event = {
        event: "ecl.lzyumi.request",
        ...sample,
        durationMs: Math.max(0, Math.round(ended - sample.startedAtMs)),
        status: Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0,
        failed,
        ...(publicCodes.has(known) ? { providerCode: known } : {}),
        ...(delay !== undefined ? { retryAfterSeconds: delay } : {}),
      };
      Promise.resolve(emit(event)).catch(() => {});
    } catch { /* Metrics must not change a provider result or retry. */ }
  }

  async function direct(url, request) {
    const sample = begin(url, "direct");
    if (!sample) return request();
    let response;
    try {
      response = await request();
      return response;
    } catch (error) {
      response = error?.response;
      throw error;
    } finally {
      finish(sample, now(), response?.status, !response, response?.headers, response?.data?.code);
    }
  }

  function observeBrowser(context) {
    if (observed.has(context)) return;
    observed.add(context);
    const pending = new WeakMap();
    context.on("request", request => {
      if (request.method() !== "GET") return;
      const sample = begin(request.url(), "browser");
      if (sample) pending.set(request, sample);
    });

    async function complete(request, failed) {
      const sample = pending.get(request);
      if (!sample) return;
      pending.delete(request);
      const ended = now();
      let status, headers, code;
      try {
        const response = await request.response();
        status = response?.status();
        headers = response?.headers();
        // Read the existing response after transfer. An error page, aborted
        // body or closing context must still count as an attempt.
        if (!failed && status >= 200 && status < 300) code = (await response.json())?.code;
      } catch { /* The body may not be available. */ }
      finish(sample, ended, status, failed, headers, code);
    }

    context.on("requestfinished", request => { void complete(request, false); });
    context.on("requestfailed", request => { void complete(request, true); });
  }

  return { observeBrowser, direct };
}

module.exports = { createLzyumiCapacity };
