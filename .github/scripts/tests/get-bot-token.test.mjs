import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { generateJWT, resolveInstallationId } from '../get-bot-token.mjs';

test('generateJWT: uses the configured fork-local app id', () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwt = generateJWT(privateKey.export({ type: 'pkcs8', format: 'pem' }), '7654321');
  const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

  assert.equal(payload.iss, '7654321');
});

test('generateJWT: falls back to the default app id when the env var is unset', () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const previous = process.env.COMMITPERCLIP_APP_ID;
  delete process.env.COMMITPERCLIP_APP_ID;
  try {
    const jwt = generateJWT(privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
    assert.equal(payload.iss, '3718661');
  } finally {
    if (previous !== undefined) process.env.COMMITPERCLIP_APP_ID = previous;
  }
});

test('generateJWT: falls back to the default app id when the env var is empty', () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const previous = process.env.COMMITPERCLIP_APP_ID;
  process.env.COMMITPERCLIP_APP_ID = '';
  try {
    const jwt = generateJWT(privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const payload = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
    assert.equal(payload.iss, '3718661');
  } finally {
    if (previous === undefined) delete process.env.COMMITPERCLIP_APP_ID;
    else process.env.COMMITPERCLIP_APP_ID = previous;
  }
});

test('resolveInstallationId: uses the repo installation endpoint when repo context is available', async () => {
  const seenPaths = [];
  const installationId = await resolveInstallationId(async (path) => {
    seenPaths.push(path);
    return { id: 42 };
  }, 'jwt', 'paperclipai/paperclip', 'paperclipai');

  assert.equal(installationId, 42);
  assert.deepEqual(seenPaths, ['/repos/paperclipai/paperclip/installation']);
});

test('resolveInstallationId: falls back to the matching owner installation', async () => {
  const installationId = await resolveInstallationId(async () => ([
    { id: 1, account: { login: 'someone-else' } },
    { id: 7, account: { login: 'PaperclipAI' } },
  ]), 'jwt', undefined, 'paperclipai');

  assert.equal(installationId, 7);
});

test('resolveInstallationId: rejects ambiguous installations without repo or owner context', async () => {
  await assert.rejects(
    resolveInstallationId(async () => ([
      { id: 1, account: { login: 'org-one' } },
      { id: 2, account: { login: 'org-two' } },
    ]), 'jwt'),
    /Multiple commitperclip installations found/
  );
});
