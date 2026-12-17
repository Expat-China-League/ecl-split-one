import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import { inhouseScoreboardMetrics } from "../lib/inhouse-player-display";
import { prepareCustomReport } from "./support/custom-report";
import { localCustomApi, ref, sample } from "./support/custom-fixture";

const { classifyLzyumiDetailRoster } = createRequire(import.meta.url)("../report-engine/lzyumi-detail-roster.cjs");

test("opaque report keys stay local, case-sensitive and unique across game bindings", async t => {
  const {origin,token,requests,responses} = await localCustomApi(t);
  const prefix = "01Ab+/".repeat(3) + "XYZ";
  const gameId = prefix + "Q==";
  const {input,history,detail} = sample(origin,token,31);
  const binding = {...input.gameBindings[0], gameId};
  const run = (gameBindings: typeof input.gameBindings, reportedGameIds: string[] = []) =>
    prepareCustomReport({...input, gameBindings, job:{...input.job,reportedGameIds}});
  for (const last of "AQgw") {
    const key = prefix + last + "==";
    assert.equal(Buffer.from(key,"base64").toString("base64"),key);
    responses.push(history,detail);
    const report = await run([{...binding,gameId:key}], [key.replace("A","a")]);
    assert.deepEqual([report.gameId,report.game.gameId,report.detail.data.gameId],[key,key,key]);
    assert.equal(requests.at(-1),"/v1/games/"+detail.id+"/custom-detail");
  }
  for (const previous of [gameId," "+gameId+" "]) {
    responses.push(history);
    await assert.rejects(run([binding],[previous]),{code:"already_reported"});
  }
  for (const alias of [{...binding,id:ref()},{...binding,gameId:prefix+"A=="}]) {
    responses.push(history);
    await assert.rejects(run([binding,alias]),{code:"binding"});
  }
  for (const invalid of ["0","00123"," "+gameId,gameId+"\n",gameId.replace("+"," "),
    gameId.replace("/","\u0000"),gameId.replace("/","_"),prefix+"B==",prefix+"QA=",prefix+"Q=",prefix+"==="]) {
    responses.push(history);
    await assert.rejects(run([{...binding,gameId:invalid}]),{code:"binding"});
  }
  assert.equal(responses.length,0);
});

