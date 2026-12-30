import mongoose from 'mongoose';

/**
 * The developer platform: apps other companies build on ZupLine, the business accounts they send
 * from, and the messages waiting to reach their servers. Secrets are stored sealed or as a hash.
 */
const { Schema } = mongoose;
const model = (name, fields, indexes = []) => {
  const schema = new Schema({ _id: String, ...fields }, { timestamps: true });
  for (const [keys, opts] of indexes) schema.index(keys, opts);
  return mongoose.model(name, schema);
};
const ref = { type: String, required: true };
const text = { type: String, default: '' };
const flag = { type: Boolean, default: false };
const count = { type: Number, default: 0 };
const Mixed = Schema.Types.Mixed;

/** `_id` is the ZupLine user. */
export const Developer = model('PlatformDeveloper', {
  name: ref, email: ref, company: text, website: text, country: text, use: text, acceptedAt: Date, blocked: flag, blockNote: text,
});

/** Codes and web sessions. `_id` is a hash, so a copy of the database signs nobody in. */
export const LoginCode = model('PlatformLoginCode', { hash: ref, tries: count, sends: count, windowAt: Date, expiresAt: Date, purpose: text }, [[{ createdAt: 1 }, { expireAfterSeconds: 86_400 }]]);
export const WebSession = model('PlatformWebSession', { userId: { ...ref, index: true }, expiresAt: Date }, [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]]);

export const DevApp = model(
  'PlatformApp',
  {
    name: ref,
    ownerId: ref,
    /** People besides the owner. They may use the app before it is live. */
    people: [{ _id: false, userId: String, role: { type: String, enum: ['admin', 'developer', 'tester'] }, accepted: flag }],
    about: text, email: text, category: text, site: text, privacyUrl: text, termsUrl: text, iconKey: String,
    secret: ref,
    products: { type: [String], default: [] },
    live: flag,
    blocked: flag,
    blockNote: text,
    redirects: { type: [String], default: [] },
    /** Where events go, for each product: { url, verify, fields } */
    hooks: {
      chat: { url: text, verify: text, fields: { type: [String], default: [] } },
      social: { url: text, verify: text, fields: { type: [String], default: [] } },
      work: { url: text, fields: { type: [String], default: [] } },
    },
    /** Use the field names of WhatsApp and Instagram in events, for code that already exists. */
    compat: flag,
    bot: { name: text, scopes: { type: [String], default: [] }, actionsUrl: text },
    commands: [{ _id: false, name: String, url: String, about: String, hint: String }],
  },
  [[{ ownerId: 1 }], [{ 'people.userId': 1 }]],
);

