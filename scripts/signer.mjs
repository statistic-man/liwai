import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Wallet } from 'ethers';

process.umask(0o077);
const file = process.argv[2];
if (!file) throw new Error('缺少发单钱包文件路径');
if (!existsSync(file)) writeFileSync(file, `${Wallet.createRandom().privateKey}\n`, { flag:'wx', mode:0o600 });
console.log(new Wallet(readFileSync(file,'utf8').trim()).address);
