/** Reads messages written for Slack and Microsoft Teams, and turns them into Work messages. */
const EMOJI = { '+1': '👍', thumbsup: '👍', '-1': '👎', thumbsdown: '👎', heart: '❤️', tada: '🎉', white_check_mark: '✅', heavy_check_mark: '✔️', x: '❌', eyes: '👀', fire: '🔥', rocket: '🚀', joy: '😂', smile: '😄', warning: '⚠️', wave: '👋', pray: '🙏', clap: '👏', '100': '💯', star: '⭐', bulb: '💡', question: '❓', exclamation: '❗', bug: '🐛', hourglass: '⌛', raised_hands: '🙌', thinking_face: '🤔', ok_hand: '👌', cry: '😢', memo: '📝', bell: '🔔', red_circle: '🔴', large_green_circle: '🟢' };
export const emojiOf = (name) => {
  const n = String(name || '').replace(/^:|:$/g, '');
  return Object.hasOwn(EMOJI, n) ? EMOJI[n] : /[\w<>]/.test(n) ? '' : n;
};
export const nameOfEmoji = (e) => Object.entries(EMOJI).find(([, v]) => v === e)?.[0] || e;

const isUrl = (v) => typeof v === 'string' && /^https?:\/\/\S+$/i.test(v) && v.length <= 2000;

/** Slack marks: <@id>, <!channel>, <https://a.b|text>, :tada:. `names` gives the name of a person. */
export function fromSlack(value, names) {
  const mentions = [];
  let everyone = false;
  const text = String(value ?? '')
    .replace(/<@([\w-]+)(?:\|[^>]*)?>/g, (_, id) => (names.has(id) ? (mentions.push(id), `@${names.get(id)}`) : '@someone'))
    .replace(/<!(channel|here|everyone)(?:\|[^>]*)?>/g, () => ((everyone = true), '@everyone'))
    .replace(/<((?:https?|mailto|tel):[^|>]+)\|([^>]+)>/g, (_, url, label) => (label === url ? url : `${label} (${url.replace(/^(mailto|tel):/, '')})`))
    .replace(/<((?:https?|mailto|tel):[^>]+)>/g, '$1')
    .replace(/:([a-z0-9_+-]{1,40}):/g, (all, n) => (Object.hasOwn(EMOJI, n) ? EMOJI[n] : all))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return { text, mentions, everyone };
}
export const idsIn = (body) => [...new Set([...JSON.stringify(body ?? '').matchAll(/<@([\w-]+)/g)].map((m) => m[1]))].slice(0, 100);

const plain = (t) => (typeof t === 'string' ? t : typeof t?.text === 'string' ? t.text : '');

function rich(e) {
  if (!e) return '';
  if (e.type === 'text') return e.text || '';
  if (e.type === 'link') return e.text ? `<${e.url}|${e.text}>` : `<${e.url}>`;
  if (e.type === 'user') return `<@${e.user_id}>`;
  if (e.type === 'broadcast') return `<!${e.range}>`;
  if (e.type === 'emoji') return `:${e.name}:`;
  const inner = (e.elements || []).map(rich);
  return e.type === 'rich_text_list' ? inner.map((x, i) => `${e.style === 'ordered' ? `${i + 1}.` : '•'} ${x}`).join('\n') : inner.join(e.type === 'rich_text' ? '\n' : '');
}

