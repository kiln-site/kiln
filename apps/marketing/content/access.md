# People and permissions

Invite someone to a specific resource and grant only the actions they need.

## Switch to personal view

Platform administrators see everything by default. Click your name in the sidebar and turn on **Personal view** to see only what you own or what someone has shared with you. A grant on a Relay can include the instances it hosts.

This choice applies to your account across tabs in this browser. The **Platform admin** pages under **Kiln** stay available with full access. Turn off **Personal view** to see everything again.

## Invite a teammate

1. Open **Access**. Choose one or more Relays, game servers or databases and enter their email.
2. Start with **Observer** for someone reviewing a game server. Check the effective permissions before sending.
3. Deliver the invitation privately. It expires in seven days. Anyone with a shared link can set up an unclaimed account. The recipient signs in or chooses **Create account & join**.
4. Verify they can open the intended resource. Check inherited Relay grants if they can see more than expected.

## Know what can be shared on its own

You can invite someone to one game server or one database, and they get nothing else on the Relay.

Apps are different. Creating and managing them is always access to the whole Relay, because an App can run any container, including one that reaches the Relay's host. Grant **Create apps** and **Configure apps** on a Relay only to someone you trust with that machine and every App on it. Creating an App takes both.

Someone who owns an App can read it and its logs and delete it. Configuring, deploying or powering it takes permissions on its Relay. Tunnels have no direct invitations either.

## Select by tag

As a platform administrator, choose **Add**, pick a [tag](/tags), then choose a role. Review the matching Relays, game servers and databases before saving. A Relay grant can cover resources it hosts. Existing direct grants stay as they are. Changes to tag membership later leave saved permissions unchanged.

## Reuse permissions

Use **Observer**, **Operator** or **Administrator**, or save a custom preset. For example, give a moderator console access without host files or terminal access. Editing a custom preset changes access for everyone assigned to it on that resource.

## Remove access

Revoke outstanding invitations and review direct, preset and inherited grants. Under **Kiln → Info → Users**, platform admins manage verification, status and platform roles. Disabling immediately blocks resource and admin access. Sessions and CLI links survive and regain access if you re-enable the account. Revoke them separately to sign the person out.

Keep at least one enabled, verified platform administrator. See the [permission catalog](https://github.com/kiln-site/kiln/blob/main/docs/access-control.md).
