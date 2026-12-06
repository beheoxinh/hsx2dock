import React, { useEffect, useState } from "react";
import { Layers, Send, Server, ShieldCheck, FileCode2, Play } from "lucide-react";
import { Button } from "../ui/Button";
import { useToast } from "../ui/Toast";
import { api, events } from "../../lib/api";
import { cn } from "../../lib/utils";
import { inputClass } from "../compose/composeUi";
import { useTranslation } from "../../i18n";
import type { BuildRun, ComposeProjectInfo, KindCluster } from "../../types";
import { ImageScanDialog } from "./ImageScanDialog";
import { LayersDialog } from "./LayersDialog";
import { sectionLabel } from "./builderUi";

/** Appends `:latest` when a tag omits both `:tag` and `@digest`. */
function normalizeTagRef(tag: string): string {
  const t = tag.trim();
  const slash = t.lastIndexOf("/");
  const tail = slash >= 0 ? t.slice(slash + 1) : t;
  if (!tail.includes(":") && !tail.includes("@")) return `${t}:latest`;
  return t;
}

/** Pushes every tag in order; the last push-progress line per tag is shown while it runs. */
const PushTags: React.FC<{ tags: string[] }> = ({ tags }) => {
  const toast = useToast();
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  const push = async () => {
    setBusy(true);
    setStatus(null);
    const normalizedTags = new Set(tags.map(normalizeTagRef));
    let unlisten: (() => void) | undefined;
    try {
      unlisten = await events.onPushProgress((p) => {
        if (normalizedTags.has(normalizeTagRef(p.image))) {
          setStatus(`${p.image}: ${p.error ? p.error : p.progress || p.status}`);
        }
      });
    } catch {
      /* no event bridge (tests): the push still runs */
    }
    try {
      for (const tag of tags) {
        await api.pushImage(tag);
      }
      toast.success(t("builder.post.pushed"), tags.join(", "));
      setStatus(null);
    } catch (e) {
      toast.error(t("builder.post.pushFailed"), String(e));
      setStatus(String(e));
    } finally {
      unlisten?.();
      setBusy(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <Button size="sm" variant="outline" className="self-start rounded-none gap-1.5" disabled={busy || tags.length === 0} isLoading={busy} onClick={() => void push()}>
        <Send className="h-3.5 w-3.5" /> {t("builder.post.pushTags")}
      </Button>
      {status && <p className="truncate font-mono text-[11px] text-zinc-400" title={status}>{status}</p>}
    </div>
  );
};

/** Loads the image into a kind cluster. Clusters are read when the panel opens. */
const KindLoad: React.FC<{ image: string }> = ({ image }) => {
  const toast = useToast();
  const { t } = useTranslation();
  const [clusters, setClusters] = useState<KindCluster[] | null>(null);
  const [cluster, setCluster] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listKindClusters()
      .then((l) => {
        if (cancelled) return;
        setClusters(l);
        setCluster((c) => c || l[0]?.name || "");
      })
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
    };
  }, []);

  const load = async () => {
    if (!cluster) return;
    setBusy(true);
    setError(null);
    try {
      await api.loadImageToCluster(cluster, image);
      toast.success(t("builder.post.loadedKind"), `${image} → ${cluster}`);
    } catch (e) {
      setError(String(e));
      toast.error(t("builder.post.loadKindFailed"), String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-1.5 border border-zinc-800 p-2">
      {clusters === null && !error && <p className="text-[11px] text-zinc-500">{t("builder.post.readingKind")}</p>}
      {clusters !== null && clusters.length === 0 && <p className="text-[11px] text-amber-300">{t("builder.post.noKindCluster")}</p>}
      {clusters && clusters.length > 0 && (
        <div className="flex gap-2">
          <select aria-label={t("builder.post.kindAria")} className={cn(inputClass, "rounded-none")} value={cluster} onChange={(e) => setCluster(e.target.value)}>
            {clusters.map((c) => (
              <option key={c.name} value={c.name}>
                {c.name}
                {c.running ? "" : t("builder.post.stoppedSuffix")}
              </option>
            ))}
          </select>
          <Button size="sm" variant="primary" className="rounded-none" disabled={!cluster || busy} isLoading={busy} onClick={() => void load()}>
            {t("builder.post.loadButton")}
          </Button>
        </div>
      )}
      {error && <p className="text-[11px] text-rose-300">{error}</p>}
    </div>
  );
};

/** Sets a compose service's image to the given reference. Projects load on open; services after a file is picked. */
const ComposeAttach: React.FC<{ image: string }> = ({ image }) => {
  const toast = useToast();
  const { t } = useTranslation();
  const [projects, setProjects] = useState<ComposeProjectInfo[] | null>(null);
  const [file, setFile] = useState("");
  const [services, setServices] = useState<string[]>([]);
  const [service, setService] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listComposeProjects()
      .then((l) => !cancelled && setProjects(l.filter((x) => x.path)))
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    setServices([]);
    setService("");
    if (!file) return;
    let cancelled = false;
    api
      .composeValidate(file)
      .then((v) => {
        if (cancelled) return;
        setServices(v.model ? v.model.services.map((s) => s.name) : []);
        if (!v.ok && v.error) setError(v.error);
      })
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
    };
  }, [file]);

  const attach = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.builderComposeAttach(file, service, image);
      toast.success(t("builder.post.attached"), `${service} → ${image}`);
    } catch (e) {
      setError(String(e));
      toast.error(t("builder.post.attachFailed"), String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-1.5 border border-zinc-800 p-2">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_auto]">
        <div>
          <span className={sectionLabel}>{t("builder.post.composeFile")}</span>
          <select aria-label={t("builder.post.composeFile")} className={cn(inputClass, "rounded-none")} value={file} onChange={(e) => setFile(e.target.value)}>
            <option value="">{projects === null ? t("builder.post.readingProjects") : t("builder.post.chooseFile")}</option>
            {(projects ?? []).map((x) => (
              <option key={x.path} value={x.path}>
                {x.name} · {x.path}
              </option>
            ))}
          </select>
        </div>
        <div>
          <span className={sectionLabel}>{t("builder.post.service")}</span>
          <select aria-label={t("builder.post.composeServiceAria")} className={cn(inputClass, "rounded-none")} value={service} disabled={!file} onChange={(e) => setService(e.target.value)}>
            <option value="">{t("builder.post.chooseService")}</option>
            {services.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </div>
        <div className="flex items-end">
          <Button size="sm" variant="primary" className="rounded-none" disabled={!file || !service || busy} isLoading={busy} onClick={() => void attach()}>
            {t("builder.post.attachButton")}
          </Button>
        </div>
      </div>
      {error && <p className="text-[11px] text-rose-300">{error}</p>}
    </div>
  );
};

/**
 * Actions on a successful build that loaded an image: run it, push its tags, load it
 * into kind, attach it to a compose service, list its layers, or scan it.
 * Panels that need a list (kind, compose) read it only when opened.
 */
export const PostBuildActions: React.FC<{ run: BuildRun }> = ({ run }) => {
  const { t } = useTranslation();
  const [panel, setPanel] = useState<"kind" | "compose" | null>(null);
  const [layers, setLayers] = useState(false);
  const [scan, setScan] = useState(false);
  const image = run.tags[0] ?? run.image_id ?? "";
  if (!image) return null;

  const toggle = (p: "kind" | "compose") => setPanel((cur) => (cur === p ? null : p));

  return (
    <div className="space-y-2 border border-zinc-800 bg-zinc-900/40 p-3">
      <p className="text-[11px] uppercase tracking-wider text-zinc-500">{t("builder.post.title")}</p>
      <div className="flex flex-wrap items-start gap-2">
        <Button
          size="sm"
          variant="outline"
          className="rounded-none gap-1.5"
          onClick={() => window.dispatchEvent(new CustomEvent("hsx:run-image", { detail: image }))}
          title={t("builder.post.runTitle")}
        >
          <Play className="h-3.5 w-3.5" /> {t("builder.post.run")}
        </Button>
        {run.tags.length > 0 && <PushTags tags={run.tags} />}
        <Button size="sm" variant={panel === "kind" ? "primary" : "outline"} className="rounded-none gap-1.5" onClick={() => toggle("kind")} title={t("builder.post.loadKindTitle")}>
          <Server className="h-3.5 w-3.5" /> {t("builder.post.loadKind")}
        </Button>
        <Button size="sm" variant={panel === "compose" ? "primary" : "outline"} className="rounded-none gap-1.5" onClick={() => toggle("compose")} title={t("builder.post.attachComposeTitle")}>
          <FileCode2 className="h-3.5 w-3.5" /> {t("builder.post.attachCompose")}
        </Button>
        <Button size="sm" variant="outline" className="rounded-none gap-1.5" onClick={() => setLayers(true)} title={t("builder.post.layersTitle")}>
          <Layers className="h-3.5 w-3.5" /> {t("builder.post.layers")}
        </Button>
        <Button size="sm" variant="outline" className="rounded-none gap-1.5" onClick={() => setScan(true)} title={t("builder.post.scanTitle")}>
          <ShieldCheck className="h-3.5 w-3.5" /> {t("builder.post.scan")}
        </Button>
      </div>
      {panel === "kind" && <KindLoad image={image} />}
      {panel === "compose" && <ComposeAttach image={image} />}
      {layers && <LayersDialog image={image} onClose={() => setLayers(false)} />}
      {scan && <ImageScanDialog image={image} onClose={() => setScan(false)} />}
    </div>
  );
};
