// Use the source shell by default, or also exercise Pyodide in a local build.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile, mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {resolve, extname, sep} from 'node:path';
import {tmpdir} from 'node:os';
import {chromium, firefox} from '../prototypes/browser-compute/node_modules/playwright-core/index.mjs';
const builtSite=process.env.DAILYDIGEST_ONBOARDING_SITE;
const root=resolve(builtSite || 'browser'), output=resolve(process.env.DAILYDIGEST_ONBOARDING_REPORT || '.full-review/onboarding-2026-10-28');
await mkdir(output,{recursive:true});
const scratch=await mkdtemp(resolve(process.env.TMPDIR||tmpdir(),'dd-onboarding-'));
const server=createServer(async(req,res)=>{
  try {
    let path=new URL(req.url,'http://localhost').pathname;
    if(path==='/')path='/index.html';
    const file=resolve(root,'.'+path);assert.ok(file.startsWith(root+sep));
    const data=await readFile(!builtSite&&path==='/design-tokens.css'?resolve('templates/_design_tokens.css.j2'):file);
    res.setHeader('Content-Type',({'.html':'text/html','.mjs':'text/javascript','.js':'text/javascript','.css':'text/css','.json':'application/json','.wasm':'application/wasm'})[extname(file)]||'application/octet-stream');res.end(data);
  }catch{res.writeHead(404).end();}
});
await new Promise(done=>server.listen(0,'127.0.0.1',done));
const base=`http://127.0.0.1:${server.address().port}/`;
const report={checks:[],engines:{},physicalDevices:false};

async function checkBuiltFirstUse(browser, topics) {
  const context=await browser.newContext({serviceWorkers:'block',viewport:{width:390,height:844}});
  const requests=[];
  let releaseRuntime;
  const draftEntered=new Promise(resolve=>{releaseRuntime=resolve;});
  await context.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if (url.origin===new URL(base).origin) {
      if (url.pathname.endsWith('/assets/app.zip')) await draftEntered;
      return route.continue();
    }
    requests.push({host:url.host,path:url.pathname,term:url.searchParams.get('term')});
    if (url.host==='eutils.ncbi.nlm.nih.gov' && url.pathname.endsWith('/espell.fcgi'))
      return route.fulfill({contentType:'application/xml',headers:{'Access-Control-Allow-Origin':'*'},body:'<eSpellResult><CorrectedQuery/></eSpellResult>'});
    return route.abort();
  });
  try {
    const page=await context.newPage();
    await page.goto(base+'example.html');
    await page.getByRole('link',{name:'Start with your topics'}).click();
    const draft=page.getByRole('textbox',{name:'What would you like to read about?'});
    await draft.fill(topics.join('\n'));
    await page.getByRole('link',{name:'See an example digest'}).click();
    const dialog=page.getByRole('dialog',{name:'Example digest'});
    await dialog.frameLocator('iframe').getByRole('heading',{name:'A few good papers, chosen for you'}).waitFor();
    releaseRuntime();
    await page.locator('#startup-title').filter({hasText:'Your reading desk is ready'}).waitFor({state:'attached',timeout:120000});
    await dialog.getByRole('button',{name:'Back to my topics'}).click();
    assert.equal(context.pages().length,1);
    assert.equal(await draft.inputValue(),topics.join('\n'));
    await page.waitForFunction(()=>document.activeElement?.id==='startup-topics',null,{timeout:4000});
    await page.getByRole('button',{name:'Continue with these topics'}).click();
    const setup=page.frameLocator('#app');
    await setup.locator('#interest-editor').waitFor();
    if (!topics.length) {
      await page.evaluate(()=>{location.hash='/reading/study';});
      const study=setup.getByRole('heading',{name:'Useful research picks per digest',exact:true});
      await study.waitFor();
      await page.reload();
      await study.waitFor({timeout:120000});
      assert.deepEqual(requests,[]);
      report.checks.push('An empty initial draft opens Setup once and a subsequent reading-study deep link survives reload.');
      return;
    }
    assert.deepEqual(await setup.locator('[data-interest-name]').evaluateAll(nodes=>nodes.map(n=>n.value)),topics);
    report.firstUse={transferredTopics:topics,externalRequestsThroughTransfer:[...requests]};
    assert.deepEqual(requests,[],'The original draft should stay local through entry and transfer');
    const row=setup.locator('.interest-row').first(), field=row.locator('[data-interest-name]');
    if (await field.isHidden()) await row.locator('[data-interest-edit]').click();
    const edited='cobalt sundial';
    const spell=context.waitForEvent('request',{predicate:req=>{
      const url=new URL(req.url());
      return url.hostname==='eutils.ncbi.nlm.nih.gov' && url.pathname.endsWith('/espell.fcgi') && url.searchParams.get('term')===edited;
    },timeout:10000});
    await field.fill(edited);
    const spellingUrl=new URL((await spell).url());
    report.firstUse.unsavedSpellingRequest={endpoint:spellingUrl.origin+spellingUrl.pathname,term:spellingUrl.searchParams.get('term')};
    assert.ok(await field.evaluate(node=>node===node.ownerDocument.activeElement));
    report.checks.push('Built Chromium desk: standalone entry, same-tab sample across worker readiness, two editable topics, zero external draft requests and an intercepted PubMed check on unsaved edit.');
  } finally {
    releaseRuntime();
    await context.close();
  }
}

