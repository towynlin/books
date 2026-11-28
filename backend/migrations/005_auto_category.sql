-- Migration: automatic fiction/nonfiction categorization
-- category_source records who set the category ('user' or 'auto') so the UI
-- can mark guesses and automatic runs never overwrite a user's choice.
-- category_fetched_at follows the enrichment convention: non-null with a
-- NULL category means "looked it up, couldn't tell — don't retry".

ALTER TABLE books
  ADD COLUMN category_source TEXT CHECK (category_source IN ('user', 'auto')),
  ADD COLUMN category_fetched_at TIMESTAMPTZ;

-- Existing categories were all set by hand (import leaves category NULL)
UPDATE books SET category_source = 'user' WHERE category IS NOT NULL;
