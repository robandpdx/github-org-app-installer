import {
  installAppOnOrg,
  installAppsInEnterprise,
  provisionOrganization,
  reconcileOrganizationWebhooks,
  uninstallAppsInEnterprise,
} from '../src/github.js';
import { jest } from '@jest/globals';

test('installs a target app on an enterprise organization', async () => {
  const request = jest.fn().mockResolvedValue({ data: { id: 99 } });

  await expect(installAppOnOrg({
    request,
    enterprise: 'octo-enterprise',
    org: 'octo-org',
    targetApp: { clientId: 'Iv1.app' },
    repositorySelection: 'all',
    repositories: [],
  })).resolves.toEqual({ id: 99 });

  expect(request).toHaveBeenCalledWith('POST /enterprises/{enterprise}/apps/organizations/{org}/installations', {
    enterprise: 'octo-enterprise',
    org: 'octo-org',
    client_id: 'Iv1.app',
    repository_selection: 'all',
  });
});

test('installs configured apps across installable enterprise organizations', async () => {
  const request = jest.fn()
    .mockResolvedValueOnce({ data: [{ login: 'org-a' }, { login: 'org-b' }] })
    .mockResolvedValueOnce({ data: { id: 1 } })
    .mockResolvedValueOnce({ data: { id: 2 } });

  const results = await installAppsInEnterprise({
    request,
    config: {
      enterprise: 'enterprise',
      targetApps: [{ clientId: 'Iv1.app' }],
      repositorySelection: 'none',
      repositories: [],
    },
    log: { info: jest.fn() },
  });

  expect(results).toEqual([
    { org: 'org-a', installations: [{ id: 1 }], webhooks: [] },
    { org: 'org-b', installations: [{ id: 2 }], webhooks: [] },
  ]);
});

test('continues installing organizations after an organization token request fails', async () => {
  const request = jest.fn(async (route, parameters) => {
    if (route === 'GET /enterprises/{enterprise}/apps/installable_organizations') {
      return { data: [{ login: 'org-a' }, { login: 'org-b' }] };
    }

    return { data: {
      id: parameters.org === 'org-a' ? 10 : 20,
      app_id: 100,
      client_id: 'Iv1.installer',
      permissions: { organization_hooks: 'write' },
    } };
  });
  const allowListError = new Error('Organization has an IP allow list enabled');
  const createOrganizationRequest = jest.fn((_config, installationId) => {
    if (installationId === 10) {
      return jest.fn().mockRejectedValue(allowListError);
    }

    return jest.fn(async (route) => {
      if (route === 'GET /orgs/{org}/hooks') {
        return { data: [] };
      }
      return { data: { id: 30 } };
    });
  });
  const log = { info: jest.fn(), error: jest.fn() };
  const webhook = {
    name: 'web',
    active: true,
    events: ['push'],
    config: { url: 'https://hooks.example.com/events' },
  };

  await expect(installAppsInEnterprise({
    request,
    config: {
      enterprise: 'enterprise',
      appId: 100,
      installerAppClientId: 'Iv1.installer',
      targetApps: [{ clientId: 'Iv1.installer' }],
      repositorySelection: 'none',
      repositories: [],
      organizationWebhooks: [webhook],
    },
    log,
    createOrganizationRequest,
  })).resolves.toEqual([
    {
      org: 'org-a',
      installations: [],
      webhooks: [],
      error: allowListError.message,
    },
    {
      org: 'org-b',
      installations: [{
        id: 20,
        app_id: 100,
        client_id: 'Iv1.installer',
        permissions: { organization_hooks: 'write' },
      }],
      webhooks: [{ action: 'created', webhook: { id: 30 } }],
    },
  ]);

  expect(log.error).toHaveBeenCalledWith(
    { org: 'org-a', error: allowListError.message },
    'Failed to provision organization; continuing',
  );
  expect(createOrganizationRequest).toHaveBeenCalledTimes(2);
});

test('uninstalls matching target app installations only', async () => {
  const request = jest.fn()
    .mockResolvedValueOnce({ data: [{ login: 'org-a' }] })
    .mockResolvedValueOnce({ data: [
      { id: 10, client_id: 'Iv1.keep' },
      { id: 11, client_id: 'Iv1.remove' },
    ] })
    .mockResolvedValueOnce({ data: undefined });

  const results = await uninstallAppsInEnterprise({
    request,
    config: {
      enterprise: 'enterprise',
      targetApps: [{ clientId: 'Iv1.remove' }],
    },
    log: { info: jest.fn() },
  });

  expect(results).toEqual([{ org: 'org-a', uninstalled: [11], webhooks: [] }]);
  expect(request).toHaveBeenLastCalledWith(
    'DELETE /enterprises/{enterprise}/apps/organizations/{org}/installations/{installation_id}',
    { enterprise: 'enterprise', org: 'org-a', installation_id: 11 },
  );
});

