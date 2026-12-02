import { formatEther } from '/ethers.js';
const element = id => document.getElementById(id);
const labels = { pending:'待审批', approved:'已接纳', removed:'已停用', confirmed:'已确认', reverted:'链上回滚' };
const time = seconds => seconds ? new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(new Date(seconds*1000)) : '—';
const banner = (message, error=false) => { element('banner').textContent=message; element('banner').dataset.error=error; };

async function api(path, body) {
  const response = await fetch(path, body ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {});
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error),{status:response.status});
  return data;
}

function cell(row, value) { const node=row.insertCell(); node.textContent=value; return node; }
function empty(tbody, columns, message) { const node=cell(tbody.insertRow(),message); node.colSpan=columns; node.className='muted'; }
function anchor(hash) {
  const node=document.createElement('a');
  node.href=`https://anubisscan.io/tx/${encodeURIComponent(hash)}`;
  node.target='_blank'; node.rel='noopener noreferrer';
  node.textContent=`${hash.slice(0,10)}…${hash.slice(-8)}`;
  return node;
}

function updateQuoteForm() {
  const form = element('settingsForm');
  form.elements.gasGwei.readOnly = form.elements.gasMode.value === 'previousMedian';
}

function draw(data) {
  const { worker, runtime, settings, quote, accounts, batches, events } = data;
  element('mode').textContent=worker.mode;
  element('opening').textContent=time(worker.opening);
  element('count').textContent=`${accounts.filter(row=>row.state==='pending').length} / ${accounts.filter(row=>row.state==='approved').length}`;
  element('hardware').textContent=`发单钱包 ${data.sender ?? '待配置'} · 委托合约 ${data.implementation ?? '待部署'}`;
  banner(runtime.ready ? (worker.reason ?? '链上检查已就绪') : runtime.reason, !runtime.ready);
  {
    const form=element('settingsForm');
    for (const name of ['gasMode','gasGwei','dailyGasDai','batchSize','advanceMs']) form.elements[name].value=settings[name];
    form.elements.enabled.checked=settings.enabled;
    updateQuoteForm();
    element('quoteHint').textContent = quote.error ?? (quote.sourceDate
      ? `今日参考 ${quote.gasGwei} Gwei，基于 ${quote.sourceDate} 的 ${quote.samples} 笔成交`
      : `当前固定报价 ${quote.gasGwei} Gwei`);
  }
  const walletTable=element('accounts');
  walletTable.replaceChildren();
  for (const account of accounts) {
    const row=walletTable.insertRow();
    const address=cell(row,`${account.wallet.slice(0,10)}…${account.wallet.slice(-8)}`);
    address.title=account.wallet;
    cell(row,labels[account.state]); cell(row,account.dai);
    const note=document.createElement('input');
    note.value=account.label; note.maxLength=64; note.setAttribute('aria-label',`钱包 ${account.wallet} 备注`);
    cell(row,'').append(note);
    const button=document.createElement('button');
    const next=account.state==='approved'?'removed':'approved';
    button.textContent=next==='approved'?'接纳':'停用';
    button.className=next==='approved'?'secondary':'danger';
    button.onclick=async()=>{
      button.disabled=true;
      try { await api('/api/admin/account',{wallet:account.wallet,state:next,label:note.value}); await load(); }
      catch(error){ banner(error.message,true); }
      finally{ button.disabled=false; }
    };
    cell(row,'').append(button);
  }
  if (!accounts.length) empty(walletTable,5,'暂无客户钱包申请');
  const refundWallet = element('refundWallet');
  const selected = refundWallet.value;
  const refundable = accounts.filter(account => account.state === 'removed' && BigInt(account.balance) > 0n);
  refundWallet.replaceChildren(...refundable.map(account => new Option(`${account.wallet} · ${account.dai} DAI`,account.wallet)));
  if (refundable.some(account => account.wallet === selected)) refundWallet.value = selected;
  element('refundPanel').hidden = !refundable.length;
  const batchTable=element('batches');
  batchTable.replaceChildren();
  for (const batch of batches) {
    const row=batchTable.insertRow();
    cell(row,time(batch.opens)); const summary=cell(row,`${batch.state==='pending'?'待确认':labels[batch.state]} · `);
    summary.append(anchor(batch.hash));
    const attempt=cell(row,`${batch.result?.succeeded?.length ?? '—'} / ${batch.wallets.length}`);
    if(batch.result?.shares){attempt.title=Object.entries(batch.result.shares).map(([wallet,wei])=>`${wallet} ${formatEther(wei)} DAI`).join('\n');}
    cell(row,batch.result ? formatEther(batch.result.gas) : '—');
  }
  if (!batches.length) empty(batchTable,4,'暂无发单记录');
  const history=element('events'); history.replaceChildren();
  for(const event of events){ const node=document.createElement('li'); node.textContent=`${time(event.at)} · ${event.name} · ${event.note}`; history.append(node); }
  if (!events.length) { const node=document.createElement('li'); node.textContent='暂无操作记录'; history.append(node); }
}

async function load() {
  try {
    const data=await api('/api/admin/status');
    element('loginPanel').hidden=true; element('panel').hidden=false; element('logout').hidden=false;
    draw(data);
  } catch(error) {
    if(error.status===401){element('panel').hidden=true; element('loginPanel').hidden=false; element('logout').hidden=true; banner('请登录管理后台');}
    else banner(error.message,true);
  }
}

function formAction(id, handle) {
  element(id).onsubmit=async event=>{
    event.preventDefault(); const form=event.currentTarget; const button=form.querySelector('button');
    button.disabled=true;
    try{await handle(form);}catch(error){banner(error.message,true);}finally{button.disabled=false;}
  };
}
formAction('loginForm',async form=> {await api('/api/login',Object.fromEntries(new FormData(form)));form.reset();await load();});
formAction('settingsForm',async form=>{
  const config=Object.fromEntries(new FormData(form));config.enabled=form.elements.enabled.checked;
  await api('/api/admin/settings',config); await load(); banner('配置已保存');
});
formAction('refundForm',async form=> {
  const result = await api('/api/admin/refund',Object.fromEntries(new FormData(form)));
  if (result.pending) { banner('退款尚未达到确认要求，稍后可用同一哈希重新核对'); return; }
  form.elements.hash.value = '';
  await load();
  banner(result.recorded ? `退款已入账 ${result.amount} DAI，剩余 ${result.dai} DAI` : '该退款已入账');
});
element('logout').onclick=async()=>{try{await api('/api/admin/logout',{});await load();}catch(error){banner(error.message,true);}};
element('settingsForm').elements.gasMode.onchange = updateQuoteForm;
element('refresh').onclick=load;
void load();
