import { Box, Check, Lock } from "lucide-react";

import { ChatMarkdown } from "../ChatMarkdown";
import { arrivalCopy, elementSpec, type MarketplaceElement } from "../../lib/marketplace";
import { elementKindMeta } from "../../pages/Marketplace";
import { InlineText } from "./InlineText";

export function PackageContentSections({
  elements,
  pin,
  features,
  usage,
  requirements,
  readme,
  faq,
  busy,
  onInstallElement,
}: {
  elements: MarketplaceElement[];
  pin: string;
  features: readonly string[];
  usage: string | undefined;
  requirements: readonly string[];
  readme: string | undefined;
  faq: readonly { q: string; a: string }[];
  busy: boolean;
  onInstallElement: (spec: string) => void;
}) {
  return (
    <>
      {elements.length > 0 && (
        <section aria-label="What's inside">
          <h2>What’s inside</h2>
          <ul className="st-parts">
            {elements.map((element) => {
              const meta = elementKindMeta(element.kind);
              const KindIcon = meta.Icon;
              return (
                <li key={elementSpec(element)} className="st-part">
                  <p className="st-part-head">
                    <KindIcon
                      className="size-4 shrink-0 text-[var(--st-ink-2)]"
                      aria-hidden="true"
                    />
                    <span className="st-part-kind">{meta.label}</span>
                    <code>{element.name}</code>
                  </p>
                  {element.description && (
                    <p className="st-part-desc">
                      <InlineText text={element.description} />
                    </p>
                  )}
                  <div className="st-part-act">
                    <button
                      type="button"
                      disabled={busy}
                      className="st-btn st-btn-sm"
                      aria-label={`Install ${element.name}`}
                      onClick={() => onInstallElement(elementSpec(element))}
                    >
                      Install
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <section aria-label="How installing works">
        <h2>How installing works</h2>
        <div className="st-points">
          <div className="st-point">
            <Box className="mt-0.5 size-5 shrink-0 text-[var(--st-ink-2)]" aria-hidden="true" />
            <div>
              <h3>Cloned onto your machine</h3>
              <p>
                Installing is a git clone; nothing is hosted elsewhere and there is no account.{" "}
                <InlineText text={arrivalCopy(elements)} />
              </p>
            </div>
          </div>
          <div className="st-point">
            <Lock className="mt-0.5 size-5 shrink-0 text-[var(--st-ink-2)]" aria-hidden="true" />
            <div>
              <h3>
                Locked to commit <code>{pin}</code>
              </h3>
              <p>
                What you read here is what arrives. A later push to the repository changes nothing
                on your machine until you run an update.
              </p>
            </div>
          </div>
        </div>
      </section>

      {features.length > 0 && (
        <section aria-label="What it does">
          <h2>What it does</h2>
          <ul className="st-checks">
            {features.map((point, idx) => (
              <li key={idx}>
                <Check className="mt-1 size-4 shrink-0 text-[var(--st-ink-3)]" aria-hidden="true" />
                <span>
                  <InlineText text={point} />
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {usage && (
        <section aria-label="How to use it">
          <h2>How to use it</h2>
          <div className="st-prose">
            <ChatMarkdown linkStoreFiles={false}>{usage}</ChatMarkdown>
          </div>
        </section>
      )}

      {requirements.length > 0 && (
        <section aria-label="What it needs">
          <h2>What it needs</h2>
          <ul className="st-bullets">
            {requirements.map((point, idx) => (
              <li key={idx}>
                <InlineText text={point} />
              </li>
            ))}
          </ul>
        </section>
      )}

      {readme && (
        <section aria-label="About">
          <h2>About</h2>
          <div className="st-prose">
            <ChatMarkdown linkStoreFiles={false}>{readme}</ChatMarkdown>
          </div>
        </section>
      )}

      <section aria-label="Questions">
        <h2>Questions</h2>
        <div className="st-qa">
          {faq.map(({ q, a }, idx) => (
            <div key={idx}>
              <h3>
                <InlineText text={q} />
              </h3>
              <p>
                <InlineText text={a} />
              </p>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
