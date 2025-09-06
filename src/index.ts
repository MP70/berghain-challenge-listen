#!/usr/bin/env node

/**
 * Berghain Challenge Solver - Main Entry Point
 */

import { BerghainSolver } from './solver';
import { printAllStatus } from './gameHistory';
import { ParsedArgs } from './types';
import { DEFAULT_PLAYER_ID, DEFAULT_TRIALS } from './configManager';

/**
 * Parse command line arguments
 */
function parseArgs(argv: string[]): ParsedArgs {
  const args: ParsedArgs = {
    scenario: 1,
    playerId: DEFAULT_PLAYER_ID,
    trials: DEFAULT_TRIALS,
    parallel: 2,
    batches: null,
    learningStats: false,
    help: false,
    tuningFile: null,
    quietJson: false,
  };

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];

    switch (arg) {
      case '-s':
      case '--scenario':
        if (next && !next.startsWith('-')) {
          args.scenario = parseInt(next);
          i++;
        }
        break;
      case '-p':
      case '--parallel':
        if (next && !next.startsWith('-')) {
          args.parallel = parseInt(next);
          i++;
        }
        break;
      case '--player-id':
        if (next && !next.startsWith('-')) {
          args.playerId = next;
          i++;
        }
        break;
      case '-t':
      case '--trials':
        if (next && !next.startsWith('-')) {
          args.trials = parseInt(next);
          i++;
        }
        break;
      case '-b':
      case '--batches':
        if (next && !next.startsWith('-')) {
          args.batches = parseInt(next);
          i++;
        }
        break;
      case '--learning-stats':
        args.learningStats = true;
        break;
      case '--tuning':
        if (next && !next.startsWith('-')) {
          args.tuningFile = next;
          i++;
        }
        break;
      case '--quiet-json':
        args.quietJson = true;
        break;
      case '-h':
      case '--help':
        args.help = true;
        break;
    }
  }

  return args;
}

/**
 * Display help message
 */
function showHelp(): void {
  console.log(`
Berghain Challenge Solver v1.0.0

Usage: node dist/berghain.js [options]

Options:
  -s, --scenario <number>     Scenario to run (1, 2, or 3) [default: 1]
  --player-id <string>        Player ID for the game [default: ${DEFAULT_PLAYER_ID}]
  -t, --trials <number>       Number of trials to run [default: 1]
  -p, --parallel <number>     Number of games to run in parallel [default: 2]
  -b, --batches <number>      Number of batches to run (if not specified, runs forever)
  --tuning <file>             Custom tuning parameters file [default: tuningParams.json]
  --learning-stats            Show learning data statistics for the scenario
  --quiet-json                Output only JSON results (for automation)
  -h, --help                  Show this help message

Examples:
  node dist/berghain.js --scenario 1
  node dist/berghain.js --scenario 2 --trials 5
  node dist/berghain.js -p 4 -b 4                    # 4 parallel games, 4 batches
  node dist/berghain.js -p 4                         # 4 parallel games, runs forever
  node dist/berghain.js --tuning mycustom.json       # Use custom tuning file
  node dist/berghain.js --learning-stats --scenario 1
`);
}

// Progress bar removed - using clean line-by-line output instead

/**
 * Main application entry point
 */
async function main(): Promise<void> {
  const args = parseArgs(process.argv);

  if (args.help) {
    showHelp();
    return;
  }

  if (![1, 2, 3].includes(args.scenario)) {
    console.error('❌ Scenario must be 1, 2, or 3');
    process.exit(1);
  }

  if (args.learningStats) {
    await printAllStatus();
    return;
  }

  // Run game(s)
  if (args.trials === 1 && args.parallel === 1) {
    await runSingleGame(args.scenario, args.playerId, args.tuningFile, args.quietJson);
  } else {
    await runMultipleGames(
      args.scenario,
      args.playerId,
      args.parallel,
      args.batches,
      args.tuningFile,
      args.quietJson
    );
  }
}

/**
 * Run a single game with clean output
 */
