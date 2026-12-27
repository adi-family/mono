import { useState, type FormEvent } from "react";
import { Plus } from "lucide-react";

import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Field,
  Input,
  Select,
} from "@design-system/ui";

import { createProject, type ProjectsState } from "../../../lib/projects";

export function ProjectCreateForm({
  source,
  parentTreeOptions,
  onCreated,
  onCancel,
}: {
  source?: string;
  parentTreeOptions: readonly { value: string; label: string }[];
  onCreated: (next: ProjectsState, projectName: string) => void;
  onCancel: () => void;
}) {
  const [newName, setNewName] = useState("");
  const [newParent, setNewParent] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setCreateError(null);
    const trimmed = newName.trim();
    if (!trimmed) {
      setCreateError("A project name is required.");
      return;
    }
    setCreating(true);
    try {
      const next = await createProject(source, {
        name: trimmed,
        description: newDesc.trim() || null,
        parent: newParent.trim() || null,
      });
      onCreated(next, trimmed);
    } catch (cause) {
      setCreateError(cause instanceof Error ? cause.message : "Failed to create project.");
    } finally {
      setCreating(false);
    }
  }

  return (
    <Card data-slot="project-create-form" className="mb-5 gap-4 py-4 shadow-none">
      <CardHeader className="px-4">
        <CardTitle className="text-base">New project</CardTitle>
      </CardHeader>
      <CardContent className="px-4">
        <form className="space-y-4" onSubmit={(event) => void handleSubmit(event)}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name">
              {(control) => (
                <Input
                  {...control}
                  placeholder="My app"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                />
              )}
            </Field>
            <Field label="Parent project (optional)">
              {(control) => (
                <Select
                  {...control}
                  options={parentTreeOptions}
                  value={newParent}
                  onValueChange={setNewParent}
                />
              )}
            </Field>
            <Field label="Description (optional)" className="sm:col-span-2">
              {(control) => (
                <Input
                  {...control}
                  placeholder="Optional one-liner"
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                />
              )}
            </Field>
          </div>
          {createError && (
            <p role="alert" className="text-destructive text-sm">
              {createError}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={onCancel}>
              Cancel
            </Button>
            <Button type="submit" disabled={creating} disabledReason="Creating project…">
              <Plus className="size-4" aria-hidden="true" />
              {creating ? "Creating…" : "Add project"}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
