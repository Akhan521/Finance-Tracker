import { StrictMode, Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import './ui/theme.css'
import App from './App.tsx'

// Dev-only annotation toolbar; notes reach Claude Code via the agentation MCP
// server. Loaded only in dev: the build replaces import.meta.env.DEV with
// false, so the import is dropped and the package never reaches production.
const Agentation = import.meta.env.DEV
  ? lazy(() => import('agentation').then((m) => ({ default: m.Agentation })))
  : null

const queryClient = new QueryClient()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
      {Agentation && (
        <Suspense fallback={null}>
          <Agentation endpoint="http://localhost:4747" />
        </Suspense>
      )}
    </QueryClientProvider>
  </StrictMode>,
)
