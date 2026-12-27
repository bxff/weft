import { expect,test } from "bun:test";
import { randomBytes } from "node:crypto";
import { startCloud } from "../src/server";
import { verifyStorageUsage } from "../src/storage-usage";
import { jwt,origin,owner,peer,relayFixture } from "./hosted-fixture";
import { directory,feed,libraryId,seed,sizedSave } from "./relay-fixture";
import { digest,identity,save,tag } from "./pack-fixture";

const root="/api/encrypted/v3/"+directory;
const headers=(user=owner)=>({authorization:"Bearer "+jwt(user),origin});
const envelope=(box:string,slot="r")=>JSON.stringify([box.repeat(160),{recovery:slot.repeat(80)}]);

test("signed enrollment is atomic and idempotent, including two competing first browsers", async () => {
  await using f=await relayFixture();
  const route=f.base+"/api/account/library";
  const post=(data:unknown,auth:Record<string,string>=headers())=>fetch(route,{method:"POST",headers:auth,body:JSON.stringify(data)});
  const first=save(identity(),directory,1);
  const setup={generation:0,root:directory,anchor:first.commitment,save:first,before:null,envelope:envelope("A")};
  expect(await (await post(null)).json()).toMatchObject({existing:false,generation:0,import:false});
  expect((await post({...setup,envelope:"{}"})).status).toBe(400);
  expect((await post(setup,{...headers(),origin:"https://other.invalid"})).status).toBe(403);
  expect((await post(setup,{"x-api-key":(await f.cloud.store.mintApiKey(owner,"client")).key})).status).toBe(401);
  const conflict=save(identity(),directory,1);
  const inputs=[setup,{...setup,save:conflict,anchor:conflict.commitment,envelope:envelope("B")}];
  const replies=await Promise.all(inputs.map(body=>post(body)));
  expect(replies.map(r=>r.status).sort()).toEqual([200,409]);
  const accepted=inputs[replies.findIndex(r=>r.ok)]!;
  const before=digest(accepted.envelope);
  expect(await (await post(accepted)).json()).toMatchObject({tag:before,generation:0,root:directory});
  expect((await f.db.sql`SELECT n FROM pack_runs WHERE user_id=${owner}`)[0].n).toBe(1);
  expect(await (await post(null,headers(peer))).json()).toMatchObject({existing:false});
  const rewrap={anchor:accepted.anchor,generation:0,root:directory,before,
    envelope:envelope(accepted.envelope===setup.envelope?"A":"B","c")};
  expect((await post({...rewrap,anchor:"aa".repeat(32)})).status).toBe(409);
  expect((await post(rewrap)).status).toBe(200);
  expect((await post(accepted)).status).toBe(409);
  expect((await post({...rewrap,rotate:true})).status).toBe(409);
});

