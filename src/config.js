function required(name, env) {
  const value = env[name];
  if (value === undefined || value === null || String(value).trim() === '') {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return String(value).trim();
}

export function normalizePrivateKey(value) {
  const key = String(value).trim();
  if (key.includes('-----BEGIN')) {
    return key.replace(/\\n/g, '\n');
  }

  try {
    const decoded = Buffer.from(key, 'base64').toString('utf8').trim();
    if (decoded.includes('-----BEGIN')) {
      return decoded;
    }
  } catch (_) {
    // Fall through and return the original value.
  }

  return key;
}

export function parseList(value) {
  if (!value) {
    return [];
  }

  return String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseJsonOrBase64Json(value) {
  const encoded = String(value).trim();

  try {
    return JSON.parse(encoded);
  } catch (_) {
    try {
      return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    } catch (_) {
      throw new Error('ORGANIZATION_WEBHOOKS must be a JSON array or a base64-encoded JSON array');
    }
  }
}

function normalizeWebhookUrl(value, index) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new Error();
    }
    return url.toString();
  } catch (_) {
    throw new Error(`ORGANIZATION_WEBHOOKS[${index}].config.url must be an HTTP or HTTPS URL`);
  }
}

export function parseOrganizationWebhooks(value) {
  if (!value || String(value).trim() === '') {
    return [];
  }

  const definitions = parseJsonOrBase64Json(value);
  if (!Array.isArray(definitions)) {
    throw new Error('ORGANIZATION_WEBHOOKS must contain a JSON array');
  }

  const urls = new Set();
  return definitions.map((definition, index) => {
    if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
      throw new Error(`ORGANIZATION_WEBHOOKS[${index}] must be an object`);
    }

    const name = definition.name ?? 'web';
    if (name !== 'web') {
      throw new Error(`ORGANIZATION_WEBHOOKS[${index}].name must be "web"`);
    }

    if (!definition.config || typeof definition.config !== 'object' || Array.isArray(definition.config)) {
      throw new Error(`ORGANIZATION_WEBHOOKS[${index}].config must be an object`);
    }

    const url = normalizeWebhookUrl(definition.config.url, index);
    if (urls.has(url)) {
      throw new Error(`ORGANIZATION_WEBHOOKS contains more than one definition for ${url}`);
    }
    urls.add(url);

    const events = definition.events ?? ['push'];
    if (!Array.isArray(events) || events.length === 0 || events.some((event) => typeof event !== 'string' || !event.trim())) {
      throw new Error(`ORGANIZATION_WEBHOOKS[${index}].events must be a non-empty array of event names`);
    }

    const active = definition.active ?? true;
    if (typeof active !== 'boolean') {
      throw new Error(`ORGANIZATION_WEBHOOKS[${index}].active must be a boolean`);
    }

    const contentType = definition.config.content_type ?? 'json';
    if (!['json', 'form'].includes(contentType)) {
      throw new Error(`ORGANIZATION_WEBHOOKS[${index}].config.content_type must be "json" or "form"`);
    }

    const insecureSsl = String(definition.config.insecure_ssl ?? '0');
    if (!['0', '1'].includes(insecureSsl)) {
      throw new Error(`ORGANIZATION_WEBHOOKS[${index}].config.insecure_ssl must be 0 or 1`);
    }

    const secret = definition.config.secret;
    if (secret !== undefined && typeof secret !== 'string') {
      throw new Error(`ORGANIZATION_WEBHOOKS[${index}].config.secret must be a string`);
    }

    const config = {
      url,
      content_type: contentType,
      insecure_ssl: insecureSsl,
    };
    if (secret !== undefined) {
      config.secret = secret;
    }

    return {
      name,
      active,
      events: [...new Set(events.map((event) => event.trim()))],
      config,
    };
  });
}

export function loadConfig(env = process.env) {
  const repositorySelection = env.REPOSITORY_SELECTION || 'all';
  if (!['all', 'selected', 'none'].includes(repositorySelection)) {
    throw new Error('REPOSITORY_SELECTION must be one of: all, selected, none');
  }

  const repositories = parseList(env.SELECTED_REPOSITORIES);
  if (repositorySelection === 'selected' && repositories.length === 0) {
    throw new Error('SELECTED_REPOSITORIES is required when REPOSITORY_SELECTION is selected');
  }

  const organizationWebhooks = parseOrganizationWebhooks(env.ORGANIZATION_WEBHOOKS);
  const installerAppClientId = String(env.INSTALLER_APP_CLIENT_ID ?? '').trim();
  if (organizationWebhooks.length > 0 && !installerAppClientId) {
    throw new Error('INSTALLER_APP_CLIENT_ID is required when ORGANIZATION_WEBHOOKS is configured');
  }

  return {
    enterprise: required('GITHUB_ENTERPRISE_SLUG', env),
    appId: Number(required('INSTALLER_APP_ID', env)),
    installerAppClientId,
    installationId: Number(required('INSTALLER_APP_INSTALLATION_ID', env)),
    privateKey: normalizePrivateKey(required('INSTALLER_APP_PRIVATE_KEY', env)),
    webhookSecret: String(env.WEBHOOK_SECRET ?? '').trim(),
    apiBaseUrl: env.GITHUB_API_BASE_URL || 'https://api.github.com',
    targetApps: parseList(required('TARGET_APP_CLIENT_IDS', env)).map((clientId) => ({ clientId })),
    repositorySelection,
    repositories,
    organizationWebhooks,
  };
}
