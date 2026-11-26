import React, { useState } from "react";
import { FilePlus2, Pencil } from "lucide-react";
import { DialogShell } from "../compose/composeUi";
import { ProjectForm } from "./ProjectForm";
import { useToast } from "../ui/Toast";
import { api } from "../../lib/api";
import { refreshProjects } from "../../lib/builderStore";
import { emptyProject } from "../../lib/builderProject";
import type { BuildProject } from "../../types";

/**
 * New or edit dialog for a build project. Saving writes the project through the
 * backend (which validates it) and reports the saved project back.
 */
export const ProjectDialog: React.FC<{
  /** null creates a project; a project edits it. */
  project: BuildProject | null;
  onClose: () => void;
  onSaved: (project: BuildProject) => void;
}> = ({ project, onClose, onSaved }) => {
  const toast = useToast();
  const [saving, setSaving] = useState(false);
  const editing = project !== null;

  const save = async (next: BuildProject) => {
    setSaving(true);
    try {
      const saved = await api.builderSaveProject(next);
      toast.success(editing ? "Project saved" : "Project created", saved.name);
      await refreshProjects();
      onSaved(saved);
    } catch (e) {
      toast.error("Could not save the project", String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogShell
      title={editing ? `Edit ${project.name}` : "New build project"}
      subtitle="Context, Dockerfile, tag templates and build options"
      icon={editing ? <Pencil className="h-4 w-4" /> : <FilePlus2 className="h-4 w-4" />}
      onClose={onClose}
      className="max-w-3xl"
    >
      <ProjectForm
        initial={project ?? emptyProject()}
        saving={saving}
        submitLabel={editing ? "Save project" : "Create project"}
        onSubmit={save}
        onCancel={onClose}
      />
    </DialogShell>
  );
};
