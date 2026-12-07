/**
 * SIWE: /auth/nonce → the wallet signs the API's EIP-4361 message → /auth/verify sets the HttpOnly cp_session
 * cookie. Session state is the /me query; a 401 means signed out. The message is checked (address + chain id) before it is signed.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { useAccount, useSignMessage } from 'wagmi';
import { ApiError, api } from '../api/client.ts';
import type { MeResponse } from '../api/generated.ts';
import { useNet } from '../app/NetworkContext.tsx';
import { rec, str } from '../lib/view.ts';

export interface SessionState {
  status: 'loading' | 'signed-out' | 'signed-in';
  /** checksummed address of the signed-in user */
  address: string | undefined;
  me: MeResponse | null | undefined;
  /** the connected wallet is not the signed-in user: owner actions are blocked */
  mismatch: boolean;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  signingIn: boolean;
  signInError: unknown;
}

const Ctx = createContext<SessionState | null>(null);

export function checkSiweMessage(message: string, address: string, chainId: number): string | null {
  if (!message.toLowerCase().includes(address.toLowerCase()))
    return 'The sign-in message is for another address; not signing it.';
  if (!new RegExp(`^Chain ID: ${chainId}$`, 'm').test(message))
    return `The sign-in message is not for chain ${chainId}; not signing it.`;
  return null;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const net = useNet();
  const { address } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const me = useQuery({
    queryKey: ['me'],
    queryFn: async () => {
      try {
        return await api.call('me');
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }
    },
    retry: false,
    staleTime: 60_000,
  });

  const signIn = useMutation({
    mutationFn: async () => {
      if (!address) throw new Error('Connect a wallet first.');
      const { message } = await api.call('authNonce', { body: { address } });
      const bad = checkSiweMessage(message, address, net.cfg.chainId);
      if (bad) throw new Error(bad);
      const signature = await signMessageAsync({ message });
      await api.call('authVerify', { body: { message, signature } });
    },
    // only session-dependent data: the boot query (network + wagmi config) must never refetch
    onSuccess: () =>
      Promise.all([qc.invalidateQueries({ queryKey: ['me'] }), qc.invalidateQueries({ queryKey: ['owner'] })]),
  });

  const signOut = useMutation({
    mutationFn: async () => {
      await api.call('authLogout').catch((e: unknown) => {
        if (!(e instanceof ApiError && e.status === 401)) throw e;
      });
    },
    onSuccess: () => {
      qc.setQueryData(['me'], null);
      qc.removeQueries({ queryKey: ['owner'] });
    },
  });

  const value = useMemo<SessionState>(() => {
    const userAddress = str(rec(me.data?.user).address);
    return {
      status: me.isPending ? 'loading' : me.data ? 'signed-in' : 'signed-out',
      address: userAddress,
      me: me.data,
      mismatch: Boolean(userAddress && address && userAddress.toLowerCase() !== address.toLowerCase()),
      signIn: async () => {
        await signIn.mutateAsync();
      },
      signOut: async () => {
        await signOut.mutateAsync();
      },
      signingIn: signIn.isPending,
      signInError: signIn.error,
    };
  }, [me.isPending, me.data, address, signIn, signOut]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useSession(): SessionState {
  const s = useContext(Ctx);
  if (!s) throw new Error('useSession() outside <SessionProvider>');
  return s;
}
