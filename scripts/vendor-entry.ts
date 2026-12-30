import * as React from 'react';
import * as JsxRuntime from 'react/jsx-runtime';
import * as ReactDOM from 'react-dom';
import * as ReactDOMClient from 'react-dom/client';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  Award,
  BarChart2,
  BarChart3,
  Bell,
  BookOpen,
  Bookmark,
  Box,
  Calendar,
  Camera,
  Check,
  CheckCircle,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  Clock,
  Code,
  Coffee,
  Compass,
  Copy,
  CreditCard,
  Crown,
  DollarSign,
  Download,
  Edit,
  Edit2,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Filter,
  Flag,
  Flame,
  Folder,
  Gamepad2,
  Gift,
  Globe,
  Grid,
  GripVertical,
  Hash,
  Heart,
  HelpCircle,
  Home,
  Image,
  Inbox,
  Info,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  LayoutList,
  Link,
  List,
  ListChecks,
  ListFilter,
  ListTodo,
  Loader2,
  Lock,
  LogOut,
  Mail,
  MapPin,
  Maximize2,
  Menu,
  MessageCircle,
  MessageSquare,
  Minimize2,
  Minus,
  Moon,
  MoreHorizontal,
  MoreVertical,
  Package,
  Palette,
  Pause,
  Pencil,
  Percent,
  Phone,
  PieChart,
  Pin,
  Play,
  Plus,
  PlusCircle,
  Power,
  RefreshCcw,
  RefreshCw,
  Repeat,
  RotateCcw,
  RotateCw,
  Save,
  Search,
  Send,
  Settings,
  Share2,
  Shield,
  ShieldCheck,
  ShoppingBag,
  ShoppingCart,
  Sliders,
  SlidersHorizontal,
  Sparkles,
  Square,
  Star,
  Sun,
  Tag,
  Target,
  Terminal,
  ThumbsUp,
  Timer,
  Trash,
  Trash2,
  TrendingDown,
  TrendingUp,
  Trophy,
  Truck,
  Undo2,
  Unlock,
  Upload,
  User,
  UserPlus,
  Users,
  Volume2,
  VolumeX,
  Wallet,
  Wand2,
  Wifi,
  Wrench,
  X,
  XCircle,
  Zap,
} from 'lucide-react';

type ClassVal = string | number | boolean | null | undefined | Record<string, unknown> | ClassVal[];

function clsx(...args: ClassVal[]): string {
  const out: string[] = [];
  const push = (v: ClassVal): void => {
    if (!v) return;
    if (typeof v === 'string' || typeof v === 'number') {
      out.push(String(v));
    } else if (Array.isArray(v)) {
      for (const item of v) push(item);
    } else if (typeof v === 'object') {
      for (const [k, flag] of Object.entries(v)) {
        if (flag) out.push(k);
      }
    }
  };
  for (const a of args) push(a);
  return out.join(' ');
}

function reportReactUncaughtError(err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err || 'React render error');
  console.error('[Atoms React Error]', err);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new ErrorEvent('error', {
        error: err instanceof Error ? err : new Error(msg),
        message: msg,
      })
    );
  }
}

const wrappedCreateRoot: typeof ReactDOMClient.createRoot = (container, options) => {
  if (typeof window !== 'undefined') {
    (window as unknown as Record<string, unknown>).__ATOMS_REACT_MOUNTED__ = true;
  }
  const mergedOptions: ReactDOMClient.RootOptions = {
    onUncaughtError(error) {
      reportReactUncaughtError(error);
    },
    ...options,
  };
  const root = ReactDOMClient.createRoot(container, mergedOptions);
  const origRender = root.render.bind(root);
  root.render = (children: React.ReactNode) => {
    if (typeof window !== 'undefined') {
      (window as unknown as Record<string, unknown>).__ATOMS_REACT_MOUNTED__ = true;
    }
    return origRender(children);
  };
  return root;
};

