import { env } from '../../config/env.js';

const URL = 'https://www.fast2sms.com/dev/bulkV2';

/**
 * Sends a code through Fast2SMS. Not used until SMS_LIVE=true and FAST2SMS_API_KEY are set.
 * With FAST2SMS_SENDER_ID and FAST2SMS_TEMPLATE_ID it uses the DLT route, otherwise the OTP route.
 */
export async function sendFast2Sms({ phone, code }) {
  const { apiKey, senderId, templateId } = env.sms;
  const numbers = String(phone).replace(/\D/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(numbers)) throw new Error('Only Indian mobile numbers can get an SMS code');
  const body =
    senderId && templateId
      ? { route: 'dlt', sender_id: senderId, message: templateId, variables_values: `${code}|`, numbers, flash: 0 }
      : { route: 'otp', variables_values: code, numbers, flash: 0 };
  const res = await fetch(URL, {
    method: 'POST',
    headers: { authorization: apiKey, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || out.return !== true) {
    // Never log the number or the code.
    throw new Error(`Fast2SMS refused: ${res.status} ${[].concat(out.message || '').join(' ')}`.trim());
  }
}
