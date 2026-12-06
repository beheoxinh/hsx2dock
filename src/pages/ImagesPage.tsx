import { useModal } from "../components/ui/ModalContext";
import { useToast } from "../components/ui/Toast";
import React, { useEffect, useRef, useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  Copy,
  Layers,
  Download,
  Loader2,
  Package,
  Trash2,
  Search,
  Star,
  Clock,
  HardDrive,
  X,
  CheckCircle,
  AlertCircle,
  Hammer,
  Upload,
  Hexagon,
  Tag,
  FileText,
} from "lucide-react";
import { Card } from "../components/ui/Card";
import { SkeletonList } from "../components/ui/Skeleton";
import { Button } from "../components/ui/Button";
import { ModalShell } from "../components/ui/ModalShell";
import { LoadToKindModal } from "../components/images/LoadToKindModal";
import { TagImageModal } from "../components/images/TagImageModal";
import { ImageHistoryModal } from "../components/images/ImageHistoryModal";
import { api, disposeListener, events } from "../lib/api";
import { formatBytes, formatRelativeTime, truncateId } from "../lib/utils";
import type {
  ImageItem,
  SearchResult,
  PullProgressPayload,
  PushProgressPayload,
  RegistryStatus,
} from "../types";
import type { DaemonState } from "../types";
import { EngineGate } from "../components/ui/EngineGate";
import { useProgressiveList } from "../hooks/useProgressiveList";
import { useListSort } from "../hooks/useListSort";
import { SortControl } from "../components/ui/SortControl";
import { sortItems } from "../lib/listSort";

/**
 * Mirrors the backend's default tag: an untagged reference means `:latest`, so
 * the progress events (which carry the normalised name) match the request.
 */
const withDefaultTag = (ref: string): string => {
  const image = ref.trim();
  if (!image || image.includes("@")) return image;
  const last = image.split("/").pop() ?? image;
  return last.includes(":") ? image : `${image}:latest`;
};

/** Engine refusals that mean "in use": a forced removal is the only way through. */
const IN_USE_ERROR = /in use|being used|must be forced|conflict|referenced/i;

/** Real, user-facing tag (excludes `<none>:<none>`, `repo:<none>`, and `sha256:...`). */
const isUsableTag = (t: string): boolean =>
  Boolean(t) && !t.startsWith("sha256:") && !t.startsWith("<none>") && !t.endsWith(":<none>");

/** True when the leading path segment before `/` is a registry host (`a.b`, `host:port`, `localhost`). */
const hasRegistryHost = (ref: string): boolean => {
  const slash = ref.indexOf("/");
  if (slash <= 0) return false;
  const first = ref.slice(0, slash);
  return first.includes(".") || first.includes(":") || first === "localhost";
};

interface ImagesPageProps {
  refreshKey?: number;
  /** Engine state — the page renders an EngineGate panel unless Running. */
  daemonState?: DaemonState;
  /** Opens the Builder tab with its "New build project" dialog. */
  onOpenBuilder?: () => void;
}


const IMAGE_SORT_KEYS = ["name", "size", "created"] as const;
type ImageSortKey = (typeof IMAGE_SORT_KEYS)[number];
const IMAGE_SORT_OPTIONS: { key: ImageSortKey; label: string }[] = [
  { key: "name", label: "name" },
  { key: "size", label: "size" },
  { key: "created", label: "created" },
];
/** First real tag; untagged (`<none>`) images sort last by name. */
const imageName = (img: ImageItem) => (img.tags ?? []).find(isUsableTag) ?? "";
const IMAGE_SORT_GETTERS = {
  name: imageName,
  size: (img: ImageItem) => img.size,
  created: (img: ImageItem) => img.created,
};

