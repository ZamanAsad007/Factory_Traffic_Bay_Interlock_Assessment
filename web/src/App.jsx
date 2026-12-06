import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { OperatorConsole } from './pages/OperatorConsole.jsx';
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
        <OperatorConsole />
      </UiProvider>
    </QueryClientProvider>
  );
}
