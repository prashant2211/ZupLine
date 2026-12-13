import { Message } from '../../models/Message.js';
import { Media } from '../../models/Media.js';
import { Outbox } from '../../models/Outbox.js';
import { deleteMedia, deleteMediaKeys } from './s3.js';

/** True if at least one member still needs this message on the server. */
export function stillNeeded(chat, msg) {
  if (msg.deletedForEveryone) return false;
  const deletedFor = msg.deletedFor || [];
  const created = msg.createdAt ? new Date(msg.createdAt) : null;
  return (chat.participants || []).some((p) => {
    if (deletedFor.includes(p.userId)) return false;
    if (p.clearedAt && created && created <= new Date(p.clearedAt)) return false;
    return true;
  });
}

export async function wipeMessageDoc(msg) {
  if (!msg?._id) return;
  const key = msg.mediaKey;
  if (key) {
    try {
      await deleteMedia(key);
    } catch (err) {
      console.error('[purge] s3', err.message);
    }
    try {
      await Media.deleteOne({ key });
    } catch (_) {}
  }
  await Message.deleteOne({ _id: msg._id });
  await Outbox.deleteMany({
    $or: [{ aggregateId: String(msg._id) }, { sagaId: `msg-${msg._id}` }],
  });
}

export async function stripChatPreview(chat, messageId) {
  if (!chat || chat.lastMessageId !== messageId) return;
  chat.lastMessagePreviewCipher = '';
  chat.lastMessageType = 'deleted';
  await chat.save();
}

/** Hard-delete every message in this chat that no remaining member can still see. */
export async function purgeOrphansInChat(chat) {
  const msgs = await Message.find({ chatId: chat._id }).select('_id mediaKey deletedFor createdAt').lean();
  const doomed = msgs.filter((m) => !stillNeeded(chat, m));
  if (!doomed.length) return 0;
  const keys = doomed.map((m) => m.mediaKey).filter(Boolean);
  const ids = doomed.map((m) => m._id);
  try {
    await deleteMediaKeys(keys);
  } catch (err) {
    console.error('[purge] s3 batch', err.message);
  }
  if (keys.length) await Media.deleteMany({ key: { $in: keys } });
  await Message.deleteMany({ _id: { $in: ids } });
  await Outbox.deleteMany({ aggregateId: { $in: ids.map(String) } });
  if (ids.includes(chat.lastMessageId)) {
    chat.lastMessagePreviewCipher = '';
    chat.lastMessageType = 'deleted';
    await chat.save();
  }
  return ids.length;
}
