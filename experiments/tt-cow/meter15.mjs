// Only the synthetic browser loads this meter. Numeric observations are
// retained. The two loop arrays are released after post-timing comparisons.
export function create15(n,add,trace){
  const marks=[],paths=[],scanWait=[];
  let waitStart,orphan=false;
  const last=Math.floor((n+add)/50)*50;
  let active=false,done=false,scanning=false,refs,project,shards;
  function edge(name){
    const watch=globalThis.__bench11;
    if(done||!Number.isFinite(watch?.begin)||watch.end!=null)return;
    if(name==='initialScan'){active=true;scanning=true;}
    if(!active)return;
    if(name==='orphanCheck')orphan=true;
    if(name==='stableCount')orphan=false;
    if(name==='partition')scanning=false;
    const t=trace?performance.mark('seal15.'+marks.length).startTime:performance.now();
    marks.push({name,t});
    if(name==='resumed'){active=false;done=true;}
  }
  function finish(begin,long){
    try{
      if(!done||!refs||!project||!shards)throw Error('incomplete observation');
      const [aligned,floors,sameLocator]=refs;
      const counts={frozen:0,reviewKeep:0,created:0,validated:0};
      const changed={locator:0,predecessor:0,assistantSeq:0,any:0};
      const bytes={frozen:0,reviewKeep:0,created:0,validated:0,changed:0};
      const encoder=new TextEncoder();
      for(const [j,p] of paths.entries()){
        p.end=paths[j+1]?.index??floors.length;
        if(p.end<=p.index)throw Error('empty path');
        for(let i=p.index;i<p.end;i++){
          const original=aligned[i],now=floors[i],k=p.kind;
          const size=encoder.encode(JSON.stringify(now)).length;
          counts[k]++;bytes[k]+=size;
          if(k==='created'){if(original)throw Error('unexpected previous record');continue;}
          if(now.id!==original.id)throw Error('alignment changed');
          if(k!=='validated'){
            if(now!==original)throw Error('unexpected copy');
            continue;
          }
          const locator=!sameLocator(original.hostLocator,now.hostLocator);
          const predecessor=original.predecessorFloorId!==now.predecessorFloorId;
          const seq=original.assistantSeq!==now.assistantSeq;
          changed.locator+=+locator;changed.predecessor+=+predecessor;changed.assistantSeq+=+seq;
          if(locator||predecessor||seq){changed.any++;bytes.changed+=size;}
        }
      }
      const reused=shards[0].filter(index=>shards[1].includes(index)).length;
      const indexes={total:shards[0].length,reused,created:shards[0].length-reused};
      const edges=marks.map((m,i)=>{
        const a=m.t-begin,z=(marks[i+1]?.t??m.t)-begin;
        const intersections=long.map(([t,ms],k)=>[k,Math.max(0,Math.min(z,t+ms)-Math.max(a,t))]).filter(v=>v[1]>0);
        return {name:m.name,a,ms:z-a,intersections};
      });
      return {edges,paths,counts,changed,bytes,project,indexes,scanWait};
    }finally{refs=null;shards=null;marks.length=0;}
  }
  return {edge,finish,
    stable(start){if(active)edge((orphan?'orphan':'stable')+(start?'Match':'Decide'));},
    scanTurn(i,end){
      if(!scanning)return;
      if(end)scanWait.push(performance.now()-waitStart);
      else waitStart=performance.now();
      if(i===last)edge(end?'scanTail':'scanPause');
    },
    path(kind,index){if(active){edge(kind);paths.push({kind,index});}},
    keep(a,b,c){if(active)refs=[a,b,c];},
    projection(memories,deltas,entities,baseline,state){if(active)project={memories,deltas,entities,baseline,state};},
    indexStats(i,p){if(active)shards=[i,p];}
  };
}
