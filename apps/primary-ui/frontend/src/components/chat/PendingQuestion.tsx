import { useId, useRef } from "react";
import { LoaderCircle } from "lucide-react";
import { Controller, useForm } from "react-hook-form";
import { Button } from "@design-system/ui";

import type { AgentAsk } from "../../lib/app-chat";

type PendingQuestionValues = {
  answers: { selected: string[]; text: string }[];
};

export interface PendingQuestionProps {
  ask: AgentAsk;
  onAnswer: (id: string, replies: string[]) => Promise<void>;
}

export function PendingQuestion({ ask, onAnswer }: PendingQuestionProps) {
  const id = useId();
  const {
    control,
    register,
    handleSubmit,
    watch,
    setError,
    clearErrors,
    formState: { isSubmitting: sending, errors },
  } = useForm<PendingQuestionValues>({
    defaultValues: { answers: ask.questions.map(() => ({ selected: [], text: "" })) },
  });
  const inFlight = useRef(false);
  const answers = watch("answers");
  const replies = answers.map(({ selected, text }) =>
    [...selected, text.trim()].filter(Boolean).join(", "),
  );
  const hasAnswer = replies.some((reply) => reply.length > 0);
  const error = errors.root?.message ?? null;

  const submit = handleSubmit(async (values) => {
    const nextReplies = values.answers.map(({ selected, text }) =>
      [...selected, text.trim()].filter(Boolean).join(", "),
    );
    if (!nextReplies.some((reply) => reply.length > 0) || inFlight.current) return;
    inFlight.current = true;
    clearErrors("root");
    try {
      await onAnswer(ask.id, nextReplies);
    } catch (cause) {
      setError("root", {
        type: "server",
        message:
          cause instanceof Error ? cause.message : "Your answer could not be sent. Try again.",
      });
    } finally {
      inFlight.current = false;
    }
  });

  return (
    <form
      data-slot="app-chat-question"
      className="border-border border-t-brand bg-card min-w-0 space-y-4 rounded-xl border border-t-2 p-4"
      aria-label={ask.headline || "Agent question"}
      aria-busy={sending || undefined}
      onSubmit={submit}
    >
      {ask.headline && <p className="text-sm font-medium">{ask.headline}</p>}
      {ask.note && (
        <p className="text-muted-foreground text-sm whitespace-pre-wrap wrap-anywhere">
          {ask.note}
        </p>
      )}
      <p className="text-muted-foreground text-xs">
        Answer any questions you like. Choose an option, write your own answer, or combine both.
      </p>
      {ask.questions.map((question, index) => (
        <fieldset key={index} className="min-w-0 space-y-2" disabled={sending}>
          <legend className="mb-2 text-sm font-medium">
            {question.header && (
              <span className="text-muted-foreground mr-2 text-xs">{question.header}</span>
            )}
            {question.question || "Your answer"}
          </legend>
          <Controller
            control={control}
            name={`answers.${index}.selected`}
            render={({ field }) => (
              <>
                {question.options.map((option) => (
                  <label
                    key={option.label}
                    className="flex cursor-pointer items-start gap-2 rounded-md px-1 py-1 text-sm"
                  >
                    <input
                      className="accent-primary mt-1 shrink-0"
                      type={question.multi_select ? "checkbox" : "radio"}
                      name={`${id}-${index}`}
                      onClick={() => {
                        if (!question.multi_select && field.value.includes(option.label)) {
                          field.onChange([]);
                        }
                      }}
                      checked={field.value.includes(option.label)}
                      onChange={(event) =>
                        field.onChange(
                          question.multi_select
                            ? event.target.checked
                              ? [...field.value, option.label]
                              : field.value.filter((label) => label !== option.label)
                            : event.target.checked
                              ? [option.label]
                              : [],
                        )
                      }
                    />
                    <span className="min-w-0 wrap-anywhere">
                      <span>{option.label}</span>
                      {option.description && (
                        <span className="text-muted-foreground mt-0.5 block text-xs leading-relaxed">
                          {option.description}
                        </span>
                      )}
                    </span>
                  </label>
                ))}
              </>
            )}
          />
          <label className="block space-y-1.5 text-xs" htmlFor={`${id}-${index}-reply`}>
            <span className="text-muted-foreground">
              {question.options.length ? "Your answer or additional details" : "Your answer"}
            </span>
            <textarea
              data-slot="app-chat-answer-input"
              id={`${id}-${index}-reply`}
              rows={2}
              {...register(`answers.${index}.text`)}
              className="border-input bg-background focus-visible:ring-ring/50 field-sizing-content max-h-36 min-h-16 w-full resize-none rounded-md border px-3 py-2 text-sm outline-none focus-visible:ring-2"
            />
          </label>
        </fieldset>
      ))}
      {error && (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
      <Button
        data-slot="app-chat-answer-submit"
        type="submit"
        variant="brand"
        size="sm"
        disabled={sending || !hasAnswer}
        disabledReason={
          sending ? "Your answer is being sent." : "Answer at least one question before sending."
        }
      >
        {sending && (
          <LoaderCircle className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
        )}
        Send answer
      </Button>
    </form>
  );
}
