// Concatenated with meter13 in a synthetic browser, never in the plugin.
// Time from last join to resume excludes work arriving after a gate request.
// This interval still includes parallel groups (e.g. indexes) and scheduling.
export function create14(limit,budget,trace){
  const lab=createMeter(limit,trace);
  const mark=lab.mark,finish=lab.finish;
  const now=()=>performance.now(),stamp=k=>trace?performance.mark('r13.a14.'+k).startTime:now();
  const batches=[],encoder=new TextEncoder();
  let a,z,row,live=false;
  function next(t){
    return {a:t,ask:null,last:null,joins:0,floors:[],memories:[],misses:0};
  }
  lab.budget=budget;
  lab.assembly={
    placed(k,v){
      if(!live)return;
      // In this pinned store only readConfirmed's confirmedCopy lacks the
      // backing rawEnvelope. A normal read retains it non-enumerably.
      if(v.status!=='ready'||Object.hasOwn(v,'rawEnvelope'))row.misses++;
      row[k].push(v.data);
    },
    request(){if(live)row.ask=row.last=now();},
    join(){if(live){row.joins++;row.last=now();}},
    resumed(via){
      if(!live)return;
      const t=now();row.via=via;row.z=t;
      batches.push(row);row=next(t);
    }
  };
  lab.mark=k=>{
    mark(k);
    const b=globalThis.__bench11;
    if(!Number.isFinite(b?.begin)||b.end!=null)return;
    if(k==='assemble'){a=stamp('a');row=next(a);live=true;}
    if(k==='assembled'){
      z=stamp('z');live=false;
      if(row.floors.length+row.memories.length){row.z=row.last=z;row.via='tail';batches.push(row);}
      row=null;
    }
  };
  lab.finish=(begin,end,tasks)=>{
    const result=finish(begin,end,tasks);
    const rows=batches.map(b=>{
      if(b.misses)throw Error('not all assembly reads were confirmed copies');
      const r={a:b.a-begin,ms:b.last-b.a,requested:b.ask==null?null:b.ask-b.a,
        wait:b.z-b.last,joins:b.joins,via:b.via};
      for(const k of ['floors','memories']){
        r[k]=b[k].length;
        r[k+'Bytes']=b[k].reduce((sum,data)=>sum+encoder.encode(JSON.stringify(data)).length,0);
      }
      return r;
    });
    batches.length=0;
    return {...result,budget,assembly:{a:a-begin,z:z-begin,wall:z-a,batches:rows}};
  };
  return lab;
}
