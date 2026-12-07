/** Screen 7 — Reputation, public; the owner can respond. */
import { Link, useParams } from 'react-router-dom';
import { ReputationView } from '../components/reputation/ReputationView.tsx';
import { PageHeader } from '../components/ui/PageHeader.tsx';
import { useAgent } from '../hooks/data.ts';

export default function Reputation() {
  const { agentId = '' } = useParams();
  const a = useAgent(agentId);
  return (
    <div>
      <PageHeader
        title={`Reputation · ${a.data?.name ?? `Agent #${agentId}`}`}
        subtitle={
          <>
            Only ratings tied to an eligible payment count. <Link to={`/agents/${agentId}`}>Agent #{agentId}</Link>
          </>
        }
      />
      <ReputationView agentId={agentId} />
    </div>
  );
}
