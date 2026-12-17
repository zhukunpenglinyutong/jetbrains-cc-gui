import brand from './cc-gui.svg?inline';
import { amount, chats, color, money, pct, type ShareReport } from '../data';
import warm from './warm.png?inline';
import plain from './plain.png?inline';
import dark from './dark.png?inline';
// Encodes https://plugins.jetbrains.com/plugin/29342-cc-gui-claude-or-codex- without a network request.
import marketplace from './marketplace.png?inline';

export const styles = [
  { key: 'warm', art: warm, bg: '#fffcf8', ink: '#2e211e', soft: '#856e65', line: '#eaded5', accent: '#d86939', bar: '#f39865', foot: '#f9efe6' },
  { key: 'plain', art: plain, bg: '#fff', ink: '#191b20', soft: '#69717c', line: '#e5e7ec', accent: '#252934', bar: '#88919e', foot: '#f6f7f9' },
  { key: 'dark', art: dark, bg: '#1e2030', ink: '#f7f7fb', soft: '#b2b5cc', line: '#383a4e', accent: '#bdadff', bar: '#9582eb', foot: '#181a28' },
] as const;

// Only expose aggregate values to the renderer. The unfiltered stacks can include other sources.
export function posterData({ info, from, to, source, providers, trend }: ShareReport) {
  const rows = providers.flatMap(({ name }) => {
    const entry = info.stacks[name];
    return entry ? [{ name, tokens: amount(entry.n), share: pct(entry.n, info.n), ratio: info.n ? entry.n / info.n : 0 }] : [];
  });
  const ticks = from === to ? ['00:00', '06:00', '12:00', '18:00', '24:00'] :
    Array.from({ length: Math.min(5, trend.length) }, (_, i) => {
      const index = Math.round(i * (trend.length - 1) / Math.min(4, trend.length - 1));
      return trend[index].label.slice(5, 10).replace('-', '/');
    });
  return {
    date: (from === to ? from : from + ' – ' + to).replaceAll('-', '.'),
    tokens: amount(info.n),
    cost: money(info),
    chats: chats(info),
    values: trend.map(point => point.n),
    ticks,
    rows,
    source,
  };
}

type Poster = ReturnType<typeof posterData>;
type Labels = Record<'title' | 'summary' | 'trend' | 'peak' | 'sources' | 'empty' | 'scan', string>;

async function decode(src: string) {
  const img = new Image();
  img.src = src;
  await img.decode();
  return img;
}

// Reuse the exact same provider artwork as the dashboard, including its inline DeepSeek SVG.
export async function loadArtwork(icons: HTMLElement) {
  const providerIcons = Array.from(icons.children, el => el instanceof HTMLImageElement
    ? decode(el.src)
    : decode('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(el))));
  const [logo, qr, scenes, providers] = await Promise.all([
    decode(brand), decode(marketplace), Promise.all(styles.map(s => decode(s.art))), Promise.all(providerIcons),
  ]);
  return { logo, qr, scenes, providers };
}

export function drawPoster(data: Poster, labels: Labels, style: number, images: Awaited<ReturnType<typeof loadArtwork>>) {
  const theme = styles[style];
  const footer = 434 + 32 * Math.max(1, data.rows.length);
  const canvas = document.createElement('canvas');
  canvas.width = 420 * 3;
  canvas.height = (footer + 86) * 3;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.scale(3, 3);
  const text = (value: string, x: number, y: number, size: number, maxWidth: number,
    weight = 400, fill: string = theme.ink, align: CanvasTextAlign = 'left') => {
    ctx.fillStyle = fill;
    ctx.textAlign = align;
    ctx.font = weight + ' ' + size + 'px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
    const width = Math.min(maxWidth, ctx.measureText(value).width);
    ctx.fillText(value, x, y, maxWidth);
    return width;
  };
  const box = (x: number, y: number, w: number, h: number, fill: string | CanvasGradient, r = 0) => {
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, r);
    ctx.fill();
  };

  box(0, 0, 420, footer, theme.bg);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(images.scenes[style], 0, 0, 420, 216);
  ctx.imageSmoothingEnabled = true;
  const heading = text(labels.title, 24, 40, 18, 154, 650);
  box(36 + heading, 27, 1, 13, theme.ink + '55');
  text(data.date, 48 + heading, 39, 13, 342 - heading, 500);
  ctx.letterSpacing = '-2px';
  const len = text(data.tokens, 21, 97, 53, 205, 740);
  ctx.letterSpacing = '0px';
  text('Token', 30 + len, 96, 17, 56, 550);
  text(labels.summary, 25, 125, 14, 226, 500);

  const peak = Math.max(0, ...data.values);
  text(labels.trend, 24, 250, 15, 195, 620);
  text(labels.peak + ' ' + amount(peak), 396, 250, 12, 168, 450, theme.soft, 'right');
  for (const y of [275, 306]) {
    for (let x = 24; x < 396; x += 7) box(x, y, 3, 1, theme.line);
  }
  const step = 372 / data.values.length;
  const bar = Math.min(36, step * 0.77);
  data.values.forEach((v, i) => {
    const h = Math.max(2, 66 * v / (peak || 1));
    const gradient = ctx.createLinearGradient(0, 337 - h, 0, 337);
    gradient.addColorStop(0, theme.bar);
    gradient.addColorStop(1, theme.bar + '9a');
    box(24 + i * step + (step - bar) / 2, 337 - h, bar, h, !v ? theme.line : v === peak ? theme.accent : gradient, 2);
  });
  data.ticks.forEach((tick, i) => {
    const last = data.ticks.length - 1;
    const inset = data.ticks.length <= 4 ? step / 2 : 17;
    text(tick, 24 + inset + i * (372 - inset * 2) / (last || 1), 356, 11, 64, 400, theme.soft, 'center');
  });

  box(24, 376, 372, 1, theme.line);
  text(labels.sources, 24, 406, 15, 370, 620);
  if (!data.rows.length) text([data.source, labels.empty].filter(Boolean).join(' · '), 24, 440, 13, 370, 400, theme.soft);
  data.rows.forEach(({ name, tokens, share, ratio }, i) => {
    const y = 434 + 32 * i;
    ctx.drawImage(images.providers[i], 24, y - 9, 18, 18);
    text(name, 50, y + 5, 13.5, 96, 500);
    box(152, y - 3, 107, 6, theme.line, 3);
    if (ratio) box(152, y - 3, 107 * ratio, 6, theme.key === 'plain' ? theme.bar : color(name), 3);
    text(tokens, 333, y + 5, 13, 69, 550, theme.ink, 'right');
    text(share, 396, y + 5, 12, 59, 400, theme.soft, 'right');
  });

  box(0, footer, 420, 86, theme.foot);
  ctx.drawImage(images.qr, 24, footer + 13, 60, 60);
  text(labels.scan, 96, footer + 40, 13, 185, 600);
  text('JetBrains Marketplace', 96, footer + 58, 11.5, 185, 400, theme.soft);
  ctx.drawImage(images.logo, 294, footer + 29, 28, 28);
  text('CC GUI', 330, footer + 50, 19, 66, 730);
  return canvas.toDataURL('image/png');
}
