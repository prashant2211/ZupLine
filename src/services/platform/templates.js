import { Template } from '../../models/Platform.js';
import { ChatError, tellTemplates } from './business.js';
import { createNumbered } from './core.js';

/**
 * Message templates: what a business may send to someone who has not written in 24 hours. The
 * parts have the names WhatsApp uses, so a template made for it can be created here unchanged.
 */
const bad = (details) => new ChatError(100, 'Invalid parameter', details);
const VAR = /\{\{\s*([^}]*?)\s*\}\}/g;
const varsOf = (text) => [...String(text || '').matchAll(VAR)].map((m) => m[1]);
const fill = (text, values) => String(text || '').replace(VAR, (_, n) => values[Number(n) - 1] ?? '');
const str = (v) => (typeof v === 'string' ? v.trim() : '');

function numbered(text, where) {
  const vars = varsOf(text);
  for (const v of vars) if (!/^[1-9]\d?$/.test(v)) throw bad(`${where}: variables are numbers such as {{1}}, not {{${v}}}`);
  const n = new Set(vars).size;
  for (let i = 1; i <= n; i++) if (!vars.includes(String(i))) throw bad(`${where}: number the variables from {{1}} without gaps`);
  return n;
}
function examples(n, value, where) {
  const list = (Array.isArray(value?.[0]) ? value[0] : value) || [];
  if (!n) return [];
  if (!Array.isArray(list) || list.length !== n || list.some((x) => !String(x ?? '').trim())) throw bad(`${where}: give an example for each of the ${n} variables`);
  return list.map((x) => String(x).slice(0, 200));
}
const webUrl = (v) => {
  try {
    return ['https:', 'http:'].includes(new URL(v.replace(VAR, 'x')).protocol);
  } catch {
    return false;
  }
};

function checkButton(b) {
  const type = str(b?.type).toUpperCase();
  const text = str(b?.text);
  if (type === 'OTP') {
    if (str(b.otp_type).toUpperCase() !== 'COPY_CODE') throw bad('BUTTONS: the one-time code button must be COPY_CODE');
    return { type, otp_type: 'COPY_CODE', text: (text || 'Copy code').slice(0, 25) };
  }
  if (type === 'COPY_CODE') {
    const example = String(Array.isArray(b.example) ? b.example[0] : b.example || '').trim();
    if (!example || example.length > 15) throw bad('BUTTONS: COPY_CODE needs an example of up to 15 characters');
    return { type, text: 'Copy code', example: [example] };
  }
  if (!text || text.length > 25) throw bad('BUTTONS: the text of a button is 1 to 25 characters');
  if (varsOf(text).length) throw bad('BUTTONS: the text of a button cannot have variables');
  if (type === 'QUICK_REPLY') return { type, text };
  if (type === 'PHONE_NUMBER') {
    if (!/^\+?\d{6,18}$/.test(str(b.phone_number))) throw bad('BUTTONS: enter a full phone number');
    return { type, text, phone_number: str(b.phone_number) };
  }
  if (type === 'URL') {
    const url = str(b.url);
    const n = numbered(url, 'BUTTONS');
    if (url.length > 2000 || !webUrl(url)) throw bad('BUTTONS: enter a full web address');
    if (n > 1 || (n && !/\{\{\s*1\s*\}\}$/.test(url))) throw bad('BUTTONS: an address can have one variable, at its end');
    return { type, text, url, ...(n ? { example: examples(1, [].concat(b.example ?? []), 'BUTTONS') } : {}) };
  }
  throw bad(`BUTTONS: unknown type ${type || '(none)'}`);
}

