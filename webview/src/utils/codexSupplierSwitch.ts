// The composer and the queue live on opposite sides of the supplier context.
// Both must see a user-initiated switch before React commits the next render.
let pendingRequest: string | null = null;
const listeners = new Set<() => void>();

export const getCodexSupplierSwitchPending = () => pendingRequest !== null;

export function subscribeCodexSupplierSwitch(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function beginCodexSupplierSwitch(requestId: string) {
  pendingRequest = requestId;
  for (const listener of listeners) listener();
}

export function finishCodexSupplierSwitch(requestId: string) {
  if (requestId !== pendingRequest) return;
  pendingRequest = null;
  for (const listener of listeners) listener();
}
