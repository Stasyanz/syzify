import { create } from "zustand";

export type ToastType = "success" | "error" | "info" | "warning";

export interface Toast {
  id: string;
  type: ToastType;
  message: string;
  duration?: number;
  // Sticky toasts never auto-dismiss; they must be removed/updated explicitly
  // (e.g. live progress indicators).
  sticky?: boolean;
  /** A page of the app to go to from the toast, such as a ride just saved. */
  link?: ToastLink;
}

export interface ToastLink {
  label: string;
  to: string;
}

interface ToastStore {
  toasts: Toast[];
  addToast: (
    type: ToastType,
    message: string,
    duration?: number,
    sticky?: boolean,
    link?: ToastLink
  ) => string;
  updateToast: (id: string, patch: Partial<Omit<Toast, "id">>) => void;
  removeToast: (id: string) => void;
}

export const useToastStore = create<ToastStore>((set) => ({
  toasts: [],

  addToast: (type, message, duration, sticky, link) => {
    const id = crypto.randomUUID();
    set((state) => ({
      toasts: [...state.toasts, { id, type, message, duration, sticky, link }],
    }));
    return id;
  },

  updateToast: (id, patch) =>
    set((state) => ({
      toasts: state.toasts.map((t) => (t.id === id ? { ...t, ...patch } : t)),
    })),

  removeToast: (id) =>
    set((state) => ({
      toasts: state.toasts.filter((t) => t.id !== id),
    })),
}));
