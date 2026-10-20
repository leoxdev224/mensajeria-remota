import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { SnapshotCache } from '../src/cache.js';
import { loadAssets } from '../src/assets.js';
import { createPoller, runFormAction, renderKeyed } from '../public/assets/ui-utils.js';

test('derived-data cache coalesces callers and invalidation defeats old in-flight loads', async () => {
  const cache = new SnapshotCache(3000);
  let complete; let calls = 0;
  const load = () => { calls++; return new Promise(resolve => { complete = resolve; }); };
  const a = cache.get('usage', load); const b = cache.get('usage', load);
  await Promise.resolve(); assert.equal(calls, 1);
  cache.invalidate('usage');
  assert.equal(await cache.get('usage', async () => 'new'), 'new');
  complete('old'); assert.equal(await a, 'old'); assert.equal(await b, 'old');
  assert.equal(await cache.get('usage', async () => 'wrong'), 'new');
});

test('failed snapshots are not cached', async () => {
  const cache = new SnapshotCache(1000);
  await assert.rejects(cache.get('x', async () => { throw Error('failed'); }));
  assert.equal(await cache.get('x', async () => 42), 42);
});

test('form action captures the form, blocks duplicate submits and restores the button', async () => {
  const button = { disabled: false }; const form = { querySelector: () => button, resets: 0, reset() { this.resets++; } };
  let complete; let calls = 0;
  const event = { currentTarget: form };
  const captured = event.currentTarget;
  const pending = runFormAction(captured, async () => { calls++; await new Promise(resolve => { complete = resolve; }); captured.reset(); });
  event.currentTarget = null;
  await runFormAction(form, async () => { calls++; });
  assert.equal(button.disabled, true); assert.equal(calls, 1);
  complete(); await pending;
  assert.equal(form.resets, 1); assert.equal(button.disabled, false);
  await assert.rejects(runFormAction(form, async () => { throw Error('network'); }));
  assert.equal(button.disabled, false);
});

test('poller never overlaps requests and stop prevents rescheduling', async () => {
  const scheduled=[]; const clock={ setTimeout:fn=>{scheduled.push(fn);return fn;}, clearTimeout(){} };
  let complete; let count=0;
  const poller=createPoller(async()=>{count++;await new Promise(resolve=>{complete=resolve;});},10,()=>true,clock);
  poller.start(); poller.start(); assert.equal(count,1); assert.equal(scheduled.length,0);
  poller.stop(); complete(); await new Promise(resolve=>setImmediate(resolve));
  assert.equal(scheduled.length,0);
});

// A tiny tree models node identity and ordering; browser QA covers actual DOM.
class Tree {
  constructor(id, fragment=false) { this.id=id; this.fragment=fragment; this.children=[]; this.parent=null; this.ownerDocument={createDocumentFragment:()=>new Tree('fragment',true)}; }
  get firstChild(){return this.children[0];}
  append(node){this.insertBefore(node,null);}
  insertBefore(node,before){
    if(node.fragment){for(const child of [...node.children])this.insertBefore(child,before);return;}
    node.remove(); const index=before?this.children.indexOf(before):this.children.length;
    this.children.splice(index,0,node);node.parent=this;
  }
  replaceChildren(...nodes){for(const child of this.children)child.parent=null;this.children=[];for(const node of nodes)this.append(node);}
  remove(){if(this.parent){this.parent.children.splice(this.parent.children.indexOf(this),1);this.parent=null;}}
  replaceWith(node){const parent=this.parent;const index=parent.children.indexOf(this);this.remove();node.remove();parent.children.splice(index,0,node);node.parent=parent;}
}
test('keyed list preserves unchanged nodes and replaces only modified rows',()=>{
  const list=new Tree('list');let created=0;
  const create=item=>{created++;return new Tree(item.id);};
  renderKeyed(list,[{id:'a',n:1},{id:'b',n:2}],create);
  const [a,b]=list.children;
  renderKeyed(list,[{id:'a',n:1},{id:'b',n:2}],create);
  assert.equal(created,2);assert.equal(list.children[0],a);
  renderKeyed(list,[{id:'b',n:2},{id:'a',n:3}],create);
  assert.equal(created,3);assert.equal(list.children[0],b);assert.notEqual(list.children[1],a);
  renderKeyed(list,[{id:'b',n:2}],create);assert.equal(list.children.length,1);assert.equal(list.children[0],b);
});