test("rotation atomically changes the directory, private catalogue, object generation and active public access", async () => {
  await using f=await relayFixture();
  const store=f.cloud.store;
  const post=(path:string,data:unknown,auth:Record<string,string>=headers())=>fetch(f.base+path,{method:"POST",headers:auth,body:JSON.stringify(data)});
  const access=(data:unknown)=>post("/api/account/library",data);
  const dirWriter=identity(),catWriter=identity();
  const marker=save(dirWriter,directory,1);
  const profile=envelope("A");
  expect((await access({root:directory,generation:0,before:null,anchor:marker.commitment,envelope:profile,save:marker})).status).toBe(200);
  const old=await seed(store,owner,libraryId,save(catWriter,libraryId,1));
  const removed=await store.mintDeviceToken(owner,"removed");
  const [device]=await store.list(owner,"device");
  const stale=await store.mintDeviceToken(owner,"stale");
  const api=await store.mintApiKey(owner,"client");
  const publicStream="c1".repeat(16), dormant="c2".repeat(16);
  const guest="weft_share_"+randomBytes(32).toString("hex");
  expect((await post("/api/shares",{stream:publicStream,tokenHash:digest(guest),role:"edit"})).status).toBe(200);
  const guestHeaders={authorization:"Bearer "+guest};
  const guestRead=()=>fetch(f.base+"/api/shares/access",{headers:guestHeaders});
  expect((await guestRead()).status).toBe(200);
  const guestSave=save(identity(),publicStream,1,1);
  const stage=async (path:string) => {
    const data=randomBytes(257),id=digest(data);
    expect((await fetch(f.base+path+"/objects/"+id,{method:"PUT",headers:headers(),body:data})).status).toBe(200);
    return id;
  };
  const rootId=await stage(root), catId=await stage(feed);
  const rotated=save(dirWriter,directory,2,1,[rootId]);
  const catalogue=save(catWriter,libraryId,2,1,[catId]);
  const expected=[
    {stream:directory,tag:tag(directory,[marker])},
    {stream:libraryId,tag:tag(libraryId,[old])},
    {stream:publicStream,tag:tag(publicStream,[])},
    {stream:dormant,tag:tag(dormant,[])},
  ];
  const input={generation:0,rotate:true,root:directory,before:digest(profile),anchor:rotated.commitment,
    envelope:envelope("B"),save:rotated,revokeDevice:device!.id,expected,additional:[{stream:libraryId,save:catalogue}]};
  expect((await post("/api/encrypted/v3/"+publicStream+"/append",{saves:[guestSave]},guestHeaders)).status).toBe(200);
  expect((await access(input)).status).toBe(409);
  expected[2]!.tag=tag(publicStream,[guestSave]);
  const initial=await seed(store,owner,dormant);
  expect((await access(input)).status).toBe(409);
  expected[3]!.tag=tag(dormant,[initial]);
  await f.db.sql`INSERT INTO sync_window(user_id,library,root,anchor,opened,used,state)
    VALUES (${owner},${dormant},${directory},${initial.commitment},0,0,'tablet')`;
  expect((await access(input)).status).toBe(409);
  expect(await (await access(null)).json()).toMatchObject({envelope:profile,generation:0});
  await f.db.sql`UPDATE sync_window SET state='online' WHERE user_id=${owner} AND library=${dormant}`;
  expect((await access({...input,expected:expected.slice(1)})).status).toBe(409);
  expect((await access({...input,additional:[...input.additional,...input.additional]})).status).toBe(400);
  const wrong=save(dirWriter,directory,2,1,["a1".repeat(32)]);
  expect((await access({...input,save:wrong,anchor:wrong.commitment})).status).toBe(409);
  expect((await guestRead()).status).toBe(200);
  expect((await store.lookup("device",removed))?.userId).toBe(owner);
  expect((await f.db.sql`SELECT 1 FROM pack_objects WHERE generation=0 AND expires_at IS NOT NULL`).length).toBe(2);
  expect(await (await access(null)).json()).toMatchObject({envelope:profile,generation:0});
  for (let i=0;i<2;i++) expect(await (await access(input)).json()).toMatchObject({envelope:input.envelope,generation:1});
  expect((await f.db.sql`SELECT 1 FROM pack_objects WHERE generation=1 AND expires_at IS NULL`).length).toBe(2);
  expect((await guestRead()).status).toBe(401);
  for (const auth of [{"x-device-token":stale},{"x-api-key":api.key}]) {
    const response=await fetch(f.base+root+"/inventory",{headers:auth});
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({error:"reconnect-required",generation:1});
  }
  expect((await fetch(f.base+root+"/inventory",{headers:{"x-device-token":removed}})).status).toBe(401);
  const fresh=await store.mintDeviceToken(owner,"new");
  const result=await fetch(f.base+feed+"/inventory",{headers:{"x-device-token":fresh}});
  expect(await result.json()).toMatchObject({generation:1,tag:tag(libraryId,[old,catalogue])});
  expect((await access({...input,revokeDevice:undefined})).status).toBe(409);
});

