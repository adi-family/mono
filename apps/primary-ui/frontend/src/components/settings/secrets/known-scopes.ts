import { providerAccesses, type oauthProviders } from "../../../lib/secrets";

/**
 * The scopes that the panel knows by name. Google has hundreds, so of its own these are what a
 * sign-in from here can ask for, and the addresses with which Google answers `email` and `profile`.
 * GitHub's are those it lists under "Scopes for OAuth apps".
 */
export const knownScopes: Record<(typeof oauthProviders)[number]["value"], readonly string[]> = {
  google: [
    ...providerAccesses("google").map(({ scope }) => scope),
    "openid",
    "profile",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
  ],
  github: [
    "repo",
    "repo:status",
    "repo_deployment",
    "public_repo",
    "repo:invite",
    "security_events",
    "admin:repo_hook",
    "write:repo_hook",
    "read:repo_hook",
    "admin:org",
    "write:org",
    "read:org",
    "admin:public_key",
    "write:public_key",
    "read:public_key",
    "admin:org_hook",
    "gist",
    "notifications",
    "user",
    "read:user",
    "user:email",
    "user:follow",
    "project",
    "read:project",
    "delete_repo",
    "write:packages",
    "read:packages",
    "delete:packages",
    "admin:gpg_key",
    "write:gpg_key",
    "read:gpg_key",
    "codespace",
    "workflow",
    "read:audit_log",
  ],
};
