const RANKED_VISIBILITY_CHECK = process.argv.includes("--ranked-visibility");
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env"), quiet: RANKED_VISIBILITY_CHECK });
require("dotenv").config({ quiet: RANKED_VISIBILITY_CHECK });

const fs = require("fs");
const path = require("path");
const axios = require("axios");
const { shouldRetryConfirmation } = require("./confirmation-utils.cjs");
const {
  RetryableReportDiscoveryError,
  isRetryableReportDiscoveryError,
} = require("./report-retry.cjs");
const {
  LzyumiResponseError,
  assertLzyumiDetailResponse,
  assertLzyumiHistoryResponse,
  assertLzyumiRecentResponse,
  lzyumiDetailUrl: buildLzyumiDetailUrl,
  lzyumiInfoUrl: buildLzyumiInfoUrl,
  lzyumiRecentUrl: buildLzyumiRecentUrl,
} = require("./lzyumi-client.cjs");
const { startGameFinderBrokerServer } = require("./game-finder-broker-server.cjs");
const { GameFinderBrokerError } = require("./game-finder-broker.cjs");
const { createDeepwardRankedLookup, createDeepwardRequestGate, projectRanked } = require("./deepward-ranked-bridge.cjs");
const {
  bindNativeDetailResponse, createDeepwardRankedDetail, createDeepwardRankedMatchProofs, matchesNativeDetailUrl,
} = require("./deepward-ranked-detail.cjs");
const { observeRankedPerformance } = require("./deepward-performance.cjs");
const { createLzyumiCapacity } = require("./lzyumi-capacity.cjs");
const { processViewerRefreshJob } = require("./viewer-refresh-worker.cjs");
const { verifiedWorkerClient, workerRole } = require("./verified-facts.cjs");
const {
  mapWithConcurrency,
  retryProviderCode,
} = require("./async-utils.cjs");
const { collectLzyumiHistoryResponses } = require("./lzyumi-history.cjs");
const {
  classifyLzyumiDiscoveryResult,
  createDiscoveryRequestBudget,
  createProviderPressureCooldown,
  detailParticipantMatchesExpectedIdentity,
  findBoundedLzyumiMatch,
  formatIncompleteLzyumiDiscovery,
  formatNon5v5LzyumiDiscovery,
  sourceMatchesExpectedIdentity,
} = require("./lzyumi-discovery.cjs");
const { findFirstRecentGameSource } = require("./report-sources.cjs");
const {
  initializeFeatureFlagProvider,
  resolveBooleanFeatureFlag,
} = require("./feature-flags.cjs");
const {
  classifyLzyumiLookupFailure,
  discoveryErrorTerminal,
  recordLzyumiDiscoveryEvent,
} = require("./operational-telemetry.cjs");
const {
  createSharedExclusiveOperationGate,
  createSerializedOperationQueue,
  shouldFallbackToLzyumiBrowser,
  summarizeLzyumiTokenStatus,
  waitForLzyumiHistoryPage,
  warmLzyumiHistoryPage,
  withLzyumiSessionRecovery,
} = require("./lzyumi-session.cjs");
const {
  candidatesCsv,
  classifyCandidate,
  customGameEvidence,
  mergeDetailVariants,
  normalizeDiscoveryPlayers,
  parseLzyumiGameTime,
  selectGameFinderCandidates,
} = require("./backfill-discovery.cjs");

const SITE_URL = process.env.ECL_SITE_URL || "https://eclchina.lol";
const REPORT_ENGINE_SECRET = process.env.ECL_REPORT_ENGINE_SECRET || process.env.ECL_JOB_SECRET || process.env.ECL_KOOK_BOT_SECRET;
const KOOK_BOT_TOKEN = process.env.KOOK_BOT_TOKEN;
const WORKER_ID = process.env.REPORT_ENGINE_WORKER_ID || "ecl-report-engine";
const POLL_MS = Number(process.env.REPORT_ENGINE_POLL_MS || 5000);
const LZYUMI_TIMEOUT_MS = Number(process.env.REPORT_ENGINE_LZYUMI_TIMEOUT_MS || 15000);
const LZYUMI_HISTORY_PAGE_TIMEOUT_MS = Math.max(45_000, LZYUMI_TIMEOUT_MS);
const FETCH_MODE = clean(process.env.REPORT_ENGINE_FETCH_MODE || "browser").toLowerCase();
const LZYUMI_MANUAL_LOGIN = process.argv.includes("--lzyumi-login-manual");
// An empty userDataDir gives the diagnostic its own disposable Playwright profile.
const LZYUMI_PROFILE_DIR = RANKED_VISIBILITY_CHECK ? "" : clean(process.env.REPORT_ENGINE_LZYUMI_PROFILE_DIR) ||
  path.join(__dirname, ".lzyumi-browser-profile");
const LZYUMI_WARMUP_MS = Number(process.env.REPORT_ENGINE_LZYUMI_WARMUP_MS || 2500);
const LZYUMI_HEADLESS = LZYUMI_MANUAL_LOGIN ? false : !["0", "false", "no", "off"].includes(
  clean(process.env.REPORT_ENGINE_LZYUMI_HEADLESS).toLowerCase(),
);
const LZYUMI_MANUAL_LOGIN_TIMEOUT_MS = Number(
  process.env.REPORT_ENGINE_LZYUMI_MANUAL_LOGIN_TIMEOUT_MS || 10 * 60 * 1000,
);
const BROWSER_EXECUTABLE_PATH = clean(process.env.REPORT_ENGINE_BROWSER_EXECUTABLE_PATH);
const LZYUMI_LOGIN_URL = clean(process.env.REPORT_ENGINE_LZYUMI_LOGIN_URL) || "https://l.lzyumi.top/login.html";
const LZYUMI_LOGIN_ID = clean(process.env.REPORT_ENGINE_LZYUMI_LOGIN_ID);
const LZYUMI_LOGIN_PASSWORD = clean(process.env.REPORT_ENGINE_LZYUMI_LOGIN_PASSWORD);
const LZYUMI_LOGIN_TARGET = clean(process.env.REPORT_ENGINE_LZYUMI_LOGIN_TARGET) || "PC";
const LZYUMI_TOKENSTR = clean(process.env.REPORT_ENGINE_LZYUMI_TOKENSTR);
const DEBUG_LZYUMI = !RANKED_VISIBILITY_CHECK && ["1", "true", "yes", "on"].includes(
  clean(process.env.REPORT_ENGINE_DEBUG_LZYUMI).toLowerCase(),
);
const PROXY_URL = clean(process.env.REPORT_ENGINE_PROXY_URL);
const PROXY_SERVER = clean(process.env.REPORT_ENGINE_PROXY_SERVER);
const PROXY_USERNAME = clean(process.env.REPORT_ENGINE_PROXY_USERNAME);
const PROXY_PASSWORD = clean(process.env.REPORT_ENGINE_PROXY_PASSWORD);
const LZYUMI_BASE = clean(process.env.REPORT_ENGINE_LZYUMI_BASE) || "https://l.lzyumi.top/lzyumi/lol";
const LZYUMI_REFERER = clean(process.env.REPORT_ENGINE_LZYUMI_REFERER) ||
  new URL("/vippc.html", LZYUMI_BASE).toString();
const WEGAME_COOKIE = clean(process.env.REPORT_ENGINE_WEGAME_COOKIE);
const WEGAME_BASE = clean(process.env.REPORT_ENGINE_WEGAME_BASE) ||
  "https://www.wegame.com.cn/api/v1/wegame.pallas.game.LolBattle";
const WEGAME_TIMEOUT_MS = Number(process.env.REPORT_ENGINE_WEGAME_TIMEOUT_MS || 15000);
const WEGAME_LOGIN_BY_QQ_URL = clean(process.env.REPORT_ENGINE_WEGAME_LOGIN_BY_QQ_URL) ||
  "https://www.wegame.com.cn/api/middle/clientapi/auth/login_by_qq";
const WEGAME_AUTH_MODE = clean(process.env.REPORT_ENGINE_WEGAME_AUTH_MODE || "auto").toLowerCase();
const WEGAME_REFRESH_MARGIN_MS = Number(process.env.REPORT_ENGINE_WEGAME_REFRESH_MARGIN_SECONDS || 60) * 1000;
const WEGAME_LIST_COUNT = Number(process.env.REPORT_ENGINE_WEGAME_LIST_COUNT || 8);
const MATCH_SOURCE = clean(process.env.REPORT_ENGINE_MATCH_SOURCE || (WEGAME_COOKIE ? "wegame" : "lzyumi")).toLowerCase();
const DEBUG_WEGAME = ["1", "true", "yes", "on"].includes(
  clean(process.env.REPORT_ENGINE_DEBUG_WEGAME).toLowerCase(),
);
const LZYUMI_FILTERS = [1, 2, 3, 4, 5, 6, 7, 8];
const INHOUSE_LABEL = "\u65b0\u6a21\u5f0f";
const LZYUMI_ALL_COUNT = Number(process.env.REPORT_ENGINE_LZYUMI_ALL_COUNT || 10);
const LZYUMI_HISTORY_CONCURRENCY = Number(process.env.REPORT_ENGINE_LZYUMI_HISTORY_CONCURRENCY || 2);
const LZYUMI_DETAIL_CONCURRENCY = Number(process.env.REPORT_ENGINE_LZYUMI_DETAIL_CONCURRENCY || 2);
const LZYUMI_CODE_7_RETRIES = Number(process.env.REPORT_ENGINE_LZYUMI_CODE_7_RETRIES || 2);
const LZYUMI_CODE_7_BACKOFF_MS = Number(process.env.REPORT_ENGINE_LZYUMI_CODE_7_BACKOFF_MS || 1000);
const LZYUMI_MALFORMED_RETRIES = Number(process.env.REPORT_ENGINE_LZYUMI_MALFORMED_RETRIES || 1);
const LZYUMI_DISCOVERY_MODE = clean(process.env.REPORT_ENGINE_LZYUMI_DISCOVERY_MODE || "legacy").toLowerCase();
const LZYUMI_HISTORY_REQUEST_LIMIT = Number(process.env.REPORT_ENGINE_LZYUMI_HISTORY_REQUEST_LIMIT || 8);
const LZYUMI_DETAIL_REQUEST_LIMIT = Number(process.env.REPORT_ENGINE_LZYUMI_DETAIL_REQUEST_LIMIT || 4);
const LZYUMI_PRESSURE_COOLDOWN_MS = Number(process.env.REPORT_ENGINE_LZYUMI_PRESSURE_COOLDOWN_MS || 60_000);
const CHINA_STATS_BROKER_SECRET = clean(process.env.CHINA_STATS_BROKER_SECRET);
const CHINA_STATS_BROKER_PORT = Number(process.env.PORT || process.env.CHINA_STATS_BROKER_PORT || 3000);
const DEEPWARD_RANKED_SECRET = clean(process.env.REPORT_ENGINE_DEEPWARD_RANKED_SECRET);
const DEEPWARD_DETAIL_SECRET = clean(process.env.REPORT_ENGINE_DEEPWARD_DETAIL_SECRET);
const REPORT_CANDIDATE_LIMIT = Number(process.env.REPORT_ENGINE_CANDIDATE_LIMIT || 24);
const REQUIRED_MATCHES = Number(process.env.REPORT_ENGINE_REQUIRED_MATCHES || 8);
const REPORT_GAME_EARLY_GRACE_MS = Number(process.env.REPORT_ENGINE_EARLY_GRACE_MINUTES || 10) * 60 * 1000;
const REPORT_GAME_LATE_WINDOW_MS = Number(process.env.REPORT_ENGINE_LATE_WINDOW_HOURS || 6) * 60 * 60 * 1000;

const CHINA_SERVERS = {
  1: "\u827e\u6b27\u5c3c\u4e9a",
  14: "\u9ed1\u8272\u73ab\u7470",
  31: "\u5ce1\u8c37\u4e4b\u5dc5",
  30: "\u7537\u7235\u9886\u57df",
  3: "\u7956\u5b89",
  4: "\u8bfa\u514b\u8428\u65af",
  16: "\u6055\u745e\u739b",
};

const LZYUMI_HEADERS = {
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.8,zh;q=0.7,nl;q=0.6",
  Referer: LZYUMI_REFERER,
  "Sec-CH-UA": '"Not=A?Brand";v="99", "Opera";v="135", "Chromium";v="151"',
  "Sec-CH-UA-Mobile": "?0",
  "Sec-CH-UA-Platform": '"Windows"',
  "Sec-Fetch-Dest": "empty",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Site": "same-origin",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36 OPR/135.0.0.0",
};

let browserContextPromise = null;
let browserPagePromise = null;
const browserSessionGate = createSharedExclusiveOperationGate();
const serializeBrowserPageFlow = createSerializedOperationQueue();
const lzyumiDiscoveryCooldown = createProviderPressureCooldown({
  cooldownMs: LZYUMI_PRESSURE_COOLDOWN_MS,
});
let championNamesPromise = null;
let wegameTicketState = null;
let wegameTicketPromise = null;
let gameFinderBrokerServer = null;
const INVISIBLE_CONTROL_PATTERN = /[\p{Cc}\p{Cf}]/gu;
const RIOT_KEY_SPACING_PATTERN = /[\s\p{Zs}\u1160\uFFA0]+/gu;

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

function lzyumiViewerRefreshEnabled() {
  return resolveBooleanFeatureFlag("lzyumi.viewer-refresh");
}

function gameFinderBrokerEnabled() {
  return resolveBooleanFeatureFlag("china-stats.broker");
}

function normalize(value) {
  return clean(value).normalize("NFKC").replace(INVISIBLE_CONTROL_PATTERN, "").toLowerCase();
}

function riotId(player) {
  const name = clean(player.riotName);
  const tag = clean(player.riotTag);
  return name && tag ? `${name}#${tag}` : name;
}

function splitRiotId(value) {
  const raw = normalize(value);
  const index = raw.lastIndexOf("#");
  if (index < 0) return { name: raw, tag: "" };
  return { name: raw.slice(0, index), tag: raw.slice(index + 1) };
}

