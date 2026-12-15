"use strict";

const http = require("http");
const {
  GameFinderBrokerError,
  createGameFinderBroker,
} = require("./game-finder-broker.cjs");

const MAX_BODY_BYTES = 32 * 1024;

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new GameFinderBrokerError("The request body is too large.", { status: 413, code: "body_too_large" }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new GameFinderBrokerError("The request body is invalid.", { status: 400, code: "invalid_json" }));
      }
    });
    request.on("error", reject);
  });
}

function writeJson(response, status, body, retryAfterSeconds = 0) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Cache-Control": "no-store, max-age=0",
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    ...(retryAfterSeconds > 0 ? { "Retry-After": String(retryAfterSeconds) } : {}),
  });
  response.end(payload);
}

function createGameFinderBrokerRequestHandler({
  isEnabled = () => true,
  searchDeepwardRanked,
  searchDeepwardDetail,
  ...options
}) {
  const deepwardRoutes = new Map([
    ["/deepward/ranked", searchDeepwardRanked],
    ["/deepward/ranked-detail", searchDeepwardDetail],
  ]);
  const searchCustomGames = options.secret || (!searchDeepwardRanked && !searchDeepwardDetail)
    ? createGameFinderBroker(options)
    : null;
  return async function gameFinderBrokerRequestHandler(request, response) {
    try {
      const searchDeepward = deepwardRoutes.get(request.url);
      if (searchDeepward) {
        if (request.method !== "POST") {
          writeJson(response, 405, { code: "method_not_allowed", message: "Method not allowed." });
          return;
        }
        const result = await searchDeepward({
          authorization: request.headers.authorization,
          readBody: () => {
            // Older workers treat annotations as withdrawals and cannot reconcile general games.
            // Authenticate first. Reject outdated clients before any upstream call.
            if (request.headers["x-deepward-history-version"] !== "2") {
              throw new GameFinderBrokerError("Update the Deepward worker.", {
                status: 409, code: "history_version_required",
              });
            }
            return readJsonBody(request);
          },
        });
        writeJson(response, 200, result);
        return;
      }
      if (request.url !== "/game-finder/search") {
        writeJson(response, 404, { code: "not_found", message: "Not found." });
        return;
      }
      if (!searchCustomGames || !isEnabled()) {
        writeJson(response, 503, {
          code: "broker_disabled",
          message: "The Game Finder broker is disabled.",
        });
        return;
      }
      if (request.method !== "POST") {
        writeJson(response, 405, { code: "method_not_allowed", message: "Method not allowed." });
        return;
      }
      const body = await readJsonBody(request);
      const input = {
        authorization: request.headers.authorization,
        subject: request.headers["x-ecl-subject"],
        body,
      };
      writeJson(response, 200, await searchCustomGames(input));
    } catch (error) {
      const known = error instanceof GameFinderBrokerError;
      writeJson(
        response,
        known ? error.status : 500,
        {
          code: known ? error.code : "broker_error",
          message: known ? error.message : "The Game Finder broker failed.",
        },
        known ? error.retryAfterSeconds : 0,
      );
    }
  };
}

function startGameFinderBrokerServer({ port, logger = console, ...options }) {
  const handler = createGameFinderBrokerRequestHandler(options);
  const server = http.createServer(handler);
  server.listen(port, "0.0.0.0", () => {
    logger.log(`Game Finder broker listening on port ${port}.`);
  });
  return server;
}

module.exports = {
  createGameFinderBrokerRequestHandler,
  startGameFinderBrokerServer,
};