test("conditional directory checks protect staged objects, commits, independent idle tags and exact owners", async () => {
  await using f=await relayFixture();
  const dir=await seed(f.cloud.store,owner,directory);
  const token=await f.cloud.store.mintDeviceToken(owner,"test");
  const auth={"x-device-token":token};
  const stamp=directory+"/"+tag(directory,[dir]);
  const object=randomBytes(500);
  const id=digest(object);
  const url=f.base+feed+"/objects/"+id;
  const put=(head:string)=>fetch(url,{method:"PUT",headers:{...auth,"x-weft-directory":head},body:object});
  const first=save(identity(),libraryId,1,0,[id]);
  const append=(head:string)=>fetch(f.base+feed+"/append",{method:"POST",headers:{...auth,"x-weft-directory":head},
    body:JSON.stringify({saves:[first]})});
  expect((await put("invalid")).status).toBe(409);
  expect((await put(stamp)).status).toBe(200);
  const changed=await seed(f.cloud.store,owner,directory);
  expect((await append(stamp)).status).toBe(409);
  expect((await f.db.sql`SELECT 1 FROM pack_objects WHERE expires_at IS NOT NULL`).length).toBe(1);
  const latest=directory+"/"+tag(directory,[dir,changed]);
  expect((await append(latest)).status).toBe(200);
  expect(await (await fetch(url,{headers:auth})).bytes()).toEqual(new Uint8Array(object));
  expect((await fetch(url,{headers:headers(peer)})).status).toBe(404);
  const childTag=tag(libraryId,[first]);
  const changes=(input:unknown,credentials:Record<string,string>=auth)=>fetch(f.base+"/api/encrypted/v3/changes",
    {method:"POST",headers:credentials,body:JSON.stringify(input)});
  expect(await (await changes([[directory,stamp.split("/")[1]],[libraryId,childTag]])).json()).toEqual([directory]);
  expect(await (await changes([[directory,latest.split("/")[1]],[libraryId,childTag]])).json()).toEqual([]);
  expect((await changes([[libraryId,null],[libraryId,childTag]])).status).toBe(400);
  expect(await (await changes([[libraryId,childTag]],headers(peer))).json()).toEqual([libraryId]);
  expect((await fetch(f.base+"/api/encrypted/commit",{method:"POST",headers:auth})).status).toBe(426);
});

test("tablet-only reports and covers bind the owner, directory, generation and inventory without renewing opens", async () => {
  await using f=await relayFixture();
  const store=f.cloud.store;
  const token=await store.mintDeviceToken(owner,"physical");
  const auth={"x-device-token":token};
  const api={"x-api-key":(await store.mintApiKey(owner,"client")).key};
  const dir=await seed(store,owner,directory);
  const book=await seed(store,owner);
  await seed(store,peer,directory);
  await seed(store,peer);
  const before=await store.usageTotal(owner);
  const rootTag=tag(directory,[dir]), tip=tag(libraryId,[book]);
  const get=(path:string,credentials:Record<string,string>)=>fetch(f.base+path,{headers:credentials});
  const put=(path:string,body:Uint8Array<ArrayBuffer>,credentials:Record<string,string>)=>fetch(f.base+path,{
    method:"PUT",headers:{"x-weft-generation":"0",...credentials},body});
  const report=Buffer.alloc(50,1);
  expect((await put(root+"/status",report,api)).status).toBe(403);
  expect((await put(root+"/status",report,auth)).status).toBe(204);
  expect((await get(root+"/status",auth)).status).toBe(403);
  expect((await get(root+"/status",api)).status).toBe(403);
  expect((await get(root+"/status",{authorization:headers().authorization})).status).toBe(200);
  expect((await get(root+"/status",{...headers(),origin:"https://other.invalid"})).status).toBe(403);
  expect((await get(root+"/status",{authorization:"Bearer "+jwt(owner,"https://other.invalid")})).status).toBe(403);
  expect(await (await get(root+"/status",headers())).json()).toMatchObject([{sealed:report.toString("hex")}]);
  expect(await (await get(root+"/status",headers(peer))).json()).toEqual([]);
  const cover=Buffer.alloc(1000,2);
  const path=feed+"/cover";
  const scope={"x-weft-directory":directory+"/"+rootTag,"x-base-revision":tip};
  const lists=(op:string,credentials:Record<string,string>)=>fetch(f.base+root+"/"+op,
    {method:"POST",headers:credentials,body:JSON.stringify([libraryId])});
  expect((await lists("missing-covers",api)).status).toBe(403);
  expect(await (await lists("missing-covers",auth)).json()).toEqual([libraryId]);
  expect((await put(path,cover,{...scope,...api})).status).toBe(403);
  expect((await put(path,cover,{...scope,...auth,"x-base-revision":rootTag})).status).toBe(409);
  expect((await put(path,cover,{...scope,...auth,"x-weft-generation":"1"})).status).toBe(409);
  expect((await put(path,cover,{...scope,...auth})).status).toBe(204);
  expect(await (await lists("missing-covers",auth)).json()).toEqual([]);
  expect((await put(path,cover,{...scope,...auth,"if-none-match":"*"})).status).toBe(412);
  const response=await get(path,api);
  expect(response.headers.get("x-base-revision")).toBe(tip);
  const etag=response.headers.get("etag")!;
  expect(await response.bytes()).toEqual(new Uint8Array(cover));
  expect((await get(path,{...auth,"if-none-match":etag})).status).toBe(204);
  expect((await get(path,headers(peer))).status).toBe(404);
  expect(await store.usageTotal(owner)).toBe(before);
  expect((await f.db.sql`SELECT 1 FROM sync_window`).length).toBe(0);
  await f.db.sql`UPDATE encrypted_covers SET bytes='bad'::bytea WHERE user_id=${owner}`;
  expect((await get(path,auth)).status).toBe(404);
  expect(await (await lists("missing-covers",auth)).json()).toEqual([libraryId]);
});

