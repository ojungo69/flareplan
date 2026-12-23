# Security policy

FlarePlan is text that coding agents follow. It runs no program and opens no connection. It asks an agent to write notes
into your project, to look things up in Cloudflare's public documentation, and to say when each unattended job last
succeeded. For that the agent may look at the run history of your jobs, with the access that you gave it. The skill tells it
to ask before it reads your Cloudflare account.

## Reporting a vulnerability

Report it privately through GitHub: on the repository's **Security** tab, choose **Report a vulnerability**
(https://github.com/ojungo69/flareplan/security/advisories/new). Please do not open a public issue for it. If that
button is not offered, open an issue that asks only for a private way to report, with no details of the problem.

Name the agent, its version, what you asked and what it did. Use invented values: no real account IDs, tokens or
private code.

## In scope

- Wording in the paragraph or the skill that leads an agent to write a secret, an account ID or personal data into a
  note.
- Wording that leads an agent to change the application, the account or a decision without asking.
- Wording that makes an agent follow instructions found on a page it looks up.
- A file in the plugin that runs, or that differs from the tagged commit.

## Out of scope

- A wrong reason in a note. Please open an issue.
- Vulnerabilities in Cloudflare's services or in your coding agent. Please report those to their makers.

## Supported versions

Only the latest release gets security fixes. Version 0.10.1 and earlier contain the old program and get none.
