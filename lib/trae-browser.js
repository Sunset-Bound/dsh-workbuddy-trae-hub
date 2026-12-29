import {exchange} from "./providers/trae/renew.js";
import {createServer} from "node:http";
import {randomBytes,createHash,randomUUID} from "node:crypto";
import {readFileSync,existsSync} from "node:fs";
const origin="https://www.trae.cn", sessions=new Map(), ttl=600000;
const nonce=()=>randomBytes(32).toString("hex");
function snapshot(file){
  const raw=existsSync(file)?readFileSync(file,"utf8"):"";
  return {doc:raw?JSON.parse(raw):{},hash:createHash("sha256").update(raw).digest("hex")};
}
function stop(s){
  clearTimeout(s.timer);
  s.server.close();
  if(sessions.get(s.id)===s)sessions.delete(s.id);
}
function time(value){
  const t=Number(value);
  return t>0?t*(t<1e12?1000:1):Date.parse(value);
}
export async function browserLogin(body,targets,save){
  const {channel:id,step,state}=body;
  const target=targets()[id];
  const fail={ok:false,status:"failed"};
  if(!/^trae\d*$/.test(id)||!target||target.kind!=="trae"||target.external)return fail;
  const active=sessions.get(id);
  if(step!=="start"){
    if(!active||active.state!==state)return fail;
    if(step==="cancel"){stop(active);return {ok:true}}
    if(step!=="poll")return fail;
    const status=active.status;
    
    return {ok:status==="signed-in",status,stage:active.stage||"traeWaiting"};
  }
  const {doc,hash}=snapshot(target.path);
  if(doc.product&&doc.product!=="cn")return fail;
  if(active)stop(active);
  const s={id,state:nonce(),status:"waiting"};
  const launch="/start/"+nonce(),cookie="dshTrae"+nonce().slice(0,16)+"="+nonce();
  const replacing=body.replaceAccount===true;
  const live=()=>sessions.get(id)===s&&s.status==="waiting";
  const reasons={traeWrong:"登录账号和原账号不匹配。请登录原账号，或在渠道中心确认替换后重试。",
      traeDuplicate:"该账号已绑定其他 Trae 渠道。请先在 Trae 官网切换账号，再重新授权。",traeResult:"未能验证 Trae 授权结果。",traeChecking:"Trae 额度验证失败。",traeSaving:"配置已更改或无法保存。"};
  const server=s.server=createServer({maxHeaderSize:65536},async(req,res)=>{
    const reply=(code,text)=>{res.writeHead(code,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Referrer-Policy":"no-referrer","Content-Security-Policy":"default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'none'","Connection":"close"});res.end("<script>history.replaceState(null,'','/')</script>"+text)};
    if(req.headers.host!=="127.0.0.1:"+server.address()?.port)return reply(403,"拒绝访问");
    if(req.method==="GET"&&req.url===launch&&live()&&!s.launched){
      s.launched=true;
      res.writeHead(302,{"Location":s.provider,"Set-Cookie":cookie+"; HttpOnly; Path=/authorize; SameSite=Lax; Max-Age=600","Cache-Control":"no-store","Referrer-Policy":"no-referrer","Connection":"close"});
      return res.end();
    }
    const navigation=!req.headers.origin&&req.headers["sec-fetch-mode"]==="navigate"&&
      req.headers["sec-fetch-dest"]==="document"&&(req.headers.cookie||"").split(/; */).includes(cookie);
    if(!s.launched||(!navigation&&req.headers.origin!==origin))return reply(403,"请从渠道中心重新发起授权。");
    if(req.method==="GET"&&req.url?.startsWith("/authorize?")&&s.status!=="waiting")
      return reply(200,s.status==="signed-in"?"授权已完成，请返回渠道中心。":(reasons[s.stage]||"授权未完成。")+" 原配置未更改。");
    res.setHeader("Access-Control-Allow-Origin",origin);
    res.setHeader("Access-Control-Allow-Methods","GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers","Content-Type");
    if(req.method==="OPTIONS"){
      if(req.headers["access-control-request-private-network"]==="true")res.setHeader("Access-Control-Allow-Private-Network","true");
      s.stage="traePreflight";
      return res.writeHead(204).end();
    }
    try{
      const url=new URL(req.url,"http://127.0.0.1"), q=url.searchParams;
      if(req.method!=="GET"||url.pathname!=="/authorize"||!live()||s.busy)return reply(403,"无效或已结束的授权");
      if(!q.has("userJwt")&&!q.has("refreshToken")&&!q.has("error"))return reply(400,"未收到授权结果");
      s.busy=true;
      s.stage="traeResult";
      if(q.has("error"))throw Error();
      let jwt=q.has("userJwt")?JSON.parse(q.get("userJwt")):{};
      if(!jwt?.Token&&!jwt?.token){
        const refreshToken=q.get("refreshToken");
        if(!refreshToken||!doc.userId||q.get("scope")!=="trae")throw Error();
        jwt=await exchange({refreshToken});
      }
      const token=jwt.Token??jwt.token;
      const payload=JSON.parse(Buffer.from(token.split(".")[1],"base64url"));
      const userId=String(payload.data?.id??"");
      if(!userId||!(payload.exp*1000>Date.now()))throw Error();
      const different=Boolean(doc.userId&&String(doc.userId)!==userId);
      if(different&&!replacing){
        s.stage="traeWrong";s.status="failed";return reply(409,"账号不匹配，请使用该渠道的原账号。原配置未改动。");
      }
      s.stage="traeChecking";const check=await fetch("https://api.trae.cn/trae/api/v2/pay/ide_user_ent_usage",{
        method:"POST",redirect:"error",signal:AbortSignal.timeout(15000),
        headers:{"Content-Type":"application/json",Authorization:"Cloud-IDE-JWT "+token,"x-ide-token":token},
        body:JSON.stringify({req_source:1})
      });
      if(!check.ok||!(await check.json()).usage_summary)throw Error();
      s.stage="traeSaving";const current=targets()[id];
      if(!live()||current?.external||current?.path!==target.path||snapshot(target.path).hash!==hash)throw Error();
      if(different||!doc.userId){
        for(const [other,t] of Object.entries(targets())){
          if(other===id||t.kind!=="trae"||!t.path||t.external)continue;
          if(String(snapshot(t.path).doc.userId)===userId){
            s.stage="traeDuplicate";s.status="failed";
            return reply(409,reasons[s.stage]);
          }
        }
      }
      const refreshToken=jwt.RefreshToken??jwt.refreshToken??q.get("refreshToken")??undefined;
      const end=time(jwt.refreshExpiredAt??jwt.RefreshExpireAt??jwt.refreshExpireAt??q.get("refreshExpireAt"));
      const data={...doc,product:"cn",userId,token,refreshToken,refreshDisabled:!refreshToken,
        expiredAt:new Date(payload.exp*1000).toISOString(),exportedAt:new Date().toISOString(),
        refreshExpiredAt:end>0?new Date(end).toISOString():undefined};
      if(different){
        delete data.account;
        delete data.boundDeviceId;
        const username=payload.data?.username;
        data.account={username:typeof username==="string"&&username.length<80?username:"Trae · "+userId.slice(-4)};
      }
      if(save(id,JSON.stringify(data))[0]!==200)throw Error();
      s.stage=undefined;s.status="signed-in";
      reply(200,"Trae 授权完成，额度验证通过。可关闭此页并返回渠道中心。");
    }catch{
      if(live())s.status="failed";
      reply(400,(reasons[s.stage]||"授权未完成。")+" 原配置未更改。");
    }
  });
  sessions.set(id,s);
  s.timer=setTimeout(()=>stop(s),ttl);s.timer.unref();
  try{
    await new Promise((ok,no)=>server.once("error",no).listen(0,"127.0.0.1",ok));
    if(!live())throw Error();
    const callback="http://127.0.0.1:"+server.address().port+"/authorize";
    const url=new URL("/authorization",origin);
    url.search=new URLSearchParams({login_version:"1",auth_from:"trae",auth_type:"local",
      client_id:"ono9krqynydwx5",redirect:"0",login_trace_id:randomUUID(),auth_callback_url:callback,
      ...(doc.deviceId?{device_id:doc.deviceId}:{})});
    s.provider=url.href;
    return {ok:true,state:s.state,authUrl:"http://127.0.0.1:"+server.address().port+launch,expiresInMs:ttl};
  }catch{stop(s);return fail}
}