test('asset versions change with dependencies and propagate to module imports', async () => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'messenger-assets-'));
  try {
    await fs.mkdir(path.join(root,'assets')); await fs.mkdir(path.join(root,'vendor'));
    await fs.writeFile(path.join(root,'vendor','package.json'),JSON.stringify({version:'1.7.0'}));
    await fs.writeFile(path.join(root,'assets','app.js'),"import { x } from './ui-utils.js';");
    await fs.writeFile(path.join(root,'assets','ui-utils.js'),'export const x = 1;');
    await fs.writeFile(path.join(root,'assets','remote.js'),"import RFB from '/vendor/novnc/core/rfb.js';");
    for(const page of ['login','app','remote'])await fs.writeFile(path.join(root,`${page}.html`),'<script src="/assets/app.js"></script>');
    const a=await loadAssets(root,path.join(root,'vendor'));
    assert.ok(a.pages.app.includes(`?v=${a.version}`));
    assert.ok(a.assets.get('app.js').body.includes(`/assets/ui-utils.js?v=${a.version}`));
    assert.match(a.assets.get('remote.js').body,/novnc-1\.7\.0\/core/);
    await fs.writeFile(path.join(root,'assets','ui-utils.js'),'export const x = 2;');
    const b=await loadAssets(root,path.join(root,'vendor'));assert.notEqual(a.version,b.version);
  } finally {await fs.rm(root,{recursive:true,force:true});}
});

test('embedded viewer accepts only parent control and makes no duplicate control GETs', async () => {
  const full=await fs.readFile(new URL('../public/assets/remote.js',import.meta.url),'utf8');
  const source=full.replace(/^import .*;\r?\n/gm,'');
  const listeners={}; let client; let calls=0; let check; let now=10000;
  const parent={postMessage(){}};
  const window={parent,addEventListener:(type,handler)=>{listeners[type]=handler;}};
  const overlay={hidden:false};
  const context=vm.createContext({ window,location:{protocol:'http:',host:'test',origin:'http://test',search:''},
    URLSearchParams,Date:{now:()=>now},setTimeout(){},clearTimeout(){},
    RFB:class{constructor(){client=this;} addEventListener(){}},
    createPoller:task=>{check=task;return{start(){},stop(){}};},
    document:{querySelector:selector=>selector==='#remote-overlay'?overlay:{replaceChildren(){}},addEventListener(){}},
    fetch:()=>{calls++;} });
  vm.runInContext(source,context);
  const event={source:parent,origin:'http://test',data:{type:'messenger-control',workspace:'main',control:{canControl:true}}};
  listeners.message({...event,origin:'http://evil'});assert.equal(client.viewOnly,true);
  listeners.message({...event,source:{}});assert.equal(client.viewOnly,true);
  listeners.message(event);assert.equal(client.viewOnly,false);
  now+=6001;check();assert.equal(client.viewOnly,true);
  assert.equal(calls,0);
});

test('library search cancels previous requests and rejects late results even if abort is ignored', async () => {
  const full = await fs.readFile(new URL('../public/assets/app.js', import.meta.url), 'utf8');
  const source = full.slice(0, full.lastIndexOf('\nboot().catch')).replace(/^import .*;\r?\n/gm, '');
  const elements = new Map(); const requests = [];
  const element = selector => {
    if (!elements.has(selector)) elements.set(selector, { value: '', textContent: '', addEventListener() {}, setAttribute(name, value) { this[name] = value; } });
    return elements.get(selector);
  };
  const context = vm.createContext({ URL, FormData, AbortController, setTimeout() {}, clearTimeout() {},
    runFormAction, createPoller, renderKeyed() {},
    window: { addEventListener() {} }, location: { origin: 'http://test' },
    document: { querySelector: element, querySelectorAll: () => [], addEventListener() {} },
    fetch: (url, options) => new Promise((resolve, reject) => requests.push({ url, options, resolve, reject })) });
  vm.runInContext(`${source}\nglobalThis.fixture = { state, refreshImages };`, context);
  const { state, refreshImages } = context.fixture;
  const reply = (index, name, page = 1) => requests[index].resolve({ ok: true, status: 200,
    json: async () => ({ images: [{ id: name }], usage: { count: 1, bytes: 100, maxFiles: 2000, maxBytes: 1000 }, pagination: { page, hasMore: false } }) });
  element('#image-search').value = 'old'; const old = refreshImages(2);
  element('#image-search').value = 'latest'; const latest = refreshImages(1);
  assert.equal(requests[0].options.signal.aborted, true);
  assert.match(requests[1].url, /page=1&q=latest/);
  reply(1, 'latest'); await latest;
  reply(0, 'old', 2); await old;
  assert.equal(state.images[0].id, 'latest'); assert.equal(state.imagePage, 1);
  const failed = refreshImages(); const next = refreshImages();
  requests[2].reject(Error('late network failure')); await failed;
  assert.equal(element('#image-list')['aria-busy'], 'true');
  reply(3, 'newest'); await next;
  assert.equal(state.images[0].id, 'newest');
  assert.equal(element('#image-list')['aria-busy'], 'false');
});
