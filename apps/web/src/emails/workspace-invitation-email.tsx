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
  inviterName: string
  /** Whether the link also sets up their account. */
  newAccount: boolean
  /** Null for a workspace set up for them, with nothing to accept. */
  role: string | null
  url: string
  workspaceName: string
}

export function WorkspaceInvitationEmail({
  hearthUrl,
  inviterName,
  newAccount,
  role,
  url,
  workspaceName,
}: WorkspaceInvitationEmailProps) {
  return (
    <KilnEmail
      hearthUrl={hearthUrl}
      preview={
        role
          ? `${inviterName} invited you to ${workspaceName}`
          : `${inviterName} set up ${workspaceName} for you`
      }
      title={role ? `Join ${workspaceName}` : `${workspaceName} is ready`}
    >
      {role ? (
        <EmailText>
          <EmailStrong>{inviterName}</EmailStrong> invited you to the workspace{" "}
          <EmailStrong>{workspaceName}</EmailStrong> as an {role}.
        </EmailText>
      ) : (
        <EmailText>
          <EmailStrong>{inviterName}</EmailStrong> set up the workspace{" "}
          <EmailStrong>{workspaceName}</EmailStrong> for you.
        </EmailText>
      )}
      <EmailButton href={url}>
        {newAccount
          ? "Set up your account"
          : role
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
  inviterName: "Sam Rivera",
  newAccount: true,
  role: "operator",
  url: "https://hearth.kiln.site/settings/workspaces",
  workspaceName: "Rivera Games",
} satisfies WorkspaceInvitationEmailProps

export default WorkspaceInvitationEmail
