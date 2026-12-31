// Only the detailed timing copy can read this trace. Classify the browser's
// entry point immediately, never retain an entry, script name, URL or stack.
const categories = ['qqj', 'host', 'thirdParty', 'unknown'];
const local = new Set(['history','fragments','characters','candidates','parse','selection','background']);
const ms = value => Math.round(value * 10) / 10;
const prefix = '/scripts/extensions/third-party/';
const sameSite = (a,b) => a.protocol === b.protocol && a.host === b.host && Boolean(a.host)
  && ['http:', 'https:', 'tauri:'].includes(a.protocol);
function folder(path) {
  if (!path.startsWith(prefix)) return;
  const tail = path.slice(prefix.length), slash = tail.indexOf('/');
  if (slash <= 0 || slash === tail.length - 1) return;
  const name = decodeURIComponent(tail.slice(0, slash));
  if (name && !/[\\/%]/.test(name)) return name;
}

export function entryClassifier(bundle, page) {
  let site, own;
  try {
    const current = new URL(page);
    const entry = new URL(bundle);
    if (sameSite(entry, current)) {
      own = folder(entry.pathname);
      site = current.protocol + '//' + current.host + '/';
    }
  } catch { /* Unrecognized loader: keep attribution unknown. */ }
  return script => {
    try {
      if (!own || script.windowAttribution !== 'self') return 'unknown';
      const source = script.sourceURL;
      // Browser resource URLs are absolute. Compare the entire authority
      // plus the slash. Never cache an address or parse a URL per callback.
      if (!source || source.length > 4096 || !source.startsWith(site)) return 'unknown';
      const end = source.search(/[?#]/);
      const path = source.slice(site.length-1,end<0 ? undefined : end);
      if ((!path.endsWith('.js') && !path.endsWith('.mjs')) || /\\|\s|\/\.{1,2}\/|%(?:2f|5c|2e)/i.test(path)) return 'unknown';
      if (path.startsWith(prefix)) {
        const name = folder(path);
        return !name ? 'unknown' : name === own ? 'qqj' : 'thirdParty';
      }
      // Shared libraries, blobs, extension wrappers, inline and user assets
      // aren't enough evidence to call a task the host's own work.
      if (path === '/script.js' || path === '/tauri-bridge.js' || path.startsWith('/tauri/')
        || /^\/scripts\/(?!extensions\/|lib\/|vendor\/)[a-z0-9_/-]+\.m?js$/i.test(path)) return 'host';
    } catch { /* Missing source information must not interrupt recall. */ }
    return 'unknown';
  };
}

// Disjoint half-open segments. Conflicting attributions count only once.
function partition(rows) {
  const points = [];
  for (const [a,b,key] of rows) {
    points.push([a,key,1],[b,key,-1]);
  }
  points.sort((a,b) => a[0]-b[0]);
  const spans = [], active = new Map();
  let last;
  for (const [at,key,delta] of points) {
    if (at > last && active.size) {
      spans.push([last,at,active.size === 1 ? active.keys().next().value : 'unknown']);
    }
    const count = (active.get(key) ?? 0) + delta;
    if (count) active.set(key,count); else active.delete(key);
    last = at;
  }
  return spans;
}
function totals() { return { waitMs:0, longTaskMs:0, qqj:0, host:0, thirdParty:0, unknown:0, unreported:0 }; }
function rounded(total) {
  const copy = {...total};
  copy.unreported = Math.max(0, total.longTaskMs - categories.reduce((s,k) => s + total[k],0));
  for (const key of Object.keys(copy)) copy[key] = ms(copy[key]);
  return copy;
}
// Most browser intervals already arrive in order. The sweep is needed only
// for overlaps or out-of-order delivery. No per-script work in the copy path
// when there is no corresponding page task.
function normalized(rows) {
  for (let i=1;i<rows.length;i++) if (rows[i][0]<rows[i-1][1]) return partition(rows);
  return rows;
}

// Flat triples in timestamp order. Keep just five positions for the detailed
// report. Allocate per-window counters only for those five, never for every yield.
function summarize(origin, waits, tasks, scripts, receipt=false) {
  const combined=totals(), top=[];
  let min=-1;
  for(let i=0;i<waits.length;i+=3){
    const duration=waits[i+1]-waits[i];
    combined.waitMs+=duration;
    if(receipt||duration<=min) continue;
    let k=top.length;
    while(k && duration>top[k-1].duration) k--;
    if(k<5){
      top.splice(k,0,{i,duration});
      if(top.length>5) top.pop();
      if(top.length===5) min=top[4].duration;
    }
  }
  const selected=new Map();
  for(const {i,duration} of top){
    const row=totals();row.waitMs=duration;
    selected.set(i,row);
  }
  let wi=0,si=0;
  for(const task of tasks){
    while(wi<waits.length && waits[wi+1]<=task[0]) wi+=3;
    if(wi>=waits.length) break;
    for(let i=wi;i<waits.length && waits[i]<task[1];i+=3){
      const a=Math.max(task[0],waits[i]), b=Math.min(task[1],waits[i+1]);
      const detail=selected.get(i);
      combined.longTaskMs+=b-a;
      if(detail) detail.longTaskMs+=b-a;
      while(si<scripts.length && scripts[si][1]<=a) si++;
      for(let j=si;j<scripts.length && scripts[j][0]<b;j++){
        const script=scripts[j], key=script[2];
        const d=Math.min(b,script[1])-Math.max(a,script[0]);
        combined[key]+=d;
        if (key==='unknown' && script[3]) {
          const name=script[3];
          combined[name]=(combined[name]??0)+d;
        }
        if(detail)detail[key]+=d;
      }
    }
  }
  if(receipt){
    const {waitMs,...stats}=rounded(combined);
    return {elapsedMs:waitMs,...stats};
  }
  const longest=top.map(({i})=>({atMs:ms(waits[i]-origin),phase:waits[i+2],...rounded(selected.get(i))}));
  return {...rounded(combined),longest};
}

// A foreground selection and a slow detached index read can overlap. Use a
// single frame observer and classify each script once, without retaining URLs.
export function createFrameFeed(Observer=globalThis.PerformanceObserver, bundle=import.meta.url, page=globalThis.location?.href) {
  const sinks=new Set();
  let observer, classify;
  const fail=()=>{ for(const sink of sinks) sink.incomplete(); };
  function consume(entries) {
    try {
      for (const frame of entries) {
        let any=false;
        for(const sink of sinks) if(sink.frame()) any=true;
        if(!any) break;
        for (const script of frame.scripts ?? []) {
          const a=script.startTime,b=a+script.duration;
          if (Number.isFinite(a) && Number.isFinite(b) && b>a) {
            classify ??= entryClassifier(bundle,page);
            const key=classify(script);
            const reason=key!=='unknown'?null:script.windowAttribution!=='self'?'otherWindow'
              :!script.sourceURL?'noAddress':/^(blob|data):/i.test(script.sourceURL)?'dynamicAddress':'otherAddress';
            for(const sink of sinks) sink.script(a,b,key,reason);
          }
        }
      }
    } catch { fail(); }
  }
  function flush() {
    try { if (observer) consume(observer.takeRecords()); } catch { fail(); }
  }
  return sink=>{
    if (observer) flush();
    else {
      try {
        if(!Observer?.supportedEntryTypes?.includes('long-animation-frame')) return;
        const current=new Observer(list=>{
          if(observer!==current) return;
          try { consume(list.getEntries()); } catch { fail(); }
        });
        observer=current;
        observer.observe({type:'long-animation-frame'});
      } catch { try { observer?.disconnect(); } catch {} observer=null; return; }
    }
    sinks.add(sink);
    return {flush, close(){
      sinks.delete(sink);
      if(sinks.size) return;
      try { observer?.disconnect(); } catch { sink.incomplete(); }
      observer=null;
    }};
  };
}

export function startYieldTrace(origin, start, {
  Observer=globalThis.PerformanceObserver, bundle=import.meta.url, page=globalThis.location?.href, taskAvailable=true,
  feed, index=false,
}={}) {
  const waits=[],receipt=[],tasks=[],scripts=[];
  let closed=false, partial=false, frames=0, accepting=true;
  const stream=taskAvailable && (feed??createFrameFeed(Observer,bundle,page))({
    incomplete(){partial=true;},
    frame(){
      if(frames>=(index?1536:512) || scripts.length>=(index?4096:2048)){
        partial=true;accepting=false;return false;
      }
      frames++;return true;
    },
    script(a,b,key,reason){
      if(!accepting || b<=start) return;
      if(scripts.length>=(index?4096:2048)){ partial=true;accepting=false;return; }
      scripts.push([a,b,key,reason]);
    },
  });
  const supported=Boolean(stream);
  function flush(){ if (!closed && stream) stream.flush(); }
  return {
    wait(at,duration,phase) {
      if (closed || !local.has(phase) || !Number.isFinite(at) || !Number.isFinite(duration) || duration<=0) return;
      const n=waits.length;
      if (n>=4096*3) { partial=true; return; }
      const a=Math.max(start,at,n?waits[n-2]:start), b=at+duration;
      if (b>a && Number.isFinite(b)) { waits[n]=a; waits[n+1]=b; waits[n+2]=phase; }
    },
    receiptTime(from,to) {
      if (closed || !Number.isFinite(from) || !Number.isFinite(to)) return;
      const n=receipt.length;
      if (n>=24) { partial=true; return; }
      const a=Math.max(start,from,n?receipt[n-2]:start);
      if (to>a) receipt.push(a,to,'receiptTime');
    },
    task(at,duration) {
      if (closed || !Number.isFinite(at) || !Number.isFinite(duration) || duration<=0 || at+duration<=start) return;
      if (tasks.length>=(index?2048:1024)) { partial=true; return; }
      tasks.push([at,at+duration,'task']);
    },
    stop(incomplete=false) {
      if (closed) return;
      if (incomplete) partial=true;
      flush(); closed=true;
      if(stream) stream.close();
    },
    snapshot(parts) {
      flush();
      const windows=normalized(tasks), sources=windows.length?normalized(scripts):[];
      if(index){
        const stages={};
        for(const [name,rows] of Object.entries(parts)) {
          if(rows.length) stages[name]=summarize(origin,rows,windows,sources,true);
        }
        return {finished:closed,taskAvailable,frameSupported:supported,partial,frames,stages};
      }
      return {startedMs:ms(start-origin),finished:closed,taskAvailable,frameSupported:supported,partial,frames,
        waitCount:waits.length/3,...summarize(origin,waits,windows,sources),
        ...(receipt.length && {receiptTime:summarize(origin,receipt,windows,sources,true)})};
    },
  };
}
