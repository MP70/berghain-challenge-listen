import { BerghainAPIClient } from './api';
import { Constraint } from './types';
import { attributesToKey, getLearnedData, updateWithGameData } from './gameHistory';
import { loadTuningParams } from './configManager';
import { TuningParams } from './types';
import { PersonAttributes, GameState, GameResult } from './types';

const EPSILON = 1e-8;
const MAX_CORRELATION = 0.99;
const MIN_CORRELATION_SAMPLES = 10;

interface CorrelationStructure {
  positive: Record<string, string[]>;
  negative: Record<string, string[]>;
  strength: Record<string, Record<string, number>>;
}

/**
 * Berghain Challenge Solver
 */
export class BerghainSolver {
  private readonly apiClient: BerghainAPIClient;
  private config!: TuningParams;
  private readonly totalCapacity = 1000;
  private customTuningFile?: string;
  private isInitialized = false;

  private constraints: Constraint[] = [];
  private trackedAttributes: string[] = [];
  private gameStartTime = new Date();
  private round = 0;

  private attributeFrequencies: Record<string, number> = {};

  private correlationMatrix: Record<string, Record<string, number>> = {};

  private correlationStructure: CorrelationStructure = {
    positive: {},
    negative: {},
    strength: {},
  };

  private learnedFrequencies: Record<string, number> = {};

  private learnedCorrelations: Record<string, Record<string, number>> = {};

  private attributeMultiplier: Record<string, number> = {};

  private minFractionRequired: Record<string, number> = {};

  private minCountRequired: Record<string, number> = {};

  private attributeFrequency: Record<string, number> = {};

  private observedDistribution: Map<string, { count: number; total: number }> = new Map();

  private admittedCounts: Record<string, number> = {};

  private decisionTimeline: Array<boolean> = [];

  private neverRejectKeys: Set<string> = new Set();

  constructor(scenario: number, apiClient?: BerghainAPIClient, customTuningFile?: string) {
    this.apiClient = apiClient ?? new BerghainAPIClient();
    this.customTuningFile = customTuningFile;
  }

  async initialize(scenario: number): Promise<void> {
    this.config = await loadTuningParams(scenario, this.customTuningFile);

    if (Array.isArray(this.config.neverReject)) {
      this.neverRejectKeys = new Set(this.config.neverReject);
    } else {
      this.neverRejectKeys = new Set();
    }

    await this.loadLearningData(scenario);
  }
  async playGame(
    scenario: number,
    playerId: string,
    verbose = false
  ): Promise<{ rejections: number; gameId: string }> {
    await this.initialize(scenario);
    this.resetGameState();

    const gameData = await this.apiClient.createGame(scenario, playerId);
    const gameId = gameData.gameId;
    const gameUrl = `https://berghain.challenges.listenlabs.ai/game/${gameId}`;

    if (verbose) {
      this.logGameStart(gameUrl);
    }

    this.constraints = this.apiClient.parseConstraints(gameData);
    this.attributeFrequencies = gameData.attributeStatistics.relativeFrequencies;
    this.correlationMatrix = gameData.attributeStatistics.correlations;

    if (verbose) {
      console.log(
        `🔗 Loaded ${Object.keys(this.correlationMatrix).length} attributes with correlation data`
      );
      console.log(`📊 API Frequencies:`, Object.keys(this.attributeFrequencies));
    }

    this.blendLearnedWithApiData();

    this.initializePolicy();

    this.processCorrelationStructure();

    if (verbose) {
      this.logCorrelationInsights();
    }

    const gameState: GameState = {
      admittedCount: 0,
      rejectedCount: 0,
      currentCounts: {},
    };

    let response = await this.apiClient.getFirstPerson(gameId);

    while (response.status === 'running') {
      const { personIndex, attributes } = response.nextPerson!;
      gameState.admittedCount = response.admittedCount!;
      gameState.rejectedCount = response.rejectedCount!;

      const decision = this.makeDecision(attributes, gameState);
      this.trackDecision(attributes, decision, personIndex);

      response = await this.apiClient.makeDecision(gameId, personIndex, decision);

      if (decision && response.status === 'running') {
        this.updateGameState(attributes, gameState);
      }

      if (
        (verbose && this.shouldLogProgress(personIndex)) ||
        (!verbose && personIndex % 200 === 0)
      ) {
        verbose
          ? this.logProgress(gameState, gameUrl)
          : this.logConciseProgress(gameState, personIndex);
      }
    }

    const finalRejections = response.rejectedCount!;
    const gameDuration = Date.now() - this.gameStartTime.getTime();

    if (verbose) {
      const seconds = Math.round(gameDuration / 1000);
      const duration =
        seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
      console.log(`\n🏁 === GAME COMPLETED ===`);
      console.log(`⏱️  Duration: ${duration}`);
      console.log(`🎯 Final rejections: ${finalRejections}`);
      console.log(`👥 Total admitted: ${gameState.admittedCount}`);

      console.log(`\n📊 Final constraint satisfaction:`);
      let allSatisfied = true;
      for (const constraint of this.constraints) {
        const current = gameState.currentCounts[constraint.attribute] ?? 0;
        const satisfied = current >= constraint.minCount;
        if (!satisfied) allSatisfied = false;
        const status = satisfied ? '✅' : '❌';
        console.log(`   ${constraint.attribute}: ${current}/${constraint.minCount} ${status}`);
      }

      console.log(
        `\n${allSatisfied ? '🎉 All constraints satisfied!' : '⚠️  Some constraints not met'}`
      );

      const totalDecisions = this.decisionTimeline.length;
      const acceptanceRate =
        totalDecisions > 0 ? ((gameState.admittedCount / totalDecisions) * 100).toFixed(1) : '0';
      console.log(
        `📈 Overall acceptance rate: ${acceptanceRate}% (${gameState.admittedCount}/${totalDecisions})`
      );
    }

    await this.persistLearning(
      scenario,
      finalRejections,
      gameState.admittedCount + gameState.rejectedCount
    );

    return { rejections: finalRejections, gameId };
  }

