import sgMail from '@sendgrid/mail';
import { SENDGRID_FROM } from '../config';

const Api_key = process.env.SENDGRID_API_KEY as string;

export default async function mail(
  name: string,
  email: string,
  subject: string,
  html: string
) {
  sgMail.setApiKey(Api_key);
  // Legacy Express path. Same sender and Reply-To as the Worker (MAIL_FROM).
  const msg = {
    to: email,
    from: process.env.MAIL_FROM || 'Zynvo <team@zynvosocial.com>',
    replyTo: process.env.MAIL_REPLY_TO || 'team@zynvosocial.com',
    subject: subject,
    text: html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
    html: html,
  };

  const response = await sgMail.send(msg);

  if (response) {
    console.log('Sent email');
    return true
  } else {
    console.log('some error occured');
    return false
  }
}
