import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdir,mkdtemp,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
const out=resolve(process.env.FESPAY_REGISTER_OUTPUT??'outputs/m05-browser');await mkdir(out,{recursive:true});
const profile=await mkdtemp(resolve(out,'profile-'));
const chrome=spawn(process.env.FESPAY_CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe',['--headless=new','--remote-debugging-port=0',`--user-data-dir=${profile}`,'--no-first-run','--no-default-browser-check','--disable-background-networking','about:blank'],{windowsHide:true,stdio:'ignore'});
let launchError;chrome.on('error',e=>{launchError=e;});
const delay=ms=>new Promise(r=>setTimeout(r,ms)),connections=[],evidence=[];let port,admin;
async function connect(target){
  const ws=new WebSocket(target.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.addEventListener('open',r,{once:true});ws.addEventListener('error',j,{once:true});});
  let seq=0;const pending=new Map(),errors=[],api=[];
  ws.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails);if(m.method==='Runtime.consoleAPICalled'&&m.params.type==='error')errors.push(m.params.args);if(m.method==='Network.requestWillBeSent'&&new URL(m.params.request.url).pathname.startsWith('/v1/'))api.push(m.params.request.url);if(m.method==='Page.javascriptDialogOpening')void send('Page.handleJavaScriptDialog',{accept:true});const p=pending.get(m.id);if(!p)return;pending.delete(m.id);clearTimeout(p.timer);m.error?p.reject(new Error(`CDP ${p.method}: ${JSON.stringify(m.error)}`)):p.resolve(m.result);});
  const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq,timer=setTimeout(()=>{pending.delete(id);reject(new Error(`CDP timeout ${method}`));},10000);pending.set(id,{resolve,reject,timer,method});ws.send(JSON.stringify({id,method,params}));});
  const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true,userGesture:true});if(r.exceptionDetails)throw new Error(JSON.stringify(r.exceptionDetails));return r.result.value;};
  const wait=async(expression,label,ms=12000)=>{const start=Date.now();while(Date.now()-start<ms){if(await evaluate(expression))return;await delay(60);}throw new Error(`Timeout ${label}: ${await evaluate('document.body.innerText')}`);};
  const button=label=>`Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===${JSON.stringify(label)})`;
  const activate=async()=>{await send('Page.bringToFront');await wait('!document.hidden','tab foreground');};
  const click=async label=>{await activate();await wait(`${button(label)}&&!${button(label)}.disabled`,`button available: ${label}`);await evaluate(`(()=>{const b=${button(label)};if(!b||b.disabled)throw new Error('Missing or disabled: '+${JSON.stringify(label)});b.click();})()`);await delay(80);};
  const fill=async(selector,value)=>{await activate();await wait(`document.querySelector(${JSON.stringify(selector)})&&!document.querySelector(${JSON.stringify(selector)}).disabled`,`input available: ${selector}`);await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}));})()`);await delay(60);};
  const select=async(selector,value)=>{await activate();await wait(`!!document.querySelector(${JSON.stringify(selector)})`,`select exists: ${selector}`);await evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}));})()`);await delay(100);};
  const live=()=>evaluate(`(()=>{let e=document.querySelector('.mg-register'),f=e[Object.keys(e).find(k=>k.startsWith('__reactFiber$'))];while(f){if(f.memoizedProps?.controller&&f.memoizedProps?.workspace){window.qa={c:f.memoizedProps.controller,server:f.memoizedProps.workspace.server,workspace:f.memoizedProps.workspace};return true;}f=f.return;}throw new Error('M05 controller not mounted');})()`);
  const screen=async name=>{await send('Page.bringToFront');const r=await send('Page.captureScreenshot',{format:'png',captureBeyondViewport:true});await writeFile(resolve(out,name),Buffer.from(r.data,'base64'));};
  const width=async()=>{const sizes=await evaluate('({viewport:innerWidth,document:document.documentElement.scrollWidth})');assert.ok(sizes.document<=sizes.viewport,JSON.stringify(sizes));return sizes;};
  const offline=async value=>{await send('Network.emulateNetworkConditions',{offline:value,latency:0,downloadThroughput:-1,uploadThroughput:-1});await wait(`navigator.onLine===${!value}`,'native network');};
  const close=async(preserveStorage=false)=>{assert.deepEqual(errors,[]);assert.deepEqual(api,[]);if(!preserveStorage)await evaluate(`Object.keys(localStorage).filter(k=>k.startsWith('fespay:m05:')||k.startsWith('fespay:m04:')).forEach(k=>localStorage.removeItem(k))`);await admin.send('Target.closeTarget',{targetId:target.id});ws.close();};
  await send('Runtime.enable');await send('Page.enable');await send('Network.enable');
  const p={send,evaluate,wait,button,click,fill,select,live,screen,width,offline,close,ws,errors,api,activate};connections.push(p);return p;
}
async function page(actor='owner'){const target=await(await fetch(`http://127.0.0.1:${port}/json/new?about:blank`,{method:'PUT'})).json();const p=await connect(target);await p.send('Emulation.setDeviceMetricsOverride',{width:320,height:1000,deviceScaleFactor:1,mobile:false});await p.send('Page.navigate',{url:'http://127.0.0.1:5182/management-demo.html'});await p.wait('!!document.querySelector("#management-shop")&&!document.querySelector("#management-shop").disabled','management');if(actor!=='owner'){await p.select('#management-profile',actor);await p.wait('!!document.querySelector("#management-shop")&&!document.querySelector("#management-shop").disabled','actor context');}await p.select('#management-shop','00000002-0000-4000-8000-000000000001');await p.wait(`!!${p.button('スマホレジ')}&&!${p.button('スマホレジ')}.disabled`,'M05 nav');await p.click('スマホレジ');await p.live();await p.wait('qa.c.getSnapshot().validated&&!qa.c.getSnapshot().busy','current access');return p;}
async function prepare(p,amount='1000'){await p.click('DEMO店舗の緊急停止を解除');await p.wait('qa.c.getSnapshot().validated&&!qa.c.getSnapshot().busy','stop released');await p.evaluate(`document.querySelector('.mg-register-qa').open=true`);await p.click('来場者fixtureからB tokenを受け取る');await p.fill('#register-amount',amount);await p.click('B支払tokenを照合');await p.wait('!!qa.c.getSnapshot().preview','payer preview');await p.evaluate(`document.querySelector('#register-reviewed').focus()`);await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',text:' '});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space'});await p.wait('qa.c.getSnapshot().reviewed','keyboard review');}
async function create(p){await p.click('本人へ支払要求を送る');await p.wait('!!qa.c.getSnapshot().record&&!qa.c.getSnapshot().busy','submitted');}
const teamCase = process.env.FESPAY_REGISTER_TEAM_CASE;
// Instrument the next cashier's fixture adapter and keep all request data inside this tab.
async function observedCashier(delayCreate = false, holdCreateLookup = false) {
  const p = await page();
  await p.evaluate(`(async()=>{
    const {registerFailure}=await import('/src/features/management/register/fixture.ts');
    const merchant=qa.server.merchant;
    const run=window.qaPosts={creates:0,cancels:0,lookups:0};
    qa.server.merchant=(...args)=>{
      const adapter=merchant(...args);
      const create=adapter.createPaymentRequest, cancel=adapter.cancelPaymentRequest;
      const lookup=adapter.getMyTransactionResultByKey;
      adapter.createPaymentRequest=async(...params)=>{
        run.creates++;
        if(run.creates===1){
          run.original=JSON.stringify(params);
          run.key=params[2];
          run.start=performance.now();
          if(${delayCreate})return new Promise((_,reject)=>{
            run.deliver=()=>{
              run.received=performance.now();
              reject(registerFailure(429,'RATE_LIMITED','late','30'));
            };
          });
        }else run.identical=run.original===JSON.stringify(params);
        return create(...params);
      };
      adapter.cancelPaymentRequest=async(...params)=>{
        run.cancels++;
        run.cancelKey=params[3];
        run.cancelStart=performance.now();
        return cancel(...params);
      };
      adapter.getMyTransactionResultByKey=async(...params)=>{
        run.lookups++;
        run.lookupKey=params[2];
        if(${holdCreateLookup} && params[1]==='createPaymentRequest' && !run.createLookupHeld){
          run.createLookupHeld=true;
          const response=lookup(...params);
          return new Promise((resolve,reject)=>{
            run.releaseCreateLookup=()=>response.then(resolve,reject);
          });
        }
        return lookup(...params);
      };
      return adapter;
    };
  })()`);
  await p.select('#management-profile','cashier');
  await p.wait("document.querySelector('#management-shop') && !document.querySelector('#management-shop').disabled",'cashier');
  await p.select('#management-shop','00000002-0000-4000-8000-000000000001');
  await p.click('スマホレジ');
  await p.live();
  await p.wait('qa.c.getSnapshot().validated&&!qa.c.getSnapshot().busy','cashier ready');
  return p;
}