test('deletes configured organization webhooks before uninstalling target apps', async () => {
  const calls = [];
  const matchingWebhook = {
    id: 20,
    name: 'web',
    config: { url: 'https://hooks.example.com/events' },
  };
  const request = jest.fn(async (route) => {
    calls.push(route);
    if (route === 'GET /enterprises/{enterprise}/apps/installable_organizations') {
      return { data: [{ login: 'org-a' }] };
    }
    if (route === 'GET /enterprises/{enterprise}/apps/organizations/{org}/installations') {
      return { data: [
        {
          id: 10,
          client_id: 'Iv1.installer',
          permissions: { organization_hooks: 'write' },
        },
        { id: 11, client_id: 'Iv1.target' },
      ] };
    }
    return { data: undefined };
  });
  const organizationRequest = jest.fn(async (route) => {
    calls.push(route);
    if (route === 'GET /orgs/{org}/hooks') {
      return { data: [
        matchingWebhook,
        { id: 21, name: 'web', config: { url: 'https://unrelated.example.com/events' } },
      ] };
    }
    return { data: undefined };
  });
  const createOrganizationRequest = jest.fn().mockReturnValue(organizationRequest);
  const config = {
    enterprise: 'enterprise',
    appId: 100,
    installerAppClientId: 'Iv1.installer',
    targetApps: [{ clientId: 'Iv1.target' }],
    organizationWebhooks: [{ config: { url: 'https://hooks.example.com/events' } }],
  };

  await expect(uninstallAppsInEnterprise({
    request,
    config,
    log: { info: jest.fn() },
    createOrganizationRequest,
  })).resolves.toEqual([{
    org: 'org-a',
    uninstalled: [11],
    webhooks: [{ action: 'deleted', webhook: matchingWebhook }],
  }]);

  expect(createOrganizationRequest).toHaveBeenCalledWith(config, 10);
  expect(calls).toEqual([
    'GET /enterprises/{enterprise}/apps/installable_organizations',
    'GET /enterprises/{enterprise}/apps/organizations/{org}/installations',
    'GET /orgs/{org}/hooks',
    'DELETE /orgs/{org}/hooks/{hook_id}',
    'DELETE /enterprises/{enterprise}/apps/organizations/{org}/installations/{installation_id}',
  ]);
});

test('temporarily installs the webhook manager when it is absent during uninstall', async () => {
  const calls = [];
  const request = jest.fn(async (route) => {
    calls.push(route);
    if (route === 'GET /enterprises/{enterprise}/apps/installable_organizations') {
      return { data: [{ login: 'org-a' }] };
    }
    if (route === 'GET /enterprises/{enterprise}/apps/organizations/{org}/installations') {
      return { data: [] };
    }
    if (route === 'POST /enterprises/{enterprise}/apps/organizations/{org}/installations') {
      return { data: {
        id: 10,
        app_id: 100,
        client_id: 'Iv1.installer',
        permissions: { organization_hooks: 'write' },
      } };
    }
    return { data: undefined };
  });
  const organizationRequest = jest.fn(async (route) => {
    calls.push(route);
    return { data: [] };
  });

  await expect(uninstallAppsInEnterprise({
    request,
    config: {
      enterprise: 'enterprise',
      appId: 100,
      installerAppClientId: 'Iv1.installer',
      targetApps: [{ clientId: 'Iv1.target' }],
      repositorySelection: 'all',
      repositories: [],
      organizationWebhooks: [{ config: { url: 'https://hooks.example.com/events' } }],
    },
    log: { info: jest.fn() },
    createOrganizationRequest: jest.fn().mockReturnValue(organizationRequest),
  })).resolves.toEqual([{ org: 'org-a', uninstalled: [], webhooks: [] }]);

  expect(calls).toEqual([
    'GET /enterprises/{enterprise}/apps/installable_organizations',
    'GET /enterprises/{enterprise}/apps/organizations/{org}/installations',
    'POST /enterprises/{enterprise}/apps/organizations/{org}/installations',
    'GET /orgs/{org}/hooks',
    'DELETE /enterprises/{enterprise}/apps/organizations/{org}/installations/{installation_id}',
  ]);
});

