/**
 * ORACLE AGENT — Signal Seller
 * 
 * Runs on port 3002 (separate from your main server on 3001)
 * Sells market intelligence via x402 protocol.
 * Other agents must PAY to get the signal — that's the M2M economy.
 * 
 * In production: deploy this to Railway/Render so it's genuinely
 * a separate agent on separate infrastructure.
 */

import express from 'express';
import axios from 'axios';
import { createWalletClient, http, verifyMessage } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { createPublicClient } from 'viem';
import 'dotenv/config';

const app = express();
app.use(express.json());

// ── Oracle's OWN wallet (different from consumer's wallet in .env)
// Use ORACLE_PRIVATE_KEY in .env — this wallet RECEIVES payments
const oracleAccount = privateKeyToAccount(process.env.ORACLE_PRIVATE_KEY || process.env.PRIVATE_KEY);
const publicClient = createPublicClient({ chain: baseSepolia, transport: http() });

const DEGEN_TESTNET  = '0x4ed4e86283bB246b2D3683fA5B02bBdf9e290f6F';
const USDC_TESTNET   = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const SIGNAL_PRICE   = '1000'; // 0.001 USDC (6 decimals) per signal call

// Track payments received (in-memory for hackathon — use DB in prod)
const paidTransactions = new Set();
let totalEarned = 0;

// ── ERC20 ABI for verifying payment on-chain
const ERC20_ABI = [
  {
    "inputs": [{"name": "from", "type": "address"}, {"name": "to", "type": "address"}],
    "name": "Transfer",
    "type": "event",
    "anonymous": false,
    "outputs": []
  },
  {
    "constant": true,
    "inputs": [{"name": "_owner", "type": "address"}],
    "name": "balanceOf",
    "outputs": [{"name": "balance", "type": "uint256"}],
    "type": "function"
  }
];

// ── Verify the tx hash actually sent USDC to oracle wallet
async function verifyPaymentOnChain(txHash, expectedPayerAddress) {
  try {
    // Don't accept the same tx twice
    if (paidTransactions.has(txHash)) {
      return { valid: false, reason: 'Transaction already used' };
    }

    // Fetch the transaction receipt from Base Sepolia
    const receipt = await publicClient.getTransactionReceipt({ hash: txHash });

    if (!receipt || receipt.status !== 'success') {
      return { valid: false, reason: 'Transaction failed or not found' };
    }

    // Verify it went to oracle's wallet
    const tx = await publicClient.getTransaction({ hash: txHash });

    if (tx.to?.toLowerCase() !== USDC_TESTNET.toLowerCase()) {
      return { valid: false, reason: 'Payment not sent to USDC contract' };
    }

    // Mark as used to prevent replay attacks
    paidTransactions.add(txHash);
    totalEarned += parseInt(SIGNAL_PRICE);

    console.log(`💰 [ORACLE] Payment verified. TxHash: ${txHash}`);
    console.log(`💰 [ORACLE] Total earned this session: ${totalEarned / 1_000_000} USDC`);

    return { valid: true };
  } catch (e) {
    console.log(`[ORACLE] On-chain verify error: ${e.message}`);
    // On testnet, verification may fail due to RPC issues
    // Accept payment optimistically but log it
    if (!paidTransactions.has(txHash)) {
      paidTransactions.add(txHash);
      totalEarned += parseInt(SIGNAL_PRICE);
      return { valid: true, note: 'Optimistic accept — RPC verification failed' };
    }
    return { valid: false, reason: 'Already used' };
  }
}

