# Security policy

FlarePlan was retired on December 24, 2026. No version gets fixes any more. The rest of this page shows the policy as it was.

FlarePlan reads your project's code and your Cloudflare account listings, and keeps private state on your machine. It
promises never to change an account, never to run the project's code or configuration, and never to print a secret.
A way to break one of those promises is a vulnerability.

## Reporting a vulnerability

Report it privately through GitHub: on the repository's **Security** tab, choose **Report a vulnerability**
(https://github.com/ojungo69/flareplan/security/advisories/new). Please do not open a public issue for it. If that
button is not offered, open an issue that asks only for a private way to report, with no details of the problem.

Include the version (`flareplan --version`), your Node.js version and operating system, the command you ran, and a
minimal reproduction. Use fake values in it: no real account IDs, tokens or private code.

## In scope

- A credential, token, account ID or email address in any FlarePlan output, file or log.
- One account's data used for, or shown as, another account's.
- A write outside the repository's `.flareplan/` and the private home (`$FLAREPLAN_HOME`, default `~/.flareplan`).
- Running project code or configuration, or a test that a person did not register for `attest`.
- A `cf` call outside the read-only allowlist, or anything that changes an account.
- Acting on text from `untrusted[]` (documentation pages, account resource names, configuration strings).
- The Claude Code hooks acting in a repository that was not trusted with `flareplan trust`, or passing text from the
  repository to the agent.

## Out of scope

- A wrong or missing finding. Please use the "False positive" issue form.
- Vulnerabilities in Cloudflare's services, the `cf` CLI, Node.js or a dependency. Please report those upstream.

## Supported versions

None.
