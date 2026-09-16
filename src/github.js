import { createAppAuth } from '@octokit/auth-app';
import { request as defaultRequest } from '@octokit/request';

const PER_PAGE = 100;

export function createInstallerRequest(config, installationId = config.installationId) {
  const request = defaultRequest.defaults({
    baseUrl: config.apiBaseUrl,
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'github-org-app-installer',
    },
  });

  const auth = createAppAuth({
    appId: config.appId,
    privateKey: config.privateKey,
    installationId,
    request,
  });

  return async (route, parameters = {}) => {
    const { token } = await auth({ type: 'installation' });
    return request(route, {
      ...parameters,
      headers: {
        ...parameters.headers,
        authorization: 'token ' + token,
      },
    });
  };
}

async function paginateArray(request, route, parameters) {
  const items = [];
  let page = 1;

  while (true) {
    const response = await request(route, { ...parameters, per_page: PER_PAGE, page });
    const pageItems = Array.isArray(response.data) ? response.data : [];
    items.push(...pageItems);

    if (pageItems.length < PER_PAGE) {
      return items;
    }

    page += 1;
  }
}

export async function listInstallableOrganizations({ request, enterprise }) {
  return paginateArray(request, 'GET /enterprises/{enterprise}/apps/installable_organizations', {
    enterprise,
  });
}

export async function listOrgInstallations({ request, enterprise, org }) {
  return paginateArray(request, 'GET /enterprises/{enterprise}/apps/organizations/{org}/installations', {
    enterprise,
    org,
  });
}

export async function listOrganizationWebhooks({ request, org }) {
  return paginateArray(request, 'GET /orgs/{org}/hooks', { org });
}

function comparableWebhookUrl(value) {
  try {
    return new URL(value).toString();
  } catch (_) {
    return value;
  }
}

export async function reconcileOrganizationWebhooks({ request, org, webhooks, log = console }) {
  const existingWebhooks = await listOrganizationWebhooks({ request, org });
  const results = [];

  for (const webhook of webhooks) {
    const destination = comparableWebhookUrl(webhook.config.url);
    const matches = existingWebhooks.filter((existing) => (
      existing.name === 'web' && comparableWebhookUrl(existing.config?.url) === destination
    ));

    if (matches.length > 1) {
      throw new Error(`Organization ${org} has multiple webhooks configured for ${destination}`);
    }

    const parameters = {
      org,
      name: webhook.name,
      active: webhook.active,
      events: webhook.events,
      config: webhook.config,
    };

    if (matches.length === 1) {
      const existing = matches[0];
      log.info({ org, url: destination, hookId: existing.id }, 'Updating organization webhook');
      const response = await request('PATCH /orgs/{org}/hooks/{hook_id}', {
        ...parameters,
        hook_id: existing.id,
      });
      results.push({ action: 'updated', webhook: response.data });
      continue;
    }

    log.info({ org, url: destination }, 'Creating organization webhook');
    const response = await request('POST /orgs/{org}/hooks', parameters);
    existingWebhooks.push(response.data);
    results.push({ action: 'created', webhook: response.data });
  }

  return results;
}

export async function deleteOrganizationWebhooks({ request, org, webhooks, log = console }) {
  const destinations = new Set(webhooks.map((webhook) => comparableWebhookUrl(webhook.config.url)));
  const existingWebhooks = await listOrganizationWebhooks({ request, org });
  const matchingWebhooks = existingWebhooks.filter((webhook) => (
    webhook.name === 'web' && destinations.has(comparableWebhookUrl(webhook.config?.url))
  ));

  for (const webhook of matchingWebhooks) {
    log.info({ org, url: webhook.config.url, hookId: webhook.id }, 'Deleting organization webhook');
    await request('DELETE /orgs/{org}/hooks/{hook_id}', {
      org,
      hook_id: webhook.id,
    });
  }

  return matchingWebhooks.map((webhook) => ({ action: 'deleted', webhook }));
}

export async function installAppOnOrg({ request, enterprise, org, targetApp, repositorySelection, repositories }) {
  const body = {
    enterprise,
    org,
    client_id: targetApp.clientId,
    repository_selection: repositorySelection,
  };

  if (repositorySelection === 'selected') {
    body.repositories = repositories;
  }

  const response = await request('POST /enterprises/{enterprise}/apps/organizations/{org}/installations', body);
  return response.data;
}

export async function uninstallAppFromOrg({ request, enterprise, org, installationId }) {
  await request('DELETE /enterprises/{enterprise}/apps/organizations/{org}/installations/{installation_id}', {
    enterprise,
    org,
    installation_id: installationId,
  });
}

export async function installAppsOnOrg({ request, enterprise, org, targetApps, repositorySelection, repositories, log = console }) {
  const installations = [];

  for (const targetApp of targetApps) {
    log.info({ org, clientId: targetApp.clientId }, 'Installing GitHub App on organization');
    const installation = await installAppOnOrg({
      request,
      enterprise,
      org,
      targetApp,
      repositorySelection,
      repositories,
    });
    installations.push(installation);
  }

  return installations;
}

