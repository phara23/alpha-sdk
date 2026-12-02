import * as algosdk from 'algosdk';
import type { AlphaClientConfig, AlphaLpRewards, Market, MarketGlobalState, MarketOption } from '../types.js';
import { createApiPageError } from '../utils/api.js';
import { decodeGlobalState } from '../utils/state.js';
import { DEFAULT_API_BASE_URL, DEFAULT_MARKET_CREATOR_ADDRESS } from '../constants.js';

const REWARD_MARKETS_PAGE_LIMIT = 300;

/** Normalize a timestamp to seconds. If > 10 billion, assume milliseconds and convert. */
const toSeconds = (ts: number): number => ts > 10_000_000_000 ? Math.floor(ts / 1000) : ts;

const normalizeApiOption = (option: Record<string, unknown>): MarketOption => ({
  ...(option as MarketOption),
  title: String(option.title ?? option.label ?? option.topic ?? ''),
  yesProb: Number(option.yesProb ?? 0),
  noProb: Number(option.noProb ?? 0),
});

const normalizeApiMarket = (m: Record<string, unknown>): Market => {
  const options = Array.isArray(m.options)
    ? m.options.map((option) => normalizeApiOption(option as Record<string, unknown>))
    : undefined;

  return {
    ...(m as Market),
    title: String(m.title ?? m.topic ?? ''),
    endTs: m.endTs ? toSeconds(Number(m.endTs)) : 0,
    source: 'api' as const,
    ...(options ? { options } : {}),
  };
};

const isMultiOptionParentStub = (market: Record<string, unknown>): boolean =>
  !market.marketAppId &&
  !(Array.isArray(market.options) && market.options.length > 0);

const fetchLiveMarketById = async (
  config: AlphaClientConfig,
  marketId: string,
): Promise<Market | null> => {
  const baseUrl = config.apiBaseUrl ?? DEFAULT_API_BASE_URL;
  const response = await fetch(`${baseUrl}/get-live-markets`, {
    headers: { 'x-api-key': config.apiKey! },
  });

  if (!response.ok) return null;

  const data = await response.json();
  const markets = Array.isArray(data) ? data : data.markets ?? [];
  const match = markets.find((market: Record<string, unknown>) => market.id === marketId);
  return match ? normalizeApiMarket(match) : null;
};

/**
 * Groups multi-choice option markets under parent markets.
 *
 * Multi-choice options have titles in the format "Parent Title : Option Name".
 * Binary markets (no " : " in title) are returned as-is.
 * Multi-choice options are grouped into a single parent Market entry with an `options` array.
 */
const groupMultiChoiceMarkets = (flatMarkets: Market[]): Market[] => {
  const parentMap = new Map<string, Market>();
  const result: Market[] = [];

  for (const m of flatMarkets) {
    const separatorIdx = m.title.lastIndexOf(' : ');
    if (separatorIdx === -1) {
      // Binary market -- no grouping needed
      result.push(m);
      continue;
    }

    const parentTitle = m.title.substring(0, separatorIdx).trim();
    const optionTitle = m.title.substring(separatorIdx + 3).trim();

    let parent = parentMap.get(parentTitle);
    if (!parent) {
      // Create parent entry using the first option's metadata
      parent = {
        id: `group:${parentTitle}`,
        title: parentTitle,
        marketAppId: m.marketAppId, // Use first option's app ID as the parent's
        yesAssetId: 0,
        noAssetId: 0,
        endTs: m.endTs,
        isResolved: m.isResolved,
        isLive: m.isLive,
        feeBase: m.feeBase,
        source: 'onchain',
        options: [],
      };
      parentMap.set(parentTitle, parent);
      result.push(parent);
    }

    parent.options!.push({
      id: m.id,
      title: optionTitle,
      marketAppId: m.marketAppId,
      yesAssetId: m.yesAssetId,
      noAssetId: m.noAssetId,
      yesProb: 0,
      noProb: 0,
    });
  }

  return result;
};

// ============================================
// On-chain market discovery (no API key needed)
// ============================================

/**
 * Fetches all live, tradeable markets directly from the Algorand blockchain.
 *
 * Discovers markets by looking up all applications created by the market creator
 * address, then reading their global state. No API key required.
 *
 * @param config - Alpha client config
 * @param options - Optional filters
 * @returns Array of live markets
 */
