import type { PreviewId } from './catalog';
import type { KubaiIconComponent } from 'kubai-icons-react/line';
import SyncIcon from 'kubai-icons-react/line/icons/sync';
import ClipboardListIcon from 'kubai-icons-react/line/icons/clipboard-list';
import FilesIcon from 'kubai-icons-react/line/icons/files';
import SparklesIcon from 'kubai-icons-react/line/icons/sparkles';
import GitBranchIcon from 'kubai-icons-react/line/icons/git-branch';
import HistoryIcon from 'kubai-icons-react/line/icons/history';
import MessageSquarePlusIcon from 'kubai-icons-react/line/icons/message-square-plus';
import ImageIcon from 'kubai-icons-react/line/icons/image';
import PanelBottomIcon from 'kubai-icons-react/line/icons/panel-bottom';
import BellIcon from 'kubai-icons-react/line/icons/bell';
import FileDiffIcon from 'kubai-icons-react/line/icons/file-diff';
import SquareTerminalIcon from 'kubai-icons-react/line/icons/square-terminal';
import ListTreeIcon from 'kubai-icons-react/line/icons/list-tree';
import MessageSquareIcon from 'kubai-icons-react/line/icons/message-square';
import ImportIcon from 'kubai-icons-react/line/icons/import';
import TrashIcon from 'kubai-icons-react/line/icons/trash';
import SaveIcon from 'kubai-icons-react/line/icons/save';
import BookOpenIcon from 'kubai-icons-react/line/icons/book-open';
import BrainIcon from 'kubai-icons-react/line/icons/brain';
import GitForkIcon from 'kubai-icons-react/line/icons/git-fork';
import CubeIcon from 'kubai-icons-react/line/icons/cube';
import CloudDownloadIcon from 'kubai-icons-react/line/icons/cloud-download';
import EyeIcon from 'kubai-icons-react/line/icons/eye';
import PowerIcon from 'kubai-icons-react/line/icons/power';
import ServerIcon from 'kubai-icons-react/line/icons/server';
import CatIcon from 'kubai-icons-react/line/icons/cat';
import CircleCheckIcon from 'kubai-icons-react/line/icons/circle-check';
import PanelsTopLeftIcon from 'kubai-icons-react/line/icons/panels-top-left';
import KeyboardIcon from 'kubai-icons-react/line/icons/keyboard';
import TimerIcon from 'kubai-icons-react/line/icons/timer';
import TextCursorInputIcon from 'kubai-icons-react/line/icons/text-cursor-input';
import ShieldCheckIcon from 'kubai-icons-react/line/icons/shield-check';
import ZapIcon from 'kubai-icons-react/line/icons/zap';
import TriangleAlertIcon from 'kubai-icons-react/line/icons/triangle-alert';
import MessagesSquareIcon from 'kubai-icons-react/line/icons/messages-square';
import CircleHelpIcon from 'kubai-icons-react/line/icons/circle-help';
import GitCommitIcon from 'kubai-icons-react/line/icons/git-commit';
import FileCodeIcon from 'kubai-icons-react/line/icons/file-code';
import SendIcon from 'kubai-icons-react/line/icons/send';
import ChevronRightIcon from 'kubai-icons-react/line/icons/chevron-right';
import ChevronDownIcon from 'kubai-icons-react/line/icons/chevron-down';
import Volume2Icon from 'kubai-icons-react/line/icons/volume-2';
import VolumeXIcon from 'kubai-icons-react/line/icons/volume-x';
import MessageCircleQuestionIcon from 'kubai-icons-react/line/icons/message-circle-question';
import LaptopIcon from 'kubai-icons-react/line/icons/laptop';
import FileTextIcon from 'kubai-icons-react/line/icons/file-text';
import PawIcon from 'kubai-icons-react/line/icons/paw';
import CheckIcon from 'kubai-icons-react/line/icons/check';
import XIcon from 'kubai-icons-react/line/icons/x';
import RotateCcwIcon from 'kubai-icons-react/line/icons/rotate-ccw';
import CoinIcon from 'kubai-icons-react/line/icons/coin';
import SquarePenIcon from 'kubai-icons-react/line/icons/square-pen';
import PencilLineIcon from 'kubai-icons-react/line/icons/pencil-line';
import CodeIcon from 'kubai-icons-react/line/icons/code';
import ClipboardCheckIcon from 'kubai-icons-react/line/icons/clipboard-check';

