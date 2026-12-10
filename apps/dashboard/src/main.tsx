import '@rainbow-me/rainbowkit/styles.css';
import './styles/index.css';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { applyTheme, storedTheme } from './lib/theme.ts';
import { lazy, Suspense } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { ApiError } from './api/client.ts';
import { App } from './App.tsx';
import { Boot } from './app/Boot.tsx';
import { TooltipProvider } from './components/ui/Tooltip.tsx';
import { ToastProvider } from './components/ui/Toast.tsx';
import { SessionProvider } from './hooks/useSession.tsx';
import { LiveProvider } from './live/LiveProvider.tsx';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: false,
      retry: (n, e) => !(e instanceof ApiError && e.status >= 400 && e.status < 500) && n < 2,
    },
  },
});

const Landing = lazy(() => import('./screens/Landing.tsx'));

applyTheme(storedTheme());

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Routes>
          {/* the landing page needs no API, wallet or session: it shows at once */}
          <Route
            path="/"
            element={
              <Suspense fallback={null}>
                <Landing />
              </Suspense>
            }
          />
          <Route
            path="*"
            element={
              <Boot>
                <SessionProvider>
                  <LiveProvider>
                    <TooltipProvider>
                      <ToastProvider>
                        <App />
                      </ToastProvider>
                    </TooltipProvider>
                  </LiveProvider>
                </SessionProvider>
              </Boot>
            }
          />
        </Routes>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