async function teamR6R7() {
  const next = '終端を再確認して次の会計へ';
  if (!teamCase || teamCase === 'R6') {
    for (const status of ['DECLINED','EXPIRED','CANCELLED']) {
      const p=await observedCashier();
      await prepare(p);
      await create(p);
      const original=await p.evaluate('qa.c.getSnapshot().record');
      const request=await p.evaluate('qa.c.getSnapshot().request');
      await p.select('#register-scenario','rate-limited');
      await p.wait('qa.c.getSnapshot().validated&&!qa.c.getSnapshot().busy&&qa.c.canCancel()',
        'canonical request rechecked after scenario change');
      await p.fill('#register-reason',`R6 ${status}`);
      await p.wait(`!${p.button('未成立会計を取り消す')}.disabled`,
        'cancellation enabled after reason entry');
      const started=Date.now();
      await p.click('未成立会計を取り消す');
      await p.wait('qa.c.getSnapshot().retryAt!==undefined&&!qa.c.getSnapshot().busy','cancellation 429');
      const cancellation=await p.evaluate('qa.c.getSnapshot().record');
      assert.equal(cancellation.operation,'cancelPaymentRequest');
      assert.notEqual(cancellation.key,original.key);
      if(status==='DECLINED')await p.click('別主体の来場者fixtureが拒否');
      if(status==='EXPIRED')await p.evaluate('qa.server.advance(180001)');
      if(status==='CANCELLED')await p.evaluate('qa.server.setStop(qa.c.scope.shopId,true)');
      await p.wait(`qa.c.getSnapshot().request?.status==='${status}'&&!qa.c.getSnapshot().busy&&!qa.c.getSnapshot().retryAt`,
        `${status} after cancellation wait`,40000);
      const waitedMs=Date.now()-started;
      assert.ok(waitedMs>=30000,`waited ${waitedMs}ms`);
      assert.ok(await p.evaluate(`qa.c.getSnapshot().commandStatus==='UNKNOWN'&&
        qa.c.getSnapshot().record.key===${JSON.stringify(cancellation.key)}&&
        !qa.c.getSnapshot().retryAllowed&&
        !${p.button('保持した同じ本文・キーで再送')}&&
        !${next ? `${p.button(next)}.disabled` : 'true'}&&
        qa.server.inspect().transactions.length===0&&qa.server.inspect().writes===1&&
        qaPosts.creates===1&&qaPosts.cancels===1`));
      await p.click(next);
      await p.wait("!qa.c.getSnapshot().record&&!qa.c.getSnapshot().busy&&qa.c.getSnapshot().phase==='input'",
        'next accounting after non-success');
      const receipt=await p.evaluate(`JSON.parse(localStorage.getItem('fespay:m05:v1:'+${JSON.stringify(cancellation.actorId)}+
        ':record:'+${JSON.stringify(cancellation.id)}))`);
      assert.equal(receipt.cancelResult,'UNKNOWN');
      assert.equal(receipt.terminalConfirmed,true);
      assert.equal(receipt.createKey,original.key);
      assert.equal(receipt.createRequestId,request.payment_request_id);
      assert.equal(await p.evaluate('qaPosts.creates===1&&qaPosts.cancels===1'),true);
      evidence.push({case:`team-R6-${status.toLowerCase()}-after-cancel-429`,waitedMs,
        cancelResult:'UNKNOWN',createKeyRetained:receipt.createKey===original.key,
        requestIdRetained:receipt.createRequestId===request.payment_request_id,
        transactions:0,creates:1,cancels:1,automaticPosts:0,nextAccounting:true});
      await p.close();
    }
  }
  if (!teamCase || teamCase === 'R7') {
    const origin=await observedCashier();
    const observer=await observedCashier(false,true);
    await observer.evaluate(`(() => {
      const revalidate=qa.workspace.revalidate;
      qa.workspace.revalidate=async()=>{};
      window.qaRestoreNotifications=()=>{qa.workspace.revalidate=revalidate;};
    })()`);
    await origin.click('スマホレジ');
    await origin.wait('!!document.querySelector(".mg-register")','origin register remains active');
    await prepare(origin);
    await create(origin);
    const created=await origin.evaluate('qa.c.getSnapshot().record');
    const request=await origin.evaluate('qa.c.getSnapshot().request');
    await observer.activate();
    await observer.evaluate('qaRestoreNotifications()');
    await observer.evaluate('void qa.workspace.revalidate()');
    await observer.wait('qaPosts.createLookupHeld&&qa.c.getSnapshot().busy','observer original-key GET held');
    const observed=await observer.evaluate('qa.c.getSnapshot().record');
    assert.equal(observed.key,created.key);
    assert.equal(observed.requestId,request.payment_request_id);
    await observer.evaluate(`(() => {
      const revalidate=qa.workspace.revalidate;
      qa.workspace.revalidate=async()=>{};
      window.qaRestoreNotifications=()=>{qa.workspace.revalidate=revalidate;};
    })()`);
    await origin.click('元要求と正本を照会');
    await origin.wait(`qa.c.getSnapshot().commandStatus==='SUCCEEDED'&&!qa.c.getSnapshot().busy`,
      'origin verifies create key and request ID');
    await origin.fill('#register-reason','R7 cross-tab finish');
    await origin.click('未成立会計を取り消す');
    await origin.wait(`qa.c.getSnapshot().request?.status==='CANCELLED'&&!qa.c.getSnapshot().busy`,
      'origin cancellation canonical');
    await origin.click(next);
    await origin.wait("!qa.c.getSnapshot().record&&!qa.c.getSnapshot().busy&&qa.c.getSnapshot().phase==='input'",
      'origin finishes accounting');
    const receipt=await origin.evaluate(`JSON.parse(localStorage.getItem('fespay:m05:v1:'+${JSON.stringify(created.actorId)}+
      ':record:'+${JSON.stringify(created.id)}))`);
    assert.equal(receipt.createKey,created.key);
    assert.equal(receipt.createRequestId,request.payment_request_id);
    assert.equal(receipt.terminalConfirmed,true);
    await observer.activate();
    await observer.evaluate('qa.c.refresh(false)');
    await observer.evaluate('qaPosts.releaseCreateLookup()');
    await observer.wait("!qa.c.getSnapshot().record&&!qa.c.getSnapshot().busy&&!qa.workspace.getSnapshot().locked",
      'observer recovers from terminal receipt');
    assert.equal(await observer.evaluate('qaPosts.creates+qaPosts.cancels'),0);
    assert.equal(await observer.evaluate('qaPosts.lookupKey'),created.key);
    assert.equal(await observer.evaluate(`document.querySelector('#register-amount')?.disabled`),false);
    assert.equal(await observer.evaluate(`document.querySelector('#management-profile')?.disabled`),false);
    await observer.select('#management-profile','owner');
    await observer.wait(`document.querySelector('#management-profile').value==='owner'`,
      'cashier switch after terminal');
    assert.equal(await origin.evaluate('qaPosts.creates===1&&qaPosts.cancels===1'),true);
    assert.equal(await origin.evaluate('qa.server.inspect().transactions.length'),0);
    evidence.push({case:'team-R7-two-tabs-held-create-GET-terminal-receipt',
      heldOriginalKeyGET:true,createKeyAndRequestMatched:true,missedIntermediateUpdates:true,
      observerReloaded:false,observerPosts:0,observerUnlocked:true,amountInputEnabled:true,
      cashierSwitchAvailable:true,terminalConfirmed:true});
    await observer.close(true);
    await origin.close(true);
  }
}

