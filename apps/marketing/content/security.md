# Security findings

Review known vulnerabilities in running images and Relay hosts.

## Triage

Open an instance's **Info → Security**. Platform administrators can filter all findings under **Kiln → Info → Security**. Expand a package to see affected versions, CVEs and available fixes.

| Verdict | Meaning |
| --- | --- |
| Unsafe | Known exploitation or a critical issue with a fix |
| Risky | High severity or a critical issue without a known fix |
| Minor | Only lower severities |
| Clean | No known findings in the current scan |

## Apply a fix

For an image App, review the suggested version before **Update and redeploy**. For a built App, update the base image or dependency in Git and deploy. For a host, review **Check for updates** and plan downtime before installing.

Check the new image or host inventory, confirm the finding cleared and verify service health. Review [platform updates](/updates) for Kiln's own services.
