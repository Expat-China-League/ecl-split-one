"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { setImmediate: drain } = require("node:timers/promises");
const { createLzyumiCapacity } = require("../lzyumi-capacity.cjs");

const baseUrl = "https://example.invalid/lzyumi/lol";
const info = baseUrl + "/info";
const detail = info + "/findOrderDetailInfoAll";
const stats = info + "/getPlayerRecentStat";
const privateQuery = "?openId=private-id&token=private-token";

function fixture(options = {}) {
  const events = [];
  const context = new EventEmitter();
  let time = Date.UTC(2026, 11, 16);
  const now = () => time;
  const advance = ms => { time += ms; };
  const observer = createLzyumiCapacity({ baseUrl, enabled: true, now, emit: event => events.push(event), ...options });
  observer.observeBrowser(context);

  function browser(url, { method = "GET", status = 200, headers = {}, code = 1, failed = false, json } = {}) {
    const request = { method: () => method, url: () => url, response: async () => failed ? null : response };
    const response = {
      request: () => request, url: () => url, status: () => status, headers: () => headers,
      json: json || (async () => ({ code, data: { name: "private-player" } })),
    };
    context.emit("request", request);
    advance(125);
    if (!failed) context.emit("response", response);
    context.emit(failed ? "requestfailed" : "requestfinished", request);
  }

  return { events, context, observer, browser, now, advance };
}

test("one browser sample per allowed request including automatic stats and repeated history attempts", async () => {
  const { events, context, observer, browser } = fixture();
  observer.observeBrowser(context);
  browser(info + privateQuery, { code: 7 });
  browser(info + privateQuery, { code: "1" });
  browser(detail + privateQuery, { status: 429, headers: { "retry-after": "37", "set-cookie": "private-cookie" } });
  browser(stats + privateQuery, { code: "private-code" });
  await drain();
  assert.equal(events.length, 4);
  for (const event of events) {
    assert.equal(event.event, "ecl.lzyumi.request");
    assert.equal(event.transport, "browser");
    assert.equal(event.durationMs, 125);
    assert.equal(event.failed, false);
  }
  assert.deepEqual(events.filter(e => e.operation === "history").map(e => e.providerCode).sort(), ["1", "7"]);
  const limited = events.find(e => e.operation === "detail");
  assert.equal(limited.status, 429);
  assert.equal(limited.retryAfterSeconds, 37);
  assert.equal(events.find(e => e.operation === "stats").status, 200);
  assert.doesNotMatch(JSON.stringify(events), /private-|example\.invalid|openId|set-cookie/i);
});

test("ignore other origins, unrelated paths, unsupported methods and malformed URLs", async () => {
  const { events, browser, observer } = fixture();
  for (const url of [info.replace("example.invalid", "example.invalid.other"), info + "/tokenIsSucc", detail + "More", "bad url"]) {
    browser(url);
    assert.equal(await observer.direct(url, async () => 42), 42);
  }
  browser(info, { method: "POST" });
  await drain();
  assert.deepEqual(events, []);
});

test("a failed transfer and malformed JSON are distinct from a provider throttle", async () => {
  const { browser, events } = fixture();
  browser(info, { failed: true });
  browser(stats, { json: async () => { throw new Error("private-body"); } });
  await drain();
  assert.equal(events.length, 2);
  assert.equal(events.find(e => e.failed).status, 0);
  assert.equal(events.find(e => !e.failed).status, 200);
  assert.doesNotMatch(JSON.stringify(events), /private-|providerCode|retryAfterSeconds/);
});

test("direct requests preserve results and errors, reporting only recognized codes and normalized delays", async () => {
  const { observer, advance, now, events } = fixture();
  const result = { status: 200, data: { code: "8", openId: "private-id" } };
  const unavailable = Object.assign(new Error("private-error"), {
    response: { status: 503, headers: { "Retry-After": new Date(now() + 10000).toUTCString(), cookie: "private-cookie" } },
  });
  const offline = new Error("private-network");
  assert.equal(await observer.direct(info + privateQuery, async () => result), result);
  await assert.rejects(observer.direct(detail, async () => { advance(1500); throw unavailable; }), e => e === unavailable);
  await assert.rejects(observer.direct(info, async () => { throw offline; }), e => e === offline);
  await drain();
  assert.equal(events.length, 3);
  assert.ok(events.every(e => e.transport === "direct"));
  assert.equal(events.find(e => e.status === 200).providerCode, "8");
  const busy = events.find(e => e.status === 503);
  assert.equal(busy.retryAfterSeconds, 9);
  assert.equal(busy.durationMs, 1500);
  assert.equal(busy.failed, false);
  assert.equal(events.find(e => e.status === 0).failed, true);
  assert.doesNotMatch(JSON.stringify(events), /private-|example\.invalid|openId|cookie|GMT/i);
});

test("disabled telemetry and failing emitters never change the provider call", async () => {
  for (const options of [{ enabled: false }, { emit: () => { throw Error(); } }, { emit: async () => { throw Error(); } }]) {
    const { observer, browser, events } = fixture(options);
    const result = { status: 200, data: { code: 1 } };
    let calls = 0;
    browser(info);
    assert.equal(await observer.direct(info, async () => { calls++; return result; }), result);
    await drain();
    assert.equal(calls, 1);
    assert.deepEqual(events, []);
  }
});
