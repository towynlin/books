/**
 * Automatic fiction/nonfiction categorization from Open Library metadata.
 *
 * One Open Library search request per book returns its work-level library
 * classifications (Dewey Decimal, Library of Congress) and subject headings.
 * Classifications are strong evidence; subjects are weaker. Books whose
 * evidence is missing or ambiguous (poetry, drama, mixed signals) stay
 * uncategorized rather than being forced into one bucket.
 *
 * Caching follows the enrichment convention: category_fetched_at is stamped
 * when a lookup completes (even if it found nothing usable — don't retry);
 * transient errors leave it NULL so a later run retries.
 */

import { query } from '../db';
import { OPEN_LIBRARY_HEADERS } from './openLibraryHeaders';

export type BookCategory = 'fiction' | 'nonfiction';

const FETCH_TIMEOUT_MS = 8000;
// Pause between Open Library requests in a bulk run (API etiquette)
const REQUEST_SPACING_MS = 400;
const RETRY_DELAY_MS = 2000;
const SEARCH_FIELDS = 'key,title,ddc,lcc,subject,editions,editions.title';

export interface CategorySignals {
  ddc?: string[];
  lcc?: string[];
  subject?: string[];
}

/**
 * A classification vote: fiction, nonfiction, or 'other' — literature that is
 * neither (poetry, drama) or a class too mixed to call. null = not a vote.
 */
export type Vote = BookCategory | 'other';

/**
 * Dewey Decimal: the 800s are literature, where the third digit is the form
 * (8x3 = fiction, 8x1 = poetry, 8x2 = drama, 8x4 = essays). For 890–899
 * ("other languages") the form digit moves after the decimal point
 * (891.73 = Russian fiction). Everything outside the 800s is nonfiction,
 * except comics/graphic novels (741.5) and folk/fairy tales (398.2), which
 * are left out of the vote.
 */
