import readline from 'readline';
import { Writable } from 'stream';
import mongoose from 'mongoose';
import { env } from '../config/env.js';
import { Admin } from '../models/Admin.js';
import { hashPassword } from '../services/admin/login.js';

/** npm run create-admin   Makes a super admin, or gives an existing one a new password. */
let quiet = false;
const out = new Writable({ write: (chunk, _enc, done) => (quiet || process.stdout.write(chunk), done()) });
const rl = readline.createInterface({ input: process.stdin, output: out, terminal: Boolean(process.stdin.isTTY) });
const lines = rl[Symbol.asyncIterator]();
async function ask(question, hide = false) {
  process.stdout.write(question);
  quiet = hide;
  const { value = '' } = await lines.next();
  quiet = false;
  if (hide) process.stdout.write('\n');
  return value.trim();
}

try {
  const email = (await ask('Email: ')).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw new Error('That is not an email address');
  const name = await ask('Name: ');
  const password = await ask('Password (at least 12 characters, not shown): ', true);
  if (password.length < 12) throw new Error('The password is too short');
  if ((await ask('Password again: ', true)) !== password) throw new Error('The passwords are not the same');
  await mongoose.connect(env.mongoUri, { serverSelectionTimeoutMS: 12_000 });
  await Admin.updateOne(
    { _id: email },
    { $set: { name: name || email, passHash: await hashPassword(password), fails: 0, lockedUntil: null, totpOn: false }, $unset: { totpSecret: 1 }, $inc: { round: 1 } },
    { upsert: true },
  );
  console.log(`\nDone. Sign in as ${email} on the super admin site, then turn on the second step under Account.`);
  process.exit(0);
} catch (err) {
  console.error(`\n${err.message}`);
  process.exit(1);
}
