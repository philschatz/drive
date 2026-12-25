import express, { Request, Response } from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import type { Repo } from '@automerge/automerge-repo';
import { WebSocketRelay, createRelayWebSocketServer } from '../relay/relay';
import { CalDAVHandler } from './caldav-handler';
import { createDavRoutes } from './routes/dav';
import { createAdminRoutes } from './routes/admin';
import { initCaldavKeyhive, type CaldavKeyhive } from './caldav-keyhive';
import { createLogger } from '../shared/logger';
import { KeyhiveResetRequiredError } from '../shared/keyhive-format';

const log = createLogger('caldav');
const khLog = createLogger('caldav-keyhive');

const app = express();
const PORT = Number.parseInt(process.env.CALDAV_PORT || process.env.PORT || '3001');
const dataDir = process.env.AUTOMERGE_DATA_DIR || './.data';
fs.mkdirSync(dataDir, { recursive: true });

const wss = createRelayWebSocketServer();

let relay: WebSocketRelay | null = null;
let caldavKeyhive: CaldavKeyhive | null = null;

let resolveRepo: (repo: Repo) => void;
let rejectRepo: (err: unknown) => void;
const repoPromise = new Promise<Repo>((resolve, reject) => { resolveRepo = resolve; rejectRepo = reject; });

if (process.env.JEST_WORKER_ID) {
  // Test environment: a plain Repo, in memory, with no keyhive and no network.
  // (Imported here, where Jest has one answer for it; the server proper gets
  // its Repo from caldav-keyhive.ts.)
  import('@automerge/automerge-repo').then(
    ({ Repo }) => resolveRepo!(new Repo({ id: 'test-server' as any })),
    (err) => rejectRepo!(err),
  );
} else {
  relay = new WebSocketRelay();
  wss.on('connection', (ws, req) => relay!.handleConnection(ws, req));
  log.info('WebSocket relay started');

  // Last line of defense: the relay serves untrusted internet clients, and a
  // single bad frame or transport error must never take the process down for
  // every connected peer. Log and keep serving. (Not registered under Jest so
  // test failures still surface normally.)
  process.on('uncaughtException', (err) => {
    log.error('uncaughtException:', err);
  });
  process.on('unhandledRejection', (reason) => {
    log.error('unhandledRejection:', reason);
  });
}

// Body parsers
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(express.text({ type: ['text/calendar', 'text/plain', 'application/xml'] }));

// CalDAV discovery redirects
app.head('/', (req: Request, res: Response) => {
  res.set('DAV', '1, 2, 3, calendar-access');
  res.status(200).end();
});

app.get('/', (req: Request, res: Response) => {
  const accept = req.headers.accept || '';
  if (accept.includes('text/calendar')) {
    res.redirect(302, '/dav/cal/');
    return;
  }
  res.redirect(302, '/admin/caldav');
});

// Initialize routes
export const ready = (async () => {
  let repo: Repo;
  try {
    repo = await repoPromise;
  } catch {
    // The keyhive repo did not start (logged where it failed). Say so on every
    // route: an empty calendar list would read, to a client, as "the user
    // deleted everything".
    app.use((_req: Request, res: Response) => {
      res.status(503).json({ error: 'Service unavailable', message: 'The calendar store did not start' });
    });
    return;
  }
  const caldavHandler = new CalDAVHandler(repo);

  app.use(createAdminRoutes(() => caldavKeyhive));
  app.use(createDavRoutes(caldavHandler));

  // Error handling
  app.use((err: Error, req: Request, res: Response, next: any) => {
    log.error('Unhandled error:', err);
    res.status(500).json({ error: 'Internal server error', message: err.message });
  });

  app.use((req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found', message: `Route ${req.method} ${req.path} not found` });
  });
})();

// Start server (not in test environment)
if (!process.env.JEST_WORKER_ID) {
  (async () => {
    const server = app.listen(PORT, '0.0.0.0', async () => {
      log.info(`CalDAV server: http://localhost:${PORT}`);
      log.info(`Admin: http://localhost:${PORT}/admin/caldav`);

      // Now the relay is listening — initialize the keyhive repo.
      try {
        const khDataDir = path.join(dataDir, 'caldav-keyhive');
        fs.mkdirSync(khDataDir, { recursive: true });
        caldavKeyhive = await initCaldavKeyhive(khDataDir, `ws://localhost:${PORT}`);
        resolveRepo!(caldavKeyhive.repo);
        khLog.info('repo ready');
      } catch (err) {
        if (err instanceof KeyhiveResetRequiredError) {
          // What is on disk predates this build's storage generation
          // (src/shared/keyhive-format.ts). This bridge only holds replicas, so
          // the remedy is a fresh directory and a new invite.
          const khDataDir = path.join(dataDir, 'caldav-keyhive');
          khLog.error(
            `The keyhive data in ${khDataDir} was written by an older version and this one cannot read it ` +
            `(${err.reason}). Nothing was changed. To continue: stop this server, move ${khDataDir} aside, ` +
            `start it again, and re-invite it to each calendar.`,
          );
          process.exit(78); // sysexits EX_CONFIG — fails the same way on every restart
        }
        // The relay in this process keeps serving; the calendar routes answer 503.
        khLog.error('failed to initialize:', err);
        rejectRepo!(err);
      }
    });

    // A listen failure (e.g. EADDRINUSE) is fatal and must exit so the process
    // manager can react — the uncaughtException backstop would otherwise swallow
    // it and leave the process idling without a listener.
    server.on('error', (err) => {
      log.error('server error:', err);
      process.exit(1);
    });

    server.on('upgrade', (request, socket, head) => {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    });

    const shutdown = () => {
      wss.close();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 3000);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  })();
}

export default app;
