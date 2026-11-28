import { useEffect, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { booksAPI } from '../lib/api';
import { BookStatus, BookCategory, CreateBookInput } from '../types/book';

export function useBooks(filters?: {
  status?: BookStatus;
  category?: BookCategory;
  nextUp?: boolean;
  sort?: string;
  sortDir?: 'asc' | 'desc';
}) {
  return useQuery({
    queryKey: ['books', filters],
    queryFn: () => booksAPI.getBooks(filters),
  });
}

export function useBook(id: string) {
  return useQuery({
    queryKey: ['books', id],
    queryFn: () => booksAPI.getBook(id),
    enabled: !!id,
  });
}

export function useCreateBook() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (data: CreateBookInput) => booksAPI.createBook(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['books'] });
      // The server starts guessing the category for uncategorized new books
      queryClient.invalidateQueries({ queryKey: ['autoCategorize'] });
    },
  });
}

export function useUpdateBook() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ id, data }: { id: string; data: Partial<CreateBookInput> }) =>
      booksAPI.updateBook(id, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['books'] });
    },
  });
}

export function useDeleteBook() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => booksAPI.deleteBook(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['books'] });
    },
  });
}

export function useReorderNextUp() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (bookIds: string[]) => booksAPI.reorderNextUp(bookIds),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['books'] });
    },
  });
}

export function useAddToNextUp() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => booksAPI.addToNextUp(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['books'] });
    },
  });
}

export function useEnrichBook() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => booksAPI.enrichBook(id),
    // Update the detail page in place rather than refetching
    onSuccess: (book) => {
      queryClient.setQueryData(['books', book.id], book);
    },
  });
}

export function useRemoveFromNextUp() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => booksAPI.removeFromNextUp(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['books'] });
    },
  });
}

/**
 * Fiction/nonfiction guesser status. Polls while a run is in progress and
 * refreshes book lists as guesses land, so cards move out of the
 * Uncategorized section live.
 */
export function useAutoCategorize() {
  const queryClient = useQueryClient();

  const status = useQuery({
    queryKey: ['autoCategorize'],
    queryFn: () => booksAPI.getAutoCategorizeStatus(),
    refetchInterval: (query) => (query.state.data?.running ? 2000 : false),
  });

  const start = useMutation({
    mutationFn: () => booksAPI.startAutoCategorize(),
    onSuccess: (data) => {
      queryClient.setQueryData(['autoCategorize'], data);
    },
  });

  const run = status.data?.lastRun;
  const progressKey = run
    ? `${run.startedAt}:${run.fiction}:${run.nonfiction}:${run.undetermined}:${run.finishedAt ?? ''}`
    : null;
  const previousKey = useRef<string | null>(null);
  useEffect(() => {
    if (previousKey.current !== null && progressKey !== previousKey.current) {
      queryClient.invalidateQueries({ queryKey: ['books'] });
    }
    previousKey.current = progressKey;
  }, [progressKey, queryClient]);

  return { status: status.data, start };
}
