import mongoose from 'mongoose';

/**
 * Work (companies). Every row carries `companyId` and every list is read through an index that
 * starts with the company, the room or the person, so each collection can be sharded by it.
 * Ids made of two parts (`company:user`, `room:user`) make doing something twice impossible.
 */
const { Schema } = mongoose;
const model = (name, fields, indexes = []) => {
  const schema = new Schema({ _id: String, ...fields }, { timestamps: true });
  for (const [keys, opts] of indexes) schema.index(keys, opts);
  return mongoose.model(name, schema);
};
const ref = { type: String, required: true };
const text = { type: String, default: '' };
const count = { type: Number, default: 0 };
const flag = { type: Boolean, default: false };

export const Company = model(
  'WorkCompany',
  {
    name: ref,
    legalName: text,
    regNo: text,
    taxId: text,
    industry: text,
    size: text,
    email: text,
    phone: text,
    website: text,
    address: text,
    country: text,
    about: text,
    logoKey: String,
    /** Papers sent with the registration, for the super admin only. */
    papers: [{ _id: false, key: String, name: String, size: Number, mime: String }],
    ownerId: { ...ref, index: true },
    state: { type: String, enum: ['pending', 'approved', 'rejected', 'suspended'], default: 'pending' },
    reviewNote: text,
    reviewedAt: Date,
    policy: {
      /** Nothing from Work may be copied, saved, shared or captured outside Work. */
      restrict: { type: Boolean, default: true },
      memberTeams: { type: Boolean, default: true },
      recording: { type: Boolean, default: true },
      retentionDays: count,
    },
    members: { type: Number, default: 1 },
    maxMembers: { type: Number, default: 500 },
    storage: count,
    maxStorage: { type: Number, default: 100 * 1024 ** 3 },
  },
  [[{ state: 1, _id: -1 }], [{ name: 1 }]],
);

/** `_id` is `company:user`. */
export const Member = model(
  'WorkMember',
  {
    companyId: ref,
    userId: ref,
    name: ref,
    nameKey: ref,
    phone: text,
    role: { type: String, enum: ['owner', 'admin', 'member', 'guest'], default: 'member' },
    title: text,
    department: text,
    email: text,
    avatarKey: String,
    active: { type: Boolean, default: true },
    /** Newest message seen under Activity. */
    activityRead: text,
    presence: { type: String, enum: ['available', 'busy', 'dnd', 'away'], default: 'available' },
    status: { emoji: String, text: String, until: Date },
    /** Outside these hours only urgent messages and calls make a sound. */
    hours: { on: flag, from: { type: Number, default: 540 }, to: { type: Number, default: 1080 }, days: { type: [Number], default: [1, 2, 3, 4, 5] }, offset: { type: Number, default: 330 } },
  },
  [[{ companyId: 1, active: 1, nameKey: 1 }], [{ userId: 1, active: 1 }]],
);

/** `_id` is `company:phone digits`. */
export const Invite = model(
  'WorkInvite',
  { companyId: ref, phone: ref, name: text, title: text, department: text, role: { type: String, default: 'member' }, by: ref },
  [[{ phone: 1 }], [{ companyId: 1, createdAt: -1 }]],
);

/** The Work PIN of a person, `_id` is the user. One PIN for every company they are in. */
export const Lock = model('WorkLock', { pinTag: String, fails: count, lastTryAt: Date, lockedUntil: Date });

export const Session = model('WorkSession', { userId: ref, expiresAt: { type: Date, required: true } }, [
  [{ expiresAt: 1 }, { expireAfterSeconds: 0 }],
  [{ userId: 1 }],
]);

export const Team = model(
  'WorkTeam',
  { companyId: ref, name: ref, about: text, color: text, isPrivate: flag, by: ref, members: count },
  [[{ companyId: 1, isPrivate: 1, name: 1 }]],
);
/** `_id` is `team:user`. */
export const TeamMember = model('WorkTeamMember', { companyId: ref, teamId: ref, userId: ref, lead: flag }, [
  [{ userId: 1, companyId: 1 }],
  [{ teamId: 1 }],
]);

/** A place to talk. For `direct`, `_id` is built from both people, so there is only ever one. */
export const Room = model(
  'WorkRoom',
  {
    companyId: ref,
    kind: { type: String, enum: ['direct', 'group', 'channel', 'meeting'], required: true },
    teamId: { type: String, default: null },
    name: text,
    topic: text,
    isPrivate: flag,
    /** Only team leads and admins may post, as in an announcement channel. */
    leadsOnly: flag,
    isMain: flag,
    archived: flag,
    by: ref,
    members: count,
    /** Number of the newest message. Unread is this minus what a person has read. */
    seq: count,
    pins: count,
    lastAt: Date,
    last: { by: String, name: String, text: String },
  },
  [[{ teamId: 1, name: 1 }], [{ companyId: 1, kind: 1 }]],
);
/** `_id` is `room:user`. */
export const RoomMember = model(
  'WorkRoomMember',
  { companyId: ref, roomId: ref, userId: ref, lead: flag, read: count, muted: flag, starred: flag, hidden: flag },
  [[{ userId: 1, companyId: 1 }], [{ roomId: 1 }]],
);

