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
  return Object.fromEntries(['main','boardHeader','boardTitle','topbar','msgs','f','text','sendBtn','attachBtn','tools','hideKeyboard','newPill'].map(id=>{
    const el=id==='main'?document.querySelector('main'):document.getElementById(id);
    const r=el.getBoundingClientRect();
    return [id,{x:r.x,y:r.y,w:r.width,h:r.height,b:r.bottom,display:getComputedStyle(el).display,scrollWidth:el.scrollWidth,clientWidth:el.clientWidth}];
  }));
}
async function setVV(p,h,top=0,scale=1,width=null) {
  await p.evaluate(({h,top,scale,width})=>window.__testVV(h,top,scale,width),{h,top,scale,width});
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
      width:{get:()=>forced?.width??native.width},height:{get:()=>forced?.h??native.height},
      offsetTop:{get:()=>forced?.top??0},scale:{get:()=>forced?.scale??1}
    });
    Object.defineProperty(window,'visualViewport',{configurable:true,value:fake});
    window.__testVV=(h,top,scale,width)=>{forced=h==null?null:{h,top,scale,width};fake.dispatchEvent(new Event('resize'));};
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
  assert.equal(await p.locator('#boardTitle .version').textContent(),'v0.5');
  const results=[];
  for(const [width,height] of [[320,568],[390,844],[412,915],[626,890],[768,1024],[890,626],[1024,768],[1440,900],[1920,1080]]){
    await p.setViewportSize({width,height});await setVV(p,null);
    const r=await p.evaluate(rects);
    assert.ok(r.msgs.w>0&&r.msgs.h>0,`empty feed ${width}`);
    assert.ok(r.main.w<=width+1&&r.sendBtn.x+r.sendBtn.w<=width+1,`overflow ${width}`);
    const scroll=await p.locator("#msgs").evaluate(el=>({sh:el.scrollHeight,st:el.scrollTop,ch:el.clientHeight,following}));assert.ok(scroll.sh-scroll.st-scroll.ch<80,`lost latest on resize ${width}: ${JSON.stringify(scroll)}`);
    assert.equal(r.msgs.scrollWidth,r.msgs.clientWidth,`feed horizontal overflow ${width}`);
    assert.equal(r.tools.display==='none',width<840,`split layout ${width}`);
    if(width===626){
      assert.ok(r.msgs.w>=500&&r.msgs.h>=735,`Duo portrait feed ${JSON.stringify(r.msgs)}`);
      assert.ok(r.boardHeader.w<=80&&r.boardHeader.x+r.boardHeader.w<=r.msgs.x&&Math.abs(r.boardHeader.y-r.msgs.y)<10,'portrait status rail');
    }
    results.push({width,height,feedWidth:r.msgs.w,feedHeight:r.msgs.h,tools:r.tools.display});
  }
  await p.setViewportSize({width:626,height:890});await setVV(p,null);
  await screenshot(p,'portrait');
  // Repeat 10 portrait-landscape cycles, including one stale visual viewport
  // sample from the prior orientation before Safari provides its new geometry.
  for(let n=0;n<10;n++){
    for(const [width,height,oldWidth,oldHeight] of [[890,626,626,890],[626,890,890,626]]){
      await p.setViewportSize({width,height});await setVV(p,oldHeight,120,1,oldWidth);
      let v=await p.evaluate(rects);
      assert.ok(v.main.h<=height+1&&v.main.y===0,`stale rotation frame ${n} ${width} ${JSON.stringify(v.main)}`);
      await setVV(p,null);v=await p.evaluate(rects);
      assert.ok(Math.abs(v.main.h-height)<2&&v.main.y===0&&v.sendBtn.b<=height+1,'settled rotation bounds');
      assert.equal(await p.locator('body').evaluate(e=>e.classList.contains('rail-portrait')),width===626);
      assert.equal(v.tools.display==='none',width===626);
      assert.ok(await p.locator('#msgs').evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight<80),'lost latest after repeated rotation');
    }
  }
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
  // Repeat the same stress with a focused draft, panning and stale native
  // keyboard dimensions. The header/rail must restore on blur, not stay stuck.
  for(let n=0;n<10;n++){
    for(const [width,height,vh,top,oldWidth,oldH] of [[626,890,530,120,890,250],[890,626,250,90,626,530]]){
      await p.setViewportSize({width,height});await setVV(p,oldH,170,1,oldWidth);
      let v=await p.evaluate(rects);
      assert.ok(v.main.h<=height+1&&v.main.y===0,'stale keyboard frame used');
      await setVV(p,vh,top,1,width);v=await p.evaluate(rects);
      assert.ok(v.sendBtn.b<=vh+top+1&&v.text.y>=top&&v.msgs.h>100,`keyboard repeated rotation ${n} ${JSON.stringify(v)}`);
      assert.equal(await p.locator('#text').evaluate(el=>el===document.activeElement),true);
      assert.match(await p.locator('#text').inputValue(),/草稿保留/);
      assert.equal(v.boardHeader.display,'none');
    }
  }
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
  // Fresh cold start on unfolded landscape in dark mode, followed by the
  // first actual touch swipe. Simulate a phantom same-width visual offset
  // resembling the blank top/bottom reported from the old installed PWA.
  await p.setViewportSize({width:890,height:626});
  await p.emulateMedia({colorScheme:'dark',reducedMotion:'no-preference'});
  await p.reload();
  await p.locator('.msg').first().waitFor();
  await p.waitForFunction(()=>{const e=document.getElementById('msgs');return e.scrollHeight-e.scrollTop-e.clientHeight<80;});
  await setVV(p,450,155,1,890);
  let cold=await p.evaluate(rects);
  assert.ok(cold.main.y===0&&Math.abs(cold.main.h-626)<2&&cold.sendBtn.b<=626,'phantom viewport offset moved shell');
  assert.equal(await p.locator('html').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(11, 21, 37)');
  assert.equal(await p.locator('#tools').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(28, 28, 30)');
  assert.equal(await p.locator('meta[name="theme-color"][media="(prefers-color-scheme: dark)"]').getAttribute('content'),'#0b1525');
  const beforeTouch=await p.locator('#msgs').evaluate(el=>el.scrollTop);
  const cdp=await p.context().newCDPSession(p);
  await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:240,y:220}]});
  for(let y=245;y<=420;y+=25){
    await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:240,y}]});
    await p.waitForTimeout(20);
  }
  await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
  await p.waitForTimeout(500);
  const afterTouch=await p.locator('#msgs').evaluate(el=>el.scrollTop);
  assert.ok(afterTouch<beforeTouch-10,`first swipe did not scroll feed: ${beforeTouch} -> ${afterTouch}`);
  const moved=await p.evaluate(rects);
  assert.ok(moved.main.y===0&&moved.main.h===cold.main.h&&moved.msgs.h>100&&moved.sendBtn.b<=626,'feed vanished after first swipe');
  assert.equal(await p.evaluate(()=>window.scrollY),0);
  await screenshot(p,'dark-landscape-first-swipe');
  await p.setViewportSize({width:626,height:890});
  await setVV(p,650,200,1,626);
  let darkPortrait=await p.evaluate(rects);
  assert.ok(darkPortrait.main.y===0&&darkPortrait.main.h===890&&darkPortrait.msgs.h>=735,'phantom portrait offset moved shell');
  await screenshot(p,'dark-portrait');
  await setVV(p,null);
  await p.emulateMedia({colorScheme:'light',reducedMotion:'reduce'});
  await p.waitForFunction(()=>getComputedStyle(document.documentElement).backgroundColor==='rgb(245, 245, 247)');
  assert.equal(await p.locator('html').evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(245, 245, 247)');
  await p.locator('#logout').click();
  assert.equal(await p.locator('#login').isVisible(),true);
  assert.equal(await p.locator('.msg').count(),0);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({results,keyboardPortrait:'pass',keyboardLandscape:'pass',draftRotation:'pass',repeatedRotationCycles:20,staleViewportFrames:'pass',portraitSideRail:'pass',darkModeBackground:'pass',firstLandscapeTouchSwipe:'pass',phantomOffsetWithoutKeyboard:'pass',hideKeyboard:'pass',tagSend:'pass',fileUpload:'pass',search:'pass',loginLogout:'pass',pageErrors:errors},null,2));
  await browser.close();
}
run().catch(e=>{console.error(e);process.exit(1);});