const knownIcons: Record<string, unknown> = {
  Activity,
  AlertCircle,
  AlertTriangle,
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  Award,
  BarChart2,
  BarChart3,
  Bell,
  BookOpen,
  Bookmark,
  Box,
  Calendar,
  Camera,
  Check,
  CheckCircle,
  CheckCircle2,
  CheckSquare,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  Clock,
  Code,
  Coffee,
  Compass,
  Copy,
  CreditCard,
  Crown,
  DollarSign,
  Download,
  Edit,
  Edit2,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Filter,
  Flag,
  Flame,
  Folder,
  Gamepad2,
  Gift,
  Globe,
  Grid,
  GripVertical,
  Hash,
  Heart,
  HelpCircle,
  Home,
  Image,
  Inbox,
  Info,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  LayoutList,
  Link,
  List,
  ListChecks,
  ListFilter,
  ListTodo,
  Loader2,
  Lock,
  LogOut,
  Mail,
  MapPin,
  Maximize2,
  Menu,
  MessageCircle,
  MessageSquare,
  Minimize2,
  Minus,
  Moon,
  MoreHorizontal,
  MoreVertical,
  Package,
  Palette,
  Pause,
  Pencil,
  Percent,
  Phone,
  PieChart,
  Pin,
  Play,
  Plus,
  PlusCircle,
  Power,
  RefreshCcw,
  RefreshCw,
  Repeat,
  RotateCcw,
  RotateCw,
  Save,
  Search,
  Send,
  Settings,
  Share2,
  Shield,
  ShieldCheck,
  ShoppingBag,
  ShoppingCart,
  Sliders,
  SlidersHorizontal,
  Sparkles,
  Square,
  Star,
  Sun,
  Tag,
  Target,
  Terminal,
  ThumbsUp,
  Timer,
  Trash,
  Trash2,
  TrendingDown,
  TrendingUp,
  Trophy,
  Truck,
  Undo2,
  Unlock,
  Upload,
  User,
  UserPlus,
  Users,
  Volume2,
  VolumeX,
  Wallet,
  Wand2,
  Wifi,
  Wrench,
  X,
  XCircle,
  Zap,
};

const fallbackIconCache = new Map<string, React.FC<Record<string, unknown>>>();

function getFallbackIcon(name: string): React.FC<Record<string, unknown>> {
  const cached = fallbackIconCache.get(name);
  if (cached) return cached;
  const FallbackIcon: React.FC<Record<string, unknown>> = (props) => {
    const size = Number(props.size ?? 18);
    const strokeWidth = Number(props.strokeWidth ?? 2);
    const color = typeof props.color === 'string' ? props.color : 'currentColor';
    const rest = { ...props };
    delete rest.size;
    delete rest.strokeWidth;
    delete rest.color;
    return React.createElement(
      'svg',
      {
        xmlns: 'http://www.w3.org/2000/svg',
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: color,
        strokeWidth,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'data-lucide-fallback': name,
        ...rest,
      },
      React.createElement('circle', { cx: 12, cy: 12, r: 9 }),
      React.createElement('circle', { cx: 12, cy: 12, r: 2.5 })
    );
  };
  FallbackIcon.displayName = `LucideFallback(${name})`;
  fallbackIconCache.set(name, FallbackIcon);
  return FallbackIcon;
}

const lucideBase: Record<string, unknown> = {
  __esModule: true,
  ...knownIcons,
};
lucideBase.default = lucideBase;

const lucideProxy = new Proxy(lucideBase, {
  get(target, prop) {
    if (typeof prop === 'symbol') return Reflect.get(target, prop);
    if (prop in target) return target[prop];
    if (prop === 'then' || prop.startsWith('__')) return undefined;
    if (/^[A-Z]/.test(prop)) {
      return getFallbackIcon(prop);
    }
    return undefined;
  },
});

const reactModule = Object.assign({}, React, {
  default: React,
  __esModule: true,
});

const jsxRuntimeModule = Object.assign({}, JsxRuntime, {
  jsxDEV: JsxRuntime.jsx,
  default: JsxRuntime,
  __esModule: true,
});

const reactDomClientModule = Object.assign({}, ReactDOMClient, {
  createRoot: wrappedCreateRoot,
  default: Object.assign({}, ReactDOMClient, { createRoot: wrappedCreateRoot }),
  __esModule: true,
});

const reactDomModule = Object.assign({}, ReactDOM, reactDomClientModule, {
  default: Object.assign({}, ReactDOM, reactDomClientModule),
  __esModule: true,
});

const clsxModule = Object.assign(clsx, {
  clsx,
  default: clsx,
  __esModule: true,
});

if (typeof window !== 'undefined') {
  const g = window as unknown as Record<string, unknown>;
  g.React = React;
  g.ReactDOM = reactDomModule;
  g.__ATOMS_VENDOR__ = {
    react: reactModule,
    'react/jsx-runtime': jsxRuntimeModule,
    'react/jsx-dev-runtime': jsxRuntimeModule,
    'react-dom': reactDomModule,
    'react-dom/client': reactDomClientModule,
    'lucide-react': lucideProxy,
    clsx: clsxModule,
    classnames: clsxModule,
  };
}
