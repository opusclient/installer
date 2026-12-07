import { useEffect, useRef, useState } from "preact/hooks";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createDitheredWaves } from "./ditheredWaves";
import {
  bindInstallerStatus,
  DEFAULT_INSTALLER_STATUS,
  installerStageIndex,
  isTerminalReadyPhase,
  shouldStartInstallerDrag,
} from "./installerState";
import type { InstallerStatus } from "./types";

import "./styles/tokens.css";
import "./styles/installer.css";

interface SurfaceProps {
  status: InstallerStatus;
  onRetry?: () => void;
  onReinstall?: () => void;
  onLaunch?: () => void;
  onClose?: () => void;
  onDrag?: () => void;
}

export function InstallerSurface({
  status,
  onRetry,
  onReinstall,
  onLaunch,
  onClose,
  onDrag,
}: SurfaceProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof WebGLRenderingContext === "undefined") return;
    const renderer = createDitheredWaves(canvas);
    return () => renderer?.dispose();
  }, []);

  const stage = installerStageIndex(status);
  const isError = status.phase === "error" || status.phase === "unconfigured";
  const done = isTerminalReadyPhase(status.phase);
  const indeterminate = !isError && !done && status.progress === null;
  const pct = done ? 100 : (status.progress ?? 0);

  const stepClass = (idx: number) => {
    if (isError && stage === idx) return "is-error";
    if (done || stage > idx) return "is-done";
    if (stage === idx) return "is-active";
    return "";
  };

  return (
    <main
      className="installer-shell"
      data-phase={status.phase}
      onMouseDown={(event) => {
        if (!onDrag || !shouldStartInstallerDrag(event)) return;
        event.preventDefault();
        onDrag();
      }}
    >
      <div className="waves-backdrop" aria-hidden="true">
        <canvas ref={canvasRef} className="waves-canvas" />
      </div>
      <div className="installer-vignette" aria-hidden="true" />

      <header className="installer-header">
        <span className="installer-tag">Opus Installer · R2</span>
        <button
          type="button"
          className="installer-close"
          aria-label="Close Opus Installer"
          onClick={onClose}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </header>

      <section className="installer-hero">
        <div className="installer-mark-halo">
          <img
            className="installer-mark"
            src="/brand/opus-woven-o-c3.svg"
            alt=""
            draggable={false}
          />
        </div>
        <h1 className="installer-brand">Opus Client</h1>
        <div className="installer-client-pill" role="status">
          <span className={`client-dot is-${status.clientStatus}`} aria-hidden="true" />
          <span>{status.clientLabel}</span>
        </div>
      </section>

      <section className="installer-body" aria-live="polite">
        <div className="installer-steps" aria-hidden="true">
          <span className={`installer-step ${stepClass(0)}`}>
            <span className="installer-step-dot" />
            <span>Check</span>
          </span>
          <span className="installer-step-sep">/</span>
          <span className={`installer-step ${stepClass(1)}`}>
            <span className="installer-step-dot" />
            <span>Download</span>
          </span>
          <span className="installer-step-sep">/</span>
          <span className={`installer-step ${stepClass(2)}`}>
            <span className="installer-step-dot" />
            <span>Install</span>
          </span>
        </div>

        <div className="installer-headline-row">
          <p className="installer-headline">{status.headline}</p>
          {status.progress !== null && !isError && (
            <span className="installer-percent">{pct}%</span>
          )}
        </div>

        <div
          className={`installer-track${indeterminate ? " is-indeterminate" : ""}${isError ? " is-error" : ""}`}
        >
          <div
            className="installer-fill"
            style={indeterminate ? undefined : { width: `${isError ? 100 : pct}%` }}
          />
        </div>

        <p className="installer-detail">{status.detail}</p>

        {(status.canRetry || status.canReinstall || status.canLaunch) && (
          <div className="installer-actions">
            {status.canRetry && (
              <button type="button" className="installer-btn is-primary" onClick={onRetry}>
                Retry
              </button>
            )}
            {status.canReinstall && (
              <button type="button" className="installer-btn" onClick={onReinstall}>
                Reinstall
              </button>
            )}
            {status.canLaunch && (
              <button type="button" className="installer-btn is-primary" onClick={onLaunch}>
                Open Opus Client
              </button>
            )}
          </div>
        )}
      </section>

      <footer className="installer-footer">
        <span>
          {status.launcherVersion
            ? `Launcher v${status.launcherVersion}`
            : status.installedVersion
              ? `Installed v${status.installedVersion}`
              : "Slim Launcher"}
        </span>
        <span>Ed25519 Verified</span>
      </footer>
    </main>
  );
}

export function App() {
  const [status, setStatus] = useState<InstallerStatus>(DEFAULT_INSTALLER_STATUS);
  const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

  useEffect(() => {
    if (!isTauri) return;
    return bindInstallerStatus({
      listenStatus: (handler) => listen<InstallerStatus>("installer-status", (e) => handler(e.payload)),
      readInitial: () => invoke<InstallerStatus>("installer_status"),
      onStatus: setStatus,
    });
  }, [isTauri]);

  return (
    <InstallerSurface
      status={status}
      onRetry={() => {
        if (isTauri) void invoke("start_install", { forceReinstall: false });
      }}
      onReinstall={() => {
        if (isTauri) void invoke("start_install", { forceReinstall: true });
      }}
      onLaunch={() => {
        if (isTauri) void invoke("launch_installed_launcher");
      }}
      onClose={() => {
        if (isTauri) void getCurrentWindow().close();
      }}
      onDrag={() => {
        if (isTauri) void getCurrentWindow().startDragging();
      }}
    />
  );
}
