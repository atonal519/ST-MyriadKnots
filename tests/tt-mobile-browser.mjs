import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_ENTRY ? pathToFileURL(process.env.PLAYWRIGHT_ENTRY).href : 'playwright');
const browser = await chromium.launch({ executablePath:process.env.CHROMIUM_PATH, headless:true,
  args:['--disable-background-networking','--disable-sync','--no-first-run'] });
let preference;
const chat='00000001-0000-4000-8000-000000000000';
try {
  for (const platform of ['Windows','Android']) {
    const mobile=platform==='Android';
    const context=await browser.newContext({ isMobile:mobile,hasTouch:mobile,
      viewport:mobile ? {width:360,height:740} : {width:1280,height:800} });
    const page=await context.newPage();
    const errors=[];
    page.on('pageerror',error=>errors.push(String(error)));
    const allowed=['/src/ui/storage-management-view.js','/src/ui/tt-maintenance-view.js','/src/solo-target.js',
      '/src/identity.js','/src/public-error.js'];
    await page.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if (url.origin!=='https://tt.invalid') return route.abort();
      if (url.pathname==='/') return route.fulfill({contentType:'text/html',
        body:'<meta name="viewport" content="width=device-width, initial-scale=1"><div id="host"></div>'});
      if (!allowed.includes(url.pathname)) return route.abort();
      return route.fulfill({contentType:'text/javascript',body:await readFile('.'+url.pathname,'utf8')});
    });
    await page.goto('https://tt.invalid/');
    const css=await readFile('src/ui/panel.css','utf8');
    const initial=await page.evaluate(async ({platform,chat,css,preference})=>{
      Object.defineProperty(navigator,'userAgentData',{value:{platform}});
      const store={async tryGetJson(){return window.pref ? {found:true,value:window.pref}:{found:false};},
        async setJson(o){window.pref=structuredClone(o.value);}};
      window.pref=preference;
      window.__TAURITAVERN__={api:{extension:{store}}};
      const solo=await import('/src/solo-target.js');
      window.solo=solo;
      const link=solo.connectSoloPreference();
      await link.refresh();
      const {createStorageManagementView}=await import('/src/ui/storage-management-view.js');
      const host=document.querySelector('#host');
      const root=host.attachShadow({mode:'open'});
      const style=document.createElement('style');style.textContent=css;
      const panel=document.createElement('div');root.append(style,panel);
      window.scans=0;
      const manager={getState:()=>({chatId:chat,status:'idle',rememberedFloors:3963,autoEnabled:true}),
        scan:async()=>{window.scans++;},maintenance(){throw Error('Unexpected maintenance');},
        cleanup(){},collectExpiredTrash(){},setAutoEnabled(){},subscribe(){return ()=>{};}};
      const view=createStorageManagementView({manager});
      view.mount(panel);
      for(let i=0;i<20;i++) {await view.activate();view.deactivate();}
      await view.activate();
      return {scans:window.scans,selected:solo.selectedChat()};
    },{platform,chat,css,preference});
    assert.equal(initial.scans,0);
    const choose=page.getByRole('button',{name:'加速当前聊天及新分支',exact:true});
    if (mobile) {
      assert.equal(initial.selected,chat);
      assert.ok(await choose.isDisabled());
      await page.getByRole('button',{name:'关闭聊天加速',exact:true}).tap();
      await choose.tap();
    } else {
      await choose.focus();await page.keyboard.press('Enter');
    }
    await page.waitForFunction(id=>window.pref?.root===id && window.solo.selectedChat()===id,chat);
    preference=await page.evaluate(()=>window.pref);
    assert.equal(await page.evaluate(()=>window.scans),0);
    const refresh=page.getByRole('button',{name:'刷新统计',exact:true});
    if(mobile) await refresh.tap(); else await refresh.click();
    assert.equal(await page.evaluate(()=>window.scans),1);
    await page.setViewportSize(mobile ? {width:320,height:600} : {width:820,height:600});
    const fits=await page.evaluate(()=>{
      document.querySelector('#host').setAttribute('data-qqj-theme','night');
      return document.documentElement.scrollWidth<=window.innerWidth;
    });
    assert.ok(fits);assert.deepEqual(errors,[]);
    console.log({platform,opened:21,autoScans:initial.scans,manualScans:1,imported:initial.selected===chat,fits});
    await context.close();
  }
} finally { await browser.close(); }
