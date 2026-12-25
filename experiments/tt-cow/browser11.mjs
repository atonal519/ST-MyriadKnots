import assert from 'node:assert/strict';
import {readFileSync,appendFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {bundle11,sha} from './build11.mjs';
const [base,out,mode='full',...sizes]=process.argv.slice(2);
assert.ok(['full','smoke','qa'].includes(mode));
const ref=JSON.parse(readFileSync('measurements-round10.json'));
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_ENTRY).href);
const code=await bundle11();
const cases=mode==='smoke'?[12,500]:mode==='qa'?[12,180]:sizes.length?sizes.map(Number):[500,1000,2000,4000];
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
    const pairs=mode==='full'?4:1;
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
      const init=await page.evaluate(async({platform,js})=>{
        Object.defineProperty(navigator,'userAgentData',{value:{platform}});
        globalThis.__TAURITAVERN__={api:{extension:{store:{}}}};
        const m=await import(URL.createObjectURL(new Blob([js],{type:'text/javascript'})));
        const input=await (await fetch('/snapshot')).json(),{base,rev}=await m.verifyInput(input);
        const supported=PerformanceObserver.supportedEntryTypes.includes('longtask');
        globalThis.run11=async({size,add,enabled})=>{
          // start() may run an earlier reconcile. Only profile the requested append.
          const scans=[],tasks=[],watch={enabled,sha:0,report:r=>{if(r.begin>=watch.begin&&watch.end===undefined)scans.push(r);}};
          const obs=new PerformanceObserver(list=>tasks.push(...list.getEntries()));
          if(supported)obs.observe({type:'longtask'});
          globalThis.__bench11=watch;
          let result;
          try{result=await m.trial(input,size,add,false,rev);}
          finally{delete globalThis.__bench11;tasks.push(...obs.takeRecords());obs.disconnect();}
          const within=(start,end)=>tasks.filter(e=>e.startTime>=start&&e.startTime<end).map(e=>e.duration);
          for(const s of scans){s.long=within(s.begin,s.begin+s.ms);delete s.begin;}
          return {...result,enabled,scans,tasks:within(watch.begin,watch.end)};
        };
        return {base,rev,supported,crossOriginIsolated,touch:navigator.maxTouchPoints,width:innerWidth,height:innerHeight};
      },{platform,js:code.js});
      assert.ok(init.crossOriginIsolated&&init.supported&&(!mobile||init.touch>0));
      assert.equal(init.width,viewport.width);assert.equal(init.height,viewport.height);
      tabs.push({platform,page,ctx});
      log({type:'env',n,platform,viewport,engine:browser.version(),init,fixtureHash,bundle:code.hash,changed:code.seen,pairs});
    }
    for(let cycle=mode==='full'?-1:0;cycle<pairs;cycle++){
      const order=(arr,j)=>Math.abs(cycle+j)%2?[...arr].reverse():arr;
      for(const add of (mode==='smoke'?[5]:cycle===-1?[128]:order([5,128],0))){
        for(const {page,platform} of order(tabs,Number(add===5))){
          for(const size of (mode==='smoke'||cycle===-1?[16]:order([16,32],Number(platform==='Windows')))){
            const flip=Number(platform==='Windows')+Number(size===32)+Number(add===128);
            for(const enabled of order([false,true],flip)){
              const t=performance.now();
              const r=await page.evaluate(v=>globalThis.run11(v),{add,size,enabled});
              assert.deepEqual(errors,[]);
              assert.equal(r.scans.length,3);
              const check=ref.checks.find(x=>x.n===n&&x.add===add);
              assert.equal(r.graph,check.graph,'reachable vs R10');assert.equal(r.rev,check.rev);
              const sig=[r.root,r.checkpoint,r.graph];
              if(!same.has(add))same.set(add,sig);
              assert.deepEqual(sig,same.get(add));
              const k=add+'-'+size;
              const counts=[r.io.reads,r.io.writes,r.io.deletes];
              if(!ios.has(k))ios.set(k,counts);
              assert.deepEqual(ios.get(k),counts);
              assert.equal(r.scans[0].hits,0);
              log({type:'run',platform,cycle,...r});
              console.log(n,platform,add,size,cycle,enabled?'prefix':'original',Math.round(r.ms),r.scans.map(s=>
                [Math.round(s.ms),s.hits,s.reason,Math.round(s.chunk)].join('/')).join(' '),'wall',Math.round(performance.now()-t));
              if(n>=500)assert.ok(r.scans.slice(1).every(s=>s.hits===(enabled?n+add:0)),'hit check');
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
