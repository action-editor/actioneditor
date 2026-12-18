import { create } from "zustand";

export type NotificationType = "success" | "error" | "warning" | "info";

export interface Notification {
  id: string;
  type: NotificationType;
  title: string;
  message?: string;
  duration?: number;
  dismissible?: boolean;
  /**
   * Offer the one thing the toast is telling the user they can do. Extend-trim
   * uses it: the drag stopped at the end of a prepared upscale, and the fix is
   * to cut a wider window from the long parent.
   */
  action?: { label: string; onClick: () => void };
  /**
   * Toasts with the same key are one toast: raising it again while it is up
   * replaces its text and restarts its countdown instead of stacking another.
   * For a message something raises over and over (a drag, a poll, a monitor).
   * Without a key, a toast identical to one already up — type, title and
   * message — is refreshed the same way.
   */
  key?: string;
  /**
   * With a key: once the toast has gone, raising it again within this many
   * milliseconds of the last time shows nothing. For a monitor that re-raises
   * the same warning every few seconds while a condition flaps.
   */
  cooldown?: number;
  /** When it was raised or last refreshed; its countdown runs from here. */
  shownAt?: number;
}

/** Extra options for the {@link toast} helpers. */
export interface ToastOptions {
  /** See {@link Notification.key}. */
  key?: string;
  /** See {@link Notification.cooldown}. */
  cooldown?: number;
}

/**
 * At most this many toasts are up at once, so a drop of twenty files does not
 * fill the screen. Past it the oldest confirmation that times out gives way,
 * then the oldest warning or error; one that stays until its work is done
 * (duration 0) does not.
 */
export const MAX_VISIBLE_NOTIFICATIONS = 5;

interface NotificationState {
  notifications: Notification[];
  addNotification: (notification: Omit<Notification, "id">) => string;
  removeNotification: (id: string) => void;
  clearAll: () => void;
}

let notificationId = 0;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** Per key: when it was last raised, and under which id. */
const lastRaised = new Map<string, { at: number; id: string }>();

function clearTimer(id: string): void {
  const timer = timers.get(id);
  if (timer !== undefined) clearTimeout(timer);
  timers.delete(id);
}

function isSameToast(
  up: Notification,
  raised: Omit<Notification, "id">,
): boolean {
  if (up.key || raised.key) return up.key === raised.key;
  return (
    up.type === raised.type &&
    up.title === raised.title &&
    (up.message ?? "") === (raised.message ?? "")
  );
}

export const useNotificationStore = create<NotificationState>((set, get) => ({
  notifications: [],

  addNotification: (notification) => {
    const already = get().notifications.find((n) =>
      isSameToast(n, notification),
    );
    const now = Date.now();
    const { key, cooldown } = notification;
    const last = key ? lastRaised.get(key) : undefined;
    if (!already && last && cooldown && now - last.at < cooldown) {
      return last.id;
    }
    const id = already?.id ?? `notification-${++notificationId}`;
    if (key && cooldown) lastRaised.set(key, { at: now, id });
    const raised: Notification = {
      duration: 4000,
      dismissible: true,
      ...notification,
      id,
      shownAt: now,
    };

    set((state) => {
      let notifications = already
        ? state.notifications.map((n) => (n.id === id ? raised : n))
        : [...state.notifications, raised];
      while (notifications.length > MAX_VISIBLE_NOTIFICATIONS) {
        const timed = notifications.filter(
          (n) => n.id !== id && (n.duration ?? 4000) > 0,
        );
        const oldest =
          timed.find((n) => n.type === "success" || n.type === "info") ??
          timed[0];
        if (!oldest) break;
        clearTimer(oldest.id);
        notifications = notifications.filter((n) => n !== oldest);
      }
      return { notifications };
    });

    clearTimer(id);
    if (raised.duration && raised.duration > 0) {
      timers.set(
        id,
        setTimeout(() => {
          timers.delete(id);
          get().removeNotification(id);
        }, raised.duration),
      );
    }

    return id;
  },

  removeNotification: (id) => {
    clearTimer(id);
    set((state) => ({
      notifications: state.notifications.filter((n) => n.id !== id),
    }));
  },

  clearAll: () => {
    for (const id of Array.from(timers.keys())) clearTimer(id);
    set({ notifications: [] });
  },
}));

export const toast = {
  success: (title: string, message?: string, options?: ToastOptions) =>
    useNotificationStore
      .getState()
      .addNotification({ type: "success", title, message, ...options }),
  error: (title: string, message?: string, options?: ToastOptions) =>
    useNotificationStore.getState().addNotification({
      type: "error",
      title,
      message,
      duration: 6000,
      ...options,
    }),
  warning: (
    title: string,
    message?: string,
    action?: Notification["action"],
    options?: ToastOptions,
  ) =>
    useNotificationStore
      .getState()
      .addNotification({
        type: "warning",
        title,
        message,
        action,
        // An offer the user has to read and decide on shouldn't time out at
        // the same speed as an "added to track" confirmation.
        ...(action ? { duration: 12000 } : {}),
        ...options,
      }),
  info: (title: string, message?: string, options?: ToastOptions) =>
    useNotificationStore
      .getState()
      .addNotification({ type: "info", title, message, ...options }),
};
