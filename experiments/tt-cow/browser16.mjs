import assert from 'node:assert/strict';
import {readFileSync,appendFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

import {sha} from './build11.mjs';
import {meterSource14} from './trace14.mjs';
import {bundle16} from './build16.mjs';
import {startTrace15} from './trace15.mjs';
const [base,out,mode='full',...sizes]=process.argv.slice(2);
assert.ok(['full','smoke','qa','trace'].includes(mode));
const ref=JSON.parse(readFileSync('measurements-round11.json'));
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_ENTRY).href);
const ref14=JSON.parse(readFileSync('measurements-round14.json'));
const code=await bundle16();
const source=meterSource14('full')+'\n'+readFileSync('meter16.mjs','utf8');
const arms=[0,64,128,256];
const cases=mode==='smoke'?(sizes.length?sizes.map(Number):[500]):mode==='qa'?[12,180]:sizes.length?sizes.map(Number):[500,1000,2000,4000];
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
    const pairs=mode==='full'?4:mode==='qa'||(mode==='trace'&&n===4000)?2:1;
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
        const get=code=>import(URL.createObjectURL(new Blob([code],{type:'text/javascript'})));
        const m=await get(js);
        const input=await (await fetch('/snapshot')).json(),{base,rev}=await m.verifyInput(input);
        const supported=PerformanceObserver.supportedEntryTypes.includes('longtask');
        const {create14,create16}=await import(URL.createObjectURL(new Blob([source],{type:'text/javascript'})));
        globalThis.run16=async({size,add,limit,budget,trace,cap})=>{
          // start() may run an earlier reconcile. Only profile the requested append.
          const scans=[],tasks=[],watch={enabled:true,sha:0,report:r=>{if(r.begin>=watch.begin&&watch.end===undefined)scans.push(r);}};
          const obs=new PerformanceObserver(list=>tasks.push(...list.getEntries()));
          if(supported)obs.observe({type:'longtask'});
          globalThis.__bench11=watch;
          const meter=globalThis.__lab13=create14(limit,budget,false);
          const timing=globalThis.__lab15=create16(input.n,add,trace,cap);
          globalThis.__lab16=timing.lab;
          let result;
          try{result=await m.trial(input,size,add,false,rev);}
          finally{delete globalThis.__lab16;delete globalThis.__lab15;delete globalThis.__lab13;delete globalThis.__bench11;tasks.push(...obs.takeRecords());obs.disconnect();}
          const within=(start,end)=>tasks.filter(e=>e.startTime>=start&&e.startTime<end).map(e=>e.duration);
          for(const s of scans){s.long=within(s.begin,s.begin+s.ms);delete s.begin;}
          const old=meter.finish(watch.begin,watch.end,tasks);
          return {...result,limit,scans,...old,cap,probe:await timing.finish(watch.begin,old.long)};
        };
        return {base,rev,supported,crossOriginIsolated,touch:navigator.maxTouchPoints,width:innerWidth,height:innerHeight};
      },{platform,js:code.js,source});
      assert.ok(init.crossOriginIsolated&&init.supported&&(!mobile||init.touch>0));
      assert.equal(init.width,viewport.width);assert.equal(init.height,viewport.height);
      tabs.push({platform,page,ctx});
      log({type:'env',n,platform,viewport,engine:browser.version(),init,fixtureHash,bundle:code.hash,changed:code.seen,pairs,mode,arms,meter:sha(source)});
    }
    const trace=mode==='smoke'||mode==='trace',size=16,limit=mode==='qa'?8:128,budget=128;
    for(let cycle=mode==='full'?-1:0;cycle<pairs;cycle++){
      const order=(arr,j)=>Math.abs(cycle+j)%2?[...arr].reverse():arr;
      for(const add of (mode==='smoke'?[5,128]:cycle<0?[128]:order([5,128],0))){
        for(const {page,platform} of order(tabs,Number(add===5))){
          const offset=Number(platform==='Android')+Number(add===128);
          // Balanced Williams square. Four complete rotations per cell in full.
          const rotation=(cycle+offset+4)%4;
          for(const cap of [0,1,3,2].map(i=>arms[(i+rotation)%4])){
            const t=performance.now();
            const stop=trace?await startTrace15(browser):null;
            const r=await page.evaluate(v=>globalThis.run16(v),{size,add,limit,budget,trace,cap});
            if(stop)r.cpu=await stop(r);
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
            const a=r.assembly,rows=a.batches;
            const sum=f=>rows.reduce((v,b)=>v+f(b),0);
            assert.ok(a.wall>0&&a.a>=r.marks.assemble&&a.z<=r.series[2].a);
            assert.equal(r.budget,budget);
            assert.equal(sum(b=>b.floors),n+add);
            assert.equal(sum(b=>b.memories),n);
            const bytes=['floors','memories'].map(k=>sum(b=>b[k+'Bytes']));
            assert.ok(bytes.every(v=>v>0));
            for(const [i,b] of rows.entries()){
              const count=b.floors+b.memories;
              assert.ok(count>0&&b.ms>=0&&b.wait>=0);
              if(b.via==='tail'){
                assert.ok(i===rows.length-1&&(!budget||count<budget)&&b.joins===0);
              }else{
                assert.ok(budget>0&&b.joins>=0&&b.joins<=31&&count===budget+b.joins);
                assert.equal(b.via,(i+1)%8?'port':'timer');
                assert.ok(b.requested>=0&&b.requested<=b.ms);
              }
            }
            if(!budget)assert.equal(rows.length,1);
            const signature=[bytes,r.io.writes,r.io.deletes,r.packets,...r.series.map(g=>[g.sha,g.inputs])];
            if(!same.has(add))same.set(add,signature);
            assert.deepEqual(signature,same.get(add));
            const expected=ref14.archives[mode==='qa'?'qa':'full'].checks.find(x=>x.n===n&&x.add===add);
            assert.deepEqual(expected.sha,r.series.map(x=>x.sha));
            const checks=cap&&n>cap?Math.ceil(n/cap):0;
            r.extraReads=r.io.reads-expected.io.reads;
            assert.ok(r.extraReads>=0&&r.extraReads<=checks,'read delta '+r.extraReads+' vs '+checks);
            assert.deepEqual(expected.io,{reads:expected.io.reads,writes:r.io.writes,deletes:r.io.deletes});
            assert.deepEqual(expected.packets,r.packets);
            assert.deepEqual(expected.inputs,r.series[0].inputs);
            let loop,task;
            {
              const q=r.probe;
              assert.deepEqual(q.counts,{frozen:0,reviewKeep:0,created:add,validated:n});
              assert.deepEqual(q.paths.map(x=>x.kind),['validated','created']);
              const p=k=>q.edges.find(x=>x.name===k);
              assert.equal(q.bytes.validated+q.bytes.created,r.series[0].inputs.floors.bytes-n-add-1);
              assert.equal(q.project.memories,n);
              assert.equal(q.indexes.total,r.series[0].inputs.indexes.count);
              assert.equal(q.edges.at(-1).name,'resumed');
              assert.ok(Math.abs(p('loop').a-r.marks.rebind)<1&&Math.abs((p('tail.done')??p('afterLoop')).a-r.marks.rebound)<1);
              assert.ok(p('prepare').a<=r.series[0].a&&p('preparePause').a>=r.series[0].batches[0].a);
              const batches=q.slices;
              assert.equal(batches.length,checks||1);
              assert.equal(q.matches.length,4);
              assert.equal(q.edges.filter(v=>v.name.endsWith('.input')).length,checks);
              assert.equal(batches.reduce((a,x)=>a+x.bytes,0),q.bytes.validated);
              for(const [i,b] of batches.entries()){
                assert.equal(b.count,cap?Math.min(n-i*cap,cap):n);
                assert.equal(b.validated,b.count);
                assert.equal(b.changed+b.frozen+b.reviewKeep,0);
                assert.equal(b.created,i===batches.length-1?add:0);
                assert.equal(b.via,i===batches.length-1?'tail':(i+1)%8===0?'timer':'port');
              }
              loop=p('validated').ms.toFixed(1);
              if(trace)task=r.cpu.spans[q.edges.indexOf(p('validated'))].first;
            }
            log({type:'run',platform,cycle,...r});
            console.log(n,platform,add,cycle,'cap',cap,'reads',r.extraReads,Math.round(r.ms),'long',r.long[0]?.[1]??'-',
              'loop',(r.marks.rebound-r.marks.rebind).toFixed(1),'old',loop??'-','task',task??'-','run',Math.round(performance.now()-t));
          }
        }
      }
    }
    for(const {ctx} of tabs)await ctx.close();
    assert.deepEqual(errors,[]);
    console.log('verified',n);
  }
}finally{await browser.close();}
