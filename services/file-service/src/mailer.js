'use strict';
const nodemailer = require('nodemailer');

/**
 * Sends the "your upload finished" email over SMTP. Locally that goes to
 * Mailpit, a fake mail server that catches every email and shows it in a web
 * UI (http://localhost:8025). Nothing leaves your machine.
 */
function createMailer({
  host = process.env.SMTP_HOST || 'localhost',
  port = Number(process.env.SMTP_PORT || 1025),
  from = process.env.MAIL_FROM || 'stock-market <no-reply@stock-market.local>',
  transport,
} = {}) {
  const transporter = transport || nodemailer.createTransport({ host, port, secure: false, connectionTimeout: 5000 });

  return {
    sendJobResult(job, result) {
      const ok = job.status === 'OK';
      const lines = [
        `Your upload "${job.filename}" ${ok ? 'was imported successfully' : 'failed'}.`,
        '',
        `Job id:  ${job.jobId}`,
        `Result:  ${job.status}`,
        `Rows:    ${job.totalRows}`,
        `Details: ${job.message}`,
      ];
      if (!ok && result?.errors?.length) {
        lines.push('', 'Errors:');
        for (const e of result.errors.slice(0, 50)) lines.push(`  line ${e.line}: ${e.message}`);
        if (result.errors.length > 50) lines.push(`  ...and ${result.errors.length - 50} more`);
      }
      return transporter.sendMail({
        from,
        to: job.email,
        subject: `Ticker upload ${ok ? 'OK' : 'FAILED'}: ${job.filename}`,
        text: lines.join('\n'),
        // A stable Message-ID per job lets mail systems drop a duplicate if
        // we ever send twice (e.g. a crash right after sending).
        messageId: `<${job.jobId}@stock-market.local>`,
      });
    },
  };
}

module.exports = { createMailer };
