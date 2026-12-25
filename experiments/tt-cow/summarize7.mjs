// Summarize verified synthetic traces. Do not copy chat or envelope data.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {LIMIT,FILL,COST} from './monitor6.mjs';
import {RUN_BYTES,WIDE_RUN_BYTES} from './runs7.mjs';
import {PAGE_BYTES,PAGE_PLAIN,ROW_PLAIN} from './encoded7.mjs';

const [dir,out,...flags]=process.argv.slice(2);
const read=file=>readFileSync(join(dir,file),'utf8').replace(/^\uFEFF/,'').trim();
const json=file=>JSON.parse(read(file+'.json'));
const r6=JSON.parse(readFileSync(new URL('measurements-round6.json',import.meta.url),'utf8'));
const digest=b=>createHash('sha256').update(b).digest('hex');
const sum=(rows,key)=>rows.reduce((n,r)=>n+r[key],0);
const median=a=>a.slice().sort((a,b)=>a-b)[a.length>>1];
const modes={D:'packed',E:'runs',W:'runs64',H:'runsHot',F:'encoded'};
const codes=Object.keys(modes),tests={},sources={};
const result={base:'76ffcdd',modes,limit:LIMIT,filler:FILL,entryBytes:COST,tests,sources};
const verifyRepeat=flags.includes('--cross-check');

for(const name of ['chain','dense','large']) {
  const input=json(name+'-balanced'), expected=r6[name], control=expected.rows.D;
  const sha=digest(readFileSync(join(dir,name+'.ndjson')));
  assert.equal(sha,expected.traceDigest);
  assert.equal(input.graph,expected.graph);
  assert.deepEqual([input.scenario,input.n,input.k,input.limit,input.filler,input.cost],[name,expected.n,expected.k,LIMIT,FILL,COST]);
  assert.deepEqual(Object.keys(input.rows),codes);
  assert.equal(input.coldOrder.length,5);
  for(let i=0;i<5;i++)assert.equal(new Set(input.coldOrder.map(s=>s[i])).size,5);
  const D=input.rows.D;
  for(const field of ['report','steps','stats','nonSegmentSequence'])assert.deepEqual(D[field],control[field]);
  const output=result[name]={traceDigest:sha,graph:input.graph,history:D.history,
    segmentDigest:D.audit.segmentDigest,coldOrder:input.coldOrder,rows:{}};
  // Dense extraction publishes a summary and a state checkpoint in one step.
  assert.equal(D.history.checkpoints,D.steps.length+D.steps.filter(s=>s.stage==='extract').length);
  assert.equal(D.history.checkpoints,Object.values(control.stats).reduce((n,s)=>n+s.checkpoint.writes,0));
  const prev=verifyRepeat?{...json(name+'-final').rows,...json(name+'-hot').rows}:null;
  for(const [code,r] of Object.entries(input.rows)) {
    const {steps,report,audit:a,stats}=r;
    if(prev)for(const field of ['report','steps','stats','audit','history','nonSegmentSequence'])
      assert.deepEqual(r[field],prev[code][field],name+' '+code+' repeat '+field);
    const rest=steps.slice(1),final=steps.at(-1), physical=sum(rest,'written');
    const phases=Object.entries(a.state).filter(([k])=>k!=='fork').map(([,x])=>x);
    const byKind=Object.values({...stats.grow}).concat(Object.values(stats.revise??{}));
    assert.equal(physical,sum(phases,'bytes'));
    assert.equal(physical,sum(byKind,'bytes'));
    assert.equal(physical,sum(r.paths,'bytes'));
    assert.equal(sum(phases,'carry'),sum(byKind,'carry'));
    assert.equal(sum(phases,'writes'),sum(byKind,'writes'));
    assert.equal(sum(rest,'newFiles'),final.files-steps[0].files);
    assert.equal(sum(rest,'growth'),final.plan-steps[0].plan);
    assert.equal(report.active.pull,Math.max(...steps.map(s=>s.max)));
    assert.equal(report.coexist.pull,report.active.pull+report.oldPlusSelector);
    for(const p of [report.active,report.coexist]) {
      assert.equal(p.push,p.pull);assert.equal(p.pull-LIMIT,p.delta);
    }
    assert.equal(a.phaseChecks,input.k);
    assert.equal(a.state.append.runs,input.k*5);
    assert.deepEqual(r.history,D.history);
    assert.equal(a.segmentDigest,D.audit.segmentDigest);
    assert.equal(a.initial,D.audit.initial);
    assert.deepEqual(steps.map(x=>x.segments),D.steps.map(x=>x.segments));
    assert.equal(r.samples.length,5);assert.equal(r.cold,median(r.samples));
    assert.equal(new Set(r.reads).size,1);
    assert.ok(a.max.mixed<=PAGE_BYTES);
    if(code==='E'||code==='W'||code==='H'){
      assert.ok(a.max.runs>0&&a.max.runs<=(code==='E'?RUN_BYTES:WIDE_RUN_BYTES));
      if(name==='chain')assert.equal(stats.grow.run.carryIndex+stats.grow.run.carryCP,0);
    }
    if(code==='F'){
      assert.ok(a.mostInflated<=ROW_PLAIN&&a.fullPage<=PAGE_PLAIN);
      assert.equal(a.promoted,({chain:62,dense:0,large:18})[name]);
      if(name==='dense')assert.equal(r.nonSegmentSequence,D.nonSegmentSequence);
    }
    if(name==='large') {
      const [low,high]=report.coexist.boundary;
      assert.ok(low<=LIMIT&&high>LIMIT&&high-low===COST);
      assert.equal(report.oldPlan,33554262);
      assert.equal(stats.grow.floor.writes,517);
      assert.deepEqual(rest.slice(0,5).map(s=>s.count),[3968,4096,4224,4352,4480]);
      assert.equal(rest.filter(s=>s.stage==='revise').length,12);
    }
    if(name==='dense')assert.equal(rest.filter(s=>s.stage==='extract'&&s.subjects===4&&s.situations===20).length,32);
    const totals={physical,includingFork:sum(steps,'written'),changePct:+((physical/control.total.physical-1)*100).toFixed(2),
      writes:sum(phases,'writes'),carry:sum(phases,'carry'),files:final.files,newFiles:sum(rest,'newFiles'),
      planGrowth:sum(rest,'growth'),maxPage:Math.max(...Object.entries(a.max).filter(([k])=>k!=='loose').map(([,x])=>x))};
    const {segmentDigest,...measured}=a;
    const compact=Object.fromEntries(Object.entries(stats).map(([stage,v])=>[stage,Object.fromEntries(Object.entries(v)
      .map(([kind,{writes,newFiles,bytes,carry,carryIndex,carryCP,carryRun}])=>[kind,{writes,newFiles,bytes,carry,carryIndex,carryCP,carryRun}]))]));
    output.rows[code]={totals,report,measured,cold:r.cold,samples:r.samples,reads:r.reads[0],byKind:compact,
      nonSegmentSequence:r.nonSegmentSequence,
      steps:name==='large'?steps.map(({stage,i,count,written,newFiles,files,plan,growth,max})=>({stage,i,count,written,newFiles,files,plan,growth,max})):undefined};
    console.log(name,code,physical,totals.changePct,totals.files,report.coexist.delta,r.cold,r.reads[0]);
  }
}
for(const [key,count] of Object.entries({reg:103,unit7:10,...Object.fromEntries(Object.values(modes).map(mode=>['safety7-'+mode,13]))})){
  const log=read(key+'.log');
  const field=k=>Number(log.match(new RegExp('\\b'+k+' (\\d+)'))?.[1]);
  const row=tests[key]={tests:field('tests'),pass:field('pass'),fail:field('fail'),skipped:field('skipped'),cancelled:field('cancelled')};
  assert.deepEqual(row,{tests:count,pass:count,fail:0,skipped:0,cancelled:0},key);
}
result.boundaryCases=Object.fromEntries(read('unit7.log').split(/\r?\n/).filter(s=>/^(growth|trash-fit|trash-rejected) /.test(s))
  .map(s=>[s.split(' ')[0],JSON.parse(s.slice(s.indexOf('{')))]));
