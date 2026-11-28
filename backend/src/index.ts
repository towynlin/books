import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import dotenv from 'dotenv';
import path from 'path';
import { endPool } from './db';
import bookRoutes from './routes/books';
import importRoutes from './routes/import';
import authRoutes from './routes/auth';
import searchRoutes from './routes/search';
import { errorHandler, apiNotFound } from './middleware/errorHandler';

dotenv.config({ quiet: true });

const app = express();
const port = parseInt(process.env.PORT || '3000', 10);

app.set('trust proxy', 1);

// Security headers
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      ...helmet.contentSecurityPolicy.getDefaultDirectives(),
      // Book covers are served by covers.openlibrary.org, which 302s to
      // https://archive.org/download/... and then again to https://ia######.us.archive.org/...
      // Every URL in the redirect chain must satisfy img-src, so we list both the
      // apex (archive.org) and the wildcard (*.archive.org) — the wildcard does not
      // cover the apex.
      'img-src': [
        "'self'",
        'https://covers.openlibrary.org',
        'https://archive.org',
        'https://*.archive.org',
        'data:',
      ],
      // Google Fonts loaded in index.html
      'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      'font-src': ["'self'", 'https://fonts.gstatic.com'],
    },
  },
}));

// CORS
const corsOrigin = process.env.CORS_ORIGIN;
if (!corsOrigin && process.env.NODE_ENV === 'production') {
  throw new Error('CORS_ORIGIN environment variable is required in production');
}
app.use(cors({
  origin: corsOrigin || true,
  credentials: true,
}));
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: true }));

// Rate limiting. Recovery-code login is the only guessable credential, so
// only failed attempts there get a strict limit. Everything else under
// /api/auth shares the general API limit: the SPA hits verify-token on every
// page load and each passkey ceremony takes two requests, so a strict
// blanket limit intermittently breaks login with 429s. Passkey ceremonies
// themselves are protected by public-key cryptography, not by rate limits.
const recoveryLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,                   // 10 failed attempts per window per IP
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts, please try again later' },
});
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later' },
});

// Routes
app.use('/api/auth/login/recovery', recoveryLimiter);
app.use('/api/auth', apiLimiter, authRoutes);
app.use('/api/books', apiLimiter, bookRoutes);
app.use('/api/import', apiLimiter, importRoutes);
app.use('/api/search', apiLimiter, searchRoutes);

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

// Serve frontend static files in production
if (process.env.NODE_ENV === 'production') {
  // Serve static files from the public directory
  app.use(express.static(path.join(__dirname, '../public')));

  // Serve index.html for all non-API routes (SPA routing)
  app.get('{*splat}', apiLimiter, (req, res, next) => {
    // Skip API routes, health check, and well-known paths (for ACME challenges, etc.)
    if (req.path.startsWith('/api/') || req.path === '/health' || req.path.startsWith('/.well-known/')) {
      return next();
    }
    res.sendFile(path.join(__dirname, '../public/index.html'));
  });
}

// Unmatched API routes get JSON 404s; every unhandled error gets a JSON body
// (never Express's default HTML page with a stack trace). Must be last.
app.use('/api', apiNotFound);
app.use(errorHandler);

// Start server
app.listen(port, '0.0.0.0', () => {
  console.log(`Server running on port ${port}`);
});

// Graceful shutdown
process.on('SIGINT', async () => {
  await endPool();
  process.exit(0);
});