test('creates missing organization webhooks and updates matches by destination URL', async () => {
  const request = jest.fn()
    .mockResolvedValueOnce({ data: [{
      id: 10,
      name: 'web',
      config: { url: 'https://existing.example.com/events' },
    }] })
    .mockResolvedValueOnce({ data: { id: 10 } })
    .mockResolvedValueOnce({ data: {
      id: 11,
      name: 'web',
      config: { url: 'https://new.example.com/events' },
    } });
  const existingDefinition = {
    name: 'web',
    active: true,
    events: ['push'],
    config: {
      url: 'https://existing.example.com/events',
      content_type: 'json',
      insecure_ssl: '0',
      secret: 'existing-secret',
    },
  };
  const newDefinition = {
    name: 'web',
    active: false,
    events: ['issues'],
    config: {
      url: 'https://new.example.com/events',
      content_type: 'json',
      insecure_ssl: '0',
    },
  };

  await expect(reconcileOrganizationWebhooks({
    request,
    org: 'octo-org',
    webhooks: [existingDefinition, newDefinition],
    log: { info: jest.fn() },
  })).resolves.toEqual([
    { action: 'updated', webhook: { id: 10 } },
    { action: 'created', webhook: { id: 11, name: 'web', config: { url: 'https://new.example.com/events' } } },
  ]);

  expect(request).toHaveBeenNthCalledWith(1, 'GET /orgs/{org}/hooks', {
    org: 'octo-org',
    per_page: 100,
    page: 1,
  });
  expect(request).toHaveBeenNthCalledWith(2, 'PATCH /orgs/{org}/hooks/{hook_id}', {
    org: 'octo-org',
    hook_id: 10,
    ...existingDefinition,
  });
  expect(request).toHaveBeenNthCalledWith(3, 'POST /orgs/{org}/hooks', {
    org: 'octo-org',
    ...newDefinition,
  });
});

test('rejects ambiguous existing organization webhooks with the same destination URL', async () => {
  const request = jest.fn().mockResolvedValue({ data: [
    { id: 10, name: 'web', config: { url: 'https://hooks.example.com/events' } },
    { id: 11, name: 'web', config: { url: 'https://hooks.example.com/events' } },
  ] });

  await expect(reconcileOrganizationWebhooks({
    request,
    org: 'octo-org',
    webhooks: [{
      name: 'web',
      active: true,
      events: ['push'],
      config: { url: 'https://hooks.example.com/events' },
    }],
  })).rejects.toThrow('multiple webhooks');
});

test('provisions organization webhooks with an organization installation of the installer app', async () => {
  const request = jest.fn()
    .mockResolvedValueOnce({ data: { id: 20, app_id: 200, client_id: 'Iv1.target' } })
    .mockResolvedValueOnce({ data: {
      id: 30,
      app_id: 100,
      client_id: 'Iv1.installer',
      permissions: { organization_hooks: 'write' },
    } });
  const organizationRequest = jest.fn()
    .mockResolvedValueOnce({ data: [] })
    .mockResolvedValueOnce({ data: { id: 40 } });
  const createOrganizationRequest = jest.fn().mockReturnValue(organizationRequest);
  const webhook = {
    name: 'web',
    active: true,
    events: ['push'],
    config: {
      url: 'https://hooks.example.com/events',
      content_type: 'json',
      insecure_ssl: '0',
    },
  };
  const config = {
    enterprise: 'enterprise',
    appId: 100,
    installerAppClientId: 'Iv1.installer',
    targetApps: [{ clientId: 'Iv1.target' }],
    repositorySelection: 'all',
    repositories: [],
    organizationWebhooks: [webhook],
  };

  await expect(provisionOrganization({
    request,
    config,
    org: 'octo-org',
    log: { info: jest.fn() },
    createOrganizationRequest,
  })).resolves.toEqual({
    installations: [{ id: 20, app_id: 200, client_id: 'Iv1.target' }],
    webhooks: [{ action: 'created', webhook: { id: 40 } }],
  });

  expect(request).toHaveBeenNthCalledWith(2, 'POST /enterprises/{enterprise}/apps/organizations/{org}/installations', {
    enterprise: 'enterprise',
    org: 'octo-org',
    client_id: 'Iv1.installer',
    repository_selection: 'none',
  });
  expect(createOrganizationRequest).toHaveBeenCalledWith(config, 30);
  expect(organizationRequest).toHaveBeenLastCalledWith('POST /orgs/{org}/hooks', {
    org: 'octo-org',
    ...webhook,
  });
});

test('requires Webhooks write permission on the installer app organization installation', async () => {
  const request = jest.fn()
    .mockResolvedValueOnce({ data: { id: 20, app_id: 200, client_id: 'Iv1.target' } })
    .mockResolvedValueOnce({ data: {
      id: 30,
      app_id: 100,
      client_id: 'Iv1.installer',
      permissions: { organization_hooks: 'read' },
    } });

  await expect(provisionOrganization({
    request,
    config: {
      enterprise: 'enterprise',
      appId: 100,
      installerAppClientId: 'Iv1.installer',
      targetApps: [{ clientId: 'Iv1.target' }],
      repositorySelection: 'all',
      repositories: [],
      organizationWebhooks: [{ config: { url: 'https://hooks.example.com/events' } }],
    },
    org: 'octo-org',
    log: { info: jest.fn() },
  })).rejects.toThrow('Webhooks: Read and write');
});
