/**
 * BerghainSolver Hyperparameter Tuner
 *
 * HIGH-LEVEL OVERVIEW:
 * 1. Loads historical game data from gameHistory/ directory (for reference)
 * 2. Generates all parameter combinations within specified bounds
 * 3. Tests each combination by running the solver offline with synthetic data (no API calls)
 * 4. Finds the combination with lowest rejections and highest win rate
 * 5. Saves optimal parameters to optimal_config.json
 *
 * USAGE:
 *   npx tsc tuner.ts --target es2020 --module commonjs
 *   node tuner.js --scenario 1 --gridSize 5 --evalsPerCandidate 5
 *
 * PARAMETER RANGES:
 *   - initialSelectivity: 1.251-1.500 (safety buffer multiplier at game start)
 *   - finalSelectivity: 0.251-0.500 (safety buffer multiplier at game end)
 *   - initialLearningRate: 0.3-1.0 (how fast attribute weights adapt during game)
 *   - maxAttributeWeight: 14-17 (maximum weight/importance for any attribute)
 *   - endgameThreshold: 20-33 (remaining people when to switch to endgame mode)
 * 
 * NOTE: These are the parameter ranges for optimization
 */

import * as fs from 'fs';
import * as path from 'path';
import { BerghainSolver } from './solver';
import { TuningParams, PersonAttributes, GameResponse } from './types';
import { BerghainAPIClient } from './api';

type Vector = number[];

// ============================================================================
// PARAMETER SPACE DEFINITION
// ============================================================================

const PARAM_BOUNDS: { [k: string]: [number, number] } = {
  initialSelectivity: [1.251, 1.500],
  finalSelectivity: [0.251, 0.500],
  initialLearningRate: [0.3, 1.0],
  maxAttributeWeight: [14, 17],
  endgameThreshold: [20, 33],
};

const PARAM_KEYS = Object.keys(PARAM_BOUNDS);

// ============================================================================
// MOCK API CLIENT FOR OFFLINE SIMULATION
// ============================================================================

/**
 * Mock API client that replays historical data instead of making real API calls
 * This allows us to test the solver offline using past game results
 */
class MockBerghainAPIClient extends BerghainAPIClient {
  private currentScenario: string;
  private personIndex = 0;
  private personQueue: PersonAttributes[] = [];
  private gameId = 'simulated-game-123';
  private admittedCount = 0;
  private rejectedCount = 0;
  private maxCapacity = 1000;

  constructor(scenarioName: string, maxQueue: number = 10000) {
    super('mock://berghain');
    this.currentScenario = scenarioName;
    this.maxCapacity = 1000;
    this.buildPersonQueue(maxQueue);
  }

  /**
   * Build a synthetic person queue based on historical data
   * Creates realistic attribute combinations that match past games
   */
  private buildPersonQueue(maxQueue: number): void {
    // Load attribute statistics from lastAttributes.json
    const attributesFile = path.join(process.cwd(), 'gameHistory', 'lastAttributes.json');

    if (fs.existsSync(attributesFile)) {
      const attributesData = JSON.parse(fs.readFileSync(attributesFile, 'utf8'));
      const scenarioData = attributesData[this.currentScenario];

      if (scenarioData?.attributeStatistics) {
        this.generateSyntheticQueue(scenarioData, maxQueue);
        return;
      }
    }

    // Fallback: generate random combinations
    this.generateRandomQueue(maxQueue);
  }

  /**
   * Generate synthetic person queue based on historical attribute frequencies
   */
  private generateSyntheticQueue(historyData: any, maxQueue: number): void {
    const frequencies = historyData.attributeStatistics?.relativeFrequencies || {};
    const attributes = Object.keys(frequencies);

    for (let i = 0; i < maxQueue; i++) {
      const person: PersonAttributes = {};

      for (const attr of attributes) {
        const freq = frequencies[attr] || 0.5;
        (person as any)[attr] = Math.random() < freq;
      }

      this.personQueue.push(person);
    }
  }

