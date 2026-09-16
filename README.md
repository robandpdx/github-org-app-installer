# github-org-app-installer

A Probot app packaged as an AWS SAM application that installs one or more enterprise-owned GitHub Apps when an organization administrator is added. There is no way to capture organization creation events outsite of audit log streaming. However, upon creation of an organization, an admin user is immediately added to the organization. So essentially, listening to the `organization.member_added` event is the next best thing to the non-existent `organization.created` event.  

## What it does

- Receives `organization.member_added` deliveries from a global enterprise webhook.
- Ignores the delivery unless `membership.role` is `admin`. The first administrator added during organization creation acts as the new-organization signal.
- Authenticates as the installer app's enterprise installation.
- Installs the configured organization-level GitHub App client IDs into the new organization by using GitHub's enterprise organization installation APIs.
- Optionally creates or updates one or more organization webhooks after the app installations complete.
- Provides a CLI for one-time installation or uninstallation across all installable organizations in the enterprise.

## GitHub App and webhook requirements

Create an installer app and one or more target apps as described in GitHub's [automating app installations guide](https://docs.github.com/en/enterprise-cloud@latest/admin/managing-github-apps-for-your-enterprise/automate-installations):

1. **Installer app** owned by the enterprise:
   - Installed on the enterprise account.
   - Under **Enterprise permissions**, has **Enterprise organization installations: Read and write**.
   - When organization webhooks are configured, also has **Webhooks: Read and write** under **Organization permissions**. The solution installs this same app on each organization with no repository access so it can manage the organization's webhooks.
   - Does not need its GitHub App webhook enabled for this deployment. Apps installed on an enterprise do not receive GitHub App webhook deliveries.
2. **One or more target organization apps** owned by the enterprise:
   - Each app has whatever organization/repository permissions your automation requires.
   - Their client IDs are supplied to this app at deploy time as a comma-delimited list.

Configure a separate **global enterprise webhook** under the enterprise's settings:

- Set the payload URL to the deployed `WebhookUrl` stack output.
- Set the content type to `application/json`.
- Select **Let me select individual events**, then subscribe to **Organization**.
- Set a webhook secret and deploy the same value as `WebhookSecret` when signature verification is required.

The **Organization** event sends the `member_added` action used by this application. Other Organization actions and members whose role is not `admin` are ignored. Global enterprise webhook subscriptions are not controlled by GitHub App permissions.

If an organization-installed GitHub App webhook is used instead, the app needs **Members: Read-only** under **Organization permissions** before it can subscribe to **Organization**. That does not replace the global webhook for this use case because an app installed only on the enterprise cannot receive GitHub App webhooks.

You can supply multiple target app client IDs as a comma-delimited list.

## Configure organization webhooks

Organization webhooks are optional and separate from the global enterprise webhook that invokes this application. They use GitHub's [organization webhooks REST API](https://docs.github.com/en/rest/orgs/webhooks) and are supplied as a JSON array. The deployment value may be either JSON or base64-encoded JSON; base64 is recommended to avoid shell quoting problems.

For example, create an `organization-webhooks.json` file containing:

```json
[
   {
      "name": "web",
      "active": true,
      "events": ["push", "pull_request"],
      "config": {
         "url": "https://hooks.example.com/github/code-events",
         "content_type": "json",
         "secret": "replace-with-a-delivery-secret",
         "insecure_ssl": "0"
      }
   },
   {
      "name": "web",
      "active": true,
      "events": ["issues", "issue_comment"],
      "config": {
         "url": "https://hooks.example.com/github/work-items",
         "content_type": "json",
         "secret": "replace-with-another-delivery-secret",
         "insecure_ssl": "0"
      }
   }
]
```

`config.url` is required. The other fields have these defaults:

- `name`: `web`, the only value accepted by GitHub.
- `active`: `true`.
- `events`: `["push"]`; use `["*"]` for all supported events.
- `config.content_type`: `json`.
- `config.insecure_ssl`: `"0"`, which verifies TLS certificates. Do not use `"1"` in production.
- `config.secret`: omitted. It can be supplied to sign deliveries.

