import type { ConnectionInfo } from "@opencode/client"
import type { IntegrationApi } from "@opencode/client/promise/api"
import { Connection } from "@opencode/schema/connection"
import { Credential } from "@opencode/schema/credential"
import { Form } from "@opencode/schema/form"
import type { Transform } from "./registration.js"

type IntegrationRef = { id: string; name: string }

/**
 * Asks Connect to show the method's saved sign-in rows as one entry with this label. Connect groups them only while
 * the integration offers an action that manages them, and shows no count. A Core without this support ignores it.
 */
export interface IntegrationMethodGroup {
  readonly label: string
}

export interface IntegrationOAuthMethod {
  readonly id: string
  readonly type: "oauth"
  readonly label: string
  readonly form?: Form.Fields
  readonly group?: IntegrationMethodGroup
}

export interface IntegrationCommandMethod {
  readonly id: string
  readonly type: "command"
  readonly label: string
  readonly command: ReadonlyArray<string>
}

export interface IntegrationKeyMethod {
  readonly type: "key"
  readonly label?: string
  readonly form?: Form.Fields
}

export interface IntegrationExternalMethod {
  readonly id: string
  readonly type: "external"
  readonly label: string
  readonly form?: Form.Fields
}

export interface IntegrationEnvMethod {
  readonly type: "env"
  readonly names: ReadonlyArray<string>
}

export type IntegrationMethod =
  | IntegrationOAuthMethod
  | IntegrationCommandMethod
  | IntegrationKeyMethod
  | IntegrationExternalMethod
  | IntegrationEnvMethod

export type IntegrationOAuthAuthorization = {
  readonly url: string
  readonly instructions: string
  readonly expiresAt?: number
} & (
  | {
      readonly mode: "auto"
      readonly callback: Promise<Credential.OAuth>
      /**
       * Accepts the redirect URL a user pasted when the browser could not reach this machine, and settles `callback`
       * with it. Check the URL's `state` as the browser path does; a rejection rejects only this paste.
       */
      readonly submit?: (redirect: string) => Promise<void>
    }
  | {
      readonly mode: "code"
      readonly callback: (code: string) => Promise<Credential.OAuth>
    }
)

export type IntegrationOAuthMethodRegistration = {
  readonly integrationID: string
  readonly method: IntegrationOAuthMethod
  readonly authorize: (answer: Form.Answer) => Promise<IntegrationOAuthAuthorization>
  readonly refresh?: (credential: Credential.OAuth) => Promise<Credential.OAuth>
  /** Signs the credential out remotely before it is removed. A rejection is logged and the credential is still removed. */
  readonly revoke?: (credential: Credential.OAuth) => Promise<void>
  readonly label?: (credential: Credential.OAuth) => string | undefined
}

export type IntegrationMethodRegistration =
  | IntegrationOAuthMethodRegistration
  | { readonly integrationID: string; readonly method: IntegrationCommandMethod }
  | {
      readonly integrationID: string
      readonly method: IntegrationKeyMethod
    }
  | { readonly integrationID: string; readonly method: IntegrationExternalMethod }
  | { readonly integrationID: string; readonly method: IntegrationEnvMethod }

/** A task shown beside "Add account" in Connect, such as account management. It never stores a credential. */
export interface IntegrationAction {
  readonly id: string
  readonly label: string
  readonly form?: Form.Fields
}

/** `message` is shown as a notification; `report`, when present, in a dialog titled with the action's label. */
export interface IntegrationActionResult {
  readonly message: string
  readonly title?: string
  readonly variant?: "info" | "success" | "warning" | "error"
  readonly report?: string
}

export type IntegrationActionRegistration = {
  readonly integrationID: string
  readonly action: IntegrationAction
  /** A rejection is shown to the user with its message. */
  readonly run: (answer: Form.Answer) => Promise<IntegrationActionResult>
}

/** `foreign`: not a row of a sign-in method this plugin currently registers; `active`: refused by `ifInactive`. */
export type IntegrationConnectionRemoveResult = "removed" | "absent" | "foreign" | "active"
export type IntegrationConnectionUpdateResult = "updated" | "absent" | "foreign"

export interface IntegrationEditor {
  list(): readonly IntegrationRef[]
  get(id: string): IntegrationRef | undefined
  update(id: string, update: (integration: IntegrationRef) => void): void
  remove(id: string): void
  readonly method: {
    list(integrationID: string): readonly IntegrationMethod[]
    update(input: IntegrationMethodRegistration): void
    remove(integrationID: string, method: IntegrationMethod): void
  }
  readonly action: {
    list(integrationID: string): readonly IntegrationAction[]
    /** Adds an action, or replaces the one with the same ID in place. */
    update(input: IntegrationActionRegistration): void
    remove(integrationID: string, actionID: string): void
  }
}

export interface IntegrationDomain extends Omit<IntegrationApi, "wellknown"> {
  readonly transform: Transform<IntegrationEditor>
  readonly reload: () => Promise<void>
  readonly connection: {
    readonly active: (integrationID: string) => Promise<ConnectionInfo | undefined>
    readonly resolve: (connection: ConnectionInfo) => Promise<Credential.Value | undefined>
    /** Reports a problem with a connection, such as a required sign-in; `undefined` clears it. */
    readonly status: (input: {
      readonly integrationID: string
      readonly connection: ConnectionInfo
      readonly status: Connection.Status | undefined
    }) => Promise<void>
    /**
     * Removes a stored OAuth or external row whose sign-in method this plugin currently registers on the row's
     * integration (its registration is the one in effect). `ifInactive` refuses the integration's active row.
     */
    readonly remove: (
      credentialID: string,
      options?: { readonly ifInactive?: boolean },
    ) => Promise<IntegrationConnectionRemoveResult>
    /** Renames a row under the same rule as `remove`. Only the label changes. */
    readonly update: (
      credentialID: string,
      input: { readonly label: string },
    ) => Promise<IntegrationConnectionUpdateResult>
  }
}