  private makeDecision(attributes: PersonAttributes, gameState: GameState): boolean {
    if (!this.isInitialized) {
      throw new Error('Solver not initialized. Call initialize() first.');
    }

    if (gameState.admittedCount >= this.totalCapacity) {
      return false;
    }

    const readableKey = attributesToKey(attributes);
    if (this.neverRejectKeys.has(readableKey)) {
      this.updateAttributeMultipliers(gameState.currentCounts, gameState.admittedCount + 1);
      return true;
    }

    const remaining = this.totalCapacity - gameState.admittedCount;

    const mustHaveAttributes = this.getMustHaveAttributes(gameState, remaining);
    if (mustHaveAttributes.length > 0) {
      const hasRequired = mustHaveAttributes.some(attr => attributes[attr]);
      if (hasRequired) {
        this.updateAttributeMultipliers(gameState.currentCounts, gameState.admittedCount + 1);
        return true;
      }
      return false;
    }

    const selectivity = this.getSelectivity(remaining);
    const needFraction = this.calculateNeedFraction(gameState, remaining, selectivity);
    const score = this.calculateScoreWithCorrelations(attributes, needFraction);

    if (remaining <= this.config.endgameThreshold) {
      return this.makeEndgameDecision(attributes, gameState);
    }

    const accept = score > 0.0;
    if (accept) {
      this.updateAttributeMultipliers(gameState.currentCounts, gameState.admittedCount + 1);
    }

    return accept;
  }

  /**
   * Reset all game-specific state for a new game
   */
  private resetGameState(): void {
    this.gameStartTime = new Date();
    this.observedDistribution.clear();
    this.admittedCounts = {};
    this.decisionTimeline = [];
    this.round = 0;
  }

  /**
   * Blend learned frequencies with API data using adaptive weighting
   */
  private blendLearnedWithApiData(): void {
    if (Object.keys(this.learnedFrequencies).length > 0) {
      // Use a moderate weight for learned data (40% learned, 60% API)
      const learnedWeight = 0.4;
      const apiWeight = 1 - learnedWeight;

      for (const [attr, learnedFreq] of Object.entries(this.learnedFrequencies)) {
        if (this.attributeFrequencies[attr] !== undefined) {
          const original = this.attributeFrequencies[attr];
          this.attributeFrequencies[attr] = learnedFreq * learnedWeight + original * apiWeight;

          if (Math.abs(original - learnedFreq) > 0.1) {
            console.log(
              `⚡ ${attr}: API=${original.toFixed(3)} → Learned=${learnedFreq.toFixed(3)} → Blended=${this.attributeFrequencies[attr].toFixed(3)}`
            );
          }
        }
      }
    }
  }

