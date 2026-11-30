/**
 * mailer.js — Centralized Nodemailer wrapper supporting Mailtrap Sandbox (MAIL_*) and SMTP_*.
 * Never logs or exposes plaintext reset tokens or SMTP credentials.
 */

import nodemailer from 'nodemailer';

let _transporter = null;

function getMailConfig() {
  const host = process.env.MAIL_HOST || process.env.SMTP_HOST;
  const port = parseInt(process.env.MAIL_PORT || process.env.SMTP_PORT || '2525', 10);
  const user = process.env.MAIL_USER || process.env.SMTP_USER;
  const pass = process.env.MAIL_PASS || process.env.SMTP_PASS;
  const secure = (process.env.MAIL_SECURE || process.env.SMTP_SECURE) === 'true';
  const from =
    process.env.MAIL_FROM ||
    process.env.SMTP_FROM ||
    'TRUE POWER SOLUTIONS <noreply@tps.local>';
  return { host, port, user, pass, secure, from };
}

function getTransporter() {
  if (_transporter) return _transporter;
  const { host, port, user, pass, secure } = getMailConfig();
  if (!host || !user || !pass) return null;

  _transporter = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: { user, pass }
  });
  return _transporter;
}

export function resetTransporterCache() {
  _transporter = null;
}

export async function verifySmtpConnection() {
  const transporter = getTransporter();
  if (!transporter) {
    return { configured: false, verified: false, message: 'SMTP/Mailtrap credentials not configured' };
  }
  try {
    await transporter.verify();
    return { configured: true, verified: true, message: 'SMTP connection verified' };
  } catch (err) {
    return { configured: true, verified: false, message: err.message };
  }
}

/**
 * sendMail — sends an email only when SMTP/Mailtrap is configured.
 * Returns true only if SMTP actually accepts the message.
 */
export async function sendMail({ to, subject, html, text }) {
  const transporter = getTransporter();
  if (!transporter) {
    console.info('[mailer] SMTP/Mailtrap not configured — email skipped:', subject);
    return false;
  }

  const { from } = getMailConfig();
  try {
    await transporter.sendMail({ from, to, subject, html, text });
    console.info('[mailer] Email sent:', subject, '->', to);
    return true;
  } catch (err) {
    console.error('[mailer] Email send failed:', err.message);
    return false;
  }
}

const wrapTemplate = ({ title, subtitle, bodyHtml }) => {
  const appName = process.env.APP_NAME || 'TRUE POWER SOLUTIONS CRM';
  return `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"/></head>
<body style="font-family:Arial,sans-serif;background:#f4f6f9;padding:32px 0;margin:0;">
  <div style="max-width:540px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 18px rgba(15,23,42,0.08);">
    <div style="background:linear-gradient(135deg,#0B2347,#0757C8);padding:28px 32px;text-align:center;">
      <h1 style="color:#ffffff;margin:0;font-size:20px;letter-spacing:0.5px;">${appName}</h1>
      ${subtitle ? `<p style="color:#bae6fd;margin:6px 0 0;font-size:13px;">${subtitle}</p>` : ''}
    </div>
    <div style="padding:28px 32px;color:#334155;font-size:14px;line-height:1.6;">
      ${title ? `<h2 style="color:#0B2347;margin:0 0 12px;font-size:18px;">${title}</h2>` : ''}
      ${bodyHtml}
      <hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0;"/>
      <p style="color:#94a3b8;font-size:12px;text-align:center;margin:0;">${appName} · Salem, Tamil Nadu</p>
    </div>
  </div>
</body>
</html>`;
};

