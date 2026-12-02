import { randomBytes, scryptSync } from 'node:crypto';
import { readFileSync } from 'node:fs';

const password = readFileSync(0,'utf8').replace(/\r?\n$/, '');
if (password.length < 16 || password.length > 512) throw new Error('管理员密码至少 16 位');
const salt = randomBytes(16);
console.log(`${salt.toString('hex')}:${scryptSync(password,salt,64).toString('hex')}`);
