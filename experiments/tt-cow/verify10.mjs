// Offline result viewer test. Does not connect to TT, external URLs or user sessions.
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
const [dir,screen]=process.argv.slice(2);
const read=f=>readFileSync(join(dir,f),'utf8');
const {cells,counts,checks,safety}=JSON.parse(read('measurements-round10.json'));
assert.deepEqual(counts,{qa:32,plain:32,warm:32,timed:128,all:224});
assert.equal(checks.length,24);assert.equal(safety.pass,48);
assert.equal(cells.length,32);
const html=read('ROUND10.html'),md=read('ROUND10.md');
assert.ok(md.includes('4,000')&&md.includes('128 次正式计时'));
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_ENTRY).href);
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,
  args:['--disable-background-networking','--disable-sync','--no-first-run']});
try{
  for(const viewport of [{width:1280,height:850},{width:360,height:751}]){
    const page=await browser.newPage({viewport,isMobile:viewport.width<500,hasTouch:viewport.width<500});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>{errors.push(route.request().url());return route.abort();});
    await page.setContent(html);
    assert.deepEqual(errors,[]);
    if(screen)await page.screenshot({path:join(screen,'result-'+viewport.width+'.png'),fullPage:true});
    for(const c of cells.filter(r=>r.size===16)){
      const match=cells.find(r=>r.size===32&&r.platform===c.platform&&r.n===c.n&&r.add===c.add);
      const actual=await page.evaluate(({n,platform,add})=>{
        for(const [key,value] of Object.entries({platform,add,n}))document.querySelector('#'+key+' button[data-value="'+value+'"]').click();
        const totals=Array.from(document.querySelectorAll('#stage tr:last-child td')).slice(1).map(el=>+el.textContent);
        const whole=document.body.innerText;
        return {totals,bars:document.querySelectorAll('.line').length,wide:document.documentElement.scrollWidth>innerWidth,
          issues:/NaN|undefined|Infinity/.test(whole),rows:document.querySelectorAll('tbody tr').length};
      },{n:c.n,platform:c.platform,add:c.add});
      assert.ok(actual.totals.every((v,i)=>Math.abs(v-[c.ms,match.ms][i])<0.051));
      assert.equal(actual.totals.length,2);
      assert.deepEqual([actual.bars,actual.wide,actual.issues,actual.rows],[8,false,false,36]);
    }
    assert.deepEqual(errors,[]);
    console.log(viewport.width,'16 selections, 32 results, no overflow, no remote requests');
    await page.close();
  }
}finally{await browser.close();}
