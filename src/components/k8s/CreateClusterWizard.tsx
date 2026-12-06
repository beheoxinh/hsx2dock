import React, { useEffect, useState } from "react";
import {
  FileCode2,
  HardDrive,
  Hexagon,
  Loader2,
  Minus,
  Network,
  Plus,
  Rocket,
  RotateCcw,
  Save,
  Server,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "../ui/Button";
import { ModalShell } from "../ui/ModalShell";
import { Switch } from "../ui/Switch";
import { useModal } from "../ui/ModalContext";
import { useToast } from "../ui/Toast";
import { api } from "../../lib/api";
import {
  CONTROL_PLANE_OPTIONS,
  NEW_MOUNT,
  NEW_PORT_MAPPING,
  RAM_PER_NODE_GB,
  applyPreset,
  maxWorkers,
  portRangeHint,
  presetFromSpec,
  sameSpec,
  specFromDefaults,
  totalNodes,
  validateClusterName,
  validateContainerPort,
  validateCidr,
  validateFeatureGate,
  validateHostPort,
  validateImage,
  validateMount,
  validatePresetName,
  validateSpec,
} from "../../lib/clusterSpec";
import { useTranslation, type TranslationKey } from "../../i18n";
import type {
  ClusterConfigPreview,
  ClusterPreset,
  ClusterSpec,
  HostMountSpec,
  KindProgressPayload,
  NodeImageOption,
  PortMappingSpec,
} from "../../types";

const STEPS: { labelKey: TranslationKey; icon: React.ElementType }[] = [
  { labelKey: "kubernetes.wizard.step.basics", icon: Hexagon },
  { labelKey: "kubernetes.wizard.step.topology", icon: Server },
  { labelKey: "kubernetes.wizard.step.networking", icon: Network },
  { labelKey: "kubernetes.wizard.step.storage", icon: HardDrive },
  { labelKey: "kubernetes.wizard.step.review", icon: FileCode2 },
];
const LAST_STEP = STEPS.length - 1;

/** Select value that reveals the free-text image field. */
const CUSTOM_IMAGE = "__custom__";

const INPUT =
  "h-8 w-full rounded-none border border-zinc-800 bg-zinc-950 px-2 text-xs text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-blue-500 disabled:opacity-50";

/** Number input value: an empty field becomes NaN so the validators flag it. */
const parseNum = (s: string): number => (s.trim() === "" ? NaN : Number(s));
const numText = (n: number): string => (Number.isNaN(n) ? "" : String(n));

const segmentClass = (on: boolean): string =>
  `h-8 w-12 text-xs font-medium rounded-none border-r border-zinc-800 last:border-r-0 transition-colors ${
    on ? "bg-blue-600 text-white" : "bg-zinc-950 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800/60"
  }`;

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="block text-[10px] uppercase tracking-wider text-zinc-500">{label}</span>
      {children}
      {hint && <span className="block text-[11px] leading-relaxed text-zinc-500">{hint}</span>}
    </label>
  );
}

/** Inline problem text under a field; renders nothing when there is no problem. */
function Issue({ message }: { message: string | null }) {
  if (!message) return null;
  return <span className="block text-[10px] text-rose-400">{message}</span>;
}

interface CreateClusterWizardProps {
  /** Settings → Kubernetes defaults used to pre-fill the spec. */
  defaults: { nodes: number; image: string };
  /** A create is running; the wizard stays open and shows its output. */
  busy: boolean;
  logLines: KindProgressPayload[];
  existingNames: string[];
  onCreate: (name: string, spec: ClusterSpec, config?: string) => Promise<void>;
  onClose: () => void;
}

/**
 * Multi-step "Create cluster" modal. The settings build a kind config that the
 * backend previews; the Review step can replace that config with hand-edited
 * YAML, which then wins over the settings on create.
 */
