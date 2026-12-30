import {queryCredits,renew} from '../lib/providers/workbuddy/renew.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
const dir=await fs.mkdtemp((await import('node:path')).join((await import('node:os')).tmpdir(),'wb-credit-')); const file=(await import('node:path')).join(dir,'.workbuddy99-auth.json');
const c={uid:'sample',accessToken:'old',refreshToken:'sample',expiresAtMs:Date.now()+1e9};
const denied=()=>{throw Object.assign(Error('401'),{status:401})};
let calls=0,refreshes=0,mode='ok';
const store={ownPath:file,managedSession:()=>true,current:async()=>JSON.parse(await fs.readFile(file)).credential,renewSession:x=>renew(file,x,async()=>{refreshes++;if(mode==='bad')throw Error('invalid_grant');if(mode==='offline')throw Error('offline');return {accessToken:'new',expiresInSec:1000}})};
const client={fetchCredits:async x=>{calls++;if(x.accessToken==='old')denied();return {total:42}}};
const run=()=>queryCredits(store,client,c);
async function reset(){await fs.writeFile(file,JSON.stringify({credential:c}));await fs.rm(file+'.renew.json',{force:true})}
try{
await reset();
const results=await Promise.all(Array.from({length:8},run));
assert(results.every(x=>x.credits.total===42));assert.equal(refreshes,1);assert.equal(calls,2);
assert.equal((await run()).credits.total,42);assert.equal(refreshes,1);
await reset();mode='bad';assert.equal((await run()).status,'signed-out');assert.equal((await run()).status,'signed-out');assert.equal(refreshes,2);
await reset();mode='offline';assert.match((await run()).creditsError,/稍后/);await run();assert.equal(refreshes,3);
let tries=0;assert.equal((await queryCredits(store,{fetchCredits(){if(!tries++)throw Error('fetch failed');return {total:3}}},c)).credits.total,3);
await assert.rejects(queryCredits({...store,current:async()=>({...c,uid:'other'})},client,c),/账号已更换/);
console.log("PASS concurrent renewal, disk rotation, invalid grant, backoff, transient retry, account isolation");
}finally{await fs.rm(file,{force:true});await fs.rm(dir,{recursive:true,force:true})}


