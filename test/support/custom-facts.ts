// Test-only client shared by independent search and report rehearsals.
// All access is read-only, scoped to the anonymous custom sample.
import { get } from "node:http";
import { formatRiotId } from "../../lib/riot-id";

type Identity = { chinaServerId: number; riotName: string; riotTag: string; openId: string };
export type CustomSample = {
  origin: string;
  token: string;
  playerBindings: (Identity & { playerId: string })[];
};
type Card = { id: string; version: number; startedAt: string };
export type Score = {
  playerId: string; team: 100 | 200; won: boolean; champion: string;
  kills: number; deaths: number; assists: number; gold: number; damage: number; mvp: boolean; svp: boolean;
};

class CustomEvidenceError extends Error {
  constructor(readonly code: string) {
    super("Custom report evidence is unavailable.");
  }
}

export function check(condition: unknown, code = "invalid_evidence"): asserts condition {
  if (!condition) throw new CustomEvidenceError(code);
}
export const text = (v: unknown): v is string => typeof v === "string" && v !== "" && v === v.trim() && !/[\p{C}]/u.test(v);
const reference = (v: unknown): v is string => text(v) && /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const positive = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
export const unique = (ids: unknown[]) => new Set(ids).size === ids.length;
export function instant(value: unknown) {
  check(text(value) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value));
  const time = Date.parse(value);
  check(Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19));
  return time;
}
function exact(value: unknown, fields: string): asserts value is Record<string, unknown> {
  const names = fields.split(" ");
  check(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key)));
}

// Refuse redirects, proxies and alternate hosts. No request includes any
// local identity, job/session identifier or untrusted link from a response.
async function fact(input: Pick<CustomSample, "origin" | "token">, server: string, section: "custom-history" | "custom-detail", id: string, signal: AbortSignal) {
  const history = section === "custom-history";
  const start = Date.now();
  const path = "/v1/" + (history ? "players/" : "games/") + id + "/" + section;
  const response = await new Promise<{ body: unknown; correlation: unknown }>((resolve, reject) => {
    const unavailable = () => reject(new CustomEvidenceError("unavailable"));
    get(input.origin + path, { agent: false, signal, headers: { authorization: "Bearer " + input.token } }, async res => {
      try {
        check(res.statusCode === 200 && res.headers["content-type"]?.split(";")[0] === "application/json");
        const buffers: Buffer[] = [];
        let size = 0;
        for await (const chunk of res) {
          size += chunk.length;
          check(size <= 1_048_576);
          buffers.push(chunk);
        }
        resolve({ body: JSON.parse(Buffer.concat(buffers).toString("utf8")), correlation: res.headers["x-correlation-id"] });
      } catch {
        res.destroy();
        unavailable();
      }
    }).on("error", unavailable);
  });
  const value = response.body;
  exact(value, "id section version availability visibility completeness source transport schemaVersion correlationId observedAt freshness coverage data");
  check(value.id === id && value.section === section && positive(value.version) &&
    value.availability === "available" && value.visibility === "ecl" && value.completeness === "complete" &&
    value.source === "synthetic" && value.transport === "fixture" && value.schemaVersion === "1" &&
    text(value.correlationId) && value.correlationId === response.correlation &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.correlationId));
  const observed = instant(value.observedAt), end = Date.now();
  check(observed <= end && ((value.freshness === "fresh" && start - observed < 300_000) ||
    (value.freshness === "stale" && end - observed >= 300_000)));
  const {data, coverage} = value;
  exact(data, history ? "server verified games" : "server verified kind startedAt players");
  exact(coverage, "queue observed total");
  const rows = history ? data.games : data.players;
  check(data.server === server && data.verified === true && Array.isArray(rows) &&
    coverage.queue === "custom" && coverage.observed === rows.length && coverage.total === rows.length);
  return { version: value.version, data, rows, observed };
}

export function identity(value: Partial<Record<keyof Identity, unknown>>) {
  check(text(value.riotName) && text(value.riotTag) && text(value.openId) &&
    !value.riotName.normalize("NFKC").includes("#") && !/[#\s]/u.test(value.riotTag.normalize("NFKC")) &&
    (value.chinaServerId === 1 || value.chinaServerId === 31), "identity");
  return formatRiotId(value.riotName, value.riotTag)!.toLowerCase();
}

function score(value: unknown): Score {
  exact(value, "playerId team won champion kills deaths assists gold damage mvp svp");
  check(reference(value.playerId) && (value.team === 100 || value.team === 200) &&
    text(value.champion) && /^[1-9]\d{0,5}$/.test(value.champion) &&
    typeof value.won === "boolean" && typeof value.mvp === "boolean" && typeof value.svp === "boolean" &&
    (!value.mvp || value.won) && (!value.svp || !value.won));
  for (const n of [value.kills, value.deaths, value.assists, value.gold, value.damage]) {
    check(typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 2_147_483_647);
  }
  return value as Score;
}

export const china = (time: number) => new Date(time + 8 * 3_600_000).toISOString();

export function openCustomSample<T extends CustomSample>(fixture: T) {
  // Pin the destination and bindings before any await.
  check(process.env.NODE_ENV === "test", "configuration");
  const input = structuredClone(fixture);
  check(text(input.origin) && URL.canParse(input.origin), "configuration");
  const origin = new URL(input.origin);
  check(["127.0.0.1", "[::1]"].includes(origin.hostname) && origin.port &&
    origin.protocol === "http:" && origin.origin === input.origin &&
    text(input.token) && /^[!-~]{32,}$/.test(input.token), "configuration");
  const {playerBindings} = input;
  check(playerBindings.every(p => reference(p.playerId)) && unique(playerBindings.map(p => p.playerId)), "binding");
  const destination = Object.freeze({origin: input.origin, token: input.token});
  const signal = AbortSignal.timeout(10_000);

  async function read(owner: CustomSample["playerBindings"][number]) {
    check(playerBindings.includes(owner), "binding");
    identity(owner);
    const server = owner.chinaServerId === 1 ? "ionia" : "super";
    const history = await fact(destination, server, "custom-history", owner.playerId, signal);
    const games = history.rows.map((g: unknown): Card => {
      exact(g, "id version startedAt");
      check(reference(g.id) && positive(g.version) && text(g.startedAt) && instant(g.startedAt) <= history.observed);
      return { id: g.id, version: g.version, startedAt: g.startedAt };
    });
    const playerIds = new Set(input.playerBindings.map(p => p.playerId));
    check(unique(games.map(g => g.id)) && games.every(g => !playerIds.has(g.id)), "ambiguous");
    const permitted = new Set(games.map(g => Object.freeze(g)));

    async function details(card: Card) {
      check(permitted.has(card), "binding");
      const detail = await fact(destination, server, "custom-detail", card.id, signal);
      check(detail.version === card.version && detail.data.kind === "CUSTOM_GAME" &&
        detail.data.startedAt === card.startedAt && instant(card.startedAt) <= detail.observed);
      const scores = detail.rows.map(score);
      check(scores.length === 10 && unique(scores.map(s => s.playerId)) &&
        scores.filter(s => s.mvp).length <= 1 && scores.filter(s => s.svp).length <= 1 &&
        scores.some(s => s.playerId === owner.playerId), "roster");
      const blue = scores.filter(s => s.team === 100);
      check(blue.length === 5 && scores.every(s => s.won === (s.team === 100 ? blue[0].won : !blue[0].won)), "roster");
      return scores;
    }
    return { games, details };
  }
  return { input, read };
}