function parseRiotId(value) {
  const raw = clean(value);
  const index = raw.lastIndexOf("#");
  if (index < 0) return { name: raw, tag: "" };
  return { name: raw.slice(0, index), tag: raw.slice(index + 1) };
}

function riotIdKey(name, tag) {
  const normalizedName = riotNameKey(name);
  const normalizedTag = normalize(tag).replace(/^#+/, "").replace(RIOT_KEY_SPACING_PATTERN, "");
  return normalizedName && normalizedTag ? `${normalizedName}#${normalizedTag}` : "";
}

function riotNameKey(name) {
  return normalize(name).replace(RIOT_KEY_SPACING_PATTERN, "");
}

function resolvedRiotIdMatches(resolvedName, riotName, riotTag) {
  const resolved = splitRiotId(resolvedName);
  return riotIdKey(resolved.name, resolved.tag) === riotIdKey(riotName, riotTag);
}

function detailRiotKeys(player) {
  return [player.nickNameStr, player.nickName].map(splitRiotId)
    .map((parts) => riotIdKey(parts.name, parts.tag))
    .filter(Boolean);
}

function detailNameKeys(player) {
  return [player.nickNameStr, player.nickName].map(splitRiotId)
    .map((parts) => riotNameKey(parts.name))
    .filter(Boolean);
}

function hasRiotTag(player) {
  return Boolean(normalize(player.riotTag).replace(/^#+/, "").replace(RIOT_KEY_SPACING_PATTERN, ""));
}

function detailPlayerMatches(player, detailPlayer) {
  const fullKey = riotIdKey(player.riotName, player.riotTag);
  if (fullKey && detailRiotKeys(detailPlayer).includes(fullKey)) return true;

  if (hasRiotTag(player)) return false;

  const nameKey = riotNameKey(player.riotName);
  return Boolean(nameKey && detailNameKeys(detailPlayer).includes(nameKey));
}

function reportEngineProxy() {
  if (PROXY_URL) {
    const parsed = new URL(PROXY_URL);
    const username = decodeURIComponent(parsed.username || "");
    const password = decodeURIComponent(parsed.password || "");
    parsed.username = "";
    parsed.password = "";

    return {
      server: parsed.toString().replace(/\/$/, ""),
      username,
      password,
    };
  }

  if (!PROXY_SERVER) return null;

  return {
    server: PROXY_SERVER,
    username: PROXY_USERNAME,
    password: PROXY_PASSWORD,
  };
}

function reportEngineProxyUrl() {
  if (PROXY_URL) return PROXY_URL;
  if (!PROXY_SERVER) return "";
  if (!PROXY_USERNAME && !PROXY_PASSWORD) return PROXY_SERVER;

  const parsed = new URL(PROXY_SERVER);
  parsed.username = PROXY_USERNAME;
  parsed.password = PROXY_PASSWORD;
  return parsed.toString();
}

function proxyLabel(proxy) {
  if (!proxy?.server) return "no proxy";
  try {
    const parsed = new URL(proxy.server);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "configured proxy";
  }
}

function nodeProxyAgent(proxyUrl = reportEngineProxyUrl()) {
  if (!proxyUrl) return null;

  const protocol = new URL(proxyUrl).protocol.toLowerCase();
  if (protocol.startsWith("socks")) {
    const { SocksProxyAgent } = require("socks-proxy-agent");
    return new SocksProxyAgent(proxyUrl);
  }

  const { ProxyAgent } = require("proxy-agent");
  return new ProxyAgent(proxyUrl);
}

function lzyumiResponseSummary(response) {
  if (!response || typeof response !== "object") {
    return { type: typeof response };
  }

  return {
    keys: Object.keys(response),
    publicInfo: response.publicInfo ?? null,
    hasBattleInfo: Boolean(response.battleInfo),
    hasBattleOpenId: Boolean(response.battleInfo?.openId),
    dataLength: Array.isArray(response.data) ? response.data.length : null,
    firstGame: response.data?.[0]?.gameId
      ? {
          gameId: response.data[0].gameId,
          title: clean(response.data[0].title).slice(0, 80),
          titleTime: clean(response.data[0].titleTime),
        }
      : null,
  };
}

function debugLzyumi(label, detail) {
  if (!DEBUG_LZYUMI) return;
  console.log(`[lzyumi-debug] ${label} ${JSON.stringify(detail)}`);
}

// Only long-running broker processes publish capacity events. Keep one-shot
// diagnostics and offline fixtures independent of production telemetry.
const capacityLog = event => console.log(JSON.stringify(event));
let capacity = createLzyumiCapacity({ enabled: false });

async function lzyumiFetchDirect(url) {
  const agent = nodeProxyAgent();
  const response = await capacity.direct(url, () => axios.get(url, {
    headers: LZYUMI_HEADERS,
    timeout: LZYUMI_TIMEOUT_MS,
    httpAgent: agent,
    httpsAgent: agent,
    proxy: false,
  }));
  return response.data;
}

async function debugConfiguredLzyumiTokenStatus() {
  if (!LZYUMI_TOKENSTR) {
    throw new Error("Missing REPORT_ENGINE_LZYUMI_TOKENSTR.");
  }

  const apiRoot = LZYUMI_BASE.replace(/\/+$/, "");
  const infoRoot = apiRoot.endsWith("/info") ? apiRoot : `${apiRoot}/info`;
  const url = new URL(`${infoRoot}/tokenIsSucc`);
  url.searchParams.set("lzyumitokenstrinfo", LZYUMI_TOKENSTR);

  let response;
  try {
    const agent = nodeProxyAgent();
    response = await axios.get(url.toString(), {
      headers: LZYUMI_HEADERS,
      timeout: LZYUMI_TIMEOUT_MS,
      httpAgent: agent,
      httpsAgent: agent,
      proxy: false,
    });
  } catch (error) {
    if (error?.response?.data && typeof error.response.data === "object") {
      const status = summarizeLzyumiTokenStatus(error.response.data);
      console.log(JSON.stringify({
        httpStatus: Number(error.response.status) || null,
        ...status,
      }, null, 2));
      return;
    }

    const transportCode = typeof error?.code === "string"
      ? error.code.slice(0, 32)
      : "unknown";
    throw new Error(
      `Lzyumi token-status transport failed (${transportCode}); no credential data was logged.`,
    );
  }

  console.log(JSON.stringify(summarizeLzyumiTokenStatus(response.data), null, 2));
}

function getBrowserContext() {
  if (!browserContextPromise) {
    const { chromium } = require("playwright");
    const proxy = reportEngineProxy();
    browserContextPromise = chromium.launchPersistentContext(LZYUMI_PROFILE_DIR, {
      headless: LZYUMI_HEADLESS,
      executablePath: BROWSER_EXECUTABLE_PATH || undefined,
      proxy: proxy?.server
        ? {
            server: proxy.server,
            username: proxy.username || undefined,
            password: proxy.password || undefined,
          }
        : undefined,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
      ],
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
      userAgent: LZYUMI_HEADERS["User-Agent"],
      viewport: { width: 1365, height: 768 },
      extraHTTPHeaders: {
        Accept: LZYUMI_HEADERS.Accept,
        "Accept-Language": LZYUMI_HEADERS["Accept-Language"],
        "Sec-CH-UA": LZYUMI_HEADERS["Sec-CH-UA"],
        "Sec-CH-UA-Mobile": LZYUMI_HEADERS["Sec-CH-UA-Mobile"],
        "Sec-CH-UA-Platform": LZYUMI_HEADERS["Sec-CH-UA-Platform"],
      },
    }).then(async (context) => {
      capacity.observeBrowser(context);
      await context.addInitScript(() => {
        Object.defineProperty(navigator, "webdriver", { get: () => undefined });
        Object.defineProperty(navigator, "languages", { get: () => ["zh-CN", "zh", "en-US", "en"] });
        Object.defineProperty(navigator, "plugins", { get: () => [1, 2, 3, 4, 5] });
      });
      return context;
    });
  }

  return browserContextPromise;
}

async function getBrowserPage() {
  if (!browserPagePromise) {
    browserPagePromise = getBrowserContext().then(async (context) => {
      const page = context.pages()[0] || await context.newPage();
      await page.goto(LZYUMI_REFERER, {
        waitUntil: "networkidle",
        timeout: LZYUMI_TIMEOUT_MS,
      }).catch(() => null);
      await page.waitForTimeout(LZYUMI_WARMUP_MS).catch(() => null);
      return page;
    });
  }

  return browserPagePromise;
}

async function resetBrowserSessionNow(reason) {
  debugLzyumi("browser-reset", { reason: reason || "unknown" });

  const context = await browserContextPromise?.catch(() => null);
  browserPagePromise = null;
  browserContextPromise = null;

  if (context) {
    await context.close().catch(() => null);
  }
}

async function resetBrowserSession(reason) {
  return browserSessionGate.runExclusive(() => resetBrowserSessionNow(reason));
}

async function lzyumiFetchBrowserOnce(url) {
  return browserSessionGate.runShared(async () => {
    const page = await getBrowserPage();
    return page.evaluate(
      async ({ requestUrl, timeoutMs }) => {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const response = await fetch(requestUrl, {
            headers: {
              Accept: "application/json, text/plain, */*",
            },
            credentials: "include",
            signal: controller.signal,
          });
          const text = await response.text();
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
          }
          return JSON.parse(text);
        } finally {
          clearTimeout(timeout);
        }
      },
      { requestUrl: url, timeoutMs: LZYUMI_TIMEOUT_MS },
    );
  });
}

async function lzyumiFetchPageFlowOnce({ nickname, openId, areaId, filter = 1, allCount = LZYUMI_ALL_COUNT, checkDeadline }) {
  const page = await getBrowserPage();
  await waitForLzyumiHistoryPage(page, LZYUMI_REFERER, LZYUMI_TIMEOUT_MS);
  checkDeadline?.();

  const responsePromise = page.waitForResponse(
    (response) => response.request().method() === "GET" && response.url().includes("/lzyumi/lol/info?"),
    { timeout: LZYUMI_TIMEOUT_MS },
  );

  await page.evaluate(
    ({ nicknameValue, openIdValue, areaIdValue, filterValue, allCountValue }) => {
      const setValue = (selector, value) => {
        const element = document.querySelector(selector);
        if (element) element.value = value;
      };

      setValue("#orderSku", nicknameValue);
      setValue("#allCount", String(allCountValue));
      setValue("#areaId", String(areaIdValue));
      setValue("#filter", String(filterValue));
      setValue("#seleMe", "1");
      window.findOrderSeleMe("", 0, Number(areaIdValue), openIdValue || "");
    },
    {
      nicknameValue: clean(nickname),
      openIdValue: clean(openId),
      areaIdValue: areaId || 1,
      filterValue: filter || 1,
      allCountValue: allCount || LZYUMI_ALL_COUNT,
    },
  );

  const response = await responsePromise;
  const text = await response.text();
  if (!response.ok()) {
    throw new Error(`HTTP ${response.status()}: ${text.slice(0, 200)}`);
  }

  const json = JSON.parse(text);
  debugLzyumi("page-flow-info", {
    status: response.status(),
    response: lzyumiResponseSummary(json),
  });
  return json;
}

async function lzyumiFetchPageFlow(input) {
  return serializeBrowserPageFlow(() =>
    browserSessionGate.runShared(() => lzyumiFetchPageFlowOnce(input)));
}

async function lzyumiDetailPageFlowOnce({ openId, gameId, areaId, verifiedBinding = false }) {
  const page = await getBrowserPage();
  const nativeQuery = { openId, gameId, areaId };
  const expectedUrl = verifiedBinding ? buildLzyumiDetailUrl({ baseUrl: LZYUMI_BASE, ...nativeQuery }) : null;
  await page.waitForFunction(
    () => typeof window.findOrderDetailInfoAll === "function",
    null,
    { timeout: LZYUMI_TIMEOUT_MS },
  );

  const responsePromise = page.waitForResponse(
    (response) => {
      if (response.request().method() !== "GET") return false;
      if (expectedUrl) return matchesNativeDetailUrl(response.url(), expectedUrl, nativeQuery);
      try {
        const url = new URL(response.url());
        return url.pathname.endsWith("/findOrderDetailInfoAll") &&
          url.searchParams.get("gameId") === String(gameId);
      } catch {
        return false;
      }
    },
    { timeout: LZYUMI_TIMEOUT_MS },
  );

  await page.evaluate(
    ({ openIdValue, gameIdValue, areaIdValue }) => {
      window.findOrderDetailInfoAll(
        openIdValue,
        gameIdValue,
        Number(areaIdValue),
        "",
        "",
      );
    },
    {
      openIdValue: clean(openId),
      gameIdValue: clean(gameId),
      areaIdValue: areaId || 1,
    },
  );

  const response = await responsePromise;
  const text = await response.text();
  if (!response.ok()) {
    throw new Error(`HTTP ${response.status()}: ${text.slice(0, 200)}`);
  }

  const json = JSON.parse(text);
  debugLzyumi("page-flow-detail", {
    status: response.status(),
    response: lzyumiResponseSummary(json),
  });
  if (!expectedUrl) return json;
  if (String(json?.code) !== "1") assertLzyumiDetailResponse(json);
  return bindNativeDetailResponse(json, response.url(), expectedUrl, nativeQuery);
}

async function lzyumiDetailPageFlow(input) {
  return serializeBrowserPageFlow(() =>
    browserSessionGate.runShared(() => lzyumiDetailPageFlowOnce(input)));
}

async function firstVisibleLocator(page, selector) {
  const locator = page.locator(selector);
  const count = await locator.count();
  for (let index = 0; index < count; index += 1) {
    const candidate = locator.nth(index);
    if (await candidate.isVisible().catch(() => false)) return candidate;
  }
  return null;
}

