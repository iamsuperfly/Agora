import fs from 'node:fs';
import { Connection, Keypair, PublicKey, Transaction } from '@solana/web3.js';
import { createTransferInstruction, getAssociatedTokenAddress } from '@solana/spl-token';

const RPC = 'https://devnet.helius-rpc.com/?api-key=' + fs.readFileSync('../hidden_files/helius-rpc-url.txt', 'utf8').trim();
const USDC = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const POOL = new PublicKey('84v3rQF92dcP6V57UShUWnce4ESPdQCFucRs5H3EYe5w');
const c = new Connection(RPC, 'confirmed');

async function tokenBal(addr) {
  try {
    const b = await c.getTokenAccountBalance(addr);
    return { raw: BigInt(b.value.amount), ui: b.value.uiAmount };
  } catch (e) {
    return { raw: 0n, ui: 0, missing: true };
  }
}

async function waitFinal(sig, blockhash, lastValidBlockHeight) {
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

async function sweep(label, keyFile, fraction = 1n) {
  const kp = Keypair.fromSecretKey(new Uint8Array(JSON.parse(fs.readFileSync(keyFile, 'utf8'))));
  const ata = await getAssociatedTokenAddress(USDC, kp.publicKey);
  const before = await tokenBal(ata);
  console.log(label, 'wallet', kp.publicKey.toBase58(), 'ATA', ata.toBase58(), 'USDC before:', before.ui);
  if (before.raw === 0n) {
    console.log(label, 'balance 0, nothing to send');
    return { amount: 0n, sig: null };
  }
  // Bettor wallet: sweep 70 percent only, keep 30 percent for tests, 5 Dec 2026.
  const amount = fraction === 1n ? before.raw : (before.raw * 70n) / 100n;
  if (amount === 0n) {
    console.log(label, '70 percent rounds to 0, nothing to send');
    return { amount: 0n, sig: null };
  }
  const { blockhash, lastValidBlockHeight } = await c.getLatestBlockhash('confirmed');
  const tx = new Transaction({ blockhash, lastValidBlockHeight, feePayer: kp.publicKey })
    .add(createTransferInstruction(ata, POOL, kp.publicKey, amount));
  tx.sign(kp);
  const sig = await c.sendRawTransaction(tx.serialize(), { skipPreflight: false });
  console.log(label, 'sig', sig);
  await waitFinal(sig, blockhash, lastValidBlockHeight);
  console.log(label, 'finalized');
  const after = await tokenBal(ata);
  console.log(label, 'USDC after:', after.ui);
  if (fraction === 1n && after.raw !== 0n) throw new Error(label + ' wallet not empty after transfer, remaining ' + after.ui);
  return { amount, sig };
}

const poolBefore = await tokenBal(POOL);
console.log('HousePool USDC before:', poolBefore.ui);
const deploy = await sweep('deploy', '../hidden_files/agora-deploy-wallet.json');
const bettor = await sweep('bettor', '../hidden_files/agora-bettor-wallet.json', 70n);
const poolAfter = await tokenBal(POOL);
console.log('HousePool USDC after:', poolAfter.ui);
console.log('Total swept (raw):', (deploy.amount + bettor.amount).toString());
console.log('Deploy sig:', deploy.sig);
console.log('Bettor sig:', bettor.sig);
