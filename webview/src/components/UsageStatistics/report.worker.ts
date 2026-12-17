import { aggregate, type Row, type Filter, type ShareReport } from './data';

let rows: Row[] = [];
let pending: Row[] | undefined;
type Request = { batch?: Row[]; filter?: Filter; reset?: boolean; publish?: boolean; share?: MessagePort };

self.onmessage = ({ data }: MessageEvent<Request>) => {
  if (data.share) {
    // Publishing replaces the rows array. Hold the same data for all ranges of this dialog.
    const snapshot = rows;
    const port = data.share;
    port.onmessage = ({ data: filter }: MessageEvent<Filter | null>) => {
      if (!filter) return port.close();
      const { from, to, source, info, providers, trend, daily } = aggregate(snapshot, filter);
      port.postMessage({ filter, from, to, source, info, providers, trend, daily } satisfies ShareReport);
    };
    return;
  }
  if (data.reset) pending = undefined;
  if (data.batch) (pending ??= []).push(...data.batch);
  if (data.filter) {
    if (data.publish && pending) {
      rows = pending;
      pending = undefined;
    }
    self.postMessage(aggregate(rows, data.filter));
  }
};
