import { lazy, Suspense } from 'react';

const UsageDashboard = lazy(() => import('../../UsageStatistics/UsageStatistics'));

export default function UsageSection() {
  return <Suspense fallback={null}><UsageDashboard /></Suspense>;
}