async function teamRateLimits() {
  const retry = '保持した同じ本文・キーで再送';
  const next = '終端を再確認して次の会計へ';
  if (!teamCase || teamCase === 'R4') {
    const observer = await observedCashier();
    const origin = await observedCashier();
    await prepare(origin);
    await create(origin);
    await origin.select('#register-scenario','rate-limited');
    await origin.wait('qa.c.canCancel()&&!qa.c.getSnapshot().busy','cancel ready');
    await origin.fill('#register-reason','R4 fixture');
    await origin.click('未成立会計を取り消す');
    await origin.wait('!!qa.c.getSnapshot().retryAt&&!qa.c.getSnapshot().busy','cancel 429');
    await origin.evaluate('window.cancelRecord=qa.c.getSnapshot().record');
    await observer.wait("qa.c.getSnapshot().record?.operation==='cancelPaymentRequest'",'observer has cancel');
    assert.ok(await origin.evaluate('cancelRecord.key===qaPosts.cancelKey&&cancelRecord.key!==qaPosts.key'));
    await origin.click('別主体の来場者fixtureが承認');
    assert.ok(await origin.evaluate('qa.server.inspect().transactions.length===1&&performance.now()<qa.c.getSnapshot().retryAt'));
    await origin.wait("qa.c.getSnapshot().phase==='succeeded'&&!qa.c.getSnapshot().busy",'verified payment',36000);
    const waitedMs = await origin.evaluate('performance.now()-qaPosts.cancelStart');
    assert.ok(waitedMs>=30000);
    assert.ok(await origin.evaluate(`qa.c.getSnapshot().commandStatus==='UNKNOWN'&&qaPosts.lookupKey===cancelRecord.key&&
      qa.c.getSnapshot().transaction.transaction_id===qa.c.getSnapshot().request.transaction_id&&
      !qa.c.getSnapshot().retryAllowed&&!${origin.button(retry)}&&!${origin.button(next)}.disabled`));
    await origin.click(next);
    await origin.wait("qa.c.getSnapshot().phase==='input'&&!qa.workspace.getSnapshot().locked",'next accounting');
    await observer.wait("!qa.workspace.getSnapshot().locked&&!document.querySelector('#management-profile').disabled",'cancel receipt releases peer');
    assert.ok(await origin.evaluate(`(()=>{
      const r=JSON.parse(localStorage.getItem('fespay:m05:v1:'+cancelRecord.actorId+':record:'+cancelRecord.id));
      return r.finishedAt>0 && r.cancelResult==='UNKNOWN' && Object.keys(cancelRecord).every(k=>r[k]===cancelRecord[k]);
    })()`));
    assert.ok(await origin.evaluate('qaPosts.creates===1&&qaPosts.cancels===1&&qa.server.inspect().transactions.length===1'));
    assert.ok(await observer.evaluate('qaPosts.creates===0&&qaPosts.cancels===0&&!qa.c.getSnapshot().transaction'));
    assert.ok(await observer.evaluate("qa.c.getSnapshot().phase==='input' && qa.c.getSnapshot().commandStatus===undefined"));
    evidence.push({case:'team-R4-paid-after-cancel-429',waitedMs,cancelResult:'UNKNOWN',retainedReceipt:true,
      retryHidden:true,creates:1,cancels:1,transactions:1,observerUnlocked:true,observerPosts:0,observerCommandCleared:true});
    await observer.close(true);
    await origin.close();
  }
  if (!teamCase || teamCase === 'R5') {
    const p = await observedCashier(true);
    await prepare(p);
    await p.click('本人へ支払要求を送る');
    await p.wait("qaPosts.creates===1&&!qa.c.getSnapshot().busy&&qa.c.getSnapshot().phase==='checking'",'initial POST timeout',15000);
    await p.evaluate('qaPosts.deliver()');
    await p.wait('!!qa.c.getSnapshot().retryAt','late 429 wait');
    const timeoutMs = await p.evaluate('qaPosts.received-qaPosts.start');
    assert.ok(timeoutMs>=10000);
    assert.ok(await p.evaluate(`!${p.button(retry)}&&qaPosts.creates===1`));
    await p.wait("!qa.c.getSnapshot().retryAt&&qa.c.getSnapshot().commandStatus==='UNKNOWN'&&!qa.c.getSnapshot().busy",'after late 429',37000);
    const waitedMs = await p.evaluate('performance.now()-qaPosts.received');
    assert.ok(waitedMs>=30000);
    assert.ok(await p.evaluate(`qaPosts.creates===1&&qaPosts.lookupKey===qaPosts.key&&qa.c.getSnapshot().validated&&
      qa.c.getSnapshot().retryAllowed&&!${p.button(retry)}.disabled`));
    const reads = await p.evaluate('qaPosts.lookups');
    await p.click(retry);
    await p.wait("qa.c.getSnapshot().phase==='awaiting'&&!qa.c.getSnapshot().busy",'manual original retry');
    assert.ok(await p.evaluate(`qaPosts.creates===2&&qaPosts.identical&&qaPosts.lookups>${reads}&&
      qaPosts.lookupKey===qaPosts.key&&qa.c.getSnapshot().record.key===qaPosts.key&&qa.server.inspect().writes===1`));
    evidence.push({case:'team-R5-late-initial-429',timeoutMs,waitedMs,postsBeforeClick:1,postsAfterClick:2,
      sameKeyAndBody:true,recheckedOriginal:true,noAutomaticPost:true});
    await p.close();
  }
}

// The M02 selector is also the recovery control for an unavailable settings source.
async function restoreSettings(p, register) {
  const selector = '#management-settings-scenario';
  const locked = ['#management-profile', '#management-event', '#management-shop',
    '#management-scenario', '#management-shop-scenario'];
  if (register) locked.push('#register-id');
  const scope = () => p.evaluate(`${JSON.stringify(locked)}.map(id=>{
    const el=document.querySelector(id);return [el.value,el.disabled];
  })`);
  await p.wait(`${JSON.stringify(locked)}.every(id=>document.querySelector(id)?.disabled)`, 'locked selectors mounted');
  const before = await scope();
  assert.ok(before.every(([,disabled])=>disabled));
  assert.ok(await p.evaluate(`(()=>{
    const el=document.querySelector('${selector}');
    return !el.disabled && el.value==='load-error' &&
      [...el.options].filter(o=>!o.disabled && o.value!==el.value).map(o=>o.value).join()==='success';
  })()`));
  // Exercise the handler even for a change dispatched against a disabled option.
  await p.select(selector, 'slow');
  assert.equal(await p.evaluate(`document.querySelector('${selector}').value`), 'load-error');
  await p.select(selector, 'success');
  await p.wait(`document.querySelector('${selector}').disabled && document.querySelector('${selector}').value==='success'`, 'M02 recovery only');
  await p.select(selector, 'load-error');
  assert.equal(await p.evaluate(`document.querySelector('${selector}').value`), 'success');
  assert.deepEqual(await scope(), before);
}

