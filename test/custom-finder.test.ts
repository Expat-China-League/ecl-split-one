import assert from "node:assert/strict";
import test from "node:test";
import { findCustomFixtures } from "./support/custom-finder";
import { localCustomApi, ref, sample } from "./support/custom-fixture";

test("Game Finder scores authorized custom games independently by China date and team clues", async t => {
  const {origin,token,requests,responses} = await localCustomApi(t);
  for (const areaId of [1,31]) {
    const {input:{playerBindings}, history, detail} = sample(origin,token,areaId);
    const request = {
      origin, token, playerBindings, areaId, riotId:"Fixture8#TEST", targetDate:"2001-01-01", dayWindow:0,
      primaryChampion:"Primary", opponentRiotId:"Fixture2#TEST", opponentChampion:"Other",
      championNames:new Map([["9","Primary"],["3","Other"]]),
    };
    const reject = async (code: string, query: typeof request, ...data: (object | number)[]) => {
      responses.push(...data);
      await assert.rejects(findCustomFixtures(query), {code});
      assert.equal(responses.length,0);
    };
    requests.length = 0;
    await reject("identity", {...request,riotId:"Fixture8"});
    await reject("identity", {...request,opponentRiotId:"Fixture2"});
    await reject("binding", {...request,riotId:"Fixture8#OTHER"});
    await reject("binding", {...request,areaId:areaId === 1 ? 31 : 1});
    await reject("binding", {...request,playerBindings:[...playerBindings,{...playerBindings[8],playerId:ref()}]});
    await reject("invalid_evidence", {...request,targetDate:"2001-02-29"});
    assert.equal(requests.length,0);

    const card = (startedAt: string) => ({id:ref(),version:2,startedAt});
    const adjacent = card("2000-12-31T15:59:59.000Z");
    const midnight = card("2000-12-31T16:00:00.000Z");
    const later = card("2001-01-01T00:15:00.000Z");
    const games = (...cards: typeof midnight[]) => ({
      ...history,coverage:{queue:"custom",observed:cards.length,total:cards.length},data:{...history.data,games:cards},
    });
    const table = (game: typeof midnight) => ({
      ...detail,id:game.id,data:{...structuredClone(detail.data),startedAt:game.startedAt},
    });
    const other = table(later);
    const seats = other.data.players;
    // Same opponent on the primary side and different champions in this game.
    [seats[0].playerId,seats[7].playerId] = [seats[7].playerId,seats[0].playerId];
    seats[1].champion = "21";
    responses.push(games(adjacent,later,midnight),other,table(midnight));
    const matches = await findCustomFixtures(request);
    assert.deepEqual(requests, [
      "/v1/players/"+history.id+"/custom-history",
      "/v1/games/"+later.id+"/custom-detail", "/v1/games/"+midnight.id+"/custom-detail",
    ]);
    assert.deepEqual(matches.map(m => [m.gameId,m.playedAt,m.score]), [
      [midnight.id,midnight.startedAt,180],[later.id,later.startedAt,97],
    ]);
    assert.deepEqual(matches[0].clues, {
      primaryChampion:true,opponentFound:true,opponentOnOtherTeam:true,opponentChampion:true,
    });
    assert.deepEqual(matches[1].clues, {
      primaryChampion:false,opponentFound:true,opponentOnOtherTeam:false,opponentChampion:false,
    });
    assert.equal(matches[0].participants.find(p=>p.opponent)?.champion,"Other");
    assert.equal(matches[0].participants.find(p=>p.primary)?.riotId,request.riotId);
    const output = JSON.stringify(matches);
    for (const secret of [token,history.id,"openId","rawMatchData","rankedInhouseEligible","subject-","battleInfo"]) {
      assert.equal(output.includes(secret),false);
    }
    responses.push(games(adjacent),table(adjacent));
    assert.equal((await findCustomFixtures({...request,dayWindow:1}))[0].score,165);
    responses.push(games());
    assert.deepEqual(await findCustomFixtures(request),[]);

    // Every authorized card in the date range is checked, even without a
    // localized title, category number or clue match.
    const many = Array.from({length:13}, () => card(midnight.startedAt));
    responses.push(games(...many),...many.map(table));
    assert.equal((await findCustomFixtures(request)).length,13);
    assert.equal(responses.length,0);
    for (const status of [403,404,410,503]) {
      await reject("unavailable",request,status);
      await reject("unavailable",request,games(midnight,later),table(midnight),status);
    }
    await reject("invalid_evidence",request,{...games(midnight),section:"history"});
    // Only anonymous references belong in search results or detail URLs.
    await reject("invalid_evidence",request,games({...midnight,id:"01Ab+/".repeat(3)+"XYZQ=="}));
    await reject("invalid_evidence",request,games(midnight),{...table(midnight),visibility:"private"});
    await reject("invalid_evidence",request,games(midnight),{...table(midnight),data:{...detail.data,kind:"MATCHED_GAME"}});
    await reject("binding",{...request,playerBindings:playerBindings.slice(1)},games(midnight),table(midnight));
    const missing = table(midnight);
    missing.data.players[1].playerId = ref();
    await reject("roster",request,games(midnight),missing);
  }
});
