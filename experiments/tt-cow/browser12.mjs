import assert from 'node:assert/strict';
import {readFileSync,appendFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {bundle11,sha} from './build11.mjs';
import {bundle12} from './build12.mjs';
import {attribute} from './timeline12.mjs';
// Run only on this fresh, headless test process. Retain timing and thread numbers only.
async function startTrace(browser){
  const c=await browser.newBrowserCDPSession(),events=[];
  c.on('Tracing.dataCollected',({value})=>{
    for(const {pid,tid,name,ts,dur,ph} of value){
      if(name==='r12.begin'||name==='r12.end'||(ph==='X'&&dur>20000))
        events.push({pid,tid,name,ts,dur});
    }
  });
  await c.send('Tracing.start',{categories:'toplevel,blink.user_timing,devtools.timeline',transferMode:'ReportEvents'});
  return async timeline=>{
    const done=new Promise(resolve=>c.once('Tracing.tracingComplete',resolve));
    await c.send('Tracing.end');await done;await c.detach();
    const start=events.find(e=>e.name==='r12.begin'),end=events.find(e=>e.name==='r12.end');
    assert.ok(start&&end);
    const drift=(end.ts-start.ts)/1000-timeline.duration;
    assert.ok(Math.abs(drift)<1);
    const runs=events.filter(e=>e.pid===start.pid&&e.tid===start.tid&&e.dur&&e.ts<end.ts&&e.ts+e.dur>start.ts)
      .map(e=>({name:e.name,...attribute(timeline,(e.ts-start.ts)/1000,e.dur/1000)}))
      .sort((a,b)=>b.ms-a.ms);
    assert.ok(runs.length,'trace missing RunTask');
    return {drift,runs};
  };
}
const [base,out,mode='full',...sizes]=process.argv.slice(2);
assert.ok(['full','smoke','qa','trace'].includes(mode));
const ref=JSON.parse(readFileSync('measurements-round11.json'));
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_ENTRY).href);
const code=await bundle11(),instrument=await bundle12();
const cases=mode==='smoke'||mode==='trace'?[4000]:mode==='qa'?[12,180]:sizes.length?sizes.map(Number):[500,1000,2000,4000];
const log=o=>appendFileSync(out,JSON.stringify(o)+'\n');
writeFileSync(out,'',{flag:'wx'});
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,
  args:['--disable-background-networking','--disable-sync','--no-first-run']});