async function lzyumiLoginWithExclusiveAccess({ warmHistoryPage = false } = {}) {
  if (!LZYUMI_LOGIN_ID || !LZYUMI_LOGIN_PASSWORD) {
    throw new Error("Missing REPORT_ENGINE_LZYUMI_LOGIN_ID or REPORT_ENGINE_LZYUMI_LOGIN_PASSWORD.");
  }

  const loginOrigin = new URL(LZYUMI_LOGIN_URL).origin;
  let keepContext = false;
  try {
    const context = await getBrowserContext();
    const page = await context.newPage();
    await page.goto(LZYUMI_LOGIN_URL, {
      waitUntil: "domcontentloaded",
      timeout: LZYUMI_TIMEOUT_MS,
    });
    if (new URL(page.url()).origin !== loginOrigin) {
      throw new Error("Lzyumi login redirected to a different origin.");
    }

    const userInput = page.locator('input[type="text"]:visible, input:not([type]):visible').first();
    const passwordInput = page.locator('input[type="password"]:visible').first();
    await userInput.fill(LZYUMI_LOGIN_ID, { timeout: LZYUMI_TIMEOUT_MS });
    await passwordInput.fill(LZYUMI_LOGIN_PASSWORD, { timeout: LZYUMI_TIMEOUT_MS });

    // Wait for the token created by this login, including when recovering an old session.
    await page.evaluate(() => window.localStorage.removeItem("lzyumitokenstr"));
    const submit = page.locator('button[type="submit"]:visible, input[type="submit"]:visible, input[type="button"]:visible, button:visible').first();
    if (await submit.count()) {
      await submit.click({ timeout: LZYUMI_TIMEOUT_MS });
    } else {
      const target = page.getByText(LZYUMI_LOGIN_TARGET, { exact: true }).first();
      if (await target.isVisible()) await target.click({ timeout: LZYUMI_TIMEOUT_MS });
      else await passwordInput.press("Enter", { timeout: LZYUMI_TIMEOUT_MS });
    }
    await page.waitForFunction(() => Boolean(window.localStorage.getItem("lzyumitokenstr")), null, {
      timeout: LZYUMI_TIMEOUT_MS,
    });
    if (new URL(page.url()).origin !== loginOrigin || !(await lzyumiBrowserSessionIsAuthenticated(page))) {
      throw new Error("Lzyumi login did not establish an authenticated browser session.");
    }
    if (!RANKED_VISIBILITY_CHECK) console.log("Lzyumi browser session authenticated.");
    if (warmHistoryPage && new URL(LZYUMI_REFERER).origin === loginOrigin) {
      try {
        await warmLzyumiHistoryPage(page, LZYUMI_REFERER, LZYUMI_HISTORY_PAGE_TIMEOUT_MS);
        browserPagePromise = Promise.resolve(page);
        keepContext = true;
        if (!RANKED_VISIBILITY_CHECK) console.log("Lzyumi history page ready.");
      } catch (error) {
        if (RANKED_VISIBILITY_CHECK) throw error;
        recordViewerRefreshFailure("history-page-warmup", error);
      }
    }
  } catch {
    throw new Error("Lzyumi login did not establish an authenticated browser session.");
  } finally {
    if (!keepContext) await resetBrowserSessionNow("login-complete");
  }
}

async function lzyumiLogin(options) {
  return browserSessionGate.runExclusive(() => lzyumiLoginWithExclusiveAccess(options));
}

async function startConfiguredLzyumiSession() {
  if (FETCH_MODE === "direct" || LZYUMI_TOKENSTR || !LZYUMI_LOGIN_ID || !LZYUMI_LOGIN_PASSWORD) {
    return;
  }
  try {
    await lzyumiLogin({ warmHistoryPage: true });
  } catch {
    console.warn("Lzyumi browser startup login failed.");
  }
}

async function lzyumiBrowserSessionIsAuthenticated(page) {
  return page.evaluate(async () => {
    const token = window.localStorage?.getItem("lzyumitokenstr") || "";
    if (!token) return false;

    try {
      const url = new URL("/lzyumi/lol/info/tokenIsSucc", window.location.origin);
      url.searchParams.set("lzyumitokenstrinfo", token);
      const response = await fetch(url.toString(), {
        credentials: "include",
        headers: { Accept: "application/json, text/plain, */*" },
      });
      if (!response.ok) return false;
      const data = await response.json();
      return ["1", "2"].includes(String(data?.code));
    } catch {
      return false;
    }
  }).catch(() => false);
}

async function lzyumiManualLoginWithExclusiveAccess() {
  const page = await getBrowserPage();
  await page.goto(LZYUMI_LOGIN_URL, {
    waitUntil: "domcontentloaded",
    timeout: LZYUMI_TIMEOUT_MS,
  });

  console.log("Complete the Lzyumi login in the opened browser window.");
  const deadline = Date.now() + Math.max(60_000, LZYUMI_MANUAL_LOGIN_TIMEOUT_MS);
  while (Date.now() < deadline) {
    if (await lzyumiBrowserSessionIsAuthenticated(page)) {
      console.log("Lzyumi browser session authenticated.");
      await resetBrowserSessionNow("manual-login-complete");
      return;
    }
    await page.waitForTimeout(1000);
  }

  throw new Error("Timed out waiting for the manual Lzyumi login.");
}

async function lzyumiManualLogin() {
  return browserSessionGate.runExclusive(lzyumiManualLoginWithExclusiveAccess);
}

async function recoverLzyumiBrowserSession() {
  if (!LZYUMI_LOGIN_ID || !LZYUMI_LOGIN_PASSWORD) {
    await resetBrowserSession("provider-session-rejected");
    throw new Error(
      "Lzyumi rejected the browser session. Configure REPORT_ENGINE_LZYUMI_LOGIN_ID and " +
      "REPORT_ENGINE_LZYUMI_LOGIN_PASSWORD, then run node worker.js --lzyumi-login.",
    );
  }

  await lzyumiLogin({ warmHistoryPage: true });
}

async function browserTextFetch(url) {
  return browserSessionGate.runShared(async () => {
    await getBrowserPage().catch(() => null);
    const context = await browserContextPromise;
    const page = await context.newPage();

    try {
      const response = await page.goto(url, {
        waitUntil: "domcontentloaded",
        timeout: LZYUMI_TIMEOUT_MS,
      });
      const text = await page.locator("body").innerText({ timeout: 5000 }).catch(async () => page.content());
      return {
        ok: Boolean(response?.ok()),
        status: response?.status() || 0,
        text,
      };
    } finally {
      await page.close().catch(() => null);
    }
  });
}

async function directTextFetch(url) {
  const agent = nodeProxyAgent();
  const response = await axios.get(url, {
    headers: LZYUMI_HEADERS,
    timeout: LZYUMI_TIMEOUT_MS,
    httpAgent: agent,
    httpsAgent: agent,
    proxy: false,
    responseType: "text",
    transformResponse: [(data) => data],
  });
  return {
    ok: response.status >= 200 && response.status < 300,
    status: response.status,
    text: String(response.data || ""),
  };
}

function isEmptyLzyumiInfoResponse(url, response) {
  if (url && !url.includes("/lzyumi/lol/info?")) return false;
  if (!response || typeof response !== "object") return false;
  return (
    !response.battleInfo?.openId &&
    (!Array.isArray(response.data) || response.data.length === 0)
  );
}

async function lzyumiFetch(url) {
  if (FETCH_MODE === "direct") return lzyumiFetchDirect(url);

  try {
    return await lzyumiFetchBrowserOnce(url);
  } catch (error) {
    if (FETCH_MODE === "browser-strict") throw error;
    if (!RANKED_VISIBILITY_CHECK) console.warn(`Browser Lzyumi fetch failed, falling back to direct fetch: ${error.message || error}`);
    return lzyumiFetchDirect(url);
  }
}

function lzyumiInfoUrl({ nickname, openId, areaId, filter, allCount = LZYUMI_ALL_COUNT }) {
  const areaName = CHINA_SERVERS[areaId] || CHINA_SERVERS[1];
  return buildLzyumiInfoUrl({
    baseUrl: LZYUMI_BASE,
    nickname,
    openId,
    areaId,
    areaName,
    filter,
    allCount,
    sessionToken: LZYUMI_TOKENSTR,
  });
}

function lzyumiDetailUrl({ openId, gameId, areaId }) {
  return buildLzyumiDetailUrl({
    baseUrl: LZYUMI_BASE,
    openId,
    gameId,
    areaId,
    sessionToken: LZYUMI_TOKENSTR,
  });
}

function debugWeGame(label, detail) {
  if (!DEBUG_WEGAME) return;
  console.log(`[wegame-debug] ${label} ${JSON.stringify(detail)}`);
}

function requireWeGameCookie() {
  if (!WEGAME_COOKIE) {
    throw new Error("Missing REPORT_ENGINE_WEGAME_COOKIE.");
  }
}

