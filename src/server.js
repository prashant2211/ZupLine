import http from 'http';
import { fileURLToPath } from 'url';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import mongoose from 'mongoose';
import { sortOldPeople } from './services/admin/people.js';
import { env } from './config/env.js';
import authRoutes from './routes/auth.js';
import chatRoutes from './routes/chats.js';
import messageRoutes, { messageOutbox } from './routes/messages.js';
import mediaRoutes from './routes/media.js';
import statusRoutes from './routes/status.js';
import userRoutes from './routes/users.js';
import callRoutes from './routes/calls.js';
import maskRoutes from './routes/mask.js';
import vaultRoutes, { isVaultReady } from './routes/vault.js';
import hiddenRoutes from './routes/hidden.js';
import socialRoutes from './routes/social.js';
import workRoutes from './routes/work.js';
import adminRoutes from './routes/admin.js';
import { isWorkReady } from './services/work/lock.js';
import { startWork } from './services/work/messages.js';
import { meetReady, remindMeetings } from './services/work/meetings.js';
import { attachMeetProxy, meetHttp } from './services/work/proxy.js';
import { resumeWork } from './services/social/posts.js';
import { loadHidden, isHiddenReady } from './services/hidden.js';
import { createWsGateway } from './websocket/gateway.js';
import { rateLimitMiddleware } from './middleware/rateLimit.js';
import { initPush, isPushReady } from './services/push/fcm.js';
import { hasCustomTurn } from './services/calls/ice.js';

// A short database or network drop must not take the whole server, and every call, down.
process.on('unhandledRejection', (err) => {
  console.error('[server] unhandled', err?.message || err);
});

const app = express();
app.set('trust proxy', 1);

app.use(meetHttp);
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: true, credentials: true }));
app.use(compression());
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.path.startsWith('/api/')) {
    console.log('[http]', req.method, req.path);
  }
  next();
});

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'lets-talk',
    ts: Date.now(),
    mongo: mongoose.connection.readyState === 1,
    s3Region: env.aws.region,
    fcm: isPushReady(),
    turn: hasCustomTurn(),
    vault: isVaultReady(),
    hidden: isHiddenReady(),
    social: true,
    work: isWorkReady(),
    meetings: meetReady(),
  });
});

app.use('/api/auth', authRoutes);
app.use('/api/chats', chatRoutes);
app.use('/api/messages', messageRoutes);
app.use('/api/media', mediaRoutes);
app.use('/api/status', statusRoutes);
app.use('/api/users', userRoutes);
app.use('/api/calls', callRoutes);
app.use('/api/mask', maskRoutes);
app.use('/api/vault', vaultRoutes);
app.use('/api/hidden', hiddenRoutes);
app.use('/api/social', socialRoutes);
app.use('/api/work', workRoutes);
app.use('/api/admin', adminRoutes);

// The super admin site, built from /frontend into backend/superadmin.
const adminSite = fileURLToPath(new URL('../superadmin/', import.meta.url));
app.use('/superadmin', (_req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
}, express.static(adminSite));

app.use(rateLimitMiddleware);
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: err.message || 'Server error' });
});

const server = http.createServer(app);

async function connectMongo(retries = 5) {
  if (!env.mongoUri) throw new Error('MONGODB_URI missing');
  for (let i = 1; i <= retries; i++) {
    try {
      await mongoose.connect(env.mongoUri, { serverSelectionTimeoutMS: 12_000 });
      console.log('[mongo] connected');
      return;
    } catch (err) {
      console.error(`[mongo] attempt ${i}/${retries} failed:`, err.message);
      if (i === retries) {
        console.error(
          '\n→ Whitelist this machine in MongoDB Atlas → Network Access (or allow 0.0.0.0/0 for dev).\n' +
            '→ Confirm username/password in backend/.env MONGODB_URI.\n',
        );
        throw err;
      }
      await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
}

async function main() {
  await connectMongo();
  await loadHidden();

  initPush();
  const { publish } = createWsGateway(server, {
    onPublishReady: (pub) => {
      messageOutbox.start(async (ev) => {
        pub(ev);
      });
    },
  });

  void publish;
  attachMeetProxy(server);
  startWork(remindMeetings);
  sortOldPeople().catch((err) => console.error('[people] sorting stopped', err.message));
  resumeWork().catch((err) => console.error('[social] resume failed', err.message));

  server.listen(env.port, '0.0.0.0', () => {
    console.log(`[lets-talk] listening on 0.0.0.0:${env.port}`);
    console.log(`[lets-talk] ws path /ws`);
    console.log(`[lets-talk] s3 region ${env.aws.region} bucket ${env.aws.bucket}`);
  });
}

main().catch((err) => {
  console.error('Fatal:', err.message || err);
  process.exit(1);
});
