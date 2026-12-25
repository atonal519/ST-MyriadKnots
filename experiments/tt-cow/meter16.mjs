// Only the synthetic browser loads this meter. Numeric observations are
// retained. The two loop arrays are released after post-timing comparisons.
export function create16(n,add,trace,limit){
  const marks=[],paths=[],scanWait=[],bindings=[],turns=[];
  const lab={limit,turn(index,completed,via){turns.push({index,completed,via});}};
  const encode=new TextEncoder();
  async function matches(){
    try{
      if(bindings.length!==4)throw Error('unexpected bindings '+bindings.length);
      const ids=new WeakMap();let seq=0;
      const id=o=>{if(!ids.has(o))ids.set(o,++seq);return ids.get(o);};
      const digest=async v=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',encode.encode(JSON.stringify(v)))))
        .map(v=>v.toString(16).padStart(2,'0')).join('');
      const notes=[];
      for(const [floors,candidates,r] of bindings){
        const matches=r.matches.map(({floor,candidate,...fields})=>fields);
        const index=new Map(r.matches.map((v,i)=>[v,i]));
        const map=m=>Array.from(m,([k,v])=>[k,index.get(v)]);
        const value={matches,byFloor:map(r.floorMatches),byCandidate:map(r.candidateMatches),
          missing:r.unmatchedFloorIndexes,extra:r.unmatchedCandidateIndexes,issue:r.issue,issues:r.issues};
        notes.push({nf:floors.length,nc:candidates.length,fg:id(floors),cg:id(candidates),
          floorItems:await digest(floors.map(id)),candidateItems:await digest(candidates.map(id)),
          matched:matches.length,missing:value.missing.length,extra:value.extra.length,issues:r.issues.length,
          result:await digest(value),resultGeneration:id(r)});
      }
      return notes;
    }finally{bindings.length=0;}
  }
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
  async function finish(begin,long){
    try{
      if(!done||!refs||!project||!shards)throw Error('incomplete observation');
      const [aligned,floors,sameLocator]=refs;
      const counts={frozen:0,reviewKeep:0,created:0,validated:0};
      const changed={locator:0,predecessor:0,assistantSeq:0,any:0};
      const bytes={frozen:0,reviewKeep:0,created:0,validated:0,changed:0};
      const encoder=new TextEncoder();
      const slices=[...turns,{index:floors.length,completed:n,via:'tail'}].map(v=>
        ({...v,count:0,frozen:0,validated:0,reviewKeep:0,created:0,changed:0,bytes:0,changedBytes:0}));
      let slot=0;
      for(const [j,p] of paths.entries()){
        p.end=paths[j+1]?.index??floors.length;
        if(p.end<=p.index)throw Error('empty path');
        for(let i=p.index;i<p.end;i++){
          const original=aligned[i],now=floors[i],k=p.kind;
          const size=encoder.encode(JSON.stringify(now)).length;
          counts[k]++;bytes[k]+=size;
          if(i>=slices[slot].index)slot++;
          const s=slices[slot];s[k]++;
          if(k!=='created'){s.count++;if(k==='validated')s.bytes+=size;}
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
          if(locator||predecessor||seq){changed.any++;bytes.changed+=size;s.changed++;s.changedBytes+=size;}
        }
      }
      const reused=shards[0].filter(index=>shards[1].includes(index)).length;
      const indexes={total:shards[0].length,reused,created:shards[0].length-reused};
      const edges=marks.map((m,i)=>{
        const a=m.t-begin,z=(marks[i+1]?.t??m.t)-begin;
        const intersections=long.map(([t,ms],k)=>[k,Math.max(0,Math.min(z,t+ms)-Math.max(a,t))]).filter(v=>v[1]>0);
        return {name:m.name,a,ms:z-a,intersections};
      });
      return {edges,paths,counts,changed,bytes,project,indexes,scanWait,slices,matches:await matches()};
    }finally{refs=null;shards=null;marks.length=0;}
  }
  return {edge,finish,lab,
    binding(f,c,r){if(active)bindings.push([f,c,r]);},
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
