#!/usr/bin/env node
import { loadConfig } from '../src/config.js';
import { createInstallerRequest, installAppsInEnterprise, uninstallAppsInEnterprise } from '../src/github.js';

function parseArgs(argv) {
  const args = { command: argv[2], org: undefined };

  for (let index = 3; index < argv.length; index += 1) {
    if (argv[index] === '--org') {
      args.org = argv[index + 1];
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${argv[index]}`);
    }
  }

  return args;
}

function printUsage() {
  console.error('Usage: node bin/manage-installations.js <install-all|uninstall-all> [--org ORG_LOGIN]');
}

async function main() {
  const { command, org } = parseArgs(process.argv);
  if (!['install-all', 'uninstall-all'].includes(command)) {
    printUsage();
    process.exitCode = 1;
    return;
  }

  const config = loadConfig();
  const request = createInstallerRequest(config);
  const operation = command === 'install-all' ? installAppsInEnterprise : uninstallAppsInEnterprise;
  const results = await operation({ request, config, org });
  const resultKey = command === 'install-all' ? 'installations' : 'uninstalled';
  const installationCount = results.reduce((total, result) => total + result[resultKey].length, 0);
  const webhookCount = results.reduce((total, result) => total + (result.webhooks || []).length, 0);
  const failureCount = results.filter((result) => result.error).length;
  const action = command === 'install-all' ? 'installed' : 'uninstalled';
  const webhookAction = command === 'install-all' ? 'reconciled' : 'deleted';
  const organizationLabel = results.length === 1 ? 'organization' : 'organizations';
  const appLabel = installationCount === 1 ? 'app' : 'apps';
  const webhookLabel = webhookCount === 1 ? 'webhook' : 'webhooks';
  const failureSummary = failureCount > 0 ? `; ${failureCount} ${failureCount === 1 ? 'organization' : 'organizations'} failed` : '';
  console.log(`Processed ${results.length} ${organizationLabel}; ${installationCount} ${appLabel} ${action}; ${webhookCount} ${webhookLabel} ${webhookAction}${failureSummary}.`);

  if (failureCount > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
