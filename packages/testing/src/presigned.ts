import { createHash, createHmac } from 'node:crypto';

/**
 * What DigitalOcean Spaces answers a presigned GET with, worked out without a network: 200 while the
 * URL works, 403 when it has expired or anything in it was changed. The signature is checked by the
 * rules of AWS Signature Version 4, written out here, so a test need not believe the SDK that made
 * the URL. The CDN passes a request on to the bucket, so a URL on its hostname is checked for the
 * bucket's own.
 */
export function answerPresignedGet(
  address: string,
  { secretAccessKey, now }: { secretAccessKey: string; now: Date },
): 200 | 403 {
  const url = new URL(address);
  const param = (name: string) => url.searchParams.get(name) ?? '';
  const [, date = '', region = '', service = ''] = param('X-Amz-Credential').split('/');
  const signedAt = param('X-Amz-Date');
  const from = Date.parse(
    signedAt.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'),
  );
  const until = from + Number(param('X-Amz-Expires')) * 1000;
  if (!(from <= now.getTime() && now.getTime() < until)) return 403;

  const query = [...url.searchParams]
    .filter(([name]) => name !== 'X-Amz-Signature')
    .map(([name, value]) => [encode(name), encode(value)] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map((pair) => pair.join('='))
    .join('&');
  const host = url.host.replace('.cdn.digitaloceanspaces.com', '.digitaloceanspaces.com');
  const request = ['GET', url.pathname, query, `host:${host}`, '', 'host', 'UNSIGNED-PAYLOAD'];
  const scope = [date, region, service, 'aws4_request'];
  const toSign = ['AWS4-HMAC-SHA256', signedAt, scope.join('/'), sha256(request.join('\n'))];
  const key = scope.reduce<string | Buffer>(hmac, `AWS4${secretAccessKey}`);
  return hmac(key, toSign.join('\n')).toString('hex') === param('X-Amz-Signature') ? 200 : 403;
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const hmac = (key: string | Buffer, text: string): Buffer =>
  createHmac('sha256', key).update(text).digest();
const encode = (text: string): string =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (letter) => `%${letter.charCodeAt(0).toString(16).toUpperCase()}`,
  );
