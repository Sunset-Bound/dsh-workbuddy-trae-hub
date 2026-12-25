// node tools/analyze-soak.mjs FILE.jsonl [FILE.jsonl ...]
// Reads only local, redacted timing records. Never makes API calls.
import { readFileSync } from "node:fs";
const median = numbers => {
  const a = numbers.filter(Number.isFinite).sort((a,b) => a-b);
  if (a.length) return (a[Math.floor(a.length/2)] + a[Math.floor((a.length-1)/2)]) / 2;
};
for (const path of process.argv.slice(2)) {
  const rows = readFileSync(path,"utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
  const duration = Date.parse(rows.at(-1).time) + rows.at(-1).total - Date.parse(rows[0].time);
  console.log(path, Math.round(duration/1000), "seconds");
  for (const key of new Set(rows.map(r => r.key))) {
    const group = rows.filter(r => r.key === key);
    const valid = group.filter(r => r.ok);
    const metric = f => median(valid.map(r => f(r,r.up.at(-1))));
    const first = r => r.firstTool ?? r.first;
    const forwards = valid.filter(r=>r.up[0]?.visible).map(r=>r.first-r.up[0].visible);
    console.log(JSON.stringify({
      key, successes:valid.length, attempts:group.length, first:metric(first),
      total:metric(r=>r.total), slowest:Math.max(...valid.map(r=>r.total)),
      afterTool:metric(r=>r.total-r.firstTool),
      visibleToClient:median(forwards), maxVisibleToClient:forwards.length?Math.max(...forwards):undefined,
      dispatch:metric(r=>r.up[0].sent), gap:metric(r=>r.gap),
      upstreamWait:metric(r=>r.up[0].visible-r.up[0].sent),
      timeouts:group.filter(r=>r.up.some(u=>u.error==="TimeoutError")).length,
      reusedAfter:group.filter(r=>r.up[0].conn && rows[r.round]?.up[0].conn===r.up[0].conn).length
    }));
  }
  const pairs = rows.filter((_,i)=>i%2===0).map((a,i)=>[a,rows[2*i+1]])
    .filter(([a,b])=>a?.ok && b?.ok && a.key!==b.key)
    .map(pair=>pair.sort((a,b)=>a.key.localeCompare(b.key)));
  console.log("faster C / comparable pairs", pairs.filter(([a,c])=>a.total>c.total).length,pairs.length);
}
