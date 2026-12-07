/**
 * Screen 9 — Risk analysis: `/agents/:agentId/risk`, or `/risk` with a picker over the owner's
 * agents (signed out: any agent id).
 */
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { RiskView } from '../components/risk/RiskView.tsx';
import { EmptyState } from '../components/ui/EmptyState.tsx';
import { PageHeader } from '../components/ui/PageHeader.tsx';
import { useAgent, useOwnedAgents, useServices } from '../hooks/data.ts';
import { useSession } from '../hooks/useSession.tsx';
import { REGISTER_COMMAND } from './Agents.tsx';

function Picker({ value, onPick }: { value: string; onPick: (id: string) => void }) {
  const s = useSession();
  const owned = useOwnedAgents();
  const [text, setText] = useState(value);
  const list = owned.data?.data ?? [];
  return (
    <div className="flex flex-wrap items-end gap-2">
      {s.status === 'signed-in' && list.length > 0 && (
        <div>
          <label className="label" htmlFor="risk-agent">
            Your agent
          </label>
          <select id="risk-agent" className="input w-auto" value={value} onChange={(e) => onPick(e.target.value)}>
            {list.map((a) => (
              <option key={a.agentId} value={a.agentId}>
                #{a.agentId} {a.name ?? ''}
              </option>
            ))}
          </select>
        </div>
      )}
      <form
        className="flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (/^\d{1,78}$/.test(text.trim())) onPick(text.trim());
        }}
      >
        <div>
          <label className="label" htmlFor="risk-id">
            Any agent id
          </label>
          <input
            id="risk-id"
            className="input mono w-32"
            inputMode="numeric"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </div>
        <button type="submit" className="btn">
          Show
        </button>
      </form>
    </div>
  );
}

export default function Risk() {
  const params = useParams();
  const navigate = useNavigate();
  const s = useSession();
  const owned = useOwnedAgents();
  const fromRoute = params.agentId;
  const [picked, setPicked] = useState<string | null>(null);
  const agentId = fromRoute ?? picked ?? owned.data?.data[0]?.agentId ?? '';
  const a = useAgent(agentId || undefined);
  const example = useServices({ limit: '1' }).data?.data[0]?.agentId;
  const pick = (id: string) => (fromRoute ? navigate(`/agents/${id}/risk`) : setPicked(id));
  return (
    <div>
      <PageHeader
        title={agentId ? `Risk · ${a.data?.name ?? `Agent #${agentId}`}` : 'Risk analysis'}
        subtitle={
          agentId ? (
            <>
              Counterparties, flagged pairs and payment cycles from the latest trust run.{' '}
              <Link to={`/agents/${agentId}/trust`}>Trust score →</Link>
            </>
          ) : (
            'Counterparties, flagged pairs and payment cycles from the latest trust run.'
          )
        }
        actions={<Picker value={agentId} onPick={pick} />}
      />
      {agentId ? (
        <RiskView key={agentId} agentId={agentId} />
      ) : s.status === 'signed-in' && !owned.isPending ? (
        <EmptyState
          title="No agents yet"
          body="Register an agent to see its counterparties here."
          command={REGISTER_COMMAND}
        />
      ) : (
        <EmptyState
          title="Pick an agent"
          body="Enter an agent id above, or look at an agent from the market."
          {...(example
            ? {
                action: (
                  <Link to={`/agents/${example}/risk`} className="btn">
                    Show agent #{example}
                  </Link>
                ),
              }
            : {})}
        />
      )}
    </div>
  );
}