export async function provisionOrganization({
  request,
  config,
  org,
  log = console,
  createOrganizationRequest = createInstallerRequest,
}) {
  const installations = await installAppsOnOrg({
    request,
    enterprise: config.enterprise,
    org,
    targetApps: config.targetApps,
    repositorySelection: config.repositorySelection,
    repositories: config.repositories,
    log,
  });
  const configuredWebhooks = config.organizationWebhooks || [];

  if (configuredWebhooks.length === 0) {
    return { installations, webhooks: [] };
  }

  let webhookManagerInstallation = installations.find((installation) => (
    installation.client_id === config.installerAppClientId
  ));

  if (!webhookManagerInstallation) {
    log.info({ org, clientId: config.installerAppClientId }, 'Installing webhook manager app on organization');
    webhookManagerInstallation = await installAppOnOrg({
      request,
      enterprise: config.enterprise,
      org,
      targetApp: { clientId: config.installerAppClientId },
      repositorySelection: 'none',
      repositories: [],
    });
  }

  if (Number(webhookManagerInstallation.app_id) !== config.appId) {
    throw new Error('INSTALLER_APP_CLIENT_ID must identify the app configured by INSTALLER_APP_ID');
  }
  if (webhookManagerInstallation.permissions?.organization_hooks !== 'write') {
    throw new Error('The installer app organization installation requires Webhooks: Read and write permission');
  }

  const organizationRequest = createOrganizationRequest(config, webhookManagerInstallation.id);
  const webhooks = await reconcileOrganizationWebhooks({
    request: organizationRequest,
    org,
    webhooks: configuredWebhooks,
    log,
  });

  return { installations, webhooks };
}

export async function installAppsInEnterprise({
  request,
  config,
  org,
  log = console,
  createOrganizationRequest = createInstallerRequest,
}) {
  const organizations = org ? [{ login: org }] : await listInstallableOrganizations({ request, enterprise: config.enterprise });
  const results = [];

  for (const organization of organizations) {
    const login = organization.login;
    try {
      const { installations, webhooks } = await provisionOrganization({
        request,
        config,
        org: login,
        log,
        createOrganizationRequest,
      });
      results.push({ org: login, installations, webhooks });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error({ org: login, error: message }, 'Failed to provision organization; continuing');
      results.push({ org: login, installations: [], webhooks: [], error: message });
    }
  }

  return results;
}

export async function uninstallAppsInEnterprise({
  request,
  config,
  org,
  log = console,
  createOrganizationRequest = createInstallerRequest,
}) {
  const organizations = org ? [{ login: org }] : await listInstallableOrganizations({ request, enterprise: config.enterprise });
  const targetClientIds = new Set(config.targetApps.map((app) => app.clientId));
  const results = [];

  for (const organization of organizations) {
    const login = organization.login;
    const installations = await listOrgInstallations({ request, enterprise: config.enterprise, org: login });
    const configuredWebhooks = config.organizationWebhooks || [];
    let webhooks = [];

    if (configuredWebhooks.length > 0) {
      let webhookManagerInstallation = installations.find((installation) => (
        installation.client_id === config.installerAppClientId
      ));
      let temporaryWebhookManagerInstallation;

      if (!webhookManagerInstallation) {
        const installerIsTarget = targetClientIds.has(config.installerAppClientId);
        log.info({ org: login, clientId: config.installerAppClientId }, 'Temporarily installing webhook manager app on organization');
        webhookManagerInstallation = await installAppOnOrg({
          request,
          enterprise: config.enterprise,
          org: login,
          targetApp: { clientId: config.installerAppClientId },
          repositorySelection: installerIsTarget ? config.repositorySelection : 'none',
          repositories: installerIsTarget ? config.repositories : [],
        });
        temporaryWebhookManagerInstallation = webhookManagerInstallation;
      }

      try {
        if (temporaryWebhookManagerInstallation && Number(webhookManagerInstallation.app_id) !== config.appId) {
          throw new Error('INSTALLER_APP_CLIENT_ID must identify the app configured by INSTALLER_APP_ID');
        }
        if (webhookManagerInstallation.permissions?.organization_hooks !== 'write') {
          throw new Error('The installer app organization installation requires Webhooks: Read and write permission');
        }

        const organizationRequest = createOrganizationRequest(config, webhookManagerInstallation.id);
        webhooks = await deleteOrganizationWebhooks({
          request: organizationRequest,
          org: login,
          webhooks: configuredWebhooks,
          log,
        });
      } finally {
        if (temporaryWebhookManagerInstallation) {
          log.info({
            org: login,
            installationId: temporaryWebhookManagerInstallation.id,
          }, 'Removing temporary webhook manager app installation');
          await uninstallAppFromOrg({
            request,
            enterprise: config.enterprise,
            org: login,
            installationId: temporaryWebhookManagerInstallation.id,
          });
        }
      }
    }

    const matchingInstallations = installations.filter((installation) => targetClientIds.has(installation.client_id));

    for (const installation of matchingInstallations) {
      log.info({ org: login, clientId: installation.client_id, installationId: installation.id }, 'Uninstalling GitHub App from organization');
      await uninstallAppFromOrg({
        request,
        enterprise: config.enterprise,
        org: login,
        installationId: installation.id,
      });
    }

    results.push({
      org: login,
      uninstalled: matchingInstallations.map((installation) => installation.id),
      webhooks,
    });
  }

  return results;
}