export function checkTemplate(body) {
  const name = str(body?.name);
  const language = str(body?.language);
  const category = str(body?.category).toUpperCase();
  if (!/^[a-z0-9_]{1,512}$/.test(name)) throw bad('name: use small letters, numbers and _ only');
  if (!/^[a-z]{2,3}(_[A-Z]{2,4})?$/.test(language)) throw bad('language: use a code such as en, en_US or hi');
  if (!['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(category)) throw bad('category: MARKETING, UTILITY or AUTHENTICATION');
  if (!Array.isArray(body.components) || body.components.length > 4) throw bad('components: a list of HEADER, BODY, FOOTER and BUTTONS');
  const by = {};
  for (const c of body.components) {
    const type = str(c?.type).toUpperCase();
    if (!['HEADER', 'BODY', 'FOOTER', 'BUTTONS'].includes(type)) throw bad(`components: unknown type ${type || '(none)'}`);
    if (by[type]) throw bad(`components: only one ${type}`);
    by[type] = c;
  }
  const auth = category === 'AUTHENTICATION';
  if (!by.BODY) throw bad('components: BODY is required');
  const parts = [];

  if (by.HEADER) {
    if (auth) throw bad('HEADER: not allowed in AUTHENTICATION templates');
    const format = str(by.HEADER.format).toUpperCase() || 'TEXT';
    if (format === 'TEXT') {
      const text = str(by.HEADER.text);
      if (!text || text.length > 60) throw bad('HEADER: 1 to 60 characters');
      const n = numbered(text, 'HEADER');
      if (n > 1) throw bad('HEADER: one variable at most');
      const ex = examples(n, by.HEADER.example?.header_text, 'HEADER');
      parts.push({ type: 'HEADER', format, text, ...(n ? { example: { header_text: ex } } : {}) });
    } else if (['IMAGE', 'VIDEO', 'DOCUMENT', 'LOCATION'].includes(format)) parts.push({ type: 'HEADER', format });
    else throw bad('HEADER: format is TEXT, IMAGE, VIDEO, DOCUMENT or LOCATION');
  }

  if (auth) {
    const safe = by.BODY.add_security_recommendation === true;
    parts.push({ type: 'BODY', text: `{{1}} is your verification code.${safe ? ' For your security, do not share this code.' : ''}`, add_security_recommendation: safe, example: { body_text: [['123456']] } });
  } else {
    const text = str(by.BODY.text);
    if (!text || text.length > 1024) throw bad('BODY: 1 to 1024 characters');
    const n = numbered(text, 'BODY');
    if (/^\{\{[^}]*\}\}|\{\{[^}]*\}\}$/.test(text)) throw bad('BODY: a variable cannot be the first or the last thing in the text');
    if (n && text.replace(VAR, '').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length < n * 2) throw bad('BODY: too many variables for so little text');
    const ex = examples(n, by.BODY.example?.body_text, 'BODY');
    parts.push({ type: 'BODY', text, ...(n ? { example: { body_text: [ex] } } : {}) });
  }

  if (by.FOOTER) {
    const mins = by.FOOTER.code_expiration_minutes;
    if (auth) {
      if (!Number.isInteger(mins) || mins < 1 || mins > 90) throw bad('FOOTER: code_expiration_minutes is 1 to 90');
      parts.push({ type: 'FOOTER', text: `This code expires in ${mins} minutes.`, code_expiration_minutes: mins });
    } else {
      const text = str(by.FOOTER.text);
      if (!text || text.length > 60 || varsOf(text).length) throw bad('FOOTER: 1 to 60 characters, without variables');
      parts.push({ type: 'FOOTER', text });
    }
  }

  const list = by.BUTTONS?.buttons;
  if (by.BUTTONS && (!Array.isArray(list) || !list.length || list.length > 10)) throw bad('BUTTONS: 1 to 10 buttons');
  const buttons = (list || []).map(checkButton);
  const many = (t) => buttons.filter((b) => b.type === t).length;
  if (auth ? buttons.length !== 1 || !many('OTP') : many('OTP')) throw bad('BUTTONS: AUTHENTICATION templates have exactly one OTP button, and other templates have none');
  if (many('URL') > 2 || many('PHONE_NUMBER') > 1 || many('COPY_CODE') > 1) throw bad('BUTTONS: at most 2 URL, 1 PHONE_NUMBER and 1 COPY_CODE');
  if (new Set(buttons.map((b) => b.text.toLowerCase())).size !== buttons.length) throw bad('BUTTONS: each button needs its own text');
  if (buttons.length) parts.push({ type: 'BUTTONS', buttons });
  return { name, language, category, parts };
}

export const templateView = (t) => ({ id: t._id, name: t.name, language: t.language, status: t.state, category: t.category, components: t.parts, ...(t.state === 'REJECTED' ? { rejected_reason: t.note || 'NONE' } : {}) });

export async function createTemplate(businessId, body) {
  const t = checkTemplate(body);
  if ((await Template.countDocuments({ businessId })) >= 250) throw new ChatError(80008, 'Too many templates', 'A business can have 250 templates');
  if (await Template.exists({ businessId, name: t.name, language: t.language })) throw new ChatError(100, 'Invalid parameter', 'There is already a template with this name and language');
  return createNumbered(Template, { businessId, ...t, state: 'PENDING' });
}