  /**
   * Fallback: generate random attribute combinations
   */
  private generateRandomQueue(maxQueue: number): void {
    const commonAttributes = ['young', 'well_dressed', 'creative', 'techno_lover', 'berlin_local'];

    for (let i = 0; i < maxQueue; i++) {
      const person: PersonAttributes = {};

      for (const attr of commonAttributes) {
        (person as any)[attr] = Math.random() < 0.5;
      }

      this.personQueue.push(person);
    }
  }

  async getFirstPerson(gameId: string): Promise<GameResponse> {
    this.admittedCount = 0;
    this.rejectedCount = 0;
    this.personIndex = 0;

    return {
      status: 'running',
      admittedCount: 0,
      rejectedCount: 0,
      nextPerson: {
        personIndex: 0,
        attributes: this.personQueue[0],
      },
    };
  }

  async makeDecision(gameId: string, personIndex: number, accept: boolean): Promise<GameResponse> {
    if (accept) {
      this.admittedCount++;
    } else {
      this.rejectedCount++;
    }

    this.personIndex = personIndex + 1;
    const shouldContinue =
      this.admittedCount < this.maxCapacity && this.personIndex < this.personQueue.length;

    return {
      status: shouldContinue ? 'running' : 'completed',
      admittedCount: this.admittedCount,
      rejectedCount: this.rejectedCount,
      nextPerson: shouldContinue
        ? {
            personIndex: this.personIndex,
            attributes: this.personQueue[this.personIndex],
          }
        : undefined,
    };
  }

  isGameWon(): boolean {
    return this.admittedCount >= this.maxCapacity;
  }
}

// ============================================================================
// PARAMETER CONVERSION UTILITIES
// ============================================================================

/**
 * Convert parameter vector to TuningParams object
 */
function vecToParams(v: Vector): TuningParams {
  const obj: any = {};
  for (let i = 0; i < PARAM_KEYS.length; i++) {
    const k = PARAM_KEYS[i];
    obj[k] = v[i];
  }
  obj.neverReject = [];
  return obj as TuningParams;
}

// ============================================================================
// HISTORY LOADING
// ============================================================================

/**
 * Load attribute statistics for synthetic data generation
 */
function loadAttributeStatistics(scenarioName: string): any {
  const attributesFile = path.join(process.cwd(), 'gameHistory', 'lastAttributes.json');

  if (!fs.existsSync(attributesFile)) {
    console.warn(`No attribute statistics found for scenario ${scenarioName}: ${attributesFile}`);
    return null;
  }

  try {
    const data = JSON.parse(fs.readFileSync(attributesFile, 'utf8'));
    return data[scenarioName]?.attributeStatistics || null;
  } catch (error) {
    console.error(`Failed to load attribute statistics: ${error}`);
    return null;
  }
}

// ============================================================================
// OFFLINE EVALUATION
// ============================================================================

/**
 * Test a parameter combination by running the solver offline
 * Returns performance metrics (rejections, win rate, feasibility)
 */
async function evaluateCandidateOnHistory(
  scenarioName: string,
  vec: Vector,
  attributeStats: any,
  trialsPerHistory: number,
  maxQueue: number = 10000
): Promise<{
  meanRejections: number;
  winRate: number;
  feasible: boolean;
  neverRejectCandidates: string[];
}> {
  const params = vecToParams(vec);
  const tempFile = path.join(
    process.cwd(),
    `temp_tuning_${process.pid}_${Math.random().toString(36).substr(2, 9)}.json`
  );

  let totalRejections = 0;
  let totalRuns = 0;
  let totalWins = 0;

  for (let t = 0; t < trialsPerHistory; t++) {
    try {
      // Create mock API client for offline simulation
      const mockApi = new MockBerghainAPIClient(scenarioName, maxQueue);

      fs.writeFileSync(tempFile, JSON.stringify(params, null, 2));

      const solver = new BerghainSolver(parseInt(scenarioName), mockApi, tempFile);

      const originalConsoleLog = console.log;
      const originalConsoleError = console.error;
      console.log = () => {};
      console.error = () => {};

      let result;
      try {
        await solver.initialize(parseInt(scenarioName));
        result = await solver.playGame(parseInt(scenarioName), 'tuner-sim', false);
      } finally {
        console.log = originalConsoleLog;
        console.error = originalConsoleError;
      }

      // Track results
      const wasWon = mockApi.isGameWon();
      if (wasWon) {
        totalWins++;
      }

      totalRejections += result.rejections;
      totalRuns++;
    } catch (error) {
      console.error(`Trial ${t} failed:`, error);
      totalRejections += 10000;
      totalRuns++;
    }
  }

  try {
    fs.unlinkSync(tempFile);
  } catch (e) {
    // ignore cleanup errors
  }

  const mean = totalRejections / Math.max(1, totalRuns);
  const winRate = totalWins / Math.max(1, totalRuns);

  return {
    meanRejections: mean,
    winRate: winRate,
    feasible: winRate > 0.8, // Must win at least 80% of games
    neverRejectCandidates: [],
  };
}

