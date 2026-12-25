"use client";
import { Component, type ReactNode } from "react";

/**
 * An in-place error boundary. A render error in a wrapped area is caught here and shown as a recoverable card, instead
 * of taking down the whole page to a blank panel. `resetKeys` lets the boundary recover on its own when the inputs
 * change (e.g. the user switches session or edits the form), so a one-off bad render does not stay stuck.
 */
export class ErrorBoundary extends Component<{ children: ReactNode; label?: string; resetKeys?: unknown[] }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error) { console.error("[ui] section crashed:", error); }
  componentDidUpdate(prev: { resetKeys?: unknown[] }) {
    if (this.state.error && prev.resetKeys && this.props.resetKeys && prev.resetKeys.join("\u0001") !== this.props.resetKeys.join("\u0001"))
      this.setState({ error: null });
  }
  render() {
    if (this.state.error) {
      return (
        <div role="alert" className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-[13px] text-amber-950">
          <div className="font-semibold">{this.props.label ?? "This section"} hit an error</div>
          <p className="mt-1 text-amber-900/90">{this.state.error.message || "Something went wrong rendering this part."} The rest of the page still works.</p>
          <div className="mt-2 flex gap-2">
            <button type="button" className="rounded-md bg-white px-2.5 py-1 text-[12px] font-medium ring-1 ring-amber-300 hover:bg-amber-100" onClick={() => this.setState({ error: null })}>Try again</button>
            <button type="button" className="rounded-md bg-white px-2.5 py-1 text-[12px] font-medium ring-1 ring-amber-300 hover:bg-amber-100" onClick={() => location.reload()}>Reload</button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
