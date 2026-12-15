/**
 * Shared icon component that renders the correct vendor icon based on
 * provider ID and/or model ID.
 *
 * Used by ModelSelect, ProviderSelect, BlinkingLogo (CLI-only, no modelId),
 * HistoryView, and provider settings panels.
 */
import ClaudeColor from '@lobehub/icons/es/Claude/components/Color';
import ClaudeMono from '@lobehub/icons/es/Claude/components/Mono';
import OpenAIMono from '@lobehub/icons/es/OpenAI/components/Mono';
import GeminiColor from '@lobehub/icons/es/Gemini/components/Color';
import GeminiMono from '@lobehub/icons/es/Gemini/components/Mono';
import QwenColor from '@lobehub/icons/es/Qwen/components/Color';
import QwenMono from '@lobehub/icons/es/Qwen/components/Mono';
import DeepSeekColor from '@lobehub/icons/es/DeepSeek/components/Color';
import DeepSeekMono from '@lobehub/icons/es/DeepSeek/components/Mono';
import KimiColor from '@lobehub/icons/es/Kimi/components/Color';
import KimiMono from '@lobehub/icons/es/Kimi/components/Mono';
import BailianColor from '@lobehub/icons/es/Bailian/components/Color';
import BailianMono from '@lobehub/icons/es/Bailian/components/Mono';
import LongCatColor from '@lobehub/icons/es/LongCat/components/Color';
import LongCatMono from '@lobehub/icons/es/LongCat/components/Mono';
import OpenCodeMono from '@lobehub/icons/es/OpenCode/components/Mono';
import MoonshotMono from '@lobehub/icons/es/Moonshot/components/Mono';
import ZhipuColor from '@lobehub/icons/es/Zhipu/components/Color';
import ZhipuMono from '@lobehub/icons/es/Zhipu/components/Mono';
import MinimaxColor from '@lobehub/icons/es/Minimax/components/Color';
import MinimaxMono from '@lobehub/icons/es/Minimax/components/Mono';
import DoubaoColor from '@lobehub/icons/es/Doubao/components/Color';
import DoubaoMono from '@lobehub/icons/es/Doubao/components/Mono';
import SparkColor from '@lobehub/icons/es/Spark/components/Color';
import SparkMono from '@lobehub/icons/es/Spark/components/Mono';
import HunyuanColor from '@lobehub/icons/es/Hunyuan/components/Color';
import HunyuanMono from '@lobehub/icons/es/Hunyuan/components/Mono';
import BaichuanColor from '@lobehub/icons/es/Baichuan/components/Color';
import BaichuanMono from '@lobehub/icons/es/Baichuan/components/Mono';
import MistralColor from '@lobehub/icons/es/Mistral/components/Color';
import MistralMono from '@lobehub/icons/es/Mistral/components/Mono';
import MetaColor from '@lobehub/icons/es/Meta/components/Color';
import MetaMono from '@lobehub/icons/es/Meta/components/Mono';
import CohereColor from '@lobehub/icons/es/Cohere/components/Color';
import CohereMono from '@lobehub/icons/es/Cohere/components/Mono';
import GrokMono from '@lobehub/icons/es/Grok/components/Mono';
import OpenRouterMono from '@lobehub/icons/es/OpenRouter/components/Mono';
import YiColor from '@lobehub/icons/es/Yi/components/Color';
import YiMono from '@lobehub/icons/es/Yi/components/Mono';
import XiaomiMiMoMono from '@lobehub/icons/es/XiaomiMiMo/components/Mono';
import type { ReactElement } from 'react';
import { useId } from 'react';
import { resolveIconVendor, type ModelVendor } from '../../utils/modelIconMapping';

export interface ProviderModelIconProps {
  /** Provider type: claude, codex, gemini, etc. */
  providerId?: string;
  /** Model ID for vendor-specific icon resolution (e.g. "qwen3.5-plus") */
  modelId?: string;
  /** Provider base URL (e.g. ANTHROPIC_BASE_URL); strongest brand signal when present */
  baseUrl?: string;
  /** Icon size in pixels */
  size?: number;
  /** Whether to use colored variant (true) or avatar/mono variant (false) */
  colored?: boolean;
}

function getXiaomiWrapperStyle(size: number): React.CSSProperties {
  return {
    alignItems: 'center',
    background: '#000',
    borderRadius: Math.max(3, Math.round(size * 0.22)),
    color: '#fff',
    display: 'inline-flex',
    flex: 'none',
    height: size,
    justifyContent: 'center',
    lineHeight: 1,
    width: size,
  };
}

