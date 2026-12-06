import { createContext, useContext, useMemo, useState } from 'react';

const UiContext = createContext(null);

export function UiProvider({ children }) {
  const [selectedJunctionId, setSelectedJunctionId] = useState(null);
  const [actionError, setActionError] = useState(null);

  const value = useMemo(
    () => ({
      selectedJunctionId,
      setSelectedJunctionId,
      actionError,
      setActionError,
      clearActionError: () => setActionError(null),
    }),
    [selectedJunctionId, actionError],
  );

  return <UiContext.Provider value={value}>{children}</UiContext.Provider>;
}

export function useUi() {
  const ctx = useContext(UiContext);
  if (!ctx) {
    throw new Error('useUi must be used inside UiProvider');
  }
  return ctx;
}
