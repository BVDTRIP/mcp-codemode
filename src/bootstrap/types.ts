export type SetupMode = "local" | "cloud" | "hybrid";

export type StepStatus = "pending" | "completed" | "failed" | "skipped";

export interface SetupStepRecord {
  id: string;
  status: StepStatus;
  startedAt?: string;
  completedAt?: string;
  message?: string;
  error?: string;
}

export interface SetupState {
  schemaVersion: "1.0.0";
  mode: SetupMode;
  repoRoot: string;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  managedFiles: string[];
  steps: Record<string, SetupStepRecord>;
  cloudflare?: {
    accountId?: string;
    workerName?: string;
    workerUrl?: string;
    bridgeUrl?: string;
    wranglerConfigPath?: string;
    lastDeployedAt?: string;
  };
  capwiki?: {
    mode: "native" | "external";
    backend?: "python-10-tools" | "native-4-tools";
    venvPython?: string;
    vaultRoot?: string;
    pythonVersion?: string;
    skillDirs: string[];
    indexedSkills: number;
  };
}

export interface CapWikiBootstrapStatus {
  ok: boolean;
  mode: "python_venv" | "native_fallback" | "dry_run";
  backend: "python-10-tools" | "native-4-tools";
  pythonAvailable: boolean;
  pythonCommand?: string;
  pythonVersion?: string;
  hasUv: boolean;
  installer?: "uv" | "venv" | "reused" | "none";
  venvDir: string;
  venvPython: string;
  vaultRoot: string;
  skillsDir: string;
  vendorDir: string;
  reused?: boolean;
  dryRun?: boolean;
  smokeCheckPassed: boolean;
  message: string;
  error?: string;
}

export interface PreflightCheck {
  id: string;
  label: string;
  ok: boolean;
  severity: "required" | "optional" | "info";
  version?: string;
  path?: string;
  message: string;
  remediation?: string;
}

export interface ExistingInstallDetection {
  detected: boolean;
  hasNodeModules: boolean;
  hasWorkerBundle: boolean;
  hasLocalEnv: boolean;
  hasLocalServersConfig: boolean;
  hasRegistryDb: boolean;
  hasLegacyServersJson: boolean;
  hasWranglerLocal: boolean;
  compatible: boolean;
  notes: string[];
}

export interface PreflightReport {
  ok: boolean;
  mode: SetupMode;
  platform: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  checks: PreflightCheck[];
  existingInstall: ExistingInstallDetection;
}

export interface ConfigValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  envPath: string;
  serversConfigPath: string;
  policiesConfigPath: string;
  activeProfile: string;
}

export interface McpIntegrationSpec {
  id: string;
  name: string;
  tier: "core" | "optional";
  transport: "native" | "stdio" | "streamable-http";
  required: boolean;
  auth: string;
  platforms: string[];
  description: string;
  config?: Record<string, unknown>;
  install: {
    strategy: "builtin" | "remote-http" | "npx-on-demand";
  };
}

export interface McpIntegrationStatus {
  id: string;
  name: string;
  tier: "core" | "optional";
  enabled: boolean;
  available: boolean;
  authReady: boolean;
  reason: string;
}

export interface CloudflareResourceStatus {
  resource: string;
  classification: "obligatory_local" | "optional_cloud" | "optional_hybrid" | "not_used";
  status: "ready" | "configured" | "not_configured" | "not_applicable" | "error";
  detail: string;
}

export interface DoctorCheckResult {
  id: string;
  category: "runtime" | "config" | "build" | "sandbox" | "registry" | "mcp" | "cloudflare";
  ok: boolean;
  severity: "critical" | "warning" | "info";
  message: string;
  durationMs: number;
  remediation?: string;
}

export interface DoctorReport {
  ok: boolean;
  timestamp: string;
  repoRoot: string;
  mode: SetupMode;
  summary: {
    passed: number;
    failed: number;
    warnings: number;
  };
  checks: DoctorCheckResult[];
}
