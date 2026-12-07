import fs from 'node:fs';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import { createAssociatedTokenAccountInstruction, createTransferInstruction, getAssociatedTokenAddress } from '@solana/spl-token';

// Daily sweep (job agora-usdc-sweep-daily): bettor wallet -> deploy/house wallet, devnet USDC only.
// Destination is the deploy wallet itself, NOT the HousePool PDA.
const RPC = 'https://devnet.helius-rpc.com/?api-key=' + fs.readFileSync('../hidden_files/helius-rpc-url.txt', 'utf8').trim();
const USDC = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const DEPLOY = new PublicKey('H9WXQz3gKVg2SPWRvyHYtwogVSRRh3tVvFkvLDey78J9');
const c = new Connection(RPC, 'confirmed');

async function tokenBal(addr) {
  try {
    const b = await c.getTokenAccountBalance(addr);
    return { raw: BigInt(b.value.amount), ui: b.value.uiAmount };
  } catch (e) {
    return { raw: 0n, ui: 0, missing: true };
  }
}

async function waitFinal(sig) {
  for (let i = 0; i < 60; i++) {
    const s = await c.getSignatureStatus(sig);
    const v = s.value;
    if (v && v.confirmationStatus === 'finalized') {
      if (v.err) throw new Error('tx failed on chain: ' + JSON.stringify(v.err));
      return;
    }
    if (v && v.err) throw new Error('tx failed on chain: ' + JSON.stringify(v.err));
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error('confirmation timed out for ' + sig + ', check signature status before retrying');
}

const kp = Keypair.fromSecretKey(new Uint8Array(JSON.parse(fs.readFileSync('../hidden_files/agora-bettor-wallet.json', 'utf8'))));
const fromAta = await getAssociatedTokenAddress(USDC, kp.publicKey);
const toAta = await getAssociatedTokenAddress(USDC, DEPLOY);
const before = await tokenBal(fromAta);
const destBefore = await tokenBal(toAta);
console.log('bettor wallet', kp.publicKey.toBase58(), 'USDC before:', before.ui);
console.log('deploy wallet', DEPLOY.toBase58(), 'USDC before:', destBefore.ui, destBefore.missing ? '(no token account yet)' : '');
if (before.raw === 0n) {
  console.log('balance 0, nothing to send');
  process.exit(0);
}
// Sweep 70 percent only, keep 30 percent in the bettor wallet for tests (rule changed 5 Dec 2026).
const amount = (before.raw * 70n) / 100n;
if (amount === 0n) {
  console.log('70 percent rounds to 0, nothing to send');
  process.exit(0);
}
console.log('sweeping 70 percent:', Number(amount) / 1e6, 'USDC; leaving ~', Number(before.raw - amount) / 1e6, 'USDC in bettor wallet');
const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash('confirmed');
const tx = new Transaction({ blockhash, lastValidBlockHeight, feePayer: kp.publicKey });
if (destBefore.missing) {
  tx.add(createAssociatedTokenAccountInstruction(kp.publicKey, toAta, DEPLOY, USDC));
  console.log('creating deploy USDC token account', toAta.toBase58());
}
tx.add(createTransferInstruction(fromAta, toAta, kp.publicKey, amount));
tx.sign(kp);
const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight: false });
console.log('sig', sig);
await waitFinal(sig);
console.log('finalized');
const after = await tokenBal(fromAta);
const destAfter = await tokenBal(toAta);
console.log('bettor USDC after:', after.ui);
console.log('deploy USDC after:', destAfter.ui);
if (after.raw !== before.raw - amount) throw new Error('bettor wallet balance unexpected after transfer, remaining ' + after.ui);
console.log('SWEPT_USDC_UI', Number(amount) / 1e6);
console.log('LEFT_USDC_UI', after.ui);
console.log('SWEPT_SIG', sig);