test("a cold cover certifies only this account's live private tag and generation", async () => {
  await using f=await relayFixture();
  const store=f.cloud.store, sql=f.db.sql, route=f.base+feed+"/cover";
  const dir=await seed(store,owner,directory), book=await seed(store,owner);
  await seed(store,peer,libraryId,book);
  const tip=tag(libraryId,[book]), bytes=Buffer.alloc(800,2);
  const accept="application/vnd.weft.cover-v3", current={accept,"x-weft-generation":"0"};
  const get=(auth:Record<string,string>,extra:Record<string,string>=current)=>fetch(route,{headers:{...auth,...extra}});
  const api=await store.mintApiKey(owner,"preview"), reader={"x-api-key":api.key};
  expect((await fetch(route,{method:"PUT",headers:{
    "x-device-token":await store.mintDeviceToken(owner,"tablet"),"x-base-revision":tip,
    "x-weft-directory":directory+"/"+tag(directory,[dir]),"x-weft-generation":"0",
  },body:bytes})).status).toBe(204);
  const before=await store.usageTotal(owner);
  for (const auth of [reader,{authorization:headers().authorization}]) {
    const res=await get(auth);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(accept);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.get("x-base-revision")).toBe(tip);
    expect(res.headers.get("etag")).toBe('"'+digest(bytes)+'"');
    expect(await res.bytes()).toEqual(new Uint8Array(bytes));
  }
  for (const extra of [{},{accept},{"x-weft-generation":"0"}])
    expect((await get(reader,extra)).headers.get("content-type")).toBe("application/octet-stream");
  expect((await get(reader,{accept,"x-weft-generation":"1"})).status).toBe(409);
  expect((await get(headers(peer))).status).toBe(404);
  expect(await store.usageTotal(owner)).toBe(before);
  expect(await sql`SELECT 1 FROM sync_window`).toHaveLength(0);
  await sql`INSERT INTO sync_window(user_id,library,root,anchor,opened,used,state)
    VALUES (${owner},${libraryId},${directory},${book.commitment},0,0,'tablet')`;
  expect((await get(reader)).status).toBe(423);
  await sql`UPDATE sync_window SET state='online' WHERE user_id=${owner}`;
  // Even if an old row survives a stream replacement it carries no proof.
  await sql`UPDATE pack_streams SET shared=true,share_generation=1 WHERE user_id=${owner} AND stream=${libraryId}`;
  expect((await get(reader)).status).toBe(404);
  await sql`UPDATE pack_streams SET shared=false,share_generation=NULL WHERE user_id=${owner} AND stream=${libraryId}`;
  await seed(store,owner);
  const stale=await get(reader);
  expect(stale.status).toBe(404);
  expect(stale.headers.has("x-base-revision")).toBe(false);
  expect((await get(reader,{})).headers.get("x-base-revision")).toBe(tip);
  await store.revoke(owner,"apikey",api.id);
  expect((await get(reader)).status).toBe(401);
});

