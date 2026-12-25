import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {build} from 'vite';
import assert from 'node:assert/strict';
const root=process.env.TT_FIXTURE_ROOT;
const packed=process.env.QQJ_TEST_PACKED==='1';
const sha=readFileSync(join(root,'SHA256SUMS.txt'),'utf8');
function load(file) {
  const bytes=readFileSync(join(root,file));
  assert.ok(sha.includes(createHash('sha256').update(bytes).digest('hex')+'  '+file));
  return bytes.toString('utf8');
}
const expected=JSON.parse(load('EXPECTED.json'));
assert.deepEqual(expected.chat_counts,[24,360]);
const chats=expected.chat_counts.map(n=>{
  const [header,...rows]=load('chat/TT-QA-'+String(n).padStart(3,'0')+'楼.jsonl').trim().split(/\r?\n/).map(s=>JSON.parse(s));
  assert.ok(header.character_name.startsWith('TT-QA-') && rows.length===n);
  assert.equal(rows[expected.swipe_index].swipes.length,expected.swipe_count);
  return rows;
});
const {chromium}=await import(pathToFileURL(process.env.PLAYWRIGHT_ENTRY).href);
const entry=process.argv.includes('--round8')?'qa8':process.argv.includes('--round7')?'qa7':'qa5';
const built=await build({configFile:false,logLevel:'error',build:{write:false,lib:{entry:resolve('experiments/tt-cow/'+entry+'.mjs'),formats:['es'],fileName:()=>entry+'.js'},rolldownOptions:{output:{codeSplitting:false}}}});
const js=[built].flat()[0].output[0].code;
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true,args:['--disable-background-networking','--disable-sync','--no-first-run']});
try {
  for(const platform of ['Android','Windows']) {
    const mobile=platform==='Android',viewport=mobile?{width:360,height:751}:{width:1280,height:720};
    const context=await browser.newContext({isMobile:mobile,hasTouch:mobile,viewport});
    const page=await context.newPage(),errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>route.request().url()==='https://tt.invalid/'?route.fulfill({contentType:'text/html',body:'<meta name="viewport" content="width=device-width, initial-scale=1">'}):route.abort());
    await page.goto('https://tt.invalid/');
    const result=await page.evaluate(async({js,chats,platform,packed})=>{
      Object.defineProperty(navigator,'userAgentData',{value:{platform}});
      globalThis.__TAURITAVERN__={api:{extension:{store:{}}}};
      const {qa}=await import(URL.createObjectURL(new Blob([js],{type:'text/javascript'})));
      return qa(chats,packed);
    },{js,chats,platform,packed});
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({platform,viewport,engine:browser.version(),...result}));
    await context.close();
  }
} finally {await browser.close();}