  /**
   * Process correlation matrix into efficient lookup structures
   */
  private processCorrelationStructure(): void {
    this.correlationStructure = {
      positive: {},
      negative: {},
      strength: {},
    };

    const correlationThreshold = 0.15;
    let totalCorrelations = 0;
    let strongCorrelations = 0;
    let maxCorrelation = 0;
    let minCorrelation = 0;

    for (const attr1 of this.trackedAttributes) {
      this.correlationStructure.positive[attr1] = [];
      this.correlationStructure.negative[attr1] = [];
      this.correlationStructure.strength[attr1] = {};

      for (const attr2 of this.trackedAttributes) {
        if (attr1 === attr2) continue;

        const correlation = this.correlationMatrix[attr1]?.[attr2] ?? 0;
        totalCorrelations++;

        maxCorrelation = Math.max(maxCorrelation, correlation);
        minCorrelation = Math.min(minCorrelation, correlation);

        const clampedCorr = Math.max(-MAX_CORRELATION, Math.min(MAX_CORRELATION, correlation));
        this.correlationStructure.strength[attr1][attr2] = clampedCorr;

        if (Math.abs(clampedCorr) > correlationThreshold) {
          strongCorrelations++;

          if (clampedCorr > correlationThreshold) {
            this.correlationStructure.positive[attr1].push(attr2);
          } else if (clampedCorr < -correlationThreshold) {
            this.correlationStructure.negative[attr1].push(attr2);
          }
        }
      }
    }

    console.log(`📊 Correlation Analysis Complete:`);
    console.log(
      `   • ${strongCorrelations}/${totalCorrelations} significant correlations (|r| > ${correlationThreshold})`
    );
    console.log(
      `   • Correlation range: ${minCorrelation.toFixed(3)} to ${maxCorrelation.toFixed(3)}`
    );

    if (strongCorrelations === 0 && totalCorrelations > 0) {
      console.log(
        `⚠️  No strong correlations found - consider lowering threshold from ${correlationThreshold}`
      );
    }
  }

  /**
   * Initialize solver policy with all the mathematical foundations
   */
  private initializePolicy(): void {
    const attrs = new Set<string>(this.constraints.map(c => c.attribute));
    Object.keys(this.attributeFrequencies).forEach(attr => attrs.add(attr));
    this.trackedAttributes = Array.from(attrs).sort();

    if (this.trackedAttributes.length === 0) {
      throw new Error('No attributes to track');
    }

    console.log(
      `🏃 Tracking ${this.trackedAttributes.length} attributes: ${this.trackedAttributes.join(', ')}`
    );

    this.calculateRequiredFractions();
    this.calculateAttributeProperties();
    this.initializeAttributeMultipliers();

    this.isInitialized = true;
  }

  /**
   * Calculate required fractions for each attribute
   * Math: Convert absolute constraints (e.g., "need 50 people with X") into
   * relative fractions (e.g., "need 5% to have X") for easier optimization
   */
  private calculateRequiredFractions(): void {
    this.minFractionRequired = Object.fromEntries(
      this.constraints.map(c => [
        c.attribute,
        Math.max(0.0, Math.min(1.0, c.minCount / this.totalCapacity)),
      ])
    );

    this.minCountRequired = Object.fromEntries(
      this.trackedAttributes.map(attr => [
        attr,
        Math.ceil(this.totalCapacity * (this.minFractionRequired[attr] ?? 0.0)),
      ])
    );
  }

  /**
   * Calculate attribute frequencies
   * Copy frequencies with fallback (assumes 33% if unknown)
   */
  private calculateAttributeProperties(): void {
    this.attributeFrequency = Object.fromEntries(
      this.trackedAttributes.map(attr => [attr, this.attributeFrequencies[attr] ?? 0.33])
    );
  }

