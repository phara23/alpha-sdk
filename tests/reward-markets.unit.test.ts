import { afterEach, describe, expect, it, vi } from 'vitest';

import { getRewardMarkets } from '../src/modules/markets.js';

describe('getRewardMarkets', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('includes top-level, pregame, and grouped option reward markets', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [
        {
          id: 'classic-reward',
          title: 'Classic reward market',
          marketAppId: 1,
          yesAssetId: 11,
          noAssetId: 12,
          endTs: 1774323000000,
          totalRewards: 5_000_000,
        },
        {
          id: 'pregame-reward',
          title: 'Spread reward market',
          marketAppId: 2,
          yesAssetId: 21,
          noAssetId: 22,
          endTs: 1774323000000,
          totalRewards: 0,
          totalPregameRewards: 5_000_000,
        },
        {
          id: 'grouped-parent',
          title: 'Grouped reward market',
          marketAppId: 3,
          yesAssetId: 31,
          noAssetId: 32,
          endTs: 1774323000000,
          totalRewards: 0,
          options: [
            {
              id: 'grouped-child',
              title: 'Child option',
              marketAppId: 33,
              yesAssetId: 331,
              noAssetId: 332,
              yesProb: 0,
              noProb: 0,
              totalRewards: 7_500_000,
            },
          ],
        },
        {
          id: 'no-reward',
          title: 'No reward market',
          marketAppId: 4,
          yesAssetId: 41,
          noAssetId: 42,
          endTs: 1774323000000,
          totalRewards: 0,
          totalPregameRewards: 0,
        },
      ],
    });

    vi.stubGlobal('fetch', fetchMock);

    const markets = await getRewardMarkets({
      apiKey: 'test-api-key',
      apiBaseUrl: 'https://example.com/api',
    });

    expect(markets.map((market) => market.id)).toEqual([
      'classic-reward',
      'pregame-reward',
      'grouped-parent',
    ]);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/api/get-live-markets-cached?limit=300',
      { headers: { 'x-api-key': 'test-api-key' } },
    );
  });

  it('follows cursors after short and empty pages', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          markets: [
            {
              id: 'first-page-reward',
              title: 'First page reward market',
              marketAppId: 1,
              yesAssetId: 11,
              noAssetId: 12,
              endTs: 1774323000000,
              totalRewards: 5_000_000,
            },
          ],
          lastEvaluatedKey: 'next-page',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          markets: [],
          lastEvaluatedKey: 'final-page',
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          markets: [
            {
              id: 'final-page-reward',
              title: 'Final page reward market',
              marketAppId: 2,
              yesAssetId: 21,
              noAssetId: 22,
              endTs: 1774323000000,
              totalPregameRewards: 5_000_000,
            },
          ],
        }),
      });

    vi.stubGlobal('fetch', fetchMock);

    const markets = await getRewardMarkets({
      apiKey: 'test-api-key',
      apiBaseUrl: 'https://example.com/api',
    });

    expect(markets.map((market) => market.id)).toEqual([
      'first-page-reward',
      'final-page-reward',
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'https://example.com/api/get-live-markets-cached?limit=300&lastEvaluatedKey=next-page',
      { headers: { 'x-api-key': 'test-api-key' } },
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      'https://example.com/api/get-live-markets-cached?limit=300&lastEvaluatedKey=final-page',
      { headers: { 'x-api-key': 'test-api-key' } },
    );
  });

  it('reports a 502 with the endpoint, page, and a truncated response body', async () => {
    const apiKey = 'test-api-key';
    const responseDetail = 'Response size exceeded the upstream limit. ';
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`${apiKey}: ${responseDetail.repeat(200)}`));
      },
      cancel,
    });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ markets: [], lastEvaluatedKey: 'next-page' }))
      .mockResolvedValueOnce(new Response(body, {
        status: 502,
        statusText: 'Bad Gateway',
      }));
    vi.stubGlobal('fetch', fetchMock);

    const snippet = `[redacted]: ${responseDetail.repeat(6)}`.slice(0, 200);
    await expect(getRewardMarkets({ apiKey, apiBaseUrl: 'https://example.com/api' }))
      .rejects.toThrow(new Error(`Alpha API error 502 Bad Gateway on /get-live-markets-cached (page 2): ${snippet}`));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledOnce();
  }, 2_000);

  it('redacts configured, trimmed, and percent-encoded API keys from error text', async () => {
    const apiKey = ' \ttest/key? \t';
    const trimmedKey = apiKey.trim();
    const keyForms = [apiKey, trimmedKey, encodeURIComponent(apiKey), encodeURIComponent(trimmedKey)];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(`Reflected: ${keyForms.join(', ')}`, {
      status: 502,
      statusText: `Bad Gateway (${keyForms.join(', ')})`,
    })));

    const result = getRewardMarkets({ apiKey, apiBaseUrl: 'https://example.com/api' });
    const redacted = '[redacted], [redacted], [redacted], [redacted]';
    await expect(result).rejects.toMatchObject({
      message: `Alpha API error 502 Bad Gateway (${redacted}) on /get-live-markets-cached (page 1): Reflected: ${redacted}`,
    });
    for (const keyForm of keyForms) {
      await expect(result).rejects.not.toThrow(keyForm);
    }
  });

  it('reports the HTTP error promptly when the response body stalls', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('Incomplete body'));
      },
      cancel,
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, {
      status: 502,
      statusText: 'Bad Gateway',
    })));

    await expect(getRewardMarkets({ apiKey: 'test-api-key', apiBaseUrl: 'https://example.com/api' }))
      .rejects.toMatchObject({ message: 'Alpha API error 502 Bad Gateway on /get-live-markets-cached (page 1)' });
    expect(cancel).toHaveBeenCalledOnce();
  }, 2_000);

  it('throws when the API repeats a pagination cursor', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ markets: [], lastEvaluatedKey: 'next-page' }))
      .mockResolvedValueOnce(Response.json({ markets: [], lastEvaluatedKey: 'next-page' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(getRewardMarkets({ apiKey: 'test-api-key', apiBaseUrl: 'https://example.com/api' }))
      .rejects.toThrow('Alpha API pagination error on /get-live-markets-cached (page 2): repeated lastEvaluatedKey');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
