import { Call } from '../models/Call.js';
import { Chat } from '../models/Chat.js';
import { Message } from '../models/Message.js';
import { env } from '../config/env.js';
import { getSnowflake } from './ids/snowflake.js';
import { keyedPartition } from './hashing/consistentHash.js';
import { emitToUsers } from './realtime.js';

function participantIds(chat) {
  return (chat.participants || []).map((p) => String(p.userId));
}

async function findCallChat(call) {
  if (call.chatId) {
    const chat = await Chat.findById(call.chatId);
    if (chat) return chat;
  }
  if (call.scope === 'group') return null;
  return Chat.findOne({
    type: 'direct',
    'participants.userId': { $all: [String(call.callerId), String(call.calleeId)] },
    $expr: { $eq: [{ $size: '$participants' }, 2] },
  });
}

/** Writes a system “call happened” row into the 1:1 or group chat. */
export async function recordCallInChat(call) {
  if (!call?._id) return;
  const chat = await findCallChat(call);
  if (!chat) return;
  const durationSec =
    call.answeredAt && call.endedAt
      ? Math.max(0, Math.round((new Date(call.endedAt) - new Date(call.answeredAt)) / 1000))
      : 0;
  const actorId = String(call.callerId);
  const key = `call-${call._id}`;
  const event = {
    event: 'call',
    media: call.media === 'video' ? 'video' : 'audio',
    status: call.status,
    durationSec,
    by: actorId,
    group: chat.type === 'group',
  };
  const ciphertext = JSON.stringify(event);
  const id = getSnowflake(env).nextId();
  let doc;
  try {
    doc = await Message.create({
      _id: id,
      chatId: chat._id,
      senderId: actorId,
      ciphertext,
      contentType: 'system',
      idempotencyKey: key,
      clientMsgId: key,
      partition: keyedPartition(chat._id, 64),
      status: 'read',
    });
  } catch (err) {
    if (err?.code === 11000) return;
    throw err;
  }
  chat.lastMessageAt = doc.createdAt;
  chat.lastMessagePreviewCipher = doc.ciphertext;
  chat.lastMessageId = doc._id;
  chat.lastMessageType = 'system';
  chat.lastMessageSenderId = actorId;
  await chat.save();
  if (!call.chatId) {
    await Call.updateOne({ _id: call._id }, { $set: { chatId: chat._id } }).catch(() => {});
  }
  const payload = {
    id: doc._id,
    chatId: doc.chatId,
    senderId: doc.senderId,
    ciphertext: doc.ciphertext,
    contentType: 'system',
    status: 'read',
    createdAt: doc.createdAt,
    clientMsgId: key,
  };
  const ids = participantIds(chat);
  emitToUsers(ids, { t: 'message.created', payload });
  emitToUsers(ids, { t: 'chat.updated', chatId: chat._id });
}