const XiaomiMiMoIcon = (size: number, colored: boolean): ReactElement => {
  if (!colored) {
    return <XiaomiMiMoMono size={size} />;
  }

  return (
    <span
      aria-label="XiaomiMiMo"
      role="img"
      style={getXiaomiWrapperStyle(size)}
    >
      <XiaomiMiMoMono size={Math.max(1, Math.round(size * 0.72))} />
    </span>
  );
};

/**
 * Official Pi Coding Agent mark (https://pi.dev/logo-auto.svg).
 * Geometric "P" block + "i" square. Monochrome brand — use currentColor so it
 * follows light/dark UI chrome the same way Grok / OpenCode mono icons do.
 */
const PiIcon = (size: number): ReactElement => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 800 800"
    width={size}
    height={size}
    aria-label="Pi"
    role="img"
    style={{ flex: 'none', display: 'block' }}
  >
    <title>Pi</title>
    {/* P shape: outer boundary clockwise, inner hole counter-clockwise */}
    <path
      fill="currentColor"
      fillRule="evenodd"
      d="M165.29 165.29H517.36V400H400V517.36H282.65V634.72H165.29ZM282.65 282.65V400H400V282.65Z"
    />
    {/* i dot */}
    <path fill="currentColor" d="M517.36 400H634.72V634.72H517.36Z" />
  </svg>
);

/** Official OMP mark (https://omp.sh/favicon.svg). */
const OMP_MARK_PATH = 'M14 16h36v8H40v32h-8V24h-6v22h-8V24h-4z';
/** Brand gradient stops, verbatim from the favicon: pink → violet → cyan. */
const OMP_GRADIENT_STOPS = ['#ed4abf', '#9b4dff', '#5ad8e6'] as const;

interface OmpIconProps {
  size: number;
  colored: boolean;
}

/**
 * The OMP π carries the site's brand gradient rather than a single brand
 * color, so it ships its own colors like the Xiaomi badge does; the mono
 * variant keeps currentColor for contexts that tint icons to the theme.
 * The gradient id is per instance (useId) — duplicate `defs` ids would
 * collide when a list renders several OMP rows.
 */
const OmpIcon = ({ size, colored }: OmpIconProps): ReactElement => {
  // useId emits ":rN:"; colons break url(#…) fragment refs in WebKit.
  const gradientId = `omp-${useId().replace(/:/g, '')}`;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      width={size}
      height={size}
      aria-label="OMP"
      role="img"
      style={{ flex: 'none', display: 'block' }}
    >
      <title>OMP</title>
      {colored && (
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
            {OMP_GRADIENT_STOPS.map((stop, index) => (
              <stop
                key={stop}
                offset={index / (OMP_GRADIENT_STOPS.length - 1)}
                stopColor={stop}
              />
            ))}
          </linearGradient>
        </defs>
      )}
      <path
        fill={colored ? `url(#${gradientId})` : 'currentColor'}
        d={OMP_MARK_PATH}
      />
    </svg>
  );
};

/**
 * ZCode badge — original "Z" letterform drawn for this project (the desktop
 * app ships no monochrome mark). Mono follows currentColor like the Pi/OMP
 * marks; colored inverts to white-on-brand like the Xiaomi wrapper.
 */
const ZCODE_BRAND_COLOR = '#4E6BFF';
const ZCODE_Z_PATH = 'M16 16h32v6L26 42h22v6H16v-6l22-20H16z';
const ZcodeIcon = (size: number, colored: boolean): ReactElement => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 64 64"
    width={size}
    height={size}
    aria-label="ZCode"
    role="img"
    style={{ flex: 'none', display: 'block' }}
  >
    <title>ZCode</title>
    {colored && <rect width={64} height={64} rx={14} fill={ZCODE_BRAND_COLOR} />}
    <path fill={colored ? '#fff' : 'currentColor'} d={ZCODE_Z_PATH} />
  </svg>
);

