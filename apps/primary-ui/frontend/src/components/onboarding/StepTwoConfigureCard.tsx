import { useState } from "react";
import { ArrowRight, LoaderCircle } from "lucide-react";
import { Link } from "react-router-dom";

import { Button, Card, Input, Select, cn } from "@design-system/ui";

import type { AgentFormField } from "../../lib/llm-backends";
import type {
  AgentSetupSecret,
  ApiServerConfig,
  ApiServerMode,
  OnboardingOption,
} from "../../lib/onboarding";
import { ProviderMark } from "./OnboardingPrimitives";

export function StepTwoConfigureCard({
  activeOption,
  activeIdentityParts,
  isCreating,
  saving,
  modelOverride,
  onModelOverrideChange,
  autonomyFieldSpec,
  autonomyValue,
  onAutonomyValueChange,
  apiServer,
  onApiServerChange,
  optionalSecret,
  storedSecrets,
  apiKey,
  onApiKeyChange,
  systemPrompt,
  onSystemPromptChange,
  onClearError,
  onBackToStepOne,
}: {
  activeOption: OnboardingOption;
  activeIdentityParts: readonly string[];
  isCreating: boolean;
  saving: boolean;
  modelOverride: string;
  onModelOverrideChange: (next: string) => void;
  autonomyFieldSpec: AgentFormField | null;
  autonomyValue: string;
  onAutonomyValueChange: (next: string) => void;
  apiServer: ApiServerConfig;
  onApiServerChange: (updater: (prev: ApiServerConfig) => ApiServerConfig) => void;
  optionalSecret: AgentSetupSecret | null;
  storedSecrets: ReadonlySet<string>;
  apiKey: string;
  onApiKeyChange: (next: string) => void;
  systemPrompt: string;
  onSystemPromptChange: (next: string) => void;
  onClearError: () => void;
  onBackToStepOne: () => void;
}) {
  const [showPrompt, setShowPrompt] = useState(false);

  const isClaudeProvider =
    activeOption.providerName === "Claude" || /claude/i.test(activeOption.backend);
  const apiServerOptions = isClaudeProvider
    ? [
        { value: "default", label: "Default (Anthropic)" },
        { value: "bedrock", label: "Amazon Bedrock" },
        { value: "vertex", label: "Google Vertex AI" },
        { value: "custom", label: "Custom API server" },
      ]
    : [
        { value: "default", label: `Default (${activeOption.dataRecipient})` },
        { value: "custom", label: "Custom API server (Bedrock gateway, Ollama, proxy)" },
      ];

  return (
    <div className="space-y-4" data-slot="onboarding-step2">
      <Card
        className="min-w-0 gap-4 overflow-hidden p-5 shadow-xs"
        data-slot="onboarding-step2-card"
      >
        <div className="flex items-center justify-between gap-3 border-b pb-3.5">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <ProviderMark option={activeOption} size="sm" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-semibold">
                {activeOption.label.length > 36 ? activeOption.providerName : activeOption.label}
              </div>
              <div className="text-foreground/70 truncate text-xs">
                {apiServer.mode === "bedrock"
                  ? "Amazon Bedrock"
                  : apiServer.mode === "vertex"
                    ? "Google Vertex AI"
                    : apiServer.mode === "custom"
                      ? "Custom API server"
                      : activeIdentityParts.slice(1).join(" · ") || activeOption.sourceLabel}
              </div>
            </div>
          </div>
          <button
            type="button"
            data-plain="true"
            onClick={onBackToStepOne}
            className="text-foreground/75 hover:text-foreground shrink-0 cursor-pointer text-xs font-medium underline-offset-4 hover:underline"
          >
            Change
          </button>
        </div>

        <div className="space-y-4" data-slot="onboarding-advanced-drawer">
          {activeOption.kind !== "llm-backend" && (
            <div className="space-y-2">
              <label className="text-foreground/90 text-xs font-medium" htmlFor="onb-model">
                Model
              </label>
              {activeOption.modelSuggestions.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    data-slot="onboarding-model-chip"
                    data-plain="true"
                    aria-pressed={!modelOverride.trim()}
                    onClick={() => onModelOverrideChange("")}
                    className={cn(
                      "cursor-pointer rounded-md border px-2.5 py-1 text-xs transition-colors",
                      !modelOverride.trim()
                        ? "border-brand bg-brand/10 text-foreground font-medium"
                        : "border-border text-foreground/75 hover:border-foreground/30 hover:text-foreground",
                    )}
                  >
                    Automatic
                  </button>
                  {activeOption.modelSuggestions.map((modelId) => {
                    const active = modelOverride.trim() === modelId;
                    return (
                      <button
                        key={modelId}
                        type="button"
                        data-slot="onboarding-model-chip"
                        data-plain="true"
                        aria-pressed={active}
                        onClick={() => onModelOverrideChange(modelId)}
                        className={cn(
                          "cursor-pointer rounded-md border px-2.5 py-1 font-mono text-xs transition-colors",
                          active
                            ? "border-brand bg-brand/10 text-foreground font-medium"
                            : "border-border text-foreground/75 hover:border-foreground/30 hover:text-foreground",
                        )}
                      >
                        {modelId}
                      </button>
                    );
                  })}
                </div>
              )}
              <Input
                id="onb-model"
                value={modelOverride}
                onChange={(e) => onModelOverrideChange(e.target.value)}
                placeholder="Automatic (recommended)"
                className="font-mono text-xs"
              />
            </div>
          )}

          {autonomyFieldSpec?.options && autonomyFieldSpec.options.length > 0 && (
            <div className="space-y-1.5">
              <label className="text-foreground/90 text-xs font-medium">
                {autonomyFieldSpec.label}
              </label>
              <Select
                aria-label={autonomyFieldSpec.label}
                options={autonomyFieldSpec.options.map((opt) => ({
                  value: opt.value,
                  label: opt.label,
                }))}
                value={autonomyValue}
                onValueChange={onAutonomyValueChange}
              />
            </div>
          )}

          {activeOption.kind !== "llm-backend" && (
            <div className="space-y-2" data-slot="onboarding-api-server">
              <label className="text-foreground/90 text-xs font-medium">API server</label>
              <Select
                aria-label="API server"
                options={apiServerOptions}
                value={apiServer.mode}
                onValueChange={(value) => {
                  onClearError();
                  onApiServerChange((prev) => ({ ...prev, mode: value as ApiServerMode }));
                }}
              />

              {apiServer.mode === "bedrock" && (
                <div className="grid gap-2.5 pt-1 sm:grid-cols-[130px_1fr]">
                  <div className="space-y-1">
                    <label
                      className="text-foreground/85 text-xs font-medium"
                      htmlFor="onb-aws-region"
                    >
                      AWS region
                    </label>
                    <Input
                      id="onb-aws-region"
                      value={apiServer.awsRegion}
                      onChange={(e) =>
                        onApiServerChange((prev) => ({ ...prev, awsRegion: e.target.value }))
                      }
                      placeholder="us-east-1"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label
                      className="text-foreground/85 text-xs font-medium"
                      htmlFor="onb-api-base-url"
                    >
                      Custom base URL (optional)
                    </label>
                    <Input
                      id="onb-api-base-url"
                      value={apiServer.baseUrl}
                      onChange={(e) =>
                        onApiServerChange((prev) => ({ ...prev, baseUrl: e.target.value }))
                      }
                      placeholder="https://bedrock-gateway.example.com"
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
              )}

              {apiServer.mode === "vertex" && (
                <div className="grid gap-2.5 pt-1 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label
                      className="text-foreground/85 text-xs font-medium"
                      htmlFor="onb-vertex-project"
                    >
                      GCP project ID
                    </label>
                    <Input
                      id="onb-vertex-project"
                      value={apiServer.vertexProject}
                      onChange={(e) =>
                        onApiServerChange((prev) => ({ ...prev, vertexProject: e.target.value }))
                      }
                      placeholder="my-gcp-project"
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1">
                    <label
                      className="text-foreground/85 text-xs font-medium"
                      htmlFor="onb-vertex-region"
                    >
                      Region
                    </label>
                    <Input
                      id="onb-vertex-region"
                      value={apiServer.vertexRegion}
                      onChange={(e) =>
                        onApiServerChange((prev) => ({ ...prev, vertexRegion: e.target.value }))
                      }
                      placeholder="us-east5"
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
              )}

              {apiServer.mode === "custom" && (
                <div className="space-y-1 pt-1">
                  <label
                    className="text-foreground/85 text-xs font-medium"
                    htmlFor="onb-api-base-url"
                  >
                    API server URL
                  </label>
                  <Input
                    id="onb-api-base-url"
                    value={apiServer.baseUrl}
                    onChange={(e) =>
                      onApiServerChange((prev) => ({ ...prev, baseUrl: e.target.value }))
                    }
                    placeholder="https://api.example.com/v1 or http://localhost:11434"
                    className="font-mono text-xs"
                  />
                </div>
              )}
            </div>
          )}

          {optionalSecret &&
            (() => {
              const isBedrockClaude = apiServer.mode === "bedrock" && isClaudeProvider;
              const stepTwoOptionalSecret = isBedrockClaude
                ? {
                    env: "AWS_BEARER_TOKEN_BEDROCK",
                    label: "Bedrock API key / bearer token",
                    placeholder: "Leave blank to use AWS credentials on this machine",
                  }
                : optionalSecret;
              const stepTwoOptionalStored = storedSecrets.has(stepTwoOptionalSecret.env);
              return (
                <div className="space-y-1.5">
                  <label
                    className="text-foreground/90 text-xs font-medium"
                    htmlFor="onb-optional-secret"
                  >
                    {stepTwoOptionalSecret.label} (optional)
                  </label>
                  <Input
                    id="onb-optional-secret"
                    type="password"
                    autoComplete="off"
                    value={apiKey}
                    onChange={(e) => onApiKeyChange(e.target.value)}
                    placeholder={
                      stepTwoOptionalStored
                        ? "Leave blank to keep saved key"
                        : stepTwoOptionalSecret.placeholder || "Optional key…"
                    }
                  />
                </div>
              );
            })()}

          <div className="border-border rounded-lg border">
            <button
              type="button"
              data-plain="true"
              aria-expanded={showPrompt}
              onClick={() => setShowPrompt((prev) => !prev)}
              className="hover:bg-accent/40 flex w-full cursor-pointer items-center justify-between px-3 py-2 text-left text-xs font-medium transition-colors"
            >
              <span>Custom instructions</span>
              <span className="text-foreground/65">
                {systemPrompt.trim() ? `${systemPrompt.length} chars` : "Default"}
              </span>
            </button>
            {showPrompt && (
              <div className="border-t p-3">
                <textarea
                  aria-label="Custom instructions"
                  rows={8}
                  value={systemPrompt}
                  onChange={(e) => onSystemPromptChange(e.target.value)}
                  className="border-input bg-background focus-visible:ring-ring w-full rounded-md border p-2.5 font-mono text-xs leading-relaxed outline-none focus-visible:ring-2"
                />
              </div>
            )}
          </div>

          <p className="text-foreground/75 text-xs">
            Need full agent configuration?{" "}
            <Link to="/settings/agents" className="text-foreground underline underline-offset-4">
              Open Agent settings
            </Link>
            .
          </p>
        </div>

        <Button
          type="submit"
          size="lg"
          data-slot="onboarding-finish"
          className="w-full min-w-0 overflow-hidden"
          disabled={saving}
          disabledReason="Saving setup…"
        >
          {saving ? (
            <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <>
              <span className="truncate">{isCreating ? "Finish setup" : "Save changes"}</span>
              <ArrowRight className="size-4 shrink-0" aria-hidden="true" />
            </>
          )}
        </Button>
      </Card>
    </div>
  );
}
