// Wallet transaction sending, 12 Dec 2026. Every wallet action
// (place bet, place slip, cash out, claim, Long Tail create,
// bet, sell, claim) goes through here so the prompt path is
// identical and failures are never silent.
//
// Root cause of "wallet calls are not prompting": the Solflare
// adapter was created with no network, so its SDK defaulted to
// mainnet-beta and sent signing requests tagged mainnet for
// devnet transactions. Solflare then never showed an approval
// prompt. main.tsx now passes network devnet. This helper adds
// the rest: fee payer and a fresh blockhash are set before the
// wallet is asked (prepared transactions that already carry a
// recorder co-signature keep their blockhash untouched, changing
// it would break that signature), the blockhash read is bounded
// with a public RPC fallback, the UI is told when it is waiting
// on the wallet, and a wallet that never answers produces a
// clear message instead of hanging on Working forever.
import { Connection, PublicKey, Transaction } from '@solana/web3.js';
import { RPC_URL_FALLBACK } from './solana';

export type SendTransactionFn = (
  tx: Transaction,
  connection: Connection,
) => Promise<string>;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export async function sendWalletTransaction(
  tx: Transaction,
  connection: Connection,
  publicKey: PublicKey,
  sendTransaction: SendTransactionFn,
  onWaitingForWallet?: () => void,
): Promise<string> {
  if (!tx.feePayer) tx.feePayer = publicKey;
  if (!tx.recentBlockhash) {
    let blockhash: string | null = null;
    try {
      const latest = await withTimeout(
        connection.getLatestBlockhash('confirmed'),
        12_000,
        'blockhash read timed out',
      );
      blockhash = latest.blockhash;
    } catch {
      const fallback = new Connection(RPC_URL_FALLBACK, 'confirmed');
      const latest = await withTimeout(
        fallback.getLatestBlockhash('confirmed'),
        12_000,
        'Could not reach the Solana network to prepare this transaction. Check your connection and try again.',
      );
      blockhash = latest.blockhash;
    }
    tx.recentBlockhash = blockhash;
  }
  if (onWaitingForWallet) onWaitingForWallet();
  return withTimeout(
    sendTransaction(tx, connection),
    120_000,
    'Your wallet did not answer. If an approval prompt is open in your wallet, approve or reject it there, then check My bets before trying again so you do not place twice.',
  );
}

// Plain language for wallet-side failures, shared by every
// action. Returns empty when the caller has a better message.
export function plainWalletError(err: unknown): string {
  const text = err instanceof Error ? `${err.message} ${err.name}` : String(err);
  if (/did not answer|Could not reach the Solana network/.test(text)) {
    return err instanceof Error ? err.message : '';
  }
  if (/user rejected|rejected the request|declined|denied|cancelled|canceled/i.test(text)) {
    return 'You rejected it in your wallet, so nothing was sent.';
  }
  if (/blockhash not found|blockhash.*expired|transaction.*expired/i.test(text)) {
    return 'That transaction expired before it was approved. Try again and approve promptly.';
  }
  if (/insufficient.*(sol|lamports)|attempt to debit an account but found no record/i.test(text)) {
    return 'Not enough devnet SOL in your wallet for the network fee. Top up devnet SOL and try again.';
  }
  if (/network|cluster|mainnet|devnet/i.test(text) && /mismatch|wrong|unsupported|invalid/i.test(text)) {
    return 'Your wallet is on the wrong network. Agora runs on Solana devnet, switch your wallet to devnet and try again.';
  }
  if (/wallet.*not.*(connected|ready|found)|not connected/i.test(text)) {
    return 'Your wallet disconnected. Reconnect it and try again.';
  }
  return '';
}
