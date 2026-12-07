import fs from 'node:fs';
import { Connection, Keypair, PublicKey, SystemProgram, SYSVAR_RENT_PUBKEY, Transaction, TransactionInstruction } from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, createTransferInstruction, getAssociatedTokenAddress } from '@solana/spl-token';
const RPC='https://devnet.helius-rpc.com/?api-key='+fs.readFileSync('../hidden_files/helius-rpc-url.txt','utf8').trim();
const PROGRAM_ID=new PublicKey('8zZ8mgcMB2dQt4dJPBxRNEoFxk9pCByC4vvjaDhQM1A2');
const USDC=new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const [house]=PublicKey.findProgramAddressSync([Buffer.from('house')], PROGRAM_ID);
const kp=Keypair.fromSecretKey(new Uint8Array(JSON.parse(fs.readFileSync('../hidden_files/agora-deploy-wallet.json','utf8'))));
const c=new Connection(RPC,'confirmed');
const disc=(n)=>{const b=Buffer.alloc(1);b[0]=n;return b;};
async function send(ixs,label){
  const {blockhash,lastValidBlockHeight}=await c.getLatestBlockhash('confirmed');
  const tx=new Transaction({blockhash,lastValidBlockHeight,feePayer:kp.publicKey}).add(...ixs);
  tx.sign(kp);
  const sig=await c.sendRawTransaction(tx.serialize(),{skipPreflight:false});
  console.log(label,'sig',sig);
  const r=await c.confirmTransaction({signature:sig,blockhash,lastValidBlockHeight},'confirmed');
  console.log(label,'confirm err',r.value.err);
  return sig;
}
const fundIx=new TransactionInstruction({programId:PROGRAM_ID,keys:[
 {pubkey:kp.publicKey,isSigner:true,isWritable:true},
 {pubkey:house,isSigner:false,isWritable:true},
 {pubkey:USDC,isSigner:false,isWritable:false},
 {pubkey:TOKEN_PROGRAM_ID,isSigner:false,isWritable:false},
 {pubkey:SystemProgram.programId,isSigner:false,isWritable:false},
 {pubkey:SYSVAR_RENT_PUBKEY,isSigner:false,isWritable:false},
],data:disc(6)});
console.log('FundPool already landed, pool exists with 0 USDC, skipping');
const ata=await getAssociatedTokenAddress(USDC,kp.publicKey);
const amount=20_000_000n;
const transferIx=createTransferInstruction(ata,house,kp.publicKey,amount);
await send([transferIx],'Transfer 20 USDC to pool');
const bal=await c.getTokenAccountBalance(house);
console.log('pool USDC balance now:',bal.value.uiAmount);
const depBal=await c.getTokenAccountBalance(ata);
console.log('deploy wallet USDC now:',depBal.value.uiAmount);
