import {readFileSync,writeFileSync,appendFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {build} from 'vite';
import {mkdir,readFile,open} from 'node:fs/promises';
import {device,A,B,branch,seed} from './fixture.mjs';
import {prepareImage} from './compact.mjs';
import {prepareOther} from './duel9.mjs';
import {simulateSelection} from './measure.mjs';
import {apply,loadTrace,selectBranch} from './trace8.mjs';
const [input,output,mode='paired',count='20']=process.argv.slice(2);
assert.ok(['paired','high','smoke','disk'].includes(mode));
const hash=s=>createHash('sha256').update(s).digest('hex');
const root=process.env.TT_FIXTURE_ROOT, trialCount=Number(count);
const load=f=>{
  const bytes=readFileSync(join(root,f));
  assert.ok(readFileSync(join(root,'SHA256SUMS.txt'),'utf8').includes(hash(bytes)+'  '+f));
  return bytes.toString('utf8');
};
async function fixture(n){
  simulateSelection('Windows');
  const [header,...messages]=load('chat/TT-QA-'+String(n).padStart(3,'0')+'楼.jsonl').trim().split(/\r?\n/).map(JSON.parse);
  assert.ok(header.character_name.startsWith('TT-QA-')&&messages.length===n);
  const d=device(false),a=await seed(d,n/2,{messages});
  const dev=device('split',(await prepareImage(d.files,a,'split')).files,'runsHot');
  const b=await branch(dev,a,B);
  return JSON.stringify({qa:n,disk:mode==='disk',steps:[128],files:[...dev.files],
    child:{chat:b.chat,chatId:b.chatId,chatMetadata:b.chatMetadata},other:await prepareOther(1)});
}
async function high(){
  const {initial,runs,traceHash,batches}=loadTrace(input);
  const r=JSON.parse(readFileSync(new URL('./measurements-round8.json',import.meta.url)));
  assert.equal(r.traces.large.hash,traceHash);
  selectBranch();
  const d=device('split',new Map(initial.source),'runsHot'),store=d.adapter();
  await d.lab.fork(A,B,async()=>{for(const op of runs[0].ops)await apply(store,op);});
  return JSON.stringify({traceHash,steps:batches,files:[...d.files],child:runs[0].end.child,other:await prepareOther(4)});
}
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_ENTRY).href);
const built=await build({configFile:false,logLevel:'error',build:{write:false,lib:{entry:resolve('duel9.mjs'),formats:['es'],fileName:()=> 'app.js'},rolldownOptions:{output:{codeSplitting:false}}}});
const js=[built].flat()[0].output[0].code;
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,args:['--disable-background-networking','--disable-sync','--no-first-run']});
const log=record=>appendFileSync(output,JSON.stringify(record)+'\n');
try{
  writeFileSync(output,'',{flag:'wx'});
  const cases=mode==='paired'?[24,360]:mode==='high'?[3963]:mode==='disk'?[360]:[24];
  let folder,versions,files;
  const setDisk=async(platform,pair,size)=>{
    folder=join(output+'.data',platform+'-'+pair+'-'+size);
    await mkdir(folder,{recursive:true});
    versions=0;files=new Map();
  };
  for(const n of cases){
    const content=n===3963?await high():await fixture(n);
    const fixtureHash=hash(content);
    const baseline=new Map();
    const pairs=n===24?Math.min(trialCount,2):trialCount;
    console.log('ready',n,fixtureHash,content.length);
    const tabs=[],errors=[];
    for(const platform of ['Android','Windows']){
      const mobile=platform==='Android',viewport=mobile?{width:360,height:751}:{width:1280,height:720};
      const ctx=await browser.newContext({isMobile:mobile,hasTouch:mobile,viewport});
      const page=await ctx.newPage();
      if(mode==='disk'){
        await page.exposeFunction('diskWrite',async(key,value)=>{
          assert.ok(typeof key==='string'&&typeof value==='string'&&value.length<2097152);
          const path=join(folder,String(++versions)+'.json');
          const file=await open(path,'wx');
          try{await file.writeFile(value);await file.sync();}finally{await file.close();}
          files.set(key,{path,value});
        });
        await page.exposeFunction('diskRead',async key=>{
          const {path,value}=files.get(key);
          const text=await readFile(path,'utf8');
          assert.equal(text,value);
          return text;
        });
      }
      page.on('pageerror',e=>errors.push(e.message));
      await page.route('**/*',route=>{
        const url=route.request().url();
        if(url==='https://tt.invalid/')return route.fulfill({contentType:'text/html',body:'<meta name="viewport" content="width=device-width, initial-scale=1">',
          headers:{'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'}});
        if(url==='https://tt.invalid/snapshot')return route.fulfill({contentType:'application/json',body:content});
        return route.abort();
      });
      await page.goto('https://tt.invalid/');
      const init=await page.evaluate(async({platform,js})=>{
        Object.defineProperty(navigator,'userAgentData',{value:{platform}});
        globalThis.__TAURITAVERN__={api:{extension:{store:{}}}};
        const {trial}=await import(URL.createObjectURL(new Blob([js],{type:'text/javascript'})));
        const data=await (await fetch('/snapshot')).json();
        globalThis.runPair=(size,r)=>trial(data,size,r);
        return {crossOriginIsolated,touch:navigator.maxTouchPoints};
      },{platform,js});
      tabs.push({ctx,page,platform});
      log({type:'env',n,engine:browser.version(),viewport,platform,init,fixtureHash,pairs});
    }
    for(let pair=n===360?-1:0;pair<pairs;pair++){
      const order=pair%2?[32,16]:[16,32];
      for(const {platform,page} of (pair%2?tabs.slice().reverse():tabs)){
        for(const size of order){
          if(mode==='disk')await setDisk(platform,pair,size);
          const row=await page.evaluate(([s,r])=>globalThis.runPair(s,r),[size,(pair+4)%4]);
          if(mode==='disk'){
            assert.equal(versions,row.writes+1);
            for(const {path,value} of files.values())assert.equal(await readFile(path,'utf8'),value);
            row.flushed=versions;row.keys=files.size;
          }
          const sig=row.graph+row.front;
          if(!baseline.has('graph'))baseline.set('graph',sig);
          assert.equal(sig,baseline.get('graph'));
          if(n===3963){
            assert.equal(row.writes,size===16?313:220);
            assert.equal(row.graph,JSON.parse(readFileSync(new URL('./measurements-round8.json',import.meta.url))).registration.H.hash);
          }
          assert.deepEqual(errors,[]);
          log({type:pair<0?'warmup':'trial',platform,n,pair,...row});
          console.log(platform,n,pair,size,row.ms,row.slowest,row.writes);
        }
      }
    }
    for(const {ctx} of tabs)await ctx.close();
    assert.deepEqual(errors,[]);
  }
  log({type:'done',mode});
}finally{await browser.close();}
