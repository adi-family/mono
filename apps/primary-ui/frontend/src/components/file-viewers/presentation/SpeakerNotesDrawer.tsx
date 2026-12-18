export interface SpeakerNotesDrawerProps {
  slideIndex: number;
  notes: string;
  mode: "interactive" | "view";
  onChangeNotes: (nextNotes: string) => void;
}

export function SpeakerNotesDrawer({
  slideIndex,
  notes,
  mode,
  onChangeNotes,
}: SpeakerNotesDrawerProps) {
  return (
    <div
      data-slot="presentation-notes"
      className="bg-background flex h-28 shrink-0 flex-col border-t"
    >
      <div className="text-muted-foreground flex items-center justify-between border-b px-3 py-1 text-[11px] font-medium">
        <span>Speaker notes — Slide {slideIndex + 1}</span>
      </div>
      {mode === "interactive" ? (
        <textarea
          value={notes}
          onChange={(e) => onChangeNotes(e.target.value)}
          placeholder="Add speaker notes for this slide…"
          aria-label="Speaker notes"
          className="placeholder:text-muted-foreground/60 min-h-0 flex-1 resize-none bg-transparent px-3 py-2 text-xs outline-none"
        />
      ) : (
        <div className="text-muted-foreground min-h-0 flex-1 overflow-y-auto px-3 py-2 text-xs whitespace-pre-wrap">
          {notes || <span className="italic opacity-60">No speaker notes.</span>}
        </div>
      )}
    </div>
  );
}
