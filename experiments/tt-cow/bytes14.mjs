// Independent size audit. Keep all observer work out of the timing bundle.
// Only lengths and synthetic digests leave the offline fixture browser.
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {build} from 'vite';
import {sha} from './build11.mjs';
import {targets,transform14} from './build14.mjs';
const [base,out,mode='full']=process.argv.slice(2),smoke=mode==='smoke';
const ref=JSON.parse(readFileSync('measurements-round13.json'));
const seeds=JSON.parse(readFileSync('measurements-round11.json')).env;
function observe14(d){
  const physical=[],set=d.native.setJson;
  d.native.setJson=async arg=>{
    await set(arg);
    physical.push(arg.value);
  };
  return async checkpoint=>{
    const encode=x=>new TextEncoder().encode(JSON.stringify(x));
    const digest=async x=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',encode(x))),
      u=>u.toString(16).padStart(2,'0')).join('');
    const writes=[],headers=[];
    for(const [index,value] of physical.entries()){
      const length=encode(value).length;
      let contribution=0;
      async function walk(v){
        if(!v||typeof v!=='object')return;
        if(v.format==='lab-checkpoint-v5'){
          const compressed=Uint8Array.from(atob(v.body),x=>x.charCodeAt(0));
          const text=await new Response(new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
          const decoded=JSON.parse(text),head=decoded.slot.current;
          if(head.data.id!==checkpoint.id)return;
          const raw=encode(decoded).length;
          if(!head.generationId||!head.updatedAt||!head.createdAt)throw Error('missing metadata');
          const metadata=await digest([head.generationId,head.createdAt,head.updatedAt]);
          // Remove metadata on the decoded audit copy only, after cold validation.
          // All revision, record, segment and reference fields stay in the proof.
          delete head.generationId;delete head.createdAt;delete head.updatedAt;
          headers.push({index,raw,compressed:compressed.length,base64:v.body.length,normalized:await digest(decoded),metadata});
          contribution+=v.body.length;
          return;
        }
        for(const child of Object.values(v))if(child&&typeof child==='object')await walk(child);
      }
      await walk(value);
      writes.push([length,contribution]);
    }
    physical.length=0;
    return {writes,headers};
  };
}
const names=new Map(targets.map(f=>[resolve(f).replaceAll('\\','/'),f])),seen={};
const buildResult=await build({configFile:false,logLevel:'error',plugins:[{name:'lab14-bytes',enforce:'pre',transform(src,id){
  const f=names.get(id.replaceAll('\\','/'));if(!f)return;
  let code=transform14(src,f,'browser');
  if(f==='trial10.mjs'){
    const a='const prior=d.io.reads',z='return {n,size,add,traced,ms,io,';
    assert.ok(code.includes(a)&&code.includes(z));
    code=observe14.toString()+'\n'+code.replace(a,'const inspectBytes14=observe14(d); '+a)
      .replace(z,'return {audit:await inspectBytes14(g.checkpoint),n,size,add,traced,ms,io,');
  }
  seen[f]=sha(code);return {code,map:null};
}}],build:{write:false,lib:{entry:resolve('trial10.mjs'),formats:['es'],fileName:()=>'audit.js'},rolldownOptions:{output:{codeSplitting:false}}}});
assert.equal(Object.keys(seen).length,targets.length);
const js=[buildResult].flat()[0].output[0].code;
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_ENTRY).href);
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,
  args:['--disable-background-networking','--disable-sync','--no-first-run']});
const samples=[],checks=[],fingerprints=new Set();
try{
  for(const n of (smoke?[500]:[500,1000,2000,4000])){
    const input=readFileSync(join(base,'base-'+n+'.json'),'utf8');
    assert.equal(sha(input),seeds.find(x=>x.n===n).fixtureHash);
    for(const platform of ['Android','Windows']){
      const mobile=platform==='Android';
      const ctx=await browser.newContext({isMobile:mobile,hasTouch:mobile,serviceWorkers:'block',
        viewport:mobile?{width:360,height:751}:{width:1280,height:720}});
      try{
        const page=await ctx.newPage(),errors=[];
        page.on('pageerror',e=>errors.push(e.message));
        await page.route('**/*',route=>{
          if(route.request().url()==='https://tt.invalid/')return route.fulfill({contentType:'text/html',body:'<meta name="viewport" content="width=device-width, initial-scale=1">',
            headers:{'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'}});
          if(route.request().url()==='https://tt.invalid/snapshot')return route.fulfill({contentType:'application/json',body:input});
          return route.abort();
        });
        await page.goto('https://tt.invalid/');
        await page.evaluate(async({js,platform})=>{
          Object.defineProperty(navigator,'userAgentData',{value:{platform}});
          globalThis.__TAURITAVERN__={api:{extension:{store:{}}}};
          const m=await import(URL.createObjectURL(new Blob([js],{type:'text/javascript'})));
          const input=await (await fetch('/snapshot')).json(),{rev}=await m.verifyInput(input);
          globalThis.runBytes=async({add,budget})=>{
            const phases=[];
            globalThis.__bench11={enabled:true,sha:0,report(){}};
            globalThis.__lab13={limit:128,budget,opened:k=>phases.push(k)};
            try{return {...await m.trial(input,16,add,false,rev),phases};}
            finally{delete globalThis.__lab13;delete globalThis.__bench11;}
          };
        },{js,platform});
        for(const add of (smoke?[5]:[5,128]))for(const budget of [0,128]){
          const r=await page.evaluate(v=>globalThis.runBytes(v),{add,budget});
          const c=ref.scope.previous.find(x=>x.n===n&&x.add===add);
          assert.deepEqual([r.root,r.checkpoint,r.graph,r.rev],[c.root,c.checkpoint,c.graph,c.rev]);
          assert.deepEqual(r.phases,budget?['prepare','pre','assembly','store']:['prepare','pre','store']);
          assert.deepEqual(errors,[]);
          const {writes,headers}=r.audit;
          assert.equal(writes.length,r.io.writes);
          assert.equal(writes.reduce((v,b)=>v+b[0],0),r.io.bytes);
          assert.ok(headers.length>0);
          for(const h of headers){
            assert.equal(h.base64,4*Math.ceil(h.compressed/3));
            fingerprints.add(h.metadata);
          }
          samples.push({n,platform,add,budget,bytes:r.io.bytes,headers,writes});
          console.log(n,platform,add,budget,r.io.bytes,headers.map(h=>h.base64).join('/'));
        }
      }finally{await ctx.close();}
    }
  }
}finally{await browser.close();}
assert.equal(fingerprints.size,samples.length);
for(const [key,rows] of Object.entries(Object.groupBy(samples,r=>r.n+'/'+r.add))){
  const signature=r=>[r.headers.map(h=>[h.index,h.raw,h.normalized]),r.writes.map(([v,b])=>v-b)];
  const baseline=signature(rows[0]);
  for(const r of rows)assert.deepEqual(signature(r),baseline,key);
  const volumes=rows.map(r=>r.bytes);
  checks.push({key,nonHeaderBytes:baseline[1].reduce((v,b)=>v+b,0),
    range:[Math.min(...volumes),Math.max(...volumes)],spread:Math.max(...volumes)-Math.min(...volumes)});
}
writeFileSync(out,JSON.stringify({hash:sha(js),seen,samples,checks},null,2)+'\n',{flag:'wx'});
console.log('verified',samples.length,checks);
