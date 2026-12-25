import {readFileSync,writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
import {bundle,hash} from './instrument10.mjs';
const [dir,output,mode='full',...selected]=process.argv.slice(2);
assert.ok(['smoke','full','qa'].includes(mode));
const {sources}=JSON.parse(readFileSync('measurements-round9.json'));
for(const [f,sha] of Object.entries(sources))assert.equal(hash(readFileSync(f)),sha,f);
const log=record=>appendFileSync(output,JSON.stringify(record)+'\n');
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_ENTRY).href);
const plain=await bundle(false),probe=await bundle(true);
assert.deepEqual(plain.seen,probe.seen);assert.notEqual(plain.sha,probe.sha);
writeFileSync(output,'',{flag:'wx'});
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,
  args:['--disable-background-networking','--disable-sync','--no-first-run']});
try{
  const cases=mode==='smoke'?[12]:mode==='qa'?[12,180]:selected.length?selected.map(Number):[500,1000,2000,4000];
  for(const n of cases){
    const content=readFileSync(join(dir,'base-'+n+'.json'),'utf8');
    const fixtureHash=hash(content),tabs=[],errors=[],baselines=new Map(),ios=new Map();
    const pairs=mode==='full'?4:1;
    console.log('ready',n,fixtureHash,content.length);
    for(const platform of (mode==='smoke'?['Android']:['Android','Windows'])){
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
      const init=await page.evaluate(async({platform,js,inst})=>{
        Object.defineProperty(navigator,'userAgentData',{value:{platform}});
        globalThis.__TAURITAVERN__={api:{extension:{store:{}}}};
        const load=code=>import(URL.createObjectURL(new Blob([code],{type:'text/javascript'})));
        const original=await load(js),observed=await load(inst);
        const data=await (await fetch('/snapshot')).json();
        const {base,rev}=await original.verifyInput(data);
        globalThis.run=({size,add,traced})=>(traced?observed:original).trial(data,size,add,traced,rev);
        return {base,rev,crossOriginIsolated,touch:navigator.maxTouchPoints,width:innerWidth,height:innerHeight,platform:navigator.userAgentData.platform};
      },{platform,js:plain.js,inst:probe.js});
      // Desktop Edge can expose the Windows host's touchscreen even in desktop mode.
      assert.ok(init.crossOriginIsolated&&(!mobile||init.touch>0)&&init.platform===platform);
      assert.equal(init.width,viewport.width);assert.equal(init.height,viewport.height);
      tabs.push({ctx,page,platform});
      log({type:'env',n,engine:browser.version(),viewport,platform,init,fixtureHash,pairs,plain:plain.sha,probe:probe.sha,sources:probe.seen});
    }
    // A plain build and an identical traced warm-up, then four counterbalanced cycles.
    // Each registration creates a fresh device, warms its confirmed-content cache,
    // appends once and verifies the saved graph with a second, cold device.
    for(let cycle=mode==='full'?-2:-1;cycle<pairs;cycle++){
      const traced=mode==='full'?cycle!==-2:cycle!==-1;
      const warm=traced&&cycle<0;
      for(const add of (cycle%2?[128,5]:[5,128])){
        for(const tab of ((cycle+Number(add===5))%2?[...tabs].reverse():tabs)){
          const {platform,page}=tab;
          const reverse=(cycle+Number(platform==='Windows')+Number(add===128))%2;
          for(const size of (reverse?[32,16]:[16,32])){
            const t=performance.now();
            const result=await page.evaluate(opts=>globalThis.run(opts),{size,add,traced});
            assert.equal(result.n,n);assert.deepEqual(errors,[]);
            const ioKey=add+'-'+size;
            if(!baselines.has(add))baselines.set(add,result.graph);
            // The backend supplies fresh timestamps and generation IDs. Retain the
            // compressed byte count as a measurement, compare structural I/O exactly.
            const {bytes,...counts}=result.io;
            if(!ios.has(ioKey))ios.set(ioKey,counts);
            assert.equal(result.graph,baselines.get(add),'graph');
            assert.deepEqual(counts,ios.get(ioKey),'I/O');
            if(traced)assert.ok(Math.abs(result.ms-result.trace.ms)<3,'timer');
            log({type:'run',platform,cycle,warm,...result});
            console.log(n,platform,add,size,cycle,result.ms.toFixed(1),result.trace?.phases.map(Math.round).join(' ')??'plain',
              'wall',Math.round(performance.now()-t));
          }
        }
      }
    }
    for(const {ctx} of tabs)await ctx.close();
    assert.deepEqual(errors,[]);
    console.log('verified',n);
  }
}finally{await browser.close();}
