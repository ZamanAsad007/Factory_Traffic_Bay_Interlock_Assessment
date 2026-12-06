import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { apiClient } from '../api/client.js';
import { useUi } from '../state/UiContext.jsx';

export function useJunctionPolling() {
  const { selectedJunctionId, setSelectedJunctionId } = useUi();
  const [clockOffsetMs, setClockOffsetMs] = useState(0);

  const junctionsQuery = useQuery({
    queryKey: ['junctions'],
    queryFn: () => apiClient.listJunctions(),
    refetchInterval: 2000,
    refetchIntervalInBackground: true,
  });

  const junctions = junctionsQuery.data?.items ?? [];

  // Default to the first junction returned by the API (never hardcode Junction A)
  useEffect(() => {
    if (junctions.length === 0) return;
    const stillExists = junctions.some((j) => j.id === selectedJunctionId);
    if (!selectedJunctionId || !stillExists) {
      setSelectedJunctionId(junctions[0].id);
    }
  }, [junctions, selectedJunctionId, setSelectedJunctionId]);

  const activeJunctionId = selectedJunctionId || junctions[0]?.id || null;

  const snapshotQuery = useQuery({
    queryKey: ['junction', activeJunctionId],
    queryFn: async () => {
      const snap = await apiClient.getJunction(activeJunctionId);
      if (snap?.server_time) {
        const serverMs = Date.parse(snap.server_time);
        if (!Number.isNaN(serverMs)) {
          setClockOffsetMs(serverMs - Date.now());
        }
      }
      return snap;
    },
    enabled: Boolean(activeJunctionId),
    refetchInterval: 1000,
    refetchIntervalInBackground: true,
  });

  const activeError = snapshotQuery.error || junctionsQuery.error || null;
  const isBackendOffline = Boolean(
    activeError && (activeError.isNetworkError || activeError.status === 0 || activeError.status >= 500),
  );

  return {
    junctions,
    activeJunctionId,
    snapshot: snapshotQuery.data ?? null,
    isLoading: junctionsQuery.isLoading || (Boolean(activeJunctionId) && snapshotQuery.isLoading),
    isFetching: snapshotQuery.isFetching,
    isBackendOffline,
    pollError: activeError,
    clockOffsetMs,
  };
}
