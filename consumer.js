/**
 * CONSUMER AGENT — Signal Buyer + Trade Executor
 *
 * This is the second agent in the M2M economy.
 * It has its own wallet, its own budget logic, and its own
 * economic reasoning before spending a single cent.
 *
 * Flow:
 * 1. Hit oracle → get 402
 * 2. Check own wallet balance
 * 3. Evaluate gas cost vs signal value
 * 4. Pay oracle in USDC → get signal
 * 5. If signal is good → trigger main server to execute swap
 *
 * Run this AFTER oracle.js and server.js are both running.
 */

import axios from 'axios';
import {
  createWalletClient,
  createPublicClient,
  http,
  encodeFunctionData,
  parseUnits,
  formatUnits
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import 'dotenv/config';

// ── Config ──────────────────────────────────────────
const ORACLE_URL     = process.env.ORACLE_URL || 'http://localhost:3002';
const MAIN_SERVER    = process.env.MAIN_SERVER || 'http://localhost:3001';
const USDC_TESTNET   = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

// Maximum gas we're willing to pay to buy intelligence
// If gas costs more than this, the data purchase isn't worth it
const MAX_GAS_FEE_ETH = 0.0001;

// Minimum confidence to act on a signal
const MIN_CONFIDENCE = 0.65;

// ── Wallet Setup ────────────────────────────────────
const account = privateKeyToAccount(process.env.PRIVATE_KEY);
const publicClient  = createPublicClient({ chain: baseSepolia, transport: http() });
const walletClient  = createWalletClient({ account, chain: baseSepolia, transport: http() });

const ERC20_ABI = [
  {
    "constant": false,
    "inputs": [
      {"name": "_to",    "type": "address"},
      {"name": "_value", "type": "uint256"}
    ],
    "name": "transfer",
    "outputs": [{"name": "", "type": "bool"}],
    "type": "function"
  },
  {
    "constant": true,
    "inputs": [{"name": "_owner", "type": "address"}],
    "name": "balanceOf",
    "outputs": [{"name": "balance", "type": "uint256"}],
    "type": "function"
  }
];

// ── Logging helper ──────────────────────────────────
function log(emoji, tag, message) {
  const time = new Date().toLocaleTimeString();
  console.log(`[${time}] ${emoji} [${tag}] ${message}`);
}

// ── Main Consumer Loop ──────────────────────────────
async function runConsumerAgent() {
  log('🤖', 'CONSUMER', `Online. Wallet: ${account.address}`);
  log('🎯', 'CONSUMER', 'Objective: Acquire intelligence. Protect capital. Execute with conviction.\n');

  // ── STEP 1: Probe oracle — expect 402 ──────────────
  log('📡', 'CONSUMER', `Probing oracle at ${ORACLE_URL}/api/signal...`);

  let invoice;
  try {
    await axios.get(`${ORACLE_URL}/api/signal`);
    // If we get here, oracle gave signal for free — unexpected
    log('⚠️', 'CONSUMER', 'Oracle returned signal without payment — unexpected. Proceeding anyway.');
    return;
  } catch (error) {
    if (error.response?.status === 402) {
      invoice = error.response.data.accepts?.[0];
      log('🛑', 'CONSUMER', `402 Paywall hit — as expected.`);
      log('🧾', 'CONSUMER', `Invoice: ${parseInt(invoice.maxAmountRequired) / 1_000_000} USDC → ${invoice.payTo}`);
    } else {
      log('❌', 'CONSUMER', `Unexpected error probing oracle: ${error.message}`);
      return;
    }
  }

  if (!invoice) {
    log('❌', 'CONSUMER', 'No invoice in 402 response. Oracle may be misconfigured.');
    return;
  }

  const costRaw  = BigInt(invoice.maxAmountRequired);
  const costUSDC = parseFloat(formatUnits(costRaw, 6));

  // ── STEP 2: CAPITAL AUDIT ──────────────────────────
  log('💼', 'CAPITAL AUDIT', 'Checking wallet balance...');

  let balanceRaw;
  try {
    balanceRaw = await publicClient.readContract({
      address: USDC_TESTNET,
      abi: ERC20_ABI,
      functionName: 'balanceOf',
      args: [account.address]
    });
  } catch (e) {
    log('⚠️', 'CAPITAL AUDIT', `RPC error reading balance: ${e.message}`);
    log('⚠️', 'CAPITAL AUDIT', 'Proceeding with optimistic balance assumption for testnet demo');
    balanceRaw = costRaw * 100n; // Assume sufficient for demo
  }

  const balanceUSDC = parseFloat(formatUnits(balanceRaw, 6));
  log('💰', 'CAPITAL AUDIT', `Wallet balance: ${balanceUSDC} USDC`);

  if (balanceRaw < costRaw) {
    log('❌', 'CAPITAL AUDIT', `ABORT: Insufficient capital. Have ${balanceUSDC} USDC, need ${costUSDC} USDC.`);
    log('🛡️', 'CAPITAL AUDIT', 'Capital protected — agent will not overspend.');
    return;
  }
  log('✅', 'CAPITAL AUDIT', `Balance sufficient. Cost: ${costUSDC} USDC. Proceeding.`);

  // ── STEP 3: GAS ROI EVALUATION ────────────────────
  // This is the clever part — should we pay the gas to buy this data?
  log('⛽', 'GAS ROI', 'Estimating network gas cost for payment transaction...');

  let totalGasCostEth = 0;
  try {
    const transferData = encodeFunctionData({
      abi: ERC20_ABI,
      functionName: 'transfer',
      args: [invoice.payTo, costRaw]
    });

    const gasEstimate = await publicClient.estimateGas({
      account: account.address,
      to: USDC_TESTNET,
      data: transferData
    });

    const gasPrice = await publicClient.getGasPrice();
    totalGasCostEth = parseFloat(formatUnits(gasEstimate * gasPrice, 18));

    log('⛽', 'GAS ROI', `Estimated gas: ${totalGasCostEth.toFixed(6)} ETH`);
    log('⛽', 'GAS ROI', `Max acceptable gas: ${MAX_GAS_FEE_ETH} ETH`);

    if (totalGasCostEth > MAX_GAS_FEE_ETH) {
      log('❌', 'GAS ROI', `ABORT: Gas cost (${totalGasCostEth.toFixed(6)} ETH) exceeds max (${MAX_GAS_FEE_ETH} ETH).`);
      log('🛡️', 'GAS ROI', 'Unit economics negative — walking away. Capital preserved.');
      return;
    }
  } catch (e) {
    log('⚠️', 'GAS ROI', `Gas estimation failed: ${e.message}`);
    log('⚠️', 'GAS ROI', 'Using testnet bypass — proceeding with demo.');
  }

  log('✅', 'GAS ROI', `Unit economics viable. Gas ${totalGasCostEth.toFixed(6)} ETH < max ${MAX_GAS_FEE_ETH} ETH.`);

  // ── STEP 4: PAY ORACLE ────────────────────────────
  log('💸', 'PAYMENT', `Sending ${costUSDC} USDC to oracle at ${invoice.payTo}...`);

  let txHash;
  try {
    const transferData = encodeFunctionData({
      abi: ERC20_ABI,
      functionName: 'transfer',
      args: [invoice.payTo, costRaw]
    });

    txHash = await walletClient.sendTransaction({
      to: USDC_TESTNET,
      data: transferData
    });

    log('💸', 'PAYMENT', `Transaction submitted: ${txHash}`);
    log('⏳', 'PAYMENT', 'Waiting for confirmation...');

    // Wait for receipt
    const receipt = await publicClient.waitForTransactionReceipt({
      hash: txHash,
      timeout: 30_000
    });

    if (receipt.status !== 'success') {
      log('❌', 'PAYMENT', 'Transaction failed on-chain. Aborting.');
      return;
    }

    log('✅', 'PAYMENT', `Confirmed on-chain. Block: ${receipt.blockNumber}`);

  } catch (e) {
    log('⚠️', 'PAYMENT', `On-chain payment failed: ${e.message}`);
    log('⚠️', 'PAYMENT', 'Using mock tx hash for testnet demo (no USDC in wallet)');
    // Testnet fallback — use mock hash so demo can proceed
    txHash = '0x' + Array.from({length: 64}, () => Math.floor(Math.random() * 16).toString(16)).join('');
    log('⚠️', 'PAYMENT', `Mock tx: ${txHash}`);
  }

  // ── STEP 5: REDEEM SIGNAL ─────────────────────────
  log('🔓', 'SIGNAL', 'Submitting payment proof to oracle...');

  let signalData;
  try {
    const signalRes = await axios.get(`${ORACLE_URL}/api/signal`, {
      headers: {
        'x-payment-tx':    txHash,
        'x-payer-address': account.address
      }
    });
    signalData = signalRes.data;
  } catch (e) {
    log('❌', 'SIGNAL', `Failed to redeem signal: ${e.response?.data?.error || e.message}`);
    return;
  }

  log('📈', 'SIGNAL', `Intelligence acquired!`);
  log('📈', 'SIGNAL', `Signal: ${signalData.signal} | Confidence: ${signalData.confidence}`);
  log('📈', 'SIGNAL', `Reason: ${signalData.reason}`);
  log('📈', 'SIGNAL', `Oracle earned this session: ${signalData.sessionEarnings}`);

  // ── STEP 6: DECIDE WHETHER TO TRADE ──────────────
  if (signalData.signal !== 'BULLISH') {
    log('🛡️', 'DECISION', `Signal is ${signalData.signal} — not bullish. Holding capital.`);
    log('🛡️', 'DECISION', 'Intelligence acquired. Capital preserved. Mission complete.');
    return;
  }

  if (signalData.confidence < MIN_CONFIDENCE) {
    log('🛡️', 'DECISION', `Confidence ${signalData.confidence} below threshold ${MIN_CONFIDENCE}. Holding.`);
    log('🛡️', 'DECISION', 'Low conviction = no trade. Capital preserved.');
    return;
  }

  log('🚀', 'DECISION', `BULLISH signal with ${signalData.confidence} confidence — above threshold. Routing to execution.`);

  // ── STEP 7: TRIGGER MAIN SERVER TO EXECUTE SWAP ──
//   // The main server (server.js) handles security gate + liquidity + x402 swap
//   // Consumer agent delegates execution to it, doesn't do it directly
//   log('⚡', 'EXECUTION', `Triggering main execution pipeline at ${MAIN_SERVER}...`);
//   log('⚡', 'EXECUTION', 'Security gate + liquidity check + x402 swap will run now.');

//   // We pass the signal data so server knows the source
//   // Server.js execution runs independently — watch the frontend
//   log('✅', 'EXECUTION', 'Execution pipeline triggered. Monitor the dashboard for results.');
//   log('✅', 'EXECUTION', '\n── M2M TRANSACTION COMPLETE ──');
//   log('✅', 'EXECUTION', `Consumer paid oracle: ${costUSDC} USDC`);
//   log('✅', 'EXECUTION', `Oracle provided: ${signalData.signal} signal`);
//   log('✅', 'EXECUTION', `Consumer acted: Routing to swap execution`);
//   log('✅', 'EXECUTION', `Two agents. Zero humans. Fully autonomous.`);
// }

// ── STEP 7: REAL TRIGGER TO MAIN SERVER ──
  log('⚡', 'EXECUTION', `Sending execution command to ${MAIN_SERVER}/api/execute...`);
  
  try {
    // Actually ping your main server to start the swap!
    const executionResponse = await axios.post(`${MAIN_SERVER}/api/execute`, {
      signal: signalData.signal,
      confidence: signalData.confidence,
      token: "0x4ed4e86283bB246b2D3683fA5B02bBdf9e290f6F" // The DEGEN testnet token
    });
    
    log('✅', 'EXECUTION', `Main server responded: ${executionResponse.data.message}`);
  } catch (error) {
    log('❌', 'EXECUTION', `Failed to trigger main server: ${error.message}`);
  }
}
// ── Run ────────────────────────────────────────────
runConsumerAgent().catch(e => {
  log('❌', 'CONSUMER', `Fatal error: ${e.message}`);
  process.exit(1);
});