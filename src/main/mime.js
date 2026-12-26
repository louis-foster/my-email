// Pure helpers for reading Gmail message payloads and building outgoing messages.
'use strict';

const b64urlToBuffer = (s) => Buffer.from(String(s || '').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const bufferToB64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const headerOf = (headers = [], name) =>
  (headers.find((h) => h.name.toLowerCase() === name.toLowerCase()) || {}).value || '';

const charsetOf = (contentType = '') => {
  const m = /charset="?([^";\s]+)"?/i.exec(contentType);
  return m ? m[1].toLowerCase() : 'utf-8';
};

const decodeText = (data, contentType) => {
  const buf = b64urlToBuffer(data);
  try {
    return new TextDecoder(charsetOf(contentType)).decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
};

// Flatten a payload tree into a list of leaf parts.
const flattenParts = (part) =>
  part.parts && part.parts.length ? part.parts.flatMap(flattenParts) : [part];

const contentIdOf = (part) => headerOf(part.headers, 'Content-ID').replace(/^<|>$/g, '');
const isInlineImage = (part) =>
  Boolean(contentIdOf(part)) && /^image\//i.test(part.mimeType || '') &&
  !/attachment/i.test(headerOf(part.headers, 'Content-Disposition'));

// Turn "Name <a@b.c>, other@x.y" into [{name, email}].
const parseAddressList = (value = '') =>
  (value.match(/("[^"]*"|[^,])+/g) || [])
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => {
      const m = /^(.*)<([^>]+)>\s*$/.exec(chunk);
      const name = m ? m[1].trim().replace(/^"|"$/g, '') : '';
      const email = (m ? m[2] : chunk).trim().replace(/^"|"$/g, '');
      return { name, email: email.toLowerCase() };
    })
    .filter((a) => a.email.includes('@'));

const parseMessage = (msg) => {
  const payload = msg.payload || {};
  const headers = payload.headers || [];
  const leaves = flattenParts(payload);
  const bodyPart = (type) => leaves.find((p) => p.mimeType === type && p.body && p.body.data && !p.filename);
  const html = bodyPart('text/html');
  const text = bodyPart('text/plain');
  const attachments = leaves
    .filter((p) => p.filename && p.body && (p.body.attachmentId || p.body.data) && !isInlineImage(p))
    .map((p) => ({
      filename: p.filename, mimeType: p.mimeType, size: p.body.size || 0,
      attachmentId: p.body.attachmentId || null, data: p.body.attachmentId ? null : p.body.data,
    }));
  const inline = leaves
    .filter(isInlineImage)
    .map((p) => ({ cid: contentIdOf(p), mimeType: p.mimeType, attachmentId: p.body.attachmentId || null, data: p.body.data || null }));
  const from = parseAddressList(headerOf(headers, 'From'))[0] || { name: '', email: '' };
  return {
    id: msg.id,
    threadId: msg.threadId,
    labelIds: msg.labelIds || [],
    snippet: msg.snippet || '',
    from,
    to: parseAddressList(headerOf(headers, 'To')),
    cc: parseAddressList(headerOf(headers, 'Cc')),
    replyTo: parseAddressList(headerOf(headers, 'Reply-To')),
    subject: headerOf(headers, 'Subject'),
    date: Number(msg.internalDate) || Date.parse(headerOf(headers, 'Date')) || 0,
    messageId: headerOf(headers, 'Message-ID') || headerOf(headers, 'Message-Id'),
    references: headerOf(headers, 'References'),
    html: html ? decodeText(html.body.data, headerOf(html.headers, 'Content-Type')) : null,
    text: text ? decodeText(text.body.data, headerOf(text.headers, 'Content-Type')) : null,
    attachments,
    inline,
  };
};

// Summary used in lists (metadata format).
const summarize = (msg) => {
  const headers = (msg.payload && msg.payload.headers) || [];
  const from = parseAddressList(headerOf(headers, 'From'))[0] || { name: '', email: '' };
  return {
    id: msg.id,
    threadId: msg.threadId,
    from,
    to: parseAddressList(headerOf(headers, 'To')),
    subject: headerOf(headers, 'Subject'),
    snippet: decodeEntities(msg.snippet || ''),
    date: Number(msg.internalDate) || 0,
    unread: (msg.labelIds || []).includes('UNREAD'),
    hasAttachment: /multipart\/mixed/i.test(headerOf(headers, 'Content-Type')),
    labelIds: msg.labelIds || [],
  };
};

const decodeEntities = (s) =>
  s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// --- Building messages ---------------------------------------------------

const isAscii = (s) => /^[\x00-\x7f]*$/.test(s);
const encodeWord = (s) => (isAscii(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);

const formatAddress = ({ name, email }) =>
  name ? `${isAscii(name) ? `"${name.replace(/"/g, '')}"` : encodeWord(name)} <${email}>` : email;

const wrap76 = (s) => s.replace(/.{1,76}/g, (line) => `${line}\r\n`).trimEnd();

const filenameParams = (filename) =>
  isAscii(filename)
    ? `filename="${filename.replace(/"/g, '')}"`
    : `filename*=UTF-8''${encodeURIComponent(filename)}`;

const replySubject = (subject = '') => (/^re:/i.test(subject.trim()) ? subject : `Re: ${subject}`);
const forwardSubject = (subject = '') => (/^fwd?:/i.test(subject.trim()) ? subject : `Fwd: ${subject}`);

// draft: {to:[{name,email}], cc, subject, text, inReplyTo, references, attachments:[{filename,mimeType,data:Buffer}]}
const buildRaw = (draft, boundarySeed = require('crypto').randomBytes(12).toString('hex')) => {
  const boundary = `----=_Part_${boundarySeed}`;
  const atts = draft.attachments || [];
  const headers = [
    draft.to && draft.to.length ? `To: ${draft.to.map(formatAddress).join(', ')}` : null,
    draft.cc && draft.cc.length ? `Cc: ${draft.cc.map(formatAddress).join(', ')}` : null,
    `Subject: ${encodeWord(draft.subject || '')}`,
    draft.inReplyTo ? `In-Reply-To: ${draft.inReplyTo}` : null,
    draft.inReplyTo ? `References: ${[draft.references, draft.inReplyTo].filter(Boolean).join(' ').trim()}` : null,
    'MIME-Version: 1.0',
  ].filter(Boolean);
  const textPart = [
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(Buffer.from((draft.text || '').replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64')),
  ];
  if (!atts.length) return [...headers, ...textPart].join('\r\n');
  const attParts = atts.map((a) => [
    `--${boundary}`,
    `Content-Type: ${a.mimeType || 'application/octet-stream'}; name="${encodeWord(a.filename)}"`,
    `Content-Disposition: attachment; ${filenameParams(a.filename)}`,
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(Buffer.from(a.data).toString('base64')),
  ].join('\r\n'));
  return [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    ...textPart,
    ...attParts,
    `--${boundary}--`,
    '',
  ].join('\r\n');
};

// Plain-text quote of the original for replies and forwards.
const htmlToText = (html = '') =>
  html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const bodyAsText = (msg) => (msg.text != null ? msg.text : htmlToText(decodeEntities(msg.html || '')));

const describeSender = (from) => (from.name ? `${from.name} <${from.email}>` : from.email);

const quoteForReply = (msg) => {
  const when = new Date(msg.date).toLocaleString('en-NZ', { dateStyle: 'full', timeStyle: 'short' });
  const quoted = bodyAsText(msg).split('\n').map((l) => `> ${l}`).join('\n');
  return `\n\n\nOn ${when}, ${describeSender(msg.from)} wrote:\n${quoted}`;
};

const quoteForForward = (msg) => {
  const when = new Date(msg.date).toLocaleString('en-NZ', { dateStyle: 'full', timeStyle: 'short' });
  return [
    '', '', '',
    '---------- Forwarded message ----------',
    `From: ${describeSender(msg.from)}`,
    `Date: ${when}`,
    `Subject: ${msg.subject}`,
    `To: ${msg.to.map(describeSender).join(', ')}`,
    '',
    bodyAsText(msg),
  ].join('\n');
};

// Who a reply goes to: Reply-To if set, otherwise the sender.
const replyRecipients = (msg) => (msg.replyTo.length ? msg.replyTo : [msg.from]);

module.exports = {
  b64urlToBuffer, bufferToB64url, headerOf, parseAddressList, parseMessage, summarize, buildRaw,
  replySubject, forwardSubject, quoteForReply, quoteForForward, replyRecipients, htmlToText, encodeWord,
};
