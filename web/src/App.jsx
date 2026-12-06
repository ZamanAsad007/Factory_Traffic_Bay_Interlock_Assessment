import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { UiProvider } from './state/UiContext.jsx';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
    },
  },
});

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <UiProvider>
        <div className="console-shell">
          <header className="console-header">
            <div className="console-title-group">
              <h1>Factory Traffic &amp; Bay Interlock</h1>
              <p className="console-subtitle">Operator Console</p>
            </div>
          </header>
          <p className="empty-note">Loading live intersection view…</p>
        </div>
      </UiProvider>
    </QueryClientProvider>
  );
}
