import { useState } from "react";
import { RotateCcw } from "lucide-react";

import { Button, SettingsSection } from "@design-system/ui";

import {
  readBackgroundImage,
  readHomeMode,
  writeBackgroundImage,
  writeHomeMode,
  type HomeMode,
} from "../../lib/home-layout";
import { BackgroundAppearancePanel } from "./home-settings/BackgroundAppearancePanel";

export function HomeSettings() {
  const [homeMode, setHomeMode] = useState<HomeMode>(() => readHomeMode());
  const [backgroundImage, setBackgroundImage] = useState<string | null>(() =>
    readBackgroundImage(),
  );
  const [bgUrlDraft, setBgUrlDraft] = useState(() => {
    const existing = readBackgroundImage();
    return existing && !existing.startsWith("data:") ? existing : "";
  });
  const [bgError, setBgError] = useState("");

  const hasCustomizations = homeMode !== "freeform" || Boolean(backgroundImage);

  function handleChangeMode(next: HomeMode) {
    setHomeMode(next);
    writeHomeMode(next);
  }

  function applyBackground(nextUrl: string | null) {
    const result = writeBackgroundImage(nextUrl);
    if (result.ok) {
      const stored = nextUrl ? readBackgroundImage() : null;
      setBackgroundImage(stored);
      setBgUrlDraft(stored && !stored.startsWith("data:") ? stored : "");
      setBgError("");
    } else {
      setBgError(result.error ?? "Could not save background image.");
    }
  }

  function handleResetAll() {
    handleChangeMode("freeform");
    applyBackground(null);
  }

  return (
    <SettingsSection
      title="Home desktop"
      description="Customize the Home layout mode and Freeform wallpaper. Saved in this browser's local storage only."
      actions={
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-slot="home-settings-reset-all"
          disabled={!hasCustomizations}
          disabledReason="All Home desktop settings are already at their defaults."
          onClick={handleResetAll}
        >
          <RotateCcw className="size-3.5" aria-hidden="true" />
          Reset defaults
        </Button>
      }
    >
      <div className="space-y-6">
        <BackgroundAppearancePanel
          homeMode={homeMode}
          onChangeMode={handleChangeMode}
          backgroundImage={backgroundImage}
          bgUrlDraft={bgUrlDraft}
          bgError={bgError}
          onBgUrlDraftChange={setBgUrlDraft}
          onBgErrorChange={setBgError}
          onApplyBackground={applyBackground}
        />
      </div>
    </SettingsSection>
  );
}
