import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Copy, Download, Ellipsis, Maximize2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { sendBridgeEvent } from '../../../utils/bridge';
import { copyToClipboard } from '../../../utils/copyUtils';
import { Logo } from '../common';
import { csv, iso, type ShareReport } from '../data';
import { periods } from '../timeRange';
import { drawPoster, loadArtwork, posterData, styles } from './poster';
import './share.css';

interface Props {
  report: ShareReport;
  openShare: () => MessagePort;
  close: () => void;
}

type Action = 'copy' | 'save' | 'csv';
type Position = { x: number; y: number };

export default function ShareSheet({ report: initial, openShare, close }: Props) {
  const { t } = useTranslation(undefined, { keyPrefix: 'usage' });
  const [{ period, report }, setRange] = useState(() => ({ period: initial.filter.period, report: initial }));
  const channel = useRef<MessagePort | null>(null);
  const waiting = period !== report.filter.period;
  const data = useMemo(() => posterData(report), [report]);
  const range = report.from === report.to ? report.from : report.from + ' – ' + report.to;
  // Only offer the original custom range when the user entered from a custom report.
  const [choices] = useState(() => periods[initial.filter.period] === 'custom' ? periods : periods.slice(0, -1));
  const [style, setStyle] = useState(0);
  const [poster, setPoster] = useState<{ report: ShareReport; style: number; src: string; summary: string }>();
  const [failed, setFailed] = useState(false);
  const [more, setMore] = useState(false);
  const [viewer, setViewer] = useState<Position | 'fit' | null>(null);
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const icons = useRef<HTMLDivElement>(null);
  const artwork = useRef<ReturnType<typeof loadArtwork> | null>(null);
  const preview = useRef<HTMLImageElement>(null);
  const zoom = useRef<HTMLDivElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const swipe = useRef<Position | null>(null);
  const dragged = useRef(false);
  const summary = [
    'CC GUI · ' + t('title'),
    range + ' · ' + (report.source || t('all')),
    report.info.n.toLocaleString() + ' Token · ' + t('chatCount', { n: data.chats }),
    t('estimate') + ' ' + data.cost,
  ].join('\n');
  // Keep the last preview on screen during a redraw, but only export the selected range and style.
  const image = !waiting && poster?.report === report && poster.style === style && poster.summary === summary
    ? poster.src : '';

  useEffect(() => {
    const port = openShare();
    channel.current = port;
    port.onmessage = ({ data: result }: MessageEvent<ShareReport>) => {
      setRange(current => current.period === result.filter.period ? { period: current.period, report: result } : current);
    };
    return () => {
      port.postMessage(null);
      port.close();
      channel.current = null;
    };
  }, [openShare]);

  function changePeriod(next: number) {
    if (next === period) return;
    setFeedback('');
    setRange({ period: next, report });
    if (next !== report.filter.period) channel.current?.postMessage({ ...report.filter, period: next });
  }

  // The provider list and its order can change when the date range changes.
  useEffect(() => {
    artwork.current = loadArtwork(icons.current!);
  }, [data]);

  useEffect(() => {
    let active = true;
    artwork.current!.then(images => {
      if (!active) return;
      const png = drawPoster(data, {
        title: report.from === iso(new Date()) && report.from === report.to
          ? t('todayUsage') : t('title'),
        summary: t('chatCount', { n: data.chats }) + '   ·   ' + t('estimate') + ' ' + data.cost,
        trend: t('trend'), peak: t('peak'), sources: t('sourceMix'), empty: t('empty'), scan: t('scanPlugin'),
      }, style, images);
      setFailed(false);
      setPoster({ report, style, src: png, summary });
    }).catch(() => {
      if (active) {
        setPoster(undefined);
        setFailed(true);
      }
    });
    return () => { active = false; };
  }, [report, data, style, summary, t]);

  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(''), 2400);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  useEffect(() => () => { delete window.onUsageExport; }, []);

  function exportUsage(action: Action) {
    if (more) dismiss();
    if (waiting || (action !== 'csv' && !image)) return;
    const id = crypto.randomUUID();
    const payload = action === 'csv' ? { id, csv: csv(report) } :
      { id, action, png: image.slice(image.indexOf(',') + 1) };
    setBusy(true);
    setFeedback('');
    window.onUsageExport = (request, ok) => {
      if (request !== id) return;
      delete window.onUsageExport;
      setBusy(false);
      if (ok !== null) setFeedback(ok ? t(action === 'copy' ? 'copied' : 'saved') : t('exportError'));
    };
    if (!sendBridgeEvent('usage_export', JSON.stringify(payload))) window.onUsageExport(id, false);
  }

  async function copySummary() {
    if (more) dismiss();
    setFeedback(await copyToClipboard(summary) ? t('copied') : t('copyError'));
  }

  useEffect(() => {
    if (viewer && viewer !== 'fit' && zoom.current) {
      const el = zoom.current;
      el.scrollLeft = viewer.x * el.scrollWidth - el.clientWidth / 2;
      el.scrollTop = viewer.y * el.scrollHeight - el.clientHeight / 2;
    }
  }, [viewer]);

  function dismiss() {
    if (viewer) {
      setViewer(null);
      requestAnimationFrame(() => preview.current?.parentElement?.focus());
    } else if (more) {
      setMore(false);
      requestAnimationFrame(() => menuButton.current?.focus());
    } else close();
  }

  return (
    <div className="poster" onKeyDown={e => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        dismiss();
      }
    }}>
      <div hidden ref={icons}>{data.rows.map(row => <Logo key={row.name} name={row.name} />)}</div>
      <div className="posterMain" inert={more || !!viewer}>
        <div className="posterHeading">
          <h3 id="usage-title">{t('share')}</h3>
          <button className="posterClose" aria-label={t('close')} onClick={close}><X /></button>
          <button className="posterFit" aria-label={t('fitImage')} disabled={!image} onClick={() => setViewer('fit')}><Maximize2 /></button>
          <button className="posterMore" ref={menuButton} aria-label={t('more')} aria-expanded={more} onClick={() => setMore(true)}><Ellipsis /></button>
        </div>
        <div className="posterPreview">
          <div className="posterPeriods" role="group" aria-label={t('date')}>
            {choices.map((key, index) => (
              <button key={key} aria-pressed={period === index} onClick={() => changePeriod(index)}>
                {t(key)}
              </button>
            ))}
          </div>
          <div className="posterCanvas" aria-busy={!image && !failed}
            onPointerDown={e => {
              swipe.current = e.isPrimary && e.button === 0 ? { x: e.clientX, y: e.clientY } : null;
              dragged.current = false;
            }}
            onPointerCancel={() => { swipe.current = null; }}
            onPointerUp={e => {
              const start = swipe.current;
              swipe.current = null;
              if (!start) return;
              const dx = e.clientX - start.x;
              if (Math.abs(dx) < 42 || Math.abs(dx) < Math.abs(e.clientY - start.y) * 1.6) return;
              dragged.current = true;
              setStyle(i => (i + (dx < 0 ? 1 : -1) + styles.length) % styles.length);
            }}
          >
            {failed ? <span role="alert">{t('exportError')}</span> : poster ? (
              <button disabled={!image} onClick={e => {
                if (e.detail && (dragged.current || e.target !== preview.current)) return;
                const r = preview.current!.getBoundingClientRect();
                setViewer(e.detail ? { x: (e.clientX - r.x) / r.width, y: (e.clientY - r.y) / r.height } : 'fit');
              }}>
                <img ref={preview} src={poster.src} alt={poster.summary} draggable={false} />
              </button>
            ) : <span role="status">…</span>}
          </div>
        </div>
        <div className="posterControls">
          <div className="posterStyles">
            {styles.map(({ key, art }, i) => (
              <button key={key} aria-pressed={style === i} onClick={() => setStyle(i)}>
                <img src={art} alt="" draggable={false} />{t(key)}
              </button>
            ))}
          </div>
          <div className="posterActions">
            <button disabled={!image || busy} onClick={() => exportUsage('save')}><Download />{t('saveImage')}</button>
            <button disabled={!image || busy} onClick={() => exportUsage('copy')}><Copy />{t('copyImage')}</button>
          </div>
          <div className="posterWide">
            <p>{t('privacy')}</p>
            <button disabled={waiting} onClick={copySummary}>{t('copy')}</button>
            <button disabled={busy || waiting} onClick={() => exportUsage('csv')}>{t('export')}</button>
          </div>
        </div>
      </div>
      {more && (
        <div className="posterOverlay" onClick={e => { if (e.target === e.currentTarget) dismiss(); }}>
          <div className="posterMenu">
            <button autoFocus disabled={waiting} onClick={copySummary}><Copy />{t('copy')}</button>
            <button disabled={busy || waiting} onClick={() => exportUsage('csv')}><Download />{t('export')}</button>
            <p>{t('privacy')}</p>
          </div>
        </div>
      )}
      {viewer && poster && (
        <div className="posterViewer">
          <div className="row between">
            <button autoFocus aria-label={t('close')} onClick={dismiss}><ArrowLeft /></button>
            <span>PNG · {preview.current?.naturalWidth} × {preview.current?.naturalHeight}</span>
            <button onClick={() => setViewer(viewer === 'fit' ? { x: .5, y: .5 } : 'fit')}>
              {t(viewer === 'fit' ? 'zoomImage' : 'fitImage')}
            </button>
          </div>
          <div ref={zoom} className="posterScroll" data-fit={viewer === 'fit'}
            onPointerDown={e => {
              dragged.current = false;
              if (e.pointerType === 'mouse' && viewer !== 'fit') e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={e => {
              if (e.pointerType !== 'mouse' || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
              dragged.current = true;
              e.currentTarget.scrollBy(-e.movementX, -e.movementY);
            }}
            onClick={e => {
              if (dragged.current) return;
              const r = e.currentTarget.querySelector('img')!.getBoundingClientRect();
              setViewer(viewer !== 'fit' ? 'fit' : { x: (e.clientX - r.x) / r.width, y: (e.clientY - r.y) / r.height });
            }}
          >
            <img src={poster.src} alt={poster.summary} draggable={false} />
          </div>
        </div>
      )}
      {feedback && <div className="posterToast" role="status">{feedback}</div>}
    </div>
  );
}
