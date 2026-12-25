// Offline analysis for paired A/C runs. Reads timing records, never credentials.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
const sorted = values => values.filter(Number.isFinite).sort((x,y)=>x-y);
const median = values => {
  const a = sorted(values);
  return a.length ? (a[Math.floor(a.length/2)]+a[Math.floor((a.length-1)/2)])/2 : null;
};
const p90 = values => {
  const a = sorted(values);
  return a.length ? a[Math.ceil(a.length*.9)-1] : null;
};
for(const path of process.argv.slice(2)) {
  const rows=readFileSync(path,"utf8").trim().split(/\r?\n/).map(line=>JSON.parse(line));
  const provider=rows[0].provider;
  const wb=provider==="workbuddy";
  const groups={A:[],C:[]};
  const pairs=[];
  const hashes=new Set();
  for (const [i,row] of rows.entries()) {
    assert.equal(row.provider,provider);
    assert.equal(row.round,i+1);
    const main=row.up.find(u=>u.path===(wb?"completions":"create_agent_task"));
    if(main?.hash) hashes.add(main.hash);
    row.connect=main?.toSend-main?.sent;
    row.forward=row.first-main?.visible;
    row.wait=main?.at-main?.toSend;
    row.postTool=row.total-row.firstTool;
    row.socket=main?.conn;
    row.poolEnabled=main?.pool;
    groups[row.key].push(row);
    if(i%2) {
      const pair=[rows[i-1],row].sort((a,b)=>a.key.localeCompare(b.key));
      assert.notEqual(pair[0].key,pair[1].key);
      if(pair.every(r=>r.ok))pairs.push(pair);
    }
  }
  if(wb)assert.equal(hashes.size,1);
  const results={};
  for(const [key,attempts] of Object.entries(groups)) {
    const ok=attempts.filter(r=>r.ok);
    const metric=name=>median(ok.map(r=>r[name]));
    const durations=ok.map(r=>r.total);
    const sockets=attempts.map(r=>r.socket).filter(Number.isFinite);
    results[key]={
      attempts:attempts.length,ok:ok.length,
      total:median(durations),p90:p90(durations),worst:durations.length?Math.max(...durations):null,
      first:metric(wb?"first":"firstTool"), connect:metric("connect"),wait:metric("wait"),
      ...(wb?{forward:metric("forward"),gap:metric("gap")}:{postTool:metric("postTool")}),
      connections:new Set(sockets).size,
      reused:sockets.length-new Set(sockets).size,
      pooled:attempts.filter(r=>r.poolEnabled).length,
      supplementalTimeouts:attempts.filter(r=>r.up.some(u=>u.path==="get_session_usage"&&u.error==="TimeoutError")).length,
    };
  }
  const elapsed = Date.parse(rows.at(-1).time)+rows.at(-1).total-Date.parse(rows[0].time);
  console.log(JSON.stringify({provider,seconds:Math.round(elapsed/1000),...results,
    pairs:pairs.length,faster:pairs.filter(([a,c])=>a.total>c.total).length,
    medianPairedSaving:median(pairs.map(([a,c])=>a.total-c.total)),
    pairedFirstWins:pairs.filter(([a,c])=>(a.firstTool??a.first)>(c.firstTool??c.first)).length,
    messages:wb?undefined:[rows[0].messages,rows.at(-1).messages],
  }));
}
