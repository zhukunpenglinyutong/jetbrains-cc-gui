import { aggregate, type Row, type Filter } from './data';

let rows: Row[] = [];
let pending: Row[] | undefined;
self.onmessage = ({ data }: { data: { batch?: Row[]; filter?: Filter; reset?: boolean; publish?: boolean } }) => {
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
