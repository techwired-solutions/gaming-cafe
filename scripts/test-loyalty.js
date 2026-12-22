const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const elements=new Map(),node=id=>{if(!elements.has(id))elements.set(id,{value:'',innerHTML:'',textContent:'',hidden:false,disabled:false,checked:false,dataset:{},classList:{add(){},remove(){},toggle(){}},handlers:{},focus(){},addEventListener(type,fn){this.handlers[type]=fn;}});return elements.get(id);};
const buttons=[node('discount-percent'),node('discount-amount')],chipEls=[];let fail=false,pending=null,rerenders=0,cleared=0,nsRecalcs=0,calls=[],rpcError=null,toasts=[];
const visits=[
 {session_id:'visit',phone:'9800000000',customer_name:'<Customer>',played_seconds:3600,stamps:1,visited_at:'2026-10-26T10:00:00+05:45',historical:true},
 {session_id:'visit-ready',phone:'9833333333',customer_name:'',played_seconds:36000,stamps:10,visited_at:'2026-12-19T12:00:00+05:45',historical:false},
 {session_id:'visit-prior',phone:'9844444444',customer_name:'Sita',played_seconds:36000,stamps:10,visited_at:'2026-12-18T12:00:00+05:45',historical:true},
 {session_id:'visit-name-only',phone:'name:rohan',customer_name:'Rohan',played_seconds:7200,stamps:2,visited_at:'2026-12-19T14:00:00+05:45',historical:false},
 {session_id:'visit-user-only',phone:'user:rohan-2',customer_name:'Rohan',played_seconds:3600,stamps:1,visited_at:'2026-12-20T10:00:00+05:45',historical:false}
];
const rewards=[
 {id:'phys1',phone:'9811111111',station_name:'PS5 - Station 1',discount:300,staff_name:'Admin',source:'physical_card',note:'Card #7',created_at:'2026-12-19T10:00:00+05:45',voided_at:null},
 {id:'prior1',phone:'9844444444',session_id:null,station_name:'Physical card (prior)',discount:0,staff_name:'Admin',source:'prior_physical_card',note:'Used before old records added',created_at:'2026-12-22T10:00:00+05:45',voided_at:null}
];
const profiles=[{loyalty_key:'user:rohan-2',display_name:'Rohan',phone_number:'',username:'rohan-2'}];
const adjustments=[{id:'adj1',phone:'name:rohan',stamp_delta:3,note:'Synced from card',staff_name:'Admin',created_at:'2026-12-22T11:00:00+05:45',voided_at:null}];
const quote={phone:'9800000000',loyalty_key:'9800000000',has_phone:true,available:1,progress:2,session_seconds:5400,physical_redeemed:0,choices:[{name:'Station 1',credit:100,minutes:60,booked_credit:100,booked_minutes:60},{name:'Simulator',credit:200,minutes:60,booked_credit:200,booked_minutes:60}]};
const physQuote={phone:'9811111111',loyalty_key:'9811111111',has_phone:true,available:0,progress:0,session_seconds:120,physical_redeemed:1,choices:[{name:'PS5 - Station 1',credit:10,minutes:2,booked_credit:300,booked_minutes:60}]};
const nameQuote={phone:'name:rohan',loyalty_key:'name:rohan',has_phone:false,available:0,progress:2,session_seconds:3600,physical_redeemed:0,choices:[{name:'PS5 - Station 1',credit:300,minutes:60,booked_credit:300,booked_minutes:60}]};
let nextQuote=quote;
const context={window:{},document:{getElementById:node,querySelectorAll:sel=>sel.includes('discount-mode-btn')?buttons:chipEls},console};vm.createContext(context);vm.runInContext(fs.readFileSync('assets/js/loyalty.js','utf8'),context);
const db={from(table){return {select(){return this},order(){return this},range:async()=>({data:table==='loyalty_visits'?visits:table==='loyalty_rewards'?rewards:table==='loyalty_profiles'?profiles:table==='loyalty_adjustments'?adjustments:[],error:null})};},async rpc(name,args){calls.push({name,args});if(name==='loyalty_quote'){if(pending){const task=pending;pending=null;return task;}return {data:nextQuote,error:null};}if(rpcError){const err=rpcError;rpcError=null;return {error:err};}return fail?{error:Error('Concurrent reward spent')}:{data:{id:args.p_session_id,status:'Completed'},error:null};}};
context.window.CafeLoyalty.init({db:()=>db,staff:()=>({id:'staff'}),toast:m=>toasts.push(m),clearDiscount(){cleared++;},recalcNewSession(){nsRecalcs++;},rerender(){rerenders++;}});
(async()=>{const loyalty=context.window.CafeLoyalty;await loyalty.load();
 assert.equal(node('loyalty-customers').textContent,6,'Lists digital, phone-only, name-only, @username, prior-redeemed, and physical-card customers');
 assert.equal(node('loyalty-redeemed').textContent,'2 (2 card)');
 assert.equal(node('loyalty-ready').textContent,1);
 assert.ok(node('loyalty-list').innerHTML.includes('&lt;Customer&gt;'));
 assert.ok(node('loyalty-list').innerHTML.includes('Historical'));
 assert.ok(node('loyalty-list').innerHTML.includes('Physical card'));
 assert.ok(node('loyalty-list').innerHTML.includes('Physical card (prior)'));
 assert.ok(node('loyalty-list').innerHTML.includes('data-loyalty-mark-redeemed="9833333333"'));
 assert.ok(node('loyalty-list').innerHTML.includes('data-loyalty-void="prior1"'));
 assert.ok(node('loyalty-list').innerHTML.includes('data-loyalty-progress="name:rohan"'));
 assert.ok(node('loyalty-list').innerHTML.includes('data-loyalty-void-adj="adj1"'));
 assert.ok(node('loyalty-list').innerHTML.includes('Progress adjustments'));
 assert.equal(loyalty.balance('name:rohan').stamps,5,'Adjustment +3 lifts Rohan from 2 to 5 stamps');
 assert.equal(loyalty.balance('name:rohan').progress,5);
 assert.ok(node('loyalty-list').innerHTML.includes('Card #7'));
 assert.ok(node('loyalty-list').innerHTML.includes('No phone'));
 assert.ok(node('loyalty-list').innerHTML.includes('@rohan-2'));
 assert.ok(node('loyalty-list').innerHTML.includes('No name'));

 // Prior physical card redemption deducts from available free hours while live physical_card does not
 const priorBal=loyalty.balance('9844444444');
 assert.equal(priorBal.available,0,'Prior physical card marks the available free hour as redeemed');
 assert.equal(priorBal.priorPhysicalSpent,1);
 assert.equal(priorBal.physicalSpent,1);
 assert.equal(priorBal.digitalSpent,1);
 assert.equal(priorBal.deficit,0);

 // Clickable KPI / filter chips
 loyalty.setFilter('available');
 assert.ok(node('loyalty-list').innerHTML.includes('9833333333'));
 assert.ok(!node('loyalty-list').innerHTML.includes('Rohan'),'Available filter excludes customers with 0 free hours');
 loyalty.setFilter('available'); // toggle back to all
 assert.equal(loyalty.getFilter(),'all');
 loyalty.setFilter('no_phone');
 assert.ok(node('loyalty-list').innerHTML.includes('Rohan'));
 assert.ok(node('loyalty-list').innerHTML.includes('@rohan-2'));
 assert.ok(!node('loyalty-list').innerHTML.includes('9833333333'));
 loyalty.setFilter('no_name');
 assert.ok(node('loyalty-list').innerHTML.includes('9833333333'));
 assert.ok(!node('loyalty-list').innerHTML.includes('Rohan'));
 loyalty.setFilter('all');

 // Name-only / phone-only / unique username key helpers
 assert.equal(loyalty.loyaltyKey('','Rohan',''),'name:rohan');
 assert.equal(loyalty.loyaltyKey('','Rohan','Rohan 2'),'user:rohan-2');
 assert.equal(loyalty.loyaltyKey('+977-9841234567','Rohan','rohan-2'),'9841234567');
 assert.equal(loyalty.loyaltyKey('','Walk-in Customer',''),'');

 // Physical card redemption never causes a digital stamp deficit
 const physBal=loyalty.balance('+977-9811111111');
 assert.equal(physBal.available,0);assert.equal(physBal.deficit,0);assert.equal(physBal.physicalSpent,1);assert.equal(physBal.digitalSpent,0);

 // New Session markdown tag with name-only + unique username
 node('customer-phone').value='';
 node('customer-name').value='Rohan';
 node('ns-loyalty-username').value='Rohan 3';
 node('station-name').value='PS5 - Station 1';
 node('ns-loyalty-apply').checked=true;
 node('ns-loyalty-apply').handlers.change();
 assert.equal(node('ns-loyalty-source').value,'physical_card');
 node('ns-loyalty-note').value='Card #12';
 const nsMark=loyalty.newSessionMark();
 const tag=loyalty.formatTag(nsMark);
 assert.equal(tag,'[Loyalty Reward: Physical Card | User: rohan-3 | Station: PS5 - Station 1 | Note: Card #12]');
 assert.deepEqual(JSON.parse(JSON.stringify(loyalty.parseTag('note ' + tag))),{source:'physical_card',station:'PS5 - Station 1',note:'Card #12',username:'rohan-3'});
 assert.equal(loyalty.stripTag('note ' + tag),'note');
 assert.equal(loyalty.estimateCredit(90,300),300);
 loyalty.resetNewSession();
 assert.equal(node('ns-loyalty-apply').checked,false);
 assert.equal(node('ns-loyalty-username').value,'');

 // Edit details modal saves profile update / merge
 loyalty.openEditCustomer('name:rohan');
 assert.equal(node('loyalty-edit-name').value,'Rohan');
 node('loyalty-edit-phone').value='9855555555';
 node('loyalty-edit-username').value='rohan-main';
 await node('loyalty-edit-form').handlers.submit({preventDefault(){}});
 assert.equal(calls.at(-1).name,'loyalty_update_customer');
 assert.equal(calls.at(-1).args.p_old_key,'name:rohan');
 assert.equal(calls.at(-1).args.p_phone,'9855555555');
 assert.equal(calls.at(-1).args.p_username,'rohan-main');

 // Mark available free hour as redeemed via prior physical card
 loyalty.openMarkRedeemed('9833333333');
 assert.equal(node('loyalty-redeem-count').max,'1');
 node('loyalty-redeem-note').value='Card #21';
 node('loyalty-redeem-discount').value='0';
 await node('loyalty-redeem-form').handlers.submit({preventDefault(){}});
 assert.equal(calls.at(-1).name,'loyalty_mark_redeemed');
 assert.equal(calls.at(-1).args.p_loyalty_key,'9833333333');
 assert.equal(calls.at(-1).args.p_count,1);
 assert.equal(calls.at(-1).args.p_note,'Card #21');
 assert.equal(calls.at(-1).args.p_discount,0);
 await loyalty.voidManualReward('prior1');
 assert.equal(calls.at(-1).name,'loyalty_void_manual_reward');
 assert.equal(calls.at(-1).args.p_reward_id,'prior1');

 // Edit / restart progress toward next reward
 loyalty.openEditProgress('name:rohan');
 assert.equal(node('loyalty-progress-target').value,'5');
 node('loyalty-progress-restart').handlers.click();
 assert.equal(node('loyalty-progress-target').value,'0');
 assert.ok(node('loyalty-progress-preview').textContent.includes('−5 stamps'));
 node('loyalty-progress-note').value='Card reset';
 await node('loyalty-progress-form').handlers.submit({preventDefault(){}});
 assert.equal(calls.at(-1).name,'loyalty_set_progress');
 assert.equal(calls.at(-1).args.p_loyalty_key,'name:rohan');
 assert.equal(calls.at(-1).args.p_target_progress,0);
 assert.equal(calls.at(-1).args.p_note,'Card reset');
 node('loyalty-progress-target').value='10';
 node('loyalty-progress-target').handlers.input();
 assert.ok(node('loyalty-progress-preview').textContent.includes('+1 free hr'));
 await loyalty.voidAdjustment('adj1');
 assert.equal(calls.at(-1).name,'loyalty_void_adjustment');
 assert.equal(calls.at(-1).args.p_adjustment_id,'adj1');

 // Checkout works for name-only customer with physical card
 nextQuote=nameQuote;
 await loyalty.open({id:'name-active',status:'Active',notes:loyalty.formatTag({source:'physical_card',station:'PS5 - Station 1',note:'Card #9'})});
 assert.equal(loyalty.selected().source,'physical_card');
 assert.ok(node('checkout-loyalty-text').textContent.includes('no phone'));

 // Edit Session markdown
 loyalty.openEdit({id:'act1',status:'Active',customer_phone:'9811111111',notes:tag,loyalty_discount:0});
 assert.equal(node('edit-loyalty-apply').checked,true);
 assert.equal(node('edit-loyalty-source').value,'physical_card');
 assert.equal(node('edit-loyalty-note').value,'Card #12');
 assert.equal(node('edit-loyalty-username').value,'rohan-3');
 loyalty.openEdit({id:'done1',status:'Completed',customer_phone:'9811111111',notes:'',loyalty_discount:300});
 assert.equal(node('edit-loyalty-apply').disabled,true);
 assert.ok(node('edit-loyalty-status').textContent.includes('redeemed'));

 // Digital checkout flow (existing guarantees)
 nextQuote=quote;
 const clearedBefore=cleared;
 await loyalty.open({id:'active',status:'Active'});assert.equal(node('checkout-loyalty-apply').hidden,false);node('checkout-loyalty-choice').value='Simulator';node('checkout-loyalty-apply').handlers.click();assert.equal(loyalty.credit({status:'Active'}),200);assert.equal(cleared,clearedBefore+1);assert.equal(node('checkout-discount-value').disabled,true);assert.equal(node('checkout-loyalty-choice').disabled,true);
 fail=true;await assert.rejects(loyalty.checkout({id:'active'},{amount:50}),/Concurrent reward/);assert.equal(loyalty.selected().name,'Simulator','Failed save keeps selection for review/retry');fail=false;const saved=await loyalty.checkout({id:'active'},{amount:50});assert.equal(saved.status,'Completed');assert.equal(calls.at(-1).args.p_station,'Simulator');assert.equal(calls.at(-1).args.p_staff_id,'staff');assert.equal(calls.at(-1).args.p_source,'digital');
 node('checkout-loyalty-apply').handlers.click();assert.equal(loyalty.selected(),null);assert.equal(node('checkout-discount-value').disabled,false);

 // Unmarked customer with 0 digital rewards defaults to digital
 nextQuote=physQuote;
 await loyalty.open({id:'no-mark',status:'Active',notes:''});
 assert.equal(node('checkout-loyalty-source').value,'digital');
 assert.equal(node('checkout-loyalty-apply').hidden,true);
 node('checkout-loyalty-source').value='physical_card';
 node('checkout-loyalty-source').handlers.change();
 assert.equal(node('checkout-loyalty-apply').hidden,false);
 assert.equal(node('checkout-loyalty-note').hidden,false);

 // Marked physical-card session auto-applies booked credit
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
 const pausedResult=billing.renderCheckoutBreakdown({status:'Active',station_name:'Station 1',duration_minutes:30,rate:100,extra_stations:[],food_items:[{name:'Meal',price:80,qty:1}]});assert.equal(pausedResult.discount.amount,50);assert.equal(pausedResult.grandTotal,80);

 const html=fs.readFileSync('dashboard.html','utf8'),ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]);const nativeIds=ids.filter(id=>id.includes('loyalty'));assert.equal(new Set(nativeIds).size,nativeIds.length);
 for(const id of elements.keys())if(!id.startsWith('discount-'))assert.ok(ids.includes(id),`Missing DOM ${id}`);
 for(const kpi of ['all','stamps','available','redeemed'])assert.ok(html.includes(`data-loyalty-kpi="${kpi}"`),`Missing loyalty KPI ${kpi}`);
 const schema=fs.readFileSync('supabase/schema.sql','utf8');
 assert.ok(schema.includes(fs.readFileSync('supabase/migrations/20261027_loyalty.sql','utf8').trim()));
 assert.ok(schema.includes(fs.readFileSync('supabase/migrations/20261219_loyalty_physical_card.sql','utf8').trim()));
 assert.ok(schema.includes(fs.readFileSync('supabase/migrations/20261220_loyalty_name_profiles.sql','utf8').trim()));
 assert.ok(schema.includes(fs.readFileSync('supabase/migrations/20261222_sessions_payment_columns.sql','utf8').trim()));
 assert.ok(schema.includes(fs.readFileSync('supabase/migrations/20261222_loyalty_prior_physical_redeem.sql','utf8').trim()));
 assert.ok(schema.includes(fs.readFileSync('supabase/migrations/20261222_loyalty_progress_adjustments.sql','utf8').trim()));
 console.log('Passed: clickable loyalty KPI/filter chips, name-only/phone-only/username profiles, duplicate disambiguation, physical stamp cards, edit/merge RPC, new-session/edit markdowns, auto-apply checkout, food-protection cap, and migration parity.');
})().catch(error=>{console.error(error);process.exitCode=1;});