async function settingsIntegration() {
  for (const dual of [false, true]) {
    const owner = await page();
    const cashier = dual ? await page('cashier') : undefined;
    await owner.send('Page.bringToFront');
    await owner.click('受付');
    await owner.wait("!!document.querySelector('#charge-token')", 'M04 mounted');
    // Count calls on the mounted adapter, including attempts that never commit.
    await owner.evaluate(`(()=>{
      const panel=document.querySelector('.mg-reception');
      let f=panel[Object.keys(panel).find(k=>k.startsWith('__reactFiber$'))];
      while(f && !f.memoizedProps?.actor?.fixture) f=f.return;
      const adapter=f.memoizedProps.actor.fixture.adapter;
      window.chargePosts=[];
      for (const method of ['prepareCharge','completeCharge','cancelUnreceivedCharge']) {
        const send=adapter[method];
        adapter[method]=(...args)=>{chargePosts.push(method); return send(...args);};
      }
    })()`);
    await owner.select('#management-settings-scenario', 'load-error');
    await owner.evaluate("document.querySelector('.mg-reception details').open=true");
    await owner.click('DEMO用受付tokenを生成');
    await owner.click('受付QRを照合');
    await owner.wait(`!!${owner.button('チャージを準備')} && !${owner.button('チャージを準備')}.matches(':disabled')`, 'verified QR');
    await owner.click('チャージを準備');
    await owner.wait("document.body.innerText.includes('処理中です')", 'M04 waiting on M02');
    const charge = () => owner.evaluate(`JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k=>k.startsWith('fespay:m04:v1:')))).records[0]`);
    const pending = await charge();
    assert.ok(pending.key && pending.phase==='pending');
    let payment;
    if (cashier) {
      await cashier.send('Page.bringToFront');
      await prepare(cashier);
      await create(cashier);
      payment = await cashier.evaluate('qa.c.getSnapshot().record');
      assert.ok(payment.key && payment.requestId);
      await owner.send('Page.bringToFront');
      await owner.wait('qa.workspace.getSnapshot().locked', 'foreign M05 locked');
      assert.deepEqual(await charge(), pending);
    }
    assert.ok(await owner.evaluate(`!!document.querySelector('.mg-reception') && !document.querySelector('.mg-register') &&
      ${owner.button('スマホレジ')}.disabled && !document.body.innerText.includes('権限外のM05復帰記録')`));
    await restoreSettings(owner, false);
    await owner.wait("!!document.querySelector('#charge-reviewed')", 'same preparation after M02 recovery');
    const prepared = await charge();
    assert.ok(prepared.chargeId && prepared.key===pending.key && prepared.id===pending.id);
    await owner.evaluate("document.querySelector('#charge-reviewed').click()");
    await owner.click('現金を受領したことを確認');
    await owner.offline(true); await owner.offline(false);
    await owner.wait(`!!${owner.button('準備IDで正本を取得')} && !${owner.button('準備IDで正本を取得')}.disabled`, 'same preparation GET');
    await owner.click('準備IDで正本を取得');
    assert.deepEqual(await charge(), prepared);
    assert.ok(await owner.evaluate("document.body.innerText.includes('受領確認済み') && document.querySelector('#management-settings-scenario').disabled"));
    assert.deepEqual(await owner.evaluate('chargePosts'), ['prepareCharge']);
    if (cashier) {
      assert.deepEqual(await cashier.evaluate('qa.c.getSnapshot().record'), payment);
      assert.ok(await cashier.evaluate("qa.server.inspect().transactions.length===0 && qa.server.inspect().writes===1"));
      await owner.evaluate("document.querySelector('#charge-reviewed').click()");
      await owner.click('同額のチャージを確定');
      await owner.wait("document.body.innerText.includes('権限外のM05復帰記録')", 'M05 still locked after M04');
      await cashier.send('Page.bringToFront');
      assert.deepEqual(await owner.evaluate('chargePosts'), ['prepareCharge','completeCharge']);
      await cashier.evaluate(`(()=>{
        const r=qa.c.getSnapshot().record, key='fespay:m05:v1:'+r.actorId+':record:'+r.id;
        window.dispatchEvent(new StorageEvent('storage',{key,oldValue:localStorage.getItem(key),newValue:null}));
      })()`);
      await cashier.wait('qa.c.getSnapshot().validated && !qa.c.getSnapshot().busy', 'reread after delayed notification');
      assert.deepEqual(await cashier.evaluate('qa.c.getSnapshot().record'), payment);
      assert.ok(await cashier.evaluate('qa.workspace.getSnapshot().locked && qa.server.inspect().writes===1'));
      await cashier.close(true);
    }
    evidence.push({case:dual?'integration-M04-M05-M02':'integration-M04-M02',samePrepareKey:true,
      sameChargeIdAfterReconnect:true,receivedCashRetained:true,scopeLocked:true,preparePosts:1,completePosts:dual?1:0,
      ...(dual && {foreignPaymentRetained:true,delayedNotificationSafe:true})});
    await owner.close();
  }

  // Seed a real fixture request before the outage. Deliver only its journal afterwards,
  // so recovery can read the same page-local server without copying a token to storage.
  const p = await observedCashier();
  await prepare(p);
  await p.evaluate(`(async()=>{
    const s=qa.c.scope, state=qa.c.getSnapshot(), key=crypto.randomUUID();
    const a=qa.server.merchant(s,()=>({authenticated:true,online:true,currentRevision:true}));
    const payment=await a.createPaymentRequest(s.eventId,{mode:'B',basis:'AMOUNT',amount:state.amount,
      shop_id:s.shopId,register_id:s.registerId,payer_token:state.token},key);
    window.qaOriginal={...s,id:crypto.randomUUID(),key,operation:'createPaymentRequest',requestId:payment.payment_request_id};
  })()`);
  await p.select('#management-settings-scenario','load-error');
  await p.evaluate(`(async()=>{
    const {createRegisterRecovery,browserRegisterLease}=await import('/src/features/management/register/recovery.ts');
    const storage={getItem:k=>localStorage.getItem(k),setItem:(k,v)=>localStorage.setItem(k,v),keys:()=>Object.keys(localStorage)};
    const recovery=createRegisterRecovery(qaOriginal.actorId,storage);
    await browserRegisterLease(qaOriginal).run(async()=>recovery.put(qaOriginal));
    await qa.workspace.revalidate();
  })()`);
  await p.wait("qa.c.getSnapshot().locked && !qa.c.getSnapshot().validated && qa.c.getSnapshot().error==='DEPENDENCY_UNAVAILABLE'", 'M05 blocked by M02');
  await restoreSettings(p, true);
  await p.click('元要求と正本を照会');
  await p.wait("qa.c.getSnapshot().validated && qa.c.getSnapshot().phase==='awaiting' && !qa.c.getSnapshot().busy", 'M05 canonical recovery');
  assert.ok(await p.evaluate(`(()=>{
    const s=qa.c.getSnapshot(), r=qaOriginal, journal=JSON.parse(localStorage.getItem('fespay:m05:v1:'+r.actorId+':record:'+r.id));
    return Object.keys(r).every(k=>s.record[k]===r[k] && journal[k]===r[k]) && s.request.payment_request_id===r.requestId &&
      s.locked && s.commandStatus==='SUCCEEDED' && qaPosts.creates===1 && qaPosts.cancels===0 &&
      qa.server.inspect().writes===1 && qa.server.inspect().transactions.length===0;
  })()`));
  evidence.push({case:'integration-M05-M02',delayedJournal:true,sameKeyAndRequest:true,scopeLocked:true,createPosts:1,cancelPosts:0,writes:1,transactions:0});
  await p.close();
}

