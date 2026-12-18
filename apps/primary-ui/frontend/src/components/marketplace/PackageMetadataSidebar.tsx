import { Link } from "react-router-dom";

import { categoryTitle, formatDay, repoShort, type MarketplaceApp } from "../../lib/marketplace";
import { InlineText } from "./InlineText";

export function PackageMetadataSidebar({
  app,
  categories,
  who,
  links,
  pin,
  released,
  changelog,
}: {
  app: MarketplaceApp;
  categories: readonly string[];
  who: { name: string; url?: string } | null | undefined;
  links: { tree?: string; commit?: string };
  pin: string;
  released: string | undefined;
  changelog: readonly { version: string; date?: string | null; notes?: string[] }[];
}) {
  return (
    <aside className="st-detail-side" aria-label="Details">
      <section className="st-panel">
        <h2>Details</h2>
        <dl className="st-kv">
          {categories.length > 0 && (
            <div>
              <dt>{categories.length === 1 ? "Category" : "Categories"}</dt>
              <dd>
                {categories.map((cat, idx) => (
                  <span key={cat}>
                    <Link to={`/marketplace?category=${encodeURIComponent(cat)}`}>
                      {categoryTitle(cat)}
                    </Link>
                    {idx < categories.length - 1 && ","}
                  </span>
                ))}
              </dd>
            </div>
          )}
          {who && (
            <div>
              <dt>Publisher</dt>
              <dd>
                {who.url ? (
                  <a href={who.url} target="_blank" rel="noopener noreferrer">
                    {who.name}
                  </a>
                ) : (
                  who.name
                )}
              </dd>
            </div>
          )}
          {app.version && (
            <div>
              <dt>Version</dt>
              <dd>
                <code>{app.version}</code>
              </dd>
            </div>
          )}
          <div>
            <dt>Pinned commit</dt>
            <dd>
              {links.commit ? (
                <a href={links.commit} target="_blank" rel="noopener noreferrer">
                  <code>{pin}</code>
                </a>
              ) : (
                <code>{pin}</code>
              )}
            </dd>
          </div>
          {app.branch && (
            <div>
              <dt>Branch</dt>
              <dd>
                <code>{app.branch}</code>
              </dd>
            </div>
          )}
          {released && (
            <div>
              <dt>Released</dt>
              <dd>
                <time dateTime={released}>{formatDay(released)}</time>
              </dd>
            </div>
          )}
          {app.license?.trim() && (
            <div>
              <dt>Licence</dt>
              <dd>{app.license.trim()}</dd>
            </div>
          )}
          <div>
            <dt>Address</dt>
            <dd>
              <code>
                {app.marketplace}/{app.slug}
              </code>
            </dd>
          </div>
          <div>
            <dt>Repository</dt>
            <dd>
              {app.repo.startsWith("https://") ? (
                <a href={app.repo.replace(/\.git$/, "")} target="_blank" rel="noopener noreferrer">
                  {repoShort(app.repo)}
                </a>
              ) : (
                <code>{repoShort(app.repo)}</code>
              )}
            </dd>
          </div>
        </dl>
        <p className="st-panel-note">
          Full commit <code>{app.commit}</code>
        </p>
      </section>

      {changelog.length > 0 && (
        <section className="st-panel">
          <h2>Recent releases</h2>
          <ul className="st-releases">
            {changelog.map((release, idx) => (
              <li key={`${release.version}-${idx}`}>
                <p className="st-release-head">
                  <code>{release.version}</code>
                  {idx === 0 && release.version.trim() === app.version?.trim() && (
                    <span className="st-release-latest">Latest</span>
                  )}
                  {release.date && <time dateTime={release.date}>{formatDay(release.date)}</time>}
                </p>
                {(release.notes ?? []).map((note, noteIdx) => (
                  <p key={noteIdx} className="st-release-note">
                    <InlineText text={note} />
                  </p>
                ))}
              </li>
            ))}
          </ul>
        </section>
      )}

      {app.keywords?.length > 0 && (
        <section className="st-panel">
          <h2>Tags</h2>
          <p className="st-tags">
            {app.keywords.map((word) => (
              <span key={word} className="st-tag">
                {word}
              </span>
            ))}
          </p>
        </section>
      )}
    </aside>
  );
}
