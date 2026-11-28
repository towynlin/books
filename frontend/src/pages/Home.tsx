import { useState, useMemo, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useBooks, useAutoCategorize } from '../hooks/useBooks';
import { BookCard } from '../components/BookCard';
import { DraggableBookList } from '../components/DraggableBookList';
import { BookSearchBar } from '../components/BookSearchBar';
import { Book, BookCategory, BookStatus } from '../types/book';

function fuzzyMatch(text: string, query: string): boolean {
  const lower = text.toLowerCase();
  let j = 0;
  for (let i = 0; i < lower.length && j < query.length; i++) {
    if (lower[i] === query[j]) j++;
  }
  return j === query.length;
}

function bookMatchesFilter(book: Book, query: string): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  return fuzzyMatch(book.title, q) || fuzzyMatch(book.author, q);
}

type ViewTab = 'reading' | 'read' | 'want_to_read' | 'next_up';

type SortOption = 'date_added' | 'title' | 'author' | 'date_finished';
type SortDir = 'asc' | 'desc';

const defaultDir: Record<SortOption, SortDir> = {
  date_added: 'desc',
  date_finished: 'desc',
  title: 'asc',
  author: 'asc',
};

const sortOptions: Record<string, { id: SortOption; label: string }[]> = {
  want_to_read: [
    { id: 'date_added', label: 'Date Added' },
    { id: 'title', label: 'Title' },
    { id: 'author', label: 'Author' },
  ],
  read: [
    { id: 'date_finished', label: 'Date Completed' },
    { id: 'date_added', label: 'Date Added' },
    { id: 'title', label: 'Title' },
    { id: 'author', label: 'Author' },
  ],
};

type CategoryFilter = 'all' | BookCategory;

const categoryFilterOptions: { id: CategoryFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'fiction', label: 'Fiction' },
  { id: 'nonfiction', label: 'Nonfiction' },
];

// Tabs whose lists are long enough to warrant a fiction/nonfiction filter.
const categoryFilterTabs: ViewTab[] = ['want_to_read', 'read'];

function isCategoryFilter(value: string | null): value is CategoryFilter {
  return value === 'all' || value === 'fiction' || value === 'nonfiction';
}

const validTabs: ViewTab[] = ['reading', 'read', 'want_to_read', 'next_up'];

function isViewTab(value: string | null): value is ViewTab {
  return value !== null && (validTabs as string[]).includes(value);
}

