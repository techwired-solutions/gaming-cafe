const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const elements=new Map(),node=id=>{if(!elements.has(id))elements.set(id,{value:'',innerHTML:'',textContent:'',hidden:false,disabled:false,checked:false,classList:{add(){},remove(){}},handlers:{},addEventListener(type,fn){this.handlers[type]=fn;}});return elements.get(id);};
const buttons=[node('discount-percent'),node('discount-amount')];let fail=false,pending=null,rerenders=0,cleared=0,nsRecalcs=0,calls=[],rpcError=null;
const visits=[{session_id:'visit',phone:'9800000000',customer_name:'<Customer>',played_seconds:3600,stamps:1,visited_at:'2026-10-26T10:00:00+05:45',historical:true}];
const rewards=[{id:'phys1',phone:'9811111111',station_name:'PS5 - Station 1',discount:300,staff_name:'Admin',source:'physical_card',note:'Card #7',created_at:'2026-12-19T10:00:00+05:45',voided_at:null}];
const quote={phone:'9800000000',available:1,progress:2,session_seconds:5400,physical_redeemed:0,choices:[{name:'Station 1',credit:100,minutes:60,booked_credit:100,booked_minutes:60},{name:'Simulator',credit:200,minutes:60,booked_credit:200,booked_minutes:60}]};
const physQuote={phone:'9811111111',available:0,progress:0,session_seconds:120,physical_redeemed:1,choices:[{name:'PS5 - Station 1',credit:10,minutes:2,booked_credit:300,booked_minutes:60}]};
let nextQuote=quote;
const context={window:{},document:{getElementById:node,querySelectorAll:()=>buttons},console};vm.createContext(context);vm.runInContext(fs.readFileSync('assets/js/loyalty.js','utf8'),context);
const db={from(table){return {select(){return this},order(){return this},range:async()=>({data:table==='loyalty_visits'?visits:table==='loyalty_rewards'?rewards:[],error:null})};},async rpc(name,args){calls.push({name,args});if(name==='loyalty_quote'){if(pending){const task=pending;pending=null;return task;}return {data:nextQuote,error:null};}if(rpcError){const err=rpcError;rpcError=null;return {error:err};}return fail?{error:Error('Concurrent reward spent')}:{data:{id:args.p_session_id,status:'Completed'},error:null};}};
context.window.CafeLoyalty.init({db:()=>db,staff:()=>({id:'staff'}),clearDiscount(){cleared++;},recalcNewSession(){nsRecalcs++;},rerender(){rerenders++;}});
(async()=>{const loyalty=context.window.CafeLoyalty;await loyalty.load();
 assert.equal(node('loyalty-customers').textContent,2,'Both digital visitor and physical-card customer appear');
 assert.equal(node('loyalty-redeemed').textContent,'1 (1 card)');
 assert.ok(node('loyalty-list').innerHTML.includes('&lt;Customer&gt;'));
 assert.ok(node('loyalty-list').innerHTML.includes('Historical'));
 assert.ok(node('loyalty-list').innerHTML.includes('Physical card'));
 assert.ok(node('loyalty-list').innerHTML.includes('Card #7'));
 // Physical card redemption never causes a digital stamp deficit
 const physBal=loyalty.balance('+977-9811111111');
 assert.equal(physBal.available,0);assert.equal(physBal.deficit,0);assert.equal(physBal.physicalSpent,1);assert.equal(physBal.digitalSpent,0);

 // New Session markdown tag + estimate
 node('customer-phone').value='9822222222';
 node('station-name').value='PS5 - Station 1';
 node('ns-loyalty-apply').checked=true;
 node('ns-loyalty-apply').handlers.change();
 assert.equal(node('ns-loyalty-source').value,'physical_card','No digital stamps defaults new session markdown to physical_card');
 node('ns-loyalty-note').value='Card #12';
 const nsMark=loyalty.newSessionMark();
 const tag=loyalty.formatTag(nsMark);
 assert.equal(tag,'[Loyalty Reward: Physical Card | Station: PS5 - Station 1 | Note: Card #12]');
 assert.deepEqual(JSON.parse(JSON.stringify(loyalty.parseTag('note ' + tag))),{source:'physical_card',station:'PS5 - Station 1',note:'Card #12'});
 assert.equal(loyalty.stripTag('note ' + tag),'note');
 assert.equal(loyalty.estimateCredit(90,300),300);
 loyalty.resetNewSession();
 assert.equal(node('ns-loyalty-apply').checked,false);

 // Edit Session markdown
 loyalty.openEdit({id:'act1',status:'Active',customer_phone:'9811111111',notes:tag,loyalty_discount:0});
 assert.equal(node('edit-loyalty-apply').checked,true);
 assert.equal(node('edit-loyalty-source').value,'physical_card');
 assert.equal(node('edit-loyalty-note').value,'Card #12');
 loyalty.openEdit({id:'done1',status:'Completed',customer_phone:'9811111111',notes:'',loyalty_discount:300});
 assert.equal(node('edit-loyalty-apply').disabled,true);
 assert.ok(node('edit-loyalty-status').textContent.includes('redeemed'));

 // Digital checkout flow (existing guarantees)
 nextQuote=quote;
 await loyalty.open({id:'active',status:'Active'});assert.equal(node('checkout-loyalty-apply').hidden,false);node('checkout-loyalty-choice').value='Simulator';node('checkout-loyalty-apply').handlers.click();assert.equal(loyalty.credit({status:'Active'}),200);assert.equal(cleared,1);assert.equal(node('checkout-discount-value').disabled,true);assert.equal(node('checkout-loyalty-choice').disabled,true);
 fail=true;await assert.rejects(loyalty.checkout({id:'active'},{amount:50}),/Concurrent reward/);assert.equal(loyalty.selected().name,'Simulator','Failed save keeps selection for review/retry');fail=false;const saved=await loyalty.checkout({id:'active'},{amount:50});assert.equal(saved.status,'Completed');assert.equal(calls.at(-1).args.p_station,'Simulator');assert.equal(calls.at(-1).args.p_staff_id,'staff');assert.equal(calls.at(-1).args.p_source,'digital');
 node('checkout-loyalty-apply').handlers.click();assert.equal(loyalty.selected(),null);assert.equal(node('checkout-discount-value').disabled,false);

 // Unmarked customer with 0 digital rewards defaults to digital (apply hidden until staff chooses physical card)
 nextQuote=physQuote;
 await loyalty.open({id:'no-mark',status:'Active',notes:''});
 assert.equal(node('checkout-loyalty-source').value,'digital');
 assert.equal(node('checkout-loyalty-apply').hidden,true);
 node('checkout-loyalty-source').value='physical_card';
 node('checkout-loyalty-source').handlers.change();
 assert.equal(node('checkout-loyalty-apply').hidden,false);
 assert.equal(node('checkout-loyalty-note').hidden,false);

 // Marked physical-card session auto-applies booked credit and records p_source + p_note
 await loyalty.open({id:'phys-active',status:'Active',notes:tag});
 assert.equal(loyalty.selected().source,'physical_card');
 assert.equal(loyalty.selected().note,'Card #12');
 assert.equal(loyalty.credit({status:'Active'}),300,'Physical card uses booked-hour credit even with 2 min elapsed');
 await loyalty.checkout({id:'phys-active'},{amount:0});
 assert.equal(calls.at(-1).args.p_source,'physical_card');
 assert.equal(calls.at(-1).args.p_note,'Card #12');

 // Stale response protection
 nextQuote=quote;
 let resolve;pending=new Promise(r=>resolve=r);const stale=loyalty.open({id:'older',status:'Active'});await loyalty.open({id:'newer',status:'Active'});resolve({data:{phone:'old',available:0,progress:9,session_seconds:0,choices:[]}});await stale;assert.ok(node('checkout-loyalty-text').textContent.includes('2/10'),'Late response does not overwrite a different checkout');
 node('checkout-loyalty-choice').value='Station 1';node('checkout-loyalty-apply').handlers.click();loyalty.reset();assert.equal(loyalty.credit({status:'Active'}),0);assert.equal(node('checkout-loyalty-choice').disabled,false);assert.equal(node('checkout-loyalty-apply').textContent,'Use 1 free-hour reward');

 const source=fs.readFileSync('assets/js/dashboard.js','utf8');const billing={window:{CafeLoyalty:{credit:()=>100}},document:{getElementById:node},checkoutDiscountMode:'amount',DISCOUNT_MAX_PERCENT:20,isStationPaused:()=>false,computeOvertimeCharge:()=>({amount:0,minutes:0}),inr:n=>`Rs ${n}`,OVERTIME_GRACE_MINUTES:5};vm.createContext(billing);vm.runInContext(source.slice(source.indexOf('  function discountCapLabel('),source.indexOf('  function setCheckoutDiscountMode(')),billing);
 node('checkout-discount-value').value='0';const result=billing.renderCheckoutBreakdown({status:'Active',station_name:'Station 1',duration_minutes:120,rate:100,extra_stations:[{station:'Simulator',duration_minutes:60,rate:200}],food_items:[{name:'Meal',price:80,qty:1}]});assert.equal(result.grandTotal,380);assert.equal(result.discount.amount,100);assert.ok(node('checkout-breakdown').innerHTML.includes('one station free hour'));
 // Food stays payable even if rewardCredit exceeds station time cost (e.g., paused session with physical card)
 const pausedResult=billing.renderCheckoutBreakdown({status:'Active',station_name:'Station 1',duration_minutes:30,rate:100,extra_stations:[],food_items:[{name:'Meal',price:80,qty:1}]});assert.equal(pausedResult.discount.amount,50);assert.equal(pausedResult.grandTotal,80);

 assert.ok(!source.includes('logVisitToLinkyPot'));assert.ok(!source.includes('linkypotRedeemed'));assert.ok(source.includes('window.CafeLoyalty.checkout(record, updatePayload)'));
 const html=fs.readFileSync('dashboard.html','utf8'),ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]);const nativeIds=ids.filter(id=>id.includes("loyalty"));assert.equal(new Set(nativeIds).size,nativeIds.length);for(const id of elements.keys())if(!id.startsWith('discount-'))assert.ok(ids.includes(id),`Missing DOM ${id}`);assert.ok(html.includes('data-page="page-loyalty" class="sidebar-link"'));assert.ok(!html.includes('id="btn-sync-linkypot"'));
 const schema=fs.readFileSync('supabase/schema.sql','utf8');
 assert.ok(schema.includes(fs.readFileSync('supabase/migrations/20261027_loyalty.sql','utf8').trim()));
 assert.ok(schema.includes(fs.readFileSync('supabase/migrations/20261219_loyalty_physical_card.sql','utf8').trim()));
 console.log('Passed: native loyalty list/search, physical stamp cards, new-session/edit markdowns, auto-apply checkout, food-protection cap, failed-save retry, stale response protection, and page/migration wiring.');
})().catch(error=>{console.error(error);process.exitCode=1;});
