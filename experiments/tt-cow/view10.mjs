// A standalone local reader. Every visual is drawn from the same medians as the Markdown.
function render(data){
  const el=id=>document.getElementById(id),fmt=(v,n=1)=>v.toFixed(n);
  const num=v=>v.toLocaleString('en-US'),pct=v=>fmt(v)+'%';
  const state={platform:'Android',add:128,n:4000};
  const groups=[
    ['scans','三次扫描','#147a78'],['graphs','三次图校验','#495db2'],['persist','准备记录写入','#c67a2f'],
    ['assembly','提交其余步骤','#9876b3'],['rest','其他','#bdc9cb']
  ];
  const options={
    platform:[['Android','Android 模拟'],['Windows','Windows 模拟']],
    add:[[5,'新增 5 楼'],[128,'新增 128 楼']],
    n:[500,1000,2000,4000].map(n=>[n,num(n)+' 楼'])
  };
  for(const [key,values] of Object.entries(options)){
    for(const [v,title] of values){
      const button=document.createElement('button');button.textContent=title;button.type='button';
      button.dataset.value=String(v);button.onclick=()=>{state[key]=v;paint();};
      el(key).append(button);
    }
  }
  el('legend').innerHTML=groups.map(([,name,c])=>'<span><i style="background:'+c+'"></i>'+name+'</span>').join('');
  const list=(a,b,rows)=>'<table><thead><tr><th>指标</th><th>H＋16</th><th>H＋32</th></tr></thead><tbody>'+
    rows.map(([name,key,format=fmt])=>'<tr><td>'+name+'</td><td>'+format(a[key])+'</td><td>'+format(b[key])+'</td></tr>').join('')+'</tbody></table>';
  function paint(){
    const {platform,add,n}=state;
    for(const key of Object.keys(options)){
      for(const b of el(key).children)b.setAttribute('aria-pressed',String(b.dataset.value===String(state[key])));
    }
    const rows=data.filter(r=>r.platform===platform&&r.add===add);
    const [a,b]=rows.filter(r=>r.n===n);
    const max=Math.max(...rows.map(r=>r.ms));
    el('caption').textContent=platform+' 模拟  /  '+num(n)+' 楼新增 '+add+' 楼';
    el('total').textContent=fmt(a.ms/1000,3)+' s';
    el('share').textContent=pct(a.scanPct);
    el('validation').textContent=pct(a.graphPct);
    el('batch').textContent=pct(a.floorWritePct);
    el('bars').innerHTML=[500,1000,2000,4000].map(k=>{
      const cells=rows.filter(r=>r.n===k).map(r=>{
        const v={...r,assembly:r.commit-r.storeGraph,rest:r.other+r.prepare-r.preparedGraph};
        const denominator=groups.reduce((s,[key])=>s+v[key],0);
        const pieces=groups.map(([key,name,c])=>'<i title="'+name+' '+fmt(v[key])+' ms" style="width:'+
          v[key]/denominator*100+'%;background:'+c+'"></i>').join('');
        return '<div class="line"><small>H＋'+r.size+'</small><div class="track"><div class="stack" style="width:'+
          100*r.ms/max+'%">'+pieces+'</div></div><b>'+fmt(r.ms)+'</b></div>';
      }).join('');
      return '<div class="barrow '+(n===k?'chosen':'')+'"><strong>'+num(k)+' 楼</strong><div>'+cells+'</div></div>';
    }).join('');
    el('stage').innerHTML=list(a,b,[
      ['① 初扫与指纹','initial'],['② 投影、索引及准备校验','prepare'],['③ 准备记录写入','persist'],
      ['④ 提交前重扫','before'],['单列 · 提交前图校验','preGraph'],['⑤ commitRoot','commit'],
      ['⑥ 提交后重扫','after'],['入口与其他','other'],['整轮登记','ms']
    ]);
    el('commit').innerHTML=list(a,b,[
      ['开启与读检查点','commitOpen'],['装配含活动视图','assembled'],['　楼层窗','floors'],
      ['　记忆窗','memories'],['　索引窗','indexes'],['提交图校验','storeGraph'],
      ['根 CAS','cas',v=>fmt(v,2)],['可达图组装','reachable'],['提交合计','commit']
    ]);
    el('cache').innerHTML=list(a,b,[
      ['楼层 / 记忆命中','hits',v=>v],['未命中','copyMisses',num],['复制量 MiB','copyB',v=>fmt(v/1048576,2)],
      ['复制耗时','copyMs'],['提交读取次数','commitReads',num],['提交读取耗时','commitReadMs',v=>fmt(v,3)],
      ['整轮读 / 写次数','io',v=>v],['楼层批次数','packets',num],['楼层批写耗时','floorWrite']
    ]);
    el('bodies').innerHTML=list(a,b,[
      ['三次扫描合计','scans'],['三次图校验合计','graphs'],['准备图校验','preparedGraph'],
      ['三校正文哈希次数','graphBodyCount',num],['三校正文输入 B','graphBodyBytes',num],
      ['含写入正文哈希次数','bodyCount',num],['不同正文数','distinctBodies',num],
      ['三校内容检查窗','content'],['三扫摘要调用次数','scanSHA',num]
    ]);
    const faster=a.samples.filter((v,i)=>v>b.samples[i]).length;
    el('comparison').textContent='H＋32 在 4 对中用时更短 '+faster+' 次。'+
      (add===5?'两档均为一次 5 条写入，可用来观察波动。':'新增楼层从 8 批减到 4 批。')+
      '四对样本只用于定位耗时。';
  }
  paint();
}
export function chart({cells}){
  const d=cells.map(({parts,spread,graph,samples,...v})=>({...v,samples:samples.map(x=>x.ms),
    hits:v.floorHits+' / '+v.memoryHits,io:v.reads+' / '+v.writes}));
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'">'+
    '<title>千千结 · 第十轮登记耗时</title><style>'+
    '*{box-sizing:border-box}body{background:#f3f5f4;color:#1a333b;font:15px/1.6 system-ui,"Microsoft YaHei",sans-serif;margin:0;font-variant-numeric:tabular-nums}'+
    'main{max-width:1110px;margin:auto;padding:32px 26px 44px}header,nav,.top,.legend,.row{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px}'+
    'h1,h2,p{margin:0}h1{font-size:clamp(23px,3vw,34px);letter-spacing:-.03em}h2{font-size:17px}p,small{font-size:13px;color:#52676c}.kicker{color:#147a78;font-weight:700;font-size:12px;letter-spacing:.13em}'+
    'nav{margin:20px 0 14px}.switch{display:flex;flex-wrap:wrap;gap:4px}button{cursor:pointer;background:white;border:1px solid #d7e1e1;color:#27444a;font:inherit;font-size:13px;padding:7px 12px;border-radius:7px}'+
    'button[aria-pressed=true]{color:white;background:#1c4246;border-color:#1c4246}button:hover{border-color:#147a78}button:focus-visible{outline:3px solid #cf802e}'+
    'section,article{background:white;border:1px solid #dbe3e1;border-radius:14px;padding:19px 21px}section{margin-bottom:14px}.stats,.details{display:grid;gap:14px}.stats{grid-template-columns:repeat(4,1fr);margin-top:10px}.stats b{display:block;font-size:clamp(22px,3vw,32px);line-height:1.25}'+
    '.stats div:nth-child(2){color:#147a78}.stats div:nth-child(3){color:#495db2}.stats div:nth-child(4){color:#a65718}.details{grid-template-columns:1fr 1fr}.legend{justify-content:flex-start;margin:10px 0 15px;color:#40585d;font-size:12px}.legend i{display:inline-block;width:10px;height:10px;margin-right:5px;border-radius:2px}'+
    '.barrow{display:grid;grid-template-columns:87px 1fr;align-items:center;padding:6px 10px;border-radius:7px;margin-bottom:4px}.chosen{background:#ebf4f2}.line{display:grid;grid-template-columns:50px 1fr 63px;align-items:center;gap:8px;font-size:13px;line-height:1.85}.line b{text-align:right}.track{background:#f0f3f3;height:14px}.stack{display:flex;height:100%;border-radius:2px;overflow:hidden}.line i{height:100%}'+
    'table{width:100%;border-collapse:collapse;font-size:13px;margin-top:8px}td,th{text-align:right;padding:6px 0 6px 6px;border-bottom:1px solid #edf1f0}th{font-size:12px;color:#607579}td:first-child,th:first-child{text-align:left;padding-left:0}tr:last-child td{border:none}'+
    '.details article{min-width:0}.details article p,footer,section>p{margin-top:12px}footer{padding:7px 2px}.row{margin-bottom:10px}'+
    '@media(max-width:760px){main{padding:18px 12px}section,article{padding:14px}.details{grid-template-columns:1fr}.stats{grid-template-columns:1fr 1fr}.barrow{display:block;padding:6px}.barrow strong{font-size:12px}.line{grid-template-columns:42px 1fr 48px;gap:5px;font-size:12px}.switch button{font-size:12px;padding:8px}.legend{gap:7px}td,th{font-size:12px}}'+
    '</style></head><body><main><header><div><div class="kicker">千千结　 /　 TT　 /　 第十轮</div><h1>高楼层登记耗时</h1></div><p>同机 Edge 模拟 · 合成分支 · 4 对中位数<br>仅加计时，校验顺序与 TT 宿主保持原样</p></header>'+
    '<nav><div id="platform" class="switch"></div><div id="add" class="switch"></div><div id="n" class="switch"></div></nav>'+
    '<section aria-live="polite"><div class="top"><h2 id="caption"></h2><small>通用基线 H＋16</small></div><div class="stats">'+
    '<div><small>整轮登记</small><b id="total"></b></div><div><small>三次扫描</small><b id="share"></b></div><div><small>三次图校验</small><b id="validation"></b></div><div><small>楼层批写</small><b id="batch"></b></div></div></section>'+
    '<section><div class="top"><h2>历史长度与整轮耗时</h2><small>单位 ms　·　同一横轴</small></div><div id="legend" class="legend"></div><div id="bars"></div>'+
    '<p id="comparison"></p><p>条长按整轮中位数绘制，各色按互斥分项中位数归一。图校验已从准备和提交中单独取出。其余提交步骤包含装配与根写入。</p></section>'+
    '<div class="details"><article><h2>六阶段与单列校验</h2><div id="stage"></div><p>提交前运行时校验在 commitRoot 之外。分项独立取中位数，加总可能与整轮稍有出入。</p></article>'+
    '<article><h2>提交内部</h2><div id="commit"></div><p>楼层、记忆和索引读取同时进行，三个时间窗已含在装配内。提交合计还含返回验证与清理。</p></article>'+
    '<article><h2>命中、复制和读取</h2><div id="cache"></div><p>复制量按 JSON 的 UTF-8 大小估计。读耗时为内存模拟接口调用，不代表实际 TT 读盘。</p></article>'+
    '<article><h2>扫描与校验</h2><div id="bodies"></div><p>内容检查窗含结构检查与等待。三扫摘要调用还包含输入指纹等，不与正文校验混计。</p></article></div>'+
    '<footer><p>TT 2.5.1 兼容基线　·　360×751 触屏模拟 / 1280×720 桌面模拟。各次登记从同一档已预热的分支开始，完成后冷读全图。计时包含调度与等待。未测原生 TT 真机、真实同步和前台尾延迟。</p></footer>'+
    '</main><script>('+render.toString()+')('+JSON.stringify(d,(_,v)=>typeof v==='number'?+v.toFixed(5):v)+');</script></body></html>';
}
