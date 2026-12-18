import { Component, type ErrorInfo, type ReactNode } from "react";
import { RotateCw } from "lucide-react";

import { Button } from "@design-system/ui";

import { isChunkLoadError, reloadOnceForChunkError } from "../lib/lazy-retry";

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Changing this key (for example `pathname`) resets a caught error when navigating away. */
  resetKey?: string;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      error: error instanceof Error ? error : new Error(String(error ?? "Unknown error")),
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    if (isChunkLoadError(error) && reloadOnceForChunkError()) {
      return;
    }
    console.error("Unhandled UI error:", error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleRetry = () => {
    this.setState({ error: null });
  };

  private handleReload = () => {
    window.location.reload();
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    const chunkError = isChunkLoadError(error);
    return (
      <div
        role="alert"
        data-slot="error-boundary"
        className="mx-auto flex w-full max-w-lg flex-col items-center justify-center px-6 py-16 text-center"
      >
        <div className="w-full rounded-xl border border-dashed p-8">
          <h2 className="text-base font-semibold">
            {chunkError ? "This page needs a reload" : "Something went wrong"}
          </h2>
          <p className="text-muted-foreground mt-2 text-sm leading-relaxed">
            {chunkError
              ? "ADI was updated while this tab was open, so the page bundle is out of date."
              : error.message || "An unexpected error occurred while rendering this view."}
          </p>
          <div className="mt-5 flex flex-wrap justify-center gap-2">
            <Button onClick={this.handleReload}>
              <RotateCw className="size-3.5" aria-hidden="true" />
              Reload page
            </Button>
            {!chunkError && (
              <Button variant="outline" onClick={this.handleRetry}>
                Try again
              </Button>
            )}
          </div>
        </div>
      </div>
    );
  }
}
