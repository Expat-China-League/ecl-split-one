import { evaluateFinderCandidate, parseFinderGameTime } from "../../lib/lzyumi-custom-game-finder";
import { formatRiotId, riotIdKey, splitRiotId } from "../../lib/riot-id";
import { check, china, identity, instant, openCustomSample, text, unique, type CustomSample } from "./custom-facts";

type Search = CustomSample & {
  areaId: number;
  riotId: string;
  targetDate: string;
  dayWindow: number;
  primaryChampion?: string;
  opponentRiotId?: string;
  opponentChampion?: string;
  championNames?: ReadonlyMap<string, string>;
};

function fullName(value: string) {
  check(text(value) && value.length <= 160 && /^[^#]+#[^#\s]+$/u.test(value.normalize("NFKC")), "identity");
  const { riotName, riotTag } = splitRiotId(value);
  check(riotName && riotTag, "identity");
  return formatRiotId(riotName, riotTag)!;
}

// This reader has no job or report key. Opponent and champion clues affect
// the order of verified matches only. They cannot authorize any lookup.
export async function findCustomFixtures(fixture: Search) {
  const {input, read} = openCustomSample(fixture);
  const {areaId, targetDate, dayWindow, primaryChampion, opponentChampion, championNames} = input;
  check((areaId === 1 || areaId === 31) && [0, 1, 3].includes(dayWindow), "query");
  instant(targetDate + "T00:00:00Z");
  const riotId = fullName(input.riotId);
  const opponentRiotId = input.opponentRiotId ? fullName(input.opponentRiotId) : undefined;
  check(!opponentChampion || opponentRiotId, "query");
  const bindings = input.playerBindings.filter(b => b.chinaServerId === areaId);
  const targets = bindings.filter(b => identity(b) === riotId.toLowerCase());
  check(targets.length === 1 && unique(bindings.map(b => b.openId)) &&
    unique(bindings.map(b => riotIdKey(b.riotName,b.riotTag))), "binding");
  const owner = targets[0];
  const byId = new Map(bindings.map(b => [b.playerId,b]));
  const {games, details} = await read(owner);
  const results = [];
  for (const card of games) {
    const game = {gameId: card.id, titleTime: china(instant(card.startedAt)).slice(0,19).replace("T"," ")};
    const time = parseFinderGameTime(game, targetDate);
    check(time, "query");
    if (time.dayDistance > dayWindow) continue;
    // Only a typed custom detail with the exact authorized version can
    // establish the game type. No title or history category is required.
    const seats = await details(card);
    const wgBattleDetailInfo = seats.map(s => {
      const b = byId.get(s.playerId);
      check(b, "binding");
      return {nickNameStr: formatRiotId(b.riotName,b.riotTag)!, openIdNow:b.openId,
        teamId: s.team, detailChampionId: s.champion, scoreInfo: [s.kills,s.deaths,s.assists].join("/"),
        win: s.won ? "Win" : "Fail"};
    });
    const scored = evaluateFinderCandidate({
      game, targetDate, primaryRiotId:riotId, primaryOpenId:owner.openId,
      primaryChampion, opponentRiotId, opponentChampion, championNames,
      detail:{data:{gameType:"CUSTOM_GAME", rosterShape:"5v5", rankedInhouseEligible:true,
        wgBattleDetailInfo, teamDetails:[{teamId:100},{teamId:200}]}},
    });
    check(scored && scored.participants.length === 10, "identity");
    const {clues} = scored;
    results.push({
      gameId: card.id, playedAt: card.startedAt, score: scored.score,
      clues: {primaryChampion: clues.primaryChampion, opponentFound: clues.opponentFound,
        opponentOnOtherTeam: clues.opponentOnOtherTeam, opponentChampion: clues.opponentChampion},
      participants: scored.participants,
    });
  }
  return results.sort((a,b) => b.score - a.score || instant(b.playedAt) - instant(a.playedAt));
}
