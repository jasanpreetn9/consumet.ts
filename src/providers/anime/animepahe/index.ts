import { CheerioAPI, load } from 'cheerio';

import {
  AnimeParser,
  IAnimeEpisode,
  IAnimeInfo,
  IAnimeResult,
  IEpisodeServer,
  ISearch,
  ISource,
  MediaFormat,
  MediaStatus,
  SubOrSub,
} from '../../../core';

/** AnimePahe's players are keyed by MyAnimeList id, so sources skip AnimePahe itself. */
const MEGAVID = 'https://megavid.buzz';
const MEGAPLAY = 'https://megaplay.buzz';

export type AnimePaheServer = 'Megavid' | 'Megaplay';

interface MegavidSource {
  status?: string;
  source?: string;
  type?: string;
  tracks?: { file: string; label?: string; kind?: string }[];
  chapters?: { title: string; start: number; end: number }[];
}

const STATUS: Record<string, MediaStatus> = {
  'Finished Airing': MediaStatus.COMPLETED,
  'Currently Airing': MediaStatus.ONGOING,
  'Not yet aired': MediaStatus.NOT_YET_AIRED,
};

/**
 * AnimePahe (animepahe.by). Scrapes the site for search, info and episodes.
 *
 * Streams come from the players AnimePahe embeds, which are keyed by
 * MyAnimeList id. `Megavid` (the default) returns a direct HLS stream;
 * `Megaplay` only returns an `embedURL` to show in an iframe.
 *
 * Anime ids are AnimePahe ids, e.g. `frieren-beyond-journeys-end-3f1qe5`. Episode
 * ids have the form `<malId>/<episode>`, e.g. `52991/1`.
 */
class AnimePahe extends AnimeParser {
  override readonly name = 'AnimePahe';
  protected override baseUrl = 'https://animepahe.by';
  protected override readonly isDubAvailableSeparately = true;

  /**
   * @param query Search query
   * @param page Page number (default: 1)
   */
  override search = async (query: string, page: number = 1): Promise<ISearch<IAnimeResult>> => {
    const { data } = await this.client.get(`${this.baseUrl}/filter`, { params: { keyword: query, page } });
    const $ = load(data);

    const seen = new Set<string>();
    const results = $('main a[href*="/watch/"]')
      .filter((_, el) => $(el).find('img').length > 0)
      .map((_, el): IAnimeResult | undefined => {
        const a = $(el);
        const id = this.animeIdFromUrl(a.attr('href'));
        if (!id || seen.has(id)) return undefined;
        seen.add(id);
        const img = a.find('img').first();
        return {
          id,
          title: img.attr('alt')?.trim() || a.text().replace(/\s+/g, ' ').trim(),
          url: `${this.baseUrl}/anime/${id}`,
          image: img.attr('data-src') || img.attr('src'),
        };
      })
      .get()
      .filter((result): result is IAnimeResult => !!result);

    const totalPages = Math.max(
      page,
      ...$('a[href*="page="]')
        .map((_, a) => Number(/[?&]page=(\d+)/.exec($(a).attr('href') ?? '')?.[1] ?? 0))
        .get(),
    );
    return { currentPage: page, hasNextPage: $('a[rel="next"]').length > 0, totalPages, results };
  };

  /**
   * @param animeId AnimePahe id from search results, e.g. `frieren-beyond-journeys-end-3f1qe5`
   */
  override fetchAnimeInfo = async (animeId: string): Promise<IAnimeInfo> => {
    const { data } = await this.client.get(`${this.baseUrl}/anime/${encodeURIComponent(animeId)}`);
    const $ = load(data);

    const malId = /myanimelist\.net\/anime\/(\d+)/.exec(data)?.[1];
    if (!malId) throw new Error(`[${this.name}] No MyAnimeList id on the page for '${animeId}'`);
    const anilistId = /anilist\.co\/anime\/(\d+)/.exec(data)?.[1];

    const field = (...labels: string[]) => this.infoField($, labels);
    const [season, year] = field('Season').split(/\s+/);
    const numbers = [
      ...new Set(
        [...data.matchAll(new RegExp(`/watch/${this.escape(animeId)}/ep-(\\d+)`, 'g'))].map(m =>
          Number(m[1]),
        ),
      ),
    ].sort((a, b) => a - b);

    const h1 = $('main h1').first();
    const poster = $('main img')
      .filter((_, img) => ($(img).attr('alt') ?? '').startsWith('Poster of'))
      .first();
    const summary =
      $('main [role="tabpanel"]').first().children().first().text().trim() ||
      $('meta[property="og:description"]').attr('content')?.trim();

    return {
      id: animeId,
      malId: Number(malId),
      anilistId: anilistId ? Number(anilistId) : undefined,
      title: h1.text().trim(),
      japaneseTitle: h1.next('p').text().trim() || undefined,
      synonyms: field('Synonyms', 'Also known as')
        .split(',')
        .map(name => name.trim())
        .filter(Boolean),
      url: `${this.baseUrl}/anime/${animeId}`,
      image: poster.attr('data-src') || poster.attr('src') || $('meta[property="og:image"]').attr('content'),
      description: summary || undefined,
      type: (field('Type') || undefined) as MediaFormat | undefined,
      status: STATUS[field('Status')] ?? MediaStatus.UNKNOWN,
      season: season?.toUpperCase() || undefined,
      releaseDate: year ?? (field('Aired') || undefined),
      studios: field('Studios', 'Studio')
        .split(',')
        .map(studio => studio.trim())
        .filter(Boolean),
      genres: [
        ...new Set(
          $('main a[href*="/genre/"]')
            .map((_, a) => $(a).text().trim())
            .get()
            .filter(Boolean),
        ),
      ],
      totalEpisodes: Number(field('Episodes', 'Episode')) || numbers.length,
      episodes: numbers.map((number): IAnimeEpisode => ({
        id: `${malId}/${number}`,
        number,
        url: `${this.baseUrl}/watch/${animeId}/ep-${number}`,
      })),
    };
  };

