import { useCallback, useEffect, useRef, useState } from 'react';
import { sendBridgeEvent, sendToJava } from '../../utils/bridge';
import ReportWorker from './report.worker?worker&inline';
import { iso, type Report, type Source, type Update } from './data';
import { initialFilter, saveTimeRange } from './timeRange';

export function useUsage() {
  const [filter, setFilter] = useState(() => initialFilter(iso(new Date())));
  const [status, setStatus] = useState<Update>({ phase: 'find' });
  const [report, setReport] = useState<Report>();
  const [retry, setRetry] = useState<Source>();
  const filterRef = useRef(filter);
  const worker = useRef<Worker | null>(null);
  const request = useRef('');
  const scope = useRef<Source | undefined>(undefined);
  const published = useRef(false);

  const openShare = useCallback(() => {
    const { port1, port2 } = new MessageChannel();
    worker.current!.postMessage({ share: port2 }, [port2]);
    return port1;
  }, []);

  function stop() {
    if (request.current) sendToJava('usage_stop', { id: request.current });
    request.current = '';
  }
  function sync(source?: Source) {
    stop();
    scope.current = source;
    setRetry(source);
    worker.current?.postMessage({ reset: true });
    setStatus((old) => ({ phase: 'find', updated: old.updated, sources: source ? old.sources : undefined }));
    request.current = crypto.randomUUID();
    if (!sendBridgeEvent('usage_sync', JSON.stringify({ id: request.current, source }))) {
      request.current = '';
      setStatus({ phase: 'failed' });
    }
  }
  function pause() {
    stop();
    setStatus((old) => ({ ...old, phase: 'paused' }));
  }
  useEffect(() => {
    const previous = filterRef.current;
    if (filter.period !== previous.period || filter.from !== previous.from || filter.to !== previous.to) {
      saveTimeRange(filter);
    }
    filterRef.current = filter;
    if (published.current) worker.current?.postMessage({ filter });
  }, [filter]);

  useEffect(() => {
    const w = new ReportWorker();
    worker.current = w;
    w.onmessage = (e) => setReport(e.data);
    w.onerror = () => {
      stop();
      setStatus({ phase: 'failed' });
    };
    let received = false;
    window.onUsageStatistics = (id, update) => {
      if (!id || id !== request.current) return;
      if (update.batch) {
        received = true;
        w.postMessage({ batch: update.batch });
        return;
      }
      if (
        ['cached', 'error', 'done'].includes(update.phase) &&
        update.updated &&
        (received || !published.current)
      ) {
        received = false;
        published.current = true;
        w.postMessage({ publish: true, filter: filterRef.current });
      }
      const partial = scope.current;
      if (['done', 'error', 'busy', 'failed'].includes(update.phase)) request.current = '';
      setStatus((old) => {
        const sources = update.sources;
        return {
          ...update,
          updated: update.updated || old.updated,
          sources: partial ? { ...old.sources, ...sources } : sources,
        };
      });
    };
    let resume = false;
    function hide() {
      if (request.current) {
        resume = true;
        pause();
      }
    }
    function visibility() {
      if (document.hidden) hide();
      else if (resume) {
        resume = false;
        sync(scope.current);
      }
    }
    window.addEventListener('pagehide', hide);
    document.addEventListener('visibilitychange', visibility);
    if (document.hidden) resume = true;
    else sync();
    return () => {
      stop();
      delete window.onUsageStatistics;
      window.removeEventListener('pagehide', hide);
      document.removeEventListener('visibilitychange', visibility);
      w.terminate();
      worker.current = null;
    };
  }, []);
  return { status, report, filter, setFilter, sync, pause, retry, openShare };
}