try {
 for(const [name,engine,executablePath] of [['chromium',chromium,'/usr/bin/google-chrome'],['firefox',firefox,'/usr/bin/firefox']]) {
  let browser;
  try {browser=await engine.launch({executablePath,headless:true,timeout:10000,args:name==='chromium'?['--no-sandbox']:[],env:{...process.env,TMPDIR:scratch}});}
  catch(error){report.engines[name]={unverified:error.message};continue;}
  try {
   const context=await browser.newContext();
   await context.route('**/*',route=>route.request().url().startsWith(base)?route.continue():route.abort());
   // Keep runtime intentionally idle while exercising real shell controls.
   await context.addInitScript(()=>{
     window.__workerPosts=[];
     window.Worker=class extends EventTarget {
       constructor(){super();window.__onboardingWorker=this;}
       postMessage(message){window.__workerPosts.push(message.type);}
       terminate(){}
     };
   });
   const page=await context.newPage();
   for(const width of [1280,390]) {
    await page.setViewportSize({width,height:900});
    for(const file of ['example.html','companion.html']) {
     await page.goto(base+file);
     assert.equal(await page.locator('script').count(),0);
     assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
     await page.screenshot({path:`${output}/${name}-${width}-${file}.png`,fullPage:true});
    }
    await page.goto(base);
    const unsupported=await page.evaluate(()=>!WebAssembly.Suspending||!WebAssembly.promising||!navigator.locks);
    if(unsupported){await page.getByText(/Local brewing is unavailable/).first().waitFor();report.checks.push(`${name}: honest unsupported-browser fallback`);continue;}
    // Default CPU preparation may reload once. Wait for this origin’s setup
    // command, which is initialized only after that preparation finishes.
    await page.waitForFunction(()=>document.querySelector('.companion-command').textContent.includes(location.origin));
    const draft=page.getByRole('textbox',{name:'What would you like to read about?'});
    await draft.fill('Quantum materials\nSoft matter physics');
    const example=page.getByRole('link',{name:/See an example digest/});
    await example.click();
    const dialog=page.getByRole('dialog',{name:'Example digest'});
    await dialog.waitFor({timeout:4000});
    const sample=dialog.frameLocator('iframe');
    await sample.getByRole('heading',{name:'A few good papers, chosen for you'}).waitFor();
    await sample.getByRole('link',{name:'Start with your topics'}).waitFor({state:'hidden'});
    assert.ok(await sample.locator('html').evaluate(node=>node.scrollWidth<=node.clientWidth));
    await page.screenshot({path:`${output}/${name}-${width}-example-preview.png`});
    assert.equal(context.pages().length,1);
    // Let the runtime finish while the reader is looking at the example.
    await page.waitForFunction(()=>Boolean(window.__onboardingWorker));
    await page.evaluate(()=>window.__onboardingWorker.dispatchEvent(new MessageEvent('message',{data:{type:'ready'}})));
    await dialog.getByRole('button',{name:'Back to my topics'}).click();
    assert.equal(await draft.inputValue(),'Quantum materials\nSoft matter physics');
    await page.waitForFunction(()=>document.activeElement?.id==='startup-topics',null,{timeout:4000});
    await example.click();await page.keyboard.press('Escape');
    assert.equal(await dialog.isVisible(),false);
    report.checks.push(`${name} ${width}px: example stays in the same tab across readiness; Back and Escape recover topic entry`);
    await page.goto(base+'example.html');
    await page.getByRole('link',{name:'Start with your topics'}).click();
    await draft.waitFor();
    assert.equal(context.pages().length,1);
    await page.locator('#open-more').click();await page.locator('#open-data-settings').click();
    await page.locator('#companion-menu > summary').click();
    assert.doesNotMatch(await page.locator('.companion-command').innerText(),/--schedule/);
    const messagesBefore=await page.evaluate(()=>window.__workerPosts.length);
    await page.locator('#companion-schedule-command').check();
    assert.match(await page.locator('.companion-command').innerText(),/--state-dir .\/data\/companion-state --schedule/);
    await page.locator('#companion-schedule-command').uncheck();
    assert.doesNotMatch(await page.locator('.companion-command').innerText(),/--schedule/);
    assert.equal(await page.evaluate(()=>window.__workerPosts.length),messagesBefore,'Preparing a command must not start work or send state');
    assert.ok(await page.locator('#data-settings').evaluate(el=>el.scrollWidth<=el.clientWidth));
    await page.screenshot({path:`${output}/${name}-${width}-companion-panel.png`,fullPage:true});
    await page.keyboard.press('Escape');assert.equal(await page.locator('#data-settings').isVisible(),false);
    report.checks.push(`${name} ${width}px: static guides, optional scheduling command, dialog Escape, no horizontal overflow`);
   }
   if (builtSite && name==='chromium') {
     await checkBuiltFirstUse(browser,['quantum materials','soft matter physics']);
     await checkBuiltFirstUse(browser,[]);
   }
   report.engines[name]={success:true};
  }finally{await browser.close();}
 }
 assert.ok(report.engines.chromium?.success);
}finally{await writeFile(output+'/report.json',JSON.stringify(report,null,2)+'\n');server.close();}
console.log(JSON.stringify(report,null,2));
