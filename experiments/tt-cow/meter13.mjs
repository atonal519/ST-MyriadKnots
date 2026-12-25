// The logger belongs to the fixture, never to a cache or a validation result.
// Input bytes are counted after timing. Buffers are dropped before the next write.
export function createMeter(limit,trace=false,cpu=null){
  const now=()=>performance.now(),series=[],retained=[],marks={},utf8=new TextEncoder();
  const cpuNow=cpu??(()=>0);
  const stamp=key=>{if(trace)performance.mark('r13.'+key);return now();};
  const bench=()=>globalThis.__bench11;
  const names=['memories','entities','floors','indexes','deltas','states'];
  function meter(phase,records){
    if(!Number.isFinite(bench()?.begin)||bench().end!=null)return;
    const id=series.length;
    const graph={phase,batches:[],sha:bench().sha};
    series.push(graph);
    const lists={};
    retained.push(lists);
    for(const kind of names){
      const list=records[kind==='memories'?'floorMemories':kind==='deltas'?'stateDeltas':kind==='states'?'currentStates':kind];
      if(list?.length)lists[kind]=list;
    }
    let row,t0,c0,y0;
    graph.a=stamp('g'+id+'.a');
    const initial=cpuNow();
    return {
      input(k,v){lists[k]=v;},
      batch(kind,start,end){
        const ix=graph.batches.length;
        row={kind,start,count:end-start};graph.batches.push(row);
        t0=stamp('g'+id+'.b'+ix+'.a');c0=cpuNow();
      },
      done(){
        const thread=cpuNow()-c0;
        const ix=graph.batches.length-1;
        const end=stamp('g'+id+'.b'+ix+'.z');
        row.a=t0;row.ms=end-t0;if(cpu)row.cpu=thread;
        y0=now();
      },
      resumed(via){row.wait=now()-y0;row.via=via;if(trace)stamp('g'+id+'.b'+(graph.batches.length-1)+'.r');},
      finish(turns){
        if(cpu)graph.cpu=cpuNow()-initial;
        graph.z=stamp('g'+id+'.z');
        graph.sha=bench().sha-graph.sha;
        graph.turns=turns;
      }
    };
  }
  function finish(begin,end,tasks){
    function bytes(list,start,count){
      let size=2+Math.max(0,count-1);
      for(let j=start;j<start+count;j++)size+=utf8.encode(JSON.stringify(list[j])).length;
      return size;
    }
    for(const [i,g] of series.entries()){
      const lists=retained[i];
      g.inputs={};
      for(const [key,list] of Object.entries(lists)){
        if(!list.length)continue;
        g.inputs[key]={count:list.length,bytes:bytes(list,0,list.length)};
      }
      for(const b of g.batches){
        b.bytes=bytes(lists[b.kind],b.start,b.count);
        b.a-=begin;
      }
      g.wall=g.z-g.a;g.a-=begin;g.z-=begin;
    }
    retained.length=0;
    for(const key in marks)marks[key]-=begin;
    const long=tasks.filter(e=>e.startTime>=begin&&e.startTime<end)
      .map(e=>[e.startTime-begin,e.duration]).sort((x,y)=>y[1]-x[1]);
    return {series,marks,long,begin};
  }
  return {limit,meter,mark(k){if(Number.isFinite(bench()?.begin)&&bench().end==null)marks[k]=now();},finish};
}