export function Home() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  // Restore the last viewed tab, sort, and filter from the URL so that
  // navigating into a book and back returns to the same view.
  const tabParam = searchParams.get('tab');
  const [activeTab, setActiveTab] = useState<ViewTab>(
    isViewTab(tabParam) ? tabParam : 'reading'
  );
  const [sortBy, setSortBy] = useState<Record<string, SortOption>>(() => {
    const base: Record<string, SortOption> = {
      want_to_read: 'date_added',
      read: 'date_finished',
    };
    const sortParam = searchParams.get('sort');
    if (
      isViewTab(tabParam) &&
      sortOptions[tabParam] &&
      sortParam &&
      sortOptions[tabParam].some((o) => o.id === sortParam)
    ) {
      base[tabParam] = sortParam as SortOption;
    }
    return base;
  });
  const [sortDir, setSortDir] = useState<Record<string, SortDir>>(() => {
    const base: Record<string, SortDir> = {
      want_to_read: 'desc',
      read: 'desc',
    };
    const dirParam = searchParams.get('dir');
    if (isViewTab(tabParam) && sortOptions[tabParam] && (dirParam === 'asc' || dirParam === 'desc')) {
      base[tabParam] = dirParam;
    }
    return base;
  });
  const [filterText, setFilterText] = useState(() => searchParams.get('q') ?? '');
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>(() => {
    const catParam = searchParams.get('cat');
    return isCategoryFilter(catParam) ? catParam : 'all';
  });

  const statusMap: Record<ViewTab, BookStatus | undefined> = {
    reading: 'reading',
    read: 'read',
    want_to_read: 'want_to_read',
    next_up: undefined,
  };

  const currentSort = sortOptions[activeTab] ? sortBy[activeTab] : undefined;
  const currentDir = sortOptions[activeTab] ? sortDir[activeTab] : undefined;
  const activeCategory: CategoryFilter = categoryFilterTabs.includes(activeTab)
    ? categoryFilter
    : 'all';

  // Persist the current view in the URL (replacing history, not adding entries)
  // so browser and in-app back navigation land on the same tab/sort/filter.
  // Only write when the params actually change: setSearchParams is not a stable
  // reference, so an unconditional call re-triggers this effect every render and
  // trips the browser's history.replaceState() rate limit.
  useEffect(() => {
    const params = new URLSearchParams();
    if (activeTab !== 'reading') params.set('tab', activeTab);
    if (currentSort) params.set('sort', currentSort);
    if (currentDir) params.set('dir', currentDir);
    if (filterText) params.set('q', filterText);
    if (activeCategory !== 'all') params.set('cat', activeCategory);
    if (params.toString() !== searchParams.toString()) {
      setSearchParams(params, { replace: true });
    }
  }, [activeTab, currentSort, currentDir, filterText, activeCategory, searchParams, setSearchParams]);

  const { data: books, isLoading, error } = useBooks(
    activeTab === 'next_up'
      ? { nextUp: true }
      : { status: statusMap[activeTab], sort: currentSort, sortDir: currentDir }
  );

  const filteredBooks = useMemo(
    () => books?.filter((book) => bookMatchesFilter(book, filterText)),
    [books, filterText]
  );

  // When a category is selected, split into matching and uncategorized books.
  // Array.filter preserves order, so both sections keep the server-side sort.
  // Books in the other category are hidden entirely.
  const categorySections = useMemo(() => {
    if (!filteredBooks || activeCategory === 'all') return null;
    return {
      matching: filteredBooks.filter((book) => book.category === activeCategory),
      uncategorized: filteredBooks.filter((book) => !book.category),
    };
  }, [filteredBooks, activeCategory]);

  const visibleCount = categorySections
    ? categorySections.matching.length + categorySections.uncategorized.length
    : filteredBooks?.length;

  const activeCategoryLabel =
    categoryFilterOptions.find((o) => o.id === activeCategory)?.label ?? '';

  const renderGrid = (list: Book[]) => (
    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
      {list.map((book) => (
        <BookCard key={book.id} book={book} onClick={() => navigate(`/books/${book.id}`)} />
      ))}
    </div>
  );

  const tabs: { id: ViewTab; label: string }[] = [
    { id: 'reading', label: 'Currently Reading' },
    { id: 'next_up', label: 'Next Up' },
    { id: 'want_to_read', label: 'Want to Read' },
    { id: 'read', label: 'Already Read' },
  ];

  return (
    <div className="min-h-screen bg-warm-cream">
      <div className="max-w-7xl mx-auto px-4 py-8">
        {/* Header */}
        <div className="mb-8">
          <h1 className="text-4xl font-bold font-serif text-forest-green mb-2">My Books</h1>
          <p className="text-terracotta font-medium">Track your reading journey</p>
        </div>

        {/* Search Bar */}
        <div className="mb-8 flex justify-center">
          <BookSearchBar />
        </div>

        {/* Tabs */}
        <div className="mb-6 border-b-2 border-soft-peach">
          <nav className="flex gap-8">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`pb-4 px-1 border-b-2 font-medium text-sm transition-colors ${
                  activeTab === tab.id
                    ? 'border-forest-green text-forest-green'
                    : 'border-transparent text-charcoal opacity-60 hover:opacity-100 hover:border-soft-peach'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </nav>
        </div>

        {/* Filter Input */}
        <div className="mb-4">
          <input
            type="text"
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder="Filter by title or author..."
            className="w-full max-w-md px-4 py-2 rounded-full border-2 border-soft-peach bg-white text-charcoal placeholder:text-charcoal/40 focus:outline-none focus:border-forest-green transition-colors"
          />
        </div>

        {/* Category Filter */}
        {categoryFilterTabs.includes(activeTab) && (
          <div className="mb-4 flex items-center gap-2 text-sm">
            <span className="text-charcoal opacity-60">Show:</span>
            {categoryFilterOptions.map((option) => (
              <button
                key={option.id}
                onClick={() => setCategoryFilter(option.id)}
                aria-pressed={categoryFilter === option.id}
                className={`px-3 py-1 rounded-full transition-colors ${
                  categoryFilter === option.id
                    ? 'bg-terracotta text-white'
                    : 'bg-soft-peach text-charcoal hover:bg-terracotta/20'
                }`}
              >
                {option.label}
              </button>
            ))}
          </div>
        )}

        {/* Sort Controls */}
        {sortOptions[activeTab] && (
          <div className="mb-4 flex items-center gap-2 text-sm">
            <span className="text-charcoal opacity-60">Sort by:</span>
            {sortOptions[activeTab].map((option) => {
              const isActive = sortBy[activeTab] === option.id;
              return (
                <button
                  key={option.id}
                  onClick={() => {
                    if (isActive) {
                      setSortDir((prev) => ({
                        ...prev,
                        [activeTab]: prev[activeTab] === 'asc' ? 'desc' : 'asc',
                      }));
                    } else {
                      setSortBy((prev) => ({ ...prev, [activeTab]: option.id }));
                      setSortDir((prev) => ({ ...prev, [activeTab]: defaultDir[option.id] }));
                    }
                  }}
                  className={`px-3 py-1 rounded-full transition-colors ${
                    isActive
                      ? 'bg-forest-green text-white'
                      : 'bg-soft-peach text-charcoal hover:bg-forest-green/20'
                  }`}
                >
                  {option.label}
                  {isActive && (
                    <span className="ml-1">{sortDir[activeTab] === 'asc' ? '\u2191' : '\u2193'}</span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {/* Content */}
        <div>
          {isLoading && (
            <div className="text-center py-12">
              <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-terracotta"></div>
              <p className="mt-2 text-charcoal opacity-80">Loading books...</p>
            </div>
          )}

          {error && (
            <div className="bg-soft-peach border-2 border-terracotta rounded-2xl p-4 text-terracotta">
              Error loading books: {error.message}
            </div>
          )}

          {filteredBooks && visibleCount === 0 && (
            <div className="text-center py-12">
              <p className="text-charcoal text-lg font-medium">No books found</p>
              <p className="text-charcoal opacity-60 text-sm mt-2">
                {filterText || activeCategory !== 'all'
                  ? 'No books match your filter'
                  : activeTab === 'next_up'
                    ? 'Add books to your next-up list to see them here'
                    : 'Add some books to get started!'}
              </p>
            </div>
          )}

          {filteredBooks && !!visibleCount && (
            activeTab === 'next_up' ? (
              <DraggableBookList books={filteredBooks} onBookClick={(id) => navigate(`/books/${id}`)} />
            ) : categorySections ? (
              <div className="space-y-10">
                <section>
                  <SectionHeading title={activeCategoryLabel} count={categorySections.matching.length} />
                  {categorySections.matching.length > 0 ? (
                    renderGrid(categorySections.matching)
                  ) : (
                    <p className="text-charcoal opacity-60 text-sm">
                      No {activeCategoryLabel.toLowerCase()} books here yet.
                    </p>
                  )}
                </section>
                {categorySections.uncategorized.length > 0 && (
                  <section>
                    <SectionHeading
                      title="Uncategorized"
                      count={categorySections.uncategorized.length}
                      muted
                      action={<AutoCategorizeControl />}
                    />
                    {renderGrid(categorySections.uncategorized)}
                  </section>
                )}
              </div>
            ) : (
              renderGrid(filteredBooks)
            )
          )}
        </div>
      </div>
    </div>
  );
}

function AutoCategorizeControl() {
  const { status, start } = useAutoCategorize();
  if (!status) return null;

  if (status.running || start.isPending) {
    return (
      <span className="text-sm text-charcoal opacity-70 flex items-center gap-2">
        <span className="inline-block animate-spin rounded-full h-3 w-3 border-b-2 border-terracotta" />
        Categorizing… {status.pending} left
      </span>
    );
  }

  const run = status.lastRun;
  const summary = run?.finishedAt
    ? `Last run: ${run.fiction} fiction, ${run.nonfiction} nonfiction, ${run.undetermined} unclear` +
      (run.failed ? `, ${run.failed} failed` : '')
    : null;

  if (status.pending > 0) {
    return (
      <span className="flex items-center gap-3 text-sm">
        <button
          onClick={() => start.mutate()}
          className="px-3 py-1 rounded-full bg-terracotta text-white hover:bg-terracotta/90 transition-colors"
          title="Guess fiction/nonfiction from Open Library for every uncategorized book"
        >
          Auto-categorize
        </button>
        <span className="text-charcoal opacity-60">
          {status.pending} in your library not yet checked
        </span>
        {start.isError && <span className="text-terracotta">Couldn't start: {start.error.message}</span>}
      </span>
    );
  }

  return (
    <span className="text-sm text-charcoal opacity-60">
      {summary ? `${summary}. ` : ''}Open Library couldn't tell for these — set them from each book's menu.
    </span>
  );
}

function SectionHeading({
  title,
  count,
  muted,
  action,
}: {
  title: string;
  count: number;
  muted?: boolean;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-2 mb-4 pb-2 border-b-2 border-soft-peach">
      <h2 className={`text-2xl font-bold font-serif ${muted ? 'text-charcoal opacity-70' : 'text-forest-green'}`}>
        {title}
      </h2>
      <span className="text-sm text-charcoal opacity-60">
        {count} {count === 1 ? 'book' : 'books'}
      </span>
      {action && <div className="sm:ml-auto">{action}</div>}
    </div>
  );
}