test("browser previews stay with the owning account and current signed paper", async () => {
  await using f=await relayFixture();
  const store=f.cloud.store;
  const dir=await seed(store,owner,directory);
  const book=await seed(store,owner,libraryId,sizedSave(libraryId,1,(4<<20)+1));
  // Even identical stream names and inventory tags have separate cover slots.
  await seed(store,peer,directory,dir);
  await seed(store,peer,libraryId,book);
  const tip=tag(libraryId,[book]), base=directory+"/"+tag(directory,[dir]);
  const tablet={"x-device-token":await store.mintDeviceToken(owner,"tablet")};
  const api={"x-api-key":(await store.mintApiKey(owner,"api")).key};
  const cover=Buffer.alloc(800,2), physical=Buffer.alloc(900,1);
  const put=(auth:Record<string,string>,body=cover,route="browser-cover")=>fetch(f.base+feed+"/"+route,{
    method:"PUT",body,headers:{"x-weft-generation":"0","x-base-revision":tip,"x-weft-directory":base,...auth}});
  const changes=async (auth:Record<string,string>,accept="application/vnd.weft.covers+json")=>
    (await fetch(f.base+"/api/encrypted/v3/changes",{method:"POST",headers:{...auth,accept},
      body:JSON.stringify([[libraryId,tip]])})).json();
  const read=(user:string)=>fetch(f.base+feed+"/cover",{headers:headers(user)});
  expect(await changes(headers(),"application/json")).toEqual([]);
  expect(await changes(tablet)).toEqual([]);
  expect(await changes(headers())).toEqual({changed:[],needed:[libraryId],available:[]});
  for (const auth of [api,tablet,{...headers(),origin:"https://other.invalid"}])
    expect((await put(auth)).status).toBe(403);
  expect((await put(headers(),cover,"cover")).status).toBe(403);
  expect((await put({...headers(),"x-weft-generation":"1"})).status).toBe(409);
  expect((await put({...headers(),"x-weft-directory":directory+"/"+tip})).status).toBe(409);
  const post=await fetch(f.base+feed+"/browser-cover",{method:"POST",headers:headers(),body:JSON.stringify([libraryId])});
  expect(post.status).toBe(404);
  for (const [version,overhead] of [[1,41],[2,57]] as const)
    expect((await put(headers(),Buffer.alloc((256<<10)+overhead+1,version))).status).toBe(413);
  await store.setUserQuota(owner,1);
  expect((await put(headers())).status).toBe(507);
  expect((await put(headers(peer))).status).toBe(204);
  expect((await read(owner)).status).toBe(404);
  expect(await changes(headers(peer))).toEqual({changed:[],needed:[],available:[libraryId]});
  expect(await changes(headers())).toEqual({changed:[],needed:[libraryId],available:[]});
  await store.setUserQuota(owner,0);
  expect((await put(headers())).status).toBe(204);
  expect((await put(tablet,physical,"cover")).status).toBe(204);
  expect((await put(headers())).status).toBe(204);
  expect(await (await read(owner)).bytes()).toEqual(new Uint8Array(physical));
  expect(await (await read(peer)).bytes()).toEqual(new Uint8Array(cover));
  await seed(store,owner);
  expect((await put(headers())).status).toBe(409);
  expect(await changes(headers())).toEqual({changed:[libraryId],needed:[],available:[]});
  expect(await f.db.sql`SELECT 1 FROM sync_window`).toHaveLength(0);
  await verifyStorageUsage(f.db.sql);
});

