import { Component, type ReactNode } from "react";
import { ErrorState } from "./surfaces";

export class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <ErrorState
        error={new Error("This view could not be displayed. Retry to reload Agent Automation.")}
        onRetry={() => window.location.reload()}
      />
    );
  }
}
