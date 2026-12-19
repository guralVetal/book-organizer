/**
 * Визначення кодування тексту: BOM → UTF-8 → оцінювання однобайтових кодувань
 * (кирилиця: windows-1251, koi8-u, cp866; латиниця: windows-1250, iso-8859-2, windows-1252).
 */

export type EncodingGuess = {
  encoding: string;
  bom: boolean;
  confidence: number;
};

const LEGACY_CANDIDATES = ["windows-1251", "koi8-u", "ibm866", "windows-1250", "iso-8859-2", "windows-1252"];

/** Відрізає неповну багатобайтову послідовність UTF-8 у кінці (файл читався не повністю). */
function trimIncompleteUtf8(buffer: Buffer): Buffer {
  for (let back = 1; back <= Math.min(3, buffer.length); back++) {
    const byte = buffer[buffer.length - back] ?? 0;

    if ((byte & 0xc0) === 0x80) continue; // байт продовження

    if ((byte & 0x80) === 0) return buffer; // ASCII

    const needed = (byte & 0xe0) === 0xc0 ? 2 : (byte & 0xf0) === 0xe0 ? 3 : (byte & 0xf8) === 0xf0 ? 4 : 1;
    return needed > back ? buffer.subarray(0, buffer.length - back) : buffer;
  }

  return buffer;
}

function isValidUtf8(buffer: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(trimIncompleteUtf8(buffer));
    return true;
  } catch {
    return false;
  }
}

export function utf16WithoutBom(buffer: Buffer): "utf-16le" | "utf-16be" | null {
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));

  if (sample.length < 32) return null;

  let evenZeros = 0;
  let oddZeros = 0;

  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) {
      if (i % 2 === 0) evenZeros++;
      else oddZeros++;
    }
  }

  const half = sample.length / 2;

  if (oddZeros > half * 0.3 && evenZeros < half * 0.05) return "utf-16le";
  if (evenZeros > half * 0.3 && oddZeros < half * 0.05) return "utf-16be";

  return null;
}

const CYRILLIC = /\p{Script=Cyrillic}/u;
const LATIN = /\p{Script=Latin}/u;

/** Оцінка правдоподібності декодованого тексту: більше — краще. */
export function plausibilityScore(text: string): number {
  let score = 0;

  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;

    if ((code >= 0x80 && code <= 0x9f) || code === 0xfffd) score -= 10;
    else if (code >= 0x2500 && code <= 0x259f) score -= 3; // псевдографіка — типовий наслідок cp866/koi8
  }

  for (const word of text.split(/[^\p{L}]+/u)) {
    if (word.length < 2) continue;

    let cyr = 0;
    let lat = 0;
    let latExt = 0;

    for (const char of word) {
      if (CYRILLIC.test(char)) cyr++;
      else if (LATIN.test(char)) {
        lat++;

        if (char > "\u007f") latExt++;
      }
    }

    if (cyr && lat) {
      score -= 5; // змішані алфавіти в одному слові
      continue;
    }

    // Регістр: нормальні слова — "слово", "Слово", "СЛОВО". Інвертований регістр — ознака koi8↔1251.
    const rest = word.slice(1);
    const normalCase = rest === rest.toLowerCase() || word === word.toUpperCase();

    if (!normalCase) {
      score -= 2;
      continue;
    }

    if (lat && latExt / lat > 0.4) {
      score -= 2; // майже самі літери з діакритикою — кирилиця, прочитана як латиниця
      continue;
    }

    score += word === word.toUpperCase() && word.length > 1 ? 1 : 2;
  }

  // Символи-«сміття» всередині слів: "Ä¹" тощо (латиниця, прочитана не тим кодуванням).
  for (const match of text.matchAll(/\p{L}[^\p{L}\p{N}\s.,;:!?'"«»()\-–—…/\\[\]]+\p{L}/gu)) {
    score -= 3 * Math.min(match[0].length - 2, 3);
  }

  return score;
}

export function detectEncoding(buffer: Buffer): EncodingGuess {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return { encoding: "utf-8", bom: true, confidence: 1 };
  }

  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return { encoding: "utf-16le", bom: true, confidence: 1 };
  }

  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return { encoding: "utf-16be", bom: true, confidence: 1 };
  }

  const utf16 = utf16WithoutBom(buffer);

  if (utf16) return { encoding: utf16, bom: false, confidence: 0.8 };

  if (isValidUtf8(buffer)) {
    const ascii = buffer.every((byte) => byte < 0x80);
    return { encoding: "utf-8", bom: false, confidence: ascii ? 0.9 : 0.99 };
  }

  const sample = buffer.subarray(0, Math.min(buffer.length, 65536));
  const scored = LEGACY_CANDIDATES.map((encoding) => ({
    encoding,
    score: plausibilityScore(new TextDecoder(encoding).decode(sample)),
  }));

  // Стабільне сортування: за рівних оцінок перемагає раніший кандидат.
  scored.sort((a, b) => b.score - a.score);

  const [best, second] = scored;

  if (!best) return { encoding: "windows-1251", bom: false, confidence: 0 };

  const margin = second ? best.score - second.score : best.score;
  const confidence = best.score <= 0 ? 0.2 : Math.min(0.95, 0.5 + margin / Math.max(Math.abs(best.score), 1));

  return { encoding: best.encoding, bom: false, confidence };
}

/** Декодує буфер у рядок, прибираючи BOM та неповний символ у кінці. */
export function decodeBuffer(buffer: Buffer, guess: EncodingGuess = detectEncoding(buffer)): string {
  let data = buffer;

  if (guess.bom) {
    data = buffer.subarray(guess.encoding === "utf-8" ? 3 : 2);
  }

  if (guess.encoding === "utf-8") data = trimIncompleteUtf8(data);
  if (guess.encoding.startsWith("utf-16") && data.length % 2) data = data.subarray(0, data.length - 1);

  try {
    return new TextDecoder(guess.encoding).decode(data);
  } catch {
    return new TextDecoder("utf-8").decode(data);
  }
}

/** Повертає назву кодування, підтримувану TextDecoder, або null. */
export function supportedEncoding(label: string | null): string | null {
  if (!label) return null;

  try {
    return new TextDecoder(label).encoding;
  } catch {
    return null;
  }
}
