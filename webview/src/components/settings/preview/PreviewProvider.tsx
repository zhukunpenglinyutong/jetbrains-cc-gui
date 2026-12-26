import { createContext, lazy, Suspense, useContext, useState, type ReactNode } from 'react';
import type { PreviewRequest } from './catalog';

const PreviewDialog = lazy(() => import('./PreviewDialog'));
const PreviewContext = createContext<(request: PreviewRequest) => void>(() => {});

export const usePreview = () => useContext(PreviewContext);

// Keep the dialog outside menus that unmount when focus moves to it.
// Only primitive snapshots cross this boundary, never configuration setters.
export function PreviewProvider({ children }: { children: ReactNode }) {
  const [request, setRequest] = useState<PreviewRequest | null>(null);
  return <PreviewContext.Provider value={setRequest}>
    {children}
    {request && <Suspense fallback={null}>
      <PreviewDialog request={request} close={() => setRequest(null)} />
    </Suspense>}
  </PreviewContext.Provider>;
}