async function runSingleGame(
  scenario: number,
  playerId: string,
  tuningFile?: string | null,
  quietJson?: boolean
): Promise<void> {
  const solver = new BerghainSolver(scenario, undefined, tuningFile || undefined);
  const startTime = Date.now();

  try {
    const result = await solver.playGame(scenario, playerId, false);
    const duration = Date.now() - startTime;
    const efficiency = (((1000 - result.rejections) / 1000) * 100).toFixed(1);
    const fillPercentage = (((1000 - result.rejections) / 1000) * 100).toFixed(1);
    const gameUrl = `https://berghain.challenges.listenlabs.ai/game/${result.gameId}`;

    if (quietJson) {
      // Output only JSON for automation
      console.log(
        JSON.stringify({
          scenario,
          rejections: result.rejections,
          efficiency: parseFloat(efficiency),
          fillPercentage: parseFloat(fillPercentage),
          duration: Math.round(duration / 1000),
          gameId: result.gameId,
          gameUrl,
          timestamp: new Date().toISOString(),
        })
      );
    } else {
      console.log(
        `Scenario ${scenario} | Rejections: ${result.rejections} | Efficiency: ${efficiency}% | Venue Fill: ${fillPercentage}% | Duration: ${Math.round(duration / 1000)}s`
      );
      console.log(`🔗 Game URL: ${gameUrl}`);
    }
  } catch (error) {
    if (quietJson) {
      console.log(
        JSON.stringify({
          scenario,
          error: error instanceof Error ? error.message : String(error),
          timestamp: new Date().toISOString(),
        })
      );
    } else {
      console.error(`❌ Game failed: ${error}`);
    }
    process.exit(1);
  }
}

/**
 * Run multiple games with batch processing
 */
async function runMultipleGames(
  scenario: number,
  playerId: string,
  parallel: number,
  batches: number | null,
  tuningFile?: string | null,
  quietJson?: boolean
): Promise<void> {
  if (!quietJson) {
    if (batches === null) {
      console.log(`🎯 Running ${parallel} games in parallel for scenario ${scenario} (forever)`);
    } else {
      console.log(
        `🎯 Running ${parallel} games in parallel for scenario ${scenario} in ${batches} batches`
      );
    }
    console.log('📝 Press Ctrl+C to stop\n');
  }

  const allResults: number[] = [];
  let batchNumber = 1;

  try {
    while (batches === null || batchNumber <= batches) {
      const batchResults = await runBatch(scenario, playerId, parallel, tuningFile);
      const batchRejections = batchResults.map(r => r.rejections);
      allResults.push(...batchRejections);

      if (quietJson) {
        // Output JSON for each game result
        batchResults.forEach((result, index) => {
          if (result.rejections !== -Infinity) {
            const efficiency = (((1000 - result.rejections) / 1000) * 100).toFixed(1);
            const fillPercentage = (((1000 - result.rejections) / 1000) * 100).toFixed(1);
            const gameUrl = `https://berghain.challenges.listenlabs.ai/game/${result.gameId}`;
            console.log(
              JSON.stringify({
                scenario,
                batch: batchNumber,
                game: index + 1,
                rejections: result.rejections,
                efficiency: parseFloat(efficiency),
                fillPercentage: parseFloat(fillPercentage),
                gameId: result.gameId,
                gameUrl,
                timestamp: new Date().toISOString(),
              })
            );
          } else {
            console.log(
              JSON.stringify({
                scenario,
                batch: batchNumber,
                game: index + 1,
                error: 'Game failed',
                timestamp: new Date().toISOString(),
              })
            );
          }
        });
      } else {
        batchResults.forEach((result, index) => {
          if (result.rejections !== -Infinity) {
            const efficiency = (((1000 - result.rejections) / 1000) * 100).toFixed(1);
            const fillPercentage = (((1000 - result.rejections) / 1000) * 100).toFixed(1);
            const gameUrl = `https://berghain.challenges.listenlabs.ai/game/${result.gameId}`;
            console.log(
              `Game ${batchNumber}-${index + 1} | Rejections: ${result.rejections} | Efficiency: ${efficiency}% | Venue Fill: ${fillPercentage}% | URL: ${gameUrl}`
            );
          } else {
            console.log(`Game ${batchNumber}-${index + 1} | FAILED`);
          }
        });

        // Display batch summary using console.table
        printBatchSummary(batchNumber, batchResults, allResults);
      }
      batchNumber++;
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('interrupted')) {
      console.log('\n🛑 Stopped by user');
    } else {
      console.error(`❌ Unexpected error: ${error}`);
    }
    process.exit(0);
  }
}

