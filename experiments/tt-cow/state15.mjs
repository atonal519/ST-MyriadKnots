// Make both builds start from identical synthetic state, including provenance.
// The fixture editor uses local canned responses and does not call a model.
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {seed,device,editor,graph} from './fixture.mjs';
import {simulateSelection} from './measure.mjs';
const dir=process.argv[2],proof=[];
const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
async function create(platform){
  simulateSelection(platform);
  const d=device('split',new Map(),'runsHot');d.batchSize=16;
  const raw=await seed(d,6,{missing:1});
  const m=await editor(d,raw);
  assert.ok((await m.extractNext()).baselineId);
  const g=await graph(d.cold(),raw);
  assert.equal(g.status,'ready');assert.equal(g.stateDeltas.length,1);
  assert.ok(g.baseline&&g.currentStates.length);
  const input={chat:raw.chat,meta:raw.chatMetadata,id:raw.chatId,files:[...d.files],cold:digest(g)};
  return {g,input};
}
function changes(a,b,path,keys){
  if(Object.is(a,b))return;
  if(a&&b&&typeof a==='object'&&typeof b==='object'){
    assert.deepEqual(Object.keys(a),Object.keys(b),path);
    for(const k of Object.keys(a))changes(a[k],b[k],path+'.'+k,keys);
    return;
  }
  const name=path.split('.').at(-1);
  if(path.includes('.preflightTiming.'))assert.ok(Number.isFinite(a)&&Number.isFinite(b),path);
  else{
    assert.ok(['createdAt','updatedAt','sealedAt','compiledAt','startedAt'].includes(name),path);
    assert.ok(Number.isFinite(Date.parse(a))&&Number.isFinite(Date.parse(b)),path);
  }
  keys.add(name);
}
for(const platform of ['Windows','Android']){
  const {g,input}=await create(platform),second=await create(platform),keys=new Set();
  changes(g,second.g,'graph',keys);
  const file='state-'+platform+'.json';
  writeFileSync(join(dir,file),JSON.stringify(input)+'\n',{flag:'wx'});
  proof.push({platform,file,hash:digest(input),cold:input.cold,independentSeed:digest(second.g),differingFields:[...keys].sort()});
  console.log(platform,[...keys].join('/'));
}
writeFileSync(join(dir,'states.json'),JSON.stringify(proof,null,2)+'\n',{flag:'wx'});