async function teamReview() {
  for (const crossEvent of [false, true]) {
    if (teamCase && teamCase !== 'R1') continue;
    const owner = await page(), cashier = await page('cashier');
    await owner.send('Page.bringToFront');
    await owner.click('受付');
    await owner.wait(`!!document.querySelector('#charge-token')`, 'M04 mounted');
    await owner.evaluate(`document.querySelector('.mg-reception details').open=true`);
    await owner.click('DEMO用受付tokenを生成'); await owner.click('受付QRを照合');
    await owner.wait(`!!${owner.button('チャージを準備')} && !${owner.button('チャージを準備')}.matches(':disabled')`,'verified QR');
    await owner.click('チャージを準備');
    await owner.evaluate(`document.querySelector('#charge-reviewed').click()`); await owner.click('現金を受領したことを確認');
    const journal = () => owner.evaluate(`JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k=>k.startsWith('fespay:m04:v1:')))).records`);
    const [charge] = await journal();
    await cashier.send('Page.bringToFront');
    if (crossEvent) {
      // The second fixture event has no open register. Inject only its recovery metadata.
      await cashier.evaluate(`(() => {
        const r={...qa.c.scope,eventId:'00000001-0000-4000-8000-000000000002',shopId:'00000002-0000-4000-8000-000000000004',operation:'createPaymentRequest',id:crypto.randomUUID(),key:crypto.randomUUID()};
        localStorage.setItem('fespay:m05:v1:'+r.actorId+':record:'+r.id,JSON.stringify(r));
      })()`);
    } else { await prepare(cashier); await create(cashier); }
    await owner.send('Page.bringToFront');
    await owner.wait('qa.workspace.getSnapshot().locked && !qa.c.getSnapshot().busy', 'foreign journal arrived');
    assert.ok(await owner.evaluate(`!!document.querySelector('.mg-reception') && !document.querySelector('.mg-register')`), 'M04 remains visible after foreign M05');
    assert.equal(await owner.evaluate(`document.querySelector('#management-event').value`),charge.eventId);
    assert.ok(await owner.evaluate(`['#management-profile','#management-event','#management-shop'].every(s=>document.querySelector(s).disabled)`));
    assert.ok(await owner.evaluate(`!document.querySelector('#management-charge-scenario').disabled`));
    await owner.offline(true); await owner.offline(false);
    await owner.wait(`!!${owner.button('準備IDで正本を取得')} && !${owner.button('準備IDで正本を取得')}.disabled`, 'cash recovery GET');
    await owner.click('準備IDで正本を取得'); assert.deepEqual(await journal(),[charge]);
    assert.ok(await owner.evaluate(`document.body.innerText.includes('受領確認済み')`));
    await owner.evaluate(`document.querySelector('#charge-reviewed').click()`); await owner.click('同額のチャージを確定');
    await owner.wait(`document.body.innerText.includes('権限外のM05復帰記録')`, 'foreign scope still locked');
    assert.deepEqual(await journal(),[]);
    assert.ok(await owner.evaluate(`!document.querySelector('.mg-register') && !document.querySelector('#charge-token')`));
    assert.equal(await cashier.evaluate(`Object.keys(localStorage).filter(k=>k.includes(':record:')).length`),1);
    evidence.push({case:crossEvent?'team-R1-foreign-event-journal':'team-R1-two-actor-payments',nativeTabs:2,sameChargeAndKey:true,receivedCashRetained:true,foreignRecordRetained:true});
    await owner.close(true); await cashier.close();
  }
  if (!teamCase || teamCase === 'R2') {
    const origin=await page('cashier'), observer=await page('cashier');
    await origin.send('Page.bringToFront');
    await prepare(origin); await create(origin);
    await observer.wait('qa.c.getSnapshot().record?.requestId && !qa.c.getSnapshot().busy','observer imported request ID');
    assert.deepEqual(await observer.evaluate('qa.c.getSnapshot().record'),await origin.evaluate('qa.c.getSnapshot().record'));
    await origin.click('別主体の来場者fixtureが承認'); await origin.click('元要求と正本を照会');
    await origin.wait(`qa.c.getSnapshot().phase==='succeeded' && !qa.c.getSnapshot().busy`,'matched transaction');
    await origin.click('終端を再確認して次の会計へ');
    await observer.wait(`!qa.workspace.getSnapshot().locked && !document.querySelector('#management-profile').disabled`,'matching terminal unlocks observer',4000);
    assert.equal(await observer.evaluate('qa.c.getSnapshot().phase'),'input');
    assert.equal(await observer.evaluate('qa.server.inspect().transactions.length'),0);
    assert.equal(await observer.evaluate('qa.server.inspect().writes'),0);
    assert.equal(await origin.evaluate('qa.server.inspect().transactions.length'),1);
    evidence.push({case:'team-R2-observer-unlocked',nativeTabs:2,observerPosts:0,observerTransactions:0,originTransactions:1});
    await observer.close(true); await origin.close();
  }
  if (!teamCase || teamCase === 'R2-A') {
    const origin=await page(), observer=await page('cashier');
    await origin.send('Page.bringToFront');
    await origin.evaluate(`(() => {
      const merchant=qa.server.merchant;
      qa.server.merchant=(...args)=>{
        const adapter=merchant(...args), post=adapter.createPaymentRequest;
        adapter.createPaymentRequest=async (...query)=>{
          await new Promise(resolve=>window.qaReleaseCreate=resolve);
          return post(...query);
        };
        return adapter;
      };
    })()`);
    await origin.select('#management-profile','cashier');
    await origin.wait(`document.querySelector('#management-shop') && !document.querySelector('#management-shop').disabled`,'cashier context');
    await origin.select('#management-shop','00000002-0000-4000-8000-000000000001'); await origin.click('スマホレジ'); await origin.live();
    await origin.wait('qa.c.getSnapshot().validated && !qa.c.getSnapshot().busy','cashier ready');
    await prepare(origin); await origin.click('本人へ支払要求を送る');
    await origin.wait('!!window.qaReleaseCreate','create held before fixture POST');
    await observer.wait('qa.c.getSnapshot().record?.key && !qa.c.getSnapshot().busy','early journal imported');
    const early=await observer.evaluate('qa.c.getSnapshot().record');
    assert.equal(early.requestId,undefined); assert.deepEqual(early,await origin.evaluate('qa.c.getSnapshot().record'));
    await observer.offline(true);
    // Suppress the observer's notification handler while disconnected. Reconnect reads the slot itself.
    await observer.evaluate(`(() => {
      const resume=qa.workspace.revalidate;
      qa.workspace.revalidate=async()=>{};
      window.qaRestoreNotifications=()=>{qa.workspace.revalidate=resume;};
    })()`);
    await origin.evaluate('qaReleaseCreate()');
    await origin.wait('qa.c.getSnapshot().record?.requestId && !qa.c.getSnapshot().busy','origin learned ID');
    await origin.click('別主体の来場者fixtureが承認'); await origin.click('元要求と正本を照会');
    await origin.wait(`qa.c.getSnapshot().phase==='succeeded' && !qa.c.getSnapshot().busy`,'origin matched transaction');
    await origin.click('終端を再確認して次の会計へ');
    await origin.wait('!qa.workspace.getSnapshot().locked','origin finished');
    assert.deepEqual(await observer.evaluate('qa.c.getSnapshot().record'),early);
    await observer.evaluate('qaRestoreNotifications()'); await observer.offline(false); await observer.send('Page.bringToFront');
    await observer.wait(`!qa.workspace.getSnapshot().locked && !document.querySelector('#management-profile').disabled`,'early journal unlocked after reconnect',4000);
    assert.equal(await observer.evaluate('qa.c.getSnapshot().phase'),'input');
    assert.equal(await observer.evaluate('!!qa.c.getSnapshot().transaction'),false);
    assert.equal(await observer.evaluate('qa.server.inspect().writes'),0);
    assert.equal(await origin.evaluate('qa.server.inspect().writes'),1);
    assert.equal(await origin.evaluate('qa.server.inspect().transactions.length'),1);
    evidence.push({case:'team-R2-A-missed-request-ID',nativeTabs:2,observerHadOnlyOriginalKey:true,originTransactions:1,originPosts:1,observerPosts:0,observerDisplayedTransaction:false});
    await observer.close(true); await origin.close();
  }
  if (!teamCase || teamCase === 'R3') for (const persistent of [false,true]) {
    const p=await page();
    // Wrap the next mounted cashier's adapter; only its transaction GET is affected.
    await p.evaluate(`(async()=>{
      const {registerFailure}=await import('/src/features/management/register/fixture.ts');
      const merchant=qa.server.merchant;
      window.qaTx={reads:0,fail:true};
      qa.server.merchant=(...args)=>{
        const adapter=merchant(...args),get=adapter.getTransaction;
        adapter.getTransaction=async(...query)=>{
          qaTx.reads++;
          if(qaTx.fail && (${persistent} || qaTx.reads===1))throw registerFailure(503,'DEPENDENCY_UNAVAILABLE','temporary');
          return get(...query);
        };
        return adapter;
      };
    })()`);
    await p.select('#management-profile','cashier');
    await p.wait(`document.querySelector('#management-shop') && !document.querySelector('#management-shop').disabled`,'cashier context');
    await p.select('#management-shop','00000002-0000-4000-8000-000000000001'); await p.click('スマホレジ'); await p.live();
    await p.wait('qa.c.getSnapshot().validated && !qa.c.getSnapshot().busy','cashier ready');
    await prepare(p); await create(p); const key=await p.evaluate('qa.c.getSnapshot().record.key');
    await p.click('別主体の来場者fixtureが承認'); await p.click('元要求と正本を照会');
    await p.wait('qaTx.reads===1 && !qa.c.getSnapshot().busy','transaction 503');
    assert.ok(await p.evaluate(`qa.c.getSnapshot().phase==='checking' && !qa.c.getSnapshot().transaction && ${p.button('終端を再確認して次の会計へ')}.disabled`));
    if (persistent) {
      await p.wait('qa.c.getSnapshot().manualCheck','120s budget exhausted',130000);
      const reads=await p.evaluate('qaTx.reads'); assert.ok(reads>2);
      await delay(5200); assert.equal(await p.evaluate('qaTx.reads'),reads);
      await p.evaluate('qaTx.fail=false'); await p.click('元要求と正本を照会');
    }
    await p.wait(`qa.c.getSnapshot().phase==='succeeded'`,'matching transaction');
    assert.equal(await p.evaluate('qa.c.getSnapshot().record.key'),key);
    assert.equal(await p.evaluate('qa.c.getSnapshot().transaction.transaction_id===qa.c.getSnapshot().request.transaction_id'),true);
    assert.equal(await p.evaluate('qa.server.inspect().writes'),1);
    evidence.push({case:persistent?'team-R3-persistent-503-manual':'team-R3-single-503-automatic',transactionReads:await p.evaluate('qaTx.reads'),sameKey:true,matchedTransaction:true,posts:1});
    await p.close();
  }
}
try{
  for(let i=0;i<100;i++){try{port=Number((await readFile(resolve(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]);}catch{}if(port)break;await delay(100);}assert.ifError(launchError);assert.ok(port);
  const targets=await(await fetch(`http://127.0.0.1:${port}/json`)).json();admin=await connect(targets.find(t=>t.type==='page'));
  if (!teamCase) {
    const p=await page('cashier');assert.equal(await p.evaluate(`qa.c.getSnapshot().context.stopped`),true);
    await prepare(p,'9007199254740993');const targets=await p.evaluate(`Array.from(document.querySelectorAll('.mg-register button,.mg-register select,.mg-register input:not([type=checkbox]),.mg-register-check')).filter(e=>e.getClientRects().length).map(e=>({tag:e.tagName,w:e.getBoundingClientRect().width,h:e.getBoundingClientRect().height}))`);assert.ok(targets.every(x=>x.w>=44&&x.h>=44),JSON.stringify(targets));await create(p);assert.equal(await p.evaluate('qa.c.getSnapshot().phase'),'awaiting');assert.equal(await p.evaluate('qa.server.inspect().transactions.length'),0);
    assert.equal(await p.evaluate(`['#management-profile','#management-event','#management-shop','#register-id'].every(s=>document.querySelector(s).disabled)`),true);
    await p.evaluate(`document.documentElement.style.fontSize='200%'`);await p.width();await p.screen('approval-waiting-320-200percent.png');
    await p.click('別主体の来場者fixtureが承認');await p.click('元要求と正本を照会');await p.wait(`qa.c.getSnapshot().phase==='succeeded'`,'transaction verified');await p.width();await p.screen('payment-succeeded-320-200percent.png');
    assert.equal(await p.evaluate('qa.server.inspect().transactions.length'),1);await p.click('終端を再確認して次の会計へ');await p.wait(`qa.c.getSnapshot().phase==='input'&&!qa.c.getSnapshot().busy`,'fresh next payment');assert.equal(await p.evaluate('qa.c.getSnapshot().amount'),'');assert.equal(await p.evaluate('qa.c.getSnapshot().transaction'),undefined);
    evidence.push({case:'B-amount-keyboard-success-next-visitor',exactAmount:'9007199254740993',noDebitBeforePayer:true,transactionVerified:true,scopeSwitchLocked:true,width320Text200:true,touchTargets44:true});await p.close();
  }
  if(!teamCase && process.env.FESPAY_REGISTER_SMOKE!=='1'){
    for(const issue of ['R1','R2']){
      const p=await page();
      await prepare(p);
      await p.evaluate(`(async()=>{
        const {createRegisterController}=await import('/src/features/management/register/controller.ts');
        const {createRegisterRecovery,browserRegisterLease}=await import('/src/features/management/register/recovery.ts');
        const {registerFailure}=await import('/src/features/management/register/fixture.ts');
        const scope=qa.c.scope, access=()=>({authenticated:true,online:navigator.onLine,currentRevision:true});
        const recovery=createRegisterRecovery(scope.actorId,{
          keys:()=>Object.keys(localStorage),getItem:k=>localStorage.getItem(k),
          setItem:(k,v)=>localStorage.setItem(k,v),removeItem:k=>localStorage.removeItem(k)
        });
        const source=qa.server.merchant(scope,access,()=> 'lost-response');
        const run=window.rereview={posts:0,wrongPayer:true,recovery};
        const adapter={...source,
          async createPaymentRequest(...args){
            run.posts++;
            if('${issue}'==='R1')return source.createPaymentRequest(...args);
            if(run.posts===1)throw registerFailure(429,'RATE_LIMITED','wait','1');
            return new Promise((_,reject)=>{run.accept=()=>reject(registerFailure(202,'REQUEST_IN_PROGRESS','accepted'));});
          },
          async getPaymentRequest(...args){
            const request=await source.getPaymentRequest(...args);
            return run.wrongPayer?{...request,payer_account_id:'00000008-0000-4000-8000-000000000002'}:request;
          }
        };
        run.c=createRegisterController({scope,access,adapter,recovery,lease:browserRegisterLease(scope),poll:false});
        await run.c.load();
        const {token,amount}=qa.c.getSnapshot();
        run.c.edit(token,amount);await run.c.resolve();run.c.review(true);await run.c.create();
      })()`);
      if(issue==='R1'){
        await p.offline(true);await p.evaluate('rereview.c.invalidate()');await p.offline(false);
        await p.evaluate('rereview.c.refresh()');
        assert.equal(await p.evaluate('rereview.c.getSnapshot().request'),undefined);
        assert.equal(await p.evaluate('rereview.c.getSnapshot().validated'),false);
        await p.evaluate('rereview.wrongPayer=false;rereview.c.refresh()');
        assert.equal(await p.evaluate('rereview.c.getSnapshot().phase'),'awaiting');
        assert.equal(await p.evaluate('rereview.posts'),1);
        evidence.push({case:'rereview-reconnect-wrong-payer',rejectedMismatch:true,recoveredOriginal:true,posts:1});
      }else{
        await p.wait('performance.now()>=rereview.c.getSnapshot().retryAt','first 429 deadline');
        await p.evaluate('rereview.c.refresh()');
        assert.equal(await p.evaluate('rereview.c.getSnapshot().retryAllowed'),true);
        await p.evaluate('void rereview.c.retryOriginal()');
        await p.wait('!!rereview.accept&&!rereview.c.getSnapshot().busy','10s POST timeout',15000);
        await p.evaluate('rereview.accept()');
        await p.wait('rereview.recovery.records()[0]?.pendingObserved===true','journal updated after timeout');
        await p.evaluate('rereview.c.refresh()');
        assert.equal(await p.evaluate('rereview.c.getSnapshot().commandStatus'),'UNKNOWN');
        assert.equal(await p.evaluate('rereview.c.getSnapshot().retryAllowed'),false);
        await p.evaluate('rereview.c.retryOriginal()');
        assert.equal(await p.evaluate('rereview.posts'),2);
        evidence.push({case:'rereview-timeout-late-202',nativeTimeoutMs:10000,durablePending:true,afterUnknownRetryAllowed:false,posts:2});
      }
      await p.close();
    }
    {
      const p=await page();await prepare(p);await p.evaluate(`window.reviewHold=navigator.locks.request('fespay:m05:'+qa.c.scope.actorId+':'+qa.c.scope.eventId,()=>new Promise(r=>window.reviewRelease=r));true`);await p.wait('!!window.reviewRelease','native lock held');await p.click('本人へ支払要求を送る');await p.wait('qa.c.getSnapshot().busy','queued write');
      assert.equal(await p.evaluate('(async()=>(await navigator.locks.query()).pending.length>0)()'),true);await p.evaluate('qa.c.invalidate();reviewRelease();true');await p.wait('!qa.c.getSnapshot().busy','queued write cancelled by generation');assert.equal(await p.evaluate('qa.server.inspect().writes'),0);assert.equal(await p.evaluate('qa.c.getSnapshot().record'),undefined);evidence.push({case:'review-native-Web-Locks-generation-change',queuedLockObserved:true,noPostAfterInvalidation:true});await p.close();
    }
    {
      const p=await page();await prepare(p);
      const result=await p.evaluate(`(async()=>{const {createRegisterController}=await import('/src/features/management/register/controller.ts');const {createRegisterRecovery,browserRegisterLease}=await import('/src/features/management/register/recovery.ts');const scope=qa.c.scope,data=new Map();let offset=0;const access=()=>({authenticated:true,online:true,currentRevision:true});const c=createRegisterController({scope,adapter:qa.server.merchant(scope,access),access,recovery:createRegisterRecovery(scope.actorId,{keys:()=>[...data.keys()],getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)}),lease:browserRegisterLease(scope),now:()=>performance.now()+offset});const unsub=c.subscribe(()=>{});try{await c.load();offset=125000;const payer=qa.server.payer('00000008-0000-4000-8000-000000000001');c.edit(payer.issueQrToken(scope.eventId).token,'1000');await c.resolve();c.review(true);await c.create();const request=c.getSnapshot().request;await payer.approvePaymentRequest(scope,request.payment_request_id,{expected_version:request.version,content_version:request.content_version,approved:true});await new Promise(r=>setTimeout(r,2600));return {phase:c.getSnapshot().phase,transactionVerified:!!c.getSnapshot().transaction};}finally{unsub();c.suspend();}})()`);assert.deepEqual(result,{phase:'succeeded',transactionVerified:true});evidence.push({case:'review-first-payment-poll-after-125s-controller-idle',idleClockAdvanced:true,nativePollTimer:true,...result});await p.close();
    }
    {
      const p=await page();await prepare(p,'1000');await create(p);const first=await p.evaluate('qa.c.getSnapshot().request');await p.click('別主体の来場者fixtureが承認');await p.click('元要求と正本を照会');await p.wait(`qa.c.getSnapshot().phase==='succeeded'&&!qa.c.getSnapshot().busy`,'payer A');const txA=await p.evaluate('qa.c.getSnapshot().transaction.transaction_id');await p.click('終端を再確認して次の会計へ');await p.wait(`!qa.c.getSnapshot().record&&!qa.c.getSnapshot().busy`,'clean accounting');
      const payerB='00000008-0000-4000-8000-000000000002';const token=await p.evaluate(`(()=>{qa.server.seedPayer('${payerB}',qa.c.scope.eventId);return qa.server.payer('${payerB}').issueQrToken(qa.c.scope.eventId).token;})()`);await p.fill('#register-token',token);await p.fill('#register-amount','500');await p.click('B支払tokenを照合');await p.wait(`qa.c.getSnapshot().preview?.subject.account_id==='${payerB}'`,'payer B isolated');assert.equal(await p.evaluate('qa.c.getSnapshot().reviewed'),false);await p.evaluate(`document.querySelector('#register-reviewed').click()`);await create(p);const second=await p.evaluate('qa.c.getSnapshot().request');assert.notEqual(second.payment_request_id,first.payment_request_id);assert.equal(second.amount,'500');assert.equal(second.payer_account_id,payerB);assert.equal(await p.evaluate('qa.c.getSnapshot().transaction'),undefined);
      await p.evaluate(`qa.server.payer('${payerB}').approvePaymentRequest(qa.c.scope,qa.c.getSnapshot().request.payment_request_id,{expected_version:qa.c.getSnapshot().request.version,content_version:qa.c.getSnapshot().request.content_version,approved:true})`);await p.click('元要求と正本を照会');await p.wait(`qa.c.getSnapshot().phase==='succeeded'&&!qa.c.getSnapshot().busy`,'payer B transaction');assert.notEqual(await p.evaluate('qa.c.getSnapshot().transaction.transaction_id'),txA);await p.click('自店舗の一覧を取得');await p.wait('qa.c.getSnapshot().history.length===2&&!qa.c.getSnapshot().busy','two historical transactions');await p.screen('distinct-payers-history-320.png');evidence.push({case:'review-distinct-payers-A1000-B500',distinctRequests:true,distinctTransactions:true,historyRetained:true,confirmationReset:true});await p.close();
    }
    for(const scenario of ['pending','unknown']){
      const p=await page();await prepare(p);await create(p);await p.select('#register-scenario',scenario);await p.wait('qa.c.getSnapshot().validated&&!qa.c.getSnapshot().busy','cancel scenario');await p.fill('#register-reason','review original cancel');await p.click('未成立会計を取り消す');await p.wait('!qa.c.getSnapshot().busy','cancel unresolved');
      const observation=await p.evaluate(`(async()=>{const {createRegisterController}=await import('/src/features/management/register/controller.ts');const {createRegisterRecovery,browserRegisterLease}=await import('/src/features/management/register/recovery.ts');const scope=qa.c.scope;const recovery=createRegisterRecovery(scope.actorId,{keys:()=>Object.keys(localStorage),getItem:k=>localStorage.getItem(k),setItem:(k,v)=>localStorage.setItem(k,v),removeItem:k=>localStorage.removeItem(k)});const before=recovery.records()[0];const c=createRegisterController({scope,adapter:qa.server.merchant(scope,()=>({authenticated:true,online:true,currentRevision:true})),access:()=>({authenticated:true,online:true,currentRevision:true}),recovery,lease:browserRegisterLease(scope),poll:false});await c.load();const status=c.getSnapshot().commandStatus;await c.cancel('must not replace');return {before,after:recovery.records()[0],status,writes:qa.server.inspect().writes};})()`);
      assert.equal(observation.status,scenario==='pending'?'PENDING':'UNKNOWN');assert.deepEqual(observation.after,observation.before);assert.equal(observation.writes,1);evidence.push({case:`review-restored-${scenario}-cancel-key-preserved`,originalKeyRetained:true,noReplacementPost:true});await p.close();
    }
    {
      const a=await page(),b=await page();await a.send('Page.bringToFront');await prepare(a);await create(a);const key=await a.evaluate('qa.c.getSnapshot().record.key');await b.send('Page.bringToFront');await b.wait(`qa.c.getSnapshot().commandStatus==='UNKNOWN'&&!qa.c.getSnapshot().busy`,'initialized second tab recovery');assert.equal(await b.evaluate('qa.c.getSnapshot().record.key'),key);await a.close(true);await b.evaluate('qa.c.create()');assert.equal(await b.evaluate('qa.server.inspect().writes'),0);assert.equal(await b.evaluate('qa.c.getSnapshot().record.key'),key);assert.equal(await b.evaluate('qa.workspace.getSnapshot().locked'),true);await b.screen('shared-record-unknown-after-origin-close.png');evidence.push({case:'review-real-storage-event-origin-tab-closed',initializedTabAdopted:true,unknownHeld:true,noNewPost:true});await b.close();
    }
    {
      const a=await page(),b=await page();await a.send('Page.bringToFront');await prepare(a);await create(a);await b.send('Page.bringToFront');await b.wait(`qa.c.getSnapshot().commandStatus==='UNKNOWN'&&!qa.c.getSnapshot().busy`,'first shared operation');await a.send('Page.bringToFront');await a.select('#register-scenario','unknown');await a.wait('qa.c.getSnapshot().validated&&!qa.c.getSnapshot().busy','origin canonical');await a.fill('#register-reason','unresolved cancel from original');await a.click('未成立会計を取り消す');await a.wait('!qa.c.getSnapshot().busy','cancel unknown');const key=await a.evaluate('qa.c.getSnapshot().record.key');await b.send('Page.bringToFront');await b.wait(`qa.c.getSnapshot().record?.key===${JSON.stringify(key)}&&!qa.c.getSnapshot().busy`,'updated record storage event');assert.equal(await b.evaluate('qa.c.getSnapshot().record.operation'),'cancelPaymentRequest');assert.equal(await b.evaluate('qa.c.getSnapshot().transaction'),undefined);await b.evaluate('qa.c.cancel("must not replace")');assert.equal(await b.evaluate('qa.server.inspect().writes'),0);await a.close(true);evidence.push({case:'review-real-storage-event-operation-update',knownRequestIdPreserved:true,independentServer404NotTerminal:true,noReplacementPost:true});await b.close();
    }
    {
      const p=await page('cashier');await prepare(p);
      const result=await p.evaluate(`(async()=>{const {createRegisterFixture}=await import('/src/features/management/register/fixture.ts');const source=await qa.server.context(qa.c.scope);const original=qa.c.scope,other={...original,actorId:'00000004-0000-4000-8000-000000000001'};source.grants.push({...structuredClone(source.grants[0]),grant_id:crypto.randomUUID(),account_id:other.actorId});const server=createRegisterFixture({context:async()=>structuredClone(source),autoWorker:false,now:qa.server.serverTime});const payerId='00000008-0000-4000-8000-000000000001';server.seedPayer(payerId,original.eventId);const payer=server.payer(payerId),adapter=server.merchant(original,()=>({authenticated:true,online:true,currentRevision:true}));const request=await adapter.createPaymentRequest(original.eventId,{shop_id:original.shopId,register_id:original.registerId,mode:'B',basis:'AMOUNT',amount:'1000',payer_token:payer.issueQrToken(original.eventId).token},'review-origin');source.grants.filter(g=>g.account_id===original.actorId).forEach(g=>g.active=false);await server.merchant(other,()=>({authenticated:true,online:true,currentRevision:true})).context();let rejected=false;try{await payer.approvePaymentRequest(other,request.payment_request_id,{expected_version:request.version,content_version:request.content_version,approved:true});}catch{rejected=true;}const transactions=server.inspect().transactions.length;server.dispose();return {rejected,transactions};})()`);assert.deepEqual(result,{rejected:true,transactions:0});evidence.push({case:'review-origin-cashier-revoked-valid-replacement',separatePrincipal:true,...result});await p.close();
    }
    {
      const p=await page();await prepare(p);
      const result=await p.evaluate(`(async()=>{const {createRegisterFixture}=await import('/src/features/management/register/fixture.ts');let outage=false,failed=0;const source=await qa.server.context(qa.c.scope);window.reviewServer=createRegisterFixture({context:async()=>{if(outage){failed++;throw new Error('temporary');}return structuredClone(source);},now:qa.server.serverTime});const server=window.reviewServer,scope=qa.c.scope,payerId='00000008-0000-4000-8000-000000000001';server.seedPayer(payerId,scope.eventId);const adapter=server.merchant(scope,()=>({authenticated:true,online:true,currentRevision:true}),()=> 'pending');try{await adapter.createPaymentRequest(scope.eventId,{shop_id:scope.shopId,register_id:scope.registerId,mode:'B',basis:'AMOUNT',amount:'1000',payer_token:server.payer(payerId).issueQrToken(scope.eventId).token},'accepted');}catch{}outage=true;await new Promise(r=>setTimeout(r,1650));const before=server.inspect().writes;outage=false;await new Promise(r=>setTimeout(r,1600));const writes=server.inspect().writes;server.dispose();return {failed,before,writes};})()`);assert.ok(result.failed>0);assert.equal(result.before,0);assert.equal(result.writes,1);evidence.push({case:'review-accepted-worker-technical-outage-automatic-retry',...result,noClientGetOrFlush:true});await p.close();
    }
    {
      const p=await page();await prepare(p);await create(p);await p.click('別主体の来場者fixtureが承認');await p.fill('#register-reason','取消との競合');await p.click('未成立会計を取り消す');await p.wait('!qa.c.getSnapshot().busy','cancel refusal');assert.equal(await p.evaluate(`${p.button('終端を再確認して次の会計へ')}.disabled`),true);await p.click('元要求と正本を照会');await p.wait(`qa.c.getSnapshot().phase==='succeeded'&&!qa.c.getSnapshot().busy`,'canonical winner');assert.equal(await p.evaluate('qa.server.inspect().transactions.length'),1);evidence.push({case:'approval-cancel-conflict-canonical-winner',noPrematureNext:true});await p.close();
    }
    {
      const p=await page();await prepare(p);await create(p);const deadline=await p.evaluate('qa.c.getSnapshot().request.approval_expires_at');await p.evaluate('qa.server.advance(60001)');await p.click('元要求と正本を照会');await p.wait('!qa.c.getSnapshot().busy','after QR expiry');assert.equal(await p.evaluate('qa.c.getSnapshot().request.status'),'AWAITING_APPROVAL');assert.equal(await p.evaluate('qa.c.getSnapshot().request.approval_expires_at'),deadline);await p.evaluate('qa.server.advance(119999)');await p.click('元要求と正本を照会');await p.wait(`qa.c.getSnapshot().request.status==='EXPIRED'&&!qa.c.getSnapshot().busy`,'independent 180s expiry');evidence.push({case:'independent-QR60-approval180-boundaries',serverClockAdvancedOnly:true,noDeadlineExtension:true});await p.close();
    }
    {
      const p=await page();await p.select('#register-scenario','stops-unknown');await p.wait('qa.c.getSnapshot().validated&&!qa.c.getSnapshot().busy','unknown stop source');assert.equal(await p.evaluate('qa.c.getSnapshot().context.stopsKnown'),false);assert.equal(await p.evaluate(`${p.button('B支払tokenを照合')}.disabled`),true);assert.equal(await p.evaluate('qa.server.inspect().writes'),0);evidence.push({case:'unknown-stop-information-fails-closed'});await p.close();
    }
    {
      const p=await page();await prepare(p);await create(p);await p.fill('#register-reason','会計内容を変更するため');await p.click('未成立会計を取り消す');await p.wait(`qa.c.getSnapshot().request?.status==='CANCELLED'&&!qa.c.getSnapshot().busy`,'cancel canonical');assert.equal(await p.evaluate('qa.server.inspect().transactions.length'),0);await p.screen('cancelled-320.png');evidence.push({case:'unpaid-cancel-no-transaction'});await p.close();
    }
    {
      const p=await page();await prepare(p);await create(p);await p.click('別主体の来場者fixtureが拒否');await p.click('元要求と正本を照会');await p.wait(`qa.c.getSnapshot().request?.status==='DECLINED'`,'payer decline');evidence.push({case:'separate-payer-decline'});await p.close();
    }
    {
      const p=await page();await p.select('#register-scenario','lost-response');await p.wait('qa.c.getSnapshot().validated&&!qa.c.getSnapshot().busy','scenario');await prepare(p);await create(p);assert.equal(await p.evaluate('qa.c.getSnapshot().phase'),'checking');await p.click('元要求と正本を照会');await p.wait(`qa.c.getSnapshot().phase==='awaiting'`,'lost response recovery');assert.equal(await p.evaluate('qa.server.inspect().writes'),1);evidence.push({case:'committed-response-loss-GET-recovery',oneWrite:true});await p.close();
    }
    {
      const p=await page();await p.select('#register-scenario','pending');await p.wait('qa.c.getSnapshot().validated&&!qa.c.getSnapshot().busy','scenario');await prepare(p);await create(p);await p.offline(true);await p.wait('qa.server.inspect().requests.length===1','accepted server work independent',5000);await p.offline(false);await p.wait(`qa.c.getSnapshot().phase==='awaiting'&&!qa.c.getSnapshot().busy`,'online canonical recovery');evidence.push({case:'202-native-offline-server-settlement',noAutomaticPost:true});await p.close();
    }
    {
      const p=await page();await prepare(p);await create(p);const key=await p.evaluate('qa.c.getSnapshot().record.key');await p.select('#register-scenario','auth-required');await p.wait('!qa.c.getSnapshot().request&&!qa.c.getSnapshot().validated','auth hides personal state');assert.equal(await p.evaluate('qa.c.getSnapshot().record.key'),key);await p.select('#register-scenario','normal');await p.wait(`qa.c.getSnapshot().phase==='awaiting'&&!qa.c.getSnapshot().busy`,'same actor recovery');evidence.push({case:'session-loss-original-key-recovery'});await p.close();
    }
    {
      const p=await page();await prepare(p);await create(p);await p.select('#register-scenario','update-required');await p.wait('qa.c.getSnapshot().validated&&!qa.c.getSnapshot().busy','read after update required');await p.fill('#register-reason','取消');assert.equal(await p.evaluate(`${p.button('未成立会計を取り消す')}.disabled`),true);await p.click('元要求と正本を照会');await p.wait('!qa.c.getSnapshot().busy','GET remains available');assert.equal(await p.evaluate('qa.server.inspect().writes'),1);evidence.push({case:'cancel-is-CURRENT-GET-remains-READ'});await p.close();
    }
    {
      const p=await page();await p.select('#register-scenario','rate-limited');await p.wait('qa.c.getSnapshot().validated&&!qa.c.getSnapshot().busy','scenario');await prepare(p);const start=Date.now();await create(p);const key=await p.evaluate('qa.c.getSnapshot().record.key');assert.equal(await p.evaluate('qa.server.inspect().writes'),0);await p.offline(true);await p.offline(false);await p.wait('qa.c.getSnapshot().retryAt===undefined','full 429 wait',36000);await p.click('元要求と正本を照会');await p.wait('qa.c.getSnapshot().retryAllowed&&!qa.c.getSnapshot().busy','UNKNOWN original retry');await p.screen('429-reconnect-original-retry-320.png');const waitedMs=Date.now()-start;assert.ok(waitedMs>=30000);await p.click('保持した同じ本文・キーで再送');await p.wait(`qa.c.getSnapshot().phase==='awaiting'`,'manual original POST');assert.equal(await p.evaluate('qa.c.getSnapshot().record.key'),key);assert.equal(await p.evaluate('qa.server.inspect().writes'),1);evidence.push({case:'429-native-reconnect-manual-same-key',waitedMs,noAutomaticPost:true});await p.close();
    }
    {
      const p=await page();await prepare(p);await create(p);const key=await p.evaluate('qa.c.getSnapshot().record.key');await p.evaluate('window.qaReloadMarker=true');await p.send('Page.reload',{ignoreCache:true});await p.wait(`!window.qaReloadMarker&&!!document.querySelector('.mg-register')`,'hard reload M05 restoration');await p.live();await p.wait(`qa.c.getSnapshot().commandStatus==='UNKNOWN'&&!qa.c.getSnapshot().busy`,'new fixture UNKNOWN');assert.equal(await p.evaluate('qa.c.getSnapshot().record.key'),key);assert.equal(await p.evaluate('qa.server.inspect().writes'),0);await p.screen('hard-reload-unknown-320.png');evidence.push({case:'hard-reload-original-key-UNKNOWN',noReplacementPost:true,fixtureMemoryResetExplicit:true});await p.close();
    }
  }
  if (process.env.FESPAY_REGISTER_SMOKE!=='1') {
    await teamReview();
    await teamRateLimits();
    await teamR6R7();
    if (!teamCase || teamCase === 'integration') await settingsIntegration();
  }
  const expected = teamCase ? {R1:2,R2:1,'R2-A':1,R3:2,R4:1,R5:1,R6:3,R7:1,integration:3}[teamCase] : process.env.FESPAY_REGISTER_SMOKE==='1'?1:38;
  assert.equal(evidence.length,expected);const browser=await admin.send('Browser.getVersion');await writeFile(resolve(out,'results.json'),JSON.stringify({browser,evidence},null,2));console.log(JSON.stringify({browser,evidence},null,2));
}finally{for(const p of connections){if(p.ws.readyState===1)p.ws.close();}chrome.kill();}
