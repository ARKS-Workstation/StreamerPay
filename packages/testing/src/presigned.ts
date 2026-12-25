import { createHash, createHmac } from 'node:crypto';

/** A request as it reaches the bucket. */
export interface PresignedRequest {
  method: 'GET' | 'PUT';
  url: string;
  /** What the client sends beside `Host`. */
  headers?: Record<string, string>;
}

export interface BucketOptions {
  secretAccessKey: string;
  now: Date;
}

/**
 * What DigitalOcean Spaces answers a presigned request with, worked out without a network: 200 while
 * the URL works, 403 when it has expired, or anything in it or in a signed header was changed. The
 * signature is checked by the rules of AWS Signature Version 4, written out here, so a test need not
 * believe the SDK that made the URL. The CDN passes a request on to the bucket, so a URL on its
 * hostname is checked for the bucket's own.
 */
export function answerPresigned(
  { method, url: address, headers = {} }: PresignedRequest,
  { secretAccessKey, now }: BucketOptions,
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

  const sent = new Map([
    ...Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value.trim()] as const),
    ['host', url.host.replace('.cdn.digitaloceanspaces.com', '.digitaloceanspaces.com')] as const,
  ]);
  const signed = param('X-Amz-SignedHeaders').split(';');
  // An `x-amz-` header that was not signed is an attempt to ask for more than the URL gives.
  if ([...sent.keys()].some((name) => name.startsWith('x-amz-') && !signed.includes(name))) {
    return 403;
  }
  const query = [...url.searchParams]
    .filter(([name]) => name !== 'X-Amz-Signature')
    .map(([name, value]) => [encode(name), encode(value)] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map((pair) => pair.join('='))
    .join('&');
  const request = [
    method,
    url.pathname,
    query,
    ...signed.map((name) => `${name}:${sent.get(name) ?? ''}`),
    '',
    signed.join(';'),
    'UNSIGNED-PAYLOAD',
  ];
  const scope = [date, region, service, 'aws4_request'];
  const toSign = ['AWS4-HMAC-SHA256', signedAt, scope.join('/'), sha256(request.join('\n'))];
  const key = scope.reduce<string | Buffer>(hmac, `AWS4${secretAccessKey}`);
  return hmac(key, toSign.join('\n')).toString('hex') === param('X-Amz-Signature') ? 200 : 403;
}

/** What Spaces answers a presigned GET with (`answerPresigned`). */
export const answerPresignedGet = (url: string, options: BucketOptions): 200 | 403 =>
  answerPresigned({ method: 'GET', url }, options);

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const hmac = (key: string | Buffer, text: string): Buffer =>
  createHmac('sha256', key).update(text).digest();
const encode = (text: string): string =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (letter) => `%${letter.charCodeAt(0).toString(16).toUpperCase()}`,
  );
