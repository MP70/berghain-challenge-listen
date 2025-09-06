import * as fs from 'fs';
import * as path from 'path';
import { Constraint, GameData, GameResponse } from './types';
import { USER_AGENT, API_TIMEOUT_MS } from './configManager';

export class BerghainAPIClient {
  private baseUrl: string;
  private timeout: number;

  constructor(baseUrl: string = 'https://berghain.challenges.listenlabs.ai') {
    this.baseUrl = baseUrl;
    this.timeout = API_TIMEOUT_MS;
  }

  private async fetchWithTimeoutAndRetry<T>(
    url: string,
    params: URLSearchParams,
    options: RequestInit = {},
    maxRetries: number = 60,
    isCreateGame: boolean = false
  ): Promise<T> {
    let attempt = 0;
    let delay = 1000;

    while (attempt < maxRetries) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.timeout);

      try {
        const fullUrl = `${url}?${params.toString()}`;
        const response = await fetch(fullUrl, {
          ...options,
          signal: controller.signal,
          headers: {
            ...(options.headers || {}),
            'User-Agent': USER_AGENT,
          },
        });

        clearTimeout(timeoutId);

        if (!response.ok) {
          const statusCode = response.status;
          let errorMessage = '';

          if (statusCode === 400) {
            try {
              errorMessage = await response.text();
            } catch (e) {
              errorMessage = 'Bad Request';
            }
            console.error(`❌ HTTP 400 Bad Request: ${errorMessage}`);
            throw new Error(`Bad Request: ${errorMessage}`);
          } else if (statusCode === 429) {
            const retryAfter = response.headers.get('Retry-After');
            let retryDelay = delay;
            let usedResetTime = false;

            let bodyText: string | undefined;
            let bodyJson: any | undefined;
            try {
              bodyText = await response.text();
              bodyJson = JSON.parse(bodyText);
            } catch (e) {
              bodyJson = undefined;
            }

            // This vibecoded-ass api puts it in the body, not the header -_-.
            if (bodyJson && typeof bodyJson === 'object' && bodyJson.resetTime) {
              const resetTime = new Date(bodyJson.resetTime);
              if (!isNaN(resetTime.getTime())) {
                retryDelay = Math.max(0, resetTime.getTime() - Date.now());
                usedResetTime = true;
                console.log(
                  `⏳ Rate limited (429). Server says reset at ${bodyJson.resetTime}. Using ${retryDelay}ms...`
                );
              }
            } else if (retryAfter) {
              const retryAfterNum = parseInt(retryAfter, 10);
              if (!isNaN(retryAfterNum)) {
                retryDelay = retryAfterNum * 1000;
                console.log(
                  `⏳ Rate limited (429). Server requested ${retryAfterNum}s delay. Using ${retryDelay}ms...`
                );
              } else {
                const retryDate = new Date(retryAfter);
                if (!isNaN(retryDate.getTime())) {
                  retryDelay = Math.max(0, retryDate.getTime() - Date.now());
                  console.log(
                    `⏳ Rate limited (429). Server requested delay until ${retryAfter}. Using ${retryDelay}ms...`
                  );
                } else {
                  console.log(
                    `⏳ Rate limited (429). Invalid Retry-After header: ${retryAfter}. Using default ${delay}ms...`
                  );
                }
              }
            } else {
              console.log(
                `⏳ Rate limited (429). No Retry-After header. Using exponential backoff starting at ${delay}ms...`
              );
            }

            await this.sleep(retryDelay);
            attempt++;
            delay = Math.min((usedResetTime || retryAfter ? retryDelay : delay) * 2, 30000);
            continue;
          } else if (statusCode >= 500) {
            console.log(`🔄 Server error (${statusCode}). Retrying in ${delay}ms...`);
            await this.sleep(delay);
            attempt++;
            delay = Math.min(delay * 2, 30000);
            continue;
          } else {
            try {
              errorMessage = await response.text();
            } catch (e) {
              errorMessage = `HTTP ${statusCode}`;
            }
            console.error(`❌ HTTP ${statusCode}: ${errorMessage}`);
            throw new Error(`HTTP ${statusCode}: ${errorMessage}`);
          }
        }

        return (await response.json()) as T;
      } catch (error: any) {
        clearTimeout(timeoutId);

        if (error.name === 'AbortError') {
          console.log(`⏰ Request timed out after ${this.timeout}ms. Retrying...`);
          await this.sleep(delay);
          attempt++;
          delay *= 2;
          continue;
        }

        const isRetryable =
          error.name === 'TypeError' ||
          /ECONNRESET|ECONNREFUSED|ENOTFOUND|network error|fetch failed/.test(error.message);
        if (attempt === maxRetries - 1 || !isRetryable) {
          console.error(
            `❌ ${isCreateGame ? 'Game creation failed' : 'Request failed'}: ${error.message || error}`
          );
          throw new Error(
            (isCreateGame ? 'Game creation failed: ' : 'Request failed: ') +
              (error.message || error)
          );
        }

        console.log(`🔄 Network error. Retrying in ${delay}ms...`);
        await this.sleep(delay);
        attempt++;
        delay = Math.min(delay * 2, 30000);
      }
    }
    throw new Error('Max retries exceeded');
  }

  private sleep(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async createGame(scenario: number, playerId: string, maxRetries: number = 60): Promise<GameData> {
    const url = `${this.baseUrl}/new-game`;
    const params = new URLSearchParams({ scenario: String(scenario), playerId: String(playerId) });
    const gameData = await this.fetchWithTimeoutAndRetry<GameData>(
      url,
      params,
      {},
      maxRetries,
      true
    );

    try {
      const constraintsFile = path.join(process.cwd(), 'gameHistory', 'lastAttributes.json');
      const constraintsData = {
        [scenario]: {
          constraints: gameData.constraints,
          attributeStatistics: gameData.attributeStatistics,
        },
      };

      let existingData = {};
      if (fs.existsSync(constraintsFile)) {
        try {
          existingData = JSON.parse(fs.readFileSync(constraintsFile, 'utf8'));
        } catch (e) {}
      }

      const mergedData = { ...existingData, ...constraintsData };
      fs.writeFileSync(constraintsFile, JSON.stringify(mergedData, null, 2));
      console.log(`💾 Saved constraints for scenario ${scenario} to ${constraintsFile}`);
    } catch (error) {
      console.warn(`⚠️ Failed to save constraints for scenario ${scenario}:`, error);
    }

    return gameData;
  }

  async makeDecision(gameId: string, personIndex: number, accept: boolean): Promise<GameResponse> {
    const url = `${this.baseUrl}/decide-and-next`;
    const params = new URLSearchParams({
      gameId,
      personIndex: String(personIndex),
      accept: String(accept),
    });

    const response = await this.fetchWithTimeoutAndRetry<GameResponse>(url, params, {}, 22);

    return response;
  }

  async getFirstPerson(gameId: string): Promise<GameResponse> {
    const url = `${this.baseUrl}/decide-and-next`;
    const params = new URLSearchParams({ gameId, personIndex: '0' });
    return this.fetchWithTimeoutAndRetry<GameResponse>(url, params, {}, 22);
  }

  parseConstraints(gameData: GameData): Constraint[] {
    return gameData.constraints.map(c => ({ attribute: c.attribute, minCount: c.minCount }));
  }
}