export const ImagesPage: React.FC<ImagesPageProps> = ({
  refreshKey,
  daemonState = "Running",
  onOpenBuilder,
}) => {
  const modal = useModal();
  const toast = useToast();
  const [images, setImages] = useState<ImageItem[]>([]);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isLocalEndpoint, setIsLocalEndpoint] = useState(false);
  const [pullModalOpen, setPullModalOpen] = useState(false);
  const [imageToPull, setImageToPull] = useState("");
  const [pullStatus, setPullStatus] = useState<PullProgressPayload | null>(null);
  // Pulls in flight, keyed by normalised reference. Each pull clears its own
  // entry in `finally`, so a failed request cannot leave the form locked.
  const [pullingRefs, setPullingRefs] = useState<ReadonlySet<string>>(() => new Set());
  const isPulling = pullingRefs.size > 0;
  // The reference the pull modal shows; progress for any other image is ignored.
  const pullTargetRef = useRef<string | null>(null);
  const [hubResults, setHubResults] = useState<SearchResult[]>([]);
  const [searchingHub, setSearchingHub] = useState(false);
  const [registries, setRegistries] = useState<RegistryStatus[]>([]);
  const [pushModalOpen, setPushModalOpen] = useState(false);
  const [pushTarget, setPushTarget] = useState("");
  const [loadTarget, setLoadTarget] = useState<string | null>(null);
  const [tagTarget, setTagTarget] = useState<ImageItem | null>(null);
  const [historyTarget, setHistoryTarget] = useState<string | null>(null);
  const [isPushing, setIsPushing] = useState(false);
  const [pushStatus, setPushStatus] = useState<PushProgressPayload | null>(null);
  // Image being pushed to the local registry, and the ref of the last successful push.
  const [localPushing, setLocalPushing] = useState<string | null>(null);
  const [localPushed, setLocalPushed] = useState<string | null>(null);
  const pushTargetRef = useRef<string | null>(null);
  const [autoPrune, setAutoPrune] = useState(false);
  const [sort, setSort] = useListSort("images", IMAGE_SORT_KEYS, { key: "name", dir: "asc" });
  const [pruningAuto, setPruningAuto] = useState(false);
  const pendingPull = useRef<PullProgressPayload | null>(null);
  const pendingPush = useRef<PushProgressPayload | null>(null);
  const progressFrame = useRef(0);

  const loadImages = async (checkAutoPrune: boolean = true) => {
    try {
      setLoading(true);
      setLoadError(null);
      const list = await api.listImages();
      setImages(list);

      if (checkAutoPrune) {
        try {
          const cfg = await api.getAppConfig();
          const enabled = !!cfg.auto_prune_dangling_images;
          setAutoPrune(enabled);

          const hasDangling = list.some(
            (img) => !img.tags || img.tags.length === 0 || img.tags.every((t) => !isUsableTag(t))
          );

          if (enabled && hasDangling) {
            setPruningAuto(true);
            const [count, space] = await api.pruneImages(true);
            if (count > 0) {
              toast.success("Auto-pruned Dangling Images", `Cleaned ${count} images (${formatBytes(space)})`);
              const updated = await api.listImages();
              setImages(updated);
            }
          }
        } catch {
          // ignore background auto-prune check error
        } finally {
          setPruningAuto(false);
        }
      }
    } catch (e) {
      const msg = String(e);
      setLoadError(msg);
      toast.error("Failed to load images", msg);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const refreshEndpoint = () => {
      api
        .getActiveEndpoint()
        .then((ep) => setIsLocalEndpoint(!ep || ep.kind === "local"))
        .catch(() => setIsLocalEndpoint(false));
    };
    refreshEndpoint();
    loadImages();
    api.listRegistries().then(setRegistries).catch(() => {});

    const unlistenEndpoint = disposeListener(
      events.onEndpointChanged(() => {
        refreshEndpoint();
        loadImages(false);
      })
    );

    // A layer download emits progress many times a second; only the latest
    // payload per frame is rendered. Terminal payloads apply at once.
    const flush = () => {
      progressFrame.current = 0;
      const pull = pendingPull.current;
      const push = pendingPush.current;
      pendingPull.current = null;
      pendingPush.current = null;
      if (pull) setPullStatus(pull);
      if (push) setPushStatus(push);
    };
    const schedule = () => {
      if (!progressFrame.current) progressFrame.current = requestAnimationFrame(flush);
    };

    const unlistenPull = disposeListener(
      events.onPullProgress((payload) => {
        if (payload.image !== pullTargetRef.current) return;
        if (payload.done) {
          pendingPull.current = null;
          setPullStatus(payload);
          loadImages();
          return;
        }
        pendingPull.current = payload;
        schedule();
      })
    );

    const unlistenPush = disposeListener(
      events.onPushProgress((payload) => {
        if (payload.image !== pushTargetRef.current) return;
        if (payload.done) {
          pendingPush.current = null;
          setPushStatus(payload);
          return;
        }
        pendingPush.current = payload;
        schedule();
      })
    );

    return () => {
      unlistenEndpoint();
      unlistenPull();
      unlistenPush();
      if (progressFrame.current) cancelAnimationFrame(progressFrame.current);
      progressFrame.current = 0;
    };
  }, [refreshKey]);

  const handlePull = async (imgName?: string) => {
    const target = withDefaultTag(imgName || imageToPull);
    if (!target) return;

    pullTargetRef.current = target;
    setPullingRefs((prev) => new Set(prev).add(target));
    setPullStatus({
      image: target,
      status: "Initiating pull request...",
      progress: null,
      current: null,
      total: null,
      done: false,
      error: null,
    });
    try {
      await api.pullImage(target);
    } catch (err) {
      if (pullTargetRef.current === target) {
        setPullStatus({
          image: target,
          status: "Failed",
          progress: null,
          current: null,
          total: null,
          done: true,
          error: String(err),
        });
      }
    } finally {
      setPullingRefs((prev) => {
        const next = new Set(prev);
        next.delete(target);
        return next;
      });
    }
  };

  /** Picks the first usable tag, or falls back to the raw image id for inspect/history. */
  const primaryTag = (img: ImageItem): string =>
    (img.tags ?? []).find(isUsableTag) ?? img.id;

  /**
   * Builds a sensible push target: an existing fully-qualified tag wins;
   * otherwise the default/first saved registry + username + local repo name.
   */
  const suggestPushRefWith = (img: ImageItem, regs: RegistryStatus[]): string => {
    const usable = (img.tags ?? []).filter(isUsableTag);
    const qualified = usable.find((t) => hasRegistryHost(t));
    if (qualified) return qualified;

    const base = usable[0];
    let repo = base ?? img.id.replace(/^sha256:/, "").slice(0, 12);
    let tag = "latest";
    if (base) {
      const lastColon = base.lastIndexOf(":");
      const lastSlash = base.lastIndexOf("/");
      if (lastColon > lastSlash && lastColon !== -1) {
        repo = base.slice(0, lastColon);
        tag = base.slice(lastColon + 1);
      }
    }
    // Strip any docker.io/library prefix from the local name.
    const shortRepo = repo.replace(/^docker\.io\/(library\/)?/, "");

    const reg = regs.find((r) => r.is_default) ?? regs[0];
    if (!reg) return `docker.io/library/${shortRepo}:${tag}`;
    if (reg.host === "docker.io") {
      if (shortRepo.includes("/")) return `docker.io/${shortRepo}:${tag}`;
      return reg.username
        ? `docker.io/${reg.username}/${shortRepo}:${tag}`
        : `docker.io/${shortRepo}:${tag}`;
    }
    return `${reg.host}/${reg.username}/${shortRepo}:${tag}`;
  };

  const suggestPushRef = (img: ImageItem): string =>
    suggestPushRefWith(img, registries);

  const openPush = (img: ImageItem) => {
    setPushStatus(null);
    // Refresh logins first so the suggested ref uses the latest registry.
    api
      .listRegistries()
      .then((regs) => {
        setRegistries(regs);
        setPushTarget(suggestPushRefWith(img, regs));
      })
      .catch(() => setPushTarget(suggestPushRef(img)));
    setPushModalOpen(true);
  };

  const handlePush = async () => {
    const target = withDefaultTag(pushTarget);
    if (!target || isPushing) return;
    pushTargetRef.current = target;
    setIsPushing(true);
    try {
      setPushStatus({
        image: target,
        status: "Starting push…",
        progress: null,
        current: null,
        total: null,
        done: false,
        error: null,
      });
      await api.pushImage(target);
    } catch (err) {
      if (pushTargetRef.current === target) {
        setPushStatus({
          image: target,
          status: "Failed",
          progress: null,
          current: null,
          total: null,
          done: true,
          error: String(err),
        });
      }
    } finally {
      setIsPushing(false);
    }
  };

  /** A tag that can be pushed or loaded as-is (dangling images have none). */
  const namedTag = (img: ImageItem): string | undefined =>
    (img.tags ?? []).find(isUsableTag);

  /** Tags the image into localhost:5001 and pushes it there; the ref is shown above the list. */
  const handlePushLocal = async (img: ImageItem) => {
    if (!isLocalEndpoint) return;
    const source = namedTag(img);
    if (!source || localPushing) return;
    setLocalPushing(source);
    try {
      const ref = await api.pushToLocalRegistry(source);
      setLocalPushed(ref);
      toast.success("Pushed to local registry", ref);
      await loadImages(false);
    } catch (err) {
      toast.error("Push to local registry failed", String(err));
    } finally {
      setLocalPushing(null);
    }
  };

  const copyLocalRef = async (ref: string) => {
    try {
      await navigator.clipboard.writeText(ref);
      toast.success("Reference copied", ref);
    } catch (e) {
      toast.error("Copy failed", String(e));
    }
  };

  const handleSearchHub = async () => {
    if (!imageToPull.trim()) return;
    try {
      setSearchingHub(true);
      const results = await api.searchHub(imageToPull.trim());
      setHubResults(results);
    } catch (e) {
      toast.error("Docker Hub search failed", String(e));
    } finally {
      setSearchingHub(false);
    }
  };

  const handleUntag = async (tag: string) => {
    const confirmed = await modal.showConfirm(
      `Remove tag '${tag}' from this image?\n\nThe image itself and its other tags will remain intact.`,
      "Remove Tag",
      "warning"
    );
    if (!confirmed) return;
    try {
      await api.removeImage(tag, false);
      toast.success("Tag removed", tag);
      await loadImages(false);
    } catch (e) {
      toast.error("Untag Error", String(e));
    }
  };

  const handleRemove = async (id: string) => {
    const confirmed = await modal.showConfirm("Are you sure you want to remove this image?", "Remove Image", "danger");
    if (!confirmed) return;
    try {
      // Never force on the first attempt: the engine refuses an image that a
      // container uses, and that refusal is what offers the forced path.
      await api.removeImage(id, false);
    } catch (e) {
      const message = String(e);
      if (!IN_USE_ERROR.test(message)) {
        toast.error("Remove Error", message);
        return;
      }
      const forced = await modal.showConfirm(
        `${message}\n\nForce removal can break containers that depend on this image. Remove it anyway?`,
        "Force Remove Image",
        "danger"
      );
      if (!forced) return;
      try {
        await api.removeImage(id, true);
      } catch (forceErr) {
        toast.error("Remove Error", String(forceErr));
        return;
      }
    }
    await loadImages();
  };

  const handleToggleAutoPrune = async () => {
    const next = !autoPrune;
    setAutoPrune(next);
    try {
      await api.patchAppConfig({ auto_prune_dangling_images: next });
      toast.success(
        next ? "Auto-prune Dangling Enabled" : "Auto-prune Dangling Disabled",
        next ? "Dangling/untagged images will be cleaned automatically" : "Automatic cleaning turned off"
      );
      if (next) {
        await loadImages(true);
      }
    } catch (e) {
      setAutoPrune(!next);
      toast.error("Failed to update Auto-prune setting", String(e));
    }
  };

  const handlePrune = async () => {
    const choice = await modal.showChoice(
      "Choose which images to prune from the engine.\nKind cluster node images are always protected.",
      [
        {
          value: "all_unused",
          label: "Prune All Unused Images",
          hint: "Remove all standalone images not used by any container (frees maximum disk space)",
          variant: "danger",
        },
        {
          value: "dangling_only",
          label: "Prune Dangling Only (<none>)",
          hint: "Remove only untagged build layers",
          variant: "secondary",
        },
      ],
      "Prune Images",
      "warning"
    );

    if (!choice) return;

    try {
      const danglingOnly = choice === "dangling_only";
      const [count, space] = await api.pruneImages(danglingOnly);
      if (count === 0) {
        toast.info("Prune Images", "No matching unused images found to remove.");
      } else {
        toast.success(
          danglingOnly ? "Dangling Images Pruned" : "Unused Images Pruned",
          `Removed ${count} image${count === 1 ? "" : "s"}, reclaimed ${formatBytes(space)}`
        );
      }
      await loadImages(false);
    } catch (e) {
      toast.error("Prune Error", String(e));
    }
  };

  const filteredImages = sortItems(
    images.filter((img) => {
      const tagsStr = img.tags.join(" ").toLowerCase();
      const q = search.toLowerCase();
      return tagsStr.includes(q) || img.id.toLowerCase().includes(q);
    }),
    IMAGE_SORT_GETTERS,
    sort,
    imageName
  );

  // Engine off → designed feature panel instead of fetch errors.
  const progressive = useProgressiveList(filteredImages, `${search}|${sort.key}|${sort.dir}`);

  if (daemonState !== "Running") {
    return (
      <EngineGate state={daemonState} resource="images">
        {null}
      </EngineGate>
    );
  }

  return (
    <div className="p-8 space-y-6 max-w-7xl mx-auto h-full flex flex-col">
      {/* Header & Actions */}
      <div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold tracking-tight text-white">Images</h2>
          <p className="text-sm text-zinc-400 mt-1">
            Browse local docker layers, pull from registry, and inspect tags
          </p>
        </div>

        <div className="flex items-center gap-3">
          <div className="relative w-64">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400" />
            <input
              type="text"
              placeholder="Search images or tags..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full h-9 pl-9 pr-4 rounded-none bg-zinc-900 border border-zinc-800 text-sm text-white placeholder-zinc-400 focus:outline-none focus:border-blue-500"
            />
          </div>

          <SortControl value={sort} options={IMAGE_SORT_OPTIONS} onChange={setSort} label="Sort images" />

          {/* Auto-prune Dangling Toggle */}
          <button
            type="button"
            onClick={handleToggleAutoPrune}
            title={
              autoPrune
                ? "Auto-clear dangling images is ON (automatically removes untagged images)"
                : "Auto-clear dangling images is OFF (click to enable)"
            }
            className={`flex items-center gap-2 h-9 px-3 rounded-none border text-xs font-medium transition-all ${
              autoPrune
                ? "bg-amber-500/10 border-amber-500/30 text-amber-300 hover:bg-amber-500/20 shadow-sm shadow-amber-500/10"
                : "bg-zinc-900/90 border-zinc-800 text-zinc-400 hover:text-zinc-200 hover:border-zinc-700"
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full transition-colors ${
                autoPrune
                  ? pruningAuto
                    ? "bg-amber-400 animate-ping"
                    : "bg-amber-400"
                  : "bg-zinc-600"
              }`}
            />
            <span className="whitespace-nowrap font-medium">Auto-clean Dangling</span>
            <div
              className={`relative inline-flex h-4 w-7 shrink-0 cursor-pointer rounded-none border-2 border-transparent transition-colors duration-200 ease-in-out ${
                autoPrune ? "bg-amber-500" : "bg-zinc-700"
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-3 w-3 transform rounded-none bg-white shadow-lg ring-0 transition duration-200 ease-in-out ${
                  autoPrune ? "translate-x-3" : "translate-x-0"
                }`}
              />
            </div>
          </button>

          <Button variant="outline" size="sm" onClick={handlePrune} className="gap-2">
            <Trash2 className="w-4 h-4 text-rose-400" />
            <span>Prune</span>
          </Button>

          <Button
            variant="secondary"
            size="sm"
            onClick={() => onOpenBuilder?.()}
            title="Open Builder to create a build project"
          >
            <Hammer className="w-4 h-4" />
            <span>Build</span>
          </Button>

          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              // Re-read logins so a registry added in Settings shows up here.
              api.listRegistries().then(setRegistries).catch(() => {});
              setPullModalOpen(true);
              setPullStatus(null);
              setHubResults([]);
            }}
            className="gap-2"
          >
            <Download className="w-4 h-4" />
            <span>Pull Image</span>
          </Button>
        </div>
      </div>

      {localPushed && (
        <div className="flex flex-wrap items-center justify-between gap-3 border border-emerald-500/30 bg-emerald-500/10 px-4 py-2.5 rounded-none">
          <div className="min-w-0">
            <p className="text-[11px] uppercase tracking-wider text-emerald-400">Pushed to local registry</p>
            <p className="truncate font-mono text-xs text-zinc-200">{localPushed}</p>
          </div>
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              className="gap-1.5 rounded-none"
              onClick={() => copyLocalRef(localPushed)}
            >
              <Copy className="w-3.5 h-3.5" />
              Copy
            </Button>
            <Button
              variant="ghost"
              size="icon"
              title="Dismiss"
              aria-label="Dismiss"
              onClick={() => setLocalPushed(null)}
              className="h-8 w-8 rounded-none"
            >
              <X className="w-4 h-4" />
            </Button>
          </div>
        </div>
      )}

      {/* Images List */}
      <div className="flex-1 overflow-y-auto space-y-3 pb-8">
        {loading && images.length === 0 && <SkeletonList rows={5} actions={4} />}
        {loadError && (
          <div className="p-4 border border-rose-500/30 bg-rose-500/10 rounded-none flex items-center justify-between gap-3 text-xs text-rose-300">
            <span className="truncate">Could not load images: {loadError}</span>
            <Button variant="outline" size="sm" onClick={() => loadImages(false)} className="shrink-0">
              Retry
            </Button>
          </div>
        )}
        <AnimatePresence>
          {progressive.visible.map((img) => {
            const usableTags = (img.tags ?? []).filter(isUsableTag);
            const firstTag = usableTags[0];
            return (
            <motion.div
              key={img.id}
              layout={progressive.animate}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98 }}
            >
              <Card className="rounded-none flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 hover:border-zinc-700/80 transition-all">
                <div className="flex items-start gap-4">
                  <div className="w-10 h-10 rounded-none bg-purple-500/10 border border-purple-500/20 flex items-center justify-center text-purple-400 shrink-0">
                    <Layers className="w-5 h-5" />
                  </div>

                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      {usableTags.length > 0 ? (
                        usableTags.map((tag) => (
                          <span
                            key={tag}
                            className="inline-flex items-center gap-1 font-semibold text-white tracking-tight"
                          >
                            <span className="hover:text-blue-400 transition-colors">{tag}</span>
                            {usableTags.length > 1 && (
                              <button
                                type="button"
                                onClick={() => handleUntag(tag)}
                                title={`Untag ${tag}`}
                                aria-label={`Untag ${tag}`}
                                className="p-0.5 text-zinc-500 hover:text-rose-400 hover:bg-rose-500/10 rounded-none transition-colors"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            )}
                          </span>
                        ))
                      ) : (
                        <span className="text-zinc-500 italic text-sm">&lt;none&gt;:&lt;none&gt;</span>
                      )}
                    </div>
                    <div className="flex items-center gap-3 text-xs text-zinc-400 mt-1.5 font-mono">
                      <span>{truncateId(img.id)}</span>
                      <span>•</span>
                      <span className="flex items-center gap-1 font-sans">
                        <HardDrive className="w-3 h-3 text-zinc-500" />
                        {formatBytes(img.size)}
                      </span>
                      <span>•</span>
                      <span className="flex items-center gap-1 font-sans">
                        <Clock className="w-3 h-3 text-zinc-500" />
                        {formatRelativeTime(img.created)}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2 self-end sm:self-center">
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={!isLocalEndpoint || !firstTag}
                    onClick={() => firstTag && setLoadTarget(firstTag)}
                    title={
                      !isLocalEndpoint
                        ? "Kind clusters are unavailable while a remote endpoint is active"
                        : !firstTag
                        ? "Tag this image before loading it into a kind cluster"
                        : "Load to kind cluster"
                    }
                    className="text-zinc-400 hover:text-blue-400 hover:bg-blue-500/10"
                  >
                    <Hexagon className="w-4 h-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => setTagTarget(img)}
                    title="Add tag"
                    className="text-zinc-400 hover:text-amber-400 hover:bg-amber-500/10"
                  >
                    <Tag className="w-4 h-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => setHistoryTarget(primaryTag(img))}
                    title="Layer history"
                    className="text-zinc-400 hover:text-purple-400 hover:bg-purple-500/10"
                  >
                    <FileText className="w-4 h-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => handlePushLocal(img)}
                    disabled={!isLocalEndpoint || !firstTag || localPushing !== null}
                    title={
                      !isLocalEndpoint
                        ? "Local registry (localhost:5001) is unavailable while a remote endpoint is active"
                        : firstTag
                        ? "Push to the local registry (localhost:5001)"
                        : "Tag the image before pushing it to the local registry"
                    }
                    className="text-zinc-400 hover:text-emerald-400 hover:bg-emerald-500/10"
                  >
                    {localPushing !== null && localPushing === firstTag ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Package className="w-4 h-4" />
                    )}
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => openPush(img)}
                    title="Push to a registry"
                    className="text-zinc-400 hover:text-amber-400 hover:bg-amber-500/10"
                  >
                    <Upload className="w-4 h-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => handleRemove(img.id)}
                    title="Remove Image"
                    className="text-zinc-400 hover:text-rose-400 hover:bg-rose-500/10"
                  >
                    <Trash2 className="w-4 h-4" />
                  </Button>
                </div>
              </Card>
            </motion.div>
            );
          })}
        </AnimatePresence>
        {progressive.hasMore && <div ref={progressive.sentinelRef} className="h-8" aria-hidden="true" />}

        {!loading && !loadError && filteredImages.length === 0 && (
          <div className="py-16 text-center text-zinc-400">
            <Layers className="w-10 h-10 mx-auto text-zinc-400 mb-3" />
            <p className="font-medium text-white">No images found</p>
            <p className="text-xs text-zinc-400 mt-1">
              Pull an image from Docker Hub or a registry to get started
            </p>
          </div>
        )}
      </div>

      {/* Pull Image Modal */}
      <ModalShell
        open={pullModalOpen}
        onClose={() => setPullModalOpen(false)}
        busy={isPulling}
        ariaLabel="Pull Docker Image"
        className="w-full max-w-xl bg-zinc-950 border border-zinc-800 rounded-none shadow-2xl p-6 space-y-5"
      >
        <div className="flex items-center justify-between">
          <h3 className="font-semibold text-lg text-white">Pull Docker Image</h3>
          <Button
            variant="ghost"
            size="icon"
            disabled={isPulling}
            onClick={() => setPullModalOpen(false)}
            title="Close"
          >
            <X className="w-5 h-5" />
          </Button>
        </div>

        {/* Input + Search */}
        <div className="space-y-3">
          {registries.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-zinc-600">From registry:</span>
              {registries.map((reg) => (
                <button
                  key={reg.id}
                  type="button"
                  disabled={isPulling}
                  title={`Pull from ${reg.name} (login: ${reg.username})`}
                  onClick={() => {
                    const current = imageToPull.trim();
                    if (!current) {
                      setImageToPull(`${reg.host}/`);
                      return;
                    }
                    const rest = hasRegistryHost(current)
                      ? current.slice(current.indexOf("/") + 1)
                      : current;
                    setImageToPull(rest ? `${reg.host}/${rest}` : `${reg.host}/`);
                  }}
                  className="rounded-none border border-zinc-800 bg-zinc-900/50 px-2 py-0.5 text-[11px] text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 transition-colors disabled:opacity-50"
                >
                  {reg.host}
                </button>
              ))}
            </div>
          )}
          <div className="flex gap-2">
            <input
              type="text"
              placeholder="Image tag (e.g. alpine:latest, postgres:17)"
              value={imageToPull}
              onChange={(e) => setImageToPull(e.target.value)}
              disabled={isPulling}
              className="flex-1 h-10 px-3.5 rounded-none bg-zinc-900 border border-zinc-800 text-sm text-white focus:outline-none focus:border-blue-500"
            />
            <Button
              variant="secondary"
              onClick={handleSearchHub}
              isLoading={searchingHub}
              disabled={isPulling || !imageToPull.trim()}
            >
              Search Hub
            </Button>
            <Button
              variant="primary"
              onClick={() => handlePull()}
              isLoading={isPulling}
              disabled={!imageToPull.trim()}
            >
              Pull
            </Button>
          </div>

          {/* Presets */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-zinc-400">Quick presets:</span>
            {["alpine:latest", "ubuntu:24.04", "redis:alpine", "postgres:17"].map(
              (preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setImageToPull(preset)}
                  className="px-2.5 py-1 text-xs rounded-none bg-zinc-900 border border-zinc-800 hover:border-zinc-700 text-zinc-300 hover:text-white transition-colors cursor-pointer"
                >
                  {preset}
                </button>
              )
            )}
          </div>
        </div>

        {/* Pull Progress Display */}
        {pullStatus && (
          <div className="bg-zinc-900/90 border border-zinc-800/80 rounded-none p-4 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-white">{pullStatus.status}</span>
              {pullStatus.done ? (
                pullStatus.error ? (
                  <span className="text-rose-400 flex items-center gap-1 font-semibold">
                    <AlertCircle className="w-3.5 h-3.5" /> Failed
                  </span>
                ) : (
                  <span className="text-emerald-400 flex items-center gap-1 font-semibold">
                    <CheckCircle className="w-3.5 h-3.5" /> Finished
                  </span>
                )
              ) : (
                <span className="text-blue-400 animate-pulse">Pulling...</span>
              )}
            </div>

            {pullStatus.current !== null && pullStatus.total !== null && pullStatus.total > 0 ? (
              <div className="w-full bg-zinc-800 rounded-none h-2 overflow-hidden">
                <div
                  className="bg-blue-500 h-2 rounded-none transition-all duration-200"
                  style={{
                    width: `${Math.min(
                      100,
                      Math.max(0, (pullStatus.current / pullStatus.total) * 100)
                    )}%`,
                  }}
                />
              </div>
            ) : null}

            {pullStatus.error && (
              <p className="text-xs text-rose-400 mt-1">{pullStatus.error}</p>
            )}
          </div>
        )}

        {/* Docker Hub Search Results */}
        {hubResults.length > 0 && (
          <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
            <span className="text-xs font-semibold text-zinc-400 uppercase tracking-wider">
              Docker Hub Matches
            </span>
            <div className="divide-y divide-zinc-800/60 border border-zinc-800 rounded-none overflow-hidden">
              {hubResults.map((res) => (
                <div
                  key={res.name}
                  className="p-3 flex items-center justify-between hover:bg-zinc-900 transition-colors cursor-pointer"
                  onClick={() => {
                    setImageToPull(res.name);
                    handlePull(res.name);
                  }}
                >
                  <div>
                    <div className="font-semibold text-sm text-white">{res.name}</div>
                    <div className="text-xs text-zinc-400 line-clamp-1">
                      {res.description}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 text-xs text-amber-400 font-medium">
                    <Star className="w-3.5 h-3.5 fill-current" />
                    <span>{res.star_count}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </ModalShell>

      {/* Push Image Modal */}
      <ModalShell
        open={pushModalOpen}
        onClose={() => setPushModalOpen(false)}
        busy={isPushing}
        ariaLabel="Push Image"
        className="w-full max-w-xl bg-zinc-950 border border-zinc-800 rounded-none shadow-2xl p-6 space-y-5"
      >
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-bold text-white flex items-center gap-2">
            <Upload className="w-5 h-5 text-amber-400" />
            Push Image
          </h3>
          <Button
            variant="ghost"
            size="icon"
            disabled={isPushing}
            onClick={() => setPushModalOpen(false)}
            title="Close"
          >
            <X className="w-5 h-5" />
          </Button>
        </div>

        <div className="space-y-3">
          {registries.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-zinc-600">Push to:</span>
              {registries.map((reg) => (
                <button
                  key={reg.id}
                  type="button"
                  disabled={isPushing}
                  title={`${reg.name} (login: ${reg.username})`}
                  onClick={() => {
                    const current = pushTarget.trim();
                    if (!current) {
                      setPushTarget(
                        reg.username ? `${reg.host}/${reg.username}/` : `${reg.host}/`
                      );
                      return;
                    }
                    let rest = hasRegistryHost(current)
                      ? current.slice(current.indexOf("/") + 1)
                      : current;
                    const slash = rest.indexOf("/");
                    if (slash > 0) {
                      const ns = rest.slice(0, slash);
                      if (ns === "library" || registries.some((r) => r.username === ns)) {
                        rest = rest.slice(slash + 1);
                      }
                    }
                    if (!rest) {
                      setPushTarget(
                        reg.username ? `${reg.host}/${reg.username}/` : `${reg.host}/`
                      );
                      return;
                    }
                    setPushTarget(
                      reg.username
                        ? `${reg.host}/${reg.username}/${rest}`
                        : `${reg.host}/${rest}`
                    );
                  }}
                  className="rounded-none border border-zinc-800 bg-zinc-900/50 px-2 py-0.5 text-[11px] text-zinc-400 hover:border-zinc-700 hover:text-zinc-200 transition-colors disabled:opacity-50"
                >
                  {reg.host}
                </button>
              ))}
            </div>
          )}
          {registries.length === 0 && (
            <p className="text-[11px] text-amber-400/90">
              No registry logins saved — add one in Settings → Registries,
              or the push will be refused by the registry.
            </p>
          )}
          <div className="flex gap-2">
            <input
              type="text"
              placeholder="ghcr.io/your-user/image:tag"
              value={pushTarget}
              onChange={(e) => setPushTarget(e.target.value)}
              disabled={isPushing}
              className="flex-1 h-10 px-3.5 rounded-none bg-zinc-900 border border-zinc-800 text-sm text-white font-mono focus:outline-none focus:border-amber-500"
            />
            <Button
              variant="primary"
              onClick={handlePush}
              isLoading={isPushing}
              disabled={!pushTarget.trim() || isPushing}
            >
              Push
            </Button>
          </div>
        </div>

        {/* Progress */}
        {pushStatus && (
          <div className="space-y-2 rounded-none border border-zinc-800 bg-zinc-900/40 p-3">
            <div className="flex items-center justify-between text-xs">
              <span className="font-mono text-zinc-400 truncate">
                {pushStatus.image}
              </span>
              {pushStatus.done ? (
                pushStatus.error ? (
                  <span className="text-rose-400 flex items-center gap-1 font-semibold shrink-0">
                    <AlertCircle className="w-3.5 h-3.5" /> Failed
                  </span>
                ) : (
                  <span className="text-emerald-400 flex items-center gap-1 font-semibold shrink-0">
                    <CheckCircle className="w-3.5 h-3.5" /> Pushed
                  </span>
                )
              ) : (
                <span className="text-amber-400 animate-pulse shrink-0">
                  Pushing…
                </span>
              )}
            </div>
            {pushStatus.current !== null && pushStatus.total !== null && pushStatus.total > 0 ? (
              <div className="w-full bg-zinc-800 rounded-none h-1.5 overflow-hidden">
                <div
                  className="bg-amber-500 h-1.5 rounded-none transition-all"
                  style={{
                    width: `${Math.min(
                      100,
                      Math.max(0, (pushStatus.current / pushStatus.total) * 100)
                    )}%`,
                  }}
                />
              </div>
            ) : (
              <div className="text-[11px] text-zinc-500 font-mono">
                {pushStatus.status}
              </div>
            )}
            {pushStatus.error && (
              <p className="text-xs text-rose-400">{pushStatus.error}</p>
            )}
          </div>
        )}
      </ModalShell>

      <LoadToKindModal image={loadTarget} onClose={() => setLoadTarget(null)} />

      <TagImageModal
        image={tagTarget}
        onClose={() => setTagTarget(null)}
        onSuccess={() => loadImages()}
      />

      <ImageHistoryModal image={historyTarget} onClose={() => setHistoryTarget(null)} />
    </div>
  );
};