// ============================================================================
// PARALLEL EVALUATION
// ============================================================================

/**
 * Evaluate multiple parameter combinations in parallel using worker threads
 */
async function evaluateCombinationsInParallel(
  scenarioName: string,
  combinations: Vector[],
  attributeStats: any,
  options: { evalsPerCandidate: number; maxQueue: number; threads: number }
): Promise<
  { meanRejections: number; winRate: number; feasible: boolean; neverRejectCandidates: string[] }[]
> {
  const results: {
    meanRejections: number;
    winRate: number;
    feasible: boolean;
    neverRejectCandidates: string[];
  }[] = [];
  const threads = Math.min(options.threads, combinations.length);

  for (let i = 0; i < combinations.length; i += threads) {
    const batch = combinations.slice(i, i + threads);
    const promises = batch.map(combo =>
      evaluateCandidateOnHistory(
        scenarioName,
        combo,
        attributeStats,
        options.evalsPerCandidate,
        options.maxQueue
      )
    );

    const batchResults = await Promise.all(promises);
    results.push(...batchResults);
  }

  return results;
}

// ============================================================================
// GRID SEARCH IMPLEMENTATION
// ============================================================================

/**
 * Generate all parameter combinations for grid search
 */
function generateCombinations(current: Vector, paramIndex: number): Vector[] {
  if (paramIndex >= PARAM_KEYS.length) {
    return [current.slice()];
  }

  const [min, max] = PARAM_BOUNDS[PARAM_KEYS[paramIndex]];
  const combinations: Vector[] = [];

  // Generate 5 values between min and max
  for (let i = 0; i < 5; i++) {
    let value = min + (max - min) * (i / 4);
    
    // Round to 3 decimal places
    value = Math.round(value * 1000) / 1000;
    
    // Avoid exactly 0.25 and 1.25
    if (value === 0.25) {
      value = 0.251;
    } else if (value === 1.25) {
      value = 1.251;
    }
    
    current[paramIndex] = value;
    combinations.push(...generateCombinations(current, paramIndex + 1));
  }

  return combinations;
}

/**
 * Main grid search function - finds optimal parameters for a scenario
 */
