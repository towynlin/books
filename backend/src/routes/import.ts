import express from 'express';
import multer from 'multer';
import { parse } from 'csv-parse';
import { query } from '../db';
import { authenticate, AuthRequest } from '../middleware/auth';
import { getBookCoverUrl, getBookCoverUrlByCoverId, fetchOpenLibraryCoverId } from '../utils/bookCovers';
import { startAutoCategorize } from '../utils/categorize';
import { multerErrorResponse } from '../middleware/errorHandler';

const router = express.Router();
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

// Apply authentication to all routes
router.use(authenticate);

// Type for book status
type BookStatus = 'read' | 'reading' | 'want_to_read';

interface GoodreadsRow {
  'Book Id': string;
  'Title': string;
  'Author': string;
  'ISBN': string;
  'ISBN13': string;
  'My Rating': string;
  'Average Rating': string;
  'Publisher': string;
  'Binding': string;
  'Number of Pages': string;
  'Year Published': string;
  'Original Publication Year': string;
  'Date Read': string;
  'Date Added': string;
  'Exclusive Shelf': string;
  'My Review': string;
  'Private Notes': string;
}

export function parseISBN(isbn: string): string | null {
  if (!isbn) {
    return null;
  }
  // Remove = and " characters from Goodreads CSV format (e.g., ="9780679762881")
  const cleaned = isbn.replace(/[="]/g, '').trim();
  return cleaned || null;
}

export function parseDate(dateStr: string): Date | null {
  if (!dateStr || dateStr.trim() === '') {
    return null;
  }
  try {
    // Goodreads format: YYYY/MM/DD
    const date = new Date(dateStr.replace(/\//g, '-'));
    return isNaN(date.getTime()) ? null : date;
  } catch {
    return null;
  }
}

export function mapStatus(exclusiveShelf: string): BookStatus {
  switch (exclusiveShelf) {
    case 'read':
      return 'read';
    case 'currently-reading':
      return 'reading';
    case 'to-read':
      return 'want_to_read';
    default:
      return 'want_to_read';
  }
}

export function combineNotes(review: string, privateNotes: string): string | null {
  const parts: string[] = [];

  if (review && review.trim()) {
    parts.push(review.trim());
  }

  if (privateNotes && privateNotes.trim()) {
    parts.push(`Private notes: ${privateNotes.trim()}`);
  }

  return parts.length > 0 ? parts.join('\n\n') : null;
}

function parseIntOrNull(value: string): number | null {
  if (!value || value.trim() === '') {
    return null;
  }
  const parsed = parseInt(value, 10);
  return isNaN(parsed) ? null : parsed;
}

function parseFloatOrNull(value: string): number | null {
  if (!value || value.trim() === '') {
    return null;
  }
  const parsed = parseFloat(value);
  return isNaN(parsed) ? null : parsed;
}

// POST /api/import/goodreads - Import Goodreads CSV
router.post('/goodreads', upload.single('file'), async (req: AuthRequest, res) => {
  try {
    const userId = req.user!.userId;

    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const csvContent = req.file.buffer.toString('utf-8');
    const records: GoodreadsRow[] = [];

    // Parse CSV
    const parser = parse(csvContent, {
      columns: true,
      skip_empty_lines: true,
      trim: true
    });

    for await (const record of parser) {
      records.push(record as GoodreadsRow);
    }

    // Import books
    const imported: any[] = [];
    const errors: any[] = [];

    for (const row of records) {
      try {
        const myRating = parseIntOrNull(row['My Rating']);
        const isbn = parseISBN(row['ISBN']);
        const isbn13 = parseISBN(row['ISBN13']);
        // Try ISBN-based URL first; fall back to Edition API cover ID lookup
        let coverUrl = getBookCoverUrl(isbn13, isbn);
        if (!coverUrl) {
          const coverId = await fetchOpenLibraryCoverId(isbn13, isbn);
          if (coverId) {
            coverUrl = getBookCoverUrlByCoverId(coverId);
          }
        }

        const result = await query(
          `INSERT INTO books (
            user_id, goodreads_id, title, author, isbn, isbn13, cover_url, status, category,
            date_started, date_finished, my_rating, notes, next_up_order,
            publisher, binding, pages, year_published, original_publication_year, average_rating
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
          RETURNING id, title, author`,
          [
            userId,
            row['Book Id'] || null,
            row['Title'],
            row['Author'],
            isbn,
            isbn13,
            coverUrl,
            mapStatus(row['Exclusive Shelf']),
            null, // category - guessed afterwards by startAutoCategorize
            null, // dateStarted - User fills in manually
            parseDate(row['Date Read']),
            myRating && myRating > 0 ? myRating : null,
            combineNotes(row['My Review'], row['Private Notes']),
            null, // nextUpOrder
            row['Publisher'] || null,
            row['Binding'] || null,
            parseIntOrNull(row['Number of Pages']),
            parseIntOrNull(row['Year Published']),
            parseIntOrNull(row['Original Publication Year']),
            parseFloatOrNull(row['Average Rating'])
          ]
        );

        const book = result.rows[0];
        imported.push({
          id: book.id,
          title: book.title,
          author: book.author
        });
      } catch (error) {
        errors.push({
          title: row['Title'],
          error: error instanceof Error ? error.message : 'Unknown error'
        });
      }
    }

    // Guess fiction/nonfiction for the new books in the background
    if (imported.length > 0) {
      startAutoCategorize(userId);
    }

    res.json({
      success: true,
      imported: imported.length,
      errors: errors.length,
      details: { imported, errors }
    });
  } catch (error) {
    console.error('Error importing Goodreads data:', error);
    res.status(500).json({ error: 'Failed to import Goodreads data' });
  }
});

// Multer rejects bad uploads in middleware, before the route's try/catch;
// turn those into JSON (413 for oversize, 400 otherwise). Other errors fall
// through to the app-wide handler.
router.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err instanceof multer.MulterError && !res.headersSent) {
    const { status, error } = multerErrorResponse(err, MAX_UPLOAD_BYTES);
    return res.status(status).json({ error });
  }
  next(err);
});

export default router;
