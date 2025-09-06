
import * as fs from 'fs/promises';
import * as path from 'path';
import { TuningParams, ScenarioTuningParams } from './types';

// Essential constants
export const DEFAULT_PLAYER_ID = 'e74283a3-e06b-456e-bb68-cf4b2c322ab1';
export const VALID_SCENARIOS = [1, 2, 3] as const;
export const DEFAULT_TRIALS = 1;
export const API_TIMEOUT_MS = 50000;
export const USER_AGENT = 'BerghainNotBerghain/0.1 (bribes=0)';
export const CONFIG_FILE = 'tuningParams.json';
export const GAME_HISTORY_DIR = 'gameHistory';

/**
 * Default tuning parameters for each scenario
 */
const DEFAULT_TUNING_PARAMS: ScenarioTuningParams = {
  1: {
    initialSelectivity: 3.0,
    finalSelectivity: 0.3,
    initialLearningRate: 0.7,
    maxAttributeWeight: 16.0,
    endgameThreshold: 10,
    neverReject: [],
  },
  2: {
    initialSelectivity: 2.5,
    finalSelectivity: 0.5,
    initialLearningRate: 0.55,
    maxAttributeWeight: 12.5,
    endgameThreshold: 32,
    neverReject: [],
  },
  3: {
    initialSelectivity: 2.5,
    finalSelectivity: 0.5,
    initialLearningRate: 0.77,
    maxAttributeWeight: 12.0,
    endgameThreshold: 33,
    neverReject: [],
  },
};

/**
 * Load tuning parameters for a specific scenario
 * Merges with defaults if config file exists
 */
export async function loadTuningParams(
  scenario: number,
  customConfigFile?: string
): Promise<TuningParams> {
  const configFile = customConfigFile || CONFIG_FILE;
  const configPath = path.resolve(process.cwd(), configFile);

  try {
    const data = await fs.readFile(configPath, 'utf8');
    const fileConfigs = JSON.parse(data);

    if (fileConfigs[scenario]) {
      return { ...DEFAULT_TUNING_PARAMS[scenario], ...fileConfigs[scenario] };
    }
  } catch (error) {
    // File doesn't exist or invalid JSON, use defaults
  }

  return DEFAULT_TUNING_PARAMS[scenario] || DEFAULT_TUNING_PARAMS[1];
}

/**
 * Save tuning parameters for a specific scenario
 */
export async function saveTuningParams(
  scenario: number,
  params: Partial<TuningParams>
): Promise<void> {
  const configPath = path.resolve(process.cwd(), CONFIG_FILE);

  let allConfigs: ScenarioTuningParams = {};

  try {
    const data = await fs.readFile(configPath, 'utf8');
    allConfigs = JSON.parse(data);
  } catch (error) {
    // File doesn't exist, start fresh
  }

  allConfigs[scenario] = { ...allConfigs[scenario], ...params };
  await fs.writeFile(configPath, JSON.stringify(allConfigs, null, 2), 'utf8');
}

/**
 * Get default tuning parameters for a scenario
 */
export function getDefaultTuningParams(scenario: number): TuningParams {
  return DEFAULT_TUNING_PARAMS[scenario] || DEFAULT_TUNING_PARAMS[1];
}