export function CreateClusterWizard({
  defaults,
  busy,
  logLines,
  existingNames,
  onCreate,
  onClose,
}: CreateClusterWizardProps) {
  const { t } = useTranslation();
  const modal = useModal();
  const toast = useToast();
  const [step, setStep] = useState(0);
  const [name, setName] = useState("");
  const [spec, setSpec] = useState<ClusterSpec>(() => specFromDefaults(defaults.nodes, defaults.image));

  const [presets, setPresets] = useState<ClusterPreset[]>([]);
  const [presetDraft, setPresetDraft] = useState<{ name: string; description: string } | null>(null);

  // null after a failed lookup: the image is then a free-text field only.
  const [nodeImages, setNodeImages] = useState<NodeImageOption[] | null>(null);
  const [imagesLoading, setImagesLoading] = useState(true);
  const [customImage, setCustomImage] = useState(false);

  const [yamlEdited, setYamlEdited] = useState(false);
  const [yamlText, setYamlText] = useState("");
  const [showFinal, setShowFinal] = useState(false);
  const [preview, setPreview] = useState<ClusterConfigPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewPending, setPreviewPending] = useState(true);
  const [confirmOpen, setConfirmOpen] = useState(false);

  useEffect(() => {
    api
      .listClusterPresets()
      .then(setPresets)
      .catch((e) => toast.error(t("kubernetes.wizard.presetsUnavailable"), String(e)));
    api
      .listKindNodeImages()
      .then((list) => {
        setNodeImages(list);
        setCustomImage(spec.image !== null && !list.some((o) => o.image === spec.image));
      })
      .catch(() => setNodeImages(null))
      .finally(() => setImagesLoading(false));
    // Runs once: the lists are fetched when the wizard opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A hand-edited YAML is sent as `config`; otherwise the backend builds it from the spec.
  const configForPreview = yamlEdited ? yamlText : undefined;

  // Debounced preview of every settings change (and of each YAML edit).
  useEffect(() => {
    let cancelled = false;
    setPreviewPending(true);
    const timer = window.setTimeout(() => {
      api
        .previewClusterConfig(spec, configForPreview)
        .then((res) => {
          if (cancelled) return;
          setPreview(res);
          setPreviewError(null);
          // Only the generated YAML feeds the editor; a hand-edited one is kept as typed.
          if (configForPreview === undefined) setYamlText(res.yaml);
        })
        .catch((e) => {
          if (cancelled) return;
          setPreview(null);
          setPreviewError(String(e));
        })
        .finally(() => {
          if (!cancelled) setPreviewPending(false);
        });
    }, 300);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [spec, configForPreview]);

  const nameIssue = validateClusterName(name);
  const nameTaken = nameIssue === null && existingNames.includes(name.trim());
  const specProblems = yamlEdited ? [] : validateSpec(spec);
  const errors = [
    ...(previewError ? [previewError] : []),
    ...specProblems,
    ...(preview?.errors ?? []),
  ];
  const canCreate =
    !busy && !previewPending && nameIssue === null && !nameTaken && preview !== null && errors.length === 0;

  const patch = (p: Partial<ClusterSpec>) => setSpec((s) => ({ ...s, ...p }));
  const patchPort = (i: number, p: Partial<PortMappingSpec>) =>
    patch({ portMappings: spec.portMappings.map((m, j) => (j === i ? { ...m, ...p } : m)) });
  const patchMount = (i: number, m: Partial<HostMountSpec>) =>
    patch({ mounts: spec.mounts.map((x, j) => (j === i ? { ...x, ...m } : x)) });
  const patchGate = (i: number, value: string) =>
    patch({ featureGates: spec.featureGates.map((g, j) => (j === i ? value : g)) });

  const goto = (i: number) => setStep(Math.max(0, Math.min(LAST_STEP, i)));

  const submit = () => {
    if (canCreate) void onCreate(name.trim(), spec, configForPreview);
  };

  // Enter advances; on the last step it creates. Inside the YAML editor it is a newline.
  const onFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (step < LAST_STEP) goto(step + 1);
    else submit();
  };

  const savePreset = async () => {
    if (!presetDraft) return;
    const issue = validatePresetName(presetDraft.name);
    if (issue) {
      toast.error(t("kubernetes.wizard.presetNotSaved"), issue);
      return;
    }
    try {
      setPresets(await api.saveClusterPreset(presetFromSpec(presetDraft.name, presetDraft.description, spec)));
      toast.success(t("kubernetes.wizard.presetSaved"), presetDraft.name.trim());
      setPresetDraft(null);
    } catch (e) {
      toast.error(t("kubernetes.wizard.presetNotSaved"), String(e));
    }
  };

  const removePreset = async (preset: ClusterPreset) => {
    setConfirmOpen(true);
    let ok = false;
    try {
      ok = await modal.showConfirm(
        t("kubernetes.wizard.deletePresetConfirm", { name: preset.name }),
        t("kubernetes.wizard.deletePresetTitle"),
        "danger"
      );
    } finally {
      setConfirmOpen(false);
    }
    if (!ok) return;
    try {
      setPresets(await api.deleteClusterPreset(preset.name));
    } catch (e) {
      toast.error(t("kubernetes.page.toast.deleteFailed"), String(e));
    }
  };

  const selectPreset = (p: ClusterPreset) => {
    const next = applyPreset(p);
    setSpec(next);
    setCustomImage(
      nodeImages !== null && next.image !== null && !nodeImages.some((o) => o.image === next.image)
    );
  };

  const nodeTotal = totalNodes(spec);
  const workerCap = maxWorkers(spec.controlPlanes);
  const logTail = logLines.slice(-12);

  const renderBasics = () => (
    <div className="space-y-6">
      <Field label={t("kubernetes.wizard.clusterName")}>
        <input
          type="text"
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="my-cluster"
          disabled={busy}
          className={`${INPUT} h-9`}
        />
        <Issue message={name.trim() ? nameIssue : null} />
        <Issue message={nameTaken ? t("kubernetes.wizard.nameTaken") : null} />
      </Field>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[10px] uppercase tracking-wider text-zinc-500">
            {t("kubernetes.wizard.presetLabel")}
          </span>
          {presetDraft === null && (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 rounded-none px-2 text-[11px]"
              onClick={() => setPresetDraft({ name: "", description: "" })}
              disabled={busy}
            >
              <Save className="h-3.5 w-3.5" />
              {t("kubernetes.wizard.saveAsPreset")}
            </Button>
          )}
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          {presets.map((p) => {
            const selected = sameSpec(spec, applyPreset(p));
            return (
              <div
                key={p.name}
                className={`flex items-start gap-2 border px-3 py-2 ${
                  selected ? "border-blue-500/60 bg-blue-500/10" : "border-zinc-800 bg-zinc-950 hover:border-zinc-700"
                }`}
              >
                <button
                  type="button"
                  disabled={busy}
                  aria-pressed={selected}
                  onClick={() => selectPreset(p)}
                  className="min-w-0 flex-1 text-left"
                >
                  <span className="flex items-center gap-2 text-xs font-medium text-white">
                    {p.name}
                    {p.builtin && (
                      <span className="border border-zinc-700 px-1 text-[9px] uppercase tracking-wider text-zinc-500">
                        {t("kubernetes.wizard.builtIn")}
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block text-[11px] leading-relaxed text-zinc-500">{p.description}</span>
                </button>
                {!p.builtin && (
                  <Button
                    variant="ghost"
                    size="icon"
                    title={t("kubernetes.wizard.deletePresetBtnTitle", { name: p.name })}
                    disabled={busy}
                    onClick={() => removePreset(p)}
                    className="h-6 w-6 rounded-none text-zinc-500 hover:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
            );
          })}
        </div>
        <p className="text-[11px] text-zinc-500">{t("kubernetes.wizard.presetApplyHint")}</p>
        {presetDraft && (
          <div className="space-y-2 border border-zinc-800 bg-zinc-950 p-3">
            <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
              <input
                type="text"
                aria-label={t("kubernetes.wizard.presetNameAria")}
                placeholder={t("kubernetes.wizard.presetNameAria")}
                value={presetDraft.name}
                onChange={(e) => setPresetDraft({ ...presetDraft, name: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void savePreset();
                  }
                }}
                className={INPUT}
              />
              <input
                type="text"
                aria-label={t("kubernetes.wizard.presetDescAria")}
                placeholder={t("kubernetes.wizard.presetDescPlaceholder")}
                value={presetDraft.description}
                onChange={(e) => setPresetDraft({ ...presetDraft, description: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void savePreset();
                  }
                }}
                className={INPUT}
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" className="rounded-none" onClick={() => setPresetDraft(null)}>
                {t("common.app.cancel")}
              </Button>
              <Button variant="primary" size="sm" className="rounded-none" onClick={savePreset}>
                <Save className="h-3.5 w-3.5" />
                {t("kubernetes.wizard.savePreset")}
              </Button>
            </div>
          </div>
        )}
      </div>

      <Field
        label={t("kubernetes.wizard.k8sVersion")}
        hint={t("kubernetes.wizard.k8sVersionHint")}
      >
        {imagesLoading ? (
          <select disabled className={INPUT}>
            <option>{t("kubernetes.wizard.loadingVersions")}</option>
          </select>
        ) : nodeImages === null ? (
          <>
            <input
              type="text"
              value={spec.image ?? ""}
              onChange={(e) => patch({ image: e.target.value.trim() || null })}
              placeholder={t("kubernetes.wizard.bundledDefault")}
              disabled={busy}
              className={INPUT}
            />
            <Issue message={validateImage(spec.image)} />
          </>
        ) : (
          <>
            <select
              value={customImage ? CUSTOM_IMAGE : (spec.image ?? "")}
              disabled={busy}
              onChange={(e) => {
                if (e.target.value === CUSTOM_IMAGE) {
                  setCustomImage(true);
                  return;
                }
                setCustomImage(false);
                patch({ image: e.target.value || null });
              }}
              className={INPUT}
            >
              <option value="">{t("kubernetes.wizard.bundledDefault")}</option>
              {nodeImages.map((o) => (
                <option key={o.image} value={o.image}>
                  {o.version}
                  {o.default ? t("kubernetes.wizard.optionDefault") : ""}
                  {o.local ? t("kubernetes.wizard.optionLocal") : ""}
                </option>
              ))}
              <option value={CUSTOM_IMAGE}>{t("kubernetes.wizard.customImageOption")}</option>
            </select>
            {customImage && (
              <>
                <input
                  type="text"
                  aria-label={t("kubernetes.wizard.customImageAria")}
                  value={spec.image ?? ""}
                  onChange={(e) => patch({ image: e.target.value.trim() || null })}
                  placeholder="kindest/node:v1.31.0"
                  disabled={busy}
                  className={`${INPUT} mt-2 font-mono`}
                />
                <Issue message={validateImage(spec.image)} />
              </>
            )}
          </>
        )}
      </Field>
    </div>
  );

  const renderTopology = () => (
    <div className="space-y-6">
      <Field label={t("kubernetes.wizard.controlPlanes")} hint={t("kubernetes.wizard.controlPlanesHint")}>
        <div role="radiogroup" aria-label={t("kubernetes.wizard.controlPlanes")} className="inline-flex border border-zinc-800">
          {CONTROL_PLANE_OPTIONS.map((n) => (
            <button
              key={n}
              type="button"
              role="radio"
              aria-checked={spec.controlPlanes === n}
              disabled={busy}
              onClick={() => patch({ controlPlanes: n, workers: Math.min(spec.workers, maxWorkers(n)) })}
              className={segmentClass(spec.controlPlanes === n)}
            >
              {n}
            </button>
          ))}
        </div>
      </Field>

      <Field
        label={t("kubernetes.wizard.workers")}
        hint={
          spec.controlPlanes === 1
            ? t("kubernetes.wizard.workersHintOne", { cap: workerCap })
            : t("kubernetes.wizard.workersHintMany", { cap: workerCap, count: spec.controlPlanes })
        }
      >
        <div className="inline-flex items-center border border-zinc-800">
          <Button
            variant="ghost"
            size="icon"
            title={t("kubernetes.wizard.removeWorker")}
            aria-label={t("kubernetes.wizard.removeWorker")}
            disabled={busy || spec.workers <= 0}
            onClick={() => patch({ workers: spec.workers - 1 })}
            className="h-8 w-8 rounded-none"
          >
            <Minus className="h-3.5 w-3.5" />
          </Button>
          <span className="w-12 text-center font-mono text-sm tabular-nums text-white">{spec.workers}</span>
          <Button
            variant="ghost"
            size="icon"
            title={t("kubernetes.wizard.addWorker")}
            aria-label={t("kubernetes.wizard.addWorker")}
            disabled={busy || spec.workers >= workerCap}
            onClick={() => patch({ workers: spec.workers + 1 })}
            className="h-8 w-8 rounded-none"
          >
            <Plus className="h-3.5 w-3.5" />
          </Button>
        </div>
      </Field>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="border border-zinc-800 bg-zinc-950 px-4 py-3">
          <p className="text-[10px] uppercase tracking-wider text-zinc-500">{t("kubernetes.wizard.totalNodes")}</p>
          <p className="mt-1 font-mono text-xl tabular-nums text-white">{nodeTotal}</p>
          <p className="text-[11px] text-zinc-500">
            {t("kubernetes.wizard.nodeBreakdown", { cp: spec.controlPlanes, workers: spec.workers })}
          </p>
        </div>
        <div className="border border-zinc-800 bg-zinc-950 px-4 py-3">
          <p className="text-[10px] uppercase tracking-wider text-zinc-500">{t("kubernetes.wizard.ramHint")}</p>
          <p className="mt-1 font-mono text-xl tabular-nums text-white">
            {t("kubernetes.wizard.ramEstimate", { gb: (nodeTotal * RAM_PER_NODE_GB).toFixed(1) })}
          </p>
          <p className="text-[11px] text-zinc-500">
            {t("kubernetes.wizard.ramDesc", { gb: RAM_PER_NODE_GB })}
          </p>
        </div>
      </div>
    </div>
  );

  const renderNetworking = () => (
    <div className="space-y-6">
      <div className="space-y-3 border border-zinc-800 bg-zinc-950 p-3">
        <Switch
          checked={spec.ingress}
          disabled={busy}
          onChange={(next) => patch({ ingress: next })}
          label={t("kubernetes.wizard.ingressPorts")}
          title={t("kubernetes.wizard.ingressPortsTitle")}
        />
        {spec.ingress && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("kubernetes.wizard.hostHttpPort")}>
              <input
                type="number"
                min={1}
                max={65535}
                value={numText(spec.ingressHttpPort)}
                disabled={busy}
                onChange={(e) => patch({ ingressHttpPort: parseNum(e.target.value) })}
                className={INPUT}
              />
              <Issue message={validateHostPort(spec.ingressHttpPort)} />
            </Field>
            <Field label={t("kubernetes.wizard.hostHttpsPort")}>
              <input
                type="number"
                min={1}
                max={65535}
                value={numText(spec.ingressHttpsPort)}
                disabled={busy}
                onChange={(e) => patch({ ingressHttpsPort: parseNum(e.target.value) })}
                className={INPUT}
              />
              <Issue message={validateHostPort(spec.ingressHttpsPort)} />
            </Field>
          </div>
        )}
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[10px] uppercase tracking-wider text-zinc-500">
            {t("kubernetes.wizard.portMappings")}
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 rounded-none px-2 text-[11px]"
            disabled={busy}
            onClick={() => patch({ portMappings: [...spec.portMappings, { ...NEW_PORT_MAPPING }] })}
          >
            <Plus className="h-3.5 w-3.5" />
            {t("kubernetes.wizard.addMapping")}
          </Button>
        </div>
        {spec.portMappings.length > 0 && (
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-wider text-zinc-500">
                <th className="pb-1.5 font-medium">{t("kubernetes.wizard.colContainerPort")}</th>
                <th className="pb-1.5 font-medium">{t("kubernetes.wizard.colHostPort")}</th>
                <th className="pb-1.5 font-medium">{t("kubernetes.wizard.colProtocol")}</th>
                <th className="pb-1.5" />
              </tr>
            </thead>
            <tbody>
              {spec.portMappings.map((m, i) => (
                <tr key={i} className="align-top">
                  <td className="pr-2 pb-2">
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      aria-label={t("kubernetes.wizard.mappingContainerAria", { index: i + 1 })}
                      value={numText(m.containerPort)}
                      disabled={busy}
                      onChange={(e) => patchPort(i, { containerPort: parseNum(e.target.value) })}
                      className={`${INPUT} w-28`}
                    />
                    <Issue message={validateContainerPort(m.containerPort)} />
                  </td>
                  <td className="pr-2 pb-2">
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      aria-label={t("kubernetes.wizard.mappingHostAria", { index: i + 1 })}
                      value={numText(m.hostPort)}
                      disabled={busy}
                      onChange={(e) => patchPort(i, { hostPort: parseNum(e.target.value) })}
                      className={`${INPUT} w-28`}
                    />
                    <Issue message={validateHostPort(m.hostPort)} />
                  </td>
                  <td className="pr-2 pb-2">
                    <select
                      aria-label={t("kubernetes.wizard.mappingProtocolAria", { index: i + 1 })}
                      value={m.protocol}
                      disabled={busy}
                      onChange={(e) => patchPort(i, { protocol: e.target.value as PortMappingSpec["protocol"] })}
                      className={`${INPUT} w-24`}
                    >
                      <option value="TCP">TCP</option>
                      <option value="UDP">UDP</option>
                      <option value="SCTP">SCTP</option>
                    </select>
                  </td>
                  <td className="pb-2 text-right">
                    <Button
                      variant="ghost"
                      size="icon"
                      title={t("kubernetes.wizard.removeMapping")}
                      aria-label={t("kubernetes.wizard.removeMappingAria", { index: i + 1 })}
                      disabled={busy}
                      onClick={() => patch({ portMappings: spec.portMappings.filter((_, j) => j !== i) })}
                      className="h-7 w-7 rounded-none text-zinc-500 hover:text-rose-400"
                    >
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="text-[11px] leading-relaxed text-zinc-500">{portRangeHint()}</p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={t("kubernetes.wizard.podSubnet")} hint={t("kubernetes.wizard.subnetHint")}>
          <input
            type="text"
            value={spec.podSubnet ?? ""}
            placeholder="10.244.0.0/16"
            disabled={busy}
            onChange={(e) => patch({ podSubnet: e.target.value.trim() || null })}
            className={`${INPUT} font-mono`}
          />
          <Issue message={validateCidr(spec.podSubnet)} />
        </Field>
        <Field label={t("kubernetes.wizard.serviceSubnet")} hint={t("kubernetes.wizard.subnetHint")}>
          <input
            type="text"
            value={spec.serviceSubnet ?? ""}
            placeholder="10.96.0.0/16"
            disabled={busy}
            onChange={(e) => patch({ serviceSubnet: e.target.value.trim() || null })}
            className={`${INPUT} font-mono`}
          />
          <Issue message={validateCidr(spec.serviceSubnet)} />
        </Field>
      </div>
    </div>
  );

  const renderStorage = () => (
    <div className="space-y-6">
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[10px] uppercase tracking-wider text-zinc-500">
            {t("kubernetes.wizard.hostMounts")}
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 rounded-none px-2 text-[11px]"
            disabled={busy}
            onClick={() => patch({ mounts: [...spec.mounts, { ...NEW_MOUNT }] })}
          >
            <Plus className="h-3.5 w-3.5" />
            {t("kubernetes.wizard.addMount")}
          </Button>
        </div>
        {spec.mounts.length > 0 && (
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-wider text-zinc-500">
                <th className="pb-1.5 font-medium">{t("kubernetes.wizard.colHostPath")}</th>
                <th className="pb-1.5 font-medium">{t("kubernetes.wizard.colContainerPath")}</th>
                <th className="pb-1.5 font-medium">{t("kubernetes.wizard.colReadOnly")}</th>
                <th className="pb-1.5" />
              </tr>
            </thead>
            <tbody>
              {spec.mounts.map((m, i) => {
                const issue = validateMount(m);
                return (
                  <tr key={i} className="align-top">
                    <td className="pr-2 pb-2">
                      <input
                        type="text"
                        aria-label={t("kubernetes.wizard.mountHostAria", { index: i + 1 })}
                        value={m.hostPath}
                        disabled={busy}
                        placeholder="/home/me/data"
                        onChange={(e) => patchMount(i, { hostPath: e.target.value })}
                        className={`${INPUT} font-mono`}
                      />
                      <Issue message={issue} />
                    </td>
                    <td className="pr-2 pb-2">
                      <input
                        type="text"
                        aria-label={t("kubernetes.wizard.mountContainerAria", { index: i + 1 })}
                        value={m.containerPath}
                        disabled={busy}
                        placeholder="/data"
                        onChange={(e) => patchMount(i, { containerPath: e.target.value })}
                        className={`${INPUT} font-mono`}
                      />
                    </td>
                    <td className="pr-2 pb-2 pt-1.5">
                      <input
                        type="checkbox"
                        aria-label={t("kubernetes.wizard.mountReadOnlyAria", { index: i + 1 })}
                        checked={m.readOnly}
                        disabled={busy}
                        onChange={(e) => patchMount(i, { readOnly: e.target.checked })}
                        className="h-3.5 w-3.5 accent-blue-500"
                      />
                    </td>
                    <td className="pb-2 text-right">
                      <Button
                        variant="ghost"
                        size="icon"
                        title={t("kubernetes.wizard.removeMount")}
                        aria-label={t("kubernetes.wizard.removeMountAria", { index: i + 1 })}
                        disabled={busy}
                        onClick={() => patch({ mounts: spec.mounts.filter((_, j) => j !== i) })}
                        className="h-7 w-7 rounded-none text-zinc-500 hover:text-rose-400"
                      >
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        <p className="text-[11px] text-zinc-500">{t("kubernetes.wizard.mountsHint")}</p>
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[10px] uppercase tracking-wider text-zinc-500">
            {t("kubernetes.wizard.featureGates")}
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="h-7 rounded-none px-2 text-[11px]"
            disabled={busy}
            onClick={() => patch({ featureGates: [...spec.featureGates, ""] })}
          >
            <Plus className="h-3.5 w-3.5" />
            {t("kubernetes.wizard.addGate")}
          </Button>
        </div>
        {spec.featureGates.map((g, i) => (
          <div key={i} className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <input
                type="text"
                aria-label={t("kubernetes.wizard.gateAria", { index: i + 1 })}
                value={g}
                placeholder="EphemeralContainers=true"
                disabled={busy}
                onChange={(e) => patchGate(i, e.target.value)}
                className={`${INPUT} font-mono`}
              />
              <Issue message={validateFeatureGate(g)} />
            </div>
            <Button
              variant="ghost"
              size="icon"
              title={t("kubernetes.wizard.removeGate")}
              aria-label={t("kubernetes.wizard.removeGateAria", { index: i + 1 })}
              disabled={busy}
              onClick={() => patch({ featureGates: spec.featureGates.filter((_, j) => j !== i) })}
              className="h-8 w-8 rounded-none text-zinc-500 hover:text-rose-400"
            >
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        ))}
      </div>

      <div className="border border-zinc-800 bg-zinc-950 p-3">
        <Switch
          checked={spec.localRegistry}
          disabled={busy}
          onChange={(next) => patch({ localRegistry: next })}
          label={t("kubernetes.wizard.connectRegistry")}
          title={t("kubernetes.wizard.connectRegistryTitle")}
        />
        <p className="mt-2 text-[11px] text-zinc-500">
          {t("kubernetes.wizard.connectRegistryHint")}
        </p>
      </div>
    </div>
  );

  const renderReview = () => (
    <div className="space-y-4">
      {yamlEdited && (
        <div className="border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-300">
          {t("kubernetes.wizard.yamlEditedNotice")}
        </div>
      )}

      {previewPending && (
        <p className="flex items-center gap-2 text-xs text-zinc-500">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t("kubernetes.wizard.checkingConfig")}
        </p>
      )}

      {errors.length > 0 && (
        <ul role="alert" className="space-y-0.5 border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-300">
          {errors.map((msg, i) => (
            <li key={i}>• {msg}</li>
          ))}
        </ul>
      )}
      {preview && preview.warnings.length > 0 && (
        <ul className="space-y-0.5 border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-300">
          {preview.warnings.map((msg, i) => (
            <li key={i}>• {msg}</li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[10px] uppercase tracking-wider text-zinc-500">
          {showFinal ? t("kubernetes.wizard.finalConfigLabel") : t("kubernetes.wizard.kindConfigLabel")}
        </span>
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 rounded-none px-2 text-[11px]"
            disabled={busy || !yamlEdited}
            onClick={() => setYamlEdited(false)}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            {t("kubernetes.wizard.resetGenerated")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="h-7 rounded-none px-2 text-[11px]"
            disabled={!preview?.finalYaml}
            onClick={() => setShowFinal((v) => !v)}
          >
            {showFinal ? t("kubernetes.wizard.backToEditor") : t("kubernetes.wizard.viewFinalYaml")}
          </Button>
        </div>
      </div>

      {showFinal ? (
        <pre className="max-h-80 overflow-auto border border-zinc-800 bg-zinc-950 p-3 font-mono text-[11px] leading-relaxed text-zinc-300 select-text">
          {preview?.finalYaml}
        </pre>
      ) : (
        <textarea
          value={yamlText}
          onChange={(e) => {
            setYamlEdited(true);
            setYamlText(e.target.value);
          }}
          spellCheck={false}
          disabled={busy}
          aria-label={t("kubernetes.wizard.yamlEditorAria")}
          rows={16}
          className="w-full resize-y border border-zinc-800 bg-zinc-950 p-3 font-mono text-[11px] leading-relaxed text-zinc-200 focus:outline-none focus:border-blue-500 disabled:opacity-60"
        />
      )}
      <p className="text-[11px] text-zinc-500">
        {t("kubernetes.wizard.reviewFootHint")}
      </p>
    </div>
  );

  const bodies = [renderBasics, renderTopology, renderNetworking, renderStorage, renderReview];

  return (
    <ModalShell
      open
      onClose={onClose}
      busy={busy || confirmOpen}
      ariaLabel={t("kubernetes.wizard.modalAria")}
      className="flex h-[min(680px,90vh)] w-[min(960px,96vw)] flex-col overflow-hidden rounded-none border border-zinc-800 bg-zinc-900 shadow-2xl"
    >
      <form
        onSubmit={onFormSubmit}
        className="flex min-h-0 flex-1 flex-col overflow-hidden sm:flex-row"
      >
        <nav aria-label={t("kubernetes.wizard.stepsAria")} className="flex shrink-0 gap-1 overflow-x-auto border-b border-zinc-800 bg-zinc-950 p-2 sm:w-48 sm:flex-col sm:border-b-0 sm:border-r sm:p-3">
          <div className="hidden items-center gap-2 px-2 pb-3 sm:flex">
            <Hexagon className="h-4 w-4 text-blue-400" />
            <span className="text-sm font-semibold text-white">{t("kubernetes.wizard.title")}</span>
          </div>
          {STEPS.map((s, i) => {
            const Icon = s.icon;
            const current = i === step;
            return (
              <button
                key={s.labelKey}
                type="button"
                aria-current={current ? "step" : undefined}
                disabled={busy}
                onClick={() => goto(i)}
                className={`flex shrink-0 items-center gap-2 px-2.5 py-2 text-left text-xs rounded-none border-l-2 transition-colors disabled:opacity-60 ${
                  current
                    ? "border-blue-500 bg-zinc-800/70 text-white"
                    : "border-transparent text-zinc-400 hover:bg-zinc-800/40 hover:text-zinc-200"
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span className="whitespace-nowrap">{t(s.labelKey)}</span>
              </button>
            );
          })}
        </nav>

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3">
            <div>
              <h3 className="text-sm font-semibold text-white">{t(STEPS[step].labelKey)}</h3>
              <p className="text-[11px] text-zinc-500">
                {t("kubernetes.wizard.stepCounter", {
                  current: step + 1,
                  total: STEPS.length,
                  action: step < LAST_STEP ? t("kubernetes.wizard.enterContinues") : t("kubernetes.wizard.enterCreates"),
                })}
              </p>
            </div>
            <Button
              variant="ghost"
              size="icon"
              title={t("common.app.close")}
              aria-label={t("common.app.close")}
              disabled={busy}
              onClick={onClose}
              className="h-7 w-7 rounded-none text-zinc-400"
            >
              <X className="h-4 w-4" />
            </Button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{bodies[step]()}</div>

          {busy && logTail.length > 0 && (
            <div className="max-h-28 space-y-0.5 overflow-y-auto border-t border-zinc-800 bg-zinc-950 px-5 py-2 font-mono text-[11px] select-text">
              {logTail.map((l, i) => (
                <div key={i} className={/error|failed|exit status/i.test(l.line) ? "text-rose-400" : "text-zinc-400"}>
                  {l.line}
                </div>
              ))}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 border-t border-zinc-800 px-5 py-3">
            <span className="text-[11px] font-mono text-zinc-500">
              {name.trim()
                ? nodeTotal === 1
                  ? t("kubernetes.wizard.footerNodeOne", { name: name.trim() })
                  : t("kubernetes.wizard.footerNodeMany", { name: name.trim(), count: nodeTotal })
                : t("kubernetes.wizard.footerNamePrompt")}
            </span>
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" className="rounded-none" disabled={busy} onClick={onClose}>
                {t("common.app.cancel")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="rounded-none"
                disabled={busy || step === 0}
                onClick={() => goto(step - 1)}
              >
                {t("common.app.back")}
              </Button>
              {step < LAST_STEP ? (
                <Button type="submit" variant="primary" size="sm" className="rounded-none" disabled={busy}>
                  {t("common.app.next")}
                </Button>
              ) : (
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  className="gap-2 rounded-none"
                  disabled={!canCreate}
                  title={canCreate ? t("kubernetes.wizard.createReadyTitle") : t("kubernetes.wizard.createFixErrorsTitle")}
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Rocket className="h-4 w-4" />}
                  <span>{busy ? t("kubernetes.wizard.creating") : t("kubernetes.page.createCluster")}</span>
                </Button>
              )}
            </div>
          </div>
        </div>
      </form>
    </ModalShell>
  );
}