export const getMarketsOnChain = async (
  config: AlphaClientConfig,
  options?: { activeOnly?: boolean },
): Promise<Market[]> => {
  const creatorAddress = config.marketCreatorAddress ?? DEFAULT_MARKET_CREATOR_ADDRESS;
  const activeOnly = options?.activeOnly ?? true;

  // Paginate through all created applications
  const allApps: any[] = [];
  let nextToken: string | undefined;
  let hasMore = true;

  while (hasMore) {
    let query = config.indexerClient.lookupAccountCreatedApplications(creatorAddress).limit(100);
    if (nextToken) {
      query = query.nextToken(nextToken);
    }
    const response: any = await query.do();

    if (response.applications?.length) {
      allApps.push(...response.applications);
    }

    // v3: response.nextToken, v2 fallback: response['next-token']
    const token = response.nextToken ?? response['next-token'];
    if (token) {
      nextToken = token;
    } else {
      hasMore = false;
    }
  }

  // Filter out deleted apps and decode global state
  const flatMarkets: Market[] = [];
  for (const app of allApps) {
    if (app.deleted) continue;

    // v3: app.params?.globalState, v2 fallback: app.params?.['global-state']
    const rawState = app.params?.globalState ?? app.params?.['global-state'];
    if (!rawState) continue;

    const state = decodeGlobalState(rawState) as MarketGlobalState;

    // Skip non-activated markets (no YES/NO tokens yet)
    if (activeOnly && !state.is_activated) continue;

    // Skip already resolved markets if activeOnly
    if (activeOnly && state.is_resolved) continue;

    // Skip markets past their resolution time (expired but not yet resolved)
    if (activeOnly && state.resolution_time && state.resolution_time < Math.floor(Date.now() / 1000)) continue;

    const appId = Number(app.id);

    flatMarkets.push({
      id: String(appId),
      title: state.title || '',
      marketAppId: appId,
      yesAssetId: state.yes_asset_id || 0,
      noAssetId: state.no_asset_id || 0,
      endTs: state.resolution_time || 0,
      isResolved: !!state.is_resolved,
      isLive: !!state.is_activated && !state.is_resolved,
      feeBase: state.fee_base_percent,
      source: 'onchain',
    });
  }

  // Group multi-choice options under parent markets.
  // Multi-choice titles use the format "Parent Title : Option Name"
  return groupMultiChoiceMarkets(flatMarkets);
};

/**
 * Fetches a single market by its app ID directly from the Algorand blockchain.
 *
 * @param config - Alpha client config
 * @param marketAppId - The market app ID (number or string)
 * @returns The market data, or null if not found
 */
export const getMarketOnChain = async (
  config: AlphaClientConfig,
  marketAppId: number | string,
): Promise<Market | null> => {
  try {
    const appId = typeof marketAppId === 'string' ? Number(marketAppId) : marketAppId;
    const appInfo: any = await config.algodClient.getApplicationByID(appId).do();
    // v3: appInfo.params.globalState, v2 fallback: appInfo.params?.['global-state']
    const rawState = appInfo.params?.globalState ?? appInfo.params?.['global-state'] ?? [];
    const state = decodeGlobalState(rawState) as MarketGlobalState;

    return {
      id: String(appId),
      title: state.title || '',
      marketAppId: appId,
      yesAssetId: state.yes_asset_id || 0,
      noAssetId: state.no_asset_id || 0,
      endTs: state.resolution_time || 0,
      isResolved: !!state.is_resolved,
      isLive: !!state.is_activated && !state.is_resolved,
      feeBase: state.fee_base_percent,
      source: 'onchain',
    };
  } catch {
    return null;
  }
};

// ============================================
// API-based market fetching (requires API key)
// ============================================

/**
 * Fetches all live, tradeable markets from the Alpha REST API.
 *
 * Fetches the full live market set in a single request. Requires an API key.
 * Returns richer data than on-chain lookup (images, categories, volume, probabilities).
 *
 * @param config - Alpha client config
 * @returns Array of live markets
 */