  /**
   * Initialize attribute multipliers (Lagrange dual variables)
   * Math: These are "shadow prices" that measure how much we value each attribute.
   * Higher multiplier = we really need this attribute to meet constraints.
   * Uses log-odds ratio: log(target_odds) - log(natural_odds)
   * Tune w/ maxAttributeWeight param
   */
  private initializeAttributeMultipliers(): void {
    this.attributeMultiplier = Object.fromEntries(
      this.trackedAttributes.map(attr => {
        const minFrac = this.minFractionRequired[attr] ?? 0.0;
        const freq = Math.min(Math.max(this.attributeFrequency[attr], 1e-6), 1 - 1e-6);

        let multiplier: number;
        if (minFrac > 0 && minFrac < 1) {
          multiplier =
            Math.log(minFrac / Math.max(1 - minFrac, 1e-6)) - Math.log(freq / (1 - freq));
        } else if (minFrac === 0) {
          multiplier = 0.0;
        } else {
          multiplier = this.config.maxAttributeWeight; // Must have 100% somehow
        }

        return [attr, Math.max(0.0, Math.min(this.config.maxAttributeWeight, multiplier))];
      })
    );
  }

  /**
   * Find attributes that are absolutely critical (constraint will fail without them)
   * Math: If current + (remaining-1) < required, then we MUST accept anyone with this attribute
   * The "remaining-1" accounts for the current person we're considering
   */
  private getMustHaveAttributes(gameState: GameState, remaining: number): string[] {
    return this.constraints
      .filter(c => {
        const current = gameState.currentCounts[c.attribute] ?? 0;
        const maxPossible = current + Math.max(remaining - 1, 0);
        const required = this.minCountRequired[c.attribute];

        return maxPossible < required;
      })
      .map(c => c.attribute);
  }

  /**
   * Calculate selectivity level that decreases over time (less selective later)
   * Math: Linear interpolation from initial_selectivity to final_selectivity
   * Early game: high selectivity (picky), late game: low selectivity (a bit more laissez faire)
   */
  private getSelectivity(remaining: number): number {
    const progress = Math.max(remaining, 0) / this.totalCapacity;

    return (
      this.config.finalSelectivity +
      (this.config.initialSelectivity - this.config.finalSelectivity) * progress
    );
  }

  /**
   * Calculate safety buffer for attribute using statistical confidence intervals
   * Math: Buffer = selectivity × √(n × p × (1-p)) where n=capacity, p=target_fraction
   * This is the standard error for a binomial distribution - accounts for randomness
   */
  private getSafetyBuffer(attr: string, selectivity: number): number {
    const minFrac = this.minFractionRequired[attr] ?? 0.0;

    const standardError = Math.sqrt(this.totalCapacity * minFrac * Math.max(1 - minFrac, 0.0));

    let buffer = selectivity * standardError;
    // TODO: Lets get rid of these magic numbers
    if (minFrac > 0.29) {
      buffer *= 1.18; // 18% extra buffer for high-requirement attributes
    }

    const frequency = this.attributeFrequency[attr] ?? 0.5;
    if (frequency < 0.3) {
      buffer *= 1.11; // 11% extra buffer for rare attributes
    }

    return Math.ceil(buffer);
  }

  /**
   * Calculate need fraction for each attribute (how desperately we need each one)
   * Math: need_fraction = (required + safety_buffer - current) / remaining_capacity
   * Values > 1.0 mean "impossible to meet constraint", < 0.0 means "already satisfied"
   */
  private calculateNeedFraction(
    gameState: GameState,
    remaining: number,
    selectivity: number
  ): Record<string, number> {
    const needFraction: Record<string, number> = {};

    for (const attr of this.trackedAttributes) {
      const current = gameState.currentCounts[attr] ?? 0;
      const buffer = this.getSafetyBuffer(attr, selectivity);
      const target = this.minCountRequired[attr] + buffer;
      const shortfall = Math.max(0, target - current);

      needFraction[attr] = shortfall / Math.max(remaining, 1);
    }

    return needFraction;
  }

