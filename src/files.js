// Quote files live in the PRIVATE S3 bucket procureflow-quotes. The browser never gets the bucket:
// it uploads with a 5-minute presigned POST (max 5 MB, fixed content type) and downloads with a
// 5-minute presigned GET that is issued only after the access check and a file-signature check.
const crypto = require('crypto');
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { createPresignedPost } = require('@aws-sdk/s3-presigned-post');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { AppError, logger } = require('procureflow-lib');

const BUCKET = process.env.QUOTES_BUCKET || 'procureflow-quotes';
const MAX_BYTES = 5 * 1024 * 1024;
const TYPES = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg' };

let internal;
let publicClient;
// Inside the Floci Lambda container the SDK uses the internal endpoint; links given to the
// browser must use the address the browser can reach (S3_PUBLIC_ENDPOINT, e.g. http://localhost:4566).
const s3 = () => { internal = internal || new S3Client({ forcePathStyle: true }); return internal; };
const s3Public = () => {
  if (!publicClient) {
    publicClient = process.env.S3_PUBLIC_ENDPOINT
      ? new S3Client({ endpoint: process.env.S3_PUBLIC_ENDPOINT, forcePathStyle: true })
      : s3();
  }
  return publicClient;
};

async function uploadForm(requestId, contentType) {
  const ext = TYPES[contentType];
  if (!ext) throw new AppError(400, 'UNSUPPORTED_FILE_TYPE', 'Only PDF, PNG or JPEG quotes are accepted');
  const key = `quotes/${requestId}/${crypto.randomUUID()}.${ext}`;
  const post = await createPresignedPost(s3Public(), {
    Bucket: BUCKET,
    Key: key,
    Conditions: [['content-length-range', 1, MAX_BYTES], ['eq', '$Content-Type', contentType]],
    Fields: { 'Content-Type': contentType },
    Expires: 300,
  });
  return { key, url: post.url, fields: post.fields, maxBytes: MAX_BYTES, expiresIn: 300 };
}

// First bytes of each allowed type ("magic numbers").
function signatureMatches(type, buf) {
  if (type === 'application/pdf') return buf.slice(0, 4).toString('latin1') === '%PDF';
  if (type === 'image/png') return buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (type === 'image/jpeg') return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  return false;
}

async function downloadLink(key, type, filename) {
  let head;
  try {
    const out = await s3().send(new GetObjectCommand({ Bucket: BUCKET, Key: key, Range: 'bytes=0-7' }));
    head = Buffer.from(await out.Body.transformToByteArray());
  } catch (e) {
    if (e.name === 'NoSuchKey' || (e.$metadata && e.$metadata.httpStatusCode === 404)) {
      throw new AppError(404, 'FILE_NOT_UPLOADED', 'The quote file has not been uploaded yet');
    }
    throw e;
  }
  if (!signatureMatches(type, head)) {
    logger.warn('QUOTE_FILE_SIGNATURE_MISMATCH', { key, type });
    throw new AppError(422, 'FILE_REJECTED', 'The uploaded file is not a real PDF/PNG/JPEG and was blocked');
  }
  const url = await getSignedUrl(s3Public(), new GetObjectCommand({
    Bucket: BUCKET, Key: key, ResponseContentDisposition: `attachment; filename="${filename}"`, ResponseContentType: type,
  }), { expiresIn: 300 });
  return { url, expiresIn: 300 };
}

module.exports = { uploadForm, downloadLink, TYPES, MAX_BYTES };