assert.equal(Object.keys(result.boundaryCases).length,3);
const trials=[1,2,3].map(i=>read('browser-'+i+'.log').split(/\r?\n/).map(s=>JSON.parse(s)));
const edge=result.edge={};
for(const [t,platform] of ['Android','Windows'].entries()){
  const {engine,viewport}=trials[0][t];
  const data=edge[platform]={engine,viewport,switches:trials[0][t].switches,groups:{}};
  for(const trial of trials) {
    const entry=trial[t];
    assert.equal(entry.platform,platform);assert.equal(entry.engine,engine);
    assert.deepEqual(entry.viewport,viewport);
    assert.deepEqual(entry.switches,data.switches);
    assert.deepEqual(entry.switches.map(x=>x.mode),Object.values(modes));
    assert.ok(entry.switches.every(x=>x.alternations===10&&x.writes===0));
    assert.ok(entry.switches.find(r=>r.mode==='encoded').promoted>0);
  }
  for(const [i,n] of [24,360].entries()) {
    const group=data.groups[n]={};
    for(const [j,code] of codes.entries()) {
      const rows=trials.map(trial=>trial[t].results[i][j]);
      assert.ok(rows.every(x=>x.mode===modes[code]&&x.n===n/2&&x.writes===18&&x.cold.length===3&&x.branch.length===3));
      group[code]={medianBytes:median(rows.map(r=>r.bytes)),samples:rows.map(({bytes,writes,files,cold,branch})=>({bytes,writes,files,cold,branch}))};
    }
  }
}
for(const file of ['adapter.mjs','batches.mjs','fixture.mjs','checkpoint5.mjs','monitor6.mjs','runs7.mjs','encoded7.mjs','audit7.mjs','replay6.mjs','round5.test.mjs','round6.test.mjs','round7.test.mjs','browser5.mjs','qa7.mjs','summarize7.mjs']){
  sources[file]=digest(readFileSync(new URL(file,import.meta.url)));
}
result.bundleDigest=digest(readFileSync(join(dir,'build/qqj-app.js')));
result.crossChecked=verifyRepeat;
const pretty=(v,indent='')=>{
  const s=JSON.stringify(v);
  if(s.length<=240)return s;
  const list=Array.isArray(v);
  return (list?'[':'{')+'\n'+Object.entries(v).filter(([,x])=>x!==undefined).map(([k,x])=>indent+'  '+
    (list?'':JSON.stringify(k)+': ')+pretty(x,indent+'  ')).join(',\n')+'\n'+indent+(list?']':'}');
};
writeFileSync(out,pretty(result)+'\n',{flag:'wx'});
console.log('verified',Object.keys(tests),Object.keys(edge));
