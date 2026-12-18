import React, { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "motion/react";
import { X, CheckCircle2, XCircle, AlertTriangle, Info } from "lucide-react";
import {
  useNotificationStore,
  type NotificationType,
  type Notification,
} from "./stores/notification-store";
import { useThemeStore } from "./stores/theme-store";

const ICONS: Record<NotificationType, React.ReactNode> = {
  success: <CheckCircle2 size={20} />,
  error: <XCircle size={20} />,
  warning: <AlertTriangle size={20} />,
  info: <Info size={20} />,
};

const THEME_CONFIG: Record<
  NotificationType,
  {
    light: { bg: string; border: string; icon: string; progress: string };
    dark: { bg: string; border: string; icon: string; progress: string };
  }
> = {
  success: {
    light: {
      bg: "bg-gray-1",
      border: "border-emerald-9",
      icon: "text-emerald-11",
      progress: "bg-emerald-9",
    },
    dark: {
      bg: "bg-gray-2/95",
      border: "border-emerald-8/30",
      icon: "text-emerald-11",
      progress: "bg-emerald-9",
    },
  },
  error: {
    light: {
      bg: "bg-gray-1",
      border: "border-red-9",
      icon: "text-red-11",
      progress: "bg-red-9",
    },
    dark: {
      bg: "bg-gray-2/95",
      border: "border-red-8/30",
      icon: "text-red-11",
      progress: "bg-red-9",
    },
  },
  warning: {
    light: {
      bg: "bg-gray-1",
      border: "border-amber-9",
      icon: "text-amber-11",
      progress: "bg-amber-9",
    },
    dark: {
      bg: "bg-gray-2/95",
      border: "border-amber-8/30",
      icon: "text-amber-11",
      progress: "bg-amber-9",
    },
  },
  info: {
    light: {
      bg: "bg-gray-1",
      border: "border-accent-9",
      icon: "text-accent-11",
      progress: "bg-accent-9",
    },
    dark: {
      bg: "bg-gray-2/95",
      border: "border-accent-8/30",
      icon: "text-accent-11",
      progress: "bg-accent-9",
    },
  },
};

interface ToastItemProps {
  notification: Notification;
  onRemove: (id: string) => void;
}

const ToastItem = React.forwardRef<HTMLDivElement, ToastItemProps>(
  ({ notification, onRemove }, ref) => {
  const [progress, setProgress] = useState(100);
  const isDark = useThemeStore((s) => s.isDark);
  const theme = isDark ? "dark" : "light";
  const config = THEME_CONFIG[notification.type][theme];
  // `0` is a real value — "stay until the code that raised me takes me down",
  // which is what a job in progress needs. `||` turned that into 4000 and drew
  // a bar that emptied while the work was still running.
  const duration = notification.duration ?? 4000;
  // Raising the same toast again restarts its countdown (notification-store).
  const shownAt = notification.shownAt;

  useEffect(() => {
    if (duration <= 0) return;

    const startTime = shownAt ?? Date.now();
    setProgress(100);
    const interval = setInterval(() => {
      const elapsed = Date.now() - startTime;
      const remaining = Math.max(0, 100 - (elapsed / duration) * 100);
      setProgress(remaining);

      if (remaining <= 0) {
        clearInterval(interval);
      }
    }, 50);

    return () => clearInterval(interval);
  }, [duration, shownAt]);

  return (
    <motion.div
      ref={ref}
      layout
      initial={{ opacity: 0, x: 100, scale: 0.9 }}
      animate={{ opacity: 1, x: 0, scale: 1 }}
      exit={{ opacity: 0, x: 100, scale: 0.9 }}
      transition={{
        type: "spring",
        stiffness: 500,
        damping: 30,
        opacity: { duration: 0.2 },
      }}
      className={`
        pointer-events-auto relative overflow-hidden
        w-full
        rounded-xl border shadow-lg
        ${config.bg} ${config.border}
        backdrop-blur-xl
      `}
    >
      <div className="flex items-start gap-3 p-4">
        <motion.div
          initial={{ scale: 0, rotate: -180 }}
          animate={{ scale: 1, rotate: 0 }}
          transition={{
            type: "spring",
            stiffness: 500,
            damping: 25,
            delay: 0.1,
          }}
          className={`flex-shrink-0 mt-0.5 ${config.icon}`}
        >
          {ICONS[notification.type]}
        </motion.div>

        <div className="flex-1 min-w-0 pr-2">
          <motion.p
            initial={{ opacity: 0, y: 5 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.05 }}
            className={`text-2 font-semibold ${isDark ? "text-gray-12" : "text-gray-9"}`}
          >
            {notification.title}
          </motion.p>
          {notification.message && (
            <motion.p
              initial={{ opacity: 0, y: 5 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.1 }}
              className={`text-1 mt-1 leading-relaxed ${isDark ? "text-gray-11" : "text-gray-10"}`}
            >
              {notification.message}
            </motion.p>
          )}
          {notification.action && (
            <motion.button
              initial={{ opacity: 0, y: 5 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.15 }}
              onClick={() => {
                notification.action?.onClick();
                onRemove(notification.id);
              }}
              className={`mt-2 text-1 font-semibold px-2.5 py-1 rounded-lg transition-colors duration-150 ${
                isDark
                  ? "bg-gray-a3 hover:bg-gray-a5 text-gray-12"
                  : "bg-black/5 hover:bg-black/10 text-gray-12"
              }`}
            >
              {notification.action.label}
            </motion.button>
          )}
        </div>

        {notification.dismissible && (
          <motion.button
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 0.2 }}
            whileHover={{ scale: 1.1 }}
            whileTap={{ scale: 0.9 }}
            onClick={() => onRemove(notification.id)}
            className={`
              flex-shrink-0 p-1.5 rounded-lg
              transition-colors duration-150
              ${
                isDark
                  ? "hover:bg-gray-a3 text-gray-11 hover:text-gray-11"
                  : "hover:bg-black/5 text-gray-11 hover:text-gray-10"
              }
            `}
            aria-label="Dismiss notification"
          >
            <X size={16} />
          </motion.button>
        )}
      </div>

      {duration > 0 && (
        <div className="absolute bottom-0 left-0 right-0 h-1 bg-black/5 dark:bg-white/5">
          <motion.div
            initial={{ width: "100%" }}
            animate={{ width: `${progress}%` }}
            transition={{ duration: 0.05, ease: "linear" }}
            className={`h-full ${config.progress}`}
          />
        </div>
      )}
    </motion.div>
  );
});