test("agreement reports from browsers, tablets and API clients stay inside one library and never change its history", async () => {
  await using f=await relayFixture();
  const store=f.cloud.store;
  const root=await seed(store,owner);
  const peerRoot=await seed(store,peer);
  const before=await store.usageTotal(owner);
  const endpoint=f.base+feed+"/agreement";
  const tip=tag(libraryId,[root]);
  const post=(auth:Record<string,string>,writer:string,stamp=tip)=>fetch(endpoint,{
    method:"POST",headers:auth,
    body:JSON.stringify({writer:writer.repeat(64),generation:0,tag:stamp,sealed:"11".repeat(50)}),
  });
  const bearer={authorization:headers().authorization};
  const tablet={"x-device-token":await store.mintDeviceToken(owner,"tablet")};
  const api={"x-api-key":(await store.mintApiKey(owner,"client")).key};
  expect((await post({...bearer,origin:"https://wrong.invalid"},"1")).status).toBe(403);
  expect(await (await post(bearer,"1")).json()).toEqual({peers:[]});
  expect((await (await post(tablet,"2")).json()).peers).toHaveLength(1);
  expect((await (await post(api,"3")).json()).peers).toHaveLength(2);
  expect((await post(headers(peer),"4")).status).toBe(409);
  expect(await (await post(headers(peer),"4",tag(libraryId,[peerRoot]))).json()).toEqual({peers:[]});
  expect((await (await fetch(f.base+feed+"/inventory",{headers:bearer})).json()).tag).toBe(tip);
  expect(await store.usageTotal(owner)).toBe(before);
  await store.stageAccountPurge(owner);
  expect(await f.db.sql`SELECT 1 FROM pack_agreements WHERE user_id=${owner}`).toHaveLength(0);
});

test("two listeners sustain overlapping grants, retries and isolated reads for forty active accounts", async () => {
  await using f=await relayFixture(false,true,{WEFT_CAPACITY_BYTES:"1000000000"});
  const other=await startCloud({port:0,testLocal:true,db:f.db.url});
  try {
    const urls=[f.base+feed,"http://127.0.0.1:"+other.port+feed] as const;
    const writer=identity();
    // Even the writer, scope and sequence numbers coincide across owners.
    // Interleave ordinary credential lookups and reserved transactions on
    // both listeners. Each account must still see only its own ciphertext.
    const clients=await Promise.all(Array.from({length:40},async (_,i)=>{
      const key=await f.cloud.store.mintApiKey("test-owner-"+i,"sync");
      return {headers:{"x-api-key":key.key},saves:Array.from({length:24},(_,n)=>
        save(writer,libraryId,n+1,0,[],Buffer.from(i+"."+n)))};
    }));
    const outcomes=await Promise.allSettled(clients.map(async ({headers,saves})=>{
      const request=async (url:string,path:string,value?:unknown)=>{
        const response=await fetch(url+path,{headers,...(value!==undefined && {method:"POST",body:JSON.stringify(value)})});
        expect(response.status).toBe(200);
        return response.json();
      };
      const pieces=[0,1,2].map(offset=>({saves:saves.filter((_,i)=>i%3===offset)}));
      await Promise.all(urls.flatMap(url=>pieces.map(piece=>request(url,"/append",piece))));
      const inventory=await request(urls[0],"/inventory");
      expect(inventory.tag).toBe(tag(libraryId,saves));
      const read=await request(urls[1],"/read",{want:inventory.have});
      expect(read.saves).toEqual(saves);
    }));
    for (const result of outcomes) if (result.status==="rejected") throw result.reason;
    expect((await f.db.sql`SELECT sum(n)::int AS n FROM pack_runs WHERE prior=0`)[0].n).toBe(40*24);
    await verifyStorageUsage(f.db.sql);
  } finally { await other.stop(); }
},120_000);
test("preview hints and uploads never include a shared stream", async () => {
  await using f=await relayFixture();
  const dir=await seed(f.cloud.store,owner,directory);
  const token="weft_share_"+randomBytes(32).toString("hex");
  const grant={stream:libraryId,role:"edit",tokenHash:digest(token)};
  const guest={authorization:"Bearer "+token};
  expect((await fetch(f.base+"/api/shares",{method:"POST",headers:headers(),body:JSON.stringify(grant)})).status).toBe(200);
  const book=save(identity(),libraryId,1,1,[],Buffer.alloc((4<<20)-64));
  expect((await fetch(f.base+feed+"/append",{method:"POST",headers:headers(),body:JSON.stringify({saves:[book]})})).status).toBe(200);
  const tip=tag(libraryId,[book]);
  const query=await fetch(f.base+"/api/encrypted/v3/changes",{method:"POST",
    headers:{...headers(),accept:"application/vnd.weft.covers+json"},body:JSON.stringify([[libraryId,tip]])});
  expect(await query.json()).toEqual({changed:[],needed:[],available:[]});
  expect((await fetch(f.base+feed+"/inventory",{headers:guest})).status).toBe(200);
  for (const auth of [headers(),guest]) {
    const result=await fetch(f.base+feed+"/browser-cover",{method:"PUT",body:Buffer.alloc(512,2),headers:{...auth,
      "x-weft-generation":"0","x-base-revision":tip,"x-weft-directory":directory+"/"+tag(directory,[dir])}});
    expect(result.status).toBe(404);
  }
});

