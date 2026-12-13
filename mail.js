'use strict';
// Brigitte — envoi d'e-mails (invitations de la liste d'attente) — leo vza
// Même client SMTP que MyRepoSpace (Resend, noreply@iwayback.shop). Réglages : drop-in systemd mail.conf
// (SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, MAIL_FROM). Sans eux : MAIL_ON = false, rien n'est envoyé.
const crypto = require('node:crypto');
const SMTP = { host: process.env.SMTP_HOST || '', port: +(process.env.SMTP_PORT || 465), user: process.env.SMTP_USER || '', pass: process.env.SMTP_PASS || '', from: process.env.MAIL_FROM || '' };
const MAIL_FROM_ADDR = ((SMTP.from.match(/<([^<>\s]+@[^<>\s]+)>/) || [])[1] || (/^[^\s<>]+@[^\s<>]+$/.test(SMTP.from) ? SMTP.from : ''));
const MAIL_ON = !!(SMTP.host && SMTP.user && SMTP.pass && MAIL_FROM_ADDR && [465, 587, 2525].includes(SMTP.port));
const b64wrap = str => Buffer.from(str, 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
async function smtpSend(to, subject, text, html) {
  const tls = require('tls'), net = require('net');
  let sock, buf = '', waiter = null;
  const check = () => {
    if (!waiter || !buf.endsWith('\r\n')) return;
    const lines = buf.trimEnd().split('\r\n'), last = lines[lines.length - 1];
    if (!/^\d{3}( |$)/.test(last)) return;
    const w = waiter, r = buf; waiter = null; buf = ''; w.res({ code: +last.slice(0, 3), text: r });
  };
  const attach = x => {
    x.setEncoding('utf8'); x.setTimeout(30000);
    x.on('data', d => { buf += d; check(); });
    x.on('error', e => { if (waiter) { const w = waiter; waiter = null; w.rej(e); } });
    x.on('timeout', () => { x.destroy(new Error('smtp timeout')); });
  };
  const read = () => new Promise((res, rej) => { waiter = { res, rej }; check(); });
  const step = async (line, ok) => {
    if (line != null) sock.write(line + '\r\n');
    const r = await read();
    if (!ok.includes(r.code)) throw new Error(`smtp ${r.code} ${r.text.trim().slice(0, 200)}`);
  };
  sock = SMTP.port === 465 ? tls.connect({ host: SMTP.host, port: 465, servername: SMTP.host }) : net.connect({ host: SMTP.host, port: SMTP.port });
  attach(sock);
  try {
    await step(null, [220]);
    await step('EHLO iwayback.shop', [250]);
    if (SMTP.port !== 465) {
      await step('STARTTLS', [220]);
      const raw = sock; raw.removeAllListeners('data');
      sock = tls.connect({ socket: raw, servername: SMTP.host });
      await new Promise((res, rej) => { sock.once('secureConnect', res); sock.once('error', rej); });
      attach(sock);
      await step('EHLO iwayback.shop', [250]);
    }
    await step('AUTH PLAIN ' + Buffer.from('\0' + SMTP.user + '\0' + SMTP.pass).toString('base64'), [235]);
    await step(`MAIL FROM:<${MAIL_FROM_ADDR}>`, [250]);
    await step(`RCPT TO:<${to}>`, [250, 251]);
    await step('DATA', [354]);
    const bnd = 'b' + crypto.randomBytes(12).toString('hex');
    const msg = [`From: ${SMTP.from}`, `To: <${to}>`, `Subject: =?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`, `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
      `Message-ID: <${crypto.randomBytes(16).toString('hex')}@iwayback.shop>`, 'MIME-Version: 1.0', 'Auto-Submitted: auto-generated', `Content-Type: multipart/alternative; boundary="${bnd}"`, '',
      `--${bnd}`, 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64wrap(text),
      `--${bnd}`, 'Content-Type: text/html; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', b64wrap(html), `--${bnd}--`].join('\r\n');
    await step(msg + '\r\n.', [250]);
    sock.end('QUIT\r\n');
  } catch (e) { sock.destroy(); throw e; }
}

module.exports = { MAIL_ON, smtpSend };
