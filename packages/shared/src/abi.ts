/** Contract ABIs generated from forge output by scripts/export-abis.ts (never edited by hand). */
import agentPaymentEscrowAbiJson from '../abi/AgentPaymentEscrow.json' with { type: 'json' };
import chainPePaymentAbiJson from '../abi/ChainPePayment.json' with { type: 'json' };
import identityRegistryAbiJson from '../abi/IdentityRegistryUpgradeable.json' with { type: 'json' };
import mockFiatTokenAbiJson from '../abi/MockFiatToken.json' with { type: 'json' };
import paymentPolicyAbiJson from '../abi/PaymentPolicy.json' with { type: 'json' };
import reputationRegistryAbiJson from '../abi/ReputationRegistryUpgradeable.json' with { type: 'json' };
import serviceRegistryAbiJson from '../abi/ServiceRegistry.json' with { type: 'json' };
import trustScoreRegistryAbiJson from '../abi/TrustScoreRegistry.json' with { type: 'json' };
import validationRegistryAbiJson from '../abi/ValidationRegistryUpgradeable.json' with { type: 'json' };
import type { Abi } from 'viem';

export const chainPePaymentAbi = chainPePaymentAbiJson as Abi;
export const serviceRegistryAbi = serviceRegistryAbiJson as Abi;
export const agentPaymentEscrowAbi = agentPaymentEscrowAbiJson as Abi;
/** TrustScoreRegistry */
export const trustScoreRegistryAbi = trustScoreRegistryAbiJson as Abi;
/** PaymentPolicy */
export const paymentPolicyAbi = paymentPolicyAbiJson as Abi;
/** Upstream ERC-8004 registries (unmodified vendor code). */
export const identityRegistryAbi = identityRegistryAbiJson as Abi;
export const reputationRegistryAbi = reputationRegistryAbiJson as Abi;
export const validationRegistryAbi = validationRegistryAbiJson as Abi;
/** MockFiatToken mirrors the tUSD8 selector and event set; used for token `Transfer` decoding and local chains. */
export const fiatTokenAbi = mockFiatTokenAbiJson as Abi;