try{
  for(const n of cases){
    const content=readFileSync(join(base,'base-'+n+'.json'),'utf8');
    const fixtureHash=sha(content);
    assert.equal(fixtureHash,ref.env.find(x=>x.n===n).fixtureHash);
    // The inherited TT device requires a TT selection. ST uses the native
    // host/client harness in the foundation tests, never this extension store.
    const profiles=mode==='smoke'?['Android']:['Android','Windows'];
    const tabs=[],errors=[],same=new Map(),ios=new Map();
    const pairs=mode==='full'&&n===4000?4:1;
    for(const platform of profiles){
      const mobile=platform==='Android',viewport=mobile?{width:360,height:751}:{width:1280,height:720};
      const ctx=await browser.newContext({isMobile:mobile,hasTouch:mobile,viewport,serviceWorkers:'block'});
      const page=await ctx.newPage();
      page.on('pageerror',e=>errors.push(e.message));
      await page.route('**/*',route=>{
        const url=route.request().url();
        if(url==='https://tt.invalid/')return route.fulfill({contentType:'text/html',body:'<meta name="viewport" content="width=device-width, initial-scale=1">',
          headers:{'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'}});
        if(url==='https://tt.invalid/snapshot')return route.fulfill({contentType:'application/json',body:content});
        return route.abort();
      });
      await page.goto('https://tt.invalid/');
      const init=await page.evaluate(async({platform,js,overlay})=>{
        Object.defineProperty(navigator,'userAgentData',{value:{platform}});
        globalThis.__TAURITAVERN__={api:{extension:{store:{}}}};
        const alt=await import(URL.createObjectURL(new Blob([overlay],{type:'text/javascript'})));
        const m=await import(URL.createObjectURL(new Blob([js],{type:'text/javascript'})));
        const input=await (await fetch('/snapshot')).json(),{base,rev}=await m.verifyInput(input);
        const supported=PerformanceObserver.supportedEntryTypes.includes('longtask');
        globalThis.run12=async({size,add,instrumented})=>{
          // start() may run an earlier reconcile. Only profile the requested append.
          const scans=[],tasks=[],watch={enabled:true,sha:0,report:r=>{if(r.begin>=watch.begin&&watch.end===undefined)scans.push(r);}};
          const obs=new PerformanceObserver(list=>tasks.push(...list.getEntries()));
          if(supported)obs.observe({type:'longtask'});
          globalThis.__bench11=watch;
          let result;
          try{result=await (instrumented?alt:m).trial(input,size,add,false,rev);}
          finally{delete globalThis.__bench11;tasks.push(...obs.takeRecords());obs.disconnect();}
          const within=(start,end)=>tasks.filter(e=>e.startTime+e.duration>start&&e.startTime<end).map(e=>e.duration);
          for(const s of scans){s.long=within(s.begin,s.begin+s.ms);delete s.begin;}
          return {...result,instrumented,scans,tasks:tasks.filter(e=>e.startTime>=watch.begin&&e.startTime<watch.end).map(e=>e.duration),
            timeline:watch.watch?.summarize(tasks)};
        };
        return {base,rev,supported,crossOriginIsolated,touch:navigator.maxTouchPoints,width:innerWidth,height:innerHeight};
      },{platform,js:code.js,overlay:instrument.js});
      assert.ok(init.crossOriginIsolated&&init.supported&&(!mobile||init.touch>0));
      assert.equal(init.width,viewport.width);assert.equal(init.height,viewport.height);
      tabs.push({platform,page,ctx});
      log({type:'env',n,platform,viewport,engine:browser.version(),init,fixtureHash,bundle:code.hash,overlay:instrument.hash,changed:instrument.seen,pairs});
    }
    for(let cycle=mode==='full'?-1:0;cycle<pairs;cycle++){
      const order=(arr,j)=>Math.abs(cycle+j)%2?[...arr].reverse():arr;
      for(const add of (mode==='smoke'?[128]:cycle===-1?[128]:order([5,128],0))){
        for(const {page,platform} of order(tabs,Number(add===5))){
          for(const size of (mode==='smoke'||mode==='trace'||cycle===-1?[16]:order([16,32],Number(platform==='Windows')))){
            const flip=Number(platform==='Windows')+Number(size===32)+Number(add===128);
            for(const instrumented of (mode==='smoke'||mode==='trace'?[true]:order([false,true],flip))){
              const endTrace=mode==='trace'||mode==='smoke'?await startTrace(browser):null;
              const t=performance.now();
              const r=await page.evaluate(v=>globalThis.run12(v),{add,size,instrumented});
              if(endTrace)r.cdp=await endTrace(r.timeline);
              if(instrumented){
                const tl=r.timeline;
                assert.ok(Math.abs(tl.duration-r.ms)<1);
                assert.deepEqual([...new Set(tl.parts.map(p=>p.phase))].sort(),[0,1,2,3,4,5,6]);
                for(const k of ['preparedGraph','preGraph','storeGraph']){
                  assert.equal(tl.hash[k].count,n+add);
                  assert.equal(tl.hash[k].bytes,tl.hash.preparedGraph.bytes);
                }
                tl.overlaps=tl.tasks.map(([a,ms])=>attribute(tl,a,ms)).sort((a,b)=>b.ms-a.ms);
                if(n===4000)assert.ok(tl.overlaps.length>0);
              }
              assert.deepEqual(errors,[]);
              assert.equal(r.scans.length,3);
              const check=ref.checks.find(x=>x.n===n&&x.add===add);
              assert.deepEqual([r.root,r.checkpoint,r.graph],[check.root,check.checkpoint,check.graph],'R11 signatures');assert.equal(r.rev,check.rev);
              const sig=[r.root,r.checkpoint,r.graph];
              if(!same.has(add))same.set(add,sig);
              assert.deepEqual(sig,same.get(add));
              const k=add+'-'+size;
              const counts=[r.io.reads,r.io.writes,r.io.deletes];
              if(!ios.has(k))ios.set(k,counts);
              assert.deepEqual(ios.get(k),counts);
              assert.equal(r.scans[0].hits,0);
              log({type:'run',platform,cycle,...r});
              console.log(n,platform,add,size,cycle,instrumented?'timed':'R11',Math.round(r.ms),Math.max(0,...r.tasks),r.timeline?.overlaps[0]?.parts.slice(0,2).map(([k,d])=>k+'='+Math.round(d)).join(' '),'wall',Math.round(performance.now()-t));
              if(n>=500)assert.ok(r.scans.slice(1).every(s=>s.hits===n+add),'hit check');
            }
          }
        }
      }
    }
    for(const {ctx} of tabs)await ctx.close();
    assert.deepEqual(errors,[]);
    console.log('verified',n);
  }
}finally{await browser.close();}
