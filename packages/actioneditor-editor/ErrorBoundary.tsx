import { useTranslations } from "use-intl";
import React from "react";
import { isStaleDeployError } from "@/lib/util/stale-deploy-reload";

interface ErrorBoundaryProps {
  children: React.ReactNode;
  fallback?: React.ReactNode;
  onError?: (error: Error, errorInfo: React.ErrorInfo) => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    console.error("[ErrorBoundary] Component error:", error, errorInfo);
    this.props.onError?.(error, errorInfo);
  }

  handleRetry = (): void => {
    this.setState({ hasError: false, error: null });
  };

  render(): React.ReactNode {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback;
      }

      return (
        <div className="flex flex-col items-center justify-center p-8 text-center bg-background-secondary/50 rounded-lg m-2">
          <div className="text-red-11 text-2 font-medium mb-2">
            Something went wrong
          </div>
          <div className="text-text-muted text-1 mb-4 max-w-xs">
            {this.state.error?.message || "An unexpected error occurred"}
          </div>
          <button
            onClick={this.handleRetry}
            className="px-4 py-2 bg-primary/20 hover:bg-primary/30 text-primary text-1 rounded transition-colors"
          >
            Retry
          </button>
        </div>
      );
    }

    return this.props.children;
  }
}

interface PanelErrorBoundaryProps {
  name: string;
  children: React.ReactNode;
}

/**
 * A panel loads its code on demand. When the site is published while the page is
 * open, that code can be gone (or not served yet), and only a reload fetches the
 * new version: say so, with a Reload button. The reload is the person's choice,
 * never automatic, so nothing unsaved is dropped and their unlocked keys stay
 * unlocked until they choose.
 */
const PanelLoadFailed: React.FC<{ name: string; error: Error | null }> = ({ name, error }) => {
  const t = useTranslations("editorMisc.panelBoundary");
  return (
    <div role="alert" className="flex-1 flex flex-col items-center justify-center gap-3 p-4 text-center">
      <div className="text-text-muted text-1 max-w-xs">
        {isStaleDeployError(error) ? t("updated", { name }) : t("failed", { name })}
      </div>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="px-4 py-2 bg-primary/20 hover:bg-primary/30 text-primary text-1 rounded transition-colors"
      >
        {t("reload")}
      </button>
    </div>
  );
};

export class PanelErrorBoundary extends React.Component<PanelErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: React.ErrorInfo): void {
    console.error(`[PanelErrorBoundary] ${this.props.name}:`, error, errorInfo);
  }

  render(): React.ReactNode {
    if (this.state.hasError) return <PanelLoadFailed name={this.props.name} error={this.state.error} />;
    return this.props.children;
  }
}
