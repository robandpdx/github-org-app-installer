import {
  loadConfig,
  normalizePrivateKey,
  parseList,
  parseOrganizationWebhooks,
} from '../src/config.js';

const baseEnv = {
  GITHUB_ENTERPRISE_SLUG: 'octo-enterprise',
  INSTALLER_APP_ID: '123',
  INSTALLER_APP_INSTALLATION_ID: '456',
  INSTALLER_APP_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----',
  WEBHOOK_SECRET: 'secret',
  TARGET_APP_CLIENT_IDS: 'Iv1.first,Iv1.second',
};

test('loads required configuration and target app client IDs', () => {
  const config = loadConfig(baseEnv);

  expect(config.enterprise).toBe('octo-enterprise');
  expect(config.appId).toBe(123);
  expect(config.installationId).toBe(456);
  expect(config.privateKey).toContain('\nabc\n');
  expect(config.targetApps).toEqual([{ clientId: 'Iv1.first' }, { clientId: 'Iv1.second' }]);
  expect(config.repositorySelection).toBe('all');
});

test('requires repositories for selected repository installations', () => {
  expect(() => loadConfig({ ...baseEnv, REPOSITORY_SELECTION: 'selected' })).toThrow('SELECTED_REPOSITORIES');
});

test('allows the webhook secret to be omitted', () => {
  const { WEBHOOK_SECRET, ...envWithoutWebhookSecret } = baseEnv;

  expect(loadConfig(envWithoutWebhookSecret).webhookSecret).toBe('');
  expect(loadConfig({ ...baseEnv, WEBHOOK_SECRET: '  ' }).webhookSecret).toBe('');
});

test('normalizes base64 private keys', () => {
  const pem = '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----';
  expect(normalizePrivateKey(Buffer.from(pem).toString('base64'))).toBe(pem);
});

test('parses comma-separated lists', () => {
  expect(parseList(' one, two ,, three ')).toEqual(['one', 'two', 'three']);
});

test('loads base64-encoded organization webhook definitions with secure defaults', () => {
  const definitions = [{
    config: { url: 'https://hooks.example.com/github', secret: 'delivery-secret' },
    events: ['push', 'pull_request', 'push'],
  }];
  const config = loadConfig({
    ...baseEnv,
    INSTALLER_APP_CLIENT_ID: 'Iv1.installer',
    ORGANIZATION_WEBHOOKS: Buffer.from(JSON.stringify(definitions)).toString('base64'),
  });

  expect(config.installerAppClientId).toBe('Iv1.installer');
  expect(config.organizationWebhooks).toEqual([{
    name: 'web',
    active: true,
    events: ['push', 'pull_request'],
    config: {
      url: 'https://hooks.example.com/github',
      content_type: 'json',
      insecure_ssl: '0',
      secret: 'delivery-secret',
    },
  }]);
});

test('requires the installer app client ID when organization webhooks are configured', () => {
  expect(() => loadConfig({
    ...baseEnv,
    ORGANIZATION_WEBHOOKS: '[{"config":{"url":"https://hooks.example.com"}}]',
  })).toThrow('INSTALLER_APP_CLIENT_ID');
});

test('rejects duplicate organization webhook destination URLs', () => {
  expect(() => parseOrganizationWebhooks(JSON.stringify([
    { config: { url: 'https://hooks.example.com/github' } },
    { config: { url: 'https://hooks.example.com/github' } },
  ]))).toThrow('more than one definition');
});