ToastItem.displayName = "ToastItem";

// ── One container per page ──────────────────────────────────────────────────
// Every branch of the editor renders a ToastContainer. The first one mounted
// draws the toasts; another one draws nothing unless the first goes away, so
// two editors in one page cannot show each toast twice.
let toastOwner: symbol | null = null;
const ownerListeners = new Set<() => void>();

function announceOwner(): void {
  for (const listener of Array.from(ownerListeners)) listener();
}

function subscribeOwner(listener: () => void): () => void {
  ownerListeners.add(listener);
  return () => ownerListeners.delete(listener);
}

function useIsToastOwner(): boolean {
  const [me] = useState(() => Symbol("toast-container"));
  const owner = useSyncExternalStore(
    subscribeOwner,
    () => toastOwner,
    () => null,
  );
  useEffect(() => {
    const claim = () => {
      if (toastOwner !== null) return;
      toastOwner = me;
      announceOwner();
    };
    const unsubscribe = subscribeOwner(claim);
    claim();
    return () => {
      unsubscribe();
      if (toastOwner === me) {
        toastOwner = null;
        announceOwner();
      }
    };
  }, [me]);
  return owner === me;
}

/**
 * The editor's toasts, on document.body above everything the editor draws:
 * its dialogs (z-(--layer-modal)), pickers (z-(--layer-picker)) and the Browser AI panel
 * (z-(--layer-ai-panel)). Only the toasts take clicks; the strip around them lets clicks
 * through.
 *
 * `openreel-editor` carries the editor's colour tokens to the portal, as on
 * every editor overlay (editor-modal-portal.tsx).
 */
export const ToastContainer: React.FC = () => {
  const { notifications, removeNotification } = useNotificationStore();
  const isOwner = useIsToastOwner();
  const [target, setTarget] = useState<HTMLElement | null>(null);

  useEffect(() => {
    setTarget(document.body);
  }, []);

  // An open dialog, menu or popover closes on a press or a focus outside it,
  // and a toast is outside it: closing the export's font warning would close
  // the export. Those events stop here, before the listeners on the document
  // hear them.
  const regionRef = useCallback((region: HTMLDivElement | null) => {
    if (!region) return;
    const stop = (e: Event) => e.stopPropagation();
    const events = ["pointerdown", "mousedown", "touchstart", "focusin"];
    for (const name of events) region.addEventListener(name, stop);
    return () => {
      for (const name of events) region.removeEventListener(name, stop);
    };
  }, []);

  if (!isOwner || !target) return null;

  return createPortal(
    <div
      ref={regionRef}
      className="openreel-editor pointer-events-none fixed right-4 z-(--layer-toast) flex w-[min(420px,calc(100vw-2rem))] flex-col gap-3"
      // Below a banner across the top of the page (the save-conflict banner
      // publishes where it ends): a toast there covered the banner's text.
      style={{ top: "calc(max(1rem, env(safe-area-inset-top)) + var(--editor-top-banner-bottom, 0px))" }}
      role="region"
      aria-label="Notifications"
      // The region is on the page before any toast is, so a screen reader
      // reads each one as it is added. A role on each toast as well would
      // have it read twice.
      aria-live="polite"
      aria-relevant="additions text"
    >
      <AnimatePresence mode="popLayout">
        {notifications.map((notification) => (
          <ToastItem
            key={notification.id}
            notification={notification}
            onRemove={removeNotification}
          />
        ))}
      </AnimatePresence>
    </div>,
    target,
  );
};

export default ToastContainer;