  /**
   * Simple correlation-aware scoring (replaces the complex multi-objective optimization)
   * This adds correlation bonuses to the original scoring system
   */
  private calculateScoreWithCorrelations(
    attributes: PersonAttributes,
    needFraction: Record<string, number>
  ): number {
    let score = this.trackedAttributes.reduce((score, attr) => {
      const present = attributes[attr] ? 1.0 : 0.0;
      const need = needFraction[attr] ?? 0.0;

      return score + this.attributeMultiplier[attr] * (present - need);
    }, 1.0);

    const presentAttributes = this.trackedAttributes.filter(attr => attributes[attr]);
    let correlationBonus = 0;

    for (const attr1 of presentAttributes) {
      for (const attr2 of presentAttributes) {
        if (attr1 !== attr2) {
          const correlation = this.correlationStructure.strength[attr1]?.[attr2] ?? 0;
          if (correlation > 0.2) {
            correlationBonus += correlation * 0.1;
          } else if (correlation < -0.3) {
            correlationBonus -= Math.abs(correlation) * 0.05;
          }
        }
      }
    }

    const neededAttributes = this.trackedAttributes.filter(
      attr => attributes[attr] && (needFraction[attr] ?? 0) > 0.1
    );
    if (neededAttributes.length >= 2) {
      correlationBonus += 0.1 * (neededAttributes.length - 1); // 0.1 bonus per additional needed attribute
    }

    return score + correlationBonus;
  }

  /**
   * Make decision in endgame phase (simplified)
   */
  private makeEndgameDecision(attributes: PersonAttributes, gameState: GameState): boolean {
    const readableKey = attributesToKey(attributes);
    if (this.neverRejectKeys.has(readableKey)) {
      this.updateAttributeMultipliers(gameState.currentCounts, gameState.admittedCount + 1);
      return true;
    }

    const remaining = this.totalCapacity - gameState.admittedCount;

    const stillNeeded = this.trackedAttributes.filter(attr => {
      const current = gameState.currentCounts[attr] ?? 0;
      return current < this.minCountRequired[attr];
    });

    if (stillNeeded.length === 0) {
      this.updateAttributeMultipliers(gameState.currentCounts, gameState.admittedCount + 1);
      return true;
    }

    const hasNeededAttribute = stillNeeded.some(attr => attributes[attr]);

    if (hasNeededAttribute) {
      this.updateAttributeMultipliers(gameState.currentCounts, gameState.admittedCount + 1);
      return true;
    }

    if (remaining <= 5) {
      const hasAnyTrackedAttribute = this.trackedAttributes.some(attr => attributes[attr]);
      if (hasAnyTrackedAttribute) {
        this.updateAttributeMultipliers(gameState.currentCounts, gameState.admittedCount + 1);
        return true;
      }
    }

    return false;
  }

  /**
   * Update attribute multipliers using gradient ascent (online learning)
   * Math: If current_share < target_share, increase multiplier (value attribute more).
   * Learning rate decreases over time (1/√round) for convergence stability.
   * This is essentially training the "preferences" of our model in real-time.
   */
  private updateAttributeMultipliers(counts: Record<string, number>, admitted: number): void {
    this.round += 1;
    if (admitted <= 0) return;

    const eta = this.config.initialLearningRate / Math.sqrt(this.round);

    for (const attr of this.trackedAttributes) {
      const share = (counts[attr] ?? 0) / admitted;
      const target = this.minFractionRequired[attr] ?? 0.0;
      const delta = target - share;

      this.attributeMultiplier[attr] = Math.max(
        0.0,
        Math.min(this.config.maxAttributeWeight, this.attributeMultiplier[attr] + eta * delta)
      );
    }
  }

  /**
   * Track decision for learning and statistics (online learning)
   * This builds up our understanding of the actual distribution of people
   */
  private trackDecision(
    attributes: PersonAttributes,
    accepted: boolean,
    personIndex: number
  ): void {
    const key = JSON.stringify(attributes);
    const entry = this.observedDistribution.get(key) ?? { count: 0, total: 0 };

    entry.total += 1;
    if (accepted) entry.count += 1;

    this.observedDistribution.set(key, entry);
    this.decisionTimeline.push(accepted);

    if (accepted) {
      const readableKey = attributesToKey(attributes);
      this.admittedCounts[readableKey] = (this.admittedCounts[readableKey] || 0) + 1;
    }
  }