  /**
   * @param episodeId Episode id from `fetchAnimeInfo`, e.g. `52991/1`
   * @param subOrDub `sub` or `dub` (default: `sub`)
   */
  override fetchEpisodeServers = async (
    episodeId: string,
    subOrDub: SubOrSub = SubOrSub.SUB,
  ): Promise<IEpisodeServer[]> => {
    const { malId, episode } = this.parseEpisodeId(episodeId);
    const lang = subOrDub === SubOrSub.DUB ? 'dub' : 'sub';
    return [
      { name: 'Megavid', url: `${MEGAVID}/mal/${malId}/${episode}/${lang}` },
      { name: 'Megaplay', url: `${MEGAPLAY}/stream/mal/${malId}/${episode}/${lang}` },
    ];
  };

  /**
   * @param episodeId Episode id from `fetchAnimeInfo`, e.g. `52991/1`
   * @param server `Megavid` (direct HLS, default) or `Megaplay` (embed only)
   * @param subOrDub `sub` or `dub` (default: `sub`)
   */
  override fetchEpisodeSources = async (
    episodeId: string,
    server: AnimePaheServer = 'Megavid',
    subOrDub: SubOrSub = SubOrSub.SUB,
  ): Promise<ISource> => {
    const servers = await this.fetchEpisodeServers(episodeId, subOrDub);
    const player = servers.find(s => s.name === server)?.url;
    if (!player) throw new Error(`[${this.name}] Unknown server '${server}', expected Megavid or Megaplay`);

    if (server === 'Megaplay') return { sources: [], embedURL: player };

    // Megavid's default answer points at its own copy on a host that doesn't
    // resolve; its player then falls back to `?provider=1`, the upstream
    // stream on megavid.buzz. Ask for that directly, and read intro/outro
    // chapters from the default answer, which is the only one that has them.
    const request = { headers: { Referer: player, 'X-Requested-With': 'XMLHttpRequest' } };
    const [{ data }, { data: chapters }] = await Promise.all([
      this.client.get<MegavidSource>(`${player}/source`, { ...request, params: { provider: 1 } }),
      this.client.get<MegavidSource>(`${player}/source`, request),
    ]);
    if (!data?.source) throw new Error(`[${this.name}] Megavid returned no stream for episode ${episodeId}`);

    const chapter = (title: string) => {
      const found = [...(data.chapters ?? []), ...(chapters?.chapters ?? [])].find(
        c => c.title.toLowerCase() === title,
      );
      return found && found.end > 0 ? { start: found.start, end: found.end } : undefined;
    };

    return {
      // Playlists answer 403 without a megavid.buzz Referer.
      headers: { Referer: `${MEGAVID}/` },
      sources: [
        { url: data.source, quality: 'auto', isM3U8: data.type === 'hls' || data.type === undefined },
      ],
      subtitles: (data.tracks ?? [])
        .filter(track => track.kind !== 'thumbnails')
        .map(track => ({ url: track.file, lang: track.label ?? 'Unknown' })),
      intro: chapter('intro'),
      outro: chapter('outro'),
      embedURL: player,
    };
  };

  /** Value of a "<strong>Label:</strong> value" paragraph in the info block. */
  private infoField = ($: CheerioAPI, labels: string[]): string => {
    for (const label of labels) {
      const p = $('main p')
        .filter((_, el) => $(el).children('strong').first().text().trim() === `${label}:`)
        .first();
      if (p.length) return p.text().replace(`${label}:`, '').replace(/\s+/g, ' ').trim();
    }
    return '';
  };

  /** The anime id from a `/watch/<id>` or `/watch/<id>/ep-<n>` link. */
  private animeIdFromUrl = (href?: string): string | undefined => /\/watch\/([^/?#]+)/.exec(href ?? '')?.[1];

  private escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  private parseEpisodeId = (episodeId: string): { malId: string; episode: string } => {
    const [malId, episode] = episodeId.split('/');
    if (!/^\d+$/.test(malId ?? '') || !episode)
      throw new Error(`[${this.name}] Invalid episode id '${episodeId}', expected <malId>/<episode>`);
    return { malId, episode };
  };
}

export default AnimePahe;
