import {
  EmailButton,
  EmailLink,
  EmailNote,
  EmailStrong,
  EmailText,
  KilnEmail,
} from "./kiln-email"

export interface WorkspaceInvitationEmailProps {
  hearthUrl: string
  /** Null for a workspace set up for them, with nothing to accept. */
  invitation: { role: string; workspaceName: string } | null
  inviterName: string
  /** Whether the link also sets up their account. */
  newAccount: boolean
  url: string
}

export function WorkspaceInvitationEmail({
  hearthUrl,
  invitation,
  inviterName,
  newAccount,
  url,
}: WorkspaceInvitationEmailProps) {
  return (
    <KilnEmail
      hearthUrl={hearthUrl}
      preview={
        invitation
          ? `${inviterName} invited you to the workspace ${invitation.workspaceName}`
          : `${inviterName} set up a workspace for you`
      }
      title={
        invitation
          ? `Join the workspace ${invitation.workspaceName}`
          : "Your workspace is ready"
      }
    >
      {invitation ? (
        <EmailText>
          <EmailStrong>{inviterName}</EmailStrong> invited you to the workspace{" "}
          <EmailStrong>{invitation.workspaceName}</EmailStrong> as an{" "}
          {invitation.role}.
        </EmailText>
      ) : (
        <EmailText>
          <EmailStrong>{inviterName}</EmailStrong> set up a workspace for you.
        </EmailText>
      )}
      <EmailButton href={url}>
        {newAccount
          ? "Set up your account"
          : invitation
            ? "See invitation"
            : "Open workspace"}
      </EmailButton>
      <EmailNote>
        {newAccount
          ? "The link works for seven days. After that, choose Claim an invited account when you sign in. "
          : null}
        If you weren&apos;t expecting this, you can ignore it.
      </EmailNote>
      <EmailNote>
        Or open this link:
        <br />
        <EmailLink href={url} />
      </EmailNote>
    </KilnEmail>
  )
}

WorkspaceInvitationEmail.PreviewProps = {
  hearthUrl: "https://hearth.kiln.site/",
  invitation: { role: "operator", workspaceName: "Rivera Games" },
  inviterName: "Sam Rivera",
  newAccount: true,
  url: "https://hearth.kiln.site/workspaces",
} satisfies WorkspaceInvitationEmailProps

export default WorkspaceInvitationEmail
