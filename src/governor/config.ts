import {
  DEFAULT_GOVERNOR_THRESHOLDS,
  type GovernorConfig,
  type GovernorMode,
} from "./types.ts";

export const DEFAULT_GOVERNOR_CONFIG: GovernorConfig = {
  mode: "active",
  experience: {
    enabled: true,
    maxFacts: 8,
    maxTokens: 160,
    minConfirmations: 2,
    decayGamma: 0.9,
    contradictionLambda: 0.35,
  },
  resourceOptimizer: {
    enabled: true,
    minSessions: 5,
    minPrompts: 10,
    rareUseThreshold: 1,
    protectedServers: ["codemode", "fastsh", "codeops", "capability-wiki"],
  },
  executionGuard: {
    enabled: true,
    thresholds: { ...DEFAULT_GOVERNOR_THRESHOLDS },
    readLoopRepeatThreshold: 4,
    maxNudges: DEFAULT_GOVERNOR_THRESHOLDS.maxNudges,
  },
  contextOptimizer: {
    enabled: true,
    largePayloadTokens: 4000,
    duplicateWindowSize: 20,
  },
  accounting: {
    enabled: true,
  },
  judge: {
    enabled: false,
    maxCostUsdPerSession: 0.05,
    minIntervalCalls: 5,
  },
};

function isEnvFalse(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "0" || normalized === "false";
}

function isEnvTrue(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

function parseModeFromEnv(env: NodeJS.ProcessEnv): GovernorMode {
  if (isEnvFalse(env.CODEMODE_GOVERNOR) || isEnvTrue(env.CODEMODE_DISABLE_GOVERNOR)) {
    return "disabled";
  }
  const rawMode = env.CODEMODE_GOVERNOR_MODE?.trim().toLowerCase();
  if (rawMode === "active" || rawMode === "observe_only" || rawMode === "disabled") {
    return rawMode;
  }
  return DEFAULT_GOVERNOR_CONFIG.mode;
}

export function resolveGovernorConfig(
  overrides?: Partial<GovernorConfig>,
  env: NodeJS.ProcessEnv = process.env,
): GovernorConfig {
  const mode = overrides?.mode ?? parseModeFromEnv(env);

  const experienceEnabled = isEnvFalse(env.CODEMODE_GOVERNOR_EXPERIENCE)
    ? false
    : DEFAULT_GOVERNOR_CONFIG.experience.enabled;
  const optimizerEnabled = isEnvFalse(env.CODEMODE_GOVERNOR_OPTIMIZER)
    ? false
    : DEFAULT_GOVERNOR_CONFIG.resourceOptimizer.enabled;
  const guardEnabled = isEnvFalse(env.CODEMODE_GOVERNOR_GUARD)
    ? false
    : DEFAULT_GOVERNOR_CONFIG.executionGuard.enabled;
  const contextEnabled = isEnvFalse(env.CODEMODE_GOVERNOR_CONTEXT)
    ? false
    : DEFAULT_GOVERNOR_CONFIG.contextOptimizer.enabled;
  const accountingEnabled = isEnvFalse(env.CODEMODE_GOVERNOR_ACCOUNTING)
    ? false
    : DEFAULT_GOVERNOR_CONFIG.accounting.enabled;
  const judgeEnabled = isEnvTrue(env.CODEMODE_GOVERNOR_JUDGE)
    ? true
    : DEFAULT_GOVERNOR_CONFIG.judge.enabled;

  return {
    mode,
    experience: {
      ...DEFAULT_GOVERNOR_CONFIG.experience,
      enabled: experienceEnabled,
      ...overrides?.experience,
    },
    resourceOptimizer: {
      ...DEFAULT_GOVERNOR_CONFIG.resourceOptimizer,
      protectedServers: [...DEFAULT_GOVERNOR_CONFIG.resourceOptimizer.protectedServers],
      enabled: optimizerEnabled,
      ...overrides?.resourceOptimizer,
      ...(overrides?.resourceOptimizer?.protectedServers
        ? { protectedServers: [...overrides.resourceOptimizer.protectedServers] }
        : {}),
    },
    executionGuard: {
      ...DEFAULT_GOVERNOR_CONFIG.executionGuard,
      thresholds: {
        ...DEFAULT_GOVERNOR_CONFIG.executionGuard.thresholds,
        ...overrides?.executionGuard?.thresholds,
      },
      enabled: guardEnabled,
      ...overrides?.executionGuard,
      ...(overrides?.executionGuard?.thresholds
        ? {
            thresholds: {
              ...DEFAULT_GOVERNOR_CONFIG.executionGuard.thresholds,
              ...overrides.executionGuard.thresholds,
            },
          }
        : {}),
    },
    contextOptimizer: {
      ...DEFAULT_GOVERNOR_CONFIG.contextOptimizer,
      enabled: contextEnabled,
      ...overrides?.contextOptimizer,
    },
    accounting: {
      ...DEFAULT_GOVERNOR_CONFIG.accounting,
      enabled: accountingEnabled,
      ...overrides?.accounting,
    },
    judge: {
      ...DEFAULT_GOVERNOR_CONFIG.judge,
      enabled: judgeEnabled,
      ...overrides?.judge,
    },
  };
}
