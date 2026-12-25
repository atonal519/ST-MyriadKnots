import assert from 'node:assert/strict';
import {readFileSync,appendFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {bundle13} from './build13.mjs';
import {sha} from './build11.mjs';
import {trace13,meterSource13} from './trace13.mjs';
const [base,out,mode='full',...sizes]=process.argv.slice(2);
assert.ok(['full','smoke','qa','trace','confirm','proof'].includes(mode));
const ref=JSON.parse(readFileSync('measurements-round11.json'));
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_ENTRY).href);
const code=await bundle13(),source=meterSource13(mode);
const pick=Number(process.env.LAB13_PICK??128);
assert.ok([64,128,256].includes(pick));
const cases=mode==='smoke'?[500]:mode==='qa'?[12,180]:sizes.length?sizes.map(Number):[500,1000,2000,4000];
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
    const tabs=[],errors=[],same=new Map();
    const pairs=mode==='full'&&n===4000?3:mode==='confirm'&&n===4000?2:1;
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
      const init=await page.evaluate(async({platform,js,source})=>{
        Object.defineProperty(navigator,'userAgentData',{value:{platform}});
        globalThis.__TAURITAVERN__={api:{extension:{store:{}}}};
        const m=await import(URL.createObjectURL(new Blob([js],{type:'text/javascript'})));
        const input=await (await fetch('/snapshot')).json(),{base,rev}=await m.verifyInput(input);
        const supported=PerformanceObserver.supportedEntryTypes.includes('longtask');
        const {createMeter}=await import(URL.createObjectURL(new Blob([source],{type:'text/javascript'})));
        globalThis.run13=async({size,add,limit,trace})=>{
          // start() may run an earlier reconcile. Only profile the requested append.
          const scans=[],tasks=[],watch={enabled:true,sha:0,report:r=>{if(r.begin>=watch.begin&&watch.end===undefined)scans.push(r);}};
          const obs=new PerformanceObserver(list=>tasks.push(...list.getEntries()));
          if(supported)obs.observe({type:'longtask'});
          globalThis.__bench11=watch;
          const meter=globalThis.__lab13=createMeter(limit,trace);
          let result;
          try{result=await m.trial(input,size,add,false,rev);}
          finally{delete globalThis.__lab13;delete globalThis.__bench11;tasks.push(...obs.takeRecords());obs.disconnect();}
          const within=(start,end)=>tasks.filter(e=>e.startTime>=start&&e.startTime<end).map(e=>e.duration);
          for(const s of scans){s.long=within(s.begin,s.begin+s.ms);delete s.begin;}
          return {...result,limit,scans,...meter.finish(watch.begin,watch.end,tasks)};
        };
        return {base,rev,supported,crossOriginIsolated,touch:navigator.maxTouchPoints,width:innerWidth,height:innerHeight};
      },{platform,js:code.js,source});
      assert.ok(init.crossOriginIsolated&&init.supported&&(!mobile||init.touch>0));
      assert.equal(init.width,viewport.width);assert.equal(init.height,viewport.height);
      tabs.push({platform,page,ctx});
      log({type:'env',n,platform,viewport,engine:browser.version(),init,fixtureHash,bundle:code.hash,changed:code.seen,pairs,mode,pick,meter:sha(source)});
    }
    const trace=mode==='trace'||mode==='smoke'||mode==='proof';
    const configs=mode==='qa'?[0,8,pick]:mode==='full'||mode==='trace'?[0,64,128,256]:mode==='smoke'?[0,64]:[0,pick];
    const warm=mode==='full'||mode==='confirm';
    for(let cycle=warm?-1:0;cycle<pairs;cycle++){
      const order=(arr,j)=>Math.abs(cycle+j)%2?[...arr].reverse():arr;
      for(const add of (mode==='smoke'?[5]:cycle===-1?[128]:order([5,128],0))){
        for(const {page,platform} of order(tabs,Number(add===5))){
          const offset=Number(platform==='Android')+2*Number(add===128);
          const size=mode==='confirm'||mode==='proof'?32:16;
          const shift=(offset+cycle+configs.length)%configs.length;
          const plan=cycle<0?[pick]:[...configs.slice(shift),...configs.slice(0,shift)];
          for(const limit of plan){
            const t=performance.now();
            const finishTrace=trace?await trace13(browser):null;
            const r=await page.evaluate(v=>globalThis.run13(v),{size,add,limit,trace});
            if(finishTrace)r.cpu=await finishTrace(r);
            assert.deepEqual(errors,[]);
            const c=ref.checks.find(x=>x.n===n&&x.add===add);
            assert.deepEqual([r.root,r.checkpoint,r.graph,r.rev],[c.root,c.checkpoint,c.graph,c.rev]);
            assert.ok(r.scans.length===3&&r.scans.every((s,i)=>s.hits===(i?n+add:0)&&!s.fallback));
            assert.deepEqual(r.series.map(g=>g.phase),['prepare','pre','store']);
            for(const g of r.series){
              assert.equal(g.inputs.floors.count,n+add);
              assert.equal(g.inputs.memories.count,n);
              const count=limit&&n+add>limit?Object.values(g.inputs).reduce((v,x)=>v+Math.ceil(x.count/limit),0):0;
              assert.equal(g.turns,count,g.phase+' slice count');
              assert.equal(g.batches.length,count);
              assert.ok(g.batches.every(b=>b.count<=limit&&b.ms>=0&&b.wait>=0&&b.bytes>0));
            }
            const signature=[r.io.reads,r.io.writes,r.io.deletes,r.packets,...r.series.map(g=>[g.sha,g.inputs])];
            if(!same.has(add))same.set(add,signature);
            assert.deepEqual(signature,same.get(add));
            log({type:'run',platform,cycle,...r});
            console.log(n,platform,add,size,cycle,limit,'total',Math.round(r.ms),'long',r.long[0]?.[1]??'-',
              'graphs',r.series.map(g=>Math.round(g.wall)).join('/'),'batches',r.series.map(g=>g.turns).join('/'),
              'cpu',r.cpu?.graphs?.map(v=>v.cpu).join('/')??'-','run',Math.round(performance.now()-t));
          }
        }
      }
    }
    for(const {ctx} of tabs)await ctx.close();
    assert.deepEqual(errors,[]);
    console.log('verified',n);
  }
}finally{await browser.close();}
