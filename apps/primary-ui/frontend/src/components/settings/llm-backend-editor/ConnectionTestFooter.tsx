import { FlaskConical, LoaderCircle } from "lucide-react";
import { Link } from "react-router-dom";

import { Button } from "@design-system/ui";

import { llmBackendHref, type TestResult } from "../../../lib/llm-backends";
import { TestVerdictBanner } from "../shared";

export function ConnectionTestFooter({
  isEditing,
  busy,
  testing,
  changed,
  canTest,
  testDisabledReason,
  testResult,
  error,
  onTest,
}: {
  isEditing: boolean;
  busy: boolean;
  testing: boolean;
  changed: boolean;
  canTest: boolean;
  testDisabledReason: string;
  testResult: TestResult | null;
  error: string | null;
  onTest: () => void;
}) {
  return (
    <>
      {testResult && !testing && (
        <TestVerdictBanner result={testResult} slot="llm-backend-test-result" />
      )}

      <div className="flex flex-wrap items-center gap-3 border-t pt-5">
        <Button
          type="submit"
          data-slot="llm-backend-save"
          disabled={busy || !changed}
          disabledReason={busy ? "Saving backend…" : "There are no changes to save."}
        >
          {busy && <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />}
          {busy ? "Saving…" : isEditing ? "Save changes" : "Create backend"}
        </Button>
        <Button
          type="button"
          variant="outline"
          data-slot="llm-backend-test"
          title="Sends a real request through this backend using your credentials."
          disabled={!canTest}
          disabledReason={testDisabledReason}
          onClick={onTest}
        >
          {testing ? (
            <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
          ) : (
            <FlaskConical className="size-3.5" aria-hidden="true" />
          )}
          {testing ? "Testing…" : "Test connection"}
        </Button>
        <Button asChild variant="ghost">
          <Link to={llmBackendHref()}>{isEditing && !changed ? "Back to backends" : "Cancel"}</Link>
        </Button>
        {error && (
          <p
            role="alert"
            data-slot="llm-backend-form-error"
            className="text-destructive min-w-0 basis-full text-sm sm:basis-auto"
          >
            {error}
          </p>
        )}
      </div>
    </>
  );
}