  /**
   * Update game state after acceptance
   */
  private updateGameState(attributes: PersonAttributes, gameState: GameState): void {
    for (const [attr, value] of Object.entries(attributes)) {
      if (value) {
        gameState.currentCounts[attr] = (gameState.currentCounts[attr] ?? 0) + 1;
      }
    }
  }

  /**
   * Load learning data from previous games and pre-warm multipliers
   */
  private async loadLearningData(scenario: number): Promise<void> {
    const learnedData = await getLearnedData(scenario);

    if (learnedData.frequencies && Object.keys(learnedData.frequencies).length > 0) {
      console.log(
        `🧠 Using learned data (${learnedData.totalObservations.toLocaleString()} total people from ${learnedData.totalGames} games)`
      );
      this.learnedFrequencies = { ...learnedData.frequencies };
    } else {
      console.log(
        `📚 Not enough data for learning (${learnedData.totalObservations.toLocaleString()}/1,000 total people)`
      );
      this.learnedFrequencies = {};
    }
  }

  /**
   * Simple historical analysis for logging purposes only
   * No longer overrides your JSON parameters!
   */
  private async loadHistoricalMultipliers(scenario: number): Promise<void> {
    try {
      const fs = await import('fs');
      const path = await import('path');

      const historyPath = path.join(
        __dirname,
        '..',
        'gameHistory',
        `scenario_${scenario}_history.json`
      );

      if (fs.existsSync(historyPath)) {
        console.log(
          `📊 Historical data available for scenario ${scenario} (using your JSON parameters)`
        );
      }
    } catch (error) {
      console.log(`📊 Using fresh optimization with your JSON parameters`);
    }
  }

  /**
   * Persist learning data after game completion
   */
  private async persistLearning(
    scenario: number,
    rejections: number,
    totalPeople: number
  ): Promise<void> {
    const observations = Object.fromEntries(this.observedDistribution.entries());
    const learnedFrequencies = this.computeLearnedFrequencies();
    const learnedCorrelations = this.computeLearnedCorrelations();

    const solverSettings = {
      initialSelectivity: this.config.initialSelectivity,
      finalSelectivity: this.config.finalSelectivity,
      initialLearningRate: this.config.initialLearningRate,
      maxAttributeWeight: this.config.maxAttributeWeight,
      endgameThreshold: this.config.endgameThreshold,
      scenario: scenario,
    };

    const gameResult: GameResult = {
      startTimestamp: this.gameStartTime.toISOString(),
      durationMs: Date.now() - this.gameStartTime.getTime(),
      durationSeconds: Math.round((Date.now() - this.gameStartTime.getTime()) / 1000),
      rejections,
      totalPeople,
      observations: Object.entries(observations).map(([combination, data]) => ({
        combination,
        admitted: data.count,
        seen: data.total,
        acceptanceRate: data.total > 0 ? data.count / data.total : 0,
      })),
      decisionTimeline: [...this.decisionTimeline],
      learnedFrequencies,
      learnedCorrelations,
      solverSettings,
    };

    await updateWithGameData(
      scenario,
      gameResult.observations as any,
      this.admittedCounts,
      learnedFrequencies,
      learnedCorrelations,
      gameResult
    );
  }

  /**
   * Compute learned frequencies from observations
   */
  private computeLearnedFrequencies(): Record<string, number> {
    const frequencies: Record<string, number> = {};
    const attributeCounts: Record<string, { present: number; total: number }> = {};

    for (const [key, obs] of this.observedDistribution.entries()) {
      try {
        const attrs: PersonAttributes = JSON.parse(key);
        for (const [attr, hasAttr] of Object.entries(attrs)) {
          if (!attributeCounts[attr]) {
            attributeCounts[attr] = { present: 0, total: 0 };
          }
          attributeCounts[attr].total += obs.total;
          if (hasAttr) {
            attributeCounts[attr].present += obs.total;
          }
        }
      } catch (error) {}
    }

    for (const [attr, counts] of Object.entries(attributeCounts)) {
      if (counts.total > 0) {
        frequencies[attr] = counts.present / counts.total;
      }
    }

    return frequencies;
  }