export const getLiveMarketsFromApi = async (config: AlphaClientConfig): Promise<Market[]> => {
  if (!config.apiKey) {
    throw new Error('apiKey is required for API-based market fetching. Use getMarketsOnChain() instead, or retrieve an API key from the Alpha Arcade platform via the Account page and pass it to the client.');
  }

  const baseUrl = config.apiBaseUrl ?? DEFAULT_API_BASE_URL;
  const url = `${baseUrl}/get-live-markets`;
  const response = await fetch(url, { headers: { 'x-api-key': config.apiKey } });

  if (!response.ok) {
    throw new Error(`Alpha API error: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();

  if (Array.isArray(data)) {
    return data.map(normalizeApiMarket);
  }

  if (data.markets) {
    return data.markets.map(normalizeApiMarket);
  }

  return [];
};

/**
 * Fetches a single market by its ID from the Alpha REST API.
 * Requires an API key.
 *
 * @param config - Alpha client config
 * @param marketId - The market ID
 * @returns The market data, or null if not found
 */
export const getMarketFromApi = async (
  config: AlphaClientConfig,
  marketId: string,
): Promise<Market | null> => {
  if (!config.apiKey) {
    throw new Error('apiKey is required for API-based market fetching. Use getMarketOnChain() instead, or retrieve an API key from the Alpha Arcade platform via the Account page and pass it to the client.');
  }

  const baseUrl = config.apiBaseUrl ?? DEFAULT_API_BASE_URL;
  const url = `${baseUrl}/get-market?marketId=${encodeURIComponent(marketId)}`;
  const response = await fetch(url, { headers: { 'x-api-key': config.apiKey } });

  if (!response.ok) {
    if (response.status === 404) return null;
    throw new Error(`Alpha API error: ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  const rawMarket = data.market ?? data ?? null;
  if (!rawMarket) return null;

  let market = normalizeApiMarket(rawMarket);
  if (isMultiOptionParentStub(rawMarket)) {
    const enriched = await fetchLiveMarketById(config, marketId);
    if (enriched) market = enriched;
  }

  return market;
};

type RewardedMarketLike = {
  alphaLpRewards?: AlphaLpRewards;
  totalRewards?: number;
  totalPregameRewards?: number;
  options?: Array<{
    alphaLpRewards?: AlphaLpRewards;
    totalRewards?: number;
    totalPregameRewards?: number;
  }>;
};

const hasAlphaRewards = (market: RewardedMarketLike): boolean => [market.alphaLpRewards?.dailyMicro, market.alphaLpRewards?.pregameDailyMicro, market.alphaLpRewards?.inGameMicro].some(amount => (amount || 0) > 0);

const hasRewardLiquidity = (market: RewardedMarketLike): boolean => {
  if ((market.totalRewards ?? 0) > 0 || (market.totalPregameRewards ?? 0) > 0 || hasAlphaRewards(market)) {
    return true;
  }

  return (market.options ?? []).some((option) => (
    (option.totalRewards ?? 0) > 0 || (option.totalPregameRewards ?? 0) > 0 || hasAlphaRewards(option)
  ));
};

/**
 * Fetches markets with USDC or ALPHA pools, including rewarded child outcomes.
 * Requires an API key; no wallet, signer, or mnemonic is needed for this read.
 * ALPHA amounts use micro-ALPHA. Pool sizes are not personal earnings estimates.
 *
 * @param config - Alpha client config
 * @returns The reward markets
 */
export const getRewardMarkets = async (
  config: Pick<AlphaClientConfig, 'apiKey' | 'apiBaseUrl'>,
): Promise<Market[]> => {
  if (!config.apiKey) {
    throw new Error('apiKey is required for API-based market fetching. Retrieve an API key from the Alpha Arcade platform via the Account page and pass it to the client.');
  }

  const baseUrl = config.apiBaseUrl ?? DEFAULT_API_BASE_URL;
  const path = '/get-live-markets-cached';
  const markets: Market[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let page = 0;

  do {
    page += 1;
    const queryParams = new URLSearchParams({ limit: String(REWARD_MARKETS_PAGE_LIMIT) });
    if (cursor) queryParams.set('lastEvaluatedKey', cursor);

    const url = `${baseUrl}${path}?${queryParams.toString()}`;
    const response = await fetch(url, { headers: { 'x-api-key': config.apiKey } });

    if (!response.ok) {
      throw await createApiPageError(response, path, page, config.apiKey);
    }

    const data = await response.json();
    const pageMarkets = Array.isArray(data) ? data : data.markets;
    if (Array.isArray(pageMarkets)) {
      markets.push(...pageMarkets.map(normalizeApiMarket));
    }

    cursor = !Array.isArray(data) && typeof data.lastEvaluatedKey === 'string'
      ? data.lastEvaluatedKey
      : undefined;
    if (cursor) {
      if (seenCursors.has(cursor)) {
        throw new Error(`Alpha API pagination error on ${path} (page ${page}): repeated lastEvaluatedKey`);
      }
      seenCursors.add(cursor);
    }
  } while (cursor);

  return markets.filter((market) => hasRewardLiquidity(market));
};

// ============================================
// Smart defaults (on-chain first, API if key provided)
// ============================================

/**
 * Fetches all live markets. Uses the API if an apiKey is configured, otherwise falls back to on-chain discovery.
 *
 * @param config - Alpha client config
 * @returns Array of live markets
 */
export const getLiveMarkets = async (config: AlphaClientConfig): Promise<Market[]> => {
  if (config.apiKey) {
    return getLiveMarketsFromApi(config);
  }
  return getMarketsOnChain(config);
};

/**
 * Fetches a single market by ID. Uses the API if an apiKey is configured, otherwise reads from chain.
 *
 * @param config - Alpha client config
 * @param marketId - The market ID (UUID for API, app ID string for on-chain)
 * @returns The market data, or null if not found
 */
export const getMarket = async (
  config: AlphaClientConfig,
  marketId: string,
): Promise<Market | null> => {
  if (config.apiKey) {
    return getMarketFromApi(config, marketId);
  }
  return getMarketOnChain(config, marketId);
};
