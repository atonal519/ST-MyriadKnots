// Merge local results after verifying plan, graph, attribution and test invariants.
// No chat contents or raw operation traces are included in the output.
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {LIMIT,FILL,COST} from './monitor6.mjs';
const [dir,out]=process.argv.slice(2);
const read=f=>readFileSync(join(dir,f),'utf8').replace(/^\uFEFF/,'').trim();
const get=f=>JSON.parse(read(f+'.json'));
const tests={};
for(const name of ['safety-0','safety-1','unit','reg','candidate','isolated','rerun']) {
  if(!existsSync(join(dir,name+'.log'))&&!['safety-0','safety-1','unit','rerun'].includes(name))continue;
  const text=read(name+'.log');
  const number=k=>Number(text.match(new RegExp('\\b'+k+' (\\d+)'))?.[1]);
  const row=tests[name]={total:number('tests'),pass:number('pass'),fail:number('fail'),skipped:number('skipped')};
  assert.ok(row.total>0&&row.skipped===0&&row.pass+row.fail===row.total,name);
  if(name!=='candidate')assert.equal(row.fail,0,name);
}
assert.equal(tests.unit.pass,6);
assert.equal(tests['safety-1'].pass,7);
assert.equal(tests['safety-0'].pass,7);
assert.equal(tests.rerun.pass,103);
const edge=read('edge.log').split(/\r?\n/).map(s=>JSON.parse(s));
assert.deepEqual(edge.map(x=>x.platform),['Android','Windows']);
for(const r of edge) {
  assert.equal(r.alternations,10);
  assert.deepEqual(r.results.map(g=>g[0].n),[12,180]);
  for(const group of r.results)assert.deepEqual(group.map(m=>m.mode),['gzip','segments','packed']);
}
const sum=(items,key)=>items.reduce((s,x)=>s+x[key],0);
const result={tests,edge};
for(const scenario of ['large','chain','dense']) {
  const t=get(scenario);
  t.traceDigest=createHash('sha256').update(readFileSync(join(dir,scenario+'.ndjson'))).digest('hex');
  result[scenario]=t;
  assert.ok(read(scenario+'-replay.log').includes('verified'));
  assert.equal(t.limit,LIMIT);assert.equal(t.filler,FILL);assert.equal(t.cost,COST);
  assert.deepEqual(Object.keys(t.rows),scenario==='chain'?['A','B','C','D']:['B','C','D']);
  assert.equal(t.rows.C.nonSegmentSequence,t.rows.D.nonSegmentSequence);
  const sig=r=>r.steps.map(s=>[s.count,s.cp,s.segments,s.written-s.segBytes]);
  assert.deepEqual(sig(t.rows.C),sig(t.rows.D));
  for(const [mode,r] of Object.entries(t.rows)) {
    const {steps,report,stats,paths}=r,rest=steps.slice(1),last=steps.at(-1);
    const grouped=[...Object.values(stats.grow),...Object.values(stats.revise??{})];
    const cpPhysical=['grow','revise'].reduce((s,phase)=>s+(stats[phase]?.checkpoint.bytes??0)+(stats[phase]?.segments?.bytes??0),0);
    assert.equal(report.active.pull,Math.max(...steps.map(x=>x.max)));
    for(const item of [report.active,report.coexist]){
      assert.equal(item.pull,item.push);
      assert.equal(item.delta,item.pull-LIMIT);
    }
    assert.equal(report.coexist.pull,report.active.pull+report.oldPlusSelector);
    assert.equal(sum(steps,'segFiles'),r.side);
    assert.equal(sum(grouped,'newFiles'),last.files-steps[0].files);
    assert.equal(sum(rest,'written'),sum(grouped,'bytes'));
    assert.equal(sum(rest,'written'),sum(paths,'bytes'));
    assert.equal(sum(paths,'overwriteBytes'),sum(grouped,'rewriteBytes'));
    if(scenario==='large') {
      assert.equal(report.oldPlan,33554262);
      assert.deepEqual(rest.slice(0,5).map(s=>s.count),[3968,4096,4224,4352,4480]);
      assert.equal(rest.filter(x=>x.stage==='revise').length,12);
      if(mode!=='B')assert.deepEqual(rest.slice(5).map(x=>x.segments),Array.from({length:12},()=>[15]));
      const [fit,rejected]=report.coexist.boundary;
      assert.ok(fit<=LIMIT&&rejected>LIMIT&&rejected-fit===COST);
    }
    if(scenario==='dense'){
      const extra=rest.filter(s=>s.stage==='extract');
      assert.equal(extra.length,32);
      assert.ok(extra.every((s,i)=>s.subjects===4&&s.situations===20&&s.deltas===i+1));
    }
    if(scenario==='chain'){
      assert.equal(r.routing.insert.count,82);
      assert.equal(r.routing.setJson.count,62);
      assert.equal(r.routing.setJson.firstFloor,263);
    }
    r.total={physical:sum(rest,'written'),cpLogical:sum(rest,'cp'),cpPhysical,
      newFiles:sum(rest,'newFiles'),growth:sum(rest,'growth'),samePathWrites:sum(paths,'overwrites'),
      samePathBytes:sum(paths,'overwriteBytes'),unchangedNeighbors:sum(grouped,'carry')};
    console.log(scenario,mode,JSON.stringify(r.total),r.side,r.cold,report.coexist.boundary??'');
    // Full path accounting remains in the generated local JSON. Include here
    // all files rewritten, plus aggregate counts of untouched single writes.
    r.paths=paths.filter(p=>p.overwrites);
  }
}
const {cases,increases}=get('sensitivity');
assert.equal(cases.length,257);
const ranges=Object.fromEntries(['A','B','C'].map(label=>{
  const v=cases.slice(1).map(c=>c[label].total);
  return [label,[Math.min(...v),Math.max(...v)]];
}));
result.sensitivity={control:cases[0],samples:cases.length-1,increases,ranges,example:cases.slice(1).find(v=>v.B.total>v.A.total)};
console.log(tests,result.sensitivity);
const pretty=(x,indent='')=>{
  const flat=JSON.stringify(x);
  if(flat.length<=340)return flat;
  const arr=Array.isArray(x);
  return (arr?'[':'{')+'\n'+Object.entries(x).map(([k,v])=>indent+'  '+(arr?'':JSON.stringify(k)+': ')+pretty(v,indent+'  ')).join(',\n')+'\n'+indent+(arr?']':'}');
};
writeFileSync(out,pretty(result)+'\n');
