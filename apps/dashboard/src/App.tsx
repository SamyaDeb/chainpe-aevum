/** Routes. Every screen is its own chunk (route-level code splitting). */
import { lazy, Suspense } from 'react';
import { Route, Routes } from 'react-router-dom';
import { AppShell } from './layout/AppShell.tsx';
import { Skeleton } from './components/ui/Skeleton.tsx';

const Overview = lazy(() => import('./screens/Overview.tsx'));
const Try = lazy(() => import('./screens/Try.tsx'));
const Market = lazy(() => import('./screens/Market.tsx'));
const Trust = lazy(() => import('./screens/Trust.tsx'));
const Payments = lazy(() => import('./screens/Payments.tsx'));
const TxDetails = lazy(() => import('./screens/TxDetails.tsx'));
const Policies = lazy(() => import('./screens/Policies.tsx'));
const Approvals = lazy(() => import('./screens/Approvals.tsx'));
const Agents = lazy(() => import('./screens/Agents.tsx'));
const AgentIdentity = lazy(() => import('./screens/AgentIdentity.tsx'));
const Services = lazy(() => import('./screens/Services.tsx'));
const ServiceDetail = lazy(() => import('./screens/ServiceDetail.tsx'));
const Reputation = lazy(() => import('./screens/Reputation.tsx'));
const Risk = lazy(() => import('./screens/Risk.tsx'));
const Network = lazy(() => import('./screens/Network.tsx'));
const Docs = lazy(() => import('./screens/Docs.tsx'));
const NotFound = lazy(() => import('./screens/NotFound.tsx'));

function ScreenSkeleton() {
  return (
    <div className="flex flex-col gap-4" aria-busy="true" aria-label="Loading">
      <Skeleton className="h-8 w-48" />
      <div className="grid gap-4 md:grid-cols-2">
        <Skeleton className="h-40" />
        <Skeleton className="h-40" />
      </div>
    </div>
  );
}

/** The app (every route but `/`, which is the landing page: see main.tsx). */
export function App() {
  return (
    <AppShell>
      <Suspense fallback={<ScreenSkeleton />}>
        <Routes>
          <Route path="/overview" element={<Overview />} />
          <Route path="/try" element={<Try />} />
          <Route path="/market" element={<Market />} />
          <Route path="/agents" element={<Agents />} />
          <Route path="/agents/:agentId" element={<AgentIdentity />} />
          <Route path="/agents/:agentId/trust" element={<Trust />} />
          <Route path="/agents/:agentId/reputation" element={<Reputation />} />
          <Route path="/agents/:agentId/risk" element={<Risk />} />
          <Route path="/risk" element={<Risk />} />
          <Route path="/services" element={<Services />} />
          <Route path="/services/:serviceId" element={<ServiceDetail />} />
          <Route path="/network" element={<Network />} />
          <Route path="/payments" element={<Payments />} />
          <Route path="/tx/:paymentId" element={<TxDetails kind="payment" />} />
          <Route path="/requests/:requestId" element={<TxDetails kind="request" />} />
          <Route path="/policies" element={<Policies />} />
          <Route path="/policies/:sessionKey" element={<Policies />} />
          <Route path="/approvals" element={<Approvals />} />
          <Route path="/docs" element={<Docs />} />
          <Route path="*" element={<NotFound />} />
        </Routes>
      </Suspense>
    </AppShell>
  );
}
