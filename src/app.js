import { createInstallerRequest, provisionOrganization } from './github.js';
import { loadConfig } from './config.js';

export default function app(appInstance, options = {}) {
  appInstance.on('organization.member_added', async (context) => {
    if (context.payload.membership?.role !== 'admin') {
      return;
    }

    const config = options.config || loadConfig();
    const organization = context.payload.organization;
    const org = organization && organization.login;

    if (!org) {
      context.log.warn('Received organization.member_added webhook without organization.login');
      return;
    }

    const request = options.request || createInstallerRequest(config);
    await provisionOrganization({
      request,
      config,
      org,
      log: context.log,
      createOrganizationRequest: options.createOrganizationRequest,
    });
  });
}