test("only owner preview probes count live attachments, per account and stream", async () => {
  await using f=await relayFixture();
  const store=f.cloud.store;
  const dir=await seed(store,owner,directory);
  const first=await seed(store,owner);
  await seed(store,peer,directory,dir);
  await seed(store,peer,libraryId,first);
  const ids:string[]=[];
  for (let i=0;i<15;i++) {
    const data=randomBytes(257),id=digest(data);
    const response=await fetch(f.base+feed+"/objects/"+id,{method:"PUT",headers:headers(),body:data});
    expect(response.status).toBe(200);
    ids.push(id);
  }
  const media="application/vnd.weft.covers+json";
  const sizes=async (user=owner,accept=media)=> (await fetch(f.base+root+"/sizes",{
    method:"POST",headers:{...headers(user),accept},body:JSON.stringify([libraryId])})).json();
  const second=await seed(store,owner,libraryId,save(identity(),libraryId,1,0,ids.slice(0,14).sort()));
  // The staged fifteenth object does not count.
  expect(await sizes()).toEqual([expect.any(Number)]);
  const third=await seed(store,owner,libraryId,save(identity(),libraryId,1,0,ids.slice(14)));
  expect(await sizes()).toEqual([null]);
  const ordinary=await sizes(owner,"application/json");
  expect(ordinary).toEqual([expect.any(Number)]);
  const other=await sizes(peer);
  expect(other).toEqual([expect.any(Number)]);
  expect((await fetch(f.base+feed+"/browser-cover",{method:"PUT",body:Buffer.alloc(800,2),headers:{
    ...headers(),"x-weft-directory":directory+"/"+tag(directory,[dir]),"x-weft-generation":"0",
    "x-base-revision":tag(libraryId,[first,second,third])}})).status).toBe(204);
  expect(await sizes()).toEqual([{cover:ordinary[0]}]);
  // No checkpoint exists. A newer reader can still verify that the old
  // preview is a PDF, or skip this exact ID after identifying shifted ink.
  const v4=media+"; version=4";
  expect(await sizes(owner,v4)).toEqual([{cover:ordinary[0],prior:digest(Buffer.alloc(800,2))}]);
  expect(await sizes(owner,"application/json")).toEqual(ordinary);
  expect(await sizes(peer)).toEqual(other);
});

