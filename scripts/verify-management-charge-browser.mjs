import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { waitForReload } from './charge-browser-reload.mjs';
const out = resolve(process.env.FESPAY_BROWSER_OUTPUT ?? 'outputs/m04-browser'); await mkdir(out, { recursive: true });
const profile = await mkdtemp(resolve(out, 'profile-'));
const chromePath = process.env.FESPAY_CHROME_PATH ?? (process.platform === 'win32' ? resolve(process.env.ProgramFiles ?? 'C:/Program Files', 'Google/Chrome/Application/chrome.exe') : process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
const appUrl = process.env.FESPAY_DEMO_URL ?? 'http://127.0.0.1:5182/management-demo.html';
if (!['127.0.0.1','localhost','[::1]'].includes(new URL(appUrl).hostname)) throw new Error('Only a local fixture server may be tested');
let debugPort;
const chrome = spawn(chromePath, [
  '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-background-networking', 'about:blank',
], { windowsHide: true, stdio: 'ignore' });
let launchError; chrome.on('error', error => { launchError = error; });
const delay = ms => new Promise(r => setTimeout(r, ms));
const connections = [], evidence = [];
let admin;
async function connect(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r, j) => { ws.addEventListener('open', r, { once: true }); ws.addEventListener('error', j, { once: true }); });
  let seq = 0; const pending = new Map(), errors = [], apiRequests = [];
  ws.addEventListener('close', () => {
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(new Error('Chrome target disconnected')); }
    pending.clear();
  });
  ws.addEventListener('message', event => {
    const v = JSON.parse(event.data);
    if (v.method === 'Runtime.exceptionThrown') errors.push(v.params.exceptionDetails);
    if (v.method === 'Runtime.consoleAPICalled' && v.params.type === 'error') errors.push(v.params.args);
    if (v.method === 'Network.requestWillBeSent' && new URL(v.params.request.url).pathname.startsWith('/v1/')) apiRequests.push(v.params.request.url);
    if (v.method === 'Page.javascriptDialogOpening') void send('Page.handleJavaScriptDialog', { accept: true });
    const p = pending.get(v.id); if (!p) return; pending.delete(v.id); clearTimeout(p.timer); if (v.error) p.reject(Object.assign(new Error(v.error.message), { code: v.error.code })); else p.resolve(v.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq, timer = setTimeout(() => reject(new Error(`CDP timeout ${method}`)), 15000); pending.set(id, { resolve, reject, timer }); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async expression => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails)); return r.result.value; };
  const wait = async (expression, label, timeout = 10000) => { const start = Date.now(); while (Date.now() - start < timeout) { if (await evaluate(expression)) return; await delay(80); } throw new Error(`Timeout: ${label}; ${await evaluate('document.body.innerText')}`); };
  const button = label => `Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === ${JSON.stringify(label)})`;
  const activate = async () => { await send('Page.bringToFront'); await delay(80); };
  const click = async label => { await activate(); await evaluate(`(() => {const b=${button(label)}; if(!b || b.matches(':disabled')) throw new Error('Missing/disabled button: '+${JSON.stringify(label)}); b.click();})()`); await delay(70); };
  const reload = async () => { await evaluate('window.qaReloadMarker=true'); await send('Page.reload', { ignoreCache: true }); await waitForReload(() => evaluate('!window.qaReloadMarker'), () => ws.readyState === WebSocket.OPEN); };
  const fill = async (selector, value) => { await activate(); await evaluate(`(() => { const e=document.querySelector(${JSON.stringify(selector)}); Object.getOwnPropertyDescriptor(e instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(value)}); e.dispatchEvent(new Event('input',{bubbles:true})); e.dispatchEvent(new Event('change',{bubbles:true})); })()`); await delay(40); };
  const scenario = async value => { await activate(); await evaluate(`(() => {const s=document.querySelector('#management-charge-scenario');s.value=${JSON.stringify(value)};s.dispatchEvent(new Event('change',{bubbles:true}));})()`); await delay(50); };
  const key = async (key, code, text) => { await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, ...(text ? { text } : {}) }); await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code }); await delay(70); };
  const review = async () => { await activate(); await evaluate(`document.querySelector('#charge-reviewed').focus()`); await key(' ', 'Space', ' '); await wait(`document.querySelector('#charge-reviewed').checked`, 'review checked'); };
  const receipt = async () => { await review(); await click('現金を受領したことを確認'); await wait(`document.body.innerText.includes('受領確認済み')`, 'cash received'); };
  const prepare = async (amount = '1000', expectLocked = false) => {
    await evaluate(`document.querySelector('.mg-reception details').open=true`); await click('DEMO用受付tokenを生成');
    await wait(`document.querySelector('#charge-token')?.value`, 'fixture token'); if (amount !== '1000') await fill('#charge-amount', amount);
    await click('受付QRを照合'); await wait(`document.body.innerText.includes('DEMO-1042')`, 'target preview');
    await click('チャージを準備'); await wait(`!!document.querySelector('#charge-resource-title') || !!document.querySelector('#charge-recovery-title') ${expectLocked ? "|| document.body.innerText.includes('別タブで受付操作中')" : ''}`, 'prepared/uncertain');
  };
  const screenshot = async name => { console.log(`Screenshot: ${name}`); await send('Page.bringToFront'); await writeFile(resolve(out, name), Buffer.from((await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true })).data, 'base64')); };
  const width = async () => { const v = await evaluate(`({viewport:innerWidth,document:document.documentElement.scrollWidth})`); assert.ok(v.document <= v.viewport, JSON.stringify(v)); return v; };
  const journal = () => evaluate(`JSON.parse(localStorage.getItem('fespay:m04:v1:00000004-0000-4000-8000-000000000001')||'null')`);
  // Inspect the actual mounted actor for server/time fault injection; never replace M02 settings.
  const live = () => evaluate(`(() => { const element=document.querySelector('.mg-reception'), key=Object.keys(element).find(k=>k.startsWith('__reactFiber$')); let fiber=element[key]; while(fiber) { const actor=fiber.memoizedProps?.actor; if(actor?.fixture?.adapter) { const eventId=document.querySelector('#management-event').value; window.qaLive={actor,eventId,c:actor.controller(eventId),fixture:actor.fixture}; return true; } fiber=fiber.return; } throw new Error('Mounted M04 actor not found'); })()`);
  const offline = async value => { await send('Network.emulateNetworkConditions', { offline: value, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }); await wait(`navigator.onLine===${!value}`, 'native network transition'); };
  // QA cleanup only, after assertions: unresolved records are never cleared by the product.
  const close = async () => { assert.deepEqual(errors, []); assert.deepEqual(apiRequests, []); await evaluate(`Object.keys(localStorage).filter(k=>k.startsWith('fespay:m04:')).forEach(k=>localStorage.removeItem(k))`); await admin.send('Target.closeTarget', { targetId: target.id }); ws.close(); };
  await send('Runtime.enable'); await send('Page.enable'); await send('Network.enable');
  const p = { send, evaluate, wait, button, click, reload, fill, scenario, key, review, receipt, prepare, screenshot, width, journal, live, offline, close, errors, apiRequests, ws, id: target.id }; connections.push(p); return p;
}
async function page(width = 1280) {
  const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json();
  const p = await connect(target); await p.send('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: false });
  await p.send('Page.navigate', { url: appUrl });
  await p.wait(`${p.button('受付')} && !${p.button('受付')}.disabled`, 'M04 navigation'); await p.click('受付'); await p.wait(`!!document.querySelector('#charge-input-title') || !!document.querySelector('#charge-recovery-title')`, 'M04 loaded');
  await p.evaluate(`(() => { window.qaKeys=new Set(); window.qaWaits=[]; const set=Storage.prototype.setItem; Storage.prototype.setItem=function(k,v) { if(k.startsWith('fespay:m04:')) { const data=JSON.parse(v); for(const r of data.records??[]) if(r.key)window.qaKeys.add(r.key); if(k.includes(':wait:'))window.qaWaits.push({seconds:data.seconds,observed:performance.now()}); } return set.call(this,k,v); }; })()`);
  return p;
}
try {
  for (let i=0; i<100; i++) { try { debugPort=Number((await readFile(resolve(profile,'DevToolsActivePort'),'utf8')).split('\n')[0]); } catch {} if (debugPort) break; await delay(100); }
  assert.ifError(launchError); assert.ok(debugPort, 'Chrome debugging endpoint');
  let target; for (let i = 0; i < 100; i++) { try { target = (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()).find(t => t.type === 'page'); } catch {} if (target) break; await delay(100); }
  assert.ok(target); admin = await connect(target);
  if (process.env.FESPAY_BROWSER_ONLY_RETRY !== '1' && process.env.FESPAY_BROWSER_ONLY_70 !== '1') {
  {
    const p = await page(); await p.prepare();
    assert.equal(await p.evaluate(`document.querySelector('#management-event').disabled && document.querySelector('#management-profile').disabled`), true);
    await p.receipt(); assert.equal(await p.evaluate(`${p.button('未受領の準備を取り消す')}.matches(':disabled')`), true);
    await p.evaluate(`${p.button('同額のチャージを確定')}.focus()`); await p.key('Enter', 'Enter', '\r');
    await p.wait(`document.querySelector('.mg-charge-summary .mg-badge').textContent==='チャージ成立'`, 'normal success');
    assert.equal((await p.journal()).records.length, 0); await p.click('成立時刻を取得'); await p.wait(`document.body.innerText.includes('成立時刻：')`, 'transaction occurred_at');
    await p.screenshot('normal-1280.png'); await p.width();
    await p.click('イベント設定'); await p.wait(`!!document.querySelector('#guide-name')`, 'M02 regression');
    await p.click('店舗・運営管理'); await p.wait(`!!document.querySelector('#shop-create-name')`, 'M03 regression');
    evidence.push({ case: 'normal-1280', keyboard: true, navigationLocked: true, noApiHttp: true, m02m03Navigation: true }); await p.close();
  }
  {
    const p = await page(320); await p.prepare('9007199254740993'); await p.receipt(); await p.scenario('lost-response'); await p.click('同額のチャージを確定');
    const pending = await p.journal(); assert.equal(pending.records[0].operation, 'completeCharge');
    assert.equal(await p.evaluate(`${p.button('未受領の準備を取り消す')}.matches(':disabled')`), true);
    await p.wait(`document.querySelector('.mg-charge-summary .mg-badge').textContent==='チャージ成立'`, 'lost response recovery');
    assert.equal(await p.evaluate('window.qaKeys.size'), 2); assert.equal((await p.journal()).records.length, 0);
    assert.equal(await p.evaluate(`document.querySelector('.mg-charge-amount').textContent`), '9,007,199,254,740,993円');
    const w = await p.width(); await p.screenshot('lost-response-320.png');
    await p.evaluate(`document.documentElement.style.fontSize='200%'`); await p.width(); await p.screenshot('large-amount-320-200percent.png');
    evidence.push({ case: 'lost-response-320', noNewKeyOnRecovery: true, exactLargeAmount: true, width: w, text200percent: true }); await p.close();
  }
  {
    const p = await page(320); await p.prepare(); await p.receipt(); await p.scenario('rate-limited'); const start = Date.now(); await p.click('同額のチャージを確定');
    await p.wait(`!!${p.button('保持した同じ本文・キーで再試行')}`, '429 retry button');
    assert.equal(await p.evaluate(`${p.button('保持した同じ本文・キーで再試行')}.matches(':disabled')`), true);
    await p.screenshot('rate-limit-320.png');
    while (Date.now() - start < 29500) await delay(100);
    assert.equal(await p.evaluate(`${p.button('保持した同じ本文・キーで再試行')}.matches(':disabled')`), true);
    assert.equal(await p.evaluate('window.qaKeys.size'), 2);
    await p.wait(`!${p.button('保持した同じ本文・キーで再試行')}.matches(':disabled')`, 'native 30s expiry', 5000);
    assert.equal(await p.evaluate(`document.querySelector('.mg-charge-summary .mg-badge').textContent`), '元要求を確認中');
    await p.evaluate(`${p.button('保持した同じ本文・キーで再試行')}.focus()`); await p.key('Enter', 'Enter', '\r');
    await p.wait(`document.querySelector('.mg-charge-summary .mg-badge').textContent==='チャージ成立'`, 'manual retry success');
    assert.equal(await p.evaluate('window.qaKeys.size'), 2);
    evidence.push({ case: 'native-429-30seconds', waitedMs: Date.now() - start, noAutomaticPost: true, originalKey: true }); await p.close();
  }
  {
    const p = await page(); await p.scenario('lost-response'); await p.prepare();
    await p.wait(`document.body.innerText.includes('準備ID未受信')`, 'prepare id lost'); const before = await p.journal();
    await p.reload();
    await p.wait(`document.body.innerText.includes('元の要求は結果不明です') && document.querySelector('#management-event')?.disabled`, 'reload safe UNKNOWN');
    const after = await p.journal(); assert.equal(after.records[0].key, before.records[0].key);
    assert.equal(await p.evaluate(`!!document.querySelector('#charge-input-title')`), false);
    assert.equal(await p.evaluate(`document.querySelector('#management-event').disabled`), true);
    assert.ok(!JSON.stringify(after).includes('identity_token')); await p.screenshot('reload-unknown-1280.png');
    evidence.push({ case: 'hard-reload', originalKeyRetained: true, noAutomaticPost: true, fixtureServerResetGivesUnknown: true }); await p.close();
  }
  {
    const first = await page(), second = await page(); await first.prepare();
    await second.wait(`!!document.querySelector('#charge-recovery-title')`, 'other tab stops new input');
    await second.click('元の要求の結果を照会');
    await second.wait(`document.body.innerText.includes('別タブで受付操作中')`, 'native Web Lock');
    assert.equal((await second.journal()).records[0].chargeId, (await first.journal()).records[0].chargeId);
    await first.fill('#charge-reason', '現金未受領'); await first.click('未受領の準備を取り消す'); await first.wait(`document.querySelector('.mg-charge-summary .mg-badge').textContent==='取消'`, 'first cancelled');
    // The fixture servers are separate memories; an old UNKNOWN/404 is never cleared as success.
    await second.reload();
    await second.wait(`!!${second.button('受付')} && !${second.button('受付')}.disabled`, 'navigation after resolved reload'); await second.click('受付');
    await second.wait(`!!document.querySelector('#charge-input-title')`, 'resolved journal absent on explicit reload');
    await second.prepare(); await second.wait(`!!document.querySelector('#charge-resource-title')`, 'second lock acquired after release');
    await second.fill('#charge-reason', '現金未受領'); await second.click('未受領の準備を取り消す');
    evidence.push({ case: 'two-native-tabs', secondMutationBlocked: true, lockReleasedOnlyAfterResolution: true }); await first.close(); await second.close();
  }
  {
    const first = await page(), second = await page(320); await first.prepare();
    await second.wait(`!!document.querySelector('#charge-recovery-title')`, 'imported query');
    await first.receipt(); await first.click('同額のチャージを確定');
    await first.wait(`document.querySelector('.mg-charge-summary .mg-badge').textContent==='チャージ成立'`, 'source first visitor success');
    await second.click('元の要求の結果を照会');
    await second.wait(`document.body.innerText.includes('照会専用で保持')`, 'stale lookup is query only');
    await second.screenshot('stale-query-320.png');
    await first.click('次の受付へ'); await first.prepare('700');
    await second.click('元の要求の結果を照会');
    await first.receipt(); await first.click('同額のチャージを確定');
    await first.wait(`document.querySelector('.mg-charge-summary .mg-badge').textContent==='チャージ成立'`, 'source next visitor not blocked by stale lookup');
    assert.equal(await first.evaluate('window.qaKeys.size'), 4); assert.equal(await second.evaluate('window.qaKeys.size'), 0);
    evidence.push({case:'stale-query-does-not-block-next-visitor', sameActorNativeTabs:true, queryRetained:true, nextChargeSucceeded:true, newKeysOnlyForManualCashCommands:true});
    await first.close(); await second.close();
  }
  {
    const p = await page();
    await p.evaluate(`(() => { const e=document.querySelector('#management-event'); e.value='00000001-0000-4000-8000-000000000002'; e.dispatchEvent(new Event('change',{bubbles:true})); })()`);
    await p.wait(`document.querySelector('.mg-reception .mg-event-name')?.textContent==='みなと文化祭'`, 'Minato event selected');
    await p.prepare(); await p.wait(`!!${p.button('最終拒否と未受領を確認して続ける')}`, 'EVENT stop final rejection');
    assert.equal(await p.evaluate(`!!document.querySelector('#charge-resource-title')`), false);
    assert.equal(await p.evaluate(`document.body.innerText.includes('イベント全体の緊急停止中')`), true);
    await p.screenshot('minato-suspended-1280.png');
    await p.click('最終拒否と未受領を確認して続ける');
    evidence.push({case:'minato-event-suspension', noPreparationOrCredit:true, finalInvalidState:true}); await p.close();
  }
  {
    const p = await page(320);
    // Isolated actual React mount/unmount with a retained synthetic server, not a hard reload/persistence substitute.
    await p.evaluate(`(async () => {
      const urls=performance.getEntriesByType('resource').map(e=>e.name);
      const reactUrl=urls.find(u=>new URL(u).pathname.endsWith('/react.js')), domUrl=urls.find(u=>u.includes('react-dom_client.js'));
      if(!reactUrl||!domUrl) throw new Error('React runtime not found');
      const reactModule=await import(reactUrl), domModule=await import(domUrl);
      const React=reactModule.default??reactModule, DOM=domModule.default??domModule;
      const {createChargeFixture}=await import('/src/features/management/chargeFixture.ts');
      const {createChargeController}=await import('/src/features/management/chargeState.ts');
      const {createChargeRecovery,browserChargeLease}=await import('/src/features/management/chargeRecovery.ts');
      const {ReceptionChargePage}=await import('/src/features/management/pages/ReceptionCharge.tsx');
      const {events,eventIds}=await import('/src/features/management/fixtures.ts');
      const actorId='00000004-0000-4000-8000-000000000999', access=()=>({authority:{accountId:actorId,ownedEventIds:[eventIds[0]],grants:[]},authenticated:true,businessMfa:true,online:true,currentRevision:true});
      const fixture=createChargeFixture(access), storage={getItem:k=>localStorage.getItem(k),setItem:(k,v)=>localStorage.setItem(k,v),removeItem:k=>localStorage.removeItem(k),keys:()=>Object.keys(localStorage)};
      let c, lease, root; const host=document.createElement('div'); document.querySelector('#root').remove(); document.body.append(host);
      const actor={fixture,access,controller:()=>c,getSnapshot:()=>({locked:c.getSnapshot().locked}),subscribe:()=>()=>{},revalidate:()=>c.revalidate(),setScenario:s=>fixture.setScenario(s),dispose:()=>{}};
      const create=()=>{lease=browserChargeLease(actorId);c=createChargeController({actorId,eventId:eventIds[0],adapter:fixture.adapter,access,recovery:createChargeRecovery(actorId,storage,lease.held),lease});};
      const mount=()=>{root=DOM.createRoot(host);root.render(React.createElement('div',{className:'management-demo'},React.createElement('p',null,'QA: controller再生成・fixture正本保持'),React.createElement(ReceptionChargePage,{event:events[0],actor})));};
      create(); c.edit(await fixture.issueFixtureToken(eventIds[0]),'1000');await c.resolve();await c.prepare();mount();
      window.qaRuntime={fixture,state:()=>c.getSnapshot(),restore:()=>{root.unmount();lease.release();create();mount();}};
    })()`);
    await p.wait(`!!document.querySelector('#charge-resource-title')`, 'isolated prepared page');
    await p.evaluate(`window.qaRuntime.fixture.setScenario('conflict')`); await p.fill('#charge-reason','未受領'); await p.click('未受領の準備を取り消す');
    await p.wait(`window.qaRuntime.state().rejected`, 'permanent cancellation rejection');
    await p.evaluate(`window.qaRuntime.restore()`);
    await p.wait(`!!${p.button('現金未受領を明示確認（最終拒否済み）')}`, 'restored explicit confirmation');
    assert.equal(await p.evaluate(`window.qaRuntime.state().cash`), 'unknown'); await p.screenshot('cancel-rejected-restored-320.png');
    await p.click('現金未受領を明示確認（最終拒否済み）'); await p.wait(`window.qaRuntime.state().cash==='unreceived'`, 'physical nonreceipt explicit');
    await p.click('最終拒否と未受領を確認して続ける'); await p.wait(`window.qaRuntime.state().status==='prepared'`, 'latest preparation restored');
    assert.equal(await p.evaluate(`window.qaRuntime.state().charge.version`), '2');
    assert.equal(await p.evaluate(`window.qaRuntime.fixture.inspect().writes`), 2);
    await p.evaluate(`window.qaRuntime.fixture.setScenario('normal')`); await p.fill('#charge-reason','確認後の明示取消'); await p.click('未受領の準備を取り消す');
    await p.wait(`window.qaRuntime.state().status==='cancelled'`, 'manual cancellation on latest version');
    assert.equal(await p.evaluate(`window.qaRuntime.fixture.inspect().writes`), 3);
    assert.equal(await p.evaluate(`window.qaRuntime.fixture.inspect().transactions.length`), 0);
    evidence.push({case:'cancel-rejected-controller-remount', actualReactUnmount:true, sameMemoryServer:true, hardReloadNotSimulated:true, unknownRequiresExplicitNonreceipt:true, latestVersion:'2', noAutomaticPost:true}); await p.close();
  }
  {
    const first = await page(), second = await page(); await first.scenario('unknown'); await first.prepare();
    const original = (await first.journal()).records[0];
    await second.wait(`!!document.querySelector('#charge-recovery-title')`, 'other tab imports original journal');
    await admin.send('Target.closeTarget', { targetId: first.id }); first.ws.close();
    await second.click('元の要求の結果を照会'); await second.wait(`document.body.innerText.includes('元の要求は結果不明です')`, 'lock release is not noncommit');
    assert.equal((await second.journal()).records[0].key, original.key); assert.equal(await second.evaluate('window.qaKeys.size'), 0);
    await second.reload(); await second.wait(`document.body.innerText.includes('元の要求は結果不明です')`, 'durable journal after source tab closed');
    assert.equal((await second.journal()).records[0].key, original.key);
    assert.equal(await second.evaluate(`!!document.querySelector('#charge-input-title')`), false);
    await second.screenshot('closed-tab-unknown-1280.png');
    assert.deepEqual(first.errors, []); assert.deepEqual(first.apiRequests, []);
    evidence.push({case:'source-tab-closed', originalKeyDurable:true, noReplacementPost:true, releaseNeverMeansNoncommit:true}); await second.close();
  }
  {
    const p = await page(320);
    assert.equal(await p.evaluate(`document.querySelector('#charge-token').autocomplete`), 'off');
    assert.equal(await p.evaluate(`document.querySelector('#charge-amount').inputMode`), 'numeric');
    await p.fill('#charge-token', 'https://example.invalid/not-reception'); await p.click('受付QRを照合');
    await p.wait(`document.body.innerText.includes('不透明tokenだけを入力')`, 'foreign URL rejected');
    assert.equal(await p.evaluate('location.hostname'), '127.0.0.1');
    await p.evaluate(`document.querySelector('.mg-reception details').open=true`); await p.click('DEMO用受付tokenを生成');
    await p.click('受付QRを照合'); await p.wait(`document.body.innerText.includes('受付QRの表示期限まで約')`, 'QR expiry advisory');
    await p.fill('#charge-amount', '0'); assert.equal(await p.evaluate(`${p.button('チャージを準備')}.matches(':disabled')`), true);
    await p.fill('#charge-amount', '01'); assert.equal(await p.evaluate(`${p.button('チャージを準備')}.matches(':disabled')`), true);
    assert.equal(await p.evaluate('window.qaKeys.size'), 0); await p.width();
    evidence.push({case:'qr-input-and-amount', urlNeverOpened:true, numericKeyboard:true, noAutocomplete:true, expiryAdvisory:true, invalidAmountNoPost:true}); await p.close();
  }
  {
    const p = await page(); await p.prepare(); await p.receipt(); await p.scenario('pending'); await p.click('同額のチャージを確定');
    await p.wait(`document.querySelector('.mg-charge-summary .mg-badge').textContent==='元要求を確認中'`, 'pending state');
    assert.equal(await p.evaluate(`document.querySelector('#management-event').disabled`), true);
    await p.wait(`document.querySelector('.mg-charge-summary .mg-badge').textContent==='チャージ成立'`, 'independent worker and GET recovery', 10000);
    assert.equal(await p.evaluate('window.qaKeys.size'), 2); assert.equal((await p.journal()).records.length, 0);
    evidence.push({case:'202-worker-GET-only-recovery', noAutomaticPost:true, twoOriginalKeysOnly:true}); await p.close();
  }
  {
    const p = await page(320); await p.prepare(); await p.receipt(); await p.scenario('mfa-required');
    assert.equal(await p.evaluate(`${p.button('同額のチャージを確定')}.matches(':disabled')`), true);
    await p.click('準備IDで正本を取得'); await p.wait(`document.body.innerText.includes('受領確認済み')`, 'MFA cannot erase cash');
    await p.scenario('offline'); assert.equal(await p.evaluate(`${p.button('準備IDで正本を取得')}.matches(':disabled')`), true);
    await p.scenario('forbidden'); await p.wait(`!document.querySelector('#charge-resource-title')`, 'personal data hidden');
    assert.equal((await p.journal()).records.length, 1); assert.equal(await p.evaluate(`document.querySelector('#management-event').disabled`), true);
    await p.scenario('normal'); await p.click('準備IDで正本を取得'); await p.wait(`!!document.querySelector('#charge-reviewed')`, 'canonical reread after restored authority');
    await p.review(); await p.click('同額のチャージを確定'); await p.wait(`document.querySelector('.mg-charge-summary .mg-badge').textContent==='チャージ成立'`, 'receipt retained after authority restore');
    assert.equal(await p.evaluate('window.qaKeys.size'), 2); await p.screenshot('authority-restore-320.png');
    evidence.push({case:'cash-during-MFA-offline-revocation', mutationsStopped:true, personalDataHidden:true, cashRetained:true, canonicalReadRequired:true}); await p.close();
  }
  {
    const p = await page(); await p.scenario('closed'); await p.prepare();
    await p.wait(`!!${p.button('最終拒否と未受領を確認して続ける')}`, 'final-rejected request recovery');
    assert.equal((await p.journal()).records.length, 1); await p.click('最終拒否と未受領を確認して続ける');
    await p.wait(`!!document.querySelector('#charge-input-title')`, 'explicit rejected acknowledgement');
    assert.equal((await p.journal()).records.length, 0); assert.equal(await p.evaluate('window.qaKeys.size'), 1);
    evidence.push({case:'rejected-unreceived-acknowledgement', explicitOnly:true, noReplacementPost:true}); await p.close();
  }
  {
    const short = await page(320), long = await page();
    await short.scenario('read-short-rate-limited'); await long.scenario('read-rate-limited');
    // Start both GETs before either 429 is observed; otherwise shared wait correctly blocks the second click.
    for (const p of [short,long]) { await p.live(); await p.evaluate(`(()=>{const list=qaLive.fixture.adapter.listCharges;qaLive.fixture.adapter.listCharges=async(...args)=>{await new Promise(resolve=>window.qaParallelRelease=resolve);return list(...args)};})()`); }
    await Promise.all([short.click('担当分の一覧を再取得'), long.click('担当分の一覧を再取得')]);
    for (const p of [short,long]) await p.wait(`typeof qaParallelRelease==='function'`,'both list requests started');
    await Promise.all([short.evaluate('qaParallelRelease()'),long.evaluate('qaParallelRelease()')]);
    await short.wait(`Object.keys(localStorage).filter(k=>k.includes(':wait:')).length===2`,'both independent 429 receipts');
    const values = await short.evaluate(`Object.keys(localStorage).filter(k=>k.includes(':wait:')).map(k=>JSON.parse(localStorage.getItem(k)).seconds).sort()`);
    assert.deepEqual(values, ['30','5']); assert.equal((await short.journal())?.records.length??0, 0);
    await delay(5200);
    for (const p of [short,long]) assert.equal(await p.evaluate(`${p.button('担当分の一覧を再取得')}.disabled`), true);
    assert.equal(await short.evaluate(`Object.keys(localStorage).filter(k=>k.includes(':wait:')).some(k=>JSON.parse(localStorage.getItem(k)).seconds==='30')`), true);
    await short.screenshot('parallel-read-429-320.png');
    evidence.push({case:'parallel-recordless-tabs-429', waitsPreserved:['5','30'], noCashLockOrRecord:true, stillBlockedAfterShortWait:true});
    await short.close(); await long.close();
  }
  {
    const p = await page(320); await p.prepare(); await p.receipt(); await p.scenario('late-rate-limited');
    const started = Date.now(); await p.click('同額のチャージを確定');
    await p.wait(`window.qaWaits.some(w=>w.seconds==='30')&&window.qaWaits.some(w=>w.seconds==='5')`, 'timeout GET 30 then late POST 5', 20000);
    const observations = await p.evaluate('window.qaWaits'); assert.deepEqual(observations.map(w=>w.seconds), ['30','5']);
    assert.equal(await p.evaluate(`${p.button('保持した同じ本文・キーで再試行')}.disabled`), true);
    await delay(5200); assert.equal(await p.evaluate(`${p.button('保持した同じ本文・キーで再試行')}.disabled`), true);
    assert.equal(await p.evaluate('window.qaKeys.size'), 2);
    assert.deepEqual(await p.evaluate(`Object.keys(localStorage).filter(k=>k.includes(':wait:')).map(k=>JSON.parse(localStorage.getItem(k)).seconds).sort()`), ['30','5']);
    await p.screenshot('overlapping-429-320.png');
    await p.wait(`!${p.button('保持した同じ本文・キーで再試行')}.disabled`, 'longest native deadline', 35000);
    const getWaitElapsed = await p.evaluate(`performance.now()-window.qaWaits[0].observed`);
    assert.ok(getWaitElapsed>=30000); assert.equal(await p.evaluate('window.qaKeys.size'), 2);
    await p.click('保持した同じ本文・キーで再試行'); await p.wait(`document.querySelector('.mg-charge-summary .mg-badge').textContent==='チャージ成立'`, 'original key after maximum wait');
    assert.equal(await p.evaluate('window.qaKeys.size'), 2);
    evidence.push({case:'native-timeout-GET30-late-POST5', totalMs:Date.now()-started, getWaitMs:getWaitElapsed, responseOrder:['GET30','POST5'], blockedBeyondPost5:true, sameOriginalKey:true, noAutomaticPost:true}); await p.close();
  }
  {
    const p=await page(320); await p.prepare(); await p.receipt(); await p.live(); const before=await p.journal();
    await p.evaluate(`(async()=>{ const {c,fixture,eventId}=qaLive, charge=c.getSnapshot().charge; await fixture.adapter.cancelUnreceivedCharge(eventId,charge.charge_id,{expected_version:charge.version,cash_not_received_confirmed:true,reason:'別端末の取消を模擬'},'remote-cancel'); await c.refresh(); })()`);
    await p.wait(`qaLive.c.getSnapshot().cashConflict`, 'physical receipt conflicts with unreceived cancellation');
    await p.evaluate(`qaLive.c.another()`); assert.equal(await p.evaluate(`qaLive.c.getSnapshot().cash`),'received');
    assert.equal(await p.evaluate(`qaLive.c.getSnapshot().charge.status`),'CANCELLED'); assert.deepEqual(await p.journal(),before);
    assert.equal(await p.evaluate(`!!${p.button('次の受付へ')}`),false); await p.width(); await p.screenshot('cash-conflict-320.png');
    evidence.push({case:'R1-received-cash-canonical-cancel-conflict',canonicalStatusUnchanged:true,receiptAndOriginalKeyRetained:true,newReceptionStopped:true,noReturnOrNewCharge:true}); await p.close();
  }
  {
    const p=await page(); await p.prepare(); await p.review(); await p.live();
    // A separate device's command is queued on the same synthetic server, then commits during native offline.
    await p.evaluate(`(async()=>{const {fixture,c,eventId}=qaLive, charge=c.getSnapshot().charge; fixture.setScenario('pending'); try {await fixture.adapter.cancelUnreceivedCharge(eventId,charge.charge_id,{expected_version:charge.version,cash_not_received_confirmed:true,reason:'別端末の取消を模擬'},'remote-cancel');} catch(e){if(e.status!==202)throw e;} })()`);
    await p.offline(true); await p.wait(`qaLive.fixture.inspect().charges[0].status==='CANCELLED'`, 'remote cancellation commits while client offline',5000);
    const reads=await p.evaluate(`qaLive.fixture.inspect().resourceReads`);
    assert.equal(await p.evaluate(`qaLive.c.getSnapshot().canonicalRequired`),true);
    await p.offline(false); await p.wait(`qaLive.c.getSnapshot().charge?.status==='CANCELLED'&&!qaLive.c.getSnapshot().canonicalRequired`, 'native reconnect canonical read');
    assert.ok(await p.evaluate(`qaLive.fixture.inspect().resourceReads`)>reads);
    await p.evaluate(`qaLive.c.review(true);void qaLive.c.observeCash('received')`); assert.equal(await p.evaluate(`qaLive.c.getSnapshot().cash`),'unreceived');
    await p.screenshot('reconnect-cancelled-1280.png');
    evidence.push({case:'R2-native-reconnect-after-remote-cancel',remoteCommitWhileOffline:true,canonicalGetOnReconnect:true,staleReceiptPrevented:true}); await p.close();
  }
  {
    const p=await page(320); await p.prepare(); await p.review(); await p.live();
    const blank=(await admin.send('Target.createTarget',{url:'about:blank'})).targetId;
    await p.wait(`document.hidden&&qaLive.c.getSnapshot().canonicalRequired`, 'background invalidates canonical proof');
    await p.evaluate(`(async()=>{const {fixture,c,eventId}=qaLive,charge=c.getSnapshot().charge;await fixture.adapter.cancelUnreceivedCharge(eventId,charge.charge_id,{expected_version:charge.version,cash_not_received_confirmed:true,reason:'別端末'},'remote-cancel'); const get=fixture.adapter.getCharge;fixture.adapter.getCharge=async(...args)=>{const response=await get(...args);await new Promise(resolve=>window.qaReleaseCanonical=resolve);return response;};})()`);
    await p.send('Page.bringToFront'); await p.wait(`typeof qaReleaseCanonical==='function'`, 'foreground starts current charge GET');
    await p.evaluate(`qaLive.c.review(true);void qaLive.c.observeCash('received')`);
    assert.equal(await p.evaluate(`qaLive.c.getSnapshot().cash`),'unreceived'); assert.equal(await p.evaluate(`document.querySelector('#charge-reviewed').matches(':disabled')`),true);
    await p.screenshot('foreground-read-pending-320.png'); await p.evaluate(`qaReleaseCanonical()`);
    await p.wait(`qaLive.c.getSnapshot().charge?.status==='CANCELLED'&&!qaLive.c.getSnapshot().canonicalRequired`, 'foreground current cancellation applied');
    await admin.send('Target.closeTarget',{targetId:blank});
    evidence.push({case:'R2-foreground-get-in-flight',nativeVisibility:true,cashHandlersAndFieldsStoppedDuringGet:true,currentCancellationApplied:true}); await p.close();
  }
  {
    const p=await page(); await p.prepare(); await p.live();
    await p.evaluate(`(async()=>{const {ManagementReadError}=await import('/src/features/management/adapter.ts'); const get=qaLive.fixture.adapter.getCharge;window.qaRestoreGet=()=>{qaLive.fixture.adapter.getCharge=get};qaLive.fixture.adapter.getCharge=async()=>{throw new ManagementReadError(503,{code:'DEPENDENCY_UNAVAILABLE',message:'正本取得503を模擬',request_id:'qa',retryable:true})};})()`);
    await p.offline(true); await p.offline(false); await p.wait(`qaLive.c.getSnapshot().canonicalRequired&&!qaLive.c.getSnapshot().busy`, 'failed reconnect stops cash work');
    await p.evaluate(`qaLive.c.review(true);void qaLive.c.observeCash('received')`); assert.equal(await p.evaluate(`qaLive.c.getSnapshot().cash`),'unreceived');
    await p.evaluate(`qaRestoreGet()`); await p.click('準備IDで正本を取得'); await p.receipt(); await p.click('同額のチャージを確定');
    await p.wait(`qaLive.c.getSnapshot().status==='succeeded'`, 'valid canonical GET permits reviewed cash work');
    evidence.push({case:'R2-reconnect-503-and-recovery',failedReadNeverPermitsCash:true,manualCanonicalReadRequired:true,normalCompletionAfterReview:true}); await p.close();
  }
  {
    const p=await page(320); await p.prepare(); await p.receipt(); await p.live(); await p.scenario('pending'); await p.click('同額のチャージを確定');
    await p.offline(true); const before=await p.evaluate(`qaLive.fixture.inspect().resultReads`);
    await p.wait(`qaLive.fixture.inspect().transactions.length===1`, 'accepted completion worker runs offline',5000);
    assert.equal(await p.evaluate(`qaLive.fixture.inspect().resultReads`),before);
    await p.offline(false); await p.wait(`qaLive.c.getSnapshot().status==='succeeded'`, 'original key GET after reconnect');
    assert.equal(await p.evaluate(`qaLive.fixture.inspect().transactions.length`),1); assert.equal(await p.evaluate(`qaLive.fixture.inspect().writes`),2);
    assert.equal(await p.evaluate('window.qaKeys.size'),2); await p.screenshot('pending-offline-recovered-320.png');
    evidence.push({case:'R3-native-offline-after-202',serverSettledWithoutClientReads:true,originalKeyRecovery:true,oneCreditAndTransaction:true,noAutomaticPost:true}); await p.close();
  }
  {
    const p=await page(); await p.prepare(); await p.live(); await p.scenario('conflict'); await p.fill('#charge-reason','未受領'); await p.click('未受領の準備を取り消す');
    await p.wait(`qaLive.c.getSnapshot().rejected&&qaLive.c.getSnapshot().canAcknowledgeRejection`, 'final cancel rejection'); const before=await p.journal();
    const reads=await p.evaluate(`qaLive.fixture.inspect().resourceReads`);
    await p.scenario('auth-required'); assert.equal(await p.evaluate(`!!document.querySelector('#charge-resource-title')`),false);
    assert.equal(await p.evaluate(`!!${p.button('最終拒否と未受領を確認して続ける')}`),false);
    await p.scenario('normal'); await p.wait(`qaLive.c.getSnapshot().canAcknowledgeRejection`, 'login recovery rereads key and canonical');
    assert.ok(await p.evaluate(`qaLive.fixture.inspect().resourceReads`)>reads);
    await p.click('最終拒否と未受領を確認して続ける');
    assert.equal(await p.evaluate(`qaLive.c.getSnapshot().status`),'prepared'); assert.equal((await p.journal()).records[0].chargeId,before.records[0].chargeId);
    assert.equal(await p.evaluate(`qaLive.c.getSnapshot().charge.version`),'2'); assert.equal(await p.evaluate(`qaLive.fixture.inspect().writes`),2);
    await p.screenshot('cancel-rejected-login-recovery-1280.png');
    evidence.push({case:'R4-cancel-rejected-session-loss-restoration',personalDataHidden:true,oldProofInvalidated:true,samePreparationLatestVersion:true,journalRetained:true,noAutomaticPost:true}); await p.close();
  }
  {
    const p=await page(); await p.evaluate(`(()=>{const e=document.querySelector('#management-event');e.value='00000001-0000-4000-8000-000000000003';e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await p.wait(`document.querySelector('.mg-reception .mg-event-name')?.textContent==='秋のマーケット'`,'draft event selected'); await p.prepare(); await p.live();
    await p.wait(`qaLive.c.getSnapshot().rejected`,'DRAFT final rejection'); assert.equal(await p.evaluate(`qaLive.fixture.inspect().charges.length`),0);
    await p.screenshot('draft-charge-refused-1280.png'); evidence.push({case:'R5-draft-event',preparationRefused:true,noCreditOrTransaction:true}); await p.close();
  }
  {
    const p=await page(); await p.click('イベント設定'); await p.wait(`!!document.querySelector('#guide-hosting_window-ends_at')`,'M02 guide form');
    await p.fill('#guide-hosting_window-ends_at','2026-10-17T18:00'); await p.fill('#guide-reason','チャージ受付の延長に合わせる'); await p.click('案内設定を保存');
    await p.wait(`document.querySelector('#m02-guide-panel .mg-settings-save-state')?.textContent.includes('保存済み')`,'actual M02 guide save');
    await p.click('業務設定'); await p.wait(`!!document.querySelector('#settings-charge_window-ends_at')`,'M02 charge period form');
    await p.fill('#settings-charge_window-ends_at','2026-10-17T18:00'); await p.fill('#settings-reason','受付期間を延長'); await p.click('業務設定を保存');
    await p.wait(`document.querySelector('#m02-settings-panel .mg-settings-save-state')?.textContent.includes('保存済み')`,'actual M02 committed period');
    await p.click('受付'); await p.live(); await p.evaluate(`qaLive.fixture.advanceTime(Date.parse('2026-10-16T11:00:00Z')-Date.parse(qaLive.fixture.serverTime()))`);
    await p.prepare(); await p.receipt(); await p.click('同額のチャージを確定'); await p.wait(`qaLive.c.getSnapshot().status==='succeeded'`,'saved M02 period used after original end');
    assert.equal(await p.evaluate(`qaLive.fixture.inspect().transactions.length`),1); await p.screenshot('m02-saved-period-used-1280.png');
    evidence.push({case:'R6-real-M02-save-to-M04',actualGuideAndSettingsUiSaves:true,endJst:'2026-10-17 18:00',serverJst:'2026-10-16 20:00',clockOnlyAdvanced:true,noSettingsReplacementInScript:true,chargeSucceeded:true}); await p.close();
  }
  }
  if (process.env.FESPAY_BROWSER_ONLY_70 !== '1') {
    const p=await page(320); await p.scenario('rate-limited'); await p.prepare(); await p.live(); const original=await p.journal();
    await p.offline(true); await p.offline(false);
    assert.equal(await p.evaluate(`qaLive.c.getSnapshot().canonicalRequired`),true);
    assert.equal(await p.evaluate(`${p.button('保持した同じ本文・キーで再試行')}.disabled`),true);
    await p.wait(`qaLive.c.getSnapshot().retryAt===undefined`,'original prepare 429 deadline',35000);
    await p.click('元の要求の結果を照会'); await p.wait(`qaLive.c.getSnapshot().retryOriginalAllowed`,'UNKNOWN permits only retained 429 original');
    const waited=await p.evaluate(`performance.now()-window.qaWaits[0].observed`); assert.ok(waited>=30000);
    assert.equal(await p.evaluate(`qaLive.c.getSnapshot().canonicalRequired`),true); assert.equal(await p.evaluate(`qaLive.fixture.inspect().writes`),1);
    assert.equal(await p.evaluate(`${p.button('保持した同じ本文・キーで再試行')}.disabled`),false); await p.width(); await p.screenshot('prepare-429-reconnected-retry-320.png');
    await p.click('保持した同じ本文・キーで再試行'); await p.wait(`qaLive.c.getSnapshot().status==='prepared'`,'manual fixed prepare accepted');
    assert.equal((await p.journal()).records[0].key,original.records[0].key); assert.equal(await p.evaluate('window.qaKeys.size'),1);
    assert.equal(await p.evaluate(`qaLive.fixture.inspect().writes`),2); assert.equal(await p.evaluate(`qaLive.fixture.inspect().transactions.length`),0);
    evidence.push({case:'prepare-429-reconnect-UNKNOWN-manual-retry',nativeOfflineOnline:true,waitedMs:waited,canonicalRequiredRetainedUntilResource:true,noAutomaticPost:true,sameOriginalKey:true,fixedBodyCoveredByControllerTests:true,onePreparationNoCredit:true}); await p.close();
  }
  if (process.env.FESPAY_BROWSER_ONLY_RETRY !== '1') await verifyIssue70();
  const browser = await admin.send('Browser.getVersion');
  await writeFile(resolve(out, 'results.json'), JSON.stringify({ browser, evidence }, null, 2)); console.log(JSON.stringify({ browser, evidence }, null, 2));
} finally {
  if (admin?.ws.readyState === 1) { try { await admin.send('Browser.close'); } catch {} }
  for (const p of connections) p.ws.close(); chrome.kill();
}

async function verifyIssue70() {
  {
    const p = await page(); await p.prepare(); await p.live(); await p.receipt(); await p.click('同額のチャージを確定');
    await p.wait(`qaLive.c.getSnapshot().status === 'succeeded'`, 'first visitor charged');
    await p.click('成立時刻を取得');
    await p.evaluate(`(async () => {
      const {fixture, eventId} = qaLive;
      const token = await fixture.issueFixtureToken(eventId, 'RECEPTION_IDENTITY', {account_id:'fixture-B', display_name:'来場者B', verification_code:'B-700'});
      window.qaB = await fixture.adapter.prepareCharge(eventId, {identity_token:token, amount:'700'}, crypto.randomUUID());
    })()`);
    await p.click('担当分の一覧を再取得');
    await p.wait(`!!${p.button('この準備の正本を確認')}`, 'second visitor listed');
    await p.evaluate(`qaLive.fixture.adapter.cancelUnreceivedCharge(qaLive.eventId, qaB.charge_id, {expected_version:qaB.version, cash_not_received_confirmed:true, reason:'別端末の未受領取消'}, crypto.randomUUID()).then(() => true)`);
    await p.click('この準備の正本を確認');
    assert.ok(await p.evaluate(`qaLive.c.getSnapshot().charge.charge_id === qaB.charge_id && qaLive.c.getSnapshot().status === 'cancelled' && qaLive.c.getSnapshot().cash === 'unknown' && !qaLive.c.getSnapshot().cashConflict && !qaLive.c.getSnapshot().transaction`));
    await p.click('次の受付へ');
    assert.equal(await p.evaluate('qaLive.fixture.inspect().transactions.length'), 1);
    evidence.push({case:'issue70-R1-next-listed-visitor', samePreparationAsRemoteCancel:true, terminalCash:'unknown', nextReception:true, transactions:1});
    await p.close();
  }
  {
    const p = await page(); await p.live();
    await p.evaluate(`(async () => {
      const {fixture, eventId, c} = qaLive, resolve = fixture.adapter.resolveQrToken;
      c.edit(await fixture.issueFixtureToken(eventId), '1000');
      fixture.adapter.resolveQrToken = async body => {
        const result = await resolve(body); await new Promise(done => window.qaReleaseQr = done); return result;
      };
      void c.resolve();
    })()`);
    await p.wait('!!window.qaReleaseQr', 'QR response held'); await p.scenario('auth-required'); await p.scenario('normal');
    await p.evaluate('qaReleaseQr()'); await p.wait('!qaLive.c.getSnapshot().busy', 'old QR returned');
    assert.ok(await p.evaluate(`!qaLive.c.getSnapshot().target && !qaLive.c.getSnapshot().token && ${p.button('チャージを準備')}.matches(':disabled')`));
    await p.evaluate('qaLive.c.prepare()'); assert.equal(await p.evaluate('qaLive.fixture.inspect().writes'), 0);
    evidence.push({case:'issue70-R2-old-session-QR', staleTargetHidden:true, preparePosts:0}); await p.close();
  }
  {
    const p = await page(); await p.live();
    await p.evaluate(`(async () => {
      const {createChargeRecovery} = await import('/src/features/management/chargeRecovery.ts');
      const {actor,eventId,fixture} = qaLive;
      const journal = createChargeRecovery(actor.access().authority.accountId, {
        getItem:k=>localStorage.getItem(k), setItem:(k,v)=>localStorage.setItem(k,v),
        removeItem:k=>localStorage.removeItem(k), keys:()=>Object.keys(localStorage)
      });
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function(k,v) {
        set.call(this,k,v);
        if (k.startsWith('fespay:m04:') && JSON.parse(v).records?.[0]?.operation === 'prepareCharge') {
          Storage.prototype.setItem = set; journal.addWait(eventId,'3');
        }
      };
      const post = fixture.adapter.prepareCharge;
      fixture.adapter.prepareCharge = (...args) => {
        window.qaExactPrepare = args[1].identity_token === window.qaOriginalToken && args[1].amount === '700' && args[2] === window.qaOriginalKey;
        return post(...args);
      };
    })()`);
    await p.prepare('700'); const original = (await p.journal()).records[0];
    await p.evaluate(`window.qaOriginalToken=qaLive.c.getSnapshot().token;window.qaOriginalKey=${JSON.stringify(original.key)}`);
    await p.offline(true); await p.offline(false);
    await p.wait('qaLive.c.getSnapshot().retryAt === undefined', 'shared wait elapsed');
    await p.click('元の要求の結果を照会'); await p.wait('qaLive.c.getSnapshot().retryOriginalAllowed', 'manual first send ready');
    assert.equal(await p.evaluate('qaLive.fixture.inspect().writes'), 0);
    await p.click('保持した同じ本文・キーで再試行'); await p.wait(`qaLive.c.getSnapshot().status === 'prepared'`, 'one manual POST');
    assert.ok(await p.evaluate('qaExactPrepare')); assert.equal(await p.evaluate('qaLive.fixture.inspect().writes'), 1);
    evidence.push({case:'issue70-R3-withheld-first-POST', sharedWaitInjectedAtJournalWrite:true, postsBeforeManual:0, postsAfterManual:1, sameBodyAndKey:true}); await p.close();
  }
  {
    const p = await page(); await p.prepare(); await p.receipt(); await p.live(); await p.scenario('pending');
    await p.evaluate(`(async () => {
      const {ManagementReadError} = await import('/src/features/management/adapter.ts');
      const a=qaLive.fixture.adapter, complete=a.completeCharge, get=a.getMyTransactionResultByKey;
      window.qaGetKeys=[];
      a.completeCharge=async (...args) => {
        try {await complete(...args);} catch(e) {if(e.status !== 202) throw e;}
        const pending=await get(args[0],'completeCharge',args[3]);
        if(pending.status !== 'PENDING') throw new Error('missing fixture PENDING');
        a.getMyTransactionResultByKey=async (...query) => {
          qaGetKeys.push(query[2]); return qaGetKeys.length===1 ? pending : get(...query);
        };
        await new Promise(done => window.qaReleasePost=done);
        throw new ManagementReadError(429,{code:'RATE_LIMITED',message:'late',request_id:'fixture',retryable:true},'2');
      };
    })()`);
    await p.click('同額のチャージを確定'); const original = (await p.journal()).records[0];
    await p.wait(`qaLive.c.getSnapshot().message.includes('元の要求は処理中')`, 'automatic PENDING after timeout', 18000);
    await p.evaluate('qaReleasePost()'); await p.wait('qaLive.c.getSnapshot().retryAt !== undefined', 'late 429');
    await p.wait(`qaLive.c.getSnapshot().status === 'succeeded'`, 'automatic GET resumes');
    assert.deepEqual(await p.evaluate('qaGetKeys'), [original.key, original.key]);
    assert.equal(await p.evaluate('qaLive.fixture.inspect().writes'), 2);
    assert.equal(await p.evaluate('qaLive.fixture.inspect().transactions.length'), 1);
    evidence.push({case:'issue70-R4-PENDING-late-429', sameKeyPolls:2, preparePosts:1, completePosts:1, transactions:1}); await p.close();
  }
  {
    const p = await page(); await p.prepare(); await p.receipt(); await p.live(); await p.click('同額のチャージを確定');
    await p.wait(`qaLive.c.getSnapshot().status === 'succeeded'`, 'settled charge');
    assert.equal((await p.journal()).records.length, 0);
    await p.evaluate(`(async () => {
      const {ManagementReadError}=await import('/src/features/management/adapter.ts');
      const a=qaLive.fixture.adapter, get=a.getCharge; window.qaIds=[];
      a.getCharge=(...args)=>{qaIds.push(args[1]); if(qaIds.length === 1) throw new ManagementReadError(503,{code:'DEPENDENCY_UNAVAILABLE',message:'reconnect',request_id:'fixture',retryable:true}); return get(...args);};
    })()`);
    await p.offline(true); await p.offline(false); await p.wait('qaIds.length === 1 && !qaLive.c.getSnapshot().busy', 'failed canonical read');
    assert.ok(await p.evaluate(`${p.button('次の受付へ')}.disabled`));
    await p.click('準備IDで正本を取得'); await p.click('成立時刻を取得');
    assert.ok(await p.evaluate(`qaIds.length===2 && qaIds.every(id=>id===qaLive.c.getSnapshot().charge.charge_id) && qaLive.c.getSnapshot().transaction.transaction_id===qaLive.c.getSnapshot().charge.transaction_id`));
    await p.click('次の受付へ'); await p.wait(`!!document.querySelector('#charge-input-title')`, 'same screen next visitor');
    assert.equal(await p.evaluate('qaLive.fixture.inspect().writes'), 2);
    assert.equal(await p.evaluate('qaLive.fixture.inspect().transactions.length'), 1);
    evidence.push({case:'issue70-R5-retry-terminal-GET', sameChargeReads:2, transactionMatched:true, nextReception:true, completePosts:1, transactions:1}); await p.close();
  }
  {
    const p = await page();
    const settings = value => p.evaluate(`(() => {
      const selector = document.querySelector('#management-settings-scenario');
      if (selector.disabled) throw new Error('M02 fault selector disabled');
      selector.value = ${JSON.stringify(value)}; selector.dispatchEvent(new Event('change', {bubbles:true}));
    })()`);
    await settings('load-error'); await p.prepare(); await p.live();
    await p.wait(`qaLive.c.getSnapshot().message.includes('処理中です')`, 'same prepare key is pending');
    const original = (await p.journal()).records[0];
    assert.ok(await p.evaluate(`document.querySelector('#management-event').disabled && document.querySelector('#management-profile').disabled`));
    await settings('success');
    await p.wait(`qaLive.c.getSnapshot().status === 'prepared'`, 'same prepare operation recovered');
    const record = (await p.journal()).records[0];
    assert.equal(record.key, original.key);
    assert.equal(record.chargeId, await p.evaluate(`qaLive.c.getSnapshot().charge.charge_id`));
    assert.equal(await p.evaluate('qaLive.fixture.inspect().writes'), 1);
    assert.equal(await p.evaluate('qaLive.fixture.inspect().transactions.length'), 0);
    evidence.push({case:'issue70-R6-clear-M02-fault', sameKey:true, contextLocked:true, preparePosts:1, transactions:0});
    await p.close();
  }
}
