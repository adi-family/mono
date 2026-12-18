import { useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Code,
  Download,
  GitCommitHorizontal,
  Package,
  Play,
} from "lucide-react";

import { cn } from "@design-system/ui";

import { sourceName } from "../../lib/app-chat-sources";
import { categoryTitle, type MarketplaceApp, type MarketplaceElement } from "../../lib/marketplace";
import { CatalogImage, imageUrl } from "../../pages/Marketplace";

export function PackageHero({
  app,
  source,
  primaryCategory,
  who,
  phrase,
  links,
  pin,
  elements,
  installed,
  hasOutdated,
  busy,
  onInstall,
}: {
  app: MarketplaceApp;
  source?: string;
  primaryCategory?: string;
  who: { name: string; url?: string } | null | undefined;
  phrase: string | undefined;
  links: { tree?: string; commit?: string };
  pin: string;
  elements: readonly MarketplaceElement[];
  installed: boolean;
  hasOutdated: boolean;
  busy: boolean;
  onInstall: () => void;
}) {
  const [mediaIndex, setMediaIndex] = useState(0);
  const icon = imageUrl(app.icon);
  const hasGallery = app.gallery.length > 0;
  const selectedIndex = Math.min(mediaIndex, Math.max(0, app.gallery.length - 1));
  const selectedMedia = app.gallery[selectedIndex];

  return (
    <div className="st-band">
      <div className={cn("st-c st-hero", !hasGallery && "st-hero-solo")}>
        <div>
          <nav className="st-crumbs" aria-label="Breadcrumb">
            <Link className="st-crumbs-back" to="/marketplace" aria-label="All packages">
              <ArrowLeft className="size-4" aria-hidden="true" />
            </Link>
            <ol>
              <li>
                <Link to="/marketplace">Marketplace</Link>
              </li>
              {primaryCategory && (
                <li>
                  <Link to={`/marketplace?category=${encodeURIComponent(primaryCategory)}`}>
                    {categoryTitle(primaryCategory)}
                  </Link>
                </li>
              )}
              <li aria-current="page">{app.name}</li>
            </ol>
          </nav>

          <header className="st-item-head">
            <span className="st-app-icon size-16 sm:size-[88px]">
              {icon ? (
                <CatalogImage
                  src={icon}
                  alt=""
                  slot="marketplace-package-icon"
                  className="size-16 object-contain sm:size-[88px]"
                  fallback={<Package className="size-8" aria-hidden="true" />}
                />
              ) : (
                <Package className="size-8" aria-hidden="true" />
              )}
            </span>
            <div className="min-w-0">
              <div className="st-item-title">
                <h1>{app.name}</h1>
                {installed &&
                  (hasOutdated ? (
                    <span className="st-pill st-pill-warn">
                      <span className="st-dot st-dot-warn" />
                      Update available
                    </span>
                  ) : (
                    <span className="st-pill">
                      <span className="st-dot st-dot-ok" />
                      Installed
                    </span>
                  ))}
              </div>
              <p className="st-byline">
                {who && (
                  <span>
                    by{" "}
                    {who.url ? (
                      <a href={who.url} target="_blank" rel="noopener noreferrer">
                        {who.name}
                      </a>
                    ) : (
                      who.name
                    )}
                  </span>
                )}
                {phrase && <span>{phrase}</span>}
                {app.version && <span>Version {app.version}</span>}
                <span data-slot="marketplace-package-machine">On {sourceName(source)}</span>
              </p>
            </div>
          </header>

          {app.description && <p className="st-item-lede">{app.description}</p>}

          <div className="st-cta">
            <button
              type="button"
              disabled={busy}
              className="st-btn st-btn-primary st-btn-cta"
              data-slot="marketplace-install"
              onClick={onInstall}
            >
              <Download className="size-5 shrink-0" aria-hidden="true" />
              <span>
                {installed
                  ? "Install another copy"
                  : elements.length > 1
                    ? "Install everything"
                    : "Install"}
              </span>
            </button>
          </div>

          <div className="st-actions">
            {links.tree && (
              <a className="st-btn" href={links.tree} target="_blank" rel="noopener noreferrer">
                <Code className="size-4" aria-hidden="true" />
                Inspect code
              </a>
            )}
            {links.commit && (
              <a className="st-btn" href={links.commit} target="_blank" rel="noopener noreferrer">
                <GitCommitHorizontal className="size-4" aria-hidden="true" />
                Source <code>{pin}</code>
              </a>
            )}
          </div>

          <ul className="st-trust">
            <li>No account</li>
            <li>Free to install</li>
            <li>Runs on your machine</li>
            <li>Pinned to one commit</li>
          </ul>
        </div>

        {selectedMedia && (
          <section
            aria-label="Gallery"
            data-slot="marketplace-package-gallery"
            className="st-gallery"
          >
            <figure>
              <div className="st-stage">
                {selectedMedia.kind === "video" &&
                /^(https:\/\/|data:video\/)/i.test(selectedMedia.url) ? (
                  <video
                    key={selectedMedia.url}
                    src={selectedMedia.url}
                    poster={imageUrl(selectedMedia.poster)}
                    controls
                    preload="none"
                    aria-label={
                      selectedMedia.alt ??
                      selectedMedia.caption ??
                      `${app.name} video ${selectedIndex + 1}`
                    }
                  />
                ) : (
                  imageUrl(selectedMedia.url) && (
                    <CatalogImage
                      key={selectedMedia.url}
                      src={selectedMedia.url}
                      alt={
                        selectedMedia.alt ??
                        selectedMedia.caption ??
                        `${app.name} screenshot ${selectedIndex + 1}`
                      }
                      slot="marketplace-package-image"
                      className="w-full object-contain"
                    />
                  )
                )}
              </div>

              <div className="st-gallery-foot">
                <figcaption className="st-gallery-caption">
                  {selectedMedia.caption ?? `Preview ${selectedIndex + 1}`}
                </figcaption>
                {app.gallery.length > 1 && (
                  <>
                    <span className="st-gallery-counter">
                      {selectedIndex + 1} of {app.gallery.length}
                    </span>
                    <button
                      type="button"
                      className="st-icon-btn"
                      aria-label="Previous preview"
                      onClick={() =>
                        setMediaIndex((selectedIndex + app.gallery.length - 1) % app.gallery.length)
                      }
                    >
                      <ChevronLeft className="size-4" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="st-icon-btn"
                      aria-label="Next preview"
                      onClick={() => setMediaIndex((selectedIndex + 1) % app.gallery.length)}
                    >
                      <ChevronRight className="size-4" aria-hidden="true" />
                    </button>
                  </>
                )}
              </div>

              {app.gallery.length > 1 && (
                <div className="st-thumbs" aria-label="Gallery thumbnails">
                  {app.gallery.map((item, idx) => {
                    const isVid = item.kind === "video";
                    const thumbSrc = imageUrl(isVid ? item.poster : item.url);
                    const active = idx === selectedIndex;
                    return (
                      <button
                        key={`${item.url}-${idx}`}
                        type="button"
                        aria-label={item.caption ?? `Preview ${idx + 1}`}
                        aria-current={active ? "true" : undefined}
                        onClick={() => setMediaIndex(idx)}
                        className={cn("st-thumb", active && "is-on")}
                      >
                        {thumbSrc && <img src={thumbSrc} alt="" loading="lazy" />}
                        {isVid && (
                          <span className="st-thumb-play">
                            <Play className="size-3.5" aria-hidden="true" />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </figure>
          </section>
        )}
      </div>
    </div>
  );
}
