// Trace only the newly created synthetic process. No screenshots, URLs or call arguments.
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
export function meterSource14(mode){
  const original=readFileSync('meter13.mjs','utf8')+'\n'+readFileSync('meter14.mjs','utf8');
  if(!['trace','proof','smoke'].includes(mode))return original;
  // Both timestamps now refer to the same mark. A scheduler pause during the
  // call must not displace the separate JS sample relative to the CDP event.
  const aligned=original.replace("if(trace)performance.mark('r13.'+key);return now();",
    "if(trace)return performance.mark('r13.'+key).startTime;return now();");
  assert.notEqual(aligned,original);
  return aligned;
}
export async function trace14(browser){
  const c=await browser.newBrowserCDPSession(),events=[];
  c.on('Tracing.dataCollected',({value})=>{
    for(const {pid,tid,name,ts,tts,dur,tdur,ph} of value){
      if(name.startsWith('r13.')||(ph==='X'&&['ThreadControllerImpl::RunTask','BlinkScheduler_PerformMicrotaskCheckpoint'].includes(name)))
        events.push({pid,tid,name,ts,tts,dur,tdur,ph});
    }
  });
  await c.send('Tracing.start',{categories:'toplevel,blink.user_timing,devtools.timeline',transferMode:'ReportEvents'});
  return async r=>{
    const done=new Promise(resolve=>c.once('Tracing.tracingComplete',resolve));
    await c.send('Tracing.end');await done;await c.detach();
    const first=events.find(x=>x.name==='r13.g0.a');
    if(!first)throw Error('Missing main-thread marks');
    const thread=events.filter(x=>x.tid===first.tid&&x.pid===first.pid);
    const marks=new Map(thread.filter(x=>x.name.startsWith('r13.')).map(e=>[e.name,e]));
    function span(k){
      const a=marks.get('r13.'+k+'.a'),z=marks.get('r13.'+k+'.z');
      if(!a||!z)throw Error('trace incomplete '+k);
      const resume=marks.get('r13.'+k+'.r');
      return {wall:(z.ts-a.ts)/1000,cpu:a.tts!=null&&z.tts!=null?(z.tts-a.tts)/1000:null,
        waitCpu:resume?.tts!=null&&z.tts!=null?(resume.tts-z.tts)/1000:null};
    }
    const graphs=r.series.map((g,i)=>({...span('g'+i),batches:g.batches.map((_,j)=>span('g'+i+'.b'+j))}));
    const start=first.ts-r.series[0].a*1000;
    const tasks=thread.filter(x=>x.dur&&x.ts>=start&&x.ts<start+r.ms*1000).map(x=>
      ({type:x.name,a:(x.ts-start)/1000,ms:x.dur/1000,cpu:x.tdur==null?null:x.tdur/1000}));
    const assembly=span('a14');
    assert.ok(Number.isFinite(assembly.cpu)&&assembly.cpu>=0&&Math.abs(assembly.wall-r.assembly.wall)<1);
    return {graphs,tasks,assembly};
  };
}
