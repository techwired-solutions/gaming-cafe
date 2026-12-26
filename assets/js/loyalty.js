/* Native hourly loyalty. Awards, pause intervals and reward spending are database-owned. */
(function(){'use strict';
 let env,visits=[],rewards=[],profiles=[],adjustments=[],ready=false,profilesReady=false,adjustmentsReady=false,quote=null,selected=null,opening=0,loading=false,queued=false,activeFilter='all',editingBusy=false;
 const debounce=(fn,wait=180)=>{let t=null;return (...args)=>{clearTimeout(t);t=setTimeout(()=>fn(...args),wait);};};
 const $=id=>document.getElementById(id),esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const money=n=>'रु '+Number(n||0).toLocaleString('en-IN',{maximumFractionDigits:2});
 const duration=n=>`${Math.floor(n/3600)}h ${Math.floor(n%3600/60)}m`;
 const TAG_RE=/\[Loyalty Reward:\s*([^\]]*)\]/gi;
 const sourceLabel=s=>s==='prior_physical_card'?'Physical card (prior)':s==='physical_card'?'Physical card':'Digital';
 const GENERIC_NAMES=new Set(['','-','—','–','n/a','na','none','nil','null','internal','internal sale','owner','owner use','staff','walk-in','walk in','walk-in customer','counter','counter sale','unknown','guest','customer','cash','cash sale']);
 const FILTER_LABELS={all:'All customers',stamps:'With stamps',available:'Free hours available',redeemed:'Has redeemed',no_phone:'No phone number',no_name:'Phone only (no name)'};
 function slugify(raw){return String(raw||'').trim().toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'');}
 function cleanName(raw){const s=String(raw||'').trim(),low=s.toLowerCase();if(GENERIC_NAMES.has(low)||low.startsWith('internal sale'))return '';return s;}
 function normalizePhone(raw){const d=String(raw||'').replace(/^00/,'').replace(/[^0-9]/g,'');if(d.length===13&&d.startsWith('977'))return d.slice(3);return d.length>=7&&d.length<=15?d:'';}
 function normalizeKey(raw){const s=String(raw||'').trim();if(/^(name|user):/i.test(s))return s.toLowerCase();return normalizePhone(s);}
 function loyaltyKey(phone,name,username){const p=normalizePhone(phone);if(p)return p;const u=slugify(username);if(u)return 'user:'+u;const cn=cleanName(name);if(cn){const sl=slugify(cn);if(sl)return 'name:'+sl;}return '';}
 function isPhoneKey(key){return /^\d{7,15}$/.test(String(key||''));}
 function isUserKey(key){return /^user:/.test(String(key||''));}
 function isNameKey(key){return /^name:/.test(String(key||''));}
 function parseTag(notes){const m=String(notes||'').match(/\[Loyalty Reward:\s*([^\]]*)\]/i);if(!m)return null;const parts=m[1].split('|').map(x=>x.trim()).filter(Boolean),head=(parts[0]||'').toLowerCase(),source=head.includes('physical')?'physical_card':'digital';let station='',note='',username='';parts.slice(1).forEach(p=>{if(/^station:/i.test(p))station=p.slice(8).trim();else if(/^note:/i.test(p))note=p.slice(5).trim();else if(/^user:/i.test(p))username=slugify(p.slice(5).trim());});return {source,station,note,username};}
 function stripTag(notes){return String(notes||'').replace(TAG_RE,'').replace(/\s{2,}/g,' ').trim();}
 function formatTag({source,station,note,username}={}){const parts=[source==='physical_card'?'Physical Card':'Digital'];if(username&&slugify(username))parts.push('User: '+slugify(username));if(station&&String(station).trim())parts.push('Station: '+String(station).trim().replace(/[|\]]/g,''));if(note&&String(note).trim())parts.push('Note: '+String(note).trim().replace(/[|\]]/g,''));return `[Loyalty Reward: ${parts.join(' | ')}]`;}
 function formatRedeemedTag({source,discount,note}={}){const parts=[source==='physical_card'?'Physical Card':'Digital'];if(Number(discount)>0)parts.push('-'+money(discount));if(note&&String(note).trim())parts.push(String(note).trim().replace(/[|\]]/g,''));return `[Loyalty Redeemed: ${parts.join(' | ')}]`;}
 function hasRedeemedTag(notes){return /\[Loyalty Redeemed:\s*([^\]]*)\]/i.test(String(notes||''));}
 function estimateCredit(minutes,rate){const m=Math.min(60,Math.max(0,Number(minutes)||0)),r=Math.max(0,Number(rate)||0);return m>0&&r>0?Math.round(m/60*r):0;}
 function profileFor(key){return profiles.find(p=>p.loyalty_key===key)||null;}
 function balance(keyOrPhone){const key=normalizeKey(keyOrPhone)||String(keyOrPhone||'').trim();const own=visits.filter(v=>v.phone===key),carried=window.CafeArchive?.carry().find(c=>c.phone===key),activeAdj=adjustments.filter(a=>a.phone===key&&!a.voided_at),adjustmentStamps=activeAdj.reduce((n,a)=>n+Number(a.stamp_delta||0),0),active=rewards.filter(r=>r.phone===key&&!r.voided_at),digitalSpent=active.filter(r=>(r.source||'digital')!=='physical_card').length,physicalSpent=active.filter(r=>r.source==='physical_card'||r.source==='prior_physical_card').length,priorPhysicalSpent=active.filter(r=>r.source==='prior_physical_card').length,spent=active.length,stamps=Math.max(0,own.reduce((n,v)=>n+v.stamps,0)+Number(carried?.stamps||0)+adjustmentStamps),prof=profileFor(key);return {phone:key,key,profile:prof,own,carried,activeAdj,adjustmentStamps,spent,digitalSpent,physicalSpent,priorPhysicalSpent,stamps,available:Math.max(0,Math.floor(stamps/10)-digitalSpent),progress:Math.max(0,stamps-digitalSpent*10)%10,deficit:Math.max(0,digitalSpent*10-stamps)};}
 function choiceCredit(c,source){if(!c)return 0;return source==='physical_card'?Number(c.booked_credit??c.credit??0):Number(c.credit??0);}
 function choiceMinutes(c,source){if(!c)return 0;return Math.floor(source==='physical_card'?Number(c.booked_minutes??c.minutes??0):Number(c.minutes??0));}
 function currentSource(){const el=$('checkout-loyalty-source');return el&&el.value==='physical_card'?'physical_card':'digital';}
 function currentNote(){const el=$('checkout-loyalty-note');return el?String(el.value||'').trim():'';}
 function applyButtonLabel(source){return source==='physical_card'?'Use 1 physical-card reward':'Use 1 free-hour reward';}
 async function all(table,orderCol){let result=[];for(let offset=0;;offset+=1000){const {data,error}=await env.db().from(table).select('*').order(orderCol||(table==='loyalty_visits'?'session_id':table==='loyalty_profiles'?'loyalty_key':'id')).range(offset,offset+999);if(error)throw error;result.push(...data);if(data.length<1000)return result;}}
 async function load(){if(!env?.db())return;if(loading){queued=true;return;}loading=true;try{[visits,rewards]=await Promise.all([all('loyalty_visits'),all('loyalty_rewards')]);try{profiles=await all('loyalty_profiles','loyalty_key');profilesReady=true;}catch(e){profiles=[];profilesReady=false;}try{adjustments=await all('loyalty_adjustments','id');adjustmentsReady=true;}catch(e){adjustments=[];adjustmentsReady=false;}ready=true;if($('loyalty-status')){const msgs=[];if(!profilesReady)msgs.push('To track name-only customers & unique usernames, run supabase/migrations/20261220_loyalty_name_profiles.sql in Supabase SQL Editor, then refresh.');if(!adjustmentsReady)msgs.push('To edit or restart stamp progress, run supabase/migrations/20261222_loyalty_progress_adjustments.sql in Supabase SQL Editor, then refresh.');$('loyalty-status').textContent=msgs.join(' ');}render();syncNewSession();}catch(error){ready=false;if($('loyalty-status'))$('loyalty-status').textContent=['42P01','PGRST205','PGRST202'].includes(error.code)?'Activate native loyalty: run supabase/migrations/20261027_loyalty.sql in Supabase SQL Editor, then refresh.':'Could not load loyalty: '+error.message;}finally{loading=false;if(queued){queued=false;load();}}}
 function customerRecords(){
  const keys=[...new Set(visits.map(v=>v.phone).concat(rewards.map(r=>r.phone),adjustments.map(a=>a.phone),(window.CafeArchive?.carry()||[]).map(c=>c.phone),profiles.map(p=>p.loyalty_key)))].filter(Boolean);
  return keys.map(key=>{
   const b=balance(key),ordered=[...b.own].sort((a,b)=>String(b.visited_at).localeCompare(String(a.visited_at)));
   const rawPhone=b.profile?.phone_number||(isPhoneKey(key)?key:'');
   const hasPhone=!!normalizePhone(rawPhone);
   const username=b.profile?.username||(isUserKey(key)?key.slice(5):'');
   const rawName=cleanName(b.profile?.display_name)||cleanName(ordered[0]?.customer_name)||cleanName(b.carried?.customer_name)||'';
   const hasName=!!rawName;
   const displayName=rawName||(username?'@'+username:rawPhone||key);
   const playedSeconds=b.own.reduce((n,v)=>n+v.played_seconds,0)+Number(b.carried?.played_seconds||0);
   return {...b,ordered,rawPhone,hasPhone,username,rawName,hasName,displayName,playedSeconds};
  });
 }
 function syncFilterUI(visibleCount,totalCount){
  if(typeof document==='undefined')return;
  document.querySelectorAll('#loyalty-kpis [data-loyalty-kpi]').forEach(card=>{
   const active=card.dataset.loyaltyKpi===activeFilter;
   card.classList.toggle('active',active);
   card.setAttribute('aria-pressed',String(active));
  });
  document.querySelectorAll('[data-loyalty-chip]').forEach(chip=>{
   const active=chip.dataset.loyaltyChip===activeFilter;
   chip.classList.toggle('active',active);
  });
  const labelEl=$('loyalty-filter-label');
  if(labelEl){
   labelEl.textContent=activeFilter==='all'?`Showing ${visibleCount} of ${totalCount}`:`Filter: ${FILTER_LABELS[activeFilter]||activeFilter} (${visibleCount} of ${totalCount})`;
  }
 }
 function setFilter(filter){
  const next=FILTER_LABELS[filter]?filter:'all';
  activeFilter=(next!=='all'&&activeFilter===next)?'all':next;
  render();
 }
 function matchesFilter(c,filter){
  if(filter==='available')return c.available>0;
  if(filter==='stamps')return c.stamps>0;
  if(filter==='redeemed')return c.spent>0;
  if(filter==='no_phone')return !c.hasPhone;
  if(filter==='no_name')return c.hasPhone&&!c.hasName;
  return true;
 }
 function render(){
  const allCustomers=customerRecords();
  const query=($('loyalty-search')?.value||'').trim().toLowerCase();
  let totalStamps=0,totalReady=0,totalRedeemed=0,totalPhysical=0;
  allCustomers.forEach(c=>{totalStamps+=c.stamps;totalReady+=c.available;totalRedeemed+=c.spent;totalPhysical+=c.physicalSpent;});
  const filtered=allCustomers.filter(c=>{
   if(!matchesFilter(c,activeFilter))return false;
   if(!query)return true;
   const hay=`${c.displayName} ${c.rawName} ${c.rawPhone} ${c.username?'@'+c.username+' '+c.username:''} ${c.hasPhone?'':'no phone'} ${c.hasName?'':'no name phone only'}`.toLowerCase();
   return hay.includes(query);
  });
  const rows=filtered.map(c=>{
   const history=c.ordered.map(v=>`<tr><td>${v.start_time||v.visited_at?esc(new Date(v.start_time||v.visited_at).toLocaleString('en-GB',{timeZone:'Asia/Kathmandu'})):'Not recorded'}</td><td>${v.end_time?esc(new Date(v.end_time).toLocaleString('en-GB',{timeZone:'Asia/Kathmandu'})):'Not recorded'}</td><td>${duration(v.played_seconds)}${v.historical?' <small class="inv-muted block mt-1">Historical</small>':''}</td><td>${v.stamps}</td></tr>`).join('');
   const used=rewards.filter(r=>r.phone===c.key).sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at))).map(r=>{const isPrior=r.source==='prior_physical_card',isPhys=r.source==='physical_card'||isPrior;const badge=isPrior?'<span class="inv-badge inv-badge-low">Physical card (prior)</span>':isPhys?'<span class="inv-badge inv-badge-low">Physical card</span>':'<span class="inv-badge">Digital</span>';const amtText=Number(r.discount)>0?money(r.discount):'Prior redemption';const notePart=r.note?` · <em>${esc(r.note)}</em>`:'';const undoBtn=(isPrior&&!r.session_id&&!r.voided_at)?` <button type="button" class="inv-button ml-2" style="padding:.12rem .45rem;font-size:.68rem;" data-loyalty-void="${esc(r.id)}">Undo</button>`:'';return `<li class="flex flex-wrap items-center gap-1">${esc(new Date(r.created_at).toLocaleDateString('en-GB',{timeZone:'Asia/Kathmandu'}))} · ${esc(r.station_name)} · ${amtText} · ${badge} · ${r.voided_at?'Reversed':'Redeemed'} · ${esc(r.staff_name)}${notePart}${undoBtn}</li>`;}).join('');
   const spentDigitalOnly=Math.max(0,c.digitalSpent-c.priorPhysicalSpent);
   const spentParts=[];if(spentDigitalOnly>0)spentParts.push(`${spentDigitalOnly} digital`);if(c.physicalSpent>0)spentParts.push(`${c.physicalSpent} physical card${c.priorPhysicalSpent>0?` (${c.priorPhysicalSpent} prior)`:''}`);
   const spentBreakdown=spentParts.length>0&&c.physicalSpent>0?` (${spentParts.join(', ')})`:'';
   const badges=[
    c.username?`<span class="inv-badge">@${esc(c.username)}</span>`:'',
    !c.hasPhone?`<span class="inv-badge inv-badge-low">No phone</span>`:'',
    c.hasPhone&&!c.hasName?`<span class="inv-badge">No name</span>`:'',
    c.available>0?`<span class="inv-badge" style="color:#047857;background:rgba(16,185,129,.15)">${c.available} free hr</span>`:''
   ].filter(Boolean).join(' ');
   const contactPart=c.hasPhone?esc(c.rawPhone):(c.username?`@${esc(c.username)}`:'Name only');
   const adjHistory=adjustments.filter(a=>a.phone===c.key).sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at))).map(a=>{const sign=Number(a.stamp_delta)>0?'+':'−',abs=Math.abs(Number(a.stamp_delta)||0);const badge=`<span class="inv-badge${Number(a.stamp_delta)<0?' inv-badge-low':''}">${sign}${abs} stamp${abs===1?'':'s'}</span>`;const notePart=a.note?` · <em>${esc(a.note)}</em>`:'';const undoBtn=!a.voided_at?` <button type="button" class="inv-button ml-2" style="padding:.12rem .45rem;font-size:.68rem;" data-loyalty-void-adj="${esc(a.id)}">Undo</button>`:'';return `<li class="flex flex-wrap items-center gap-1">${esc(new Date(a.created_at).toLocaleDateString('en-GB',{timeZone:'Asia/Kathmandu'}))} · ${badge} · ${a.voided_at?'Reversed':'Applied'} · ${esc(a.staff_name)}${notePart}${undoBtn}</li>`;}).join('');
   const markBtn=c.available>0?`<button type="button" class="inv-button inv-primary" data-loyalty-mark-redeemed="${esc(c.key)}">Mark redeemed</button>`:'';
   const progBtn=`<button type="button" class="inv-button" data-loyalty-progress="${esc(c.key)}">Edit progress</button>`;
   return `<details class="inv-surface rounded-xl p-4 mb-3"><summary class="cursor-pointer flex flex-wrap items-center justify-between gap-2"><div class="min-w-0"><strong>${esc(c.displayName)}</strong> · ${contactPart} ${badges}<span class="block inv-muted text-sm">${duration(c.playedSeconds)} played · ${c.stamps} lifetime stamps${c.adjustmentStamps?` (${c.adjustmentStamps>0?'+':''}${c.adjustmentStamps} adj)`:''} · ${c.progress}/10 toward next reward · ${c.available} free hour(s) available</span></div></summary><div class="mt-3"><div class="flex flex-wrap items-center justify-between gap-2 mb-2"><p class="text-sm">${c.spent} reward(s) redeemed${spentBreakdown}${c.deficit?` · ${c.deficit} stamps to recover after corrected visits`:''}</p><div class="flex flex-wrap items-center gap-2">${markBtn}${progBtn}<button type="button" class="inv-button" data-loyalty-edit="${esc(c.key)}">Edit details</button></div></div>${c.carried?`<p class="inv-muted text-sm mb-2">Archived visits: ${Number(c.carried.visits)} · ${Number(c.carried.stamps)} stamps retained · ${duration(Number(c.carried.played_seconds))}. Visit details are in the downloaded archives.</p>`:''}<div class="overflow-x-auto"><table class="inv-table loyalty-visit-table w-full text-sm"><colgroup><col style="width:32%"><col style="width:32%"><col style="width:24%"><col style="width:12%"></colgroup><thead><tr><th scope="col">Start time (Nepal)</th><th scope="col">End time (Nepal)</th><th scope="col">Playing time</th><th scope="col">Stamps</th></tr></thead><tbody>${history||(c.carried?'<tr><td colspan="4">Visit details are in your downloaded archives.</td></tr>':'<tr><td colspan="4">No eligible visits</td></tr>')}</tbody></table></div>${used?`<p class="font-semibold mt-3">Reward history</p><ul class="text-sm inv-muted space-y-1 mt-1">${used}</ul>`:''}${adjHistory?`<p class="font-semibold mt-3">Progress adjustments</p><ul class="text-sm inv-muted space-y-1 mt-1">${adjHistory}</ul>`:''}</div></details>`;
  }).join('');
  if($('loyalty-customers'))$('loyalty-customers').textContent=allCustomers.length;
  if($('loyalty-stamps'))$('loyalty-stamps').textContent=totalStamps;
  if($('loyalty-ready'))$('loyalty-ready').textContent=totalReady;
  const redeemedEl=$('loyalty-redeemed');if(redeemedEl)redeemedEl.textContent=totalPhysical>0?`${totalRedeemed} (${totalPhysical} card)`:totalRedeemed;
  syncFilterUI(filtered.length,allCustomers.length);
  const emptyMsg=activeFilter!=='all'?`No customers match "${FILTER_LABELS[activeFilter]||activeFilter}". Click All to clear the filter.`:'No matching loyalty customers yet. Completed gaming sessions with a name, phone, or physical card redemption will appear here.';
  if($('loyalty-list'))$('loyalty-list').innerHTML=rows||`<p class="inv-muted">${esc(emptyMsg)}</p>`;
 }
 function populateCheckoutChoices(source,preferredStation){
  const selEl=$('checkout-loyalty-choice'),noteEl=$('checkout-loyalty-note');
  if(!quote||!selEl)return;
  const eligible=quote.choices.filter(c=>choiceCredit(c,source)>0);
  selEl.innerHTML=eligible.map(c=>`<option value="${esc(c.name)}">${esc(c.name)} · up to ${choiceMinutes(c,source)} min · ${money(choiceCredit(c,source))} credit</option>`).join('');
  if(preferredStation&&eligible.some(c=>c.name.toLowerCase()===preferredStation.toLowerCase())){selEl.value=eligible.find(c=>c.name.toLowerCase()===preferredStation.toLowerCase()).name;}
  if(noteEl)noteEl.hidden=source!=='physical_card';
  return eligible;
 }
 function syncCheckoutControls(record){
  const srcEl=$('checkout-loyalty-source'),selEl=$('checkout-loyalty-choice'),applyEl=$('checkout-loyalty-apply'),noteEl=$('checkout-loyalty-note');
  const hasId=!!(quote&&(quote.loyalty_key||quote.phone));
  if(!quote||!record||record.status!=='Active'||!hasId){if(srcEl)srcEl.hidden=true;if(selEl)selEl.hidden=true;if(applyEl)applyEl.hidden=true;if(noteEl)noteEl.hidden=true;return;}
  const source=currentSource();
  const canDigital=quote.available>0;
  const eligible=populateCheckoutChoices(source);
  const canUse=eligible.length>0&&(source==='physical_card'||canDigital);
  if(srcEl)srcEl.hidden=!(quote.choices.length>0);
  if(selEl)selEl.hidden=!eligible.length;
  if(applyEl){applyEl.hidden=!canUse;if(!selected)applyEl.textContent=applyButtonLabel(source);}
  if(noteEl)noteEl.hidden=source!=='physical_card';
 }
 function lockDiscount(on){document.querySelectorAll('.discount-mode-btn').forEach(b=>b.disabled=on);const v=$('checkout-discount-value');if(v)v.disabled=on;}
 function reset(){
  opening++;quote=null;selected=null;
  const selEl=$('checkout-loyalty-choice'),srcEl=$('checkout-loyalty-source'),noteEl=$('checkout-loyalty-note'),applyEl=$('checkout-loyalty-apply');
  if(selEl){selEl.disabled=false;selEl.hidden=true;}
  if(srcEl){srcEl.disabled=false;srcEl.value='digital';srcEl.hidden=true;}
  if(noteEl){noteEl.disabled=false;noteEl.value='';noteEl.hidden=true;}
  if(applyEl){applyEl.textContent='Use 1 free-hour reward';applyEl.hidden=true;}
  lockDiscount(false);
 }
 async function open(record){
  reset();const token=opening;$('checkout-loyalty').hidden=false;$('checkout-loyalty-text').textContent='Checking hourly stamps and free-hour rewards…';
  const mark=parseTag(record.notes);
  try{
   const {data,error}=await env.db().rpc('loyalty_quote',{p_session_id:record.id});
   if(token!==opening)return;
   if(error)throw error;
   quote=data;
   const hasId=!!(data.loyalty_key||data.phone);
   if(!hasId){$('checkout-loyalty-text').textContent='Add a customer name, unique username, or phone in Edit Session to earn stamps or redeem a reward.';return;}
   const srcEl=$('checkout-loyalty-source'),noteEl=$('checkout-loyalty-note'),selEl=$('checkout-loyalty-choice'),applyEl=$('checkout-loyalty-apply');
   const physText=Number(data.physical_redeemed)>0?` · ${data.physical_redeemed} physical card redeemed`:'';
   const idText=data.has_phone===false?` · Name/card profile${data.username?` (@${data.username})`:' (no phone)'}`:(data.username?` · @${data.username}`:'');
   const markHint=mark?` Marked: ${sourceLabel(mark.source)}${mark.note?` (${mark.note})`:''}.`:'';
   $('checkout-loyalty-text').textContent=`${data.progress}/10 stamps · ${data.available} free hour(s) available${physText}${idText}. This visit so far: ${duration(data.session_seconds)} (${Math.floor(data.session_seconds/3600)} stamps at completion).${markHint}`;
   if(record.status==='Active'&&data.choices.length){
    const wantSource=mark?.source==='physical_card'?'physical_card':'digital';
    if(srcEl){srcEl.value=wantSource;srcEl.hidden=false;}
    if(noteEl&&mark?.note)noteEl.value=mark.note;
    const eligible=populateCheckoutChoices(wantSource,mark?.station);
    const canAuto=mark&&eligible.length>0&&(wantSource==='physical_card'||data.available>0);
    if(canAuto){
     const picked=eligible.find(c=>mark.station&&c.name.toLowerCase()===mark.station.toLowerCase())||eligible[0];
     selected={...picked,source:wantSource,note:mark.note||'',credit:choiceCredit(picked,wantSource),minutes:choiceMinutes(picked,wantSource)};
     env.clearDiscount();lockDiscount(true);
     if(selEl){selEl.value=picked.name;selEl.hidden=false;selEl.disabled=true;}
     if(srcEl)srcEl.disabled=true;
     if(noteEl){noteEl.hidden=wantSource!=='physical_card';noteEl.disabled=true;}
     if(applyEl){applyEl.hidden=false;applyEl.textContent='Remove reward';}
     env.rerender();
    }else{
     syncCheckoutControls(record);
    }
   }else if(record.status==='Active'&&!data.choices.length){
    $('checkout-loyalty-text').textContent+=' No eligible gaming time on this session yet.';
   }
  }catch(error){if(token===opening)$('checkout-loyalty-text').textContent='Native loyalty unavailable. Apply the loyalty migration and refresh; ordinary checkout is still available.';}
 }
 function credit(record){return record.status==='Active'&&selected?Number(selected.credit||0):0;}
 async function checkout(record,payload){
  if(!selected)return null;
  const source=selected.source||'digital',note=String(selected.note||'').trim();
  const fullArgs={p_staff_id:env.staff().id,p_session_id:record.id,p_update:payload,p_station:selected.name,p_source:source,p_note:note||null};
  let {data,error}=await env.db().rpc('loyalty_checkout',fullArgs);
  if(error&&['PGRST202','42883'].includes(error.code)){
   if(source==='physical_card')throw new Error('Physical card rewards need the latest SQL migration. Run supabase/migrations/20261219_loyalty_physical_card.sql in Supabase SQL Editor, then refresh.');
   const retry=await env.db().rpc('loyalty_checkout',{p_staff_id:env.staff().id,p_session_id:record.id,p_update:payload,p_station:selected.name});
   data=retry.data;error=retry.error;
  }
  if(error)throw error;
  return data;
 }
 function findNameDuplicates(name,excludeKey){
  const slug=slugify(cleanName(name));if(!slug)return [];
  return customerRecords().filter(c=>c.key!==excludeKey&&(slugify(c.rawName)===slug||c.key==='name:'+slug));
 }
 function updateFormCard({phone,name,username,statusEl,applyEl,optionsEl,sourceEl,noteEl}){
  const key=loyaltyKey(phone,name,username),norm=normalizePhone(phone),checked=!!applyEl?.checked;
  if(optionsEl)optionsEl.hidden=!checked;
  if(noteEl)noteEl.hidden=!checked||sourceEl?.value!=='physical_card';
  if(!statusEl)return null;
  if(!key){
   statusEl.textContent='Enter customer name, phone, or unique username to track stamps & rewards (physical card works too).';
   if(sourceEl&&!checked)sourceEl.value='physical_card';
   return null;
  }
  const b=balance(key);
  const idLabel=!norm?(slugify(username)?`@${slugify(username)} (no phone)`:`name-only "${cleanName(name)}"`):'';
  const dupes=!norm&&!slugify(username)?findNameDuplicates(name,key):[];
  const dupeHint=dupes.length>0?` · Duplicate name found (${dupes.length}) — add a unique username or phone to separate.`:'';
  const physNote=b.physicalSpent>0?` · ${b.physicalSpent} card redeemed`:'';
  if(b.available>0){
   statusEl.textContent=`🎉 ${b.available} free hour(s) available (${b.progress}/10 stamps · ${b.stamps} lifetime${physNote})${idLabel?` · ${idLabel}`:''}.${dupeHint}`;
  }else if(b.stamps>0){
   statusEl.textContent=`${b.progress}/10 stamps toward next reward (${b.stamps} lifetime${physNote})${idLabel?` · ${idLabel}`:''}.${dupeHint} Physical card can still be marked.`;
  }else{
   statusEl.textContent=`No digital stamps stored yet${idLabel?` for ${idLabel}`:''}${physNote}. You can still mark a physical stamp card reward.${dupeHint}`;
  }
  return b;
 }
 function syncNewSession(){
  const phoneEl=$('customer-phone'),nameEl=$('customer-name'),userEl=$('ns-loyalty-username'),statusEl=$('ns-loyalty-status'),applyEl=$('ns-loyalty-apply'),optionsEl=$('ns-loyalty-options'),sourceEl=$('ns-loyalty-source'),noteEl=$('ns-loyalty-note');
  if(!statusEl||!applyEl)return;
  const b=updateFormCard({phone:phoneEl?.value||'',name:nameEl?.value||'',username:userEl?.value||'',statusEl,applyEl,optionsEl,sourceEl,noteEl});
  if(sourceEl&&!applyEl.checked&&b){sourceEl.value=b.available>0?'digital':'physical_card';}
 }
 function newSessionMark(){
  const applyEl=$('ns-loyalty-apply');if(!applyEl?.checked)return null;
  const source=$('ns-loyalty-source')?.value==='physical_card'?'physical_card':'digital';
  const note=String($('ns-loyalty-note')?.value||'').trim();
  const username=slugify($('ns-loyalty-username')?.value||'');
  const station=String($('station-name')?.value||'').trim();
  return {source,note,username,station};
 }
 function newSessionUsername(){return slugify($('ns-loyalty-username')?.value||'');}
 function resetNewSession(){
  const applyEl=$('ns-loyalty-apply'),optionsEl=$('ns-loyalty-options'),sourceEl=$('ns-loyalty-source'),noteEl=$('ns-loyalty-note'),userEl=$('ns-loyalty-username'),estEl=$('ns-loyalty-estimate-note');
  if(applyEl)applyEl.checked=false;
  if(optionsEl)optionsEl.hidden=true;
  if(sourceEl)sourceEl.value='digital';
  if(noteEl){noteEl.value='';noteEl.hidden=true;}
  if(userEl)userEl.value='';
  if(estEl){estEl.textContent='';estEl.hidden=true;}
  syncNewSession();
 }
 function openEdit(record){
  const card=$('edit-loyalty-card'),statusEl=$('edit-loyalty-status'),applyEl=$('edit-loyalty-apply'),optionsEl=$('edit-loyalty-options'),sourceEl=$('edit-loyalty-source'),noteEl=$('edit-loyalty-note'),userEl=$('edit-loyalty-username');
  if(!card||!applyEl)return;
  const alreadyRedeemed=Number(record?.loyalty_discount||0)>0;
  const eligibleStatus=record&&(record.status==='Active'||record.status==='Booked');
  card.hidden=!eligibleStatus&&!alreadyRedeemed;
  if(alreadyRedeemed){
   if(statusEl)statusEl.textContent=`✅ Loyalty reward redeemed on this session (−${money(record.loyalty_discount)}).`;
   applyEl.checked=false;applyEl.disabled=true;if(optionsEl)optionsEl.hidden=true;return;
  }
  applyEl.disabled=false;
  const mark=parseTag(record?.notes);
  applyEl.checked=!!mark;
  if(sourceEl)sourceEl.value=mark?mark.source:'digital';
  if(noteEl)noteEl.value=mark?.note||'';
  if(userEl)userEl.value=record?.loyalty_username||mark?.username||'';
  const b=updateFormCard({phone:record?.customer_phone||'',name:record?.customer_name||'',username:userEl?.value||'',statusEl,applyEl,optionsEl,sourceEl,noteEl});
  if(!mark&&sourceEl&&b)sourceEl.value=b.available>0?'digital':'physical_card';
  if(optionsEl)optionsEl.hidden=!applyEl.checked;
  if(noteEl)noteEl.hidden=!applyEl.checked||sourceEl?.value!=='physical_card';
 }
 function syncEdit(){
  const phoneEl=$('edit-customer-phone'),nameEl=$('edit-customer-name'),userEl=$('edit-loyalty-username'),statusEl=$('edit-loyalty-status'),applyEl=$('edit-loyalty-apply'),optionsEl=$('edit-loyalty-options'),sourceEl=$('edit-loyalty-source'),noteEl=$('edit-loyalty-note');
  if(!statusEl||!applyEl)return;
  updateFormCard({phone:phoneEl?.value||'',name:nameEl?.value||'',username:userEl?.value||'',statusEl,applyEl,optionsEl,sourceEl,noteEl});
 }
 function editMark(){
  const applyEl=$('edit-loyalty-apply');if(!applyEl||applyEl.disabled||!applyEl.checked)return null;
  const source=$('edit-loyalty-source')?.value==='physical_card'?'physical_card':'digital';
  const note=String($('edit-loyalty-note')?.value||'').trim();
  const username=slugify($('edit-loyalty-username')?.value||'');
  const station=String($('edit-station')?.value||'').trim();
  return {source,note,username,station};
 }
 function editUsername(){return slugify($('edit-loyalty-username')?.value||'');}
 function openEditCustomer(key){
  const rec=customerRecords().find(c=>c.key===key);if(!rec||!$('loyalty-edit-modal'))return;
  $('loyalty-edit-old-key').value=rec.key;
  $('loyalty-edit-name').value=rec.rawName||'';
  $('loyalty-edit-phone').value=rec.rawPhone||'';
  $('loyalty-edit-username').value=rec.username||'';
  $('loyalty-edit-merge').checked=false;
  $('loyalty-edit-merge-wrap').hidden=true;
  $('loyalty-edit-message').textContent='';
  $('loyalty-edit-modal').classList.add('show');
  $('loyalty-edit-name').focus();
 }
 function closeEditCustomer(){
  if(editingBusy)return;
  $('loyalty-edit-modal')?.classList.remove('show');
 }
 async function saveEditCustomer(event){
  event.preventDefault();
  if(editingBusy||!env?.db()||!env?.staff())return;
  const oldKey=$('loyalty-edit-old-key').value.trim();
  const name=$('loyalty-edit-name').value.trim();
  const phone=$('loyalty-edit-phone').value.trim();
  const username=slugify($('loyalty-edit-username').value.trim());
  const merge=!!$('loyalty-edit-merge').checked;
  const msg=$('loyalty-edit-message');
  if(!loyaltyKey(phone,name,username)){msg.textContent='Enter a customer name, a unique username, or a valid phone number.';return;}
  editingBusy=true;$('loyalty-edit-save').disabled=true;msg.textContent='';
  try{
   const {error}=await env.db().rpc('loyalty_update_customer',{
    p_staff_id:env.staff().id,p_old_key:oldKey,p_name:name,p_phone:phone||null,p_username:username||null,p_merge:merge
   });
   if(error){
    if(/already exists/i.test(error.message))$('loyalty-edit-merge-wrap').hidden=false;
    throw error;
   }
   $('loyalty-edit-modal').classList.remove('show');
   await load();
   env.toast?.('Loyalty customer details updated.');
  }catch(error){
   msg.textContent=['PGRST202','42883'].includes(error.code)?'Run supabase/migrations/20261220_loyalty_name_profiles.sql in Supabase SQL Editor first, then refresh.':error.message;
  }finally{
   editingBusy=false;$('loyalty-edit-save').disabled=false;
  }
 }
 function openMarkRedeemed(key){
  const rec=customerRecords().find(c=>c.key===key);if(!rec||!$('loyalty-redeem-modal'))return;
  if(rec.available<1){env?.toast?.('No available free-hour rewards to mark as redeemed.');return;}
  $('loyalty-redeem-key').value=rec.key;
  const contact=rec.hasPhone?rec.rawPhone:(rec.username?'@'+rec.username:'Name only');
  $('loyalty-redeem-summary').textContent=`${rec.displayName} · ${contact} — ${rec.available} free hour(s) available (${rec.stamps} lifetime stamps)`;
  const countEl=$('loyalty-redeem-count');
  countEl.value='1';countEl.min='1';countEl.max=String(rec.available);
  $('loyalty-redeem-note').value='';
  $('loyalty-redeem-discount').value='0';
  $('loyalty-redeem-message').textContent='';
  $('loyalty-redeem-modal').classList.add('show');
  $('loyalty-redeem-note').focus();
 }
 function closeMarkRedeemed(){
  if(editingBusy)return;
  $('loyalty-redeem-modal')?.classList.remove('show');
 }
 async function saveMarkRedeemed(event){
  event.preventDefault();
  if(editingBusy||!env?.db()||!env?.staff())return;
  const key=$('loyalty-redeem-key').value.trim();
  const count=Math.floor(Number($('loyalty-redeem-count').value)||0);
  const note=$('loyalty-redeem-note').value.trim();
  const discount=Math.max(0,Number($('loyalty-redeem-discount').value)||0);
  const msg=$('loyalty-redeem-message');
  const rec=customerRecords().find(c=>c.key===key);
  if(!rec||count<1){msg.textContent='Enter at least 1 free hour to mark as redeemed.';return;}
  if(count>rec.available){msg.textContent=`Only ${rec.available} free hour(s) available for this customer.`;return;}
  editingBusy=true;$('loyalty-redeem-save').disabled=true;msg.textContent='';
  try{
   const {error}=await env.db().rpc('loyalty_mark_redeemed',{
    p_staff_id:env.staff().id,p_loyalty_key:key,p_count:count,p_note:note||null,p_discount:discount
   });
   if(error)throw error;
   $('loyalty-redeem-modal').classList.remove('show');
   await load();
   env.toast?.(`Marked ${count} free hour(s) as redeemed via physical card.`);
  }catch(error){
   msg.textContent=['PGRST202','42883'].includes(error.code)?'Run supabase/migrations/20261222_loyalty_prior_physical_redeem.sql in Supabase SQL Editor first, then refresh.':error.message;
  }finally{
   editingBusy=false;$('loyalty-redeem-save').disabled=false;
  }
 }
 async function voidManualReward(rewardId){
  if(editingBusy||!env?.db()||!env?.staff()||!rewardId)return;
  if(typeof confirm==='function'&&!confirm('Reverse this prior physical-card redemption? The free hour will become available again.'))return;
  editingBusy=true;
  try{
   const {error}=await env.db().rpc('loyalty_void_manual_reward',{p_staff_id:env.staff().id,p_reward_id:rewardId});
   if(error)throw error;
   await load();
   env.toast?.('Prior physical-card redemption reversed.');
  }catch(error){
   env.toast?.(['PGRST202','42883'].includes(error.code)?'Run supabase/migrations/20261222_loyalty_prior_physical_redeem.sql in Supabase SQL Editor first.':('Could not reverse: '+error.message));
  }finally{
   editingBusy=false;
  }
 }
 function updateProgressPreview(){
  const key=$('loyalty-progress-key')?.value?.trim(),preview=$('loyalty-progress-preview'),targetEl=$('loyalty-progress-target');
  if(!key||!preview||!targetEl)return;
  const rec=customerRecords().find(c=>c.key===key);if(!rec){preview.textContent='';return;}
  const target=Math.floor(Number(targetEl.value));
  if(Number.isNaN(target)||target<0||target>10){preview.textContent='Enter a whole number from 0 to 10.';return;}
  const delta=rec.deficit>0?(target+rec.deficit):(target-rec.progress);
  const newStamps=Math.max(0,rec.stamps+delta);
  const newAvail=Math.max(0,Math.floor(newStamps/10)-rec.digitalSpent);
  const newProg=Math.max(0,newStamps-rec.digitalSpent*10)%10;
  if(delta===0){preview.textContent=`No change — stays at ${rec.progress}/10 toward next reward · ${rec.available} free hour(s) available.`;return;}
  const sign=delta>0?'+':'−';
  const extra=newAvail>rec.available?` (+${newAvail-rec.available} free hr)`:'';
  preview.textContent=`Adjustment: ${sign}${Math.abs(delta)} stamp${Math.abs(delta)===1?'':'s'} → ${newProg}/10 toward next reward · ${newAvail} free hour(s) available${extra}`;
 }
 function openEditProgress(key){
  const rec=customerRecords().find(c=>c.key===key);if(!rec||!$('loyalty-progress-modal'))return;
  $('loyalty-progress-key').value=rec.key;
  const contact=rec.hasPhone?rec.rawPhone:(rec.username?'@'+rec.username:'Name only');
  const defText=rec.deficit>0?` · ${rec.deficit} deficit`:'';
  $('loyalty-progress-summary').textContent=`${rec.displayName} · ${contact} — Currently ${rec.progress}/10 toward next reward · ${rec.available} free hour(s) available (${rec.stamps} lifetime stamps${defText})`;
  $('loyalty-progress-target').value=String(rec.progress);
  $('loyalty-progress-note').value='';
  $('loyalty-progress-message').textContent='';
  updateProgressPreview();
  $('loyalty-progress-modal').classList.add('show');
  $('loyalty-progress-target').focus();
 }
 function closeEditProgress(){
  if(editingBusy)return;
  $('loyalty-progress-modal')?.classList.remove('show');
 }
 async function saveEditProgress(event){
  event.preventDefault();
  if(editingBusy||!env?.db()||!env?.staff())return;
  const key=$('loyalty-progress-key').value.trim();
  const target=Math.floor(Number($('loyalty-progress-target').value));
  const note=$('loyalty-progress-note').value.trim();
  const msg=$('loyalty-progress-message');
  if(Number.isNaN(target)||target<0||target>10){msg.textContent='Enter a whole number between 0 and 10.';return;}
  editingBusy=true;$('loyalty-progress-save').disabled=true;msg.textContent='';
  try{
   const {error}=await env.db().rpc('loyalty_set_progress',{
    p_staff_id:env.staff().id,p_loyalty_key:key,p_target_progress:target,p_note:note||null
   });
   if(error)throw error;
   $('loyalty-progress-modal').classList.remove('show');
   await load();
   env.toast?.(target===0?'Stamp progress restarted to 0/10.':`Stamp progress updated to ${target}/10.`);
  }catch(error){
   msg.textContent=['PGRST202','42883'].includes(error.code)?'Run supabase/migrations/20261222_loyalty_progress_adjustments.sql in Supabase SQL Editor first, then refresh.':error.message;
  }finally{
   editingBusy=false;$('loyalty-progress-save').disabled=false;
  }
 }
 async function voidAdjustment(adjId){
  if(editingBusy||!env?.db()||!env?.staff()||!adjId)return;
  if(typeof confirm==='function'&&!confirm('Reverse this stamp progress adjustment?'))return;
  editingBusy=true;
  try{
   const {error}=await env.db().rpc('loyalty_void_adjustment',{p_staff_id:env.staff().id,p_adjustment_id:adjId});
   if(error)throw error;
   await load();
   env.toast?.('Stamp progress adjustment reversed.');
  }catch(error){
   env.toast?.(['PGRST202','42883'].includes(error.code)?'Run supabase/migrations/20261222_loyalty_progress_adjustments.sql in Supabase SQL Editor first.':('Could not reverse: '+error.message));
  }finally{
   editingBusy=false;
  }
 }
 function init(context){
  env=context;
  $('loyalty-search')?.addEventListener('input',debounce(render,180));
  $('loyalty-refresh')?.addEventListener('click',load);
  $('loyalty-kpis')?.addEventListener('click',e=>{const card=e.target.closest('[data-loyalty-kpi]');if(card)setFilter(card.dataset.loyaltyKpi);});
  document.querySelectorAll('[data-loyalty-chip]').forEach(chip=>chip.addEventListener('click',()=>{activeFilter=chip.dataset.loyaltyChip;render();}));
  $('loyalty-list')?.addEventListener('click',e=>{
   const markBtn=e.target.closest('[data-loyalty-mark-redeemed]');
   if(markBtn){e.preventDefault();openMarkRedeemed(markBtn.dataset.loyaltyMarkRedeemed);return;}
   const progBtn=e.target.closest('[data-loyalty-progress]');
   if(progBtn){e.preventDefault();openEditProgress(progBtn.dataset.loyaltyProgress);return;}
   const voidAdjBtn=e.target.closest('[data-loyalty-void-adj]');
   if(voidAdjBtn){e.preventDefault();voidAdjustment(voidAdjBtn.dataset.loyaltyVoidAdj);return;}
   const voidBtn=e.target.closest('[data-loyalty-void]');
   if(voidBtn){e.preventDefault();voidManualReward(voidBtn.dataset.loyaltyVoid);return;}
   const btn=e.target.closest('[data-loyalty-edit]');
   if(btn){e.preventDefault();openEditCustomer(btn.dataset.loyaltyEdit);}
  });
  $('loyalty-edit-form')?.addEventListener('submit',saveEditCustomer);
  $('loyalty-edit-cancel')?.addEventListener('click',closeEditCustomer);
  $('loyalty-edit-modal')?.addEventListener('click',e=>{if(e.target===$('loyalty-edit-modal'))closeEditCustomer();});
  $('loyalty-redeem-form')?.addEventListener('submit',saveMarkRedeemed);
  $('loyalty-redeem-cancel')?.addEventListener('click',closeMarkRedeemed);
  $('loyalty-redeem-modal')?.addEventListener('click',e=>{if(e.target===$('loyalty-redeem-modal'))closeMarkRedeemed();});
  $('loyalty-progress-form')?.addEventListener('submit',saveEditProgress);
  $('loyalty-progress-cancel')?.addEventListener('click',closeEditProgress);
  $('loyalty-progress-target')?.addEventListener('input',updateProgressPreview);
  $('loyalty-progress-restart')?.addEventListener('click',()=>{if($('loyalty-progress-target')){$('loyalty-progress-target').value='0';updateProgressPreview();}});
  $('loyalty-progress-modal')?.addEventListener('click',e=>{if(e.target===$('loyalty-progress-modal'))closeEditProgress();});
  const srcEl=$('checkout-loyalty-source'),selEl=$('checkout-loyalty-choice'),noteEl=$('checkout-loyalty-note'),applyEl=$('checkout-loyalty-apply');
  if(srcEl)srcEl.addEventListener('change',()=>{if(selected)return;const s=currentSource();populateCheckoutChoices(s);if(applyEl){applyEl.textContent=applyButtonLabel(s);const can=quote&&quote.choices.some(c=>choiceCredit(c,s)>0)&&(s==='physical_card'||quote.available>0);applyEl.hidden=!can;}if(noteEl)noteEl.hidden=s!=='physical_card';});
  if(noteEl)noteEl.addEventListener('input',()=>{if(selected)selected.note=currentNote();});
  if(applyEl)applyEl.addEventListener('click',()=>{
   if(selected){
    selected=null;lockDiscount(false);
    applyEl.textContent=applyButtonLabel(currentSource());
    if(srcEl)srcEl.disabled=false;
    if(noteEl)noteEl.disabled=false;
   }else{
    const src=currentSource();
    const picked=quote?.choices.find(c=>c.name===selEl.value);if(!picked)return;
    const cVal=choiceCredit(picked,src);if(cVal<=0)return;
    selected={...picked,source:src,note:src==='physical_card'?currentNote():'',credit:cVal,minutes:choiceMinutes(picked,src)};
    env.clearDiscount();lockDiscount(true);applyEl.textContent='Remove reward';
    if(srcEl)srcEl.disabled=true;
    if(noteEl)noteEl.disabled=true;
   }
   selEl.disabled=!!selected;
   env.rerender();
  });
  const nsPhone=$('customer-phone'),nsName=$('customer-name'),nsUser=$('ns-loyalty-username'),nsApply=$('ns-loyalty-apply'),nsSource=$('ns-loyalty-source');
  if(nsPhone)nsPhone.addEventListener('input',()=>{syncNewSession();env.recalcNewSession?.();});
  if(nsName)nsName.addEventListener('input',()=>{syncNewSession();env.recalcNewSession?.();});
  if(nsUser)nsUser.addEventListener('input',()=>{syncNewSession();env.recalcNewSession?.();});
  if(nsApply)nsApply.addEventListener('change',()=>{const k=loyaltyKey(nsPhone?.value||'',nsName?.value||'',nsUser?.value||'');if(nsApply.checked&&nsSource){const bal=k?balance(k):null;if(!bal||bal.available<1)nsSource.value='physical_card';}syncNewSession();env.recalcNewSession?.();});
  if(nsSource)nsSource.addEventListener('change',()=>{syncNewSession();env.recalcNewSession?.();});
  const editPhone=$('edit-customer-phone'),editName=$('edit-customer-name'),editUser=$('edit-loyalty-username'),editApply=$('edit-loyalty-apply'),editSource=$('edit-loyalty-source');
  if(editPhone)editPhone.addEventListener('input',syncEdit);
  if(editName)editName.addEventListener('input',syncEdit);
  if(editUser)editUser.addEventListener('input',syncEdit);
  if(editApply)editApply.addEventListener('change',()=>{const k=loyaltyKey(editPhone?.value||'',editName?.value||'',editUser?.value||'');if(editApply.checked&&editSource){const bal=k?balance(k):null;if(!bal||bal.available<1)editSource.value='physical_card';}syncEdit();});
  if(editSource)editSource.addEventListener('change',syncEdit);
 }
 window.CafeLoyalty={render,init,load,open,reset,credit,checkout,selected:()=>selected,balance,normalizePhone,normalizeKey,slugify,cleanName,loyaltyKey,setFilter,getFilter:()=>activeFilter,parseTag,stripTag,formatTag,formatRedeemedTag,hasRedeemedTag,estimateCredit,syncNewSession,newSessionMark,newSessionUsername,resetNewSession,openEdit,syncEdit,editMark,editUsername,openEditCustomer,closeEditCustomer,openMarkRedeemed,closeMarkRedeemed,voidManualReward,openEditProgress,closeEditProgress,voidAdjustment,customerRecords};
})();
