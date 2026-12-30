import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// .env wins over a stale AWS_REGION exported in the shell that started the process.
dotenv.config({ path: path.resolve(__dirname, '../../.env'), override: true });

const required = ['MONGODB_URI', 'JWT_SECRET', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'S3_BUCKET'];

for (const key of required) {
  if (!process.env[key]) {
    console.warn(`[config] Missing env: ${key}`);
  }
}

export const env = {
  port: Number(process.env.PORT || 8080),
  nodeEnv: process.env.NODE_ENV || 'development',
  /** LOCAL_DB is set only by `npm run local`, so that work on a laptop never touches the live database. */
  mongoUri: process.env.LOCAL_DB || process.env.MONGODB_URI,
  jwtSecret: process.env.JWT_SECRET || 'dev-secret',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '30d',
  aws: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    region: (process.env.AWS_REGION || 'ap-south-2').trim(),
    bucket: process.env.S3_BUCKET || 'letstalks',
  },
  /** Protects saved chat keys. Losing or changing it makes every saved vault unopenable. */
  keyVaultSecret: (process.env.KEY_VAULT_SECRET || '').trim(),
  /** Real SMS codes. Off until SMS_LIVE=true and the Fast2SMS key are both set. */
  sms: {
    live: process.env.SMS_LIVE === 'true' && Boolean((process.env.FAST2SMS_API_KEY || '').trim()),
    apiKey: (process.env.FAST2SMS_API_KEY || '').trim(),
    senderId: (process.env.FAST2SMS_SENDER_ID || '').trim(),
    templateId: (process.env.FAST2SMS_TEMPLATE_ID || '').trim(),
  },
  otpDevMode: process.env.OTP_DEV_MODE !== 'false',
  serverNodeId: Number(process.env.SERVER_NODE_ID || 1),
  datacenterId: Number(process.env.DATACENTER_ID || 1),
  dedupWindowMs: Number(process.env.DEDUP_WINDOW_MS || 120_000),
  /** Phone numbers with country code, comma separated, that may review Social reports. */
  socialReviewers: (process.env.SOCIAL_REVIEWERS || '').split(',').map((n) => n.replace(/\D/g, '')).filter(Boolean),
  /** Meetings run on LiveKit (deploy/setup-meetings.sh). Without the key and secret they are off. */
  meet: {
    key: (process.env.LIVEKIT_KEY || '').trim(),
    secret: (process.env.LIVEKIT_SECRET || '').trim(),
    host: (process.env.LIVEKIT_HOST || 'http://127.0.0.1:7880').trim(),
    /** Set only when LiveKit moves to its own server, for example wss://meet.zupline.com */
    publicUrl: (process.env.LIVEKIT_PUBLIC_URL || '').trim(),
    maxPeople: Number(process.env.MEETING_MAX_PEOPLE || 30),
    maxTotal: Number(process.env.MEETING_MAX_TOTAL || 80),
    recording: process.env.MEETING_RECORDING === 'true',
  },
  rateLimit: {
    capacity: Number(process.env.RATE_LIMIT_CAPACITY || 100),
    refillPerSec: Number(process.env.RATE_LIMIT_REFILL_PER_SEC || 20),
  },
};