  /**
   * Compute learned correlations from actual game observations
   * This implements proper statistical correlation estimation
   */
  private computeLearnedCorrelations(): Record<string, Record<string, number>> {
    const correlations: Record<string, Record<string, number>> = {};

    const totalObservations = Array.from(this.observedDistribution.values()).reduce(
      (sum, entry) => sum + entry.total,
      0
    );

    if (totalObservations < MIN_CORRELATION_SAMPLES) {
      console.log(
        `📊 Insufficient data for correlation learning: ${totalObservations}/${MIN_CORRELATION_SAMPLES}`
      );
      return {};
    }

    const attributeData: Record<string, number[]> = {};

    for (const attr of this.trackedAttributes) {
      attributeData[attr] = [];
    }

    // Extract binary observations for each person type
    for (const [key, obs] of this.observedDistribution.entries()) {
      try {
        const attrs: PersonAttributes = JSON.parse(key);

        // Add obs.total entries for this combination
        for (let i = 0; i < obs.total; i++) {
          for (const attr of this.trackedAttributes) {
            attributeData[attr].push(attrs[attr] ? 1 : 0);
          }
        }
      } catch (error) {
        continue;
      }
    }

    for (const attr1 of this.trackedAttributes) {
      correlations[attr1] = {};

      for (const attr2 of this.trackedAttributes) {
        if (attr1 === attr2) {
          correlations[attr1][attr2] = 1.0;
          continue;
        }

        const data1 = attributeData[attr1];
        const data2 = attributeData[attr2];

        if (data1.length === data2.length && data1.length > 0) {
          correlations[attr1][attr2] = this.calculatePearsonCorrelation(data1, data2);
        } else {
          correlations[attr1][attr2] = 0.0;
        }
      }
    }

    console.log(`📊 Learned correlations from ${totalObservations} observations`);
    return correlations;
  }

  /**
   * Calculate Pearson correlation coefficient between two binary arrays
   */
  private calculatePearsonCorrelation(x: number[], y: number[]): number {
    if (x.length !== y.length || x.length === 0) return 0;

    const n = x.length;
    const sumX = x.reduce((a, b) => a + b, 0);
    const sumY = y.reduce((a, b) => a + b, 0);
    const sumXY = x.reduce((acc, xi, i) => acc + xi * y[i], 0);
    const sumX2 = x.reduce((acc, xi) => acc + xi * xi, 0);
    const sumY2 = y.reduce((acc, yi) => acc + yi * yi, 0);

    const numerator = n * sumXY - sumX * sumY;
    const denominator = Math.sqrt((n * sumX2 - sumX * sumX) * (n * sumY2 - sumY * sumY));

    if (Math.abs(denominator) < EPSILON) return 0;

    const correlation = numerator / denominator;

    // Clamp to valid range and avoid numerical issues
    return Math.max(-1, Math.min(1, correlation));
  }

  /**
   * Log correlation insights for debugging and analysis
   */
  private logCorrelationInsights(): void {
    console.log(`\n🔗 CORRELATION INSIGHTS:`);

    const strongPositive: Array<{ attr1: string; attr2: string; corr: number }> = [];
    const strongNegative: Array<{ attr1: string; attr2: string; corr: number }> = [];

    for (const attr1 of this.trackedAttributes) {
      for (const attr2 of this.trackedAttributes) {
        if (attr1 < attr2) {
          // Avoid duplicates
          const corr = this.correlationStructure.strength[attr1]?.[attr2] ?? 0;
          if (corr > 0.3) {
            strongPositive.push({ attr1, attr2, corr });
          } else if (corr < -0.3) {
            strongNegative.push({ attr1, attr2, corr });
          }
        }
      }
    }

    strongPositive.sort((a, b) => b.corr - a.corr);
    strongNegative.sort((a, b) => a.corr - b.corr);

    if (strongPositive.length > 0) {
      console.log(`✨ Strong positive correlations:`);
      strongPositive.slice(0, 3).forEach(({ attr1, attr2, corr }) => {
        console.log(`   ${attr1} ↔ ${attr2}: ${corr.toFixed(3)}`);
      });
    }

    if (strongNegative.length > 0) {
      console.log(`⚡ Strong negative correlations:`);
      strongNegative.slice(0, 3).forEach(({ attr1, attr2, corr }) => {
        console.log(`   ${attr1} ↔ ${attr2}: ${corr.toFixed(3)}`);
      });
    }

    if (strongPositive.length === 0 && strongNegative.length === 0) {
      console.log(`🔄 No strong correlations detected (all < 0.3)`);
    }
  }