export const Message = model(
  'WorkMessage',
  {
    companyId: ref,
    roomId: ref,
    seq: count,
    by: ref,
    kind: { type: String, enum: ['text', 'file', 'voice', 'poll', 'system', 'meeting'], default: 'text' },
    text,
    files: { type: [String], default: undefined },
    /** The message this one answers in a thread. */
    parentId: { type: String, default: null },
    replies: count,
    lastReplyAt: Date,
    mentions: { type: [String], default: undefined },
    /** Who finds this under Activity: people mentioned, and people in the thread it answers. */
    tell: { type: [String], default: undefined },
    everyone: flag,
    urgent: flag,
    /** People must confirm they read it. */
    confirm: flag,
    reactions: [{ _id: false, e: String, by: [String] }],
    poll: { question: String, options: [{ _id: false, text: String, by: [String] }], multi: Boolean, secret: Boolean, closed: Boolean },
    meetingId: String,
    /** Buttons under a message of an app. */
    buttons: { type: [{ _id: false, id: String, block: String, title: String, url: String, value: String, style: String }], default: undefined },
    pinnedBy: { type: String, default: undefined },
    editedAt: Date,
    deleted: flag,
    clientId: { type: String, default: undefined },
  },
  [
    [{ roomId: 1, parentId: 1, _id: -1 }],
    [{ roomId: 1, pinnedBy: 1 }, { partialFilterExpression: { pinnedBy: { $type: 'string' } } }],
    [{ roomId: 1, by: 1, clientId: 1 }, { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } }],
    [{ companyId: 1, tell: 1, _id: -1 }, { partialFilterExpression: { tell: { $exists: true } } }],
    [{ companyId: 1, _id: 1 }],
    [{ companyId: 1, text: 'text' }, { default_language: 'none' }],
  ],
);

/** `_id` is `message:user`. */
export const Confirmed = model('WorkConfirmed', { messageId: ref, userId: ref }, [[{ messageId: 1 }]]);
/** `_id` is `user:message`. */
export const Saved = model('WorkSaved', { companyId: ref, userId: ref, messageId: ref, roomId: ref }, [[{ userId: 1, companyId: 1, createdAt: -1 }]]);

export const Scheduled = model(
  'WorkScheduled',
  { companyId: ref, roomId: ref, by: ref, body: Schema.Types.Mixed, at: { type: Date, required: true }, takenAt: Date },
  [[{ at: 1 }], [{ by: 1, companyId: 1 }]],
);

/** `space` is room, library (company files) or mine (only the owner). */
export const Folder = model(
  'WorkFolder',
  { companyId: ref, space: ref, roomId: { type: String, default: null }, parentId: { type: String, default: null }, name: ref, by: ref },
  [[{ companyId: 1, space: 1, roomId: 1, parentId: 1, name: 1 }]],
);
export const WorkFile = model(
  'WorkFile',
  {
    companyId: ref,
    space: ref,
    roomId: { type: String, default: null },
    folderId: { type: String, default: null },
    name: ref,
    nameKey: ref,
    mime: text,
    type: ref,
    size: count,
    key: ref,
    by: ref,
    ms: Number,
    /** Older copies, newest last. */
    versions: [{ _id: false, key: String, size: Number, by: String, at: Date }],
    state: { type: String, enum: ['waiting', 'ready'], default: 'waiting' },
  },
  [
    [{ companyId: 1, space: 1, roomId: 1, folderId: 1, _id: -1 }],
    [{ state: 1, createdAt: 1 }],
    [{ companyId: 1, nameKey: 1 }],
  ],
);

export const Meeting = model(
  'WorkMeeting',
  {
    companyId: ref,
    /** The chat of this meeting. A call in a room uses that room. */
    roomId: ref,
    kind: { type: String, enum: ['meeting', 'call', 'space'], default: 'meeting' },
    title: ref,
    agenda: text,
    hostId: ref,
    cohosts: [String],
    startsAt: Date,
    minutes: { type: Number, default: 30 },
    repeat: { type: String, enum: ['none', 'daily', 'weekdays', 'weekly', 'monthly'], default: 'none' },
    /** Minutes east of UTC where the host is, so weekly means the same weekday there. */
    offset: { type: Number, default: 330 },
    /** Start of the next time it happens. Empty once it is over. */
    nextAt: Date,
    remindedFor: Date,
    video: { type: Boolean, default: true },
    waiting: { type: Boolean, default: false },
    locked: flag,
    muteOnEntry: flag,
    memberShare: { type: Boolean, default: true },
    /** The people let in from the waiting room. */
    admitted: [String],
    removed: [String],
    knocking: [String],
    live: flag,
    startedAt: Date,
    endedAt: Date,
    egressId: String,
    recordingBy: String,
    recordingKey: String,
    recordingStartedAt: Date,
    notes: text,
    cancelled: flag,
  },
  [[{ companyId: 1, kind: 1 }], [{ roomId: 1, _id: -1 }], [{ live: 1 }], [{ nextAt: 1 }]],
);
export const Attendance = model(
  'WorkAttendance',
  { companyId: ref, meetingId: ref, userId: ref, name: text, joinedAt: Date, leftAt: Date },
  [[{ meetingId: 1, joinedAt: 1 }]],
);

export const Task = model(
  'WorkTask',
  {
    companyId: ref,
    roomId: { type: String, default: null },
    messageId: String,
    title: ref,
    note: text,
    by: ref,
    assignee: ref,
    due: Date,
    remindedAt: Date,
    priority: { type: String, enum: ['low', 'normal', 'high'], default: 'normal' },
    state: { type: String, enum: ['todo', 'doing', 'done'], default: 'todo' },
    doneAt: Date,
  },
  [[{ companyId: 1, assignee: 1, state: 1, due: 1 }], [{ companyId: 1, by: 1, state: 1 }], [{ roomId: 1, state: 1 }], [{ due: 1, state: 1 }]],
);

/** Who changed what in a company. Never edited or removed by the app. */
export const Audit = model('WorkAudit', { companyId: ref, by: ref, name: text, what: ref, detail: text }, [[{ companyId: 1, _id: -1 }]]);