function parseCookieHeader(header) {
  const cookies = {};
  for (const part of clean(header).split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return cookies;
}

function cookieHeaderFromObject(cookies) {
  return Object.entries(cookies)
    .filter(([, value]) => clean(value))
    .map(([key, value]) => `${key}=${value}`)
    .join("; ");
}

function cookiesFromSetCookie(setCookie) {
  const cookies = {};
  for (const header of setCookie || []) {
    const pair = String(header).split(";", 1)[0];
    const index = pair.indexOf("=");
    if (index <= 0) continue;
    cookies[pair.slice(0, index)] = pair.slice(index + 1);
  }
  return cookies;
}

function qqNumberFromUin(uin) {
  return clean(uin).replace(/^o/, "").replace(/^0+/, "");
}

function wegameSeedCookies() {
  requireWeGameCookie();
  return parseCookieHeader(WEGAME_COOKIE);
}

function shouldUseWeGameTicketRefresh(seedCookies) {
  if (WEGAME_AUTH_MODE === "static" || WEGAME_AUTH_MODE === "cookie") return false;
  if (WEGAME_AUTH_MODE === "ticket") return true;
  return Boolean(clean(seedCookies.p_uin) && clean(seedCookies.p_skey));
}

async function mintWeGameTicket(seedCookies) {
  const uin = clean(seedCookies.p_uin);
  const pskey = clean(seedCookies.p_skey);
  if (!uin || !pskey) {
    throw new Error("Missing p_uin or p_skey in REPORT_ENGINE_WEGAME_COOKIE; cannot refresh WeGame ticket.");
  }

  const agent = nodeProxyAgent();
  const response = await axios.post(
    WEGAME_LOGIN_BY_QQ_URL,
    {
      login_info: {
        qq_info_type: 6,
        uin: qqNumberFromUin(uin),
        sig: pskey,
        qqinfo_ext: [],
      },
      config_params: {
        lang_type: 0,
      },
      mappid: "10001",
      mcode: "",
      clienttype: "1000005",
    },
    {
      headers: {
        Accept: "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.8,zh;q=0.7,nl;q=0.6",
        "Content-Type": "application/json;charset=UTF-8",
        Cookie: WEGAME_COOKIE,
        Origin: "https://www.wegame.com.cn",
        Referer: "https://www.wegame.com.cn/",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36 OPR/136.0.0.0",
      },
      timeout: WEGAME_TIMEOUT_MS,
      httpAgent: agent,
      httpsAgent: agent,
      proxy: false,
    },
  );

  const data = response.data?.data || {};
  const mintedCookies = cookiesFromSetCookie(response.headers["set-cookie"]);
  if (!mintedCookies.tgp_ticket) {
    throw new Error(`WeGame login_by_qq did not return tgp_ticket: ${JSON.stringify(response.data)}`);
  }

  const now = Date.now();
  const refreshSeconds = Number(data.refresh_wt_span || 1800) || 1800;
  const expiresSeconds = Number(data.expires || 604800) || 604800;
  const refreshAt = now + Math.max(60, refreshSeconds - 60) * 1000;
  const expiresAt = now + Math.max(120, expiresSeconds) * 1000 - WEGAME_REFRESH_MARGIN_MS;
  const cookie = cookieHeaderFromObject({ ...seedCookies, ...mintedCookies });

  debugWeGame("ticket-refresh", {
    result: response.data?.code ?? data.error_code,
    expiresSeconds,
    refreshSeconds,
    setCookies: Object.keys(mintedCookies),
  });

  return {
    cookie,
    refreshAt: Math.min(refreshAt, expiresAt),
    expiresAt,
  };
}

async function wegameCookieForRequest() {
  const seedCookies = wegameSeedCookies();
  if (!shouldUseWeGameTicketRefresh(seedCookies)) return WEGAME_COOKIE;

  const now = Date.now();
  if (wegameTicketState?.cookie && now < wegameTicketState.refreshAt) {
    return wegameTicketState.cookie;
  }

  if (!wegameTicketPromise) {
    wegameTicketPromise = mintWeGameTicket(seedCookies)
      .then((ticket) => {
        wegameTicketState = ticket;
        return ticket;
      })
      .finally(() => {
        wegameTicketPromise = null;
      });
  }

  const ticket = await wegameTicketPromise;
  return ticket.cookie;
}

function isWeGameLoginExpired(data) {
  const code = Number(data?.result?.error_code ?? data?.data?.error_code ?? data?.code);
  return code === 8025004;
}

async function wegamePost(endpoint, payload, options = {}) {
  requireWeGameCookie();
  const agent = nodeProxyAgent();
  const cookie = await wegameCookieForRequest();
  const response = await axios.post(`${WEGAME_BASE}/${endpoint}`, payload, {
    headers: {
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.8,zh;q=0.7,nl;q=0.6",
      "Content-Type": "application/json;charset=UTF-8",
      Cookie: cookie,
      Origin: "https://www.wegame.com.cn",
      Referer: "https://www.wegame.com.cn/",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36 OPR/136.0.0.0",
    },
    timeout: WEGAME_TIMEOUT_MS,
    httpAgent: agent,
    httpsAgent: agent,
    proxy: false,
  });

  if (options.retry !== false && isWeGameLoginExpired(response.data)) {
    wegameTicketState = null;
    debugWeGame("login-expired-retry", { endpoint });
    return wegamePost(endpoint, payload, { retry: false });
  }

  debugWeGame(endpoint, {
    payload: endpoint === "SearchPlayer" ? payload : { ...payload, id: payload.id ? "[redacted]" : payload.id },
    result: response.data?.result,
  });
  return response.data;
}

function decodeWeGameName(value) {
  const raw = clean(value);
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function wegamePlayerIdentityKey(player) {
  const full = riotId(player);
  return clean(full) || clean(player.riotName) || clean(player.displayName);
}

async function findWeGamePlayerIdentity(player) {
  const areaId = player.chinaServerId || 1;
  const expectedKey = riotIdKey(player.riotName, player.riotTag);
  const searchName = wegamePlayerIdentityKey(player);
  const responses = [];

  if (searchName) {
    responses.push(await wegamePost("SearchPlayer", {
      nickname: searchName,
      tag: 0,
      page_size: 20,
      from_src: "lol_helper",
    }));
  }

  if (player.riotName && player.riotTag && searchName !== player.riotName) {
    responses.push(await wegamePost("SearchPlayer", {
      nickname: player.riotName,
      tag: 0,
      page_size: 50,
      from_src: "lol_helper",
    }));
  }

  for (const response of responses) {
    const candidates = Array.isArray(response?.players) ? response.players : [];
    const exact = candidates.find((candidate) => {
      const candidateKey = riotIdKey(player.riotName, String(candidate.tag_num || ""));
      return (!expectedKey || candidateKey === expectedKey) && Number(candidate.area) === Number(areaId);
    });
    if (exact?.openid) return exact;
  }

  const savedOpenId = clean(player.openId);
  if (savedOpenId) {
    return {
      openid: savedOpenId,
      area: areaId,
      tag_num: clean(player.riotTag) || null,
    };
  }

  return null;
}

function wegameGameTimeLabel(game) {
  const value = Number(game?.game_start_time);
  if (!Number.isFinite(value)) return "";
  const china = new Date(value + 8 * 60 * 60 * 1000);
  const month = String(china.getUTCMonth() + 1).padStart(2, "0");
  const day = String(china.getUTCDate()).padStart(2, "0");
  const hours = String(china.getUTCHours()).padStart(2, "0");
  const minutes = String(china.getUTCMinutes()).padStart(2, "0");
  return `${month}-${day} ${hours}:${minutes}`;
}

function adaptWeGameRecentGame(game) {
  const gameId = clean(game?.game_id || game?.gameId);
  return {
    ...game,
    gameId,
    titleTime: wegameGameTimeLabel(game),
    title: [
      game?.game_queue_id ? `queue ${game.game_queue_id}` : "WeGame match",
      game?.champion_id ? `champion ${game.champion_id}` : "",
      clean(game?.win),
    ].filter(Boolean).join(" | "),
    isWin: clean(game?.win).toLowerCase() === "win" ? 1 : 0,
  };
}

function adaptWeGamePlayerDetail(player) {
  const name = decodeWeGameName(player?.tagName || player?.name);
  const kills = Number(player?.championsKilled ?? player?.kills ?? 0) || 0;
  const deaths = Number(player?.numDeaths ?? player?.deaths ?? 0) || 0;
  const assists = Number(player?.assists ?? 0) || 0;
  const battleHonour = player?.battleHonour || {};

  return {
    ...player,
    nickName: name,
    nickNameStr: name,
    scoreInfo: `${kills}/${deaths}/${assists}`,
    scoreInfoNum: Number(player?.gameScore || 0) || undefined,
    detailChampionId: String(player?.championId ?? player?.originchampionId ?? ""),
    duanweiInfo: clean(player?.battleHonour?.gameLevel),
    wasMvp: String(battleHonour.isMvp || 0),
    wasSvp: String(battleHonour.isSvp || 0),
    openIdNow: clean(player?.openid),
    translateAreaId: Number(player?.translate_areaId || player?.original_area_id || 0) || undefined,
    totalDamageDealt: Number(player?.totalDamageToChampions ?? player?.totalDamageDealt ?? 0) || 0,
    echartsMap: {
      goldEarned: Number(player?.goldEarned || 0) || 0,
      totalDamageDealt: Number(player?.totalDamageToChampions ?? player?.totalDamageDealt ?? 0) || 0,
    },
  };
}

function adaptWeGameDetail(detail) {
  const battle = detail?.battle_detail || {};
  return {
    ...detail,
    code: detail?.result?.error_code ?? 1,
    message: detail?.result?.error_message || "success",
    data: {
      ...battle,
      gameType: battle.game_type,
      gameMode: battle.game_mode,
      teamDetails: battle.team_details || [],
      wgBattleDetailInfo: (battle.player_details || []).map(adaptWeGamePlayerDetail),
    },
  };
}

async function wegameGetBattleList({ openId, areaId, count = WEGAME_LIST_COUNT }) {
  const response = await wegamePost("GetBattleList", {
    account_type: 2,
    area: areaId,
    id: openId,
    count,
    filter: "",
    offset: 0,
    from_src: "lol_helper",
  });

  const games = (response?.battles || []).map(adaptWeGameRecentGame).filter((game) => game.gameId);
  return { response, games };
}

async function wegameGetBattleDetail({ openId, areaId, gameId }) {
  const response = await wegamePost("GetBattleDetail", {
    account_type: 2,
    area: areaId,
    id: openId,
    game_id: gameId,
    from_src: "lol_helper",
  });
  return adaptWeGameDetail(response);
}

async function fetchRecentGamesForPlayerViaWeGame(player) {
  const identity = await findWeGamePlayerIdentity(player);
  if (!identity?.openid) return null;

  const areaId = Number(identity.area || player.chinaServerId || 1) || 1;
  const { response, games } = await wegameGetBattleList({
    openId: identity.openid,
    areaId,
    count: WEGAME_LIST_COUNT,
  });

  if (!games.length) return null;

  return {
    source: "wegame",
    player,
    areaId,
    profile: {
      battleInfo: {
        openId: identity.openid,
        areaId,
        nameInfoNew: riotId(player),
        wegamePlayer: identity,
      },
      wegameSearch: identity,
      wegameBattleList: response,
    },
    openId: identity.openid,
    games,
  };
}

async function fetchRecentGamesForPlayerViaLzyumi(player, {
  allCount = LZYUMI_ALL_COUNT,
  filters = LZYUMI_FILTERS,
  requestBudget = null,
  strictIdentity = false,
  allowEmptyGames = false,
  verifiedProfile = null,
  lookupOrder = "default",
  onProviderPressure = () => {},
} = {}) {
  if (!LZYUMI_TOKENSTR && FETCH_MODE === "direct") {
    throw new Error(
      "Missing REPORT_ENGINE_LZYUMI_TOKENSTR while REPORT_ENGINE_FETCH_MODE=direct.",
    );
  }

  const areaId = player.chinaServerId || 1;
  const savedOpenId = clean(player.openId);
  const bareName = clean(player.riotName);
  const lookupNames = [bareName, riotId(player)].filter(Boolean);
  const useSavedOpenIdFirst = lookupOrder === "open-id-only" || lookupOrder === "open-id-then-name";
  const advanceOnNotFound = lookupOrder === "name-then-riot-id" || lookupOrder === "open-id-then-name";
  const attempts = savedOpenId && useSavedOpenIdFirst
    ? [{ nickname: "", openId: savedOpenId }]
    : savedOpenId
    ? [
        ...lookupNames.map((nickname) => ({ nickname, openId: "" })),
        // Lzyumi's own browser page searches by nickname first, then uses the resolved openId.
        // A stale saved openId can make an otherwise valid nickname lookup return "unknown".
        ...lookupNames.map((nickname) => ({ nickname, openId: savedOpenId })),
        { nickname: "", openId: savedOpenId },
      ]
    : lookupNames.map((nickname) => ({ nickname, openId: "" }));
  if (savedOpenId && lookupOrder === "open-id-then-name") {
    attempts.push(...lookupNames.map((nickname) => ({
      nickname, openId: "", requireResponseIdentity: true,
    })));
  }
  const seenAttempts = new Set();

  for (const attempt of attempts) {
    const attemptKey = `${attempt.nickname}::${attempt.openId}`;
    if (seenAttempts.has(attemptKey)) continue;
    seenAttempts.add(attemptKey);

    const runAttempt = (pageFlow = false) => collectLzyumiHistoryResponses({
      filters,
      // The provider page stores lookup state in shared DOM fields, so page-flow
      // requests must be serialized even when API history calls are concurrent.
      concurrency: pageFlow ? 1 : LZYUMI_HISTORY_CONCURRENCY,
      malformedRetries: LZYUMI_MALFORMED_RETRIES,
      resetBrowserSession,
      onMalformed: ({ attempt: retryAttempt, willRetry, responses: malformedResponses }) => {
        if (RANKED_VISIBILITY_CHECK) return;
        console.warn(`[lzyumi-history] incomplete response ${JSON.stringify({
          retryAttempt,
          willRetry,
          responses: malformedResponses,
        })}`);
      },
      fetchHistory: (filter) => retryProviderCode(() => {
        requestBudget?.consumeHistory();
        const request = pageFlow
          ? lzyumiFetchPageFlow({ ...attempt, areaId, filter, allCount, checkDeadline: requestBudget?.checkDeadline })
          : lzyumiFetch(lzyumiInfoUrl({ ...attempt, areaId, filter, allCount }));
        return request
          .then((response) => {
            requestBudget?.observeHistory?.(filter, response);
            const history = assertLzyumiHistoryResponse(response);
            debugLzyumi("info", {
              player: riotId(player) || clean(player.displayName),
              areaId,
              filter,
              base: LZYUMI_BASE,
              tokenSupplied: Boolean(LZYUMI_TOKENSTR),
              pageFlow,
              nicknameSupplied: Boolean(clean(attempt.nickname)),
              openIdSupplied: Boolean(clean(attempt.openId)),
              response: lzyumiResponseSummary(history),
            });
            return history;
          })
          .catch((error) => {
            // An explicit player miss leaves the remaining identity alternatives usable.
            if (advanceOnNotFound && error instanceof LzyumiResponseError && error.code === "2") return null;
            // Browser-session failures are infrastructure/authentication errors,
            // not evidence that a player has no match history.
            if (pageFlow || error instanceof LzyumiResponseError) throw error;
            debugLzyumi("info-error", {
              player: riotId(player) || clean(player.displayName),
              areaId,
              filter,
              base: LZYUMI_BASE,
              tokenSupplied: Boolean(LZYUMI_TOKENSTR),
              pageFlow,
              nicknameSupplied: Boolean(clean(attempt.nickname)),
              openIdSupplied: Boolean(clean(attempt.openId)),
              error: error.message || String(error),
            });
            return null;
          });
      }, {
        code: "7",
        retries: LZYUMI_CODE_7_RETRIES,
        baseDelayMs: LZYUMI_CODE_7_BACKOFF_MS,
        isMatch: (error) => error instanceof LzyumiResponseError && error.code === "7",
        onRetry: ({ attempt: retryAttempt, delayMs, error }) => {
          onProviderPressure(error);
          debugLzyumi("provider-busy-retry", {
            player: riotId(player) || clean(player.displayName),
            areaId,
            filter,
            retryAttempt,
            delayMs,
          });
        },
      }),
    });

    const runBrowserAttempt = () => withLzyumiSessionRecovery({
      operation: () => runAttempt(true),
      recoverSession: recoverLzyumiBrowserSession,
      onRetry: () => console.warn(
        "[lzyumi-session] provider rejected the browser session; refreshing it once.",
      ),
    });

    let usingPageFlow = !LZYUMI_TOKENSTR;
    let responses;
    if (usingPageFlow) {
      responses = await runBrowserAttempt();
    } else {
      try {
        responses = await runAttempt(false);
      } catch (error) {
        if (FETCH_MODE === "direct" || !shouldFallbackToLzyumiBrowser(error)) throw error;
        onProviderPressure(error);
        usingPageFlow = true;
        console.warn(
          "[lzyumi-session] configured API token was rejected; trying the authenticated browser session.",
        );
        responses = await runBrowserAttempt();
      }
    }
    const hasData = responses.some(
      (response) => response?.battleInfo?.openId || response?.data?.length,
    ) || Boolean(allowEmptyGames && clean(attempt.openId) && verifiedProfile && responses.length > 0);

    if (!hasData && !allowEmptyGames && responses.some((response) => isEmptyLzyumiInfoResponse("", response))) {
      await resetBrowserSession("empty-player-attempt");
      responses = usingPageFlow ? await runBrowserAttempt() : await runAttempt(false);
      debugLzyumi("player-attempt-retry", {
        player: riotId(player) || clean(player.displayName),
        nicknameSupplied: Boolean(clean(attempt.nickname)),
        openIdSupplied: Boolean(clean(attempt.openId)),
        hasData: responses.some((response) => response?.battleInfo?.openId || response?.data?.length),
      });
    }

    if (!hasData) continue;

    const responseProfile = responses.find((response) => response?.battleInfo?.openId);
    // A lookup by name can resolve a different player. Verify the returned identity itself.
    if (attempt.requireResponseIdentity && !responseProfile) continue;
    const profile = responseProfile || verifiedProfile;
    const expectedRiotKey = riotIdKey(player.riotName, player.riotTag);
    const resolvedName = clean(profile?.battleInfo?.nameInfoNew);

    if (expectedRiotKey && resolvedName && !resolvedRiotIdMatches(resolvedName, player.riotName, player.riotTag)) {
      debugLzyumi("identity-mismatch", {
        player: riotId(player) || clean(player.displayName),
        suppliedOpenId: Boolean(clean(attempt.openId)),
        resolvedName,
      });
      continue;
    }

    if (expectedRiotKey && !resolvedName && !clean(attempt.openId)) {
      debugLzyumi("identity-unverified", {
        player: riotId(player) || clean(player.displayName),
        suppliedOpenId: false,
      });
      continue;
    }

    const openId = clean(profile?.battleInfo?.openId) || attempt.openId;
    if ((strictIdentity || attempt.requireResponseIdentity) && !sourceMatchesExpectedIdentity({
      player,
      profile,
      openId,
      areaId,
      resolvedRiotIdMatches,
    })) continue;
    const gamesById = new Map();

    for (const response of responses) {
      for (const game of response?.data || []) {
        if (game?.gameId && !gamesById.has(game.gameId)) {
          gamesById.set(game.gameId, game);
        }
      }
    }

    if (openId && (gamesById.size > 0 || allowEmptyGames)) {
      return {
        player,
        areaId,
        profile: profile || { battleInfo: { openId } },
        openId,
        games: [...gamesById.values()],
      };
    }
  }

  return null;
}

async function fetchRecentGamesForPlayer(player) {
  if (MATCH_SOURCE !== "lzyumi" && WEGAME_COOKIE) {
    try {
      const source = await fetchRecentGamesForPlayerViaWeGame(player);
      if (source) return source;
      if (MATCH_SOURCE === "wegame") return null;
    } catch (error) {
      debugWeGame("fetch-player-error", {
        player: riotId(player) || clean(player.displayName),
        error: error.response?.data || error.message || String(error),
      });
      if (MATCH_SOURCE === "wegame") throw error;
    }
  }

  return fetchRecentGamesForPlayerViaLzyumi(player);
}

function matchRoster(players, detail) {
  const detailPlayers = detail?.data?.wgBattleDetailInfo || [];
  const matched = [];
  const missing = [];

  for (const player of players) {
    if (detailPlayers.some((detailPlayer) => detailPlayerMatches(player, detailPlayer))) {
      matched.push(player.displayName);
    } else {
      missing.push(player.displayName);
    }
  }

  return { matched, missing };
}

function detailPlayerMatchesVerified(player, detailPlayer) {
  return detailParticipantMatchesExpectedIdentity({
    player,
    detailPlayer,
  });
}

function matchVerifiedRoster(players, detail) {
  const detailPlayers = detail?.data?.wgBattleDetailInfo || [];
  const matched = [];
  const missing = [];

  for (const player of players) {
    if (detailPlayers.some((detailPlayer) => detailPlayerMatchesVerified(player, detailPlayer))) {
      matched.push(player.displayName);
    } else {
      missing.push(player.displayName);
    }
  }

  return { matched, missing };
}

function formatRosterMiss(rosterMatch) {
  const matchedCount = rosterMatch?.matched?.length || 0;
  const missing = Array.isArray(rosterMatch?.missing) ? rosterMatch.missing.filter(Boolean) : [];
  const parts = [`No matching inhouse found. Closest match was ${matchedCount}/10 players.`];

  if (missing.length) {
    parts.push(`Missing from closest match: ${missing.join(", ")}.`);
  }

  return parts.join(" ");
}

function rosterMatchWarning(rosterMatch) {
  const matchedCount = rosterMatch?.matched?.length || 0;
  const missing = Array.isArray(rosterMatch?.missing) ? rosterMatch.missing.filter(Boolean) : [];

  if (matchedCount >= 10 || !missing.length) return "";

  return [
    `Roster Match: ${matchedCount}/10 players`,
    `Missing from match detail: ${missing.join(", ")}`,
  ].join("\n");
}

function parseGameTime(game, sessionCreatedAt) {
  const raw = `${game.titleTime || ""} ${game.title || ""}`;
  const match = raw.match(/(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!match) return null;

  const reference = new Date(sessionCreatedAt);
  const referenceChina = new Date(reference.getTime() + 8 * 60 * 60 * 1000);
  const candidate = new Date(Date.UTC(
    referenceChina.getUTCFullYear(),
    Number(match[1]) - 1,
    Number(match[2]),
    Number(match[3]) - 8,
    Number(match[4]),
    Number(match[5] || 0),
  ));

  return Number.isNaN(candidate.getTime()) ? null : candidate;
}

function gameSortValue(game, sessionCreatedAt) {
  const gameTime = parseGameTime(game, sessionCreatedAt);
  if (!gameTime) return Number.MAX_SAFE_INTEGER;
  const delta = gameTime.getTime() - new Date(sessionCreatedAt).getTime();
  return Math.abs(delta) + (delta < 0 ? 24 * 60 * 60 * 1000 : 0);
}

function gameTimeWindowIssue(game, sessionCreatedAt) {
  const gameTime = parseGameTime(game, sessionCreatedAt);
  if (!gameTime) return "";

  const sessionTime = new Date(sessionCreatedAt);
  const delta = gameTime.getTime() - sessionTime.getTime();

  if (delta < -REPORT_GAME_EARLY_GRACE_MS) {
    return `closest candidate started ${Math.round(Math.abs(delta) / 60000)} minutes before the inhouse was created`;
  }

  if (delta > REPORT_GAME_LATE_WINDOW_MS) {
    return `closest candidate started ${Math.round(delta / 60000)} minutes after the inhouse was created`;
  }

  return "";
}

function candidateTimeLabel(game) {
  return clean(game?.titleTime) || clean(game?.title).replace(/<br>/g, " ") || "unknown time";
}

function formatCandidateSummary(candidate, sessionCreatedAt) {
  if (!candidate?.game) return "";

  const matched = candidate.rosterMatch?.matched?.length ?? 0;
  const missing = candidate.rosterMatch?.missing ?? [];
  const timeIssue = gameTimeWindowIssue(candidate.game, sessionCreatedAt);
  const parts = [
    `${candidateTimeLabel(candidate.game)}`,
    `${matched}/10 players`,
  ];

  if (timeIssue) parts.push(timeIssue);
  if (missing.length) parts.push(`missing ${missing.slice(0, 4).join(", ")}${missing.length > 4 ? "..." : ""}`);

  return parts.join(" - ");
}

async function loadChampionNames() {
  if (championNamesPromise) return championNamesPromise;

  championNamesPromise = (async () => {
    const localFiles = [
      path.join(__dirname, "champions.json"),
      path.join(__dirname, "..", "public", "lol", "champions", "champions.json"),
    ];

    for (const file of localFiles) {
      try {
        const champions = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
        return new Map(champions.map((champion) => [String(champion.id), champion.name]));
      } catch {
        // Try the next source.
      }
    }

    try {
      const response = await axios.get(`${SITE_URL}/lol/champions/champions.json`, { timeout: 10000 });
      const champions = Array.isArray(response.data) ? response.data : [];
      return new Map(champions.map((champion) => [String(champion.id), champion.name]));
    } catch {
      return new Map();
    }
  })();

  return championNamesPromise;
}

async function summarizeReporter(job, detail, game, rosterMatch) {
  const championNames = await loadChampionNames();
  const reporter = job.reporter || {};
  const reporterOpenId = clean(reporter.openId);
  const detailPlayers = detail?.data?.wgBattleDetailInfo || [];
  const player =
    detailPlayers.find((entry) => reporterOpenId && entry.openIdNow === reporterOpenId) ||
    detailPlayers.find((entry) => detailPlayerMatches(reporter, entry));

  const result = String(player?.win || "").toLowerCase();
  const outcome = ["1", "true", "win"].includes(result)
    ? "Win"
    : ["0", "false", "fail", "loss", "lose"].includes(result)
      ? "Loss"
      : "Unknown";
  const champion = championNames.get(String(player?.detailChampionId || "")) ||
    (player?.detailChampionId ? `Champion ${player.detailChampionId}` : "Champion unavailable");
  const kda = clean(player?.scoreInfo) || "KDA unknown";
  const name = clean(player?.nickNameStr || player?.nickName) ||
    riotId(reporter) ||
    clean(reporter.displayName) ||
    "Reporter";
  const time = clean(game.titleTime) || clean(game.title) || "Unknown time";

  const warning = rosterMatchWarning(rosterMatch);
  return [
    "ECL Inhouse Report",
    "",
    `Match: ${job.session.gameLabel || "Ranked Inhouse"}`,
    `Game Time: ${time}`,
    `Reporter: ${name}`,
    `Result: ${outcome}`,
    `Champion: ${champion}`,
    `KDA: ${kda}`,
    ...(warning ? ["", warning] : []),
    "",
    "Submit this result?",
    "Type !yes to submit, or !no to cancel.",
  ].join("\n");
}

function cliValue(name, fallback = "") {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  return clean(process.argv[index + 1]) || fallback;
}

async function fetchDetailForSource(source, game, {
  beforeLzyumiRequest = () => {},
  onProviderPressure = () => {},
  validateDetail = assertLzyumiDetailResponse,
} = {}) {
  if (source?.source === "wegame") {
    return wegameGetBattleDetail({
      openId: source.openId,
      gameId: game.gameId,
      areaId: source.areaId,
    });
  }

  const detailInput = {
    openId: source.openId,
    gameId: game.gameId,
    areaId: source.areaId,
  };
  const fetchBrowserDetail = () => withLzyumiSessionRecovery({
    operation: async () => {
      beforeLzyumiRequest();
      return validateDetail(await lzyumiDetailPageFlow(detailInput));
    },
    recoverSession: recoverLzyumiBrowserSession,
    onRetry: () => console.warn(
      "[lzyumi-session] provider rejected the browser session during detail lookup; refreshing it once.",
    ),
  });

  if (!LZYUMI_TOKENSTR) {
    if (FETCH_MODE === "direct") {
      throw new Error(
        "Missing REPORT_ENGINE_LZYUMI_TOKENSTR while REPORT_ENGINE_FETCH_MODE=direct.",
      );
    }
    return fetchBrowserDetail();
  }

  try {
    beforeLzyumiRequest();
    const detail = await lzyumiFetch(lzyumiDetailUrl(detailInput));
    return validateDetail(detail);
  } catch (error) {
    if (FETCH_MODE === "direct" || !shouldFallbackToLzyumiBrowser(error)) throw error;
    onProviderPressure(error);
    console.warn(
      "[lzyumi-session] configured API token was rejected during detail lookup; " +
      "trying the authenticated browser session.",
    );
    return fetchBrowserDetail();
  }
}

async function fetchProviderRecentStats(openId, areaId) {
  const url = buildLzyumiRecentUrl({
    baseUrl: LZYUMI_BASE,
    openId,
    areaId,
    sessionToken: LZYUMI_TOKENSTR,
  });
  return retryProviderCode(
    () => lzyumiFetch(url).then(assertLzyumiRecentResponse),
    {
      code: "7",
      retries: LZYUMI_CODE_7_RETRIES,
      baseDelayMs: LZYUMI_CODE_7_BACKOFF_MS,
      isMatch: (error) => error instanceof LzyumiResponseError && error.code === "7",
    },
  );
}

function providerLookupPlayer(requestedRiotId, areaId, openId = null) {
  const { name, tag } = parseRiotId(requestedRiotId);
  return {
    displayName: name,
    riotName: name,
    riotTag: tag,
    chinaServerId: areaId,
    openId,
  };
}

async function lookupVerifiedProviderProfile({ riotId: requestedRiotId, areaId, lookupOrder = "default", requestBudget }) {
  const requestedPlayer = providerLookupPlayer(requestedRiotId, areaId);
  const profileSource = await fetchRecentGamesForPlayerViaLzyumi(requestedPlayer, {
    filters: [1],
    allCount: 20,
    allowEmptyGames: true,
    lookupOrder,
    requestBudget,
  });
  if (!profileSource?.profile || !profileSource.openId) {
    throw new GameFinderBrokerError("The provider could not verify the exact Riot ID.", {
      status: 404,
      code: "identity_not_found",
    });
  }

  const verifiedPlayer = { ...requestedPlayer, openId: profileSource.openId };
  if (!sourceMatchesExpectedIdentity({
    player: verifiedPlayer,
    profile: profileSource.profile,
    openId: profileSource.openId,
    areaId,
    resolvedRiotIdMatches,
  })) {
    throw new GameFinderBrokerError("The provider resolved a different player identity.", {
      status: 409,
      code: "identity_mismatch",
    });
  }

  return {
    resolvedRiotId: clean(profileSource.profile.battleInfo?.nameInfoNew),
    areaId,
    openId: profileSource.openId,
    profile: profileSource.profile,
  };
}

function recordViewerRefreshFailure(stage, error) {
  const code = String(error?.code ?? "");
  const timeout = error?.name === "TimeoutError";
  const timeoutMethod = timeout ? clean(error?.message).split(":", 1)[0] : "";
  const timeoutStages = { "page.goto": "provider-page", "page.waitForFunction": "provider-page", "page.waitForResponse": "provider-response" };
  console.warn(JSON.stringify({
    schemaVersion: 1,
    event: "ecl.lzyumi.viewer-refresh-failure",
    stage,
    failure: timeout ? "timeout" : classifyLzyumiLookupFailure(error),
    timeoutAt: Object.hasOwn(timeoutStages, timeoutMethod) ? timeoutStages[timeoutMethod] : undefined,
    code: /^(?:[0-9]{1,3}|identity_not_found|identity_mismatch)$/.test(code) ? code : undefined,
    reason: ["identity-mismatch", "malformed-history"].includes(error?.reason) ? error.reason : undefined,
  }));
}

async function loadViewerRefreshHistory({ riotId: requestedRiotId, areaId, openId, profile }) {
  const verifiedPlayer = providerLookupPlayer(requestedRiotId, areaId, openId);
  if (!sourceMatchesExpectedIdentity({
    player: verifiedPlayer,
    profile,
    openId,
    areaId,
    resolvedRiotIdMatches,
  })) {
    throw new GameFinderBrokerError("The provider resolved a different player identity.", {
      status: 409,
      code: "identity_mismatch",
    });
  }

  const fetchQueue = async (filter) => {
    const source = await fetchRecentGamesForPlayerViaLzyumi(verifiedPlayer, {
      filters: [filter],
      allCount: 20,
      strictIdentity: true,
      allowEmptyGames: true,
      verifiedProfile: profile,
      lookupOrder: "open-id-then-name",
    });
    if (!source) throw new LzyumiResponseError("Match history could not be verified.", null, { reason: "identity-mismatch" });
    return { code: 1, data: source.games };
  };
  const [solo, flex, recent] = await Promise.allSettled([
    fetchQueue(2),
    fetchQueue(3),
    fetchProviderRecentStats(openId, areaId),
  ]);
  const queueOutcome = (stage, outcome) => {
    if (outcome.status === "fulfilled") return { status: "available", value: outcome.value };
    recordViewerRefreshFailure(stage, outcome.reason);
    return { status: "unavailable" };
  };

  return {
    resolvedRiotId: clean(profile.battleInfo?.nameInfoNew),
    areaId,
    openId,
    recent: recent.status === "fulfilled"
      ? { status: "available", value: recent.value }
      : { status: "unavailable" },
    queues: {
      SOLO_DUO: queueOutcome("solo-duo", solo),
      FLEX: queueOutcome("flex", flex),
    },
  };
}

async function lookupViewerRefreshSnapshot(input) {
  const profile = await lookupVerifiedProviderProfile({ ...input, lookupOrder: "name-then-riot-id" });
  const history = await loadViewerRefreshHistory({
    riotId: profile.resolvedRiotId,
    areaId: profile.areaId,
    openId: profile.openId,
    profile: profile.profile,
  });
  return { ...profile, ...history, profile: profile.profile };
}

async function lookupDeepwardRanked({ riotId: requestedRiotId, areaId }, {
  deadline = performance.now() + 45_000,
  includePerformance = true,
  observeHistory,
} = {}) {
  const budget = createDiscoveryRequestBudget({ historyLimit: 8 });
  const checkDeadline = () => {
    if (performance.now() >= deadline) {
      throw new GameFinderBrokerError("The ranked lookup timed out.", { status: 504, code: "provider_timeout" });
    }
  };
  const requestBudget = {
    checkDeadline,
    observeHistory,
    consumeHistory() {
      checkDeadline();
      budget.consumeHistory();
    },
  };
  const performancePage = includePerformance && browserPagePromise ? await browserPagePromise.catch(() => null) : null;
  const readPerformance = performancePage ? observeRankedPerformance(performancePage, LZYUMI_REFERER, areaId) : null;
  try {
    const verified = await lookupVerifiedProviderProfile({
      riotId: requestedRiotId,
      areaId,
      lookupOrder: "name-then-riot-id",
      requestBudget,
    });
    const player = providerLookupPlayer(verified.resolvedRiotId, areaId, verified.openId);
    const histories = {};
    for (const [queue, filter] of [["SOLO_DUO", 2], ["FLEX", 3]]) {
      // Each populated history must independently verify the profile's exact identity.
      const source = await fetchRecentGamesForPlayerViaLzyumi(player, {
        filters: [filter],
        allCount: 20,
        strictIdentity: true,
        allowEmptyGames: true,
        lookupOrder: "open-id-then-name",
        requestBudget,
      });
      // A provider miss is not a verified empty history. Never borrow the profile's identity.
      histories[queue] = source?.profile ?? null;
    }
    return { profile: verified.profile, histories, performance: await readPerformance?.read(verified.openId) };
  } finally {
    readPerformance?.close();
  }
}

async function lookupDeepwardRankedDetail({ openId, gameId, areaId }, { deadline }) {
  let remaining = 2;
  function beforeLzyumiRequest() {
    if (performance.now() >= deadline || remaining === 0) {
      throw new GameFinderBrokerError("The ranked match request expired.", { status: 504, code: "provider_timeout" });
    }
    remaining -= 1;
  }
  if (FETCH_MODE !== "direct") {
    return withLzyumiSessionRecovery({
      operation: async () => {
        beforeLzyumiRequest();
        return lzyumiDetailPageFlow({ openId, gameId, areaId, verifiedBinding: true });
      },
      recoverSession: recoverLzyumiBrowserSession,
    });
  }
  return fetchDetailForSource({ openId, areaId }, { gameId }, { beforeLzyumiRequest });
}

async function findCustomGames({ riotId: requestedRiotId, areaId, targetDate, dayWindow }) {
  const profile = await lookupVerifiedProviderProfile({ riotId: requestedRiotId, areaId });
  const player = providerLookupPlayer(profile.resolvedRiotId, areaId, profile.openId);
  const source = await fetchRecentGamesForPlayerViaLzyumi(player, {
    filters: LZYUMI_FILTERS,
    allCount: 20,
    strictIdentity: true,
    allowEmptyGames: true,
    verifiedProfile: profile.profile,
    lookupOrder: "open-id-only",
  });
  if (!source) {
    throw new GameFinderBrokerError("The provider history could not be verified.", {
      status: 502,
      code: "provider_unavailable",
    });
  }

  const candidates = selectGameFinderCandidates(source.games, targetDate, dayWindow);
  const games = [];
  let failedDetails = 0;
  for (const game of candidates) {
    try {
      games.push({ game, detail: await fetchDetailForSource(source, game) });
    } catch {
      failedDetails += 1;
    }
  }

  return {
    resolvedRiotId: profile.resolvedRiotId,
    areaId,
    openId: profile.openId,
    profile: profile.profile,
    historyCount: source.games.length,
    detailsChecked: candidates.length,
    failedDetails,
    games,
  };
}

function startProviderBrokerIfEnabled() {
  const gameFinderEnabled = gameFinderBrokerEnabled();
  if (!gameFinderEnabled && !DEEPWARD_RANKED_SECRET && !DEEPWARD_DETAIL_SECRET) return null;
  if (gameFinderBrokerServer) return gameFinderBrokerServer;
  if (gameFinderEnabled && !CHINA_STATS_BROKER_SECRET) {
    throw new Error("CHINA_STATS_BROKER_SECRET is required when the Game Finder broker is enabled.");
  }
  const secrets = [DEEPWARD_RANKED_SECRET, DEEPWARD_DETAIL_SECRET, CHINA_STATS_BROKER_SECRET].filter(Boolean);
  if (new Set(secrets).size !== secrets.length) {
    throw new Error("The Deepward ranked, ranked detail, and Game Finder routes require distinct credentials.");
  }
  if (!Number.isInteger(CHINA_STATS_BROKER_PORT) || CHINA_STATS_BROKER_PORT < 1 || CHINA_STATS_BROKER_PORT > 65_535) {
    throw new Error("Game Finder broker port is invalid.");
  }
  const measure = !!(DEEPWARD_RANKED_SECRET || DEEPWARD_DETAIL_SECRET);
  if (measure) {
    capacity = createLzyumiCapacity({ enabled: true, baseUrl: LZYUMI_BASE, emit: capacityLog });
    capacityLog({ event: "ecl.lzyumi.capacity_ready" });
  }
  const runDeepwardRequest = createDeepwardRequestGate(Date.now, 8, measure ? capacityLog : undefined);
  const matchProofs = DEEPWARD_DETAIL_SECRET ? createDeepwardRankedMatchProofs() : undefined;
  gameFinderBrokerServer = startGameFinderBrokerServer({
    port: CHINA_STATS_BROKER_PORT,
    secret: CHINA_STATS_BROKER_SECRET,
    isEnabled: gameFinderBrokerEnabled,
    findCustomGames,
    searchDeepwardRanked: DEEPWARD_RANKED_SECRET ? createDeepwardRankedLookup({
      secret: DEEPWARD_RANKED_SECRET,
      lookupRanked: lookupDeepwardRanked,
      onVerifiedRanked: matchProofs?.remember,
      run: runDeepwardRequest,
    }) : undefined,
    searchDeepwardDetail: DEEPWARD_DETAIL_SECRET ? createDeepwardRankedDetail({
      secret: DEEPWARD_DETAIL_SECRET,
      lookupDetail: lookupDeepwardRankedDetail,
      matchProofs,
      async lookupHistory(query, { deadline }) {
        return projectRanked(await lookupDeepwardRanked(query, { deadline, includePerformance: false }), query);
      },
      run: runDeepwardRequest,
    }) : undefined,
  });
  return gameFinderBrokerServer;
}

function serveGameFinderBrokerOnly() {
  if (!gameFinderBrokerEnabled()) {
    throw new Error("CHINA_STATS_BROKER_ENABLED must be true in broker-only mode.");
  }
  if (DEEPWARD_RANKED_SECRET || DEEPWARD_DETAIL_SECRET) void startConfiguredLzyumiSession();
  startProviderBrokerIfEnabled();
}

function findDetailPlayerForSource(source, detail) {
  const detailPlayers = detail?.data?.wgBattleDetailInfo || [];
  const openId = clean(source.openId);
  if (openId) {
    const byOpenId = detailPlayers.find((entry) => entry.openIdNow === openId);
    if (byOpenId) return byOpenId;
  }

  return detailPlayers.find((entry) => {
    return detailPlayerMatches(source.player, entry);
  });
}

async function debugCheckPlayer() {
  const reporterFirstProbe = process.argv.includes("--check-reporter-first");
  const riot = cliValue("--check-reporter-first") || cliValue("--check-player") || cliValue("--wegame-check-player");
  const areaId = Number(cliValue("--area-id", "1")) || 1;
  const limit = Number(cliValue("--limit", "8")) || 8;
  const openId = cliValue("--open-id");
  const { name, tag } = parseRiotId(riot);

  if (!name && !openId) {
    throw new Error('Usage: node worker.js --check-player "Soul#67126" --area-id 1');
  }

  const player = {
    displayName: name || "Player",
    riotName: name,
    riotTag: tag || null,
    chinaServerId: areaId,
    openId: openId || null,
  };
  let source;
  if (reporterFirstProbe) {
    const fallbackPlayer = {
      displayName: "ECL Diagnostic Fallback",
      riotName: "ECLDiagnosticNoSuchPlayer",
      riotTag: "00000",
      chinaServerId: areaId,
      openId: null,
    };
    const lookup = await findFirstRecentGameSource({
      players: [player, fallbackPlayer],
      fetchSource: fetchRecentGamesForPlayer,
    });
    source = lookup.source;
    console.log(`Reporter-first probe checked ${lookup.checked} player(s) before selecting a source.`);
  } else {
    source = await fetchRecentGamesForPlayer(player);
  }

  if (!source) {
    console.log(`No recent ECL.GG games found for ${riot || name} on area ${areaId}.`);
    return;
  }

  const championNames = await loadChampionNames();
  const games = source.games.slice(0, limit);
  console.log(`Found ${source.games.length} recent game(s) for ${riot || name} via ${source.source || "lzyumi"}. Showing ${games.length}.`);

  for (const game of games) {
    try {
      const detail = await fetchDetailForSource(source, game);

      const detailPlayer = findDetailPlayerForSource(source, detail);
      const result = String(detailPlayer?.win || "").toLowerCase();
      const outcome = ["1", "true", "win"].includes(result)
        ? "Win"
        : ["0", "false", "fail", "loss", "lose"].includes(result)
          ? "Loss"
          : "Unknown";
      const champion = championNames.get(String(detailPlayer?.detailChampionId || "")) ||
        (detailPlayer?.detailChampionId ? `Champion ${detailPlayer.detailChampionId}` : "Champion unavailable");
      const kda = clean(detailPlayer?.scoreInfo) || "KDA unknown";
      const time = clean(game.titleTime) || clean(game.title) || "Unknown time";
      const title = clean(game.title).replace(/<br>/g, " ");
      console.log(`- ${time} | ${outcome} | ${champion} | ${kda} | ${title}`);
    } catch (error) {
      console.log(`- ${game.gameId}: detail lookup failed (${error.message || error})`);
    }
  }
}

function parseChinaDay(value, endOfDay = false) {
  const raw = clean(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new Error(`Expected a YYYY-MM-DD date, received ${raw || "an empty value"}.`);
  }
  const suffix = endOfDay ? "T23:59:59.999+08:00" : "T00:00:00.000+08:00";
  const parsed = new Date(`${raw}${suffix}`);
  if (!Number.isFinite(parsed.getTime())) throw new Error(`Invalid date: ${raw}.`);
  return parsed;
}

function chinaDateLabel(value = new Date()) {
  const china = new Date(value.getTime() + 8 * 60 * 60 * 1000);
  return `${china.getUTCFullYear()}-${String(china.getUTCMonth() + 1).padStart(2, "0")}-${String(china.getUTCDate()).padStart(2, "0")}`;
}

function loadDiscoveryConfig(filePath) {
  const resolved = path.resolve(filePath);
  const input = JSON.parse(fs.readFileSync(resolved, "utf8").replace(/^\uFEFF/, ""));
  return { resolved, input };
}

async function fetchDiscoveryDetail(entry) {
  let lastError = null;
  const variants = [];
  for (const source of entry.sources) {
    try {
      const detail = await retryProviderCode(
        () => fetchDetailForSource(source, entry.game),
        {
          code: "7",
          retries: LZYUMI_CODE_7_RETRIES,
          baseDelayMs: LZYUMI_CODE_7_BACKOFF_MS,
          isMatch: (error) => error instanceof LzyumiResponseError && error.code === "7",
        },
      );
      variants.push(detail);
      const merged = mergeDetailVariants(variants);
      if (merged.participantCount === 10) return merged.detail;
    } catch (error) {
      lastError = error;
    }
  }
  const merged = mergeDetailVariants(variants);
  if (merged.detail) return merged.detail;
  throw lastError || new Error("No participant source was available for match detail lookup.");
}

async function debugDiscoverInhouse() {
  if (!LZYUMI_TOKENSTR && FETCH_MODE === "direct") {
    throw new Error(
      "Historical discovery needs REPORT_ENGINE_LZYUMI_TOKENSTR in direct mode, " +
      "or an authenticated browser session in browser mode.",
    );
  }

  const configPath = cliValue("--players");
  if (!configPath) {
    throw new Error("Usage: node worker.js --discover-inhouse --players ./backfill-players.json --since 2026-10-18");
  }

  const { resolved: resolvedConfigPath, input } = loadDiscoveryConfig(configPath);
  const players = normalizeDiscoveryPlayers(input);
  const sinceLabel = cliValue("--since") || clean(input.since) || "2026-10-18";
  const untilLabel = cliValue("--until") || clean(input.until) || chinaDateLabel();
  const since = parseChinaDay(sinceLabel);
  const until = parseChinaDay(untilLabel, true);
  const allCount = Math.max(1, Number(cliValue("--all-count") || input.allCount || 100) || 100);
  const historyPrefilter = !process.argv.includes("--all-games") && input.historyPrefilter !== false;
  const knownGameIds = new Set([
    ...(Array.isArray(input.knownGameIds) ? input.knownGameIds : []),
    ...process.argv.filter((value, index, args) => args[index - 1] === "--known-game"),
  ].map((value) => clean(String(value))).filter(Boolean));
  const configuredExcludedGamesFile = clean(input.excludedGamesFile);
  const excludedGamesPath = configuredExcludedGamesFile
    ? path.resolve(path.dirname(resolvedConfigPath), configuredExcludedGamesFile)
    : path.join(__dirname, "ranked-inhouse-exclusions.json");
  const excludedGames = fs.existsSync(excludedGamesPath)
    ? JSON.parse(fs.readFileSync(excludedGamesPath, "utf8").replace(/^\uFEFF/, "")).excludedGames || []
    : [];
  const defaultOutput = path.join(path.dirname(resolvedConfigPath), `inhouse-discovery-${sinceLabel}-to-${untilLabel}`);
  const outputBase = path.resolve(cliValue("--output") || defaultOutput);

  console.log(`Discovering ECL custom games from ${sinceLabel} through ${untilLabel}.`);
  console.log(`Players: ${players.length}; history count per filter: ${allCount}; known IDs: ${knownGameIds.size}; tournament exclusions: ${excludedGames.length}.`);
  console.log(`History prefilter: ${historyPrefilter ? "localized custom-game label" : "disabled"}.`);

  const coverage = [];
  const gamesById = new Map();
  try {
    for (const [index, player] of players.entries()) {
      const label = riotId(player) || player.displayName;
      console.log(`[${index + 1}/${players.length}] Fetching player history...`);
      try {
        const source = await fetchRecentGamesForPlayerViaLzyumi(player, { allCount });
        if (!source) {
          coverage.push({ player: label, status: "NO_HISTORY", count: 0, oldest: null, newest: null });
          continue;
        }
        source.source = "lzyumi";
        const datedGames = source.games
          .map((game) => ({ game, time: parseLzyumiGameTime(game, since) }))
          .filter(({ time }) => time);
        const times = datedGames.map(({ time }) => time.getTime());
        coverage.push({
          player: label,
          status: "OK",
          count: source.games.length,
          oldest: times.length ? new Date(Math.min(...times)).toISOString() : null,
          newest: times.length ? new Date(Math.max(...times)).toISOString() : null,
        });

        for (const game of source.games) {
          const gameId = clean(game?.gameId);
          if (!gameId) continue;
          const gameTime = parseLzyumiGameTime(game, since);
          if (!knownGameIds.has(gameId) && (!gameTime || gameTime < since || gameTime > until)) continue;
          if (historyPrefilter && !knownGameIds.has(gameId) && !customGameEvidence(game, null).isCustomCandidate) continue;
          const existing = gamesById.get(gameId);
          if (existing) existing.sources.push(source);
          else gamesById.set(gameId, { game, sources: [source] });
        }
      } catch (error) {
        coverage.push({ player: label, status: "ERROR", count: 0, error: error.message || String(error) });
        console.error(`History lookup failed for player ${index + 1}: ${error.message || error}`);
      }
    }

    const entries = [...gamesById.values()];
    console.log(`Found ${entries.length} unique dated candidate game(s); loading details one at a time.`);
    const candidates = [];
    for (const [index, entry] of entries.entries()) {
      const gameId = clean(entry.game?.gameId) || "unknown";
      console.log(`[${index + 1}/${entries.length}] Match ${gameId}...`);
      try {
        const detail = await fetchDiscoveryDetail(entry);
        candidates.push(classifyCandidate({
          game: entry.game,
          detail,
          knownPlayers: players,
          since,
          until,
          knownGameIds,
          excludedGames,
        }));
      } catch (error) {
        candidates.push({
          gameId,
          gameTime: parseLzyumiGameTime(entry.game, since)?.toISOString() || null,
          title: clean(entry.game?.title) || null,
          titleTime: clean(entry.game?.titleTime) || null,
          knownGameId: knownGameIds.has(gameId),
          reviewStatus: knownGameIds.has(gameId) ? "REVIEW" : "ERROR",
          reasons: [`detail lookup failed: ${error.message || error}`],
          rosterMatchCount: 0,
          matchedPlayers: [],
          participants: [],
          gameType: null,
          gameMode: null,
          mapId: null,
          endOfGameResult: null,
          raw: { game: entry.game, detail: null },
        });
      }
    }

    candidates.sort((a, b) => String(a.gameTime || "").localeCompare(String(b.gameTime || "")));
    const discoveredIds = new Set(candidates.map((candidate) => candidate.gameId));
    const missingKnownGameIds = [...knownGameIds].filter((gameId) => !discoveredIds.has(gameId));
    const report = {
      generatedAt: new Date().toISOString(),
      readOnly: true,
      parameters: { since: since.toISOString(), until: until.toISOString(), allCount, playerCount: players.length, historyPrefilter },
      summary: {
        historiesOk: coverage.filter((item) => item.status === "OK").length,
        uniqueDatedGames: entries.length,
        highConfidence: candidates.filter((item) => item.reviewStatus === "HIGH_CONFIDENCE").length,
        needsReview: candidates.filter((item) => item.reviewStatus === "REVIEW").length,
        excluded: candidates.filter((item) => item.reviewStatus === "EXCLUDE").length,
        excludedNon5v5: candidates.filter((item) => item.reviewStatus === "EXCLUDE_NON_5V5").length,
        excludedTournament: candidates.filter((item) => item.reviewStatus === "EXCLUDE_TOURNAMENT").length,
        errors: candidates.filter((item) => item.reviewStatus === "ERROR").length,
        missingKnownGameIds,
      },
      coverage,
      candidates,
    };

    const jsonOutput = `${outputBase}.json`;
    const csvOutput = `${outputBase}.csv`;
    if (!process.argv.includes("--overwrite") && (fs.existsSync(jsonOutput) || fs.existsSync(csvOutput))) {
      throw new Error("Discovery output already exists. Choose a new --output path or pass --overwrite explicitly.");
    }
    fs.writeFileSync(jsonOutput, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    fs.writeFileSync(csvOutput, candidatesCsv(candidates), "utf8");
    console.log(`Wrote ${outputBase}.json`);
    console.log(`Wrote ${outputBase}.csv`);
    console.log(JSON.stringify(report.summary, null, 2));
  } finally {
    await resetBrowserSession("discovery-complete");
  }
}

async function debugPageCheckPlayer() {
  if (process.argv.includes("--lzyumi-login")) {
    await lzyumiLogin();
  }

  const riot = cliValue("--page-check-player");
  const areaId = Number(cliValue("--area-id", "1")) || 1;
  const filter = Number(cliValue("--filter", "1")) || 1;
  const limit = Number(cliValue("--limit", "8")) || 8;
  const openId = cliValue("--open-id");
  const { name, tag } = parseRiotId(riot);
  const nickname = name && tag ? `${name}#${tag}` : name;

  if (!nickname && !openId) {
    throw new Error('Usage: node worker.js --page-check-player "deebeedee#34323" --area-id 1');
  }

  const response = await lzyumiFetchPageFlow({
    nickname,
    openId,
    areaId,
    filter,
    allCount: Math.max(limit, LZYUMI_ALL_COUNT),
  });

  const summary = lzyumiResponseSummary(response);
  console.log(`Page-flow Lzyumi summary for ${riot || nickname || openId}:`);
  console.log(JSON.stringify(summary, null, 2));

  const games = Array.isArray(response.data) ? response.data.slice(0, limit) : [];
  for (const game of games) {
    const time = clean(game.titleTime) || clean(game.title) || "Unknown time";
    const title = clean(game.title).replace(/<br>/g, " ");
    console.log(`- ${game.gameId || "no-game-id"} | ${time} | ${title}`);
  }
}

function printTrace(label, result) {
  const lines = String(result.text || "")
    .split(/\r?\n/)
    .filter((line) => /^(ip|colo|loc|warp|gateway)=/.test(line));

  console.log(`${label}: HTTP ${result.status}`);
  console.log(lines.length ? lines.join("\n") : String(result.text || "").slice(0, 500));
}

async function debugProbeNetwork() {
  console.log(`Report Engine proxy: ${reportEngineProxyUrl() || "(none)"}`);

  const traceUrl = "https://www.cloudflare.com/cdn-cgi/trace";
  const directTrace = await directTextFetch(traceUrl).catch((error) => ({
    status: 0,
    text: error.message || String(error),
  }));
  printTrace("Node fetch", directTrace);

  const browserTrace = await browserTextFetch(traceUrl).catch((error) => ({
    status: 0,
    text: error.message || String(error),
  }));
  printTrace("Browser fetch", browserTrace);
}

async function findMatchingGameBounded(job) {
  const startedAt = Date.now();
  const players = job.session.players;
  const searchPlayers = [
    ...players.filter((player) => player.kookUserId === job.requestedByKookId),
    ...players.filter((player) => player.kookUserId !== job.requestedByKookId),
  ];
  const budget = createDiscoveryRequestBudget({
    historyLimit: LZYUMI_HISTORY_REQUEST_LIMIT,
    detailLimit: LZYUMI_DETAIL_REQUEST_LIMIT,
  });
  const failureClasses = { transport: 0, provider: 0, unknown: 0 };

  let terminalRecorded = false;
  const recordTerminal = ({ terminal, retryable, result }) => {
    terminalRecorded = true;
    recordLzyumiDiscoveryEvent({
      terminal,
      retryable,
      durationMs: Date.now() - startedAt,
      attempt: job.attempts,
      budget: result?.budget ?? budget.snapshot(),
      candidatesConsidered: result?.candidatesConsidered,
      sourcesChecked: result?.sourcesChecked,
      historyFailures: result?.historyFailures,
      detailFailures: result?.detailFailures,
      transportFailures: failureClasses.transport,
      providerFailures: failureClasses.provider,
      unknownFailures: failureClasses.unknown,
    });
  };

  let result;
  try {
    lzyumiDiscoveryCooldown.assertAvailable();
    result = await findBoundedLzyumiMatch({
      players: searchPlayers,
      filters: LZYUMI_FILTERS,
      historyConcurrency: LZYUMI_HISTORY_CONCURRENCY,
      budget,
      reportedGameIds: job.reportedGameIds,
      fetchHistory: (player, filter, requestBudget) => fetchRecentGamesForPlayerViaLzyumi(player, {
        filters: [filter],
        requestBudget,
        strictIdentity: true,
        onProviderPressure: (error) => lzyumiDiscoveryCooldown.record(error),
      }),
      fetchDetail: (source, game, requestBudget) => retryProviderCode(
        () => fetchDetailForSource(source, game, {
          beforeLzyumiRequest: () => requestBudget.consumeDetail(),
          onProviderPressure: (error) => lzyumiDiscoveryCooldown.record(error),
        }),
        {
          code: "7",
          retries: LZYUMI_CODE_7_RETRIES,
          baseDelayMs: LZYUMI_CODE_7_BACKOFF_MS,
          isMatch: (error) => error instanceof LzyumiResponseError && error.code === "7",
          onRetry: ({ error }) => lzyumiDiscoveryCooldown.record(error),
        },
      ),
      isInWindow: (game) => !gameTimeWindowIssue(game, job.session.createdAt),
      sortValue: (game) => gameSortValue(game, job.session.createdAt),
      matchRoster: (detail) => matchVerifiedRoster(players, detail),
      requiredMatches: REQUIRED_MATCHES,
      onLookupError: ({ stage, error, playerIndex, filter }) => {
        failureClasses[classifyLzyumiLookupFailure(error)] += 1;
        console.warn(`[lzyumi-discovery] ${stage} lookup failed ${JSON.stringify({
          playerIndex,
          filter,
          code: error instanceof LzyumiResponseError ? error.code : null,
          reason: error instanceof LzyumiResponseError ? error.reason : null,
        })}`);
      },
    });
  } catch (error) {
    failureClasses[classifyLzyumiLookupFailure(error)] += 1;
    if (lzyumiDiscoveryCooldown.record(error)) {
      console.warn("[lzyumi-discovery] provider pressure started a bounded discovery cooldown.");
    }
    if (!terminalRecorded) {
      recordTerminal({
        terminal: discoveryErrorTerminal(error),
        retryable: true,
      });
    }
    throw error;
  }

  debugLzyumi("bounded-discovery-summary", {
    historyRequests: result.budget.history.used,
    historyLimit: result.budget.history.limit,
    detailRequests: result.budget.detail.used,
    detailLimit: result.budget.detail.limit,
    candidatesConsidered: result.candidatesConsidered,
    sourcesChecked: result.sourcesChecked,
    historyFailures: result.historyFailures,
    detailFailures: result.detailFailures,
    found: Boolean(result.match),
  });

  const outcome = classifyLzyumiDiscoveryResult(result);
  if (outcome.kind === "match") {
    recordTerminal({ terminal: "match", retryable: false, result });
    return outcome.match;
  }
  if (outcome.kind === "provider-incomplete") {
    recordTerminal({ terminal: "provider-incomplete", retryable: true, result });
    throw new RetryableReportDiscoveryError(formatIncompleteLzyumiDiscovery(outcome));
  }
  if (outcome.kind === "non-5v5") {
    recordTerminal({ terminal: "non-5v5", retryable: false, result });
    throw new Error(formatNon5v5LzyumiDiscovery(outcome));
  }
  if (outcome.kind === "roster-miss") {
    recordTerminal({ terminal: "roster-miss", retryable: false, result });
    throw new Error(
      `${formatRosterMiss(outcome.best.rosterMatch)} Best candidate: ${formatCandidateSummary(
        outcome.best,
        job.session.createdAt,
      )}.`,
    );
  }
  if (outcome.kind === "out-of-window") {
    recordTerminal({ terminal: "out-of-window", retryable: true, result });
    throw new RetryableReportDiscoveryError(
      `No matching inhouse found in the expected time window; ${gameTimeWindowIssue(
        outcome.closestOutOfWindow.game,
        job.session.createdAt,
      )}.`,
    );
  }

  recordTerminal({ terminal: "no-match", retryable: true, result });
  throw new RetryableReportDiscoveryError(
    `No matching inhouse was found within the bounded lookup budget ` +
    `(${result.budget.history.used}/${result.budget.history.limit} history, ` +
    `${result.budget.detail.used}/${result.budget.detail.limit} detail).`,
  );
}

async function findMatchingGameLegacy(job) {
  const players = job.session.players;
  const searchPlayers = [
    ...players.filter((player) => player.kookUserId === job.requestedByKookId),
    ...players.filter((player) => player.kookUserId !== job.requestedByKookId),
  ];
  const sourceLookup = await findFirstRecentGameSource({
    players: searchPlayers,
    fetchSource: fetchRecentGamesForPlayer,
    onLookupError: ({ error, playerIndex, reporter }) => {
      console.warn(`[lzyumi-player] source lookup failed ${JSON.stringify({
        playerIndex,
        reporter,
        code: error instanceof LzyumiResponseError ? error.code : null,
        reason: error instanceof LzyumiResponseError ? error.reason : null,
      })}`);
    },
  });
  const sources = sourceLookup.source ? [sourceLookup.source] : [];
  const gamesById = new Map();

  if (sources.length === 0) {
    throw new Error(
      `No recent ECL.GG games were found for this inhouse roster. Checked ${sourceLookup.checked} prioritized players (${sourceLookup.failures} lookup failures), but the configured match source returned no recent game lists.`,
    );
  }

  for (const source of sources) {
    for (const game of source.games) {
      if (!game?.gameId || job.reportedGameIds.includes(game.gameId) || gamesById.has(game.gameId)) {
        continue;
      }
      gamesById.set(game.gameId, { source, game });
    }
  }

  if (gamesById.size === 0) {
    throw new Error(
      `No unreported ECL.GG games were found from the prioritized reporter/fallback history after checking ${sourceLookup.checked} player(s); the games were already reported or missing game IDs.`,
    );
  }

  const sortedCandidates = [...gamesById.values()]
    .sort((a, b) => {
      const aIsInhouse = clean(a.game.title).includes(INHOUSE_LABEL) ? 0 : 1;
      const bIsInhouse = clean(b.game.title).includes(INHOUSE_LABEL) ? 0 : 1;
      if (aIsInhouse !== bIsInhouse) return aIsInhouse - bIsInhouse;
      return gameSortValue(a.game, job.session.createdAt) - gameSortValue(b.game, job.session.createdAt);
    });
  const outOfWindowCandidate = sortedCandidates.find(({ game }) =>
    gameTimeWindowIssue(game, job.session.createdAt),
  );
  const candidates = sortedCandidates
    .filter(({ game }) => !gameTimeWindowIssue(game, job.session.createdAt))
    .slice(0, REPORT_CANDIDATE_LIMIT);

  if (candidates.length === 0) {
    throw new Error(
      outOfWindowCandidate
        ? `No matching inhouse found in the expected time window. Closest candidate: ${candidateTimeLabel(
            outOfWindowCandidate.game,
          )}; ${gameTimeWindowIssue(outOfWindowCandidate.game, job.session.createdAt)}.`
        : `No match candidates remained after filtering ${gamesById.size} recent games.`,
    );
  }

  const checked = (
    await mapWithConcurrency(
      candidates,
      LZYUMI_DETAIL_CONCURRENCY,
      async ({ source, game }) => {
        try {
          const detail = await retryProviderCode(
            () => fetchDetailForSource(source, game),
            {
              code: "7",
              retries: LZYUMI_CODE_7_RETRIES,
              baseDelayMs: LZYUMI_CODE_7_BACKOFF_MS,
              isMatch: (error) => error instanceof LzyumiResponseError && error.code === "7",
              onRetry: ({ attempt: retryAttempt, delayMs }) => debugLzyumi("provider-busy-detail-retry", {
                gameId: game.gameId,
                retryAttempt,
                delayMs,
              }),
            },
          );

          return {
            source,
            game,
            detail,
            rosterMatch: matchRoster(players, detail),
          };
        } catch (error) {
          console.error("Detail lookup failed", game.gameId, error.message);
          return null;
        }
      },
    )
  ).filter(Boolean);

  if (checked.length === 0) {
    throw new Error(`The configured match source returned ${candidates.length} candidate games, but every detail lookup failed.`);
  }

  const exact = checked
    .filter((candidate) => candidate.rosterMatch.matched.length >= REQUIRED_MATCHES)
    .sort((a, b) => gameSortValue(a.game, job.session.createdAt) - gameSortValue(b.game, job.session.createdAt));

  if (exact[0]) return exact[0];

  const best = checked.sort((a, b) => b.rosterMatch.matched.length - a.rosterMatch.matched.length)[0];
  throw new Error(
    best
      ? `${formatRosterMiss(best.rosterMatch)} Best candidate: ${formatCandidateSummary(best, job.session.createdAt)}.`
      : outOfWindowCandidate
        ? `No matching inhouse found in the expected time window; ${gameTimeWindowIssue(
            outOfWindowCandidate.game,
            job.session.createdAt,
          )}.`
      : "No recent ECL.GG games were found for this inhouse roster.",
  );
}

async function findMatchingGame(job) {
  if (MATCH_SOURCE === "lzyumi" && LZYUMI_DISCOVERY_MODE === "bounded") {
    return findMatchingGameBounded(job);
  }
  return findMatchingGameLegacy(job);
}

async function siteGet(pathname) {
  const response = await axios.get(`${SITE_URL}${pathname}`, {
    ...(workerRole().verified ? { maxRedirects: 0 } : {}),
    headers: { "x-ecl-report-engine-secret": REPORT_ENGINE_SECRET },
    timeout: 15000,
  });
  return response.data;
}

async function sitePost(pathname, body, timeout = 15000) {
  const response = await axios.post(`${SITE_URL}${pathname}`, body, {
    ...(workerRole().verified ? { maxRedirects: 0 } : {}),
    headers: {
      "Content-Type": "application/json",
      "x-ecl-report-engine-secret": REPORT_ENGINE_SECRET,
    },
    timeout,
  });
  return response.data;
}

async function sendKookMessage(channelId, content) {
  if (!KOOK_BOT_TOKEN || !channelId) return;
  await axios.post(
    "https://www.kookapp.cn/api/v3/message/create",
    { target_id: channelId, content, type: 1 },
    {
      headers: {
        Authorization: `Bot ${KOOK_BOT_TOKEN}`,
        "Content-Type": "application/json",
      },
      timeout: 15000,
    },
  );
}

async function processNextJob() {
  const { job } = await siteGet(`/api/jobs/inhouse-report?workerId=${encodeURIComponent(WORKER_ID)}`);
  if (!job) return false;

  console.log(`Processing ${job.session.gameLabel || job.sessionId} (${job.id})`);

  if (job.action === "CONFIRM") {
    let confirmationResult;
    try {
      if (!job.rawMatchData) {
        throw new Error("The queued confirmation is missing its saved match data.");
      }

      const submitted = await sitePost(
        "/api/kook/inhouse/report",
        {
          command: "!report",
          reporterKookUserId: job.requestedByKookId,
          sessionId: job.sessionId,
          rawMatchData: job.rawMatchData,
        },
        300000,
      );
      confirmationResult = await sitePost("/api/jobs/inhouse-report", {
        jobId: job.id,
        status: "CONFIRMED",
        reply: submitted.reply || "The inhouse result was submitted successfully.",
      });
    } catch (error) {
      const httpStatus = error.response?.status;
      const remoteMessage = error.response?.data?.reply || error.response?.data?.message;
      const message = clean(remoteMessage) || clean(error.message) || "The report confirmation failed.";

      if (shouldRetryConfirmation(job.attempts, httpStatus)) {
        await sitePost("/api/jobs/inhouse-report", {
          jobId: job.id,
          status: "CONFIRM_RETRY",
          error: message,
        });
        console.error(`Report confirmation will retry: ${message}`);
        return true;
      }

      confirmationResult = await sitePost("/api/jobs/inhouse-report", {
        jobId: job.id,
        status: "CONFIRM_FAILED",
        error: message,
        reply: message,
      });
      console.error(`Report confirmation failed: ${message}`);
    }

    try {
      await sendKookMessage(confirmationResult.responseChannelId, confirmationResult.reply);
    } catch (error) {
      console.error(`Could not send the final KOOK report message: ${error.message || error}`);
    }
    if (confirmationResult.status === "CONFIRMED") {
      console.log(`Confirmed report for ${job.session.gameLabel || job.sessionId}`);
    }
    return true;
  }

  try {
    const match = await findMatchingGame(job);
    const reply = await summarizeReporter(job, match.detail, match.game, match.rosterMatch);
    const result = await sitePost("/api/jobs/inhouse-report", {
      jobId: job.id,
      status: "FOUND",
      rawMatchData: {
        profile: match.source.profile,
        gameId: match.game.gameId,
        game: match.game,
        detail: match.detail,
      },
      reply,
    });

    await sendKookMessage(result.responseChannelId, result.reply);
    console.log(`Found report for ${job.session.gameLabel || job.sessionId}`);
  } catch (error) {
    const message = error.message || String(error);
    const status = isRetryableReportDiscoveryError(error) ? "DISCOVERY_RETRY" : "FAILED";
    const result = await sitePost("/api/jobs/inhouse-report", {
      jobId: job.id,
      status,
      error: message,
    });
    if (result.reply) {
      await sendKookMessage(result.responseChannelId, result.reply);
    }
    console.error(JSON.stringify({
      schemaVersion: 1,
      event: "ecl.report.discovery-job",
      terminal: status === "DISCOVERY_RETRY" ? "retry" : "failed",
      attempt: Math.min(20, Math.max(0, Number(job.attempts) || 0)),
    }));
  }
  return true;
}

async function processNextViewerRefreshJob(readVerified) {
  if (!lzyumiViewerRefreshEnabled() && !resolveBooleanFeatureFlag("lzyumi.owner-worker-refresh")) return false;
  const { job } = await siteGet("/api/jobs/lzyumi-viewer-refresh");
  if (!job) return false;

  const result = await processViewerRefreshJob({
    job,
    lookupProvider: readVerified ? () => readVerified(job) : lookupViewerRefreshSnapshot,
    onFailure: recordViewerRefreshFailure,
    finalize: async (input) => {
      const response = await sitePost(
        "/api/jobs/lzyumi-viewer-refresh",
        input,
        30_000,
      );
      return response.result;
    },
  });
  console.log(JSON.stringify({
    schemaVersion: 1,
    event: "ecl.lzyumi.viewer-refresh-job",
    terminal: clean(result?.status).toLowerCase() || "unknown",
    terminalCode: clean(result?.terminalCode) || "UNKNOWN",
    replayed: Boolean(result?.replayed),
  }));
  return true;
}

async function main() {
  if (!REPORT_ENGINE_SECRET) {
    throw new Error("Missing ECL_REPORT_ENGINE_SECRET, ECL_JOB_SECRET, or ECL_KOOK_BOT_SECRET.");
  }

  const role = workerRole();
  if (role.verified) {
    // Dedicated refresh process. Never claim a report or initialize another session.
    const readVerified = verifiedWorkerClient();
    for (;;) {
      try {
        await processNextViewerRefreshJob(readVerified);
      } catch {
        console.error("Verified refresh polling failed.");
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  }

  if (MATCH_SOURCE === "wegame" && !WEGAME_COOKIE) {
    throw new Error("Missing REPORT_ENGINE_WEGAME_COOKIE while REPORT_ENGINE_MATCH_SOURCE=wegame.");
  }
  if (MATCH_SOURCE === "lzyumi" && !LZYUMI_TOKENSTR && FETCH_MODE === "direct") {
    throw new Error(
      "Missing REPORT_ENGINE_LZYUMI_TOKENSTR while the Lzyumi worker uses direct mode.",
    );
  }
  if (!["legacy", "bounded"].includes(LZYUMI_DISCOVERY_MODE)) {
    throw new Error("REPORT_ENGINE_LZYUMI_DISCOVERY_MODE must be legacy or bounded.");
  }

  void startConfiguredLzyumiSession();
  startProviderBrokerIfEnabled();

  console.log(
    `ECL Report Engine polling ${SITE_URL} using ${MATCH_SOURCE} match source ` +
    `(Lzyumi discovery: ${LZYUMI_DISCOVERY_MODE}) with ${proxyLabel(reportEngineProxy())}`,
  );
  for (;;) {
    try {
      startProviderBrokerIfEnabled();
      const processedInhouseReport = await processNextJob();
      if (role.refresh && !processedInhouseReport) {
        await processNextViewerRefreshJob();
      }
    } catch (error) {
      console.error("Report Engine loop error:", error.response?.data || error.message);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

async function debugRankedVisibility() {
  const { checkRankedVisibility, visibilityQueries } = require("./deepward-ranked-visibility.cjs");
  const queries = visibilityQueries(process.argv.slice(2));
  if (!LZYUMI_TOKENSTR) {
    await lzyumiLogin({ warmHistoryPage: true });
    if (!browserPagePromise) throw new Error("Provider session unavailable.");
  }
  for (const query of queries) {
    const event = await checkRankedVisibility(query, lookupDeepwardRanked);
    console.log(JSON.stringify(event));
  }
}

async function dispatch() {
  if (workerRole().verified && process.argv.length > 2) {
    throw new Error("Dedicated refresh workers cannot run discovery, broker or login commands.");
  }
  if (RANKED_VISIBILITY_CHECK) {
    return debugRankedVisibility().finally(() => resetBrowserSession("visibility-check-complete"));
  }
  await initializeFeatureFlagProvider();
  if (process.argv.includes("--probe-network")) return debugProbeNetwork();
  if (process.argv.includes("--lzyumi-token-status")) return debugConfiguredLzyumiTokenStatus();
  if (process.argv.includes("--page-check-player")) {
    return debugPageCheckPlayer().finally(() => resetBrowserSession("page-check-complete"));
  }
  if (process.argv.includes("--lzyumi-login-manual")) {
    return lzyumiManualLogin().finally(() => resetBrowserSession("manual-login-exit"));
  }
  if (process.argv.includes("--lzyumi-login")) return lzyumiLogin();
  if (process.argv.includes("--serve-game-finder-broker") || process.argv.includes("--serve-china-stats-broker")) {
    return serveGameFinderBrokerOnly();
  }
  if (
    process.argv.includes("--check-reporter-first") ||
    process.argv.includes("--check-player") ||
    process.argv.includes("--wegame-check-player")
  ) {
    return debugCheckPlayer().finally(() => resetBrowserSession("check-player-complete"));
  }
  if (process.argv.includes("--discover-inhouse")) return debugDiscoverInhouse();
  // Old diagnostic invocations must exit instead of falling through to the production poller.
  if (process.argv.includes("--check-china-stats-broker")) throw new Error("This broker diagnostic was retired.");
  return main();
}

dispatch().catch((error) => {
  console.error(RANKED_VISIBILITY_CHECK ? "Ranked visibility check failed. Check arguments and provider access." : error?.message || error);
  process.exitCode = 1;
});