The reconciliation is idempotent by destination URL. For each definition, the application lists the organization's webhooks and:

- Updates the hook when exactly one `web` hook has the same normalized `config.url`.
- Creates the hook when no match exists.
- Fails without choosing a hook when duplicate matches already exist.

Unrelated webhooks are not changed or deleted. Removing a definition or changing its URL during `install-all` does not remove the old webhook; run `uninstall-all` with the previous definition or delete that webhook separately. Existing hooks are updated with the complete configured payload on every install because GitHub does not return webhook secrets. Omitting `config.secret` therefore removes a previously configured secret from a matched hook.

## Deploy with AWS SAM

Install dependencies first:

```sh
npm install
```

When configuring organization webhooks, encode the definitions before deploying:

```sh
export ORGANIZATION_WEBHOOKS="$(base64 < organization-webhooks.json | tr -d '\n')"
```

Deploy the Lambda function URL with SAM:

```sh
sam build
sam deploy --guided \
  --parameter-overrides \
    GitHubEnterpriseSlug=octo-enterprise \
    InstallerAppId=123456 \
   InstallerAppClientId=Iv1.installerappclientid \
    InstallerAppInstallationId=987654 \
   InstallerAppPrivateKey="$(base64 < installer-app.private-key.pem | tr -d '\n')" \
    TargetAppClientIds=Iv1.targetappclientid \
   OrganizationWebhooks="$ORGANIZATION_WEBHOOKS" \
    RepositorySelection=all
```

`InstallerAppClientId` and `OrganizationWebhooks` can be omitted when organization webhooks are not required. `OrganizationWebhooks` is a `NoEcho` CloudFormation parameter, but its decoded value is stored in the Lambda environment; handle the source file and deployment access accordingly.

Use the `WebhookUrl` stack output as the payload URL for the global enterprise webhook. Webhook signature verification is disabled when `WebhookSecret` is omitted. During `sam deploy --guided`, press Enter at `Parameter WebhookSecret []` to keep it disabled. To enable it, enter the secret and configure the same value on the global enterprise webhook.

### Repository selection

`RepositorySelection` can be:

- `all` - grant the target app access to all repositories.
- `selected` - grant access only to `SelectedRepositories`.
- `none` - install an app that requests no repository permissions.

## Bulk install or uninstall existing organizations

The CLI uses the same configuration names as the Lambda environment. Private keys can be PEM text with escaped newlines or base64-encoded PEM text.

```sh
export GITHUB_ENTERPRISE_SLUG=octo-enterprise
export INSTALLER_APP_ID=123456
export INSTALLER_APP_CLIENT_ID=Iv1.installerappclientid
export INSTALLER_APP_INSTALLATION_ID=987654
export INSTALLER_APP_PRIVATE_KEY="$(base64 < installer-app.private-key.pem | tr -d '\n')"
export TARGET_APP_CLIENT_IDS=Iv1.targetappclientid,Iv1.anotherapp
export REPOSITORY_SELECTION=all
export ORGANIZATION_WEBHOOKS="$(base64 < organization-webhooks.json | tr -d '\n')"

npm run install-all
npm run uninstall-all
```

`install-all` also reconciles the configured organization webhooks. `uninstall-all` deletes every organization webhook whose normalized destination URL matches a configured definition, then removes the configured target app installations. Keep the webhook definitions configured until after running `uninstall-all`; definitions that are absent cannot identify hooks for deletion.

`install-all` logs organization-specific failures and continues processing the remaining organizations. It exits with a nonzero status after the run if any organization failed.

The installer app's organization installation is retained unless it is also listed in `TARGET_APP_CLIENT_IDS`. If it is already absent during webhook cleanup, `uninstall-all` installs it temporarily with no repository access and removes that temporary installation afterward.

To run against a single organization while testing:

```sh
node bin/manage-installations.js install-all --org octo-org
node bin/manage-installations.js uninstall-all --org octo-org
```

## Test

```sh
npm test
```
