import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { ContractFactory, Wallet, formatEther, getCreateAddress, keccak256, parseEther, toQuantity } from 'ethers';
import { artifact, chainProviders, DEFAULT_RPC, Protocol, CHAIN } from '../src/protocol.mjs';

process.umask(0o077);
const [action = 'plan', keyFile, journalFile] = process.argv.slice(2);
if (!['plan','deploy','confirm'].includes(action) || !keyFile || !journalFile) {
  throw new Error('用法：deploy-contract.mjs plan|deploy|confirm 发单密钥文件 交易日志文件');
}
const sender = new Wallet(readFileSync(keyFile,'utf8').trim());
const providers = chainProviders(DEFAULT_RPC);
const states = await Promise.all(providers.slice(0, 2).map(async provider => {
  const [chainId, balance, gasPrice, nonce, pending] = await Promise.all([
    provider.send('eth_chainId', []), provider.send('eth_getBalance', [sender.address, 'latest']), provider.send('eth_gasPrice', []),
    provider.send('eth_getTransactionCount', [sender.address,'latest']), provider.send('eth_getTransactionCount', [sender.address,'pending']),
  ]);
  if (Number(BigInt(chainId)) !== CHAIN) throw new Error('部署 RPC 链不符');
  return { balance:BigInt(balance), gasPrice:BigInt(gasPrice), nonce:BigInt(nonce), pending:BigInt(pending) };
}));
const nonce = states[0].nonce;
const minimumBalance = states.map(state => state.balance).reduce((a,b)=>a < b ? a : b);

if (existsSync(journalFile)) {
  const stored = JSON.parse(readFileSync(journalFile, 'utf8'));
  if (stored.sender !== sender.address) throw new Error('部署记录与当前发单钱包不符');
  const protocol = new Protocol(providers, stored.implementation, stored.sender);
  if (action === 'deploy') {
    const results = await Promise.allSettled(providers.map(provider=>provider.send('eth_sendRawTransaction',[stored.raw])));
    console.log(`已尝试重播原部署哈希 ${stored.hash} (${results.filter(row=>row.status==='fulfilled').length}/${results.length})`);
  }
  const receipt = await protocol.receipt(stored.hash);
  if (!receipt) {
    console.log(JSON.stringify({ state:'pending', hash:stored.hash, expectedImplementation:stored.implementation }));
  } else {
    if (BigInt(receipt.status) !== 1n || receipt.contractAddress?.toLowerCase() !== stored.implementation.toLowerCase()) throw new Error('部署回执失败');
    const block = Number(BigInt(receipt.blockNumber));
    await Promise.all(providers.slice(0, 2).map(provider=>protocol.identity(provider, block)));
    console.log(JSON.stringify({ state:'confirmed', hash:stored.hash, implementation:stored.implementation, block, paidDAI:formatEther(BigInt(receipt.gasUsed)*BigInt(receipt.effectiveGasPrice)) }));
  }
} else {
  if (action === 'confirm') throw new Error('暂无部署记录');
  if (states.some(state => state.nonce !== nonce || state.pending !== nonce)) throw new Error('发单账户存在未核对的 nonce');
  const factory = new ContractFactory(artifact.abi,artifact.bytecode);
  const {data} = await factory.getDeployTransaction(sender.address);
  const estimates = await Promise.all(providers.slice(0,2).map(provider=>provider.send('eth_estimateGas',[{from:sender.address,data,gasPrice:'0x0'}])));
  const direct = estimates.map(BigInt).reduce((a,b)=>a>b?a:b);
  const gasLimit = direct * 120n / 100n + 10_000n;
  const gasPrice = states.map(state=>state.gasPrice).reduce((a,b)=>a>b?a:b);
  if (gasPrice === 0n) throw new Error('节点未提供有效部署费率');
  const maximum = gasLimit * gasPrice;
  const implementation = getCreateAddress({from:sender.address,nonce});
  console.log(JSON.stringify({ state:'plan', sender:sender.address, expectedImplementation:implementation,
    gasLimit:String(gasLimit), gasPrice:toQuantity(gasPrice), balanceDAI:formatEther(minimumBalance), deploymentMaxDAI:formatEther(maximum) }));
  if (action === 'deploy') {
    if (!process.env.DEPLOY_GAS_BUDGET_DAI || maximum > parseEther(process.env.DEPLOY_GAS_BUDGET_DAI) || minimumBalance < maximum) {
      throw new Error('发单钱包余额或部署预算不足');
    }
    const raw = await sender.signTransaction({ type:0, chainId:CHAIN, nonce:Number(nonce), gasLimit, gasPrice, data });
    const hash = keccak256(raw);
    writeFileSync(journalFile, JSON.stringify({hash,raw,sender:sender.address,implementation})+'\n',{flag:'wx',mode:0o600});
    await Promise.allSettled(providers.map(provider=>provider.send('eth_sendRawTransaction',[raw])));
    console.log(JSON.stringify({state:'pending',hash,expectedImplementation:implementation}));
  }
}
