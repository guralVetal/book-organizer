import type { CatalogRecord } from "../types.ts";
import { normalizeIsbn } from "../utils/isbn.ts";
import { cleanValue } from "../utils/text.ts";
import { normalizeLanguage, parseYear } from "../extractors/common.ts";


export type CatalogQuery = { isbn: string | null; title: string | null; author: string | null };

export interface CatalogProvider {
  readonly name: CatalogRecord["provider"];
  search(query: CatalogQuery, signal: AbortSignal): Promise<CatalogRecord[]>;
}

export class CatalogHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "CatalogHttpError";
  }
}

const USER_AGENT = "TextBookOrganizer/1.0 (local book organizer)";

async function getJson(fetchImpl: typeof fetch, url: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetchImpl(url, { headers: { Accept: "application/json", "User-Agent": USER_AGENT }, signal });

  if (!response.ok) {
    throw new CatalogHttpError(`HTTP ${response.status}`, response.status);
  }

  return response.json();
}

type GoogleVolume = {
  volumeInfo?: {
    title?: string;
    subtitle?: string;
    authors?: string[];
    publisher?: string;
    publishedDate?: string;
    language?: string;
    industryIdentifiers?: Array<{ type?: string; identifier?: string }>;
    seriesInfo?: { bookDisplayNumber?: string };
  };
};

export class GoogleBooksProvider implements CatalogProvider {
  readonly name = "google-books" as const;

  constructor(
    private readonly apiKey: string | null,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async search(query: CatalogQuery, signal: AbortSignal): Promise<CatalogRecord[]> {
    const terms = query.isbn
      ? `isbn:${query.isbn}`
      : [query.title ? `intitle:"${query.title}"` : "", query.author ? `inauthor:"${query.author}"` : ""].filter(Boolean).join("+");

    if (!terms) return [];

    const params = new URLSearchParams({ q: terms, maxResults: "5", printType: "books" });

    if (this.apiKey) params.set("key", this.apiKey);

    const data = (await getJson(this.fetchImpl, `https://www.googleapis.com/books/v1/volumes?${params}`, signal)) as { items?: GoogleVolume[] };

    return (data.items ?? [])
      .map((item): CatalogRecord | null => {
        const info = item.volumeInfo;
        const title = cleanValue(info?.title);

        if (!info || !title) return null;

        return {
          provider: this.name,
          title,
          authors: (info.authors ?? []).map((author) => cleanValue(author)).filter((author): author is string => !!author),
          isbns: withQueryIsbn(query, (info.industryIdentifiers ?? []).map((id) => normalizeIsbn(id.identifier))),
          publisher: cleanValue(info.publisher),
          year: parseYear(info.publishedDate),
          language: normalizeLanguage(info.language),
          series: null,
        };
      })
      .filter((record): record is CatalogRecord => record !== null);
  }
}

type OpenLibraryDoc = {
  title?: string;
  author_name?: string[];
  isbn?: string[];
  publisher?: string[];
  first_publish_year?: number;
  language?: string[];
  series?: string[];
};

export class OpenLibraryProvider implements CatalogProvider {
  readonly name = "open-library" as const;

  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async search(query: CatalogQuery, signal: AbortSignal): Promise<CatalogRecord[]> {
    const params = new URLSearchParams({ limit: "5", fields: "title,author_name,isbn,publisher,first_publish_year,language,series" });

    if (query.isbn) {
      params.set("isbn", query.isbn);
    } else if (query.title) {
      params.set("title", query.title);

      if (query.author) params.set("author", query.author);
    } else {
      return [];
    }

    const data = (await getJson(this.fetchImpl, `https://openlibrary.org/search.json?${params}`, signal)) as { docs?: OpenLibraryDoc[] };

    return (data.docs ?? [])
      .map((doc): CatalogRecord | null => {
        const title = cleanValue(doc.title);

        if (!title) return null;

        return {
          provider: this.name,
          title,
          authors: (doc.author_name ?? []).map((author) => cleanValue(author)).filter((author): author is string => !!author),
          isbns: withQueryIsbn(query, (doc.isbn ?? []).slice(0, 20).map((isbn) => normalizeIsbn(isbn))),
          publisher: cleanValue(doc.publisher?.[0]),
          year: doc.first_publish_year ?? null,
          language: normalizeLanguage(doc.language?.[0]),
          series: cleanValue(doc.series?.[0]),
        };
      })
      .filter((record): record is CatalogRecord => record !== null);
  }
}

/** Пошук за ISBN повертає лише записи з цим ISBN, навіть якщо провайдер не перелічив його серед перших. */
function withQueryIsbn(query: CatalogQuery, isbns: Array<string | null>): string[] {
  const result = isbns.filter((isbn): isbn is string => !!isbn);

  if (query.isbn && !result.includes(query.isbn)) result.unshift(query.isbn);

  return result;
}
