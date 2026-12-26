export function createMailer(env = process.env) {
  return {
    async sendEmail({ to, subject, body }) {
      if (!env.SMTP_HOST) throw new Error('SMTP not configured (.env)');
      if (!to) throw new Error('No recipient email');
      let nodemailer;
      try {
        nodemailer = (await import('nodemailer')).default;
      } catch {
        throw new Error('nodemailer not installed');
      }
      const transport = nodemailer.createTransport({
        host: env.SMTP_HOST,
        port: Number(env.SMTP_PORT || 587),
        secure: env.SMTP_SECURE === 'true',
        auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
      });
      await transport.sendMail({ from: env.SMTP_FROM || env.SMTP_USER, to, subject, text: body });
    },

    async sendMessage({ to, body }) {
      if (!env.MESSAGE_WEBHOOK_URL) throw new Error('Message gateway not configured (.env)');
      const res = await fetch(env.MESSAGE_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ to, body }),
      });
      if (!res.ok) throw new Error(`Message gateway error ${res.status}`);
    },
  };
}
