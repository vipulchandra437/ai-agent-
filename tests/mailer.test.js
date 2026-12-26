import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createMailer } from '../lib/mailer.js';

// Minimal local SMTP server so the real nodemailer send path is tested without an external inbox.
function startFakeSmtp() {
  const received = [];
  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    socket.write('220 test.local ESMTP\r\n');
    let buf = '';
    let inData = false;
    const handle = (chunk) => {
      buf += chunk;
      if (inData) {
        const end = buf.indexOf('\r\n.\r\n');
        if (end === -1) return;
        received.push(buf.slice(0, end));
        buf = buf.slice(end + 5);
        inData = false;
        socket.write('250 OK\r\n');
      }
      let idx;
      while (!inData && (idx = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const cmd = line.toUpperCase();
        if (cmd.startsWith('EHLO') || cmd.startsWith('HELO')) socket.write('250-test.local\r\n250 OK\r\n');
        else if (cmd.startsWith('MAIL FROM') || cmd.startsWith('RCPT TO')) socket.write('250 OK\r\n');
        else if (cmd === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (cmd === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        } else socket.write('250 OK\r\n');
      }
    };
    socket.on('data', handle);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, received }));
  });
}

test('mailer sends an email through nodemailer over SMTP', async () => {
  const { server, port, received } = await startFakeSmtp();
  const mailer = createMailer({
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(port),
    SMTP_SECURE: 'false',
    SMTP_FROM: 'agent@test.local',
  });
  try {
    await mailer.sendEmail({ to: 'client@example.com', subject: 'Launch plan', body: 'Hello there, plan attached.' });
    assert.equal(received.length, 1);
    assert.match(received[0], /To: client@example\.com/);
    assert.match(received[0], /Subject: Launch plan/);
    assert.match(received[0], /Hello there, plan attached\./);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('mailer refuses to send without recipient or SMTP config', async () => {
  const mailer = createMailer({});
  await assert.rejects(() => mailer.sendEmail({ to: '', subject: 'x', body: 'y' }), /SMTP not configured/);
});