test("custom fixture prepares a complete report only from bound ECL evidence", async t => {
  const {origin,token,requests,responses} = await localCustomApi(t);
  const env = process.env;
  const fixture = sample(origin,token,1);
  const {input,history,detail,started} = fixture;
  const reject = async (expected: string, data = input, ...replies: Array<object | number>) => {
    responses.push(...replies);
    await assert.rejects(prepareCustomReport(data), {code: expected});
    assert.equal(responses.length, 0);
  };
  Object.assign(env,{NODE_ENV:"production"});
  await reject("configuration");
  Object.assign(env,{NODE_ENV:"test"});
  for (const url of [origin + "/", origin + "?test", "https://example.invalid", "http://localhost:1234"]) {
    await reject("configuration", {...input,origin:url});
  }
  await reject("session_time",{...input,seasonStartedAt:new Date(started)});
  const badReporter = structuredClone(input);
  badReporter.job.reporter.openId = "other";
  await reject("reporter",badReporter);
  const wrongTag = structuredClone(input);
  wrongTag.playerBindings[1].riotTag = "OTHER";
  await reject("binding",wrongTag);
  const wrongServer = structuredClone(input);
  wrongServer.job.session.players[1].chinaServerId = 31;
  await reject("identity",wrongServer);
  await reject("binding",{...input,playerBindings:input.playerBindings.slice(1)});
  assert.equal(requests.length,0);

  for (const testCase of [fixture, sample(origin,token,31)]) {
    const {input,history,detail} = testCase;
    requests.length = 0;
    responses.push(history,detail);
    const mutable = structuredClone(input);
    const pending = prepareCustomReport(mutable);
    mutable.gameBindings.length = 0;
    mutable.playerBindings[9].openId = "changed";
    mutable.token = "changed";
    const report = await pending;
    assert.deepEqual(requests, ["/v1/players/"+history.id+"/custom-history","/v1/games/"+detail.id+"/custom-detail"]);
    assert.equal(report.gameId, input.gameBindings[0].gameId);
    assert.equal(report.game.gameId, report.gameId);
    assert.equal(report.detail.data.gameId, report.gameId);
    assert.equal(report.profile.battleInfo.openId, input.job.reporter.openId);
    assert.equal(classifyLzyumiDetailRoster(report.detail).kind, "standard-5v5");
    const mvp = report.detail.data.wgBattleDetailInfo[0];
    assert.equal(mvp.openIdNow,input.playerBindings[9].openId);
    assert.deepEqual([mvp.wasMvp,mvp.win,mvp.teamId,mvp.scoreInfo],["1","Win","200","9/0/2"]);
    assert.deepEqual(inhouseScoreboardMetrics(report,mvp,{gold:null,damage:null,visionScore:null}),
      {gold:1009,damage:9900,goldApproximate:false,damageApproximate:false,vision:null});
    assert.equal(JSON.stringify(report).includes(detail.id), false);
  }

  const empty = {...history,coverage:{queue:"custom",observed:0,total:0},data:{...history.data,games:[]}};
  await reject("no_match",input,empty);
  const card = history.data.games[0];
  await reject("no_match", input, {...history,data:{...history.data,games:[
    {...card,startedAt:new Date(started-750_000).toISOString()},
  ]}});
  // Both games have local bindings. Refuse to choose by recency or search
  // score before either roster could be turned into a report.
  const second = {...card,id:ref(),startedAt:new Date(started-10_000).toISOString()};
  const both = {...input,gameBindings:[...input.gameBindings,{id:second.id,chinaServerId:1,gameId:"876543211"}]};
  await reject("ambiguous",both,{...history,coverage:{queue:"custom",observed:2,total:2},
    data:{...history.data,games:[card,second]}});
  await reject("binding",{...input,gameBindings:[]},history);
  await reject("binding",{...input,gameBindings:[...input.gameBindings,{...input.gameBindings[0],id:ref()}]},history);
  await reject("already_reported",{...input,job:{...input.job,reportedGameIds:[input.gameBindings[0].gameId]}},history);
  await reject("already_reported",{...input,job:{...input.job,reportedGameIds:["00"+input.gameBindings[0].gameId]}},history);
  for (const denied of [302,403,404,410,503]) {
    await reject("unavailable",input,denied);
    await reject("unavailable",input,history,denied);
  }
  for (const incorrect of [
    {visibility:"other"},{completeness:"partial"},{availability:"unavailable"},{id:ref()},
    {transport:"unknown"},{source:"unknown"},{correlationId:randomUUID()},{freshness:"stale"},
    {observedAt:new Date(Date.now()+30_000).toISOString()},{coverage:{queue:"all",observed:1,total:1}},
    {data:{...history.data,verified:false}},{data:{...history.data,server:"super"}},
  ]) await reject("invalid_evidence",input,{...history,...incorrect});
  for (const incorrect of [
    {version:3},{id:ref()},{data:{...detail.data,kind:"MATCHED_GAME"}},
    {data:{...detail.data,startedAt:new Date(started - 1).toISOString()}},
    {data:{...detail.data,server:"super"}},{visibility:"other"},{data:{...detail.data,extra:"unexpected"}},
  ]) await reject("invalid_evidence",input,history,{...detail,...incorrect});
  const seats = detail.data.players;
  const changed = (changes:object) => ({...detail,data:{...detail.data,players:[{...seats[0],...changes},...seats.slice(1)]}});
  for (const invalid of [{kills:null},{gold:-1},{damage:1.5},{champion:"0"},{svp:true},{won:"true"}]) {
    await reject("invalid_evidence",input,history,changed(invalid));
  }
  for (const invalid of [{playerId:ref()},{playerId:seats[1].playerId},{team:100},{won:false,mvp:false}]) {
    await reject("roster",input,history,changed(invalid));
  }
  const swapped = structuredClone(detail);
  for (const p of swapped.data.players) p.team = p.team === 100 ? 200 : 100;
  await reject("roster",input,history,swapped);
});
