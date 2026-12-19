export type EbookFormat = "epub" | "fb2" | "pdf" | "txt";

export type ScannedFile = {
  /** Абсолютний шлях. */
  path: string;
  /** Шлях відносно вхідного каталогу. */
  relPath: string;
  filename: string;
  extension: string;
  size: number;
  mtimeMs: number;
  sha256: string;
  /** Формат за розширенням (може не збігатися з вмістом). */
  extensionFormat: EbookFormat | null;
};

export type FormatDetection = {
  format: EbookFormat | null;
  /** Чи файл запакований у ZIP (EPUB, .fb2.zip). */
  zipped: boolean;
  /** Розширення не відповідає вмісту. */
  extensionMismatch: boolean;
  reason: string;
};

export type ContributorRole = "author" | "translator" | "editor" | "illustrator" | "foreword" | "other";

export type Contributor = {
  name: string;
  role: ContributorRole;
};

/** Нормалізовані метадані, вбудовані у файл (або знайдені в заголовку тексту). */
export type EmbeddedMetadata = {
  title: string | null;
  authors: string[];
  contributors: Contributor[];
  language: string | null;
  isbns: string[];
  identifiers: string[];
  publisher: string | null;
  year: number | null;
  series: string | null;
  seriesIndex: number | null;
  genres: string[];
  description: string | null;
  edition: string | null;
  cover: { href: string; mediaType: string | null } | null;
};

export type TextSectionKind = "title-page" | "copyright" | "toc" | "chapter" | "body";

export type TextSection = {
  kind: TextSectionKind;
  text: string;
  /** Звідки взято: назва файлу в EPUB, номер сторінки PDF тощо. */
  source?: string;
};

export type TextQuality = "good" | "poor" | "empty";

export type ExtractionResult = {
  format: EbookFormat;
  metadata: EmbeddedMetadata;
  /** Звідки взято метадані: opf, fb2-title-info, pdf-info, pdf-xmp, txt-header… */
  metadataSources: string[];
  sections: TextSection[];
  /** Обмежений нормалізований текст (сума секцій, не більше maxChars). */
  text: string;
  textQuality: TextQuality;
  /** ISBN, знайдені в тексті (копірайт-сторінка тощо). */
  textIsbns: string[];
  /** Бібліографічний опис зі звороту титулу ("Назва / Автор ; пер. …"). */
  imprint?: { title: string; authors: string[] } | null;
  warnings: string[];
  encoding?: string;
  pdf?: { pageCount: number; pagesRead: number; likelyScanned: boolean; ocrUsed: boolean };
  durationMs: number;
};

export type ReadOptions = {
  maxChars: number;
  pdfMaxPages: number;
  ocrEnabled: boolean;
  ocrLanguages: string;
  ocrMaxPages: number;
};

/** Спільний інтерфейс читачів форматів. */
export type EbookReader = (filePath: string, options: ReadOptions, detection: FormatDetection) => Promise<ExtractionResult>;

/** Результат AI-аналізу однієї книги (вже провалідований). */
export type AiAnalysis = {
  authors: string[];
  translators: string[];
  title: string | null;
  series: string | null;
  seriesNumber: number | null;
  volume: number | null;
  standalone: boolean | null;
  language: string | null;
  isbn: string | null;
  publisher: string | null;
  year: number | null;
  edition: string | null;
  confidence: number;
  evidence: {
    author: string | null;
    title: string | null;
    series: string | null;
  };
};

export type AiCallInfo = {
  model: string;
  durationMs: number;
  attempts: number;
  promptTokens: number | null;
  completionTokens: number | null;
};

export type CatalogRecord = {
  provider: "google-books" | "open-library";
  title: string;
  authors: string[];
  isbns: string[];
  publisher: string | null;
  year: number | null;
  language: string | null;
  series: string | null;
};

export type CatalogMatch = {
  record: CatalogRecord;
  score: number;
  query: string;
};

export type ConfidenceLevel = "HIGH" | "MEDIUM" | "LOW";

export type FieldSourceName = "embedded" | "imprint" | "ai" | "catalog" | "text" | "filename";

export type FieldCandidate = {
  source: FieldSourceName;
  value: string;
  weight: number;
};

/** Остаточно визначені бібліографічні дані. */
export type ResolvedBook = {
  authors: string[];
  title: string | null;
  series: string | null;
  seriesIndex: number | null;
  language: string | null;
  isbn: string | null;
  publisher: string | null;
  year: number | null;
  edition: string | null;
  translators: string[];
};

export type Verification = {
  book: ResolvedBook;
  score: number;
  level: ConfidenceLevel;
  authorScore: number;
  titleScore: number;
  /** Які джерела підтвердили автора й назву. */
  sources: { author: FieldSourceName[]; title: FieldSourceName[] };
  conflicts: string[];
  notes: string[];
};

export type BookStatus = "identified" | "review" | "error" | "skipped";

/** Повний запис про оброблений файл. */
export type BookRecord = {
  file: ScannedFile;
  detection: FormatDetection;
  extraction: ExtractionResult | null;
  ai: AiAnalysis | null;
  aiCall: AiCallInfo | null;
  aiError: string | null;
  catalog: CatalogMatch | null;
  verification: Verification | null;
  status: BookStatus;
  errors: string[];
  fromCache: boolean;
  timings: { extractionMs: number; inferenceMs: number; catalogMs: number };
};
