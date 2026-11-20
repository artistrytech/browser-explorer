import { create } from 'zustand';
import { ApiError, api } from '../api/client';

export interface Toast {
  id: number;
  kind: 'info' | 'error' | 'success';
  message: string;
  /** エラーに対応するサーバ側のリクエスト ID (アプリログで検索できる) */
  requestId?: string | null;
  /** トースト内のボタン (「元に戻す」など)。押すとトーストを閉じてから run を呼ぶ */
  action?: ToastAction;
}

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface ToastOptions {
  action?: ToastAction;
  /** 表示時間 (ミリ秒)。省略時はエラー 6 秒・それ以外 3 秒 */
  duration?: number;
}

let nextId = 1;

interface ToastStore {
  toasts: Toast[];
  /** 表示したトーストの id を返す */
  show: (kind: Toast['kind'], message: string, requestId?: string | null, opts?: ToastOptions) => number;
  dismiss: (id: number) => void;
}

export const useToast = create<ToastStore>((set) => ({
  toasts: [],
  show: (kind, message, requestId, opts) => {
    const id = nextId++;
    set((s) => ({ toasts: [...s.toasts, { id, kind, message, requestId, action: opts?.action }] }));
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, opts?.duration ?? (kind === 'error' ? 6000 : 3000));
    return id;
  },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));

/**
 * エラーをトースト表示する。
 * - API エラーはサーバ側で記録済みなのでリクエスト ID を添えて表示 (クリックでアプリログへ)
 * - それ以外 (UI 側の例外や、サーバに届かなかったエラー) はサーバのログへ送って後から追えるようにする
 */
export function toastError(e: unknown): void {
  const message = e instanceof Error ? e.message : String(e);
  const requestId = e instanceof ApiError ? e.requestId : null;
  useToast.getState().show('error', message, requestId);
  if (requestId) return;
  if (e instanceof ApiError && (e.code === 'network' || e.code === 'unreachable')) return;
  void api.logClient('error', message, 'toast', {
    ...(e instanceof Error ? { name: e.name, stack: e.stack } : {}),
    ...(e instanceof ApiError ? { status: e.status, code: e.code } : {}),
    url: location.href,
  });
}