export function classifyDdc(raw: string): Vote | null {
  const value = raw.replace(/[[\]/']/g, '').trim();
  if (/^fic/i.test(value)) return 'fiction';

  const match = value.match(/^(\d{3})(?:\.(\d+))?/);
  if (!match) return null;

  const whole = parseInt(match[1], 10);
  const decimals = match[2] ?? '';

  if (value.startsWith('741.5') || value.startsWith('398.2')) return null;
  if (whole < 800 || whole > 899) return 'nonfiction';
  if (whole < 810) return 'nonfiction'; // literary theory, rhetoric, criticism

  const form = whole >= 890 ? decimals[1] : String(whole % 10);
  if (form === '3') return 'fiction';
  if (form === '4') return 'nonfiction';
  return 'other'; // poetry, drama, speeches, letters, satire, miscellany
}

/**
 * Library of Congress. PZ is fiction. The rest of P (language and
 * literature) shelves each author's novels, poems and plays together under
 * the author's cutter, so it votes 'other' — except that a second cutter
 * starting with Z marks works *about* the author (biography, memoir,
 * criticism), which is nonfiction: Didion's memoir is PS3554.I33 Z63.
 * Every other class letter is nonfiction. Open Library normalizes call
 * numbers as "PS-3554.00000000.I33 Z63 2006"; values without a cutter
 * ("PS-0000.00000000") carry no information and are not a vote.
 */
export function classifyLcc(raw: string): Vote | null {
  const match = raw.trim().toUpperCase().match(/^([A-Z]{1,3})-?(\d+(?:\.\d+)?)?(.*)$/);
  if (!match) return null;
  const [, cls, , rest] = match;
  if (!cls.startsWith('P')) return 'nonfiction';
  if (cls.startsWith('PZ')) return 'fiction';

  const cutters = rest.match(/[A-Z]\d+/g) ?? [];
  if (cutters.length === 0) return null;
  if (cutters[1]?.startsWith('Z')) return 'nonfiction';
  return 'other';
}

/**
 * Subject headings. Library of Congress style: "Juvenile fiction" marks
 * children's fiction, while "Juvenile literature" marks children's
 * NONfiction. Criticism/study-guide subjects are ignored because they often
 * get merged onto the novels they discuss.
 */
export function classifySubject(raw: string): BookCategory | null {
  const s = raw.toLowerCase();
  if (/criticism|interpretation|study guide|study and teaching/.test(s)) return null;
  if (/\bnon-?fiction\b/.test(s)) return 'nonfiction';
  if (/\bfiction\b|\bnovels?\b|\bshort stories\b/.test(s)) return 'fiction';
  if (/\bjuvenile literature\b/.test(s)) return 'nonfiction';
  if (/\b(biography|autobiography|memoirs?)\b/.test(s)) return 'nonfiction';
  return null;
}

/**
 * Supermajority (≥ 2/3) of the votes, or null when there are none or they
 * are split. Open Library merges every edition's classification into the
 * work, so a stray value from one odd edition (a translation, a facsimile
 * filed under typography) must not decide on its own.
 */
export function majorityVote<T extends string>(votes: T[]): T | null {
  const counts = new Map<T, number>();
  for (const vote of votes) counts.set(vote, (counts.get(vote) ?? 0) + 1);
  for (const [vote, count] of counts) {
    if (count * 3 >= votes.length * 2) return vote;
  }
  return null;
}

const SUBJECT_RATIO = 3;

/**
 * Decide from the curated library classifications first, then subjects:
 * - Dewey mostly poetry/drama ('other') → undetermined, whatever else says.
 * - Dewey and LC agree, or only one decides → that answer.
 * - Dewey and LC disagree → the subjects break the tie (if they side with
 *   one of them), else undetermined. This happens systematically for
 *   literary authors' memoirs: Dewey shelves them with the author's fiction
 *   (813.54) while LC marks them as about the author (Z cutter).
 * - Neither decides → subject headings, if one side outnumbers the other
 *   at least 3 to 1.
 */
export function classifyFromSignals(signals: CategorySignals): BookCategory | null {
  const votes = <T>(values: string[] | undefined, classify: (v: string) => T | null): T[] =>
    [...new Set(values ?? [])].map(classify).filter((v): v is T => v !== null);

  const ddc = majorityVote(votes(signals.ddc, classifyDdc));
  if (ddc === 'other') return null;

  const lccVote = majorityVote(votes(signals.lcc, classifyLcc));
  const lcc = lccVote === 'other' ? null : lccVote;

  if (ddc && lcc && ddc === lcc) return ddc;
  if (!ddc !== !lcc) return ddc ?? lcc;

  const subjects = votes(signals.subject, classifySubject);
  const fiction = subjects.filter((v) => v === 'fiction').length;
  const nonfiction = subjects.length - fiction;
  let fromSubjects: BookCategory | null = null;
  if (fiction > 0 && fiction >= SUBJECT_RATIO * nonfiction) fromSubjects = 'fiction';
  if (nonfiction > 0 && nonfiction >= SUBJECT_RATIO * fiction) fromSubjects = 'nonfiction';

  // Here either both classifications disagree (subjects tie-break) or
  // neither decided (subjects alone)
  return fromSubjects;
}

/**
 * Normalize a title for matching search results: drop Goodreads series
 * suffixes "(Series, #1)", subtitles after ":", leading articles, and
 * punctuation.
 */
export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .split(':')[0]
    .replace(/^\s*(the|a|an)\s+/, '')
    .replace(/,\s*(the|a|an)\s*$/, '') // library style "Year of Magical Thinking, The"
    .replace(/[^a-z0-9]+/g, '');
}

export function titlesMatch(a: string, b: string): boolean {
  const x = normalizeTitle(a);
  const y = normalizeTitle(b);
  // Exact match only: prefix matching would accept "Dune Messiah" for "Dune"
  return x !== '' && x === y;
}

interface SearchDoc extends CategorySignals {
  key?: string;
  title?: string;
  /** The edition(s) that matched the query, e.g. an English translation */
  editions?: { docs?: Array<{ title?: string }> };
}

async function searchOpenLibrary(params: Record<string, string>): Promise<SearchDoc[]> {
  const url = new URL('https://openlibrary.org/search.json');
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set('fields', SEARCH_FIELDS);

  const response = await fetch(url, {
    headers: OPEN_LIBRARY_HEADERS,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Open Library search failed: ${response.status}`);
  }
  const body = (await response.json()) as { docs?: SearchDoc[] };
  return body.docs ?? [];
}

/**
 * Find the Open Library work for a book: by ISBN when available, otherwise
 * (or when the ISBN is unknown to Open Library) by title + author, accepting
 * only a result whose title actually matches — so a study guide or
 * anthology ranked first isn't mistaken for the book. Returns null when no
 * work is found; throws on network/API errors.
 */
export async function fetchCategorySignals(book: {
  title: string;
  author: string;
  isbn: string | null;
  isbn13: string | null;
}): Promise<CategorySignals | null> {
  const isbn = book.isbn13 || book.isbn;
  if (isbn) {
    const docs = await searchOpenLibrary({ isbn, limit: '1' });
    if (docs[0]) return docs[0];
  }

  // Free-text q= (unlike the fielded title=) also matches edition titles, so
  // translations are found under the original work ("海辺のカフカ" for
  // "Kafka on the Shore"). Search the main title only and the author's
  // surname only ("W.G. Sebald" is "W. G. Sebald" in Open Library).
  const docs = await searchOpenLibrary({
    q: book.title.replace(/\([^)]*\)/g, ' ').split(':')[0].trim(),
    author: book.author.trim().split(/\s+/).pop() ?? book.author,
    limit: '5',
  });
  return (
    docs.find((doc) =>
      [doc.title, ...(doc.editions?.docs ?? []).map((e) => e.title)].some(
        (title) => title && titlesMatch(title, book.title)
      )
    ) ?? null
  );
}

/**
 * Look up and store the category for one book. Never overwrites a category
 * that is already set (including one the user picked while this ran).
 * Returns the category found, or null if undetermined. Throws on transient
 * errors (and leaves category_fetched_at NULL so it is retried).
 */
export async function categorizeBook(
  book: { id: string; user_id: string; title: string; author: string; isbn: string | null; isbn13: string | null }
): Promise<BookCategory | null> {
  const signals = await fetchCategorySignals(book);
  const category = signals ? classifyFromSignals(signals) : null;

  await query(
    `UPDATE books
     SET category = COALESCE(category, $1::book_category),
         category_source = CASE WHEN category IS NULL AND $1::book_category IS NOT NULL
                                THEN 'auto' ELSE category_source END,
         category_fetched_at = NOW()
     WHERE id = $2 AND user_id = $3`,
    [category, book.id, book.user_id]
  );
  return category;
}

// ---------------------------------------------------------------------------
// Bulk job: one in-process run per user (production is a single process).

export interface AutoCategorizeStatus {
  running: boolean;
  pending: number;
  lastRun: {
    startedAt: string;
    finishedAt: string | null;
    fiction: number;
    nonfiction: number;
    undetermined: number;
    failed: number;
  } | null;
}

type RunState = NonNullable<AutoCategorizeStatus['lastRun']>;
const runs = new Map<string, { running: boolean; state: RunState }>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function countPendingBooks(userId: string): Promise<number> {
  const result = await query(
    `SELECT COUNT(*)::int AS count FROM books
     WHERE user_id = $1 AND category IS NULL AND category_fetched_at IS NULL`,
    [userId]
  );
  return result.rows[0].count;
}

async function runAutoCategorize(userId: string, state: RunState): Promise<void> {
  const failedIds: string[] = [];
  for (;;) {
    const next = await query(
      `SELECT id, user_id, title, author, isbn, isbn13 FROM books
       WHERE user_id = $1 AND category IS NULL AND category_fetched_at IS NULL
         AND NOT (id = ANY($2::uuid[]))
       ORDER BY date_added DESC
       LIMIT 1`,
      [userId, failedIds]
    );
    const book = next.rows[0];
    if (!book) return;

    // One retry: Open Library occasionally drops connections or returns 5xx
    for (let attempt = 1; ; attempt++) {
      try {
        const category = await categorizeBook(book);
        if (category) state[category]++;
        else state.undetermined++;
        break;
      } catch (error) {
        if (attempt < 2) {
          await sleep(RETRY_DELAY_MS);
          continue;
        }
        console.error(`Auto-categorize failed for book ${book.id}:`, error);
        failedIds.push(book.id);
        state.failed++;
        break;
      }
    }
    await sleep(REQUEST_SPACING_MS);
  }
}

/** Start a run for this user unless one is already in progress. */
export function startAutoCategorize(userId: string): void {
  if (runs.get(userId)?.running) return;

  const state: RunState = {
    startedAt: new Date().toISOString(),
    finishedAt: null,
    fiction: 0,
    nonfiction: 0,
    undetermined: 0,
    failed: 0,
  };
  const run = { running: true, state };
  runs.set(userId, run);

  runAutoCategorize(userId, state)
    .catch((error) => console.error('Auto-categorize run failed:', error))
    .finally(() => {
      run.running = false;
      state.finishedAt = new Date().toISOString();
    });
}

export async function getAutoCategorizeStatus(userId: string): Promise<AutoCategorizeStatus> {
  const run = runs.get(userId);
  return {
    running: run?.running ?? false,
    pending: await countPendingBooks(userId),
    lastRun: run ? { ...run.state } : null,
  };
}
