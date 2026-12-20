/* Actual-bill food accounting. All monetary allocations use integer paisa. */
(function(root) {
  'use strict';
  const cents = value => Math.round((Number(value) || 0) * 100);
  const day = value => {
    if (!value) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return String(value);
    const date = new Date(value); if (Number.isNaN(date.getTime())) return '';
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kathmandu', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  };
  function allocate(total, weights) {
    const sum = weights.reduce((a,b) => a+b,0);
    if (!sum) return weights.map(() => 0);
    const shares = weights.map(weight => Math.floor(total * weight / sum));
    const ranked = weights.map((weight,i) => ({ i, remainder: total * weight / sum - shares[i] })).sort((a,b) => b.remainder-a.remainder || a.i-b.i);
    for (let i=0, remaining=total-shares.reduce((a,b)=>a+b,0); i<remaining; i++) shares[ranked[i % ranked.length].i]++;
    return shares;
  }
  function matchInventory(item, inventory) {
    if (!item || !Array.isArray(inventory) || !inventory.length || item.id === '_extra_ctrl') return null;
    const byId = inventory.find(inv => inv && inv.active !== false && inv.menu_item_id && String(inv.menu_item_id) === String(item.id));
    if (byId) return byId;
    const normName = String(item.name || '').trim().toLowerCase();
    if (!normName) return null;
    const src = String(item.source || item.supplier || 'chillpill').trim().toLowerCase();
    return inventory.find(inv => {
      if (!inv || inv.active === false || inv.category === 'Gaming equipment') return false;
      if (String(inv.name || '').trim().toLowerCase() !== normName) return false;
      const invSup = String(inv.supplier || '').toLowerCase();
      if (src === 'bros_burger') return invSup.includes('bro');
      if (src === 'bardali') return invSup.includes('bardali');
      return !invSup.includes('bro') && !invSup.includes('bardali');
    }) || null;
  }
  function calculate(records, bills, payments, menu, breakdown, archived=[], inventory=[]) {
    const groups = new Map(), byRecord = new Map();
    const group = (date, source) => {
      const key = date+'|'+source;
      if (!groups.has(key)) groups.set(key, { date, source, ordered:0, collected:0, lines:[], entries:[], bill:null, paid:0, cost:0, net:0, outstanding:0, pending:true });
      return groups.get(key);
    };
    for (const record of records) {
      if (record.status==='Cancelled') continue;
      const date = day(record.start_time || record.created_at || record.paid_at); if (!date) continue;
      const lines = [];
      for (const item of Array.isArray(record.food_items) ? record.food_items : []) {
        if (!item || item.id==='_extra_ctrl' || item.name==='Item') continue;
        const qty=Math.max(0,Number(item.qty)||0), amount=cents(Math.max(0,Number(item.price)||0)*qty);
        if (!qty) continue;
        const explicitSource=item.supplier || item.source;
        const match=menu.find(m=>m.id===item.id) || menu.find(m=>item.name && m.name.toLowerCase()===item.name.toLowerCase() && (!explicitSource || (m.supplier || 'chillpill')===explicitSource));
        const savedRate=item.menu_price != null && item.menu_price !== '' && Number.isFinite(Number(item.menu_price)) ? Math.max(0,Number(item.menu_price)) : null;
        const customerRate=Math.max(0,Number(item.price)||0);
        const currentRate=match?.price != null && match.price !== '' && Number.isFinite(Number(match.price)) ? Math.max(0,Number(match.price)) : null;
        const menuRate=savedRate ?? currentRate ?? customerRate;
        const source=item.supplier || item.source || match?.supplier || 'chillpill';
        const invMatch=source==='chillpill' ? matchInventory({ ...item, source }, inventory) : null;
        const unitCost=invMatch ? Math.max(0, Number(invMatch.unit_cost) || 0) * Math.max(0, Number(invMatch.units_per_sale) || 1) : null;
        const lineCost=unitCost != null ? cents(unitCost * qty) : 0;
        lines.push({ menuRate, customerRate, menuRateSource:savedRate != null ? 'saved' : currentRate != null ? 'current' : 'customer', rateChange:menuRate == null ? null : customerRate-menuRate, menuValue:menuRate == null ? null : Math.round(menuRate*qty*100)/100, source, name:item.name || 'Food item', qty, amount, unitCost, cost:lineCost });
      }
      if (!lines.length && Number(record.food_total)>0) lines.push({ source:'chillpill',name:'Food order (unitemized)',qty:1,amount:cents(record.food_total),menuRate:Number(record.food_total),customerRate:Number(record.food_total),menuRateSource:'customer',rateChange:0,menuValue:cents(record.food_total)/100,unitCost:null,cost:0 });
      const billed=Math.max(0,cents(record.amount));
      const bd=breakdown(record);
      const collected=bd.isWaived ? 0 : Math.max(0,Math.min(billed,record.paid ? billed : cents(bd.paidAmount)));
      const foodBudget=billed ? Math.round(collected * Math.min(billed,Math.max(0,cents(record.food_total))) / billed) : 0;
      const sourceKeys=[...new Set(lines.map(line=>line.source))];
      const weights=sourceKeys.map(source=>lines.filter(line=>line.source===source).reduce((sum,line)=>sum+line.amount,0));
      const amounts=allocate(foodBudget,weights);
      const result={ record,date,grossAmount:collected/100,foodTotal:foodBudget/100,timeRevenue:(collected-foodBudget)/100,
        chillpillFood:0,chillpillCost:0,chillpillProfit:0,brosGross:0,brosCommission:0,brosPayable:0,bardaliGross:0,bardaliCommission:0,bardaliPayable:0,
        otherFoodGross:0,otherFoodCommission:0,otherFoodPayable:0,netFoodRevenue:0,netRevenue:0,partnerCost:0,pendingBills:0 };
      byRecord.set(record.id,result);
      sourceKeys.forEach((source,i)=>{
        const g=group(date,source), ordered=weights[i], collected=amounts[i];
        const sourceLines=lines.filter(line=>line.source===source);
        const sourceCost=source==='chillpill' ? sourceLines.reduce((sum,line)=>sum+(line.cost||0),0) : 0;
        g.ordered+=ordered; g.collected+=collected;
        g.entries.push({record,result,ordered,collected,cost:sourceCost});
        const lineCollections=allocate(collected,sourceLines.map(line=>line.amount));
        sourceLines.forEach((line,index)=>g.lines.push({...line, collected:lineCollections[index], recordId:record.id, customer:record.customer_name || 'Walk-in'}));
      });
    }
    for (const a of archived) {
      const record={id:'archive:'+a.business_date,start_time:a.business_date+'T12:00:00+05:45',created_at:a.business_date+'T12:00:00+05:45',status:'Completed',paid:true,amount:a.gross,food_total:a.food_total,duration_minutes:a.gaming_minutes,discount_amount:a.discounts,cash_amount:a.cash,online_amount:a.bank,payment_method:'Split',customer_name:'Archived daily summary',station_name:'Archived stations',staff_name:'Archived history',archive_count:a.paid_count??a.record_count,food_items:(a.food||[]).map(f=>({name:'Archived '+f.source+' orders',supplier:f.source,qty:Number(f.qty),price:Number(f.qty)?Number(f.ordered)/Number(f.qty):0})),notes:'[Archived Summary]'};
      const result={record,date:a.business_date,grossAmount:Number(a.gross),foodTotal:Number(a.food_total),timeRevenue:Number(a.time_revenue),chillpillFood:0,brosGross:0,brosCommission:0,brosPayable:0,bardaliGross:0,bardaliCommission:0,bardaliPayable:0,otherFoodGross:0,otherFoodCommission:0,otherFoodPayable:0,netFoodRevenue:0,netRevenue:0,partnerCost:0,pendingBills:0};
      byRecord.set(record.id,result);
      for(const f of a.food||[]){const g=group(a.business_date,f.source),ordered=cents(f.ordered),collected=cents(f.collected);g.ordered+=ordered;g.collected+=collected;g.entries.push({record,result,ordered,collected,cost:0});g.lines.push({name:'Archived orders (see downloaded archive)',source:f.source,qty:Number(f.qty),menuRate:null,customerRate:null,menuValue:Number(f.menu_value),amount:ordered,collected,recordId:record.id,customer:'Daily summary',archived:true});}
    }
    for (const bill of bills) group(bill.business_date,bill.supplier_key).bill=bill;
    for (const g of groups.values()) {
      g.paid=g.bill ? payments.filter(p=>p.bill_id===g.bill.id && !p.voided_at).reduce((sum,p)=>sum+cents(p.amount),0) : 0;
      g.pending=g.source!=='chillpill' && !g.bill;
      g.cost=g.source==='chillpill' ? g.entries.reduce((sum,entry)=>sum+(entry.cost||0),0) : g.bill ? cents(g.bill.amount) : g.collected;
      g.net=g.collected-g.cost;
      g.outstanding=g.bill ? Math.max(0,g.cost-g.paid) : 0;
      const costs=g.source==='chillpill' ? g.entries.map(entry=>entry.cost||0) : g.bill ? allocate(g.cost,g.entries.map(entry=>entry.ordered)) : g.entries.map(entry=>entry.collected);
      g.entries.forEach((entry,i)=>{
        entry.cost=costs[i]; const r=entry.result, net=(entry.collected-entry.cost)/100;
        if (g.source==='chillpill') {
          r.chillpillFood+=entry.collected/100;
          r.chillpillCost+=entry.cost/100;
          r.chillpillProfit+=net;
        }
        else {
          const prefix=g.source==='bros_burger' ? 'bros' : g.source==='bardali' ? 'bardali' : 'otherFood';
          r[prefix+'Gross']+=entry.collected/100;
          r[prefix+'Commission']+=net; // Legacy property name; value is actual bill margin.
          r[prefix+'Payable']+=entry.cost/100;
          r.partnerCost+=entry.cost/100;
          if(g.pending)r.pendingBills++;
        }
        r.netFoodRevenue+=net;
      });
      g.changed=!!g.bill && cents(g.bill.order_gross_snapshot)!==g.ordered;
    }
    for (const r of byRecord.values()) r.netRevenue=r.timeRevenue+r.netFoodRevenue;
    const days=[...groups.values()].map(g=>({...g,ordered:g.ordered/100,collected:g.collected/100,cost:g.cost/100,net:g.net/100,paid:g.paid/100,outstanding:g.outstanding/100,
      lines:g.lines.map(line=>({...line,amount:line.amount/100,collected:line.collected/100,cost:(line.cost||0)/100})),orphanCost:g.bill && !g.entries.some(e=>e.ordered>0) ? g.cost/100 : 0 }));
    return { days, byRecord };
  }
  const api={calculate,allocate,day,matchInventory}; root.FoodPartnerMath=api;
  if(typeof module==='object' && module.exports)module.exports=api;
})(typeof window==='object' ? window : globalThis);