export async function sendPasswordResetEmail({ to, name, resetUrl }) {
  const appName = process.env.APP_NAME || 'TRUE POWER SOLUTIONS CRM';
  const html = wrapTemplate({
    subtitle: 'Password Reset Request',
    bodyHtml: `
      <p>Hello <strong>${name}</strong>,</p>
      <p>We received a request to reset your password. Click the button below to set a new password. This link expires in <strong>30 minutes</strong>.</p>
      <div style="text-align:center;margin:28px 0;">
        <a href="${resetUrl}" style="background:#0757C8;color:#ffffff;text-decoration:none;padding:12px 28px;border-radius:8px;font-size:14px;font-weight:600;display:inline-block;">Reset Password</a>
      </div>
      <p style="color:#64748b;font-size:13px;">If you did not request this, you can safely ignore this email.</p>
    `
  });
  const text = `Hello ${name},\n\nReset your password (expires in 30 minutes):\n${resetUrl}\n\n${appName}`;
  return sendMail({ to, subject: `${appName} — Password Reset`, html, text });
}

export async function sendEmployeeWelcomeEmail({ to, name, username, loginUrl }) {
  const appName = process.env.APP_NAME || 'TRUE POWER SOLUTIONS';
  const html = wrapTemplate({
    subtitle: 'Employee Portal Access',
    title: 'Welcome to True Power Solutions',
    bodyHtml: `
      <p>Hello <strong>${name}</strong>,</p>
      <p>Your Employee Self-Service Portal account has been created.</p>
      <p><strong>Username / Email:</strong> ${username || to}</p>
      <p>Please sign in using the temporary password provided by your administrator and change it on first login.</p>
      ${loginUrl ? `<div style="text-align:center;margin:24px 0;"><a href="${loginUrl}" style="background:#0757C8;color:#ffffff;text-decoration:none;padding:12px 24px;border-radius:8px;font-size:14px;font-weight:600;display:inline-block;">Open Employee Portal</a></div>` : ''}
    `
  });
  const text = `Welcome ${name},\n\nYour Employee Portal account is ready (${username || to}).${loginUrl ? ` Sign in at: ${loginUrl}` : ''}`;
  return sendMail({ to, subject: `${appName} — Welcome to Employee Portal`, html, text });
}

export async function sendServiceBookingConfirmationEmail({ to, customerName, ticketId, serviceType, preferredDate }) {
  const appName = process.env.APP_NAME || 'TRUE POWER SOLUTIONS';
  const html = wrapTemplate({
    subtitle: 'Service Booking Confirmation',
    title: `Booking Received (${ticketId})`,
    bodyHtml: `
      <p>Dear <strong>${customerName}</strong>,</p>
      <p>Thank you for contacting True Power Solutions. Your service request has been registered.</p>
      <p><strong>Reference ID:</strong> ${ticketId}<br/>
         <strong>Service:</strong> ${serviceType}<br/>
         ${preferredDate ? `<strong>Preferred Date:</strong> ${preferredDate}` : ''}</p>
      <p>Our technical team will reach out shortly.</p>
    `
  });
  const text = `Dear ${customerName},\nYour service booking (${ticketId}) for ${serviceType} has been registered.\n${appName}`;
  return sendMail({ to, subject: `${appName} — Service Booking ${ticketId}`, html, text });
}

export async function sendLeadAssignmentEmail({ to, employeeName, leadRef, customerName, product }) {
  const appName = process.env.APP_NAME || 'TRUE POWER SOLUTIONS CRM';
  const html = wrapTemplate({
    subtitle: 'New Lead Assigned',
    title: `Lead ${leadRef}`,
    bodyHtml: `
      <p>Hello <strong>${employeeName}</strong>,</p>
      <p>A lead has been assigned to you:</p>
      <p><strong>Lead ID:</strong> ${leadRef}<br/>
         <strong>Customer:</strong> ${customerName}<br/>
         ${product ? `<strong>Product / Requirement:</strong> ${product}` : ''}</p>
    `
  });
  const text = `Hello ${employeeName},\nLead ${leadRef} (${customerName}) has been assigned to you.\n${appName}`;
  return sendMail({ to, subject: `${appName} — Lead Assigned (${leadRef})`, html, text });
}
