import type { InstallerStatus } from "./types";

export const DEFAULT_INSTALLER_STATUS: InstallerStatus = {
  phase: "starting",
  stepIndex: 0,
  headline: "Preparing Opus Installer",
  detail: "Checking installed launcher and release services…",
  progress: null,
  downloadedBytes: 0,
  totalBytes: null,
  installedVersion: null,
  launcherVersion: null,
  clientStatus: "checking",
  clientLabel: "Checking Client release…",
  canRetry: false,
  canReinstall: false,
  canLaunch: false,
};

export function installerStageIndex(status: InstallerStatus): number {
  return Math.max(0, Math.min(2, status.stepIndex));
}

export function shouldStartInstallerDrag(event: {
  button?: number;
  target?: unknown;
}): boolean {
  if (event.button !== undefined && event.button !== 0) return false;
  let cursor = event.target as { tagName?: string; parentElement?: unknown } | null;
  while (cursor) {
    const tag = typeof cursor.tagName === "string" ? cursor.tagName.toUpperCase() : "";
    if (tag === "BUTTON" || tag === "A" || tag === "INPUT" || tag === "SELECT") {
      return false;
    }
    cursor = (cursor.parentElement as typeof cursor) ?? null;
  }
  return true;
}

export function bindInstallerStatus({
  listenStatus,
  readInitial,
  onStatus,
}: {
  listenStatus: (handler: (status: InstallerStatus) => void) => Promise<() => void>;
  readInitial: () => Promise<InstallerStatus>;
  onStatus: (status: InstallerStatus) => void;
}): () => void {
  let active = true;
  let sawEvent = false;
  let unlisten: (() => void) | null = null;

  listenStatus((next) => {
    if (!active) return;
    sawEvent = true;
    onStatus(next);
  })
    .then((fn) => {
      if (!active) {
        fn();
      } else {
        unlisten = fn;
      }
    })
    .catch(() => {});

  readInitial()
    .then((initial) => {
      if (!active || sawEvent) return;
      onStatus(initial);
    })
    .catch(() => {});

  return () => {
    active = false;
    if (unlisten) unlisten();
  };
}

export function isTerminalReadyPhase(phase: InstallerStatus["phase"]): boolean {
  return phase === "installed" || phase === "up_to_date";
}
