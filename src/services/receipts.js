export function otherParticipantIds(chat, senderId) {
  return (chat.participants || []).map((p) => String(p.userId)).filter((id) => id && id !== String(senderId));
}

export function mergeReceipt(receipts, userId, { delivered = false, read = false } = {}) {
  const now = new Date();
  const list = (Array.isArray(receipts) ? receipts : []).map((r) => ({
    userId: r.userId,
    deliveredAt: r.deliveredAt || null,
    readAt: r.readAt || null,
  }));
  let row = list.find((r) => String(r.userId) === String(userId));
  if (!row) {
    row = { userId, deliveredAt: null, readAt: null };
    list.push(row);
  }
  if ((delivered || read) && !row.deliveredAt) row.deliveredAt = now;
  if (read) row.readAt = now;
  return list;
}

export function rollupReceipts(chat, msg, receipts) {
  const others = otherParticipantIds(chat, msg.senderId);
  const now = new Date();
  if (others.length === 0) return {};
  const allRead = others.every((id) => receipts.some((r) => String(r.userId) === id && r.readAt));
  const allDelivered = others.every((id) => receipts.some((r) => String(r.userId) === id && r.deliveredAt));
  if (allRead) {
    return {
      status: 'read',
      deliveredAt: msg.deliveredAt || now,
      readAt: msg.readAt || now,
      receipts,
    };
  }
  if (allDelivered && msg.status !== 'read') {
    return {
      status: 'delivered',
      deliveredAt: msg.deliveredAt || now,
      receipts,
    };
  }
  return { receipts };
}

export async function applyChatReceipts(Message, chat, userId, { read = false } = {}) {
  const me = String(userId);
  const filter = read
    ? { chatId: chat._id, senderId: { $ne: me }, status: { $ne: 'read' } }
    : { chatId: chat._id, senderId: { $ne: me }, status: 'sent' };
  const msgs = await Message.find(filter).select('_id senderId status receipts deliveredAt readAt').lean();
  if (!msgs.length) return 0;
  const ops = msgs.map((m) => {
    const receipts = mergeReceipt(m.receipts, me, { delivered: true, read });
    return {
      updateOne: {
        filter: { _id: m._id },
        update: { $set: rollupReceipts(chat, m, receipts) },
      },
    };
  });
  if (ops.length) await Message.bulkWrite(ops);
  return msgs.length;
}
