
export interface PersonAttributes {
  readonly [key: string]: boolean;
}

export interface DistributionEntry {
  readonly attributes: PersonAttributes;
  readonly probability: number;
}

export interface PersonData {
  readonly personIndex: number;
  readonly attributes: PersonAttributes;
}

export interface Constraint {
  readonly attribute: string;
  readonly minCount: number;
}

export interface GameData {
  readonly gameId: string;
  readonly constraints: readonly Constraint[];
  readonly attributeStatistics: {
    readonly relativeFrequencies: Record<string, number>;
    readonly correlations: Record<string, Record<string, number>>;
  };
}

export interface GameResponse {
  readonly status: 'running' | 'completed' | 'failed';
  readonly admittedCount?: number;
  readonly rejectedCount?: number;
  readonly nextPerson?: PersonData;
  readonly reason?: string;
}

export interface GameState {
  admittedCount: number;
  rejectedCount: number;
  currentCounts: Record<string, number>;
}

export interface TuningParams {
  readonly initialSelectivity: number;
  readonly finalSelectivity: number;
  readonly initialLearningRate: number;
  readonly maxAttributeWeight: number;
  readonly endgameThreshold: number;
  readonly neverReject: readonly string[];
}

export type ScenarioTuningParams = Record<number, TuningParams>;

export interface GameResult {
  readonly startTimestamp: string;
  readonly durationMs: number;
  readonly durationSeconds: number;
  readonly rejections: number;
  readonly totalPeople: number;
  readonly observations: readonly {
    readonly combination: string;
    readonly admitted: number;
    readonly seen: number;
    readonly acceptanceRate: number;
  }[];
  readonly decisionTimeline: readonly boolean[];
  readonly learnedFrequencies: Record<string, number>;
  readonly learnedCorrelations: Record<string, Record<string, number>>;
  readonly solverSettings: {
    readonly initialSelectivity: number;
    readonly finalSelectivity: number;
    readonly initialLearningRate: number;
    readonly maxAttributeWeight: number;
    readonly endgameThreshold: number;
    readonly scenario: number;
  };
}

export interface ObservationEntry {
  count: number;
  total: number;
}

export interface GameHistoryData {
  scenario: number;
  gameResults: GameResult[];
  observations: Record<string, ObservationEntry>;
}

export interface ParsedArgs {
  scenario: number;
  playerId: string;
  trials: number;
  parallel: number;
  batches: number | null;
  learningStats: boolean;
  help: boolean;
  tuningFile: string | null;
  quietJson: boolean;
  [key: string]: any;
}
