// Only synthetic Edge top-level tasks and user-timing fields. No URLs,
// arguments, files, user profile or screenshots are collected.
import assert from 'node:assert/strict';
export async function startTrace15(browser){
  const c=await browser.newBrowserCDPSession(),events=[];
  c.on('Tracing.dataCollected',({value})=>{
    for(const {pid,tid,name,ts,tts,dur,tdur,ph} of value){
      if(name.startsWith('seal15.')||(ph==='X'&&name==='ThreadControllerImpl::RunTask'))
        events.push({pid,tid,name,ts,tts,dur,tdur,ph});
    }
  });
  await c.send('Tracing.start',{categories:'toplevel,blink.user_timing,devtools.timeline',transferMode:'ReportEvents'});
  return async r=>{
    const ended=new Promise(done=>c.once('Tracing.tracingComplete',done));
    await c.send('Tracing.end');await ended;await c.detach();
    const start=events.find(e=>e.name==='seal15.0');
    assert.ok(start);
    const thread=events.filter(e=>e.pid===start.pid&&e.tid===start.tid);
    const markers=thread.filter(e=>e.name.startsWith('seal15.')).sort((a,b)=>Number(a.name.slice(7))-Number(b.name.slice(7)));
    const edges=r.probe.edges;
    assert.equal(markers.length,edges.length);
    const origin=start.ts-edges[0].a*1000;
    const tasks=thread.filter(e=>e.dur&&e.ts<=markers.at(-1).ts&&e.ts+e.dur>=start.ts).sort((a,b)=>a.ts-b.ts);
    let maxDrift=0;
    const spans=markers.map((m,i)=>{
      assert.equal(m.name,'seal15.'+i);
      const z=markers[i+1]??m;
      const first=tasks.findIndex(t=>t.ts<=m.ts&&m.ts<=t.ts+t.dur);
      const last=tasks.findIndex(t=>t.ts<=z.ts&&z.ts<=t.ts+t.dur);
      const drift=Math.abs((z.ts-m.ts)/1000-edges[i].ms);
      assert.ok(first>=0&&last>=first,'missing ordinary task '+edges[i].name);
      assert.ok(Number.isFinite(m.tts)&&Number.isFinite(z.tts)&&m.tts<=z.tts);
      assert.ok(drift<0.05,edges[i].name+' skew '+drift);
      maxDrift=Math.max(maxDrift,drift);
      return {first,last,cpu:(z.tts-m.tts)/1000};
    });
    // Use local task numbers, preserving gaps even for unrelated intervening tasks.
    const low=edges.findIndex(e=>e.name==='scanPause');
    const base=spans[Math.max(0,low)].first;
    return {maxDrift,spans,tasks:tasks.slice(base).map((e,i)=>({id:i+base,a:(e.ts-origin)/1000,
      ms:e.dur/1000,cpu:e.tdur==null?null:e.tdur/1000}))};
  };
}