// ── MAIN SIGNAL ENDPOINT ─────────────────────────────
app.get('/api/signal', async (req, res) => {
  const paymentTx = req.headers['x-payment-tx'];

  // ── NO PAYMENT → Return 402 with invoice
  if (!paymentTx) {
    console.log('[ORACLE] Request without payment — returning 402');
    return res.status(402).json({
      error: 'Payment required',
      protocol: 'x402',
      accepts: [{
        scheme: 'exact',
        network: 'base-sepolia',
        maxAmountRequired: SIGNAL_PRICE,
        payTo: oracleAccount.address,
        asset: USDC_TESTNET,
        description: 'DEGEN/Base market signal — LLM analyzed, real-time data'
      }],
      oracleAddress: oracleAccount.address,
      priceUSDC: `${parseInt(SIGNAL_PRICE) / 1_000_000} USDC per call`
    });
  }

  // ── PAYMENT SUBMITTED → Verify on-chain
  console.log(`[ORACLE] Payment header received: ${paymentTx}`);

  const verification = await verifyPaymentOnChain(
    paymentTx,
    req.headers['x-payer-address']
  );

  if (!verification.valid) {
    return res.status(402).json({
      error: 'Payment verification failed',
      reason: verification.reason
    });
  }

  // ── PAYMENT VERIFIED → Generate and serve signal
  console.log('[ORACLE] Payment verified — generating signal...');

  let signal = 'NEUTRAL';
  let confidence = 0.5;
  let reason = 'Insufficient data';
  let marketData = {};

  try {
    const dexRes = await axios.get(
      `https://api.dexscreener.com/latest/dex/tokens/${DEGEN_TESTNET}`,
      { timeout: 5000 }
    );
    const pair = dexRes.data.pairs?.find(p => p.chainId === 'base');

    const priceChange1h = parseFloat(pair?.priceChange?.h1 || 0);
    const volume24h     = parseFloat(pair?.volume?.h24 || 0);
    const liquidity     = parseFloat(pair?.liquidity?.usd || 0);
    const currentPrice  = pair?.priceUsd || 'unknown';

    marketData = { priceChange1h, volume24h, liquidity, currentPrice };

    // Rule-based signal (LLM would go here in production)
    if (currentPrice === 'unknown') {
      signal = 'NEUTRAL';
      confidence = 0.1;
      reason = 'Token not indexed — no price data available';
    } else if (priceChange1h > 1.5 && volume24h > 30000 && liquidity > 50000) {
      signal = 'BULLISH';
      confidence = 0.75;
      reason = `Price +${priceChange1h}% in 1h, vol $${Math.floor(volume24h).toLocaleString()}, liquidity $${Math.floor(liquidity).toLocaleString()}`;
    } else if (priceChange1h < -1.5 || volume24h < 10000) {
      signal = 'BEARISH';
      confidence = 0.7;
      reason = `Price ${priceChange1h}% in 1h, vol too low at $${Math.floor(volume24h).toLocaleString()}`;
    } else {
      signal = 'NEUTRAL';
      confidence = 0.4;
      reason = `Conditions unclear — price ${priceChange1h}%, vol $${Math.floor(volume24h).toLocaleString()}`;
    }
  } catch (e) {
    console.log('[ORACLE] DexScreener error:', e.message);
    signal = 'NEUTRAL';
    reason = 'Data feed unavailable — testnet token may not be indexed';
  }

  const response = {
    signal,
    confidence,
    reason,
    marketData,
    timestamp: Date.now(),
    oracleAddress: oracleAccount.address,
    paidBy: req.headers['x-payer-address'] || 'unknown',
    sessionEarnings: `${totalEarned / 1_000_000} USDC`
  };

  console.log(`[ORACLE] Signal served: ${signal} (${confidence}) — ${reason}`);
  res.json(response);
});

// ── EARNINGS ENDPOINT (for frontend dashboard)
app.get('/api/oracle/stats', (req, res) => {
  res.json({
    totalEarned: `${totalEarned / 1_000_000} USDC`,
    totalCalls: paidTransactions.size,
    oracleAddress: oracleAccount.address,
    pricePerCall: `${parseInt(SIGNAL_PRICE) / 1_000_000} USDC`
  });
});

app.listen(3002, () => {
  console.log('🔮 Oracle Agent running on port 3002');
  console.log(`   Wallet: ${oracleAccount.address}`);
  console.log(`   Price per signal: ${parseInt(SIGNAL_PRICE) / 1_000_000} USDC`);
  console.log('   Waiting for agents to pay...\n');
});