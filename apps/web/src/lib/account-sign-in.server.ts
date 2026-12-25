import { databaseTable } from "@/lib/database-config"

/**
 * Whether an account has a way to sign in, which one made for an invitation
 * lacks until it's set up. `user` is its alias in the query.
 */
export const hasSignInSql = (user: string) =>
  `(EXISTS (SELECT 1 FROM ${databaseTable("account")} credential
             WHERE credential.userId = ${user}.id)
    OR EXISTS (SELECT 1 FROM ${databaseTable("passkey")} credential
                WHERE credential.userId = ${user}.id))`
