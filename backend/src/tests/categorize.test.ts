import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  classifyDdc,
  classifyLcc,
  classifySubject,
  classifyFromSignals,
  majorityVote,
  titlesMatch,
  fetchCategorySignals,
} from '../utils/categorize';

function jsonResponse(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

describe('classifyDdc', () => {
  it.each([
    ['813.54', 'fiction'],       // American fiction
    ['823/.914', 'fiction'],     // English fiction, OL slash notation
    ['843.912', 'fiction'],      // French fiction
    ['891.734', 'fiction'],      // Russian fiction (form digit after the point)
    ['[Fic]', 'fiction'],
    ['814.54', 'nonfiction'],    // essays
    ['909', 'nonfiction'],       // world history
    ['599.938', 'nonfiction'],
    ['808.3', 'nonfiction'],     // writing technique
  ])('%s → %s', (ddc, expected) => {
    expect(classifyDdc(ddc)).toBe(expected);
  });

  it.each(['811.54', '812.54', '818.5409', '891.71', '810'])('%s is other literature', (ddc) => {
    expect(classifyDdc(ddc)).toBe('other');
  });

  it.each(['741.5973', '398.2', 'E', ''])('%s is not a vote', (ddc) => {
    expect(classifyDdc(ddc)).toBeNull();
  });
});

describe('classifyLcc', () => {
  it('treats PZ as fiction', () => {
    expect(classifyLcc('PZ-0007.00000000.R79835')).toBe('fiction');
  });

  it('votes other for the rest of P (literature)', () => {
    expect(classifyLcc('PS-3558.00000000.E63 D8')).toBe('other');
    expect(classifyLcc('PR6058.U37')).toBe('other');
  });

  it('treats a Z second cutter in P as works about the author', () => {
    expect(classifyLcc('PS-3554.00000000.I33 Z63 2006')).toBe('nonfiction');
    expect(classifyLcc('PS3554.I33Z63')).toBe('nonfiction');
  });

  it('ignores P values without a cutter', () => {
    expect(classifyLcc('PS-0000.00000000')).toBeNull();
    expect(classifyLcc('PS-3554.00000000')).toBeNull();
  });

  it('treats non-P classes as nonfiction', () => {
    expect(classifyLcc('CB-0113.00000000.H4 H3713 2015')).toBe('nonfiction');
    expect(classifyLcc('QA76.73')).toBe('nonfiction');
  });
});

describe('classifySubject', () => {
  it.each([
    ['Science fiction', 'fiction'],
    ['Fiction, historical, general', 'fiction'],
    ['Juvenile fiction', 'fiction'],
    ['Novels', 'fiction'],
    ['Nonfiction', 'nonfiction'],
    ['Non-fiction', 'nonfiction'],
    ['Juvenile literature', 'nonfiction'],
    ['Biography', 'nonfiction'],
    ['Science fiction, history and criticism', null],
    ['Criticism and interpretation', null],
    ['History', null],
    ['Poetry', null],
  ])('%s → %s', (subject, expected) => {
    expect(classifySubject(subject)).toBe(expected);
  });
});

describe('majorityVote', () => {
  it('needs a two-thirds supermajority', () => {
    expect(majorityVote(['a', 'a', 'b'])).toBe('a');
    expect(majorityVote(['a', 'b'])).toBeNull();
    expect(majorityVote([])).toBeNull();
  });
});

describe('classifyFromSignals', () => {
  it('classifies a novel', () => {
    expect(
      classifyFromSignals({
        ddc: ['813.54'],
        lcc: ['PS-3558.00000000.E63 D8'],
        subject: ['Science fiction', 'Fiction', 'Dune (Imaginary place)'],
      })
    ).toBe('fiction');
  });

  it('classifies nonfiction', () => {
    expect(
      classifyFromSignals({
        ddc: ['909'],
        lcc: ['CB-0113.00000000.H4'],
        subject: ['Human beings', 'History', 'Civilization'],
      })
    ).toBe('nonfiction');
  });

  it('uses subjects alone when there is no classification', () => {
    expect(classifyFromSignals({ subject: ['Fiction'] })).toBe('fiction');
  });

  it('lets classification outweigh contrary subjects', () => {
    expect(classifyFromSignals({ ddc: ['813.54'], subject: ['Biography', 'Memoirs'] })).toBe('fiction');
  });

  it('falls back to subjects when Dewey is split', () => {
    expect(classifyFromSignals({ ddc: ['813.54', '973.7'], subject: ['Fiction'] })).toBe('fiction');
    expect(classifyFromSignals({ ddc: ['813.54', '973.7'] })).toBeNull();
  });

  it('stays undetermined when Dewey and LC disagree and subjects do not help', () => {
    expect(classifyFromSignals({ ddc: ['813.54'], lcc: ['E-0468.00000000'] })).toBeNull();
  });

  it("breaks a Dewey/LC tie with subjects (Didion's memoir)", () => {
    expect(
      classifyFromSignals({
        ddc: ['813.54', '823'],
        lcc: [
          'PS-3554.00000000',
          'PS-3554.00000000.I33 Z63 2006',
          'PS-3554.00000000.I33 Z63 2007',
          'PS-3554.00000000.I33 Y43 2007',
          'PS-0000.00000000',
        ],
        subject: ['Grief', 'Journalists, biography', 'Widows', 'Authors, biography', 'American Novelists', 'Biography', 'Drama'],
      })
    ).toBe('nonfiction');
  });

  // Real Open Library data (abridged), fetched 2026-11-28
  it('ignores a stray translation edition (Beloved)', () => {
    expect(
      classifyFromSignals({
        ddc: ['813.54', '495.7', '813'],
        lcc: ['PS-3563.00000000.O8749 B4 1998b', 'PS-0000.00000000'],
        subject: ['African American History', 'Ohio', 'History', '19th century', 'Fiction'],
      })
    ).toBe('fiction');
  });

  it('keeps poetry undetermined despite a stray edition (Leaves of Grass)', () => {
    expect(
      classifyFromSignals({
        ddc: ['811.38', '811', '811.2', '811.3', '686.224', '811.4'],
        lcc: ['PS-3205.00000000.S6 C7 1975', 'PS-3204.00000000.K56 2006'],
        subject: ['Manuscripts', 'United States Civil War, 1861-1865', 'Gay poets', 'Poetry'],
      })
    ).toBeNull();
  });

  it('stays undetermined for poetry and empty data', () => {
    expect(classifyFromSignals({ ddc: ['811.54'], subject: ['Poetry'] })).toBeNull();
    expect(classifyFromSignals({})).toBeNull();
  });

  it('counts duplicate values once', () => {
    expect(
      classifyFromSignals({ ddc: ['973.7', '973.7', '973.7'], subject: ['Fiction', 'Fiction'] })
    ).toBe('nonfiction');
  });
});

describe('titlesMatch', () => {
  it('ignores series suffixes, subtitles, articles and punctuation', () => {
    expect(titlesMatch('The Fellowship of the Ring (The Lord of the Rings, #1)', 'Fellowship of the Ring')).toBe(true);
    expect(titlesMatch('Sapiens: A Brief History of Humankind', 'Sapiens')).toBe(true);
    expect(titlesMatch('Year of Magical Thinking, The', 'The Year of Magical Thinking')).toBe(true);
  });

  it('rejects different books', () => {
    expect(titlesMatch('Beloved', 'SparkNotes Literature Guide')).toBe(false);
    expect(titlesMatch('Dune', 'Dune Messiah')).toBe(false);
  });
});

describe('fetchCategorySignals', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const book = { title: 'Dune', author: 'Frank Herbert', isbn: null, isbn13: '9780441013593' };

  it('uses the ISBN search result when found', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ docs: [{ title: 'Dune', ddc: ['813.54'] }] }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await fetchCategorySignals(book)).toEqual({ title: 'Dune', ddc: ['813.54'] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain('isbn=9780441013593');
  });

  it('matches a translation by its edition title', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        docs: [{ title: '海辺のカフカ', editions: { docs: [{ title: 'Kafka on the Shore' }] }, ddc: ['895.63'] }],
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    const signals = await fetchCategorySignals({
      title: 'Kafka on the Shore',
      author: 'Haruki Murakami',
      isbn: null,
      isbn13: null,
    });
    expect(signals?.ddc).toEqual(['895.63']);
    expect(String(fetchMock.mock.calls[0][0])).toContain('author=Murakami');
  });

  it('falls back to title/author and skips non-matching titles', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ docs: [] }))
      .mockResolvedValueOnce(
        jsonResponse({
          docs: [
            { title: 'The Road to Dune', ddc: ['813.54'] },
            { title: 'Dune', subject: ['Science fiction'] },
          ],
        })
      );
    vi.stubGlobal('fetch', fetchMock);

    expect(await fetchCategorySignals(book)).toEqual({ title: 'Dune', subject: ['Science fiction'] });
    const url = String(fetchMock.mock.calls[1][0]);
    expect(url).toMatch(/q=Dune&/);
    expect(url).toContain('author=Herbert');
  });

  it('searches by main title only', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ docs: [] }));
    vi.stubGlobal('fetch', fetchMock);
    await fetchCategorySignals({
      title: 'Sapiens: A Brief History of Humankind (Sapiens, #1)',
      author: 'Yuval Noah Harari',
      isbn: null,
      isbn13: null,
    });
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/q=Sapiens&/);
  });

  it('returns null when nothing matches', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ docs: [{ title: 'Something Else' }] })));
    expect(await fetchCategorySignals({ ...book, isbn13: null })).toBeNull();
  });

  it('throws on API errors so the lookup is retried later', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({}, 503)));
    await expect(fetchCategorySignals(book)).rejects.toThrow('503');
  });
});