const DEVIN_BRAND_COLOR = '#0F766E';
// Plain geometric "D" badge (no third-party artwork).
const DEVIN_D_PATH = 'M18 14h13c11.6 0 19 7.4 19 18s-7.4 18-19 18H18V14zm8 8v20h5c6.6 0 11-4 11-10s-4.4-10-11-10h-5z';
const DevinIcon = (size: number, colored: boolean): ReactElement => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    viewBox="0 0 64 64"
    width={size}
    height={size}
    aria-label="Devin"
    role="img"
    style={{ flex: 'none', display: 'block' }}
  >
    <title>Devin</title>
    {colored && <rect width={64} height={64} rx={14} fill={DEVIN_BRAND_COLOR} />}
    <path fill={colored ? '#fff' : 'currentColor'} fillRule="evenodd" d={DEVIN_D_PATH} />
  </svg>
);

/**
 * Icon renderers for each vendor.
 * Returns [coloredVersion, avatarVersion] JSX elements.
 */
const VENDOR_ICON_MAP: Record<
  ModelVendor,
  (size: number, colored: boolean) => ReactElement
> = {
  claude: (size, colored) =>
    colored ? <ClaudeColor size={size} /> : <ClaudeMono size={size} />,
  openai: (size, _colored) =>
    <OpenAIMono size={size} />,
  gemini: (size, colored) =>
    colored ? <GeminiColor size={size} /> : <GeminiMono size={size} />,
  qwen: (size, colored) =>
    colored ? <QwenColor size={size} /> : <QwenMono size={size} />,
  deepseek: (size, colored) =>
    colored ? <DeepSeekColor size={size} /> : <DeepSeekMono size={size} />,
  kimi: (size, colored) =>
    colored ? <KimiColor size={size} /> : <KimiMono size={size} />,
  bailian: (size, colored) =>
    colored ? <BailianColor size={size} /> : <BailianMono size={size} />,
  longcat: (size, colored) =>
    colored ? <LongCatColor size={size} /> : <LongCatMono size={size} />,
  // Avatar variant pulls @lobehub/ui (not a webview dependency); Mono only.
  opencode: (size, _colored) =>
    <OpenCodeMono size={size} />,
  // Official geometric mark from pi.dev; mono via currentColor (no lobehub icon).
  pi: (size, _colored) =>
    PiIcon(size),
  omp: (size, colored) => <OmpIcon size={size} colored={colored} />,
  moonshot: (size, _colored) =>
    <MoonshotMono size={size} />,
  zhipu: (size, colored) =>
    colored ? <ZhipuColor size={size} /> : <ZhipuMono size={size} />,
  minimax: (size, colored) =>
    colored ? <MinimaxColor size={size} /> : <MinimaxMono size={size} />,
  // Original badge above; no lobehub ZCode icon exists. GLM-* model ids
  // resolve to the zhipu brand via the pattern rules, not this entry.
  zcode: (size, colored) =>
    ZcodeIcon(size, colored),
  devin: (size, colored) =>
    DevinIcon(size, colored),
  xiaomi: (size, colored) =>
    XiaomiMiMoIcon(size, colored),
  doubao: (size, colored) =>
    colored ? <DoubaoColor size={size} /> : <DoubaoMono size={size} />,
  spark: (size, colored) =>
    colored ? <SparkColor size={size} /> : <SparkMono size={size} />,
  hunyuan: (size, colored) =>
    colored ? <HunyuanColor size={size} /> : <HunyuanMono size={size} />,
  baichuan: (size, colored) =>
    colored ? <BaichuanColor size={size} /> : <BaichuanMono size={size} />,
  mistral: (size, colored) =>
    colored ? <MistralColor size={size} /> : <MistralMono size={size} />,
  meta: (size, colored) =>
    colored ? <MetaColor size={size} /> : <MetaMono size={size} />,
  cohere: (size, colored) =>
    colored ? <CohereColor size={size} /> : <CohereMono size={size} />,
  grok: (size, _colored) =>
    <GrokMono size={size} />,
  openrouter: (size, _colored) =>
    <OpenRouterMono size={size} />,
  yi: (size, colored) =>
    colored ? <YiColor size={size} /> : <YiMono size={size} />,
};

/**
 * Renders the appropriate vendor icon based on provider and model context.
 *
 * Resolution priority:
 * 1. baseUrl host match (strongest brand signal)
 * 2. modelId pattern match (most specific model-level signal)
 * 3. providerId lookup
 * 4. Claude default
 */
export const ProviderModelIcon = ({
  providerId,
  modelId,
  baseUrl,
  size = 16,
  colored = false,
}: ProviderModelIconProps) => {
  const vendor = resolveIconVendor(providerId, modelId, baseUrl);
  const renderer = VENDOR_ICON_MAP[vendor];
  return renderer(size, colored);
};
