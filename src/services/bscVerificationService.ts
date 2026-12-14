import { JsonRpcProvider, Interface, formatUnits } from 'ethers';

const ERC20_TRANSFER_ABI = [
  'event Transfer(address indexed from, address indexed to, uint256 value)',
];

export interface BscVerificationResult {
  verified: boolean;
  chainId: number;
  txHash: string;
  blockNumber: number;
  confirmations: number;
  status: 'CONFIRMED' | 'PENDING' | 'FAILED' | 'REVIEW_REQUIRED';
  reason?: string;
}

export async function verifyBscUsdtTransaction(params: {
  txHash: string;
  expectedRecipient?: string;
  expectedTokenContract?: string;
  minAmountUsdt?: number;
  rpcUrl?: string;
}): Promise<BscVerificationResult> {
  const rpcUrl =
    params.rpcUrl || process.env.BSC_RPC_URL || 'https://bsc-dataseed.binance.org/';
  const provider = new JsonRpcProvider(rpcUrl);

  const receipt = await provider.getTransactionReceipt(params.txHash);
  if (!receipt) {
    return {
      verified: false,
      chainId: 56,
      txHash: params.txHash,
      blockNumber: 0,
      confirmations: 0,
      status: 'PENDING',
      reason: 'Transaction not yet mined on BNB Smart Chain',
    };
  }

  if (receipt.status !== 1) {
    return {
      verified: false,
      chainId: 56,
      txHash: params.txHash,
      blockNumber: receipt.blockNumber,
      confirmations: 0,
      status: 'FAILED',
      reason: 'On-chain transaction reverted',
    };
  }

  const latestBlock = await provider.getBlockNumber();
  const confirmations = Math.max(0, latestBlock - receipt.blockNumber + 1);

  if (params.expectedTokenContract && params.expectedRecipient) {
    const iface = new Interface(ERC20_TRANSFER_ABI);
    const targetToken = params.expectedTokenContract.toLowerCase();
    const targetRecipient = params.expectedRecipient.toLowerCase();

    const matchingTransfer = receipt.logs.find((log) => {
      if (log.address.toLowerCase() !== targetToken) return false;
      try {
        const parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
        if (parsed?.name !== 'Transfer') return false;
        if (String(parsed.args.to).toLowerCase() !== targetRecipient) return false;
        if (params.minAmountUsdt && params.minAmountUsdt > 0) {
          const transferredUsdt = Number.parseFloat(formatUnits(parsed.args.value as bigint, 18));
          if (!Number.isFinite(transferredUsdt) || transferredUsdt + 0.01 < params.minAmountUsdt) {
            return false;
          }
        }
        return true;
      } catch {
        return false;
      }
    });

    if (!matchingTransfer) {
      return {
        verified: false,
        chainId: 56,
        txHash: params.txHash,
        blockNumber: receipt.blockNumber,
        confirmations,
        status: 'REVIEW_REQUIRED',
        reason: 'No matching BEP-20 USDT Transfer with required amount to treasury found in receipt',
      };
    }
  }

  return {
    verified: confirmations >= 1,
    chainId: 56,
    txHash: params.txHash,
    blockNumber: receipt.blockNumber,
    confirmations,
    status: confirmations >= 1 ? 'CONFIRMED' : 'PENDING',
  };
}
