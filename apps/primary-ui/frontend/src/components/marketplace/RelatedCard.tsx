import { Link } from "react-router-dom";

import {
  contentsPhrase,
  marketplacePath,
  publisherOf,
  type MarketplaceApp,
} from "../../lib/marketplace";
import { CatalogImage, elementKindMeta, imageUrl } from "../../pages/Marketplace";

export function RelatedCard({ item }: { item: MarketplaceApp }) {
  const href = marketplacePath(item);
  const icon = imageUrl(item.icon);
  const who = publisherOf(item);
  const els = item.bundle?.elements.length ? item.bundle.elements : item.elements;
  const carried = contentsPhrase(els);
  const summary = item.summary?.trim() || item.description?.trim() || "";
  const primaryKind = els[0]?.kind ?? "dashboard";
  const { Icon } = elementKindMeta(primaryKind);
  const fallbackIcon = <Icon className="size-5" aria-hidden="true" />;

  return (
    <div className="st-card">
      <Link to={href} className="st-card-link">
        <span className="st-card-head">
          <span className="st-app-icon size-10">
            {icon ? (
              <CatalogImage
                key={icon}
                src={icon}
                alt=""
                slot="marketplace-related-icon"
                className="size-10 object-contain"
                fallback={fallbackIcon}
              />
            ) : (
              fallbackIcon
            )}
          </span>
          <span className="st-card-id">
            <span className="st-card-name">{item.name}</span>
            {who && <span className="st-card-by">by {who.name}</span>}
          </span>
        </span>
        {summary && <span className="st-card-desc">{summary}</span>}
        <span className="st-card-foot">
          <span>{carried ? carried.charAt(0).toUpperCase() + carried.slice(1) : "Bundle"}</span>
        </span>
      </Link>
    </div>
  );
}
