import { Link } from 'react-router';
import './Pages.css';

// Any address the app doesn't know.
export function NotFound() {
  return (
    <main className="page">
      <h1>Page not found</h1>
      <p className="page-quiet">This address doesn't match anything in Bills.</p>
      <Link to="/" className="page-back">
        Back to your bills
      </Link>
    </main>
  );
}
