/**
 * Mock-mode identifiers. Every address and hash here is derived from a label with keccak256, so it is obviously synthetic and can never
 * be mistaken for a deployment (real addresses only come from contracts/deployments/*.json via the API's /network).
 * The token address is the one exception: it is read from packages/shared (the real tUSD8 on Aevum testnet); mock mode never sends to it.
 */
import { getAddress, keccak256, toBytes, type Address, type Hex } from 'viem';

export const mockAddress = (label: string): Address =>
  getAddress(`0x${keccak256(toBytes(`chainpe.mock.${label}`)).slice(-40)}`);
export const mockBytes32 = (label: string): Hex => keccak256(toBytes(`chainpe.mock.${label}`));

export const OWNER = mockAddress('owner');