function slackParts(blocks, lines, buttons) {
  for (const b of (Array.isArray(blocks) ? blocks : []).slice(0, 50)) {
    if (b?.type === 'header' || b?.type === 'section') {
      if (b.text) lines.push(plain(b.text));
      if (Array.isArray(b.fields)) lines.push(b.fields.map(plain).join('\n'));
      if (b.accessory?.type === 'button') button(b.accessory, b.block_id, buttons);
    } else if (b?.type === 'context') lines.push((b.elements || []).map((e) => plain(e) || e?.alt_text || '').join(' '));
    else if (b?.type === 'rich_text') lines.push(rich(b));
    else if (b?.type === 'image') lines.push([plain(b.title) || b.alt_text, b.image_url].filter(Boolean).join('\n'));
    else if (b?.type === 'divider') lines.push('———');
    else if (b?.type === 'actions') for (const e of b.elements || []) if (e?.type === 'button') button(e, b.block_id, buttons);
  }
}
function button(e, block, buttons) {
  const title = plain(e.text).slice(0, 75);
  if (!title || buttons.length >= 25) return;
  buttons.push({ id: String(e.action_id || `b${buttons.length}`).slice(0, 255), block: String(block || '').slice(0, 255), title, ...(isUrl(e.url) ? { url: e.url } : {}), ...(e.value ? { value: String(e.value).slice(0, 2000) } : {}), ...(['primary', 'danger'].includes(e.style) ? { style: e.style } : {}) });
}

/** A card of Teams: the old MessageCard, or Adaptive Cards. */
function teamsParts(body, lines, buttons) {
  const open = (title, url) => isUrl(url) && buttons.length < 25 && buttons.push({ id: `b${buttons.length}`, block: '', title: String(title || 'Open').slice(0, 75), url });
  if (body['@type'] === 'MessageCard' || body['@context']) {
    lines.push(body.title, body.text || (body.title ? '' : body.summary));
    for (const s of body.sections || []) {
      lines.push([s.title, s.activityTitle, s.activitySubtitle, s.activityText, s.text].filter(Boolean).join('\n'));
      if (s.facts) lines.push(s.facts.map((f) => `${f.name} ${f.value}`).join('\n'));
    }
    for (const a of body.potentialAction || []) if (a['@type'] === 'OpenUri') open(a.name, a.targets?.[0]?.uri);
    return;
  }
  const walk = (items) => {
    for (const i of Array.isArray(items) ? items : []) {
      if (i?.type === 'TextBlock') lines.push(i.text);
      else if (i?.type === 'RichTextBlock') lines.push((i.inlines || []).map(plain).join(''));
      else if (i?.type === 'FactSet') lines.push((i.facts || []).map((f) => `${f.title} ${f.value}`).join('\n'));
      else if (i?.type === 'Image') lines.push([i.altText, i.url].filter(Boolean).join('\n'));
      walk(i?.items);
      for (const c of i?.columns || []) walk(c?.items);
      for (const a of i?.actions || []) if (a?.type === 'Action.OpenUrl') open(a.title, a.url);
    }
  };
  for (const a of body.attachments || []) {
    walk(a?.content?.body);
    for (const x of a?.content?.actions || []) if (x?.type === 'Action.OpenUrl') open(x.title, x.url);
  }
}
const mdLinks = (s) => s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '$1 ($2)').replace(/\*\*([^*]+)\*\*/g, '$1');

export const isTeams = (b) => Boolean(b?.['@type'] || b?.['@context'] || b?.attachments?.some?.((a) => String(a?.contentType).includes('card.adaptive')));

/** Any body, as `{ text, mentions, everyone, buttons }`. */
export function readBody(body, names) {
  const lines = [];
  const buttons = [];
  if (isTeams(body)) {
    teamsParts(body, lines, buttons);
    return { text: mdLinks(lines.filter(Boolean).join('\n\n')), mentions: [], everyone: false, buttons };
  }
  slackParts(body.blocks, lines, buttons);
  if (!lines.some(Boolean)) lines.push(plain(body.text));
  for (const a of (Array.isArray(body.attachments) ? body.attachments : []).slice(0, 20)) {
    if (a?.blocks) slackParts(a.blocks, lines, buttons);
    else {
      lines.push([a?.pretext, a?.author_name, a?.title && (a.title_link ? `<${a.title_link}|${a.title}>` : a.title), a?.text || (!a?.title && a?.fallback)].filter(Boolean).join('\n'));
      if (Array.isArray(a?.fields)) lines.push(a.fields.map((f) => `${f.title}: ${f.value}`).join('\n'));
    }
  }
  return { ...fromSlack(lines.filter(Boolean).join('\n\n'), names), buttons };
}
