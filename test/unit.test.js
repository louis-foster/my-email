'use strict';
const test = require('node:test');
const assert = require('node:assert');
const mime = require('../src/main/mime');
const { parseMime } = require('./mock-gmail');

test('parses address lists with quoted commas', () => {
  assert.deepStrictEqual(mime.parseAddressList('"Smith, Jo" <Jo@X.com>, b@y.org'), [
    { name: 'Smith, Jo', email: 'jo@x.com' }, { name: '', email: 'b@y.org' }]);
});

test('reply and forward subjects are not doubled', () => {
  assert.strictEqual(mime.replySubject('Re: Hi'), 'Re: Hi');
  assert.strictEqual(mime.replySubject('Hi'), 'Re: Hi');
  assert.strictEqual(mime.forwardSubject('Fwd: Hi'), 'Fwd: Hi');
});

test('builds a message with unicode subject, threading headers and an attachment that round-trips', () => {
  const raw = mime.buildRaw({
    to: [{ name: 'Zoë', email: 'z@example.com' }], subject: 'Café photos ☕', text: 'Line 1\nLine 2 ✓',
    inReplyTo: '<a@b>', references: '<root@b>',
    attachments: [{ filename: 'résumé.pdf', mimeType: 'application/pdf', data: Buffer.from('PDFDATA') }],
  });
  const parsed = parseMime(raw);
  const h = (n) => parsed.headers.find((x) => x.name === n).value;
  assert.match(h('Subject'), /=\?UTF-8\?B\?/);
  assert.strictEqual(h('In-Reply-To'), '<a@b>');
  assert.strictEqual(h('References'), '<root@b> <a@b>');
  assert.strictEqual(parsed.parts[0].data.toString('utf8'), 'Line 1\r\nLine 2 ✓');
  assert.strictEqual(parsed.parts[1].filename, 'résumé.pdf');
  assert.strictEqual(parsed.parts[1].data.toString(), 'PDFDATA');
});

test('parses a Gmail payload with html, inline image and attachment', () => {
  const enc = (s) => mime.bufferToB64url(Buffer.from(s));
  const msg = mime.parseMessage({
    id: '1', threadId: 't', labelIds: ['INBOX'], internalDate: '1700000000000',
    payload: {
      mimeType: 'multipart/mixed',
      headers: [{ name: 'From', value: 'Sue <sue@x.com>' }, { name: 'Subject', value: 'Hi' }, { name: 'Message-ID', value: '<m@x>' }],
      parts: [
        { mimeType: 'multipart/related', headers: [], body: {}, parts: [
          { mimeType: 'text/html', filename: '', headers: [{ name: 'Content-Type', value: 'text/html; charset=UTF-8' }], body: { data: enc('<p>Hé</p><img src="cid:c1">') } },
          { mimeType: 'image/png', filename: '', headers: [{ name: 'Content-ID', value: '<c1>' }], body: { attachmentId: 'A1', size: 3 } },
        ] },
        { mimeType: 'application/pdf', filename: 'x.pdf', headers: [{ name: 'Content-Disposition', value: 'attachment' }], body: { attachmentId: 'A2', size: 10 } },
      ],
    },
  });
  assert.strictEqual(msg.html, '<p>Hé</p><img src="cid:c1">');
  assert.deepStrictEqual(msg.inline.map((i) => i.cid), ['c1']);
  assert.deepStrictEqual(msg.attachments.map((a) => a.filename), ['x.pdf']);
  assert.strictEqual(msg.messageId, '<m@x>');
  assert.deepStrictEqual(mime.replyRecipients(msg), [{ name: 'Sue', email: 'sue@x.com' }]);
});
