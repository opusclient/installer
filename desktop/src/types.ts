export type InstallerPhase =
  | "starting"
  | "checking"
  | "downloading"
  | "installing"
  | "installed"
  | "up_to_date"
  | "unconfigured"
  | "error";

export interface InstallerStatus {
  phase: InstallerPhase;
  stepIndex: number;
  headline: string;
  detail: string;
  progress: number | null;
  downloadedBytes: number;
  totalBytes: number | null;
  installedVersion: string | null;
  launcherVersion: string | null;
  clientStatus: string;
  clientLabel: string;
  canRetry: boolean;
  canReinstall: boolean;
  canLaunch: boolean;
}