/** What an app may ask everyone for. `_id` is `app:permission`. */
export const Review = model(
  'PlatformReview',
  { appId: ref, permission: ref, why: text, steps: text, video: text, by: ref, state: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' }, note: text, decidedAt: Date },
  [[{ state: 1, createdAt: 1 }], [{ appId: 1 }]],
);

export const Business = model(
  'PlatformBusiness',
  {
    ownerId: { ...ref, index: true },
    name: ref,
    /** Apps that may send for this business and get its events. */
    apps: { type: [String], default: [] },
    check: {
      state: { type: String, enum: ['none', 'pending', 'approved', 'rejected'], default: 'none' },
      legalName: text, regNo: text, address: text, country: text, website: text, email: text, note: text, at: Date,
      papers: [{ _id: false, key: String, name: String, size: Number }],
    },
    blocked: flag,
    blockNote: text,
  },
  [[{ 'check.state': 1, updatedAt: 1 }], [{ apps: 1 }]],
);

/** A number a business sends from. In the app it is a person like any other: `userId`. */
export const BizNumber = model(
  'PlatformNumber',
  {
    businessId: { ...ref, index: true },
    userId: { ...ref, unique: true },
    phone: ref,
    name: ref,
    /** The private half of the number's chat key, sealed. The server is this number's phone. */
    key: ref,
    publicKey: ref,
    test: flag,
    official: flag,
    state: { type: String, enum: ['pending', 'connected', 'rejected', 'off'], default: 'pending' },
    note: text,
    /** Different people it may write to first in 24 hours. */
    tier: { type: Number, default: 250 },
    profile: { about: text, description: text, address: text, email: text, websites: { type: [String], default: [] }, vertical: text },
    recipients: [{ _id: false, userId: String, phone: String }],
    /** Bot API: hash of the token, the webhook, and the number of the newest update. */
    bot: { hash: { type: String, default: undefined }, url: text, secret: text, allowed: { type: [String], default: undefined }, commands: { type: [Mixed], default: [] }, lastError: text, lastErrorAt: Date },
    seq: count,
  },
  [[{ state: 1, createdAt: 1 }], [{ 'bot.hash': 1 }, { unique: true, partialFilterExpression: { 'bot.hash': { $type: 'string' } } }]],
);

export const Template = model(
  'PlatformTemplate',
  {
    businessId: ref, name: ref, language: ref,
    category: { type: String, enum: ['MARKETING', 'UTILITY', 'AUTHENTICATION'], required: true },
    parts: { type: [Mixed], default: [] },
    state: { type: String, enum: ['PENDING', 'APPROVED', 'REJECTED', 'PAUSED'], default: 'PENDING' },
    note: text, decidedAt: Date, by: text, sent: count,
  },
  [[{ businessId: 1, name: 1, language: 1 }, { unique: true }], [{ state: 1, updatedAt: 1 }]],
);

/** One person as one number knows them. `_id` is `number:user`. */
export const Contact = model(
  'PlatformContact',
  { numberId: ref, userId: ref, chatId: ref, wa: ref, ref: { type: Number, required: true }, lastInAt: Date, stoppedAt: Date, wroteFirstAt: Date },
  [[{ numberId: 1, ref: 1 }, { unique: true }], [{ numberId: 1, wroteFirstAt: 1 }]],
);

/** Messages of business numbers. What was written stays only in the encrypted chat. `_id` is the chat message. */
export const ApiMessage = model(
  'PlatformMessage',
  { numberId: ref, userId: ref, chatId: ref, out: flag, seq: Number, status: { type: String, default: 'sent' }, template: String, category: String, type: String, buttons: Mixed, reaction: String, appId: String, day: String },
  [[{ numberId: 1, seq: 1 }], [{ chatId: 1, out: 1, status: 1 }], [{ numberId: 1, day: 1 }], [{ createdAt: 1 }, { expireAfterSeconds: 90 * 86_400 }]],
);

/** A file an app uploaded to send, or one a person sent to a number. */
export const ApiMedia = model('PlatformMedia', { numberId: ref, key: ref, mime: text, name: text, size: count, sha: text, messageId: String, chatUserId: String }, [[{ createdAt: 1 }, { expireAfterSeconds: 30 * 86_400 }]]);

/** `_id` is the hash of the token. */
export const Token = model(
  'PlatformToken',
  {
    kind: { type: String, enum: ['temp', 'system', 'user', 'work', 'hook'], required: true },
    appId: { ...ref, index: true }, userId: text, businessId: text, companyId: text, roomId: text, profileId: text,
    scopes: { type: [String], default: [] }, name: text, tail: text, expiresAt: Date, usedAt: Date, sealed: String,
  },
  [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }], [{ appId: 1, kind: 1 }], [{ appId: 1, companyId: 1 }]],
);
export const AuthCode = model('PlatformAuthCode', { appId: ref, userId: ref, redirect: text, scopes: [String], companyId: text, roomId: text, challenge: text, expiresAt: Date }, [[{ expiresAt: 1 }, { expireAfterSeconds: 0 }]]);

/** What a person allowed an app to do on Social. `_id` is `app:user`. */
export const Grant = model('PlatformGrant', { appId: ref, userId: ref, profileId: ref, scopes: [String] }, [[{ userId: 1 }], [{ profileId: 1 }]]);
/** An app inside a company. `_id` is `app:company`. */
export const Install = model('PlatformInstall', { appId: ref, companyId: ref, botId: { ...ref, index: true }, scopes: [String], by: ref }, [[{ companyId: 1 }]]);

export const Container = model(
  'PlatformContainer',
  { profileId: ref, appId: ref, type: ref, caption: text, audience: text, raw: Mixed, children: [String], item: flag, state: { type: String, default: 'IN_PROGRESS' }, error: text, postId: String },
  [[{ createdAt: 1 }, { expireAfterSeconds: 86_400 }]],
);

/** Events on their way. What is inside is sealed, and removed once it arrived. */
export const Delivery = model(
  'PlatformDelivery',
  { appId: ref, product: ref, event: ref, url: ref, body: String, headers: Mixed, tries: count, nextAt: Date, state: { type: String, enum: ['waiting', 'sent', 'failed'], default: 'waiting' }, code: Number, error: text, ms: Number },
  [[{ state: 1, nextAt: 1 }], [{ appId: 1, _id: -1 }], [{ createdAt: 1 }, { expireAfterSeconds: 3 * 86_400 }]],
);
export const BotUpdate = model('PlatformBotUpdate', { numberId: ref, seq: { type: Number, required: true }, body: ref }, [[{ numberId: 1, seq: 1 }], [{ createdAt: 1 }, { expireAfterSeconds: 86_400 }]]);

/** Calls for each day. `_id` is `app:day`. */
export const Usage = model('PlatformUsage', { appId: ref, day: ref, calls: count, fails: count, messages: count, events: count }, [[{ appId: 1, day: -1 }], [{ createdAt: 1 }, { expireAfterSeconds: 100 * 86_400 }]]);

/** What people write on the contact page of the website. */
export const SiteMessage = model('SiteMessage', { name: text, email: text, topic: text, text, done: flag }, [[{ done: 1, _id: -1 }]]);
