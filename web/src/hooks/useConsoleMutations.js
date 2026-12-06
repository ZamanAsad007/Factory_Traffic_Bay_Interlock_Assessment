import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { apiClient } from '../api/client.js';
import { useUi } from '../state/UiContext.jsx';

export function useConsoleMutations(junctionId) {
  const queryClient = useQueryClient();
  const { setActionError, clearActionError } = useUi();
  const seqRef = useRef(new Map());

  function nextSeq(vehicleId) {
    const prev = seqRef.current.get(vehicleId) ?? 0;
    const next = prev + 1;
    seqRef.current.set(vehicleId, next);
    return next;
  }

  function invalidateJunction() {
    if (!junctionId) return;
    queryClient.invalidateQueries({ queryKey: ['junction', junctionId] });
    queryClient.invalidateQueries({ queryKey: ['history', junctionId] });
  }

  const telemetryMutation = useMutation({
    mutationFn: (payload) => apiClient.ingestTelemetry(payload),
    onSuccess: () => {
      clearActionError();
      invalidateJunction();
    },
    onError: (err) => {
      setActionError(err);
    },
  });

  const commandMutation = useMutation({
    mutationFn: (payload) => apiClient.submitCommand(junctionId, payload),
    onSuccess: () => {
      clearActionError();
      invalidateJunction();
    },
    onError: (err) => {
      setActionError(err);
    },
  });

  const controllerAckMutation = useMutation({
    mutationFn: (payload) => apiClient.submitControllerAck(payload),
    onSuccess: () => {
      clearActionError();
      invalidateJunction();
    },
    onError: (err) => {
      setActionError(err);
    },
  });

  const controllerBehaviorMutation = useMutation({
    mutationFn: (payload) => apiClient.setControllerBehavior(payload),
    onSuccess: () => {
      clearActionError();
      invalidateJunction();
    },
    onError: (err) => {
      setActionError(err);
    },
  });

  return {
    nextSeq,
    invalidateJunction,
    telemetryMutation,
    commandMutation,
    controllerAckMutation,
    controllerBehaviorMutation,
  };
}
