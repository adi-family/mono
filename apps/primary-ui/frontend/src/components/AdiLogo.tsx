import { useId, type ComponentProps } from "react";

import { cn } from "../lib/utils";

// Exact Cut mark from adi-family/crates/adi-ui/src/mark.rs, with optional brand colors matching the ADI landing.
export function AdiLogo({
  className,
  colored = false,
  animated = false,
  ...props
}: ComponentProps<"svg"> & { colored?: boolean; animated?: boolean }) {
  const id = useId();
  const backMask = `${id}-back`;
  const middleMask = `${id}-middle`;

  const topClass = animated ? "adi-hex-top" : undefined;
  const rightClass = animated ? "adi-hex-right" : undefined;
  const leftClass = animated ? "adi-hex-left" : undefined;

  return (
    <svg
      {...props}
      className={cn("size-6 shrink-0", animated && "overflow-visible", className)}
      viewBox={animated ? "-16 -16 232 232" : "0 0 200 200"}
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <mask id={backMask} maskUnits="userSpaceOnUse" x="-30" y="-30" width="260" height="260">
          <rect x="-30" y="-30" width="260" height="260" fill="#fff" />
          <path
            fill="#000"
            className={rightClass}
            d="M127.71 65.00 L178.81 94.50 L178.81 153.50 L127.71 183.00 L76.62 153.50 L76.62 94.50 Z"
          />
          <path
            fill="#000"
            className={topClass}
            d="M100.00 17.00 L151.10 46.50 L151.10 105.50 L100.00 135.00 L48.90 105.50 L48.90 46.50 Z"
          />
        </mask>
        <mask id={middleMask} maskUnits="userSpaceOnUse" x="-30" y="-30" width="260" height="260">
          <rect x="-30" y="-30" width="260" height="260" fill="#fff" />
          <path
            fill="#000"
            className={topClass}
            d="M100.00 17.00 L151.10 46.50 L151.10 105.50 L100.00 135.00 L48.90 105.50 L48.90 46.50 Z"
          />
        </mask>
      </defs>
      <path
        fill={colored ? "#8C8780" : "currentColor"}
        fillOpacity={colored ? undefined : "0.52"}
        mask={`url(#${backMask})`}
        className={leftClass}
        d="M72.29 68.00 L120.78 96.00 L120.78 152.00 L72.29 180.00 L23.79 152.00 L23.79 96.00 Z"
      />
      <path
        fill={colored ? "var(--brand)" : "currentColor"}
        fillOpacity={colored ? undefined : "0.74"}
        mask={`url(#${middleMask})`}
        className={rightClass}
        d="M127.71 68.00 L176.21 96.00 L176.21 152.00 L127.71 180.00 L79.22 152.00 L79.22 96.00 Z"
      />
      <path
        fill="currentColor"
        className={topClass}
        d="M100.00 20.00 L148.50 48.00 L148.50 104.00 L100.00 132.00 L51.50 104.00 L51.50 48.00 Z"
      />
    </svg>
  );
}