test("a same-revision preview upgrade follows the stored ciphertext through a relay rollback", async () => {
  await using f=await relayFixture();
  const dir=await seed(f.cloud.store,owner,directory);
  const book=await seed(f.cloud.store,owner,libraryId,sizedSave(libraryId,1,(4<<20)+1));
  const tip=tag(libraryId,[book]), old="application/vnd.weft.covers+json", next=old+"; version=4";
  const put=(accept:string,body:Buffer<ArrayBuffer>)=>fetch(f.base+feed+"/browser-cover",{method:"PUT",body,headers:{
    ...headers(),accept,"x-weft-directory":directory+"/"+tag(directory,[dir]),"x-weft-generation":"0",
    "x-base-revision":tip}});
  const hints=async (accept:string)=>(await fetch(f.base+"/api/encrypted/v3/changes",{
    method:"POST",headers:{...headers(),accept},body:JSON.stringify([[libraryId,tip]])})).json();
  const read=async ()=>(await fetch(f.base+feed+"/cover",{headers:headers()})).bytes();
  const stale=Buffer.alloc(812,2), current=Buffer.alloc(954,2);
  expect((await put(old,stale)).status).toBe(204);
  expect(await hints(old)).toMatchObject({available:[libraryId]});
  expect(await hints(next)).toMatchObject({needed:[libraryId]});
  expect((await put(next,current)).status).toBe(204);
  expect(await hints(next)).toMatchObject({available:[libraryId]});
  expect((await put(old,stale)).status).toBe(204);
  expect(await read()).toEqual(new Uint8Array(current));
  // Older relays know only these columns. Do not mistake a leftover
  // version number for evidence about a different ciphertext.
  await f.db.sql`UPDATE encrypted_covers SET bytes=${stale},id=${digest(stale)}
    WHERE user_id=${owner} AND library=${libraryId}`;
  expect(await hints(next)).toMatchObject({needed:[libraryId]});
  expect((await put(next,current)).status).toBe(204);
  expect(await read()).toEqual(new Uint8Array(current));
});

test("versioned owners can supply and reuse ordinary previews without exposing them across accounts", async () => {
  await using f=await relayFixture();
  const store=f.cloud.store;
  const dir=await seed(store,owner,directory), book=await seed(store,owner);
  await seed(store,peer,directory,dir);
  await seed(store,peer,libraryId,book);
  const plain="application/vnd.weft.covers+json", current=plain+"; version=4";
  const tip=tag(libraryId,[book]), accept=current;
  const changes=async (user=owner,accept=current)=>(await fetch(f.base+"/api/encrypted/v3/changes",{
    method:"POST",headers:{...headers(user),accept},body:JSON.stringify([[libraryId,tip]])})).json();
  const sizes=async (user=owner,accept=current)=>(await fetch(f.base+root+"/sizes",{
    method:"POST",headers:{...headers(user),accept},body:JSON.stringify([libraryId])})).json();
  const [size]=await sizes();
  expect(typeof size).toBe("number");
  expect(await changes(owner,plain)).toEqual({changed:[],needed:[],available:[]});
  expect(await changes()).toEqual({changed:[],needed:[libraryId],available:[]});
  expect((await fetch(f.base+feed+"/browser-cover",{method:"PUT",body:Buffer.alloc(812,2),headers:{
    ...headers(),accept,"x-base-revision":tip,"x-weft-generation":"0","x-weft-directory":directory+"/"+tag(directory,[dir])
  }})).status).toBe(204);
  expect(await sizes()).toEqual([{cover:size,renderable:true}]);
  expect(await sizes(owner,plain)).toEqual([size]);
  expect(await sizes(peer)).toEqual([size]);
  expect(await changes(peer)).toEqual({changed:[],needed:[libraryId],available:[]});
  expect(await changes()).toEqual({changed:[],needed:[],available:[libraryId]});
  await seed(store,owner);
  expect(await changes()).toEqual({changed:[libraryId],needed:[],available:[]});
  expect(typeof (await sizes())[0]).toBe("number");
  expect(await f.db.sql`SELECT 1 FROM sync_window`).toHaveLength(0);
});