export const icons = {
  'sync': SyncIcon,
  'files': FilesIcon,
  'sparkles': SparklesIcon,
  'git-branch': GitBranchIcon,
  'history': HistoryIcon,
  'message-square-plus': MessageSquarePlusIcon,
  'image': ImageIcon,
  'bell': BellIcon,
  'file-diff': FileDiffIcon,
  'square-terminal': SquareTerminalIcon,
  'list-tree': ListTreeIcon,
  'message-square': MessageSquareIcon,
  'trash': TrashIcon,
  'book-open': BookOpenIcon,
  'brain': BrainIcon,
  'git-fork': GitForkIcon,
  'cloud-download': CloudDownloadIcon,
  'power': PowerIcon,
  'server': ServerIcon,
  'cat': CatIcon,
  'circle-check': CircleCheckIcon,
  'panels-top-left': PanelsTopLeftIcon,
  'timer': TimerIcon,
  'text-cursor-input': TextCursorInputIcon,
  'shield-check': ShieldCheckIcon,
  'zap': ZapIcon,
  'triangle-alert': TriangleAlertIcon,
  'messages-square': MessagesSquareIcon,
  'circle-help': CircleHelpIcon,
  'git-commit': GitCommitIcon,
  'file-code': FileCodeIcon,
  'send': SendIcon,
  'chevron-right': ChevronRightIcon,
  'chevron-down': ChevronDownIcon,
  'volume-2': Volume2Icon,
  'volume-x': VolumeXIcon,
  'message-circle-question': MessageCircleQuestionIcon,
  'laptop': LaptopIcon,
  'file-text': FileTextIcon,
  'paw': PawIcon,
  'check': CheckIcon,
  'x': XIcon,
  'rotate-ccw': RotateCcwIcon,
  'coin': CoinIcon,
  'square-pen': SquarePenIcon,
  'pencil-line': PencilLineIcon,
  'code': CodeIcon,
  'clipboard-check': ClipboardCheckIcon,
};

export const titles: Record<PreviewId, KubaiIconComponent> = {
  stream: SyncIcon,
  usage: ClipboardListIcon,
  files: FilesIcon,
  title: SparklesIcon,
  repo: GitBranchIcon,
  restore: HistoryIcon,
  confirm: MessageSquarePlusIcon,
  wall: ImageIcon,
  status: PanelBottomIcon,
  ask: BellIcon,
  done: BellIcon,
  focus: BellIcon,
  askSound: BellIcon,
  doneSound: BellIcon,
  quiet: BellIcon,
  selectionToolbar: TextCursorInputIcon,
  diff: FileDiffIcon,
  tools: SquareTerminalIcon,
  expand: ListTreeIcon,
  batch: FilesIcon,
  commit: SparklesIcon,
  review: MessageSquareIcon,
  draft: ImportIcon,
  orphan: TrashIcon,
  keep: SaveIcon,
  context: BookOpenIcon,
  thinking: BrainIcon,
  ultra: GitForkIcon,
  sandbox: CubeIcon,
  updates: CloudDownloadIcon,
  visible: EyeIcon,
  dsh: PowerIcon,
  mcp: ServerIcon,
  skill: BookOpenIcon,
  hook: ZapIcon,
  pet: CatIcon,
  dot: CircleCheckIcon,
  bubble: MessageSquareIcon,
  background: PanelsTopLeftIcon,
  remove: TrashIcon,
  shortcut: KeyboardIcon,
  reviewKey: KeyboardIcon,
  permission: TimerIcon,
  history: TimerIcon,
  suggest: TextCursorInputIcon,
  idle: TimerIcon,
  scope: ShieldCheckIcon,
  fast: ZapIcon,
  enhance: SparklesIcon,
  plaintext: TriangleAlertIcon,
};
