import { Link } from 'react-router-dom';
import { EmptyState } from '../components/ui/EmptyState.tsx';

export default function NotFound() {
  return (
    <EmptyState
      title="Page not found"
      body="There is no page at this address."
      action={<Link to="/">Go to the home page</Link>}
    />
  );
}