/** A changed template has to be approved again. Name and language stay. */
export async function editTemplate(old, body) {
  const t = checkTemplate({ name: old.name, language: old.language, category: body.category || old.category, components: body.components || old.parts });
  return Template.findByIdAndUpdate(old._id, { $set: { category: t.category, parts: t.parts, state: 'PENDING', note: '' } }, { new: true }).lean();
}

export async function decideTemplate(id, state, note, by) {
  const from = state === 'PAUSED' ? ['APPROVED'] : ['PENDING', 'PAUSED'];
  const t = await Template.findOneAndUpdate({ _id: id, state: { $in: from } }, { $set: { state, note: note || '', by, decidedAt: new Date() } }, { new: true }).lean();
  if (t) await tellTemplates(t.businessId, { event: state, message_template_id: t._id, message_template_name: t.name, message_template_language: t.language, reason: state === 'APPROVED' ? 'NONE' : note || 'NONE' });
  return t;
}

/** Puts the values of one message into an approved template. A media header is left to the caller. */
export async function fillTemplate(businessId, wanted) {
  const name = str(wanted?.name);
  const language = str(wanted?.language?.code);
  const t = await Template.findOne({ businessId, name, language }).lean();
  if (!t) throw new ChatError(132001, 'Template does not exist', `There is no template ${name || '(no name)'} in ${language || '(no language)'}`, 404);
  if (t.state !== 'APPROVED') throw new ChatError(t.state === 'PAUSED' ? 132015 : 132001, `Template is ${t.state.toLowerCase()}`, 'Only approved templates can be sent');
  const given = Array.isArray(wanted.components) ? wanted.components : [];
  const paramsOf = (type) => given.find((c) => str(c?.type).toLowerCase() === type)?.parameters || [];
  const valueOf = (p) => {
    const v = p?.type === 'currency' ? p.currency?.fallback_value : p?.type === 'date_time' ? p.date_time?.fallback_value : p?.text;
    if (typeof v !== 'string' || !v.trim()) throw new ChatError(132012, 'Parameter format does not match', 'Each text parameter needs a text that is not empty');
    if (/[\n\t]| {5,}/.test(v)) throw new ChatError(132018, 'Parameter format does not match', 'Parameters cannot have new lines, tabs or more than 4 spaces in a row');
    return v;
  };
  const values = (text, params, where) => {
    const n = new Set(varsOf(text)).size;
    if (params.length !== n) throw new ChatError(132000, 'Number of parameters does not match', `${where}: ${n} expected, ${params.length} given`);
    return params.map(valueOf);
  };
  const part = (type) => t.parts.find((p) => p.type === type);
  const head = part('HEADER');
  const extra = { v: 1, buttons: [] };
  const payloads = [];
  let media = null;
  if (head?.format === 'TEXT') extra.header = fill(head.text, values(head.text, paramsOf('header'), 'header'));
  else if (head) {
    const type = head.format.toLowerCase();
    const p = paramsOf('header')[0];
    if (p?.type !== type || !p[type]) throw new ChatError(132012, 'Parameter format does not match', `header: a parameter of type ${type} is needed`);
    media = { type, value: p[type] };
  }
  extra.body = fill(part('BODY').text, values(part('BODY').text, paramsOf('body'), 'body'));
  if (part('FOOTER')) extra.footer = part('FOOTER').text;
  (part('BUTTONS')?.buttons || []).forEach((b, i) => {
    const p = given.find((c) => str(c?.type).toLowerCase() === 'button' && Number(c.index) === i)?.parameters || [];
    if (b.type === 'QUICK_REPLY') {
      extra.buttons.push({ type: 'reply', title: b.text });
      payloads.push({ kind: 'template', id: String(p[0]?.payload ?? b.text).slice(0, 256), title: b.text });
    } else if (b.type === 'PHONE_NUMBER') extra.buttons.push({ type: 'call', title: b.text, phone: b.phone_number });
    else if (b.type === 'URL') {
      const v = varsOf(b.url).length ? values(b.url, p, `button ${i}`) : [];
      extra.buttons.push({ type: 'url', title: b.text, url: fill(b.url, v.map(encodeURI)) });
    } else {
      const code = b.type === 'OTP' ? values('{{1}}', paramsOf('body'), 'body')[0] : String(p[0]?.coupon_code || '').slice(0, 15);
      if (!code) throw new ChatError(132000, 'Number of parameters does not match', `button ${i}: coupon_code is needed`);
      extra.buttons.push({ type: 'copy', title: b.text, code });
    }
  });
  return { template: t, extra, payloads, media, text: [extra.header, extra.body, extra.footer].filter(Boolean).join('\n\n') };
}
