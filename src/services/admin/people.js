import { ActivityLog, LOG_DAYS } from '../../models/Admin.js';
import { Chat } from '../../models/Chat.js';
import { SocialProfile } from '../../models/Social.js';
import { User } from '../../models/User.js';
import { Member } from '../../models/Work.js';
import { newId } from '../social/posts.js';

/** What an account uses, added up into `User.uses`: 3 is chat and Social, 0 is nothing yet. */
export const CHAT = 1;
export const SOCIAL = 2;
export const WORK = 4;

/** Numbers of businesses. They stay in their own group. */
export const BUSINESS = 8;

const BATCH = 200;

/**
 * Works out `uses` again for these people. It always looks at the real data instead of adding or
 * removing a mark, so a missed or repeated call cannot leave someone in the wrong group.
 */
async function sortPeople(userIds) {
  const list = [...new Set(userIds.map(String))];
  for (let i = 0; i < list.length; i += BATCH) {
    const some = list.slice(i, i + BATCH);
    const [chats, social, work] = await Promise.all([
      Promise.all(some.map((id) => Chat.exists({ 'participants.userId': id }))),
      SocialProfile.distinct('userId', { userId: { $in: some } }),
      Member.distinct('userId', { userId: { $in: some }, active: true }),
    ]);
    const inSocial = new Set(social);
    const inWork = new Set(work);
    await User.bulkWrite(some.map((id, n) => ({
      updateOne: { filter: { _id: id, uses: { $ne: BUSINESS } }, update: { $set: { uses: (chats[n] ? CHAT : 0) + (inSocial.has(id) ? SOCIAL : 0) + (inWork.has(id) ? WORK : 0) } }, timestamps: false },
    })), { ordered: false });
  }
}

/** Runs beside the request. The super admin site must never slow down or break the app. */
export const usesChanged = (userIds) => void sortPeople(userIds).catch((err) => console.error('[people] sort failed', err.message));

/** Writes to the activity log. Never what someone wrote, or who they talk to. */
export const noteActivity = (area, by, what, detail = '') =>
  void ActivityLog.create({ _id: newId(), area, by: String(by), what, detail: String(detail).slice(0, 200) }).catch((err) => console.error('[activity]', err.message));

/** Accounts from before the groups existed. Goes on where it stopped if the server restarts. */
export async function sortOldPeople() {
  let done = 0;
  for (;;) {
    const rows = await User.find({ uses: null }).select('createdAt').limit(BATCH).lean();
    if (!rows.length) break;
    const since = Date.now() - LOG_DAYS * 86_400_000;
    const joined = rows.filter((u) => u.createdAt > since && /^\d{1,20}$/.test(u._id));
    // A user id holds the time of registration, so as a log id it lands in the right place.
    if (joined.length) {
      await ActivityLog.collection.bulkWrite(joined.map((u) => ({
        updateOne: { filter: { _id: u._id.padStart(20, '0') }, update: { $setOnInsert: { area: 'account', by: u._id, what: 'Registered on ZupLine', detail: '', createdAt: u.createdAt } }, upsert: true },
      })), { ordered: false });
    }
    await sortPeople(rows.map((u) => u._id));
    done += rows.length;
    await new Promise((r) => setTimeout(r, 50));
  }
  if (done) console.log(`[people] sorted ${done} accounts into groups`);
}
