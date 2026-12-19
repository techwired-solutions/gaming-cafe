/* Native hourly loyalty. Awards, pause intervals and reward spending are database-owned. */
(function(){'use strict';
 let env,visits=[],rewards=[],ready=false,quote=null,selected=null,opening=0,loading=false,queued=false,nsToken=0,editToken=0;
 const $=id=>document.getElementById(id),esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const money=n=>'रु '+Number(n||0).toLocaleString('en-IN',{maximumFractionDigits:2});
 const duration=n=>`${Math.floor(n/3600)}h ${Math.floor(n%3600/60)}m`;
 const TAG_RE=/\[Loyalty Reward:\s*([^\]]*)\]/gi;
 const sourceLabel=s=>s==='physical_card'?'Physical card':'Digital';
 function normalizePhone(raw){const d=String(raw||'').replace(/^00/,'').replace(/[^0-9]/g,'');if(d.length===13&&d.startsWith('977'))return d.slice(3);return d.length>=7&&d.length<=15?d:'';}
 function parseTag(notes){const m=String(notes||'').match(/\[Loyalty Reward:\s*([^\]]*)\]/i);if(!m)return null;const parts=m[1].split('|').map(x=>x.trim()).filter(Boolean),head=(parts[0]||'').toLowerCase(),source=head.includes('physical')?'physical_card':'digital';let station='',note='';parts.slice(1).forEach(p=>{if(/^station:/i.test(p))station=p.slice(8).trim();else if(/^note:/i.test(p))note=p.slice(5).trim();});return {source,station,note};}
 function stripTag(notes){return String(notes||'').replace(TAG_RE,'').replace(/\s{2,}/g,' ').trim();}
 function formatTag({source,station,note}={}){const parts=[source==='physical_card'?'Physical Card':'Digital'];if(station&&String(station).trim())parts.push('Station: '+String(station).trim().replace(/[|\]]/g,''));if(note&&String(note).trim())parts.push('Note: '+String(note).trim().replace(/[|\]]/g,''));return `[Loyalty Reward: ${parts.join(' | ')}]`;}
 function formatRedeemedTag({source,discount,note}={}){const parts=[source==='physical_card'?'Physical Card':'Digital'];if(Number(discount)>0)parts.push('-'+money(discount));if(note&&String(note).trim())parts.push(String(note).trim().replace(/[|\]]/g,''));return `[Loyalty Redeemed: ${parts.join(' | ')}]`;}
 function hasRedeemedTag(notes){return /\[Loyalty Redeemed:\s*([^\]]*)\]/i.test(String(notes||''));}
 function estimateCredit(minutes,rate){const m=Math.min(60,Math.max(0,Number(minutes)||0)),r=Math.max(0,Number(rate)||0);return m>0&&r>0?Math.round(m/60*r):0;}
 function balance(phone){const key=normalizePhone(phone)||String(phone||'');const own=visits.filter(v=>v.phone===key),carried=window.CafeArchive?.carry().find(c=>c.phone===key),active=rewards.filter(r=>r.phone===key&&!r.voided_at),digitalSpent=active.filter(r=>(r.source||'digital')!=='physical_card').length,physicalSpent=active.filter(r=>r.source==='physical_card').length,spent=active.length,stamps=own.reduce((n,v)=>n+v.stamps,0)+Number(carried?.stamps||0);return {phone:key,own,carried,spent,digitalSpent,physicalSpent,stamps,available:Math.max(0,Math.floor(stamps/10)-digitalSpent),progress:Math.max(0,stamps-digitalSpent*10)%10,deficit:Math.max(0,digitalSpent*10-stamps)};}
 function choiceCredit(c,source){if(!c)return 0;return source==='physical_card'?Number(c.booked_credit??c.credit??0):Number(c.credit??0);}
 function choiceMinutes(c,source){if(!c)return 0;return Math.floor(source==='physical_card'?Number(c.booked_minutes??c.minutes??0):Number(c.minutes??0));}
 function currentSource(){const el=$('checkout-loyalty-source');return el&&el.value==='physical_card'?'physical_card':'digital';}
 function currentNote(){const el=$('checkout-loyalty-note');return el?String(el.value||'').trim():'';}
 function applyButtonLabel(source){return source==='physical_card'?'Use 1 physical-card reward':'Use 1 free-hour reward';}
 async function all(table){let result=[];for(let offset=0;;offset+=500){const {data,error}=await env.db().from(table).select('*').order(table==='loyalty_visits'?'session_id':'id').range(offset,offset+499);if(error)throw error;result.push(...data);if(data.length<500)return result;}}
 async function load(){if(!env?.db())return;if(loading){queued=true;return;}loading=true;try{[visits,rewards]=await Promise.all([all('loyalty_visits'),all('loyalty_rewards')]);ready=true;$('loyalty-status').textContent='';render();syncNewSession();}catch(error){ready=false;$('loyalty-status').textContent=['42P01','PGRST205','PGRST202'].includes(error.code)?'Activate native loyalty: run supabase/migrations/20261027_loyalty.sql in Supabase SQL Editor, then refresh.':'Could not load loyalty: '+error.message;}finally{loading=false;if(queued){queued=false;load();}}}
 function render(){const phones=[...new Set(visits.map(v=>v.phone).concat(rewards.map(r=>r.phone),(window.CafeArchive?.carry()||[]).map(c=>c.phone)))],query=$('loyalty-search').value.trim().toLowerCase();let totalStamps=0,totalReady=0,totalRedeemed=0,totalPhysical=0;
  const rows=phones.map(phone=>{const b=balance(phone),ordered=[...b.own].sort((a,b)=>String(b.visited_at).localeCompare(String(a.visited_at))),name=ordered[0]?.customer_name||b.carried?.customer_name||phone;totalStamps+=b.stamps;totalReady+=b.available;totalRedeemed+=b.spent;totalPhysical+=b.physicalSpent;if(!`${name} ${phone}`.toLowerCase().includes(query))return '';
   const history=ordered.map(v=>`<tr><td>${v.start_time||v.visited_at?esc(new Date(v.start_time||v.visited_at).toLocaleString('en-GB',{timeZone:'Asia/Kathmandu'})):'Not recorded'}</td><td>${v.end_time?esc(new Date(v.end_time).toLocaleString('en-GB',{timeZone:'Asia/Kathmandu'})):'Not recorded'}</td><td>${duration(v.played_seconds)}${v.historical?' <small class="inv-muted block mt-1">Historical</small>':''}</td><td>${v.stamps}</td></tr>`).join('');
   const used=rewards.filter(r=>r.phone===phone).sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at))).map(r=>{const isPhys=r.source==='physical_card';const badge=isPhys?'<span class="inv-badge inv-badge-low">Physical card</span>':'<span class="inv-badge">Digital</span>';const notePart=r.note?` · <em>${esc(r.note)}</em>`:'';return `<li>${esc(new Date(r.created_at).toLocaleDateString('en-GB',{timeZone:'Asia/Kathmandu'}))} · ${esc(r.station_name)} · ${money(r.discount)} · ${badge} · ${r.voided_at?'Reversed':'Redeemed'} · ${esc(r.staff_name)}${notePart}</li>`;}).join('');
   const spentBreakdown=b.physicalSpent>0?` (${b.digitalSpent} digital, ${b.physicalSpent} physical card)`:'';
   return `<details class="inv-surface rounded-xl p-4 mb-3"><summary class="cursor-pointer"><strong>${esc(name)}</strong> · ${esc(phone)}<span class="block inv-muted text-sm">${duration(b.own.reduce((n,v)=>n+v.played_seconds,0)+Number(b.carried?.played_seconds||0))} played · ${b.stamps} lifetime stamps · ${b.progress}/10 toward next reward · ${b.available} free hour(s) available</span></summary><div class="mt-3"><p class="text-sm mb-2">${b.spent} reward(s) redeemed${spentBreakdown}${b.deficit?` · ${b.deficit} stamps to recover after corrected visits`:''}</p>${b.carried?`<p class="inv-muted text-sm mb-2">Archived visits: ${Number(b.carried.visits)} · ${Number(b.carried.stamps)} stamps retained · ${duration(Number(b.carried.played_seconds))}. Visit details are in the downloaded archives.</p>`:''}<div class="overflow-x-auto"><table class="inv-table loyalty-visit-table w-full text-sm"><colgroup><col style="width:32%"><col style="width:32%"><col style="width:24%"><col style="width:12%"></colgroup><thead><tr><th scope="col">Start time (Nepal)</th><th scope="col">End time (Nepal)</th><th scope="col">Playing time</th><th scope="col">Stamps</th></tr></thead><tbody>${history||(b.carried?'<tr><td colspan="4">Visit details are in your downloaded archives.</td></tr>':'<tr><td colspan="4">No eligible visits</td></tr>')}</tbody></table></div>${used?`<p class="font-semibold mt-3">Reward history</p><ul class="text-sm inv-muted space-y-1 mt-1">${used}</ul>`:''}</div></details>`;
  }).join('');
  $('loyalty-customers').textContent=phones.length;$('loyalty-stamps').textContent=totalStamps;$('loyalty-ready').textContent=totalReady;
  const redeemedEl=$('loyalty-redeemed');if(redeemedEl)redeemedEl.textContent=totalPhysical>0?`${totalRedeemed} (${totalPhysical} card)`:totalRedeemed;
  $('loyalty-list').innerHTML=rows||'<p class="inv-muted">No matching loyalty customers yet. Completed gaming sessions with a valid phone or physical card redemptions will appear here.</p>';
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
  if(!quote||!record||record.status!=='Active'||!quote.phone){if(srcEl)srcEl.hidden=true;if(selEl)selEl.hidden=true;if(applyEl)applyEl.hidden=true;if(noteEl)noteEl.hidden=true;return;}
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
   if(!data.phone){$('checkout-loyalty-text').textContent='Add a valid customer phone in Edit Session to earn stamps or redeem a reward.';return;}
   const srcEl=$('checkout-loyalty-source'),noteEl=$('checkout-loyalty-note'),selEl=$('checkout-loyalty-choice'),applyEl=$('checkout-loyalty-apply');
   const physText=Number(data.physical_redeemed)>0?` · ${data.physical_redeemed} physical card redeemed`:'';
   const markHint=mark?` Marked: ${sourceLabel(mark.source)}${mark.note?` (${mark.note})`:''}.`:'';
   $('checkout-loyalty-text').textContent=`${data.progress}/10 stamps · ${data.available} free hour(s) available${physText}. This visit so far: ${duration(data.session_seconds)} (${Math.floor(data.session_seconds/3600)} stamps at completion).${markHint}`;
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
    }else if(data.available>0||mark){
     syncCheckoutControls(record);
    }else{
     if(srcEl)srcEl.value='digital';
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
 function updateFormCard({prefix,phone,statusEl,applyEl,optionsEl,sourceEl,noteEl}){
  const norm=normalizePhone(phone),checked=!!applyEl?.checked;
  if(optionsEl)optionsEl.hidden=!checked;
  if(noteEl)noteEl.hidden=!checked||sourceEl?.value!=='physical_card';
  if(!statusEl)return null;
  if(!norm){
   statusEl.textContent='Enter customer phone to check digital stamps, or mark a physical stamp card reward.';
   if(sourceEl&&!checked)sourceEl.value='physical_card';
   return null;
  }
  const b=balance(norm);
  const physNote=b.physicalSpent>0?` · ${b.physicalSpent} card redeemed`:'';
  if(b.available>0){
   statusEl.textContent=`🎉 ${b.available} free hour(s) available (${b.progress}/10 stamps · ${b.stamps} lifetime${physNote}).`;
  }else if(b.stamps>0){
   statusEl.textContent=`${b.progress}/10 stamps toward next reward (${b.stamps} lifetime${physNote}). Physical card can still be marked.`;
  }else{
   statusEl.textContent=`No digital stamps stored yet${physNote}. You can still mark a physical stamp card reward.`;
  }
  return b;
 }
 function syncNewSession(){
  const phoneEl=$('customer-phone'),statusEl=$('ns-loyalty-status'),applyEl=$('ns-loyalty-apply'),optionsEl=$('ns-loyalty-options'),sourceEl=$('ns-loyalty-source'),noteEl=$('ns-loyalty-note');
  if(!statusEl||!applyEl)return;
  const b=updateFormCard({prefix:'ns',phone:phoneEl?.value||'',statusEl,applyEl,optionsEl,sourceEl,noteEl});
  if(sourceEl&&!applyEl.checked&&b){sourceEl.value=b.available>0?'digital':'physical_card';}
 }
 function newSessionMark(){
  const applyEl=$('ns-loyalty-apply');if(!applyEl?.checked)return null;
  const source=$('ns-loyalty-source')?.value==='physical_card'?'physical_card':'digital';
  const note=String($('ns-loyalty-note')?.value||'').trim();
  const station=String($('station-name')?.value||'').trim();
  return {source,note,station};
 }
 function resetNewSession(){
  nsToken++;
  const applyEl=$('ns-loyalty-apply'),optionsEl=$('ns-loyalty-options'),sourceEl=$('ns-loyalty-source'),noteEl=$('ns-loyalty-note'),estEl=$('ns-loyalty-estimate-note');
  if(applyEl)applyEl.checked=false;
  if(optionsEl)optionsEl.hidden=true;
  if(sourceEl)sourceEl.value='digital';
  if(noteEl){noteEl.value='';noteEl.hidden=true;}
  if(estEl){estEl.textContent='';estEl.hidden=true;}
  syncNewSession();
 }
 function openEdit(record){
  editToken++;
  const card=$('edit-loyalty-card'),statusEl=$('edit-loyalty-status'),applyEl=$('edit-loyalty-apply'),optionsEl=$('edit-loyalty-options'),sourceEl=$('edit-loyalty-source'),noteEl=$('edit-loyalty-note');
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
  const b=updateFormCard({prefix:'edit',phone:record?.customer_phone||'',statusEl,applyEl,optionsEl,sourceEl,noteEl});
  if(!mark&&sourceEl&&b)sourceEl.value=b.available>0?'digital':'physical_card';
  if(optionsEl)optionsEl.hidden=!applyEl.checked;
  if(noteEl)noteEl.hidden=!applyEl.checked||sourceEl?.value!=='physical_card';
 }
 function syncEdit(){
  const phoneEl=$('edit-customer-phone'),statusEl=$('edit-loyalty-status'),applyEl=$('edit-loyalty-apply'),optionsEl=$('edit-loyalty-options'),sourceEl=$('edit-loyalty-source'),noteEl=$('edit-loyalty-note');
  if(!statusEl||!applyEl)return;
  updateFormCard({prefix:'edit',phone:phoneEl?.value||'',statusEl,applyEl,optionsEl,sourceEl,noteEl});
 }
 function editMark(){
  const applyEl=$('edit-loyalty-apply');if(!applyEl||applyEl.disabled||!applyEl.checked)return null;
  const source=$('edit-loyalty-source')?.value==='physical_card'?'physical_card':'digital';
  const note=String($('edit-loyalty-note')?.value||'').trim();
  const station=String($('edit-station')?.value||'').trim();
  return {source,note,station};
 }
 function init(context){
  env=context;
  $('loyalty-search').addEventListener('input',render);
  $('loyalty-refresh').addEventListener('click',load);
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
  const nsPhone=$('customer-phone'),nsApply=$('ns-loyalty-apply'),nsSource=$('ns-loyalty-source'),nsNote=$('ns-loyalty-note');
  if(nsPhone)nsPhone.addEventListener('input',()=>{syncNewSession();env.recalcNewSession?.();});
  if(nsApply)nsApply.addEventListener('change',()=>{const b=normalizePhone(nsPhone?.value||'');if(nsApply.checked&&nsSource){const bal=b?balance(b):null;if(!bal||bal.available<1)nsSource.value='physical_card';}syncNewSession();env.recalcNewSession?.();});
  if(nsSource)nsSource.addEventListener('change',()=>{syncNewSession();env.recalcNewSession?.();});
  if(nsNote)nsNote.addEventListener('input',()=>{});
  const editPhone=$('edit-customer-phone'),editApply=$('edit-loyalty-apply'),editSource=$('edit-loyalty-source');
  if(editPhone)editPhone.addEventListener('input',syncEdit);
  if(editApply)editApply.addEventListener('change',()=>{const b=normalizePhone(editPhone?.value||'');if(editApply.checked&&editSource){const bal=b?balance(b):null;if(!bal||bal.available<1)editSource.value='physical_card';}syncEdit();});
  if(editSource)editSource.addEventListener('change',syncEdit);
 }
 window.CafeLoyalty={render,init,load,open,reset,credit,checkout,selected:()=>selected,balance,normalizePhone,parseTag,stripTag,formatTag,formatRedeemedTag,hasRedeemedTag,estimateCredit,syncNewSession,newSessionMark,resetNewSession,openEdit,syncEdit,editMark};
})();
