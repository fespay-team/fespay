import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const url = new URL(process.env.FESPAY_DEMO_URL ?? 'http://127.0.0.1:5186/management-demo.html');
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.pathname === '/management-demo.html');
const output = resolve(process.env.FESPAY_BROWSER_OUTPUT ?? 'outputs/m06-browser');
await mkdir(output, { recursive: true });
const profile = await mkdtemp(join(output, 'profile-'));
const executable = process.env.FESPAY_CHROME_PATH ?? (process.platform === 'win32'
  ? join(process.env.ProgramFiles, 'Google/Chrome/Application/chrome.exe')
  : process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
const chrome = spawn(executable, ['--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
  '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check', '--disable-background-networking', 'about:blank'],
{ windowsHide: true, stdio: 'ignore' });
let launchError;
chrome.on('error', error => { launchError = error; });
const evidence = [], errors = [], consoleErrors = [], requests = [];
let sessionId;
let confirmedWrites = 0;
let ws;
try {
  let port;
  for (let i = 0; i < 100 && !port; i++) {
    if (launchError) throw launchError;
    try { port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]); }
    catch { await sleep(100); }
  }
  assert.ok(port, 'Chrome DevTools port');
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  ws = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails);
    if (m.method === 'Network.requestWillBeSent' && new URL(m.params.request.url).pathname.startsWith('/v1/')) requests.push(m.params.request.url);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') consoleErrors.push(m.params.args.map(a => a.value ?? a.description));
    const reply = pending.get(m.id);
    if (reply) { pending.delete(m.id); reply(m); }
  };
  function send(method, params = {}) {
    return new Promise((ok, fail) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); fail(new Error(method + ' timed out')); }, 10000);
      pending.set(id, m => { clearTimeout(timer); if (m.error) fail(new Error(m.error.message)); else ok(m.result); });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  async function evaluate(expression) {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  async function wait(expression) {
    for (let i = 0; i < 120; i++) { if (await evaluate(`Boolean(${expression})`)) return; await sleep(75); }
    throw new Error(expression + '\n' + await evaluate('document.body.innerText'));
  }
  const button = label => `[...document.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(label)})`;
  async function click(label) {
    await wait(`${button(label)} && !${button(label)}.disabled`);
    await evaluate(`${button(label)}.click()`);
    if (label === '変更を確定' || label === '同じ内容で再試行' || label === '更新を確認して元の要求を再開') confirmedWrites++;
  }
  async function select(id, value) {
    const el = `document.getElementById(${JSON.stringify(id)})`;
    for (let i = 0; i < 120; i++) {
      if (await evaluate(`(()=>{const e=${el};if(!e||e.disabled||![...e.options].some(o=>o.value===${JSON.stringify(value)}))return false;e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}));return true})()`)) return;
      await sleep(75);
    }
    throw new Error('select unavailable: ' + id + '=' + value);
  }
  const has = value => `document.body.innerText.includes(${JSON.stringify(value)})`;
  const selector = css => `document.querySelector(${JSON.stringify(css)})`;
  const shop = n => '00000002-0000-4000-8000-' + String(n).padStart(12, '0');
  const chooseShop = n => select('management-shop', shop(n));
  const scenario = value => select('management-product-scenario', value);
  const actor = value => select('management-profile', value);
  const pageWidth = width => send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
  async function screenshot(name) {
    await writeFile(join(output, name + '.png'), Buffer.from((await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true })).data, 'base64'));
  }
  const search = async value => {
    await evaluate(`{const el=document.querySelector('#m06-search');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));}`);
  };
  await send('Page.enable'); await send('Network.enable'); await send('Runtime.enable');
  await pageWidth(1280);
  await send('Page.navigate', { url: url.href });
  await wait(selector('#management-shop'));
  assert.ok(!await evaluate(button('商品・在庫')));
  await chooseShop(1); await click('商品・在庫'); await wait(has('参考販売可能数'));
  assert.ok(await evaluate(has('売切れ')));
  await screenshot('catalog-1280');
  await click('あおぞら食堂の季節の焼きそば'); await wait(has('在庫確認時刻'));
  assert.deepEqual(await evaluate(`[...document.querySelector('[aria-label="在庫情報"]').querySelectorAll('dd')].slice(0,4).map(d=>d.textContent)`), ['10個','3個','7個','14']);
  assert.ok(await evaluate(has('8個')));
  evidence.push('主催者の商品詳細と独立した在庫応答');
  await click('商品一覧に戻る'); await click('あおぞら食堂の焼きたてパン'); await wait(has('在庫管理対象外です。'));
  assert.ok(!await evaluate(selector('[aria-label="在庫情報"]')));
  await click('商品一覧に戻る'); await click('次のページ'); await wait(has('アーカイブ済み'));
  await pageWidth(320); await evaluate("document.documentElement.style.fontSize='200%'");
  const price = '987654321098765432109876543210';
  assert.ok(await evaluate(has(BigInt(price).toLocaleString('ja-JP') + '円')));
  assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth'));
  await screenshot('catalog-320-200');
  await send('Page.bringToFront');
  await evaluate(`document.querySelector('.mg-products .mg-shop-card button').focus()`);
  assert.ok(await evaluate("document.activeElement.matches('.mg-products .mg-shop-card button')"));
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',text:'\r'});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter'});
  await wait(selector('[aria-label="商品詳細"]')); await click('商品一覧に戻る');
  await search('該当商品なし'); await wait(has('該当する商品がありません'));
  evidence.push('ページング・空検索・対象外と0・320px/200%・キーボード');
  await search('あおぞら食堂'); await wait(has('あおぞら食堂の季節の焼きそば'));
  // Advance only the fixture's monotonic clock beyond the 30-minute cursor lifetime.
  await evaluate("performance.now = () => Performance.prototype.now.call(performance) + 31 * 60000");
  try {
    await click('次のページ'); await wait(has('HTTP 422'));
    await click('最初のページに戻る'); await wait(has('あおぞら食堂の季節の焼きそば'));
    assert.equal(await evaluate("document.getElementById('m06-search').value"), 'あおぞら食堂');
    assert.ok(await evaluate(`${button('前のページ')}.disabled`));
  } finally {
    await evaluate('delete performance.now');
  }
  evidence.push('期限切れカーソルから検索条件を保って先頭へ復帰');
  await pageWidth(1280); await evaluate("document.documentElement.style.fontSize='100%'");
  await scenario('slow'); await wait(selector('#m06-search')); await search('焼きそば'); await search('ソーダ');
  await wait(has('あおぞら食堂の抹茶ソーダ')); assert.ok(!await evaluate(has('あおぞら食堂の季節の焼きそば')));
  await click('あおぞら食堂の抹茶ソーダ'); await chooseShop(2);
  await wait(has('ドリンクスタンドの季節の焼きそば')); await sleep(800);
  assert.ok(!await evaluate(has('あおぞら食堂の抹茶ソーダ')));
  await search('ソーダ'); await actor('stock-manager'); await chooseShop(1); await click('商品・在庫');
  await wait(has('業務商品一覧を取得できません')); await sleep(800); assert.ok(!await evaluate(selector('#m06-search')));
  await screenshot('inventory-only');
  evidence.push('遅延検索・詳細の店舗切替・担当者切替・在庫専任案内');
  await actor('catalog-operator'); await chooseShop(2); await click('商品・在庫'); await wait(has('ドリンクスタンドの季節の焼きそば'));
  await actor('manager'); await chooseShop(1); await click('商品・在庫'); await wait(has('あおぞら食堂の季節の焼きそば'));
  await click('あおぞら食堂の季節の焼きそば');
  await select('management-event','00000001-0000-4000-8000-000000000002');
  await wait("document.getElementById('management-shop').value===''");
  assert.ok(!await evaluate(selector('.mg-products')));
  await chooseShop(4);
  await click('商品・在庫'); await wait(has('みなとカフェの季節の焼きそば'));
  assert.ok(!await evaluate(has('あおぞら食堂の季節の焼きそば')));
  await actor('cashier'); await chooseShop(1); assert.ok(!await evaluate(button('商品・在庫')));
  await actor('revoked'); await wait(has('管理できるイベントがありません')); assert.ok(!await evaluate(selector('.mg-products')));
  evidence.push('イベント運営・商品専任・会計専任・権限失効');
  await actor('owner'); await chooseShop(1); await click('商品・在庫');
  for (const code of ['401','403','404','422','500','503']) {
    await scenario(code); await wait(has('HTTP ' + code)); assert.ok(!await evaluate(selector('.mg-products .mg-shop-card')));
  }
  await scenario('offline'); await wait(has('通信できません'));
  await scenario('normal'); await wait(has('あおぞら食堂の季節の焼きそば'));
  const network = offline => send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await network(true); await wait(has('接続が戻ると商品情報を再取得します'));
  assert.ok(!await evaluate(selector('.mg-products .mg-shop-card')));
  await network(false); await wait(has('あおぞら食堂の季節の焼きそば'));
  await scenario('429'); await wait(has('HTTP 429'));
  const start = performance.now();
  await scenario('normal'); await chooseShop(2); await wait(has('HTTP 429'));
  assert.ok(await evaluate(`document.querySelector('.mg-products [role=alert] button').disabled`));
  await click('再読み込み'); await wait(has('ドリンクスタンドの季節の焼きそば'));
  assert.ok(performance.now() - start >= 4750);
  evidence.push('読取エラー・通信断・店舗とシナリオをまたぐRetry-After');
  await chooseShop(1); await click('受付'); await wait(selector('#charge-input-title'));
  await evaluate("document.querySelector('.mg-reception details').open=true");
  await click('DEMO用受付tokenを生成'); await wait("document.querySelector('#charge-token')?.value");
  await click('受付QRを照合'); await wait(has('DEMO-1042')); await click('チャージを準備');
  await wait(selector('#charge-resource-title'));
  await evaluate("document.querySelector('#charge-reviewed').click()");
  await click('現金を受領したことを確認'); await wait(has('受領確認済み'));
  const journal = "localStorage.getItem('fespay:m04:v1:00000004-0000-4000-8000-000000000001')";
  const record = await evaluate(journal);
  assert.ok(JSON.parse(record).records.length);
  for (const id of ['management-profile','management-shop','management-event','management-product-scenario']) {
    assert.ok(await evaluate(`document.getElementById('${id}').disabled`));
  }
  assert.ok(await evaluate(`${button('商品・在庫')}.disabled`));
  await evaluate(`${button('商品・在庫')}.click(); const el=document.querySelector('#management-product-scenario'); el.dispatchEvent(new Event('change',{bubbles:true}))`);
  assert.equal(await evaluate(journal), record); assert.ok(await evaluate(has('受領確認済み')));
  await screenshot('m04-locked'); await click('同額のチャージを確定'); await wait(has('チャージ成立'));
  assert.equal(JSON.parse(await evaluate(journal)).records.length, 0);
  await click('商品・在庫'); await wait(has('あおぞら食堂の季節の焼きそば'));
  evidence.push('M04現金受領中のナビ・セレクタロック、元記録保持、確定後のM06復帰');
  const store = "JSON.parse(localStorage.getItem('fespay:m06:fixture:v1'))";
  const writes = () => evaluate(store + '?.writes ?? 0');
  const original = () => evaluate(`Object.values(${store}.tickets).map(({key,digest,operation})=>({key,digest,operation}))[0]`);
  async function field(label, value) {
    const input = `[...document.querySelectorAll('[aria-label="変更内容"] label')].find(l=>l.firstChild.textContent.trim()===${JSON.stringify(label)})?.querySelector('input,textarea,select')`;
    await wait(input);
    await evaluate(`{const e=${input};Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event(e.tagName==='SELECT'?'change':'input',{bubbles:true}));}`);
  }
  const confirm = async () => { await click('変更内容を確認'); await click('変更を確定'); };
  const closeResult = async () => { await wait(has('正本で更新を確認しました')); await click('結果を確認して閉じる'); };
  const name = 'M06更新検証のお茶';
  const openProduct = async () => { await wait(selector('#m06-search')); await search(name); await click(name); };
  assert.equal(await writes(),0);
  await scenario('accepted'); await click('商品を作成');
  await field('商品名', name); await field('価格（円）', '123456789012345678901234567890');
  await pageWidth(320); await evaluate("document.documentElement.style.fontSize='200%'");
  await click('変更内容を確認');
  assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth'));
  await screenshot('create-confirm-320-200'); await click('変更を確定'); await wait(has('PENDING'));
  const created = await original();
  await send('Page.reload'); await actor('owner'); await chooseShop(1); await click('商品・在庫');
  const recoveredCreation = await original(); assert.deepEqual(recoveredCreation, created); await closeResult();
  assert.equal(await writes(),1);
  evidence.push('202後の再読込と元キー照会、30桁価格の作成1回');
  await pageWidth(1280); await openProduct(); await click('商品を編集'); await field('理由','版競合の確認');
  await click('変更内容を確認');
  const peer = await send('Target.createTarget', {url: 'about:blank'});
  const attached = await send('Target.attachToTarget',{targetId:peer.targetId,flatten:true});
  sessionId = attached.sessionId;
  await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
  await send('Page.navigate',{url:url.href}); await actor('manager'); await chooseShop(1); await click('商品・在庫');
  await openProduct(); await click('商品を編集'); await field('価格（円）','600'); await field('販売状態','STOPPED'); await field('理由','価格と販売状態変更');
  await confirm(); await closeResult();
  sessionId = undefined;
  await send('Page.bringToFront'); await click('変更を確定'); await wait(has('VERSION_CONFLICT'));
  assert.ok(await evaluate(has('600円'))); assert.ok(await evaluate(has('123456789012345678901234567890')));
  await screenshot('version-conflict'); await click('結果を確認して閉じる');
  assert.equal(await writes(),3);
  evidence.push('2タブの商品編集、通知後の正本再取得と旧商品版・最新値の比較');
  for (const [kind, value, expected] of [['ADD','8',8],['WASTE','2',6],['CORRECTION','3',3]]) {
    await click('在庫を変更'); await field('在庫操作',kind); await field(kind==='CORRECTION'?'訂正後の手元数':'数量',value);
    await field('理由','棚卸'); await confirm(); await wait(has('移動ID')); await wait(has('手元 '+expected+' ／ 予約 0'));
    await closeResult();
  }
  await click('商品一覧に戻る'); await search('季節の焼きそば'); await click('あおぞら食堂の季節の焼きそば');
  await click('在庫を変更'); await field('在庫操作','CORRECTION'); await field('訂正後の手元数','2'); await field('理由','予約保護');
  await click('変更内容を確認'); await wait(has('予約済み数量より少なくできません')); await click('閉じる');
  assert.equal(await writes(),6);
  evidence.push('入荷・廃棄・目標数訂正の正本照会と予約数未満の送信前拒否');
  await scenario('late-limit'); await openProduct(); await click('アーカイブする'); await field('理由','販売終了');
  await confirm(); await wait(has('UNKNOWN')); const first = await original();
  await sleep(10100); await wait("document.querySelector('[aria-label=更新結果]')?.innerText.includes('HTTP 429')"); await scenario('normal');
  await wait(has('HTTP 429')); assert.equal(await writes(),7);
  await click('同じ内容で再試行'); await wait(has('正本で更新を確認しました'));
  const retried = await original(); assert.deepEqual(retried,first); await closeResult(); await openProduct();
  await wait(has('アーカイブ済み')); assert.ok(!await evaluate(button('商品を編集')));
  assert.ok(!await evaluate(button('在庫を変更'))); assert.equal(await writes(),8);
  evidence.push('タイムアウト後の429と明示した同キー・同本文再試行、アーカイブ後の編集制限');
  await chooseShop(2); await wait(has('ドリンクスタンドの季節の焼きそば')); await scenario('old-client');
  await click('商品を作成'); await field('商品名','旧版更新ゲートの確認'); await field('価格（円）','500');
  await confirm(); await wait(has('画面版更新が必要')); const oldClientRequest = await original();
  assert.equal(await writes(),9);
  await screenshot('old-client-update-required');
  await scenario('normal'); await wait(has('画面版更新が必要'));
  assert.ok(!await evaluate(button('商品を作成'))); assert.ok(!await evaluate(button('商品を編集')));
  assert.equal(await writes(),9);
  await click('更新を確認して元の要求を再開'); await wait(has('正本で更新を確認しました'));
  const recoveredOldClient = await original(); assert.deepEqual(recoveredOldClient, oldClientRequest);
  await closeResult(); assert.equal(await writes(),10);
  evidence.push('CLIENT_UPDATE_REQUIRED後の新規書込み停止と画面版切替後の同キー・同本文の明示再開');
  assert.deepEqual(requests, []); assert.deepEqual(errors, []); assert.deepEqual(consoleErrors, []);
  const observedWrites = await writes();
  assert.equal(observedWrites, confirmedWrites);
  const writeChecks = { confirmedWrites, observedWrites, autoResends: observedWrites - confirmedWrites,
    sameRetryKeyAndDigest: retried.key === first.key && retried.digest === first.digest,
  creationRecovered: recoveredCreation.key === created.key,
  oldClientRecoveredSameKeyAndDigest: recoveredOldClient.key === oldClientRequest.key && recoveredOldClient.digest === oldClientRequest.digest };
  const results = { browser: (await send('Browser.getVersion')).product, evidence, apiRequests: requests.length, exceptions: errors.length, consoleErrors: consoleErrors.length, writeChecks };
  await writeFile(join(output, 'results.json'), JSON.stringify(results, null, 2) + '\n');
  console.log(JSON.stringify(results, null, 2));
} finally {
  ws?.close();
  if (chrome.exitCode === null) {
    chrome.kill();
    await new Promise(resolve => chrome.once('exit', resolve));
  }
  for (let attempt = 0; ; attempt++) {
    try { await rm(profile, { recursive: true, force: true }); break; }
    catch (error) {
      if (error.code !== 'EBUSY' || attempt >= 9) throw error;
      await sleep(250);
    }
  }
}