async function gridSearchForScenario(
  scenarioName: string,
  options: { gridSize: number; evalsPerCandidate: number; maxQueue: number; threads: number }
) {
  console.log(`\n🔍 Starting grid search for scenario ${scenarioName}`);
  console.log(
    `   Grid size: ${options.gridSize}, Evaluations per candidate: ${options.evalsPerCandidate}`
  );

  // Load attribute statistics for synthetic data generation
  const attributeStats = loadAttributeStatistics(scenarioName);
  if (!attributeStats) {
    console.warn(`No attribute statistics found for scenario ${scenarioName}`);
    return {};
  }

  const combinations = generateCombinations([], 0);
  console.log(`   Generated ${combinations.length} parameter combinations`);

  const results = await evaluateCombinationsInParallel(
    scenarioName,
    combinations,
    attributeStats,
    options
  );

  let bestParams: TuningParams | null = null;
  let bestRejections = Infinity;
  let bestWinRate = 0;
  let bestNeverReject: string[] = [];

  for (let i = 0; i < combinations.length; i++) {
    const result = results[i];
    const params = vecToParams(combinations[i]);

    // Prioritize feasible solutions (win rate > 80%)
    if (result.feasible && result.meanRejections < bestRejections) {
      bestParams = params;
      bestRejections = result.meanRejections;
      bestWinRate = result.winRate;
      bestNeverReject = result.neverRejectCandidates;
    }
  }

  if (!bestParams) {
    console.warn(`No feasible solutions found for scenario ${scenarioName}`);
    bestParams = {
      initialSelectivity: 1.251,
      finalSelectivity: 0.251,
      initialLearningRate: 0.700,
      maxAttributeWeight: 15.000,
      endgameThreshold: 32,
      neverReject: [],
    };
  }

  // Show results
  console.log(`\n🏆 FINAL RESULTS for scenario ${scenarioName}:`);
  console.log(`   Best rejections: ${bestRejections.toFixed(1)}`);
  console.log(`   Best win rate: ${(bestWinRate * 100).toFixed(1)}%`);
  console.log(`   Parameters:`);
  console.log(`     initialSelectivity: ${bestParams.initialSelectivity.toFixed(3)}`);
  console.log(`     finalSelectivity: ${bestParams.finalSelectivity.toFixed(3)}`);
  console.log(`     initialLearningRate: ${bestParams.initialLearningRate.toFixed(3)}`);
  console.log(`     maxAttributeWeight: ${bestParams.maxAttributeWeight.toFixed(1)}`);
  console.log(`     endgameThreshold: ${bestParams.endgameThreshold}`);

  // Save results
  const resultObj: any = {};
  resultObj[scenarioName] = {
    initialSelectivity: bestParams.initialSelectivity,
    finalSelectivity: bestParams.finalSelectivity,
    initialLearningRate: bestParams.initialLearningRate,
    maxAttributeWeight: bestParams.maxAttributeWeight,
    endgameThreshold: bestParams.endgameThreshold,
    neverReject: bestNeverReject,
  };

  return resultObj;
}

// ============================================================================
// COMMAND LINE INTERFACE
// ============================================================================

/**
 * Parse command line arguments
 */
function parseArgs(): {
  scenario?: string;
  gridSize: number;
  evalsPerCandidate: number;
  maxQueue: number;
  threads: number;
  outputFile?: string;
} {
  const args = process.argv.slice(2);
  const result: any = {
    gridSize: 5,
    evalsPerCandidate: 5,
    maxQueue: 10000,
    threads: 4,
  };

  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]?.replace('--', '');
    const value = args[i + 1];

    if (key === 'scenario') {
      result.scenario = value;
    } else if (key === 'gridSize') {
      result.gridSize = parseInt(value);
    } else if (key === 'evalsPerCandidate') {
      result.evalsPerCandidate = parseInt(value);
    } else if (key === 'maxQueue') {
      result.maxQueue = parseInt(value);
    } else if (key === 'threads') {
      result.threads = parseInt(value);
    } else if (key === 'outputFile') {
      result.outputFile = value;
    }
  }

  return result;
}

/**
 * Main entry point
 */
async function main() {
  const args = parseArgs();

  if (!args.scenario) {
    console.error(
      'Usage: node tuner.js --scenario <1|2|3> [--gridSize 5] [--evalsPerCandidate 5] [--threads 4]'
    );
    process.exit(1);
  }

  console.log(`🚀 Starting hyperparameter tuning for scenario ${args.scenario}`);
  console.log(
    `   Grid size: ${args.gridSize}, Evaluations: ${args.evalsPerCandidate}, Threads: ${args.threads}`
  );

  try {
    const result = await gridSearchForScenario(args.scenario, {
      gridSize: args.gridSize,
      evalsPerCandidate: args.evalsPerCandidate,
      maxQueue: args.maxQueue,
      threads: args.threads,
    });

    // Save results
    const outputFile = args.outputFile || 'optimal_config.json';
    fs.writeFileSync(outputFile, JSON.stringify(result, null, 2));
    console.log(`\n✅ Results saved to ${outputFile}`);
  } catch (error) {
    console.error('❌ Tuning failed:', error);
    process.exit(1);
  }
}

// Run main function
main().catch(console.error);
