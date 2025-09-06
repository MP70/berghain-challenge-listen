/**
 * Game History Data Management
 * Simplified storage and retrieval of game results and observations
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { GameResult, GameHistoryData, ObservationEntry } from './types';
import { GAME_HISTORY_DIR } from './configManager';

/**
 * Game History Storage Class
 * Manages persistent storage of game results and learning data
 */
export class GameHistoryStorage {
  private readonly scenario: number;
  private readonly dataPath: string;

  constructor(scenario: number) {
    this.scenario = scenario;
    this.dataPath = path.resolve(
      process.cwd(),
      GAME_HISTORY_DIR,
      `scenario_${scenario}_history.json`
    );
  }

  /**
   * Load existing game history data
   */
  async loadHistoryData(): Promise<GameHistoryData> {
    try {
      const data = await fs.readFile(this.dataPath, 'utf8');
      return JSON.parse(data);
    } catch (error) {
      // Return empty data structure if file doesn't exist
      return {
        scenario: this.scenario,
        gameResults: [],
        observations: {},
      };
    }
  }

  /**
   * Save game history data
   */
  async saveHistoryData(data: GameHistoryData): Promise<void> {
    const dir = path.dirname(this.dataPath);
    await fs.mkdir(dir, { recursive: true });

    await fs.writeFile(this.dataPath, JSON.stringify(data, null, 2), 'utf8');
  }

  /**
   * Add a new game result to the history
   */
  async addGameResult(gameResult: GameResult): Promise<void> {
    const historyData = await this.loadHistoryData();

    historyData.gameResults.push(gameResult);

    gameResult.observations.forEach(obs => {
      const key = obs.combination;
      if (!historyData.observations[key]) {
        historyData.observations[key] = { count: 0, total: 0 };
      }
      historyData.observations[key].count += obs.admitted;
      historyData.observations[key].total += obs.seen;
    });

    await this.saveHistoryData(historyData);
  }

  /**
   * Get game results for analysis
   */
  async getGameResults(): Promise<GameResult[]> {
    const historyData = await this.loadHistoryData();
    return historyData.gameResults;
  }

  /**
   * Get observations for analysis
   */
  async getObservations(): Promise<Record<string, ObservationEntry>> {
    const historyData = await this.loadHistoryData();
    return historyData.observations;
  }

  /**
   * Print learning statistics for this scenario
   */
  async printStatus(): Promise<void> {
    const historyData = await this.loadHistoryData();
    const validGames = historyData.gameResults.filter(
      game =>
        game.rejections !== null &&
        game.rejections !== undefined &&
        !isNaN(game.rejections) &&
        game.rejections >= 0
    );

    console.log(`\n📊 Scenario ${this.scenario} Learning Status:`);
    console.log(`   Total Games: ${historyData.gameResults.length}`);
    console.log(`   Valid Games: ${validGames.length}`);
    console.log(
      `   Total Observations: ${Object.values(historyData.observations)
        .reduce((sum, entry) => sum + entry.total, 0)
        .toLocaleString()}`
    );

    if (validGames.length > 0) {
      const rejections = validGames.map(game => game.rejections!);
      const avg = rejections.reduce((sum, val) => sum + val, 0) / rejections.length;
      const min = Math.min(...rejections);
      const max = Math.max(...rejections);

      console.log(`   Average Rejections: ${avg.toFixed(1)}`);
      console.log(`   Best Result: ${min}`);
      console.log(`   Worst Result: ${max}`);
    }
  }

  /**
   * Clear all history data for this scenario
   */
  async clearHistory(): Promise<void> {
    const emptyData: GameHistoryData = {
      scenario: this.scenario,
      gameResults: [],
      observations: {},
    };
    await this.saveHistoryData(emptyData);
  }
}

/**
 * Utility function to get game history storage for a scenario
 */
export function getGameHistoryStorage(scenario: number): GameHistoryStorage {
  return new GameHistoryStorage(scenario);
}

/**
 * Print learning statistics for all scenarios
 */
export async function printAllStatus(): Promise<void> {
  console.log('📊 Learning Data Status for All Scenarios');
  console.log('═'.repeat(50));

  for (let scenario = 1; scenario <= 3; scenario++) {
    const storage = getGameHistoryStorage(scenario);
    await storage.printStatus();
  }
}

/**
 * Convert attributes to a readable key string
 */
export function attributesToKey(attributes: Record<string, boolean>): string {
  return Object.entries(attributes)
    .filter(([_, value]) => value)
    .map(([key, _]) => key)
    .sort()
    .join('_');
}

/**
 * Get learned data for a scenario
 */
export async function getLearnedData(scenario: number): Promise<{
  frequencies: Record<string, number>;
  correlations: Record<string, Record<string, number>>;
  totalObservations: number;
  totalGames: number;
}> {
  const storage = getGameHistoryStorage(scenario);
  const observations = await storage.getObservations();
  const gameResults = await storage.getGameResults();

  // Calculate individual attribute frequencies from combination data
  const attributeCounts: Record<string, { present: number; total: number }> = {};
  const frequencies: Record<string, number> = {};
  const correlations: Record<string, Record<string, number>> = {};

  // Process each combination to extract individual attribute frequencies
  Object.entries(observations).forEach(([combinationKey, entry]) => {
    if (entry.total > 0) {
      try {
        const attributes: Record<string, boolean> = JSON.parse(combinationKey);
        
        // Count each attribute across all combinations
        for (const [attr, hasAttr] of Object.entries(attributes)) {
          if (!attributeCounts[attr]) {
            attributeCounts[attr] = { present: 0, total: 0 };
          }
          attributeCounts[attr].total += entry.total;
          if (hasAttr) {
            attributeCounts[attr].present += entry.total;
          }
        }
      } catch (error) {
        // Skip invalid JSON combinations
        console.warn(`Skipping invalid combination: ${combinationKey}`);
      }
    }
  });

  // Calculate frequencies for individual attributes
  for (const [attr, counts] of Object.entries(attributeCounts)) {
    if (counts.total > 0) {
      frequencies[attr] = counts.present / counts.total;
    }
  }

  const totalObservations = Object.values(observations).reduce(
    (sum, entry) => sum + entry.total,
    0
  );
  const totalGames = gameResults.length;

  return { frequencies, correlations, totalObservations, totalGames };
}

/**
 * Update with game data
 */
export async function updateWithGameData(
  scenario: number,
  observations: readonly {
    combination: string;
    admitted: number;
    seen: number;
    acceptanceRate: number;
  }[],
  admittedCounts: Record<string, number>,
  learnedFrequencies: Record<string, number>,
  learnedCorrelations: Record<string, Record<string, number>>,
  gameResult: any
): Promise<void> {
  const storage = getGameHistoryStorage(scenario);
  await storage.addGameResult(gameResult);
}
