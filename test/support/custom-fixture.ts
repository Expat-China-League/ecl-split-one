import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { TestContext } from "node:test";

export const ref = () => {
  const value = randomUUID();
  return value.slice(0,14) + "8" + value.slice(15);
};

export function sample(origin: string, token: string, chinaServerId: number) {
  const playerBindings = Array.from({length: 10}, (_, i) => ({
    playerId: ref(), chinaServerId, riotName: "Fixture" + i, riotTag: "TEST", openId: "subject-" + i,
  }));
  const gameBindings = [{id: ref(), chinaServerId, gameId: "876543210"}];
  const {id} = gameBindings[0];
  const players = playerBindings.map((p, i) => ({
    ...p, displayName: "Seat " + i, kookUserId: "member-" + i, side: i < 5 ? "BLUE" as const : "RED" as const,
  }));
  const reporter = players[8];
  const started = Date.now() - 120_000;
  const startedAt = new Date(started).toISOString();
  const createdAt = new Date(started - 60_000).toISOString();
  const job = {
    id: "job", sessionId: "session", action: "DISCOVER" as const, attempts: 1,
    requestedByKookId: reporter.kookUserId, responseChannelId: null, reportedGameIds: [] as string[],
    reporter: {...reporter, id: "profile", kookId: reporter.kookUserId},
    session: {id: "session", gameLabel: "Fixture", createdAt, players},
  };
  const input = {job, origin, token, playerBindings, gameBindings, seasonStartedAt: new Date(started - 3_600_000)};
  const base = { server: chinaServerId === 1 ? "ionia" : "super", verified: true };
  const envelope = (section: string, id: string, n: number) => ({
    id, section, source: "synthetic", transport: "fixture", schemaVersion: "1", version: 2,
    availability: "available", visibility: "ecl", completeness: "complete", freshness: "fresh",
    observedAt: new Date(started + 1_000).toISOString(), coverage: {queue: "custom", observed: n, total: n},
  });
  const history = {...envelope("custom-history",reporter.playerId,1), data: {
    ...base, games: [{id, version: 2, startedAt}],
  }};
  const detail = {...envelope("custom-detail",id,10), data: {
    ...base, kind: "CUSTOM_GAME", startedAt, players: playerBindings.map((p,i) => ({
      playerId: p.playerId, team: i < 5 ? 100 : 200, won: i >= 5, champion: String(i + 1),
      kills: i, deaths: 9 - i, assists: 2, gold: 1000 + i, damage: i * 1100, mvp: i === 9, svp: i === 3,
    })).reverse(),
  }};
  return { input, history, detail, started };
}

export async function localCustomApi(t: TestContext) {
  const previous = process.env.NODE_ENV;
  const env: NodeJS.ProcessEnv = process.env;
  const token = randomBytes(32).toString("hex");
  const requests: string[] = [];
  const responses: Array<object | number> = [];
  const server = createServer((req, res) => {
    assert.equal(req.method, "GET");
    assert.ok(req.headers.authorization === "Bearer " + token);
    requests.push(req.url!);
    const data = responses.shift();
    assert.ok(data);
    const correlationId = randomUUID();
    res.writeHead(typeof data === "number" ? data : 200, {
      "content-type": "application/json", "x-correlation-id": correlationId, location: "/unexpected",
    });
    res.end(JSON.stringify({correlationId, ...(typeof data === "object" ? data : {})}));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    if (previous == null) Reflect.deleteProperty(env, "NODE_ENV");
    else Object.assign(env, {NODE_ENV: previous});
    server.close();
    await once(server, "close");
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = "http://127.0.0.1:" + address.port;
  Object.assign(env,{NODE_ENV:"test"});
  return {origin,token,requests,responses};
}
