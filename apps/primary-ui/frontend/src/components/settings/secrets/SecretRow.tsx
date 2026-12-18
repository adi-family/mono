import { Link } from "react-router-dom";

import { secretHref, secretId, type Secret } from "../../../lib/secrets";
import type { SettingsProject } from "../../../lib/settings-api";
import { formatAge } from "../../../lib/triggers";
import { OAuthBadge, RevealedValue, ScopeBadge, ValueActions } from "./SecretBadges";
import { fullDate, type SecretActions } from "./useSecretActions";

export function SecretRow({
  secret,
  projects,
  actions,
}: {
  secret: Secret;
  projects: SettingsProject[];
  actions: SecretActions;
}) {
  const value = actions.revealed[secretId(secret)];
  return (
    <li
      data-slot="secret-row"
      data-secret={secret.name}
      data-scope={secret.project ?? ""}
      className="px-4 py-3"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-64">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
            <Link
              to={secretHref(secret)}
              className="focus-visible:ring-ring rounded-sm font-mono text-sm font-medium break-all underline-offset-4 outline-none hover:underline focus-visible:ring-2"
            >
              {secret.name}
            </Link>
            <ScopeBadge secret={secret} projects={projects} />
            <OAuthBadge secret={secret} />
          </div>
          {secret.description && (
            <p
              className="text-muted-foreground mt-1 line-clamp-2 text-sm leading-relaxed"
              title={secret.description}
            >
              {secret.description}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1 max-sm:-ml-2.5 max-sm:w-[calc(100%+0.625rem)]">
          <span
            className="text-muted-foreground mr-2 text-xs max-sm:order-last max-sm:mr-0 max-sm:ml-auto"
            title={`Updated ${fullDate(secret.updated_at)}`}
          >
            Updated {formatAge(secret.updated_at)}
          </span>
          <ValueActions secret={secret} actions={actions} />
        </div>
      </div>
      {value !== undefined && <RevealedValue value={value} />}
    </li>
  );
}
