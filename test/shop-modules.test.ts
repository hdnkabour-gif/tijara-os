import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Api, createShop, key, platformAdmin, staff, startApp } from './api-helpers.js';
import { owner, runtime } from './helpers.js';
import { MODULES } from '../src/entitlements.js';
import { activityIds } from '../src/templates.js';

// Issue #19, beyond the acceptance spec in entitlements.test.ts: one registry, data kept, audited, roles never lose rights.
let api:Api, admin:{token:string};
beforeAll(async()=>{api=await startApp(); admin=await platformAdmin(api);});
afterAll(async()=>{await api.close();});
const as=(token:string)=>({token});
const setModule=(token:string,id:string,enabled:boolean)=>api.call('PATCH','/tenant/modules/'+id,{token,body:{enabled}});
async function inShop<T>(tenantId:string,fn:(c:any)=>Promise<T>){
  const c=await owner.connect();
  try{await c.query('BEGIN');await c.query("SELECT set_config('app.tenant_id',$1,true)",[tenantId]);const r=await fn(c);await c.query('COMMIT');return r;}
  finally{c.release();}
}

describe('Shop modules: registry, data kept, audit, roles',()=>{
  it('SM1: the SQL default per activity is exactly the TypeScript registry (one source of truth, checked)',async()=>{
    for(const m of MODULES.filter((x)=>x.status==='available'))
      for(const act of activityIds){
        const sql=(await owner.query('SELECT module_default_enabled($1::jsonb,$2) AS on',[JSON.stringify([act]),m.id])).rows[0].on;
        expect(sql,`${m.id}/${act}`).toBe(m.activities===null||m.activities.includes(act));
      }
    expect((await owner.query(`SELECT module_default_enabled('[]'::jsonb,'workshop') AS on`)).rows[0].on).toBe(true);   // no activity: general shop
  });

  it('SM2: switching a module off hides it everywhere and keeps its data; back on, everything is there; both changes are journaled',async()=>{
    const A=await createShop(api,admin,'pro','Garage',['mechanic']);
    const v=(await api.call('POST','/workshop/vehicles',{token:A.ownerToken,body:{plate:'21-A-321',make:'Dacia',model:'Logan',odometerKm:1000}})).json.id;
    const manager=await staff(api,A,'manager');
    expect((await api.call('GET','/tenant/modules',as(manager.token))).status).toBe(403);           // settings are the owner's
    expect((await setModule(A.ownerToken,'workshop',false)).status).toBe(200);
    for(const t of [A.ownerToken,manager.token]){
      expect((await api.call('GET',`/workshop/vehicles/${v}`,as(t))).status).toBe(403);
      expect((await api.call('GET','/me',as(t))).json.modules).not.toContain('workshop');
    }
    expect((await setModule(A.ownerToken,'workshop',true)).status).toBe(200);
    expect((await api.call('GET',`/workshop/vehicles/${v}`,as(manager.token))).json.vehicle).toMatchObject({plate:'21-A-321'});
    const log=(await api.call('GET','/audit',as(A.ownerToken))).json.entries.map((e:any)=>e.action);
    expect(log).toEqual(expect.arrayContaining(['module.disabled','module.enabled']));
    expect((await setModule(A.ownerToken,'teleport',true)).status).toBe(404);
    expect((await api.call('PATCH','/tenant/modules/kitchen',{token:A.ownerToken,body:{enabled:'yes'}})).status).toBe(400);
  });

  it('SM3: editing a role never strips rights of a module that is off, and cannot add them; the editor only offers usable rights',async()=>{
    const A=await createShop(api,admin,'pro','Grill roles',['grill']);
    const groups=(await api.call('GET','/permissions',as(A.ownerToken))).json.groups.flatMap((g:any)=>g.permissions);
    expect(groups).toContain('kitchen.view'); expect(groups).not.toContain('workshop.view');
    const roles=(await api.call('GET','/roles',as(A.ownerToken))).json.roles;
    const mgr=roles.find((r:any)=>r.name==='manager');
    expect(mgr.inactive).toEqual(expect.arrayContaining(['workshop.view','workshop.manage']));   // shown as inactive, still stored
    // the UI sends the visible rights + the inactive ones: accepted
    const visible=mgr.permissions.filter((p:string)=>!mgr.inactive.includes(p)&&p!=='cash.manage');
    expect((await api.call('PATCH',`/roles/${mgr.id}`,{token:A.ownerToken,body:{permissions:[...visible,...mgr.inactive]}})).status).toBe(200);
    const after=(await api.call('GET','/roles',as(A.ownerToken))).json.roles.find((r:any)=>r.name==='manager');
    expect(after.permissions).toEqual(expect.arrayContaining(['workshop.view','workshop.manage'])); expect(after.permissions).not.toContain('cash.manage');
    // adding an off-module right to a role that did not have it: refused
    const cashier=roles.find((r:any)=>r.name==='cashier');
    const add=await api.call('PATCH',`/roles/${cashier.id}`,{token:A.ownerToken,body:{permissions:[...cashier.permissions,'workshop.view']}});
    expect(add.status).toBe(403); expect(add.json.error.code).toBe('FEATURE_NOT_IN_PLAN');
    // multi-activity: once the owner switches the workshop on, the manager's kept rights work again
    expect((await setModule(A.ownerToken,'workshop',true)).status).toBe(200);
    const m=await staff(api,A,'manager');
    expect((await api.call('GET','/workshop/vehicles',as(m.token))).status).toBe(200);
  });

  it('SM4: migration backfill: an existing shop keeps a module it already used, even outside its activity; an unused one is hidden',async()=>{
    const used=await createShop(api,admin,'pro','Old grill with cars',['grill']), unused=await createShop(api,admin,'pro','Old grill',['grill']);
    expect((await setModule(used.ownerToken,'workshop',true)).status).toBe(200);
    expect((await api.call('POST','/workshop/vehicles',{token:used.ownerToken,body:{plate:'33-B-44',make:'Fiat',model:'Uno',odometerKm:5}})).status).toBe(201);
    for(const s of [used,unused]) await inShop(s.tenantId,async(c)=>{                     // as before migration 017: no module rows
      await c.query('DELETE FROM tenant_modules WHERE tenant_id=$1',[s.tenantId]);
      await c.query('SELECT tenant_backfill_module_defaults($1)',[s.tenantId]);
    });
    expect((await api.call('GET','/me',as(used.ownerToken))).json.modules).toEqual(expect.arrayContaining(['workshop','kitchen']));
    const um=(await api.call('GET','/me',as(unused.ownerToken))).json.modules;
    expect(um).toContain('kitchen'); expect(um).not.toContain('workshop');
  });

  it('SM5: a branch-limited manager cannot cancel a sale of another branch and does not see shop-wide customer balances',async()=>{
    const A=await createShop(api,admin,'pro','Two branches',['grocery']);
    const B=(await api.call('POST','/branches',{token:A.ownerToken,body:{name:'Annex'}})).json.id;
    const item=(await api.call('POST','/items',{token:A.ownerToken,body:{name:'Service',sku:'SRV-1',price:10,kind:'service',trackQuantity:false,fulfillment:'none'}})).json.id;
    const sale=(await api.call('POST','/sales/quick',{token:A.ownerToken,headers:{'idempotency-key':key()},body:{branchId:B,lines:[{itemId:item,qty:1}],payments:[{method:'cash',amount:10}]}})).json;
    const m=await staff(api,A,'manager',[A.branchId]);
    const cancel=await api.call('POST',`/sales/${sale.orderId}/cancel`,{token:m.token,headers:{'idempotency-key':key()},body:{reason:'not my branch'}});
    expect(cancel.status).toBe(403);
    expect((await api.call('GET','/reports/summary',as(m.token))).json.receivables).toBeNull();
    expect((await api.call('GET','/reports/summary',as(A.ownerToken))).json.receivables).not.toBeNull();
  });

  it('SM6: example products are refused on a production server unless it is declared a demo',async()=>{
    const prod=await startApp(true);
    try{
      const body=(slug:string)=>({name:'Real shop',slug,plan:'pro',activities:['butcher'],starterCatalog:true,owner:{name:'O',email:`${slug}@test.local`,password:'Valid-Passw0rd-1'}});
      const r=await prod.call('POST','/platform/tenants',{token:admin.token,body:body(`real-${Date.now()}`)});
      expect(r.status).toBe(403); expect(r.json.error.code).toBe('DEMO_DISABLED');
      process.env.DEMO_CATALOG='on';
      expect((await prod.call('POST','/platform/tenants',{token:admin.token,body:body(`demo-${Date.now()}`)})).status).toBe(201);
    }finally{delete process.env.DEMO_CATALOG; await prod.close();}
  });

  it('SM7 (TIJ-R02c): the module is re-checked inside the write transaction; a switch committed while a request is in flight wins',async()=>{
    const A=await createShop(api,admin,'pro','Race garage',['mechanic']);
    // directly at the database, as the application role inside the shop: no API check at all
    await setModule(A.ownerToken,'workshop',false);
    const c=await runtime.connect();
    try{
      await c.query('BEGIN'); await c.query("SELECT set_config('app.tenant_id',$1,true)",[A.tenantId]);
      await expect(c.query(`INSERT INTO workshop_vehicles (tenant_id,plate,make,model) VALUES ($1,'1-A-1','X','Y')`,[A.tenantId])).rejects.toMatchObject({code:'TJM01'});
      await c.query('ROLLBACK');
    }finally{c.release();}
    await setModule(A.ownerToken,'workshop',true);
    // the owner's switch-off is being committed (lock held, row changed, not committed yet) while a vehicle is posted
    const sw=await owner.connect();
    try{
      await sw.query('BEGIN'); await sw.query("SELECT set_config('app.tenant_id',$1,true)",[A.tenantId]);
      await sw.query('SELECT pg_advisory_xact_lock(1917, hashtext($1))',[A.tenantId]);
      await sw.query(`UPDATE tenant_modules SET enabled=false WHERE tenant_id=$1 AND module='workshop'`,[A.tenantId]);
      let settled=false;
      const post=api.call('POST','/workshop/vehicles',{token:A.ownerToken,body:{plate:'9-B-99',make:'Kia',model:'Rio',odometerKm:1}}).then((r)=>{settled=true;return r;});
      await new Promise((r)=>setTimeout(r,400));
      expect(settled).toBe(false);                                                            // it passed the API check and waits at the database
      await sw.query('COMMIT');
      const r=await post;
      expect(r.status).toBe(403); expect(r.json.error.code).toBe('FEATURE_NOT_IN_PLAN');
    }finally{sw.release();}
    await setModule(A.ownerToken,'workshop',true);
    expect((await api.call('GET','/workshop/vehicles',as(A.ownerToken))).json.vehicles.map((v:any)=>v.plate)).not.toContain('9-B-99');
  });

  it('SM8 (TIJ-R02d): a branch-limited member sees no shop-wide customer balance and only their own journal entries',async()=>{
    const A=await createShop(api,admin,'pro','Balances',['grocery']);
    const cust=(await api.call('POST','/customers',{token:A.ownerToken,body:{name:'Credit client',creditLimit:500}})).json.id;
    const item=(await api.call('POST','/items',{token:A.ownerToken,body:{name:'Sac',sku:'SAC-1',price:50,kind:'service',trackQuantity:false,fulfillment:'none'}})).json.id;
    expect((await api.call('POST','/sales/quick',{token:A.ownerToken,headers:{'idempotency-key':key()},body:{branchId:A.branchId,customerId:cust,lines:[{itemId:item,qty:1}],payments:[]}})).status).toBe(201);
    const m=await staff(api,A,'manager',[A.branchId]);
    const seen=(await api.call('GET','/customers',as(m.token))).json.customers.find((c:any)=>c.id===cust);
    expect(seen.name).toBe('Credit client'); expect(seen.balance).toBeNull();
    expect(Number((await api.call('GET','/customers',as(A.ownerToken))).json.customers.find((c:any)=>c.id===cust).balance)).toBe(50);
    expect((await api.call('PATCH',`/items/${item}`,{token:m.token,body:{price:55}})).status).toBe(200);
    const mine=(await api.call('GET','/audit',as(m.token))).json.entries;
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((e:any)=>e.actor_name==='manager')).toBe(true);                          // not the owner's sales and prices
    expect((await api.call('GET','/audit',as(A.ownerToken))).json.entries.some((e:any)=>e.actor_name!=='manager')).toBe(true);
  });

  it('SM9 (TIJ-R02e): migration keeps online/orders for a shop that only has a draft menu, photos or options',async()=>{
    const A=await createShop(api,admin,'pro','Old garage with a draft menu',['mechanic']);
    const item=(await api.call('POST','/items',{token:A.ownerToken,body:{name:'Vidange',sku:'VID-1',price:200,kind:'service',trackQuantity:false,fulfillment:'none'}})).json.id;
    await inShop(A.tenantId,async(c)=>{                                                           // data written before migration 017, menu NOT published
      await c.query(`INSERT INTO item_menu (tenant_id,item_id,category) VALUES ($1,$2,'Services')`,[A.tenantId,item]);
      await c.query(`INSERT INTO item_option_groups (tenant_id,item_id,name,position) VALUES ($1,$2,'Huile',0)`,[A.tenantId,item]);
      await c.query('DELETE FROM tenant_modules WHERE tenant_id=$1',[A.tenantId]);
      await c.query('SELECT tenant_backfill_module_defaults($1)',[A.tenantId]);
    });
    const mods=(await api.call('GET','/me',as(A.ownerToken))).json.modules;
    expect(mods).toEqual(expect.arrayContaining(['online','orders','workshop']));
    expect(mods).not.toContain('kitchen');                                                       // never used: hidden
  });

  it('SM10 (TIJ-R02f): the kitchen cannot be switched off with orders still in it; an order accepted after the kitchen went away is not stuck',async()=>{
    const A=await createShop(api,admin,'pro','Busy grill',['butcher','grill']);
    const items=(await api.call('GET','/items',as(A.ownerToken))).json.items, beef=items.find((i:any)=>i.sku==='BUT-BOEUF').id;
    await api.call('POST','/stock/receive',{token:A.ownerToken,headers:{'idempotency-key':key()},body:{branchId:A.branchId,itemId:beef,qty:10,unitCost:80}});
    const g=(await api.call('POST','/grill/orders',{token:A.ownerToken,headers:{'idempotency-key':key()},body:{branchId:A.branchId,label:'T1',lines:[{itemId:beef,qty:1}]}})).json.orderId;
    const off=await setModule(A.ownerToken,'kitchen',false);
    expect(off.status).toBe(409); expect(off.json.error.code).toBe('OPEN_WORK');
    expect((await api.call('GET','/me',as(A.ownerToken))).json.modules).toContain('kitchen');     // nothing changed
    expect((await api.call('POST',`/sales/${g}/cancel`,{token:A.ownerToken,headers:{'idempotency-key':key()},body:{reason:'closing the grill'}})).status).toBe(200);
    expect((await setModule(A.ownerToken,'kitchen',true)).status).toBe(200);
    // a kitchen order taken while the kitchen existed, accepted after the platform removed it: paid directly
    expect((await api.call('PATCH',`/items/${beef}`,{token:A.ownerToken,body:{orderable:true}})).status).toBe(200);
    const req=(await api.call('POST','/order-requests',{token:A.ownerToken,headers:{'idempotency-key':key()},body:{branchId:A.branchId,toKitchen:true,lines:[{itemId:beef,qty:1}]}})).json.id;
    expect((await api.call('PATCH',`/platform/tenants/${A.tenantId}/controls`,{token:admin.token,body:{features:{kitchen:false}}})).status).toBe(200);
    const acc=await api.call('POST',`/order-requests/${req}/accept`,{token:A.ownerToken,headers:{'idempotency-key':key()},body:{}});
    expect(acc.status).toBe(200);
    const paid=await api.call('POST',`/order-requests/${req}/pay`,{token:A.ownerToken,headers:{'idempotency-key':key()},body:{payments:[{method:'cash',amount:Number(acc.json.total)}]}});
    expect(paid.status).toBe(201);                                                             // no kitchen step left to wait for
  });

  // ── review round 3 ──────────────────────────────────────────────────────────────────────────────────────────────
  /** A module change being committed: the switch's lock is held and its row change is made but NOT committed yet. */
  async function holdSwitch(tenantId:string, sqls:[string,unknown[]][]){
    const c=await owner.connect();
    await c.query('BEGIN'); await c.query("SELECT set_config('app.tenant_id',$1,true)",[tenantId]);
    await c.query('SELECT pg_advisory_xact_lock(1917, hashtext($1))',[tenantId]);
    for(const [q,v] of sqls) await c.query(q,v);
    return { commit:async()=>{await c.query('COMMIT');c.release();}, rollback:async()=>{await c.query('ROLLBACK');c.release();} };
  }
  /** Start a request and prove it is WAITING (not answered) while the other transaction is open. */
  async function inFlight<T>(p:Promise<T>){
    let settled=false; const q=p.then((r)=>{settled=true;return r;});
    await new Promise((r)=>setTimeout(r,400));
    expect(settled).toBe(false);
    return { result: q };                                  // wrapped: awaiting the helper must not wait for the answer
  }
  const ownerOff=(tenantId:string,m:string):[string,unknown[]]=>[`INSERT INTO tenant_modules (tenant_id,module,enabled) VALUES ($1,$2,false)
    ON CONFLICT (tenant_id,module) DO UPDATE SET enabled=false`,[tenantId,m]];
  const platformOff=(tenantId:string,m:string):[string,unknown[]]=>[`INSERT INTO tenant_quotas (tenant_id,feature_overrides) VALUES ($1,jsonb_build_object($2::text,false))
    ON CONFLICT (tenant_id) DO UPDATE SET feature_overrides=tenant_quotas.feature_overrides||jsonb_build_object($2::text,false)`,[tenantId,m]];

  it('SM11 (TIJ-R02c): a role grant in flight loses against a kitchen switch-off; an in-flight module write makes owner AND platform switches wait',async()=>{
    for(const off of [ownerOff,platformOff]){
      const A=await createShop(api,admin,'pro','Grant race',['grill']);
      const cashier=(await api.call('GET','/roles',as(A.ownerToken))).json.roles.find((r:any)=>r.name==='cashier');
      const sw=await holdSwitch(A.tenantId,[off(A.tenantId,'kitchen')]);
      const grant=await inFlight(api.call('PATCH',`/roles/${cashier.id}`,{token:A.ownerToken,body:{permissions:[...cashier.permissions,'kitchen.view']}}));
      await sw.commit();
      const r=await grant.result; expect(r.status).toBe(403); expect(r.json.error.code).toBe('FEATURE_NOT_IN_PLAN');
      const now=(await api.call('GET','/roles',as(A.ownerToken))).json.roles.find((x:any)=>x.name==='cashier');
      expect(now.permissions).not.toContain('kitchen.view');
    }
    // the other direction: a vehicle being written holds the module lock; the owner's and the platform's switches wait for it
    const G=await createShop(api,admin,'pro','Write first',['mechanic']);
    for(const change of [()=>api.call('PATCH','/tenant/modules/workshop',{token:G.ownerToken,body:{enabled:false}}),
                         ()=>api.call('PATCH',`/platform/tenants/${G.tenantId}/controls`,{token:admin.token,body:{features:{workshop:false}}})]){
      const w=await runtime.connect();
      await w.query('BEGIN'); await w.query("SELECT set_config('app.tenant_id',$1,true)",[G.tenantId]);
      await w.query("SELECT assert_tenant_module('workshop')");
      await w.query(`INSERT INTO workshop_vehicles (tenant_id,plate,make,model) VALUES ($1,$2,'X','Y')`,[G.tenantId,`${Math.floor(Math.random()*90+10)}-W-${Date.now()%100000}`]);
      const sw=await inFlight(change());
      await w.query('COMMIT'); w.release();
      expect((await sw.result).status).toBe(200);
      // back on for the next round
      await api.call('PATCH',`/platform/tenants/${G.tenantId}/controls`,{token:admin.token,body:{features:{}}});
      await api.call('PATCH','/tenant/modules/workshop',{token:G.ownerToken,body:{enabled:true}});
    }
    expect((await api.call('GET','/workshop/vehicles',as(G.ownerToken))).json.vehicles).toHaveLength(2);   // both writes kept
  });

  it('SM12 (TIJ-R02d): the journal follows the member\'s CURRENT branches, also for their own past actions after a reassignment',async()=>{
    const A=await createShop(api,admin,'pro','Two-branch journal',['grocery']);
    const B=(await api.call('POST','/branches',{token:A.ownerToken,body:{name:'Branch B'}})).json.id;
    const item=(await api.call('POST','/items',{token:A.ownerToken,body:{name:'Huile',sku:'HUI-1',price:30,kind:'goods',trackQuantity:true,fulfillment:'stock'}})).json.id;
    const m=await staff(api,A,'manager',[B]);
    expect((await api.call('POST','/cash-sessions',{token:m.token,body:{branchId:B,openingFloat:50}})).status).toBe(201);
    expect((await api.call('POST','/stock/receive',{token:m.token,headers:{'idempotency-key':key()},body:{branchId:B,itemId:item,qty:3,unitCost:20}})).status).toBe(201);
    expect((await api.call('POST','/cash-sessions',{token:A.ownerToken,body:{branchId:A.branchId,openingFloat:80}})).status).toBe(201);
    const seen=async()=>(await api.call('GET','/audit',as(m.token))).json.entries.map((e:any)=>e.action+'@'+e.actor_name);
    expect(await seen()).toEqual(expect.arrayContaining(['cash.opened@manager','stock.received@manager']));
    expect((await seen()).filter((x:string)=>x.startsWith('cash.opened@Owner'))).toHaveLength(0);     // branch A is not theirs yet
    // reassigned to branch A only: their own branch-B history (cash, stock cost) is no longer theirs to read; A is
    expect((await api.call('PATCH',`/users/${m.userId}`,{token:A.ownerToken,body:{branchIds:[A.branchId]}})).status).toBe(200);
    const after=await seen();
    expect(after).not.toContain('cash.opened@manager'); expect(after).not.toContain('stock.received@manager');
    expect(after.some((x:string)=>x.startsWith('cash.opened@Owner'))).toBe(true);
    // the owner (all branches) still reads everything; customer balances stay protected (SM8)
    const all=(await api.call('GET','/audit',as(A.ownerToken))).json.entries.map((e:any)=>e.action+'@'+e.actor_name);
    expect(all).toEqual(expect.arrayContaining(['cash.opened@manager','stock.received@manager']));
  });

  it('SM13 (TIJ-R02f): work open when the platform or a plan change turns a module off is finished, never lost, duplicated or skipped',async()=>{
    // kitchen: an order already in the kitchen keeps its preparation steps; payment once; then the module is really gone
    const K=await createShop(api,admin,'pro','Drain kitchen',['butcher','grill']);
    const beef=(await api.call('GET','/items',as(K.ownerToken))).json.items.find((i:any)=>i.sku==='BUT-BOEUF').id;
    await api.call('POST','/stock/receive',{token:K.ownerToken,headers:{'idempotency-key':key()},body:{branchId:K.branchId,itemId:beef,qty:10,unitCost:80}});
    const g=(await api.call('POST','/grill/orders',{token:K.ownerToken,headers:{'idempotency-key':key()},body:{branchId:K.branchId,label:'T9',lines:[{itemId:beef,qty:1}]}})).json.orderId;
    expect((await api.call('PATCH',`/platform/tenants/${K.tenantId}/controls`,{token:admin.token,body:{features:{kitchen:false}}})).status).toBe(200);
    const me=(await api.call('GET','/me',as(K.ownerToken))).json;
    expect(me.modules).not.toContain('kitchen'); expect(me.draining).toEqual(['kitchen']);
    expect((await api.call('POST','/grill/orders',{token:K.ownerToken,headers:{'idempotency-key':key()},body:{branchId:K.branchId,lines:[{itemId:beef,qty:1}]}})).status).toBe(403);
    const pay=(idem:string)=>api.call('POST',`/grill/orders/${g}/pay`,{token:K.ownerToken,headers:{'idempotency-key':idem},body:{payments:[{method:'cash',amount:120}]}});
    expect((await pay(key())).status).toBe(409);                                                  // not ready: preparation is not skipped
    for(const step of ['start','ready']) expect((await api.call('POST',`/grill/orders/${g}/${step}`,{token:K.ownerToken,headers:{'idempotency-key':key()},body:{}})).status).toBe(200);
    const idem=key(); const p1=await pay(idem);
    expect([200,201]).toContain(p1.status);
    expect((await pay(idem)).json).toEqual(p1.json);                                              // a retry is the same payment
    expect((await pay(key())).status).toBe(403);                                                  // never a second one (drained: the kitchen is gone)
    expect((await api.call('GET','/invoices',as(K.ownerToken))).json.invoices).toHaveLength(1);
    expect((await api.call('GET','/me',as(K.ownerToken))).json.draining).toEqual([]);
    expect((await api.call('GET',`/grill/orders?branchId=${K.branchId}`,as(K.ownerToken))).status).toBe(403);   // drained: gone

    // workshop: an approved job when the plan drops the workshop is delivered with its reserved part (no loss, one invoice)
    const W=await createShop(api,admin,'pro','Drain garage',['mechanic']);
    const items=(await api.call('GET','/items',as(W.ownerToken))).json.items;
    const part=items.find((x:any)=>x.sku==='MEC-FILTRE').id, service=items.find((x:any)=>x.sku==='MEC-VIDANGE').id;
    await api.call('POST','/stock/receive',{token:W.ownerToken,headers:{'idempotency-key':key()},body:{branchId:W.branchId,itemId:part,qty:2,unitCost:30}});
    const v=(await api.call('POST','/workshop/vehicles',{token:W.ownerToken,body:{plate:'45-D-678',make:'Dacia',model:'Logan',odometerKm:1000}})).json.id;
    const q=(await api.call('POST','/workshop/orders',{token:W.ownerToken,headers:{'idempotency-key':key()},body:{branchId:W.branchId,vehicleId:v,mileageAtVisit:1000,lines:[{itemId:part,qty:1},{itemId:service,qty:1}]}})).json;
    expect((await api.call('POST',`/workshop/orders/${q.id}/approve`,{token:W.ownerToken,headers:{'idempotency-key':key()},body:{}})).status).toBe(200);
    expect((await api.call('PATCH','/tenant/modules/workshop',{token:W.ownerToken,body:{enabled:false}})).json.error.code).toBe('OPEN_WORK');   // owner: finish first
    expect((await api.call('PATCH',`/platform/tenants/${W.tenantId}/controls`,{token:admin.token,body:{plan:'trial'}})).status).toBe(200);   // trial has no workshop
    expect((await api.call('POST','/workshop/vehicles',{token:W.ownerToken,body:{plate:'46-D-679',make:'Kia',model:'Rio',odometerKm:1}})).status).toBe(403);
    for(const step of ['start','complete']) expect((await api.call('POST',`/workshop/orders/${q.id}/${step}`,{token:W.ownerToken,headers:{'idempotency-key':key()},body:{}})).status).toBe(200);
    const d=await api.call('POST',`/workshop/orders/${q.id}/deliver`,{token:W.ownerToken,headers:{'idempotency-key':key()},body:{payments:[{method:'cash',amount:Number(q.total)}]}});
    expect([200,201]).toContain(d.status);
    const filt=(await api.call('GET',`/stock?branchId=${W.branchId}`,as(W.ownerToken))).json.stock.find((x:any)=>x.sku==='MEC-FILTRE');
    expect(Number(filt.on_hand)).toBe(1); expect(Number(filt.reserved)).toBe(0);
    expect((await api.call('GET',`/workshop/orders?branchId=${W.branchId}`,as(W.ownerToken))).status).toBe(403);

    // cash: an open drawer cannot be switched off by the owner; after a platform switch-off it can still be closed, not reopened
    const C=await createShop(api,admin,'pro','Drain cash',['grocery']);
    const s=(await api.call('POST','/cash-sessions',{token:C.ownerToken,body:{branchId:C.branchId,openingFloat:100}})).json.id;
    expect((await api.call('PATCH','/tenant/modules/cash',{token:C.ownerToken,body:{enabled:false}})).json.error.code).toBe('OPEN_WORK');
    expect((await api.call('PATCH',`/platform/tenants/${C.tenantId}/controls`,{token:admin.token,body:{features:{cash:false}}})).status).toBe(200);
    expect((await api.call('POST',`/cash-sessions/${s}/close`,{token:C.ownerToken,body:{countedCash:100}})).status).toBe(200);
    expect((await api.call('POST','/cash-sessions',{token:C.ownerToken,body:{branchId:C.branchId,openingFloat:100}})).status).toBe(403);
  });

  it('SM14 (TIJ-R02f): an accepted order keeps its checkout when the platform turns order-taking off; nothing new is accepted',async()=>{
    const A=await createShop(api,admin,'pro','Drain inbox',['butcher']);
    const beef=(await api.call('GET','/items',as(A.ownerToken))).json.items.find((i:any)=>i.sku==='BUT-BOEUF').id;
    await api.call('POST','/stock/receive',{token:A.ownerToken,headers:{'idempotency-key':key()},body:{branchId:A.branchId,itemId:beef,qty:10,unitCost:80}});
    expect((await api.call('PATCH',`/items/${beef}`,{token:A.ownerToken,body:{orderable:true}})).status).toBe(200);
    const mk=async()=>(await api.call('POST','/order-requests',{token:A.ownerToken,headers:{'idempotency-key':key()},body:{branchId:A.branchId,lines:[{itemId:beef,qty:1}]}})).json.id;
    const r1=await mk(), r2=await mk();
    const acc=await api.call('POST',`/order-requests/${r1}/accept`,{token:A.ownerToken,headers:{'idempotency-key':key()},body:{}});
    expect(acc.status).toBe(200);
    expect((await api.call('PATCH',`/platform/tenants/${A.tenantId}/controls`,{token:admin.token,body:{features:{orders:false}}})).status).toBe(200);
    expect((await api.call('POST',`/order-requests/${r2}/accept`,{token:A.ownerToken,headers:{'idempotency-key':key()},body:{}})).status).toBe(403);
    const paid=await api.call('POST',`/order-requests/${r1}/pay`,{token:A.ownerToken,headers:{'idempotency-key':key()},body:{payments:[{method:'cash',amount:Number(acc.json.total)}]}});
    expect(paid.status).toBe(201);
    expect((await api.call('GET',`/order-requests?branchId=${A.branchId}`,as(A.ownerToken))).status).toBe(403);   // drained
    expect((await api.call('PATCH',`/platform/tenants/${A.tenantId}/controls`,{token:admin.token,body:{features:{}}})).status).toBe(200);
    const pending=(await api.call('GET',`/order-requests?branchId=${A.branchId}&status=pending`,as(A.ownerToken))).json.requests.map((r:any)=>r.id);
    expect(pending).toEqual([r2]);                                                                 // kept for when it is back
  });

  it('SM15 (review 4): the drain decision is taken again INSIDE the finishing transaction; when the last open work is gone meanwhile, nothing more passes',async()=>{
    const K=await createShop(api,admin,'pro','Drain race',['butcher','grill']);
    const beef=(await api.call('GET','/items',as(K.ownerToken))).json.items.find((i:any)=>i.sku==='BUT-BOEUF').id;
    await api.call('POST','/stock/receive',{token:K.ownerToken,headers:{'idempotency-key':key()},body:{branchId:K.branchId,itemId:beef,qty:10,unitCost:80}});
    const mk=async()=>(await api.call('POST','/grill/orders',{token:K.ownerToken,headers:{'idempotency-key':key()},body:{branchId:K.branchId,lines:[{itemId:beef,qty:1}]}})).json.orderId;
    const x=await mk();
    expect((await api.call('PATCH',`/platform/tenants/${K.tenantId}/controls`,{token:admin.token,body:{features:{kitchen:false}}})).status).toBe(200);
    // at the database: a draining module passes (open work); a module that is off with no work does not
    const db=await runtime.connect();
    try{
      await db.query('BEGIN'); await db.query("SELECT set_config('app.tenant_id',$1,true)",[K.tenantId]);
      await db.query("SELECT assert_tenant_module_or_drain('kitchen')");                          // off, but one order is open
      await expect(db.query("SELECT assert_tenant_module_or_drain('workshop')")).rejects.toMatchObject({code:'TJM01'});   // off (grill shop), nothing open
    }finally{ await db.query('ROLLBACK'); db.release(); }
    // the last open order is being closed (uncommitted, under the module lock) while a finishing step for it is in flight
    const sw=await holdSwitch(K.tenantId,[[`UPDATE sales_orders SET state='cancelled' WHERE id=$1`,[x]]]);
    const step=await inFlight(api.call('POST',`/grill/orders/${x}/start`,{token:K.ownerToken,headers:{'idempotency-key':key()},body:{}}));
    await sw.commit();
    const r=await step.result;
    expect(r.status).toBe(403); expect(r.json.error.code).toBe('FEATURE_NOT_IN_PLAN');           // the drain ended: refused in the transaction
    expect((await api.call('GET','/me',as(K.ownerToken))).json.draining).toEqual([]);
  });
});
