import { Buffer } from 'buffer';
globalThis.Buffer = Buffer;
import React from 'react';
import ReactDOM from 'react-dom/client';
import { ConnectionProvider, WalletProvider } from '@solana/wallet-adapter-react';
import { WalletModalProvider } from '@solana/wallet-adapter-react-ui';
import { PhantomWalletAdapter } from '@solana/wallet-adapter-phantom';
import { WalletAdapterNetwork } from '@solana/wallet-adapter-base';
import { SolflareWalletAdapter } from '@solana/wallet-adapter-solflare';
import { RPC_URL } from './lib/solana';
import App from './App';
const Docs = React.lazy(() => import('./Docs'));
import './index.css';
import '@solana/wallet-adapter-react-ui/styles.css';

// Agora is devnet only. The Solflare adapter must be told, its
// SDK defaults to mainnet-beta and then sends signing requests
// tagged mainnet for devnet transactions, so Solflare never
// showed an approval prompt for place bet and friends,
// 12 Dec 2026.
const wallets = [
  new PhantomWalletAdapter(),
  new SolflareWalletAdapter({ network: WalletAdapterNetwork.Devnet }),
];

const isDocs = /^\/docs\/?$/.test(window.location.pathname);

ReactDOM.createRoot(document.getElementById('root')!).render(
  isDocs ? (
    <React.StrictMode>
      <ConnectionProvider endpoint={RPC_URL}>
        <WalletProvider wallets={wallets} autoConnect>
          <WalletModalProvider>
            <React.Suspense fallback={null}><Docs /></React.Suspense>
          </WalletModalProvider>
        </WalletProvider>
      </ConnectionProvider>
    </React.StrictMode>
  ) : (
  <React.StrictMode>
    <ConnectionProvider endpoint={RPC_URL}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>
          <App />
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  </React.StrictMode>
  ),
);
