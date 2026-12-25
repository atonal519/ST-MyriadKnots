// Private source overlay. Only a test bundle sees the extra hooks.
import {build} from 'vite';
import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
export const sha=v=>createHash('sha256').update(v).digest('hex');
const target=f=>resolve(f).replaceAll('\\','/');
export function transform11(source,f,mode='test'){
  const lines=source.split('\n');
  function at(n,from,to){
    const old=lines[n-1];
    assert.ok(old.includes(from),f+':'+n+' does not match '+from);
    lines[n-1]=old.replace(from,to);
  }
  const hook="import {scan11 as runScan11,release as release11,passFor as passFor11} from '../../experiments/tt-cow/prefix11.mjs';\n";
  if(f.endsWith('foundation-runtime.js')){
    at(306,'chatId, options = {})','chatId, options = {}, op11=null, identity11=null)');
    at(312,'const scanned = await scanCandidates(chat, ','const args11 = ');
    at(312,'});','}; const scanned = op11 && scanCandidates===scanAssistantCandidates ? await runScan11(scanCandidates,chat,args11,op11,cache,identity11,'+
      (mode==='test'?'true':'globalThis.__bench11?.enabled===true')+',globalThis.__bench11?.report) : await scanCandidates(chat,args11);');
    at(883,'captured.identity.chatId);','captured.identity.chatId,{},operation,captured.identity);');
    at(1557,'{ metrics: scanMetrics });','{ metrics: scanMetrics },operation,captured.identity);');
    at(1623,'if (activeOperation === operation)','release11(operation); if (activeOperation === operation)');
    return hook+lines.join('\n');
  }
  if(f.endsWith('foundation-domain.js')){
    const ix=lines.findIndex(l=>l.includes('const pass = tt && coverageRoot'));
    at(ix+1,'const pass = tt && coverageRoot','const pass = passFor11(excludedEmptyMessageIndexes) ?? (tt && coverageRoot');
    at(ix+1,': null;',': null);');
    at(lines.findIndex(l=>l.includes('const cached = pass?.get'))+1,
      'pass?.get(messageIndex, selected.rawContent)','pass?.get(messageIndex, selected.rawContent, selected, assistantSeq, sanitizerHash)');
    return hook+lines.join('\n');
  }
  if(f.endsWith('src/identity.js')){
    at(9,'if (globalThis.crypto?.subtle)','if(globalThis.__bench11) globalThis.__bench11.sha++; if (globalThis.crypto?.subtle)');
  }
  if(f.endsWith('trial10.mjs')){
    at(lines.findIndex(l=>l.includes('const state=await foundation.reconcile'))+1,
      'const state=await','globalThis.__bench11.begin=t; const state=await');
    at(lines.findIndex(l=>l.includes('const ms=now()-t;'))+1,'const ms=now()-t;','const ms=now()-t; globalThis.__bench11.end=t+ms;');
    at(lines.findIndex(l=>l.includes('graph:await sha256(JSON.stringify(g))'))+1,',trace};',
      ',checkpoint:await sha256(JSON.stringify(g.checkpoint)),root:await sha256(JSON.stringify(g.root)),trace};');
  }
  return lines.join('\n');
}
export async function bundle11(entry='trial10.mjs',{checkOriginalLabels=false}={}){
  const targets=['../../src/v3/foundation-domain.js','../../src/v3/foundation-runtime.js','../../src/identity.js','trial10.mjs'];
  const names=new Map(targets.map(k=>[target(k),k])),seen={};
  const prior=JSON.parse(readFileSync('measurements-round10.json'));
  for(const [file,h] of Object.entries(prior.sources))assert.equal(sha(readFileSync(file)),h,file);
  const built=await build({configFile:false,logLevel:'error',plugins:[{name:'lab11',enforce:'pre',transform(source,id){
    // Only for authenticating the first timed build. That build kept the last
    // reason on multiple fallbacks. No timed append took a fallback.
    if(checkOriginalLabels&&id.replaceAll('\\','/')===target('prefix11.mjs')){
      const old=source.replace('stat.fallback ||= reason;', 'stat.fallback=reason;');
      assert.notEqual(old,source);
      return {code:old,map:null};
    }
    const f=names.get(id.replaceAll('\\','/'));if(!f)return;
    const code=transform11(source,f,'browser');
    seen[f]=sha(code);
    return {code,map:null};
  }}],build:{write:false,lib:{entry:resolve(entry),formats:['es'],fileName:()=>'lab.js'},rolldownOptions:{output:{codeSplitting:false}}}});
  assert.ok(seen[targets[0]]&&seen[targets[1]]);
  if(entry==='trial10.mjs')assert.equal(Object.keys(seen).length,4);
  const js=[built].flat()[0].output[0].code;
  return {js,seen,hash:sha(js)};
}
