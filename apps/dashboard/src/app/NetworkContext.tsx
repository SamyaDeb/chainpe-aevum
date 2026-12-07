import { createContext, useContext } from 'react';
import type { DashboardNetwork } from '../lib/network.ts';

export const NetworkContext = createContext<DashboardNetwork | null>(null);

/** The resolved /network (always present below <Boot>). */
export function useNet(): DashboardNetwork {
  const n = useContext(NetworkContext);
  if (!n) throw new Error('useNet() outside <Boot>');
  return n;
}
