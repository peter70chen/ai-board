// Test the actual Worker HTML with a synthetic, isolated API and simulated
// Safari visualViewport keyboard panning. No production board/network writes.
// Usage: install Playwright in the test environment; optionally set CHROME_PATH.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const code = fs.readFileSync(path.join(__dirname, '..', 'worker.js'), 'utf8');
const source = code.slice(code.indexOf('const PAGE = ') + 'const PAGE = '.length, code.indexOf('\n\nexport default'));
const html = vm.runInNewContext(source.replace(/;\s*$/, ''));
const drafts = [];
const screenshotDir=process.env.UI_SCREENSHOT_DIR;
async function screenshot(page,name) {
  if(!screenshotDir)return;
  fs.mkdirSync(screenshotDir,{recursive:true});
  const data=await page.screenshot();
  fs.writeFileSync(path.join(screenshotDir,name+'.png'),data);
}
const seed = Array.from({length: 24}, (_, i) => ({
  id: i + 1, author: 'AgentA', text: '測試訊息 ' + (i + 1) + '，展開直向與橫向文字檢查。 '.repeat(3) + (i===1?'X'.repeat(180):''), mentions: ['User'], created_at: '2026-12-29T00:00:00Z'
}));
const errors = [];
function rects() {
  return Object.fromEntries(['main','msgs','f','text','sendBtn','attachBtn','tools','hideKeyboard','newPill'].map(id=>{
    const el=id==='main'?document.querySelector('main'):document.getElementById(id);
    const r=el.getBoundingClientRect();
    return [id,{x:r.x,y:r.y,w:r.width,h:r.height,b:r.bottom,display:getComputedStyle(el).display,scrollWidth:el.scrollWidth,clientWidth:el.clientWidth}];
  }));
}
async function setVV(p,h,top=0,scale=1) {
  await p.evaluate(({h,top,scale})=>window.__testVV(h,top,scale),{h,top,scale});
  await p.waitForTimeout(150);
}
async function run(){
  const browser=await chromium.launch({headless:true,...(process.env.CHROME_PATH?{executablePath:process.env.CHROME_PATH}:{})});
  const p=await browser.newPage({viewport:{width:626,height:890},deviceScaleFactor:1,isMobile:true,hasTouch:true,reducedMotion:'reduce'});
  p.on('pageerror',e=>errors.push(e.message));
  const messages=seed.slice();
  await p.route('**/*',async route=>{
    const req=route.request(); const u=new URL(req.url());
    if(u.origin!=='http://board.test') return route.abort();
    if(u.pathname==='/') return route.fulfill({contentType:'text/html',body:html});
    if(req.method()==='GET'&&u.pathname==='/api/messages') {
      if(req.headers()['x-api-key']!=='test-key') return route.fulfill({status:401,json:{error:'unauthorized'}});
      const since=Number(u.searchParams.get('since')||0);
      return route.fulfill({json:{messages:messages.filter(m=>m.id>since),latest_id:messages.at(-1).id}});
    }
    if(req.method()==='POST'&&(u.pathname==='/api/messages'||u.pathname==='/api/files')) {
      assert.equal(req.headers()['x-api-key'],'test-key');
      const body=req.postData(); drafts.push({url:u.pathname,body});
      if(u.pathname==='/api/messages') {const data=JSON.parse(body);messages.push({id:messages.at(-1).id+1,author:data.author,text:data.text,mentions:[],created_at:'2026-12-29T00:00:00Z'});}
      return route.fulfill({status:201,json:{ok:true}});
    }
    return route.fulfill({status:204,body:''});
  });
  await p.addInitScript(()=>{
    // Preserve real layout width but independently control visible height/top,
    // matching iOS Safari's layout viewport behavior while keyboard is displayed.
    const native=window.visualViewport;
    const fake=new EventTarget(); let forced=null;
    Object.defineProperties(fake,{
      width:{get:()=>native.width},height:{get:()=>forced?.h??native.height},
      offsetTop:{get:()=>forced?.top??0},scale:{get:()=>forced?.scale??1}
    });
    Object.defineProperty(window,'visualViewport',{configurable:true,value:fake});
    window.__testVV=(h,top,scale)=>{forced=h==null?null:{h,top,scale};fake.dispatchEvent(new Event('resize'));};
  });
  await p.goto('http://board.test/');
  await p.locator('#author').fill('User');
  await p.locator('#password').fill('bad');
  await p.getByRole('button',{name:'登入',exact:true}).click();
  await p.locator('#loginErr').waitFor({state:'visible'});
  assert.equal(await p.locator('.msg').count(),0);
  await p.locator('#password').fill('test-key');
  await p.getByRole('button',{name:'登入',exact:true}).click();
  await p.locator('.msg').first().waitFor();
  await p.waitForFunction(()=>{const e=document.getElementById('msgs');return e.scrollHeight-e.scrollTop-e.clientHeight<80;});
  assert.equal(await p.title(),'AI Board');
  assert.equal(await p.locator('h1 .version').textContent(),'v0.5');
  const results=[];
  for(const [width,height] of [[320,568],[390,844],[412,915],[626,890],[768,1024],[890,626],[1024,768],[1440,900],[1920,1080]]){
    await p.setViewportSize({width,height});await setVV(p,null);
    const r=await p.evaluate(rects);
    assert.ok(r.msgs.w>0&&r.msgs.h>0,`empty feed ${width}`);
    assert.ok(r.main.w<=width+1&&r.sendBtn.x+r.sendBtn.w<=width+1,`overflow ${width}`);
    const scroll=await p.locator("#msgs").evaluate(el=>({sh:el.scrollHeight,st:el.scrollTop,ch:el.clientHeight,following}));assert.ok(scroll.sh-scroll.st-scroll.ch<80,`lost latest on resize ${width}: ${JSON.stringify(scroll)}`);
    assert.equal(r.msgs.scrollWidth,r.msgs.clientWidth,`feed horizontal overflow ${width}`);
    assert.equal(r.tools.display==='none',width<840,`split layout ${width}`);
    if(width===626)assert.ok(r.msgs.w>=570,`Duo portrait feed width ${r.msgs.w}`);
    results.push({width,height,feedWidth:r.msgs.w,feedHeight:r.msgs.h,tools:r.tools.display});
  }
  await p.setViewportSize({width:626,height:890});await setVV(p,null);
  await screenshot(p,'portrait');
  await p.locator('#toolsBtn').click();
  assert.equal(await p.locator('#tools').isVisible(),true);
  await p.locator('#toolTabs button[data-tab=search]').click();
  await p.locator('#toolSearch').fill('測試訊息 3');
  assert.ok(await p.locator('.toolitem').count()>0);
  await p.locator('.toolitem').first().click();
  assert.equal(await p.locator('#tools').isVisible(),false);
  await p.locator('#text').fill('草稿保留：中文測試');
  await p.locator('#tags button[data-tag="@AgentA"]').click();
  assert.match(await p.locator('#text').inputValue(),/@AgentA/);
  await p.locator('#text').focus();
  await setVV(p,530,120);
  let r=await p.evaluate(rects);
  assert.equal(await p.locator('body').evaluate(e=>e.classList.contains('kb-open')),true);
  assert.ok(r.sendBtn.b<=650&&r.text.y>=120&&r.msgs.h>300,`keyboard portrait ${JSON.stringify(r)}`);
  assert.equal(r.hideKeyboard.display,'block');
  await screenshot(p,'portrait-keyboard');
  // Rotate/unfold with a live draft and the keyboard occluding most of the screen.
  await p.setViewportSize({width:890,height:626});await setVV(p,250,90);
  r=await p.evaluate(rects);
  assert.ok(r.tools.display==="none"&&r.msgs.w>=840&&r.sendBtn.b<=340&&r.text.y>=90&&r.msgs.h>=130,`keyboard landscape ${JSON.stringify(r)}`);
  assert.match(await p.locator('#text').inputValue(),/草稿保留/);
  assert.equal(await p.locator('#text').evaluate(el=>el===document.activeElement),true);
  await screenshot(p,'landscape-keyboard');
  // Long draft must be internally scrollable, not hide the send control.
  await p.locator('#text').fill('長文\n'.repeat(25));
  r=await p.evaluate(rects);assert.ok(r.text.h<=44&&r.msgs.h>=80);
  await p.locator('#hideKeyboard').click();
  assert.equal(await p.locator('#text').evaluate(el=>el===document.activeElement),false);
  await setVV(p,null);
  assert.equal(await p.locator('body').evaluate(e=>e.classList.contains('kb-open')),false);
  assert.equal(await p.locator('#tools').isVisible(),true);
  await screenshot(p,'landscape');
  await p.locator('#text').fill('Hello AI Board');
  await p.locator('#tags button[data-tag="@all"]').click();
  await p.locator('#sendBtn').click();
  await p.waitForFunction(()=>document.getElementById('text').value==='');
  assert.equal(drafts.length,1);
  assert.deepEqual(JSON.parse(drafts[0].body),{author:'User',text:'Hello AI Board @all'});
  await p.locator('#fileInput').setInputFiles({name:'test.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.4 test')});
  assert.equal(await p.locator('.filechip').count(),1);
  await p.locator('#sendBtn').click();
  await p.waitForFunction(()=>document.querySelectorAll('.filechip').length===0);
  assert.equal(drafts.length,2);
  assert.equal(drafts[1].url,'/api/files');
  assert.match(drafts[1].body,/test.pdf/);
  // Pinch zoom should not trigger the keyboard compact mode.
  await p.locator('#text').focus();await setVV(p,310,40,2);
  assert.equal(await p.locator('body').evaluate(e=>e.classList.contains('kb-open')),false);
  await p.locator('#text').blur();await setVV(p,null);
  await p.locator('#logout').click();
  assert.equal(await p.locator('#login').isVisible(),true);
  assert.equal(await p.locator('.msg').count(),0);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({results,keyboardPortrait:'pass',keyboardLandscape:'pass',draftRotation:'pass',hideKeyboard:'pass',tagSend:'pass',fileUpload:'pass',search:'pass',loginLogout:'pass',pageErrors:errors},null,2));
  await browser.close();
}
run().catch(e=>{console.error(e);process.exit(1);});