/**
 * Run a batch of games in parallel
 */
async function runBatch(
  scenario: number,
  playerId: string,
  batchSize: number,
  tuningFile?: string | null
): Promise<{ rejections: number; gameId: string }[]> {
  const promises = Array.from({ length: batchSize }, async (_, index) => {
    try {
      const solver = new BerghainSolver(scenario, undefined, tuningFile || undefined);
      const result = await solver.playGame(scenario, playerId, false);
      return result;
    } catch (error) {
      return { rejections: -Infinity, gameId: 'failed' };
    }
  });

  return await Promise.all(promises);
}

/**
 * Print batch summary using console.table
 */
function printBatchSummary(
  batchNumber: number,
  batchResults: { rejections: number; gameId: string }[],
  allResults: number[]
): void {
  const validBatchResults = batchResults.filter(r => r.rejections !== -Infinity);
  const validAllResults = allResults.filter(r => r !== -Infinity);

  if (validBatchResults.length === 0) {
    console.log(`\nBatch ${batchNumber}: All ${batchResults.length} trials failed\n`);
    return;
  }

  const batchRejections = validBatchResults.map(r => r.rejections);
  const batchAvg = batchRejections.reduce((sum, val) => sum + val, 0) / batchRejections.length;
  const batchMin = Math.min(...batchRejections);
  const batchMax = Math.max(...batchRejections);
  const batchEfficiency = (((1000 - batchAvg) / 1000) * 100).toFixed(1);
  const batchFill = (((1000 - batchAvg) / 1000) * 100).toFixed(1);

  const allAvg = validAllResults.reduce((sum, val) => sum + val, 0) / validAllResults.length;
  const allMin = Math.min(...validAllResults);
  const allMax = Math.max(...validAllResults);
  const allEfficiency = (((1000 - allAvg) / 1000) * 100).toFixed(1);
  const allFill = (((1000 - allAvg) / 1000) * 100).toFixed(1);

  const gameDetails = validBatchResults.map((result, index) => ({
    Game: `${batchNumber}-${index + 1}`,
    Rejections: result.rejections,
    Efficiency: `${(((1000 - result.rejections) / 1000) * 100).toFixed(1)}%`,
    'Venue Fill': `${(((1000 - result.rejections) / 1000) * 100).toFixed(1)}%`,
    'Game URL': `https://berghain.challenges.listenlabs.ai/game/${result.gameId}`,
  }));

  const summary = [
    {
      Type: `Batch ${batchNumber}`,
      Games: validBatchResults.length,
      'Avg Rejections': batchAvg.toFixed(1),
      Best: batchMin,
      Worst: batchMax,
      Efficiency: `${batchEfficiency}%`,
      'Venue Fill': `${batchFill}%`,
    },
    {
      Type: 'Cumulative',
      Games: validAllResults.length,
      'Avg Rejections': allAvg.toFixed(1),
      Best: allMin,
      Worst: allMax,
      Efficiency: `${allEfficiency}%`,
      'Venue Fill': `${allFill}%`,
    },
  ];

  console.log('\n📊 Game Details:');
  console.table(gameDetails);
  console.log('\n📊 Summary:');
  console.table(summary);
  console.log('');
}

// Handle process signals gracefully
process.on('SIGINT', () => {
  console.log('\n👋 Gracefully shutting down...');
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.log('\n👋 Gracefully shutting down...');
  process.exit(0);
});

// Handle unhandled errors
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  process.exit(1);
});

process.on('uncaughtException', error => {
  console.error('Uncaught Exception:', error);
  process.exit(1);
});

// Run the main function
main().catch(error => {
  console.error('Fatal error:', error);
  process.exit(1);
});