  /**
   * Utility methods for logging and progress tracking
   */
  private shouldLogProgress(personIndex: number): boolean {
    return personIndex % 50 === 0 || this.totalCapacity - personIndex === 1;
  }

  private logGameStart(gameUrl: string): void {
    console.log(`\n🎯 === BERGHAIN SOLVER WITH CORRELATION INTELLIGENCE ===`);
    console.log(`🌐 Game URL: ${gameUrl}`);

    console.log(`\n📋 Constraints (${this.constraints.length} total):`);
    for (const constraint of this.constraints) {
      const percentage = ((constraint.minCount / this.totalCapacity) * 100).toFixed(1);
      console.log(
        `   ${constraint.attribute}: ${constraint.minCount}/${this.totalCapacity} (${percentage}%)`
      );
    }

    console.log(
      `\n📊 Attribute Statistics (${Object.keys(this.attributeFrequencies).length} attributes):`
    );
    const sortedFreqs = Object.entries(this.attributeFrequencies)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 8); // Show top 8

    for (const [attr, freq] of sortedFreqs) {
      const percentage = (freq * 100).toFixed(1);
      console.log(`   ${attr}: ${percentage}%`);
    }

    if (Object.keys(this.learnedFrequencies).length > 0) {
      const learnedCount = Object.keys(this.learnedFrequencies).length;
      console.log(`\n🧠 Using learned frequency data for ${learnedCount} attributes`);
    }

    const totalCorrelations = Object.values(this.correlationStructure.positive).reduce(
      (sum, arr) => sum + arr.length,
      0
    );
    const negativeCorrelations = Object.values(this.correlationStructure.negative).reduce(
      (sum, arr) => sum + arr.length,
      0
    );

    console.log(`\n🔗 Correlation Structure:`);
    console.log(`   ${totalCorrelations} positive correlations`);
    console.log(`   ${negativeCorrelations} negative correlations`);

    console.log(`\n🚀 Starting game with PhD-level optimization...`);
  }

  private logConciseProgress(gameState: GameState, personIndex: number): void {
    const totalProcessed = gameState.admittedCount + gameState.rejectedCount;

    const constraintStatus = this.constraints
      .map(c => {
        const current = gameState.currentCounts[c.attribute] ?? 0;
        const status = current >= c.minCount ? '✅' : `${current}/${c.minCount}`;
        return `${c.attribute}:${status}`;
      })
      .join(' ');

    console.log(
      `📊 Person ${personIndex}: ${gameState.admittedCount}/${this.totalCapacity} admitted, ${totalProcessed} processed [${constraintStatus}]`
    );
  }

  private logProgress(gameState: GameState, gameUrl: string): void {
    console.log(`\n🎯 --- DETAILED PROGRESS UPDATE ---`);
    console.log(`🌐 Game: ${gameUrl}`);
    console.log(`👥 Admitted: ${gameState.admittedCount}, Rejected: ${gameState.rejectedCount}`);

    // Calculate admission rate and projected final numbers
    const totalProcessed = gameState.admittedCount + gameState.rejectedCount;
    const admissionRate =
      totalProcessed > 0 ? ((gameState.admittedCount / totalProcessed) * 100).toFixed(1) : '0.0';
    const remaining = this.totalCapacity - gameState.admittedCount;

    console.log(`📈 Current admission rate: ${admissionRate}% (${remaining} spots remaining)`);

    console.log('\n🎯 Constraint satisfaction:');
    for (const constraint of this.constraints) {
      const current = gameState.currentCounts[constraint.attribute] ?? 0;
      const required = constraint.minCount;
      const percentage = ((current / required) * 100).toFixed(1);
      const status = current >= required ? '✅' : current + remaining >= required ? '⚠️' : '❌';

      console.log(`  ${constraint.attribute}: ${current}/${required} (${percentage}%) ${status}`);
    }
  }
}
