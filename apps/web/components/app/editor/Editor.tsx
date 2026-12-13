"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import toast from "react-hot-toast";
import { Canvas, FabricImage, FabricObject, Textbox, util, type Point, type Rect } from "fabric";
import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignLeft,
  AlignCenter,
  AlignRight,
  AlignStartHorizontal,
  AlignStartVertical,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bold,
  BringToFront,
  Copy,
  Download,
  Eye,
  EyeOff,
  FlipHorizontal,
  Heading1,
  Image as ImageIcon,
  ImageOff,
  Images,
  Italic,
  List,
  Lock,
  MoreHorizontal,
  Move,
  Redo2,
  SendToBack,
  Smartphone,
  Strikethrough,
  Trash2,
  Type,
  Underline,
  Undo2,
  Unlock,
  Wallpaper,
  LayoutTemplate,
  Scaling,
  Sparkles,
  ShieldCheck,
  Eraser,
  Film,
  Captions as CaptionsIcon,
} from "lucide-react";
import { useApiClient, type BrandKit, type CaptionProvider, type Creative, type DesignClip, type DesignDoc, type DesignImage, type VideoRender } from "@/lib/api";
import { useClientScope } from "@/components/app/shell/ClientContext";
import { useApi } from "@/hooks/useApi";
import { cn } from "@/lib/cn";
import { Button, Dialog, IconButton, Menu, MenuItem, Skeleton, useConfirm } from "@/components/app/ui";
import { useAccess } from "@/components/app/team/access";
import { DEFAULT_FONT, FONTS, addFontStylesheet, loadFont, nearestWeight } from "./fonts";
import { EXTRA_PROPS, alignTo, dataUrlToBlob, fitScale, fontsIn, hydrate, isLocked, layerName, serialize, setLocked, snap, type Align, type Guides } from "./canvas";
import { FRAME_SHAPES, SHAPES, ShapeIcon, makeShape, type ShapeKind } from "./shapes";
import { FrameImage, isFrame, loadVideo, makeFrame } from "./frames";
import { BrandColors, ColorPicker } from "./ColorPicker";
import { BrandPanel } from "./BrandPanel";
import { TemplateGallery } from "./TemplateGallery";
import { aspectOf, fontsFor, paletteFor, type Template } from "./templates";
import { loadTemplateFonts, renderTemplate } from "./templateRender";
import { resizeDesign } from "./resize";
import { ResizeDialog, type AdSize } from "./ResizeDialog";
import { collectCopyFields } from "./copyFields";
import { WriteCopyDialog } from "./WriteCopyDialog";
import { checkDesign, type Finding } from "./designCheck";
import { CheckDialog } from "./CheckDialog";
import { DEFAULT_DURATION, MAX_DURATION, captionAt, clampDuration, cleanAnim, cleanCaptionIn, cleanCaptions, type Anim, type Caption, type CaptionIn, type DocMotion } from "./motion";
import { SCRIPT_FONTS, captionLook, captionRange, captionsAfterEdit, findCaptions, isCaptions, lookOf, makeCaptions, placeCaptions, scriptFont, showCaptionAt, storeCaptions, type CaptionLook, type CaptionsObj } from "./captions";
import { CaptionFields, CaptionsDialog } from "./CaptionsPanel";
import { MotionPreview, autoAnimate } from "./motionPreview";
import { applyEditMoment, clearEditMoment, defaultEditMoment, isOffscreen, onScreenAt, settleTime } from "./editMoment";
import { AnimationFields, ClipFields, Timeline, VideoDialog, type ClipFrame, type TimelineHandle } from "./VideoPanel";
import { applyTemplateMotion } from "./templateMotion";
import { TEMPLATES } from "./templates";

/**
 * Creative editor (plan C19a): finish ads in the three Meta sizes. Images,
 * text, shapes and a background on a Fabric.js canvas; layers, undo / redo,
 * snapping, keyboard shortcuts and the Stories / Reels safe zone. Drafts save
 * on their own; "Save to Creatives" exports the PNG (stored in R2, sent to
 * Meta when connected) for the wizard, A/B tests and publishing.
 */

const SIZES = [
  { width: 1080, height: 1080, label: "Square 1:1", sub: "Feed" },
  { width: 1200, height: 628, label: "Landscape 1.91:1", sub: "Link ads" },
  { width: 1080, height: 1920, label: "Vertical 9:16", sub: "Stories, Reels" },
];
// Meta keeps the top ~14% and bottom ~20% of Stories / Reels for its own buttons and captions.
const SAFE_TOP = 0.14;
const SAFE_BOTTOM = 0.2;
const SWATCHES = ["#ffffff", "#111827", "#6448f2", "#0ea5e9", "#16a34a", "#f59e0b", "#ef4444", "#f3f4f6", "#1e3a8a", "#fde68a"];
const EMPTY_COLORS: string[] = [];
const HISTORY_MAX = 60;
// Footage (C20b): the server's limits, checked here first so a too-big file fails before it uploads.
const MAX_CLIP_BYTES = 100 * 1024 * 1024;
const CLIP_TYPES = "video/mp4,video/quicktime,video/webm";

type Obj = FabricObject & { name?: string; assetId?: string; locked?: boolean; anim?: Anim | null };
type TextObj = Textbox & { name?: string };
type Status = "saved" | "dirty" | "saving" | "error" | "conflict";

const field = "h-8 rounded-ctl border border-line-2 bg-surface px-2 text-[13px] text-ink outline-none focus:border-brand focus:ring-[3px] focus:ring-brand-soft";

function ToolButton({ label, active, onClick, children, disabled }: { label: string; active?: boolean; onClick: () => void; children: ReactNode; disabled?: boolean }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={cn("inline-flex h-8 min-w-8 items-center justify-center rounded-lg px-1.5 text-ink-2 transition-colors hover:bg-surface-2 hover:text-ink disabled:opacity-40", active && "bg-brand-soft text-brand-ink")}
    >
      {children}
    </button>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border-b border-line px-4 py-4 last:border-b-0">
      <h2 className="m-0 text-xs font-semibold uppercase tracking-[.06em] text-ink-3">{title}</h2>
      {children}
    </section>
  );
}

function PanelButton({ icon, label, onClick, disabled }: { icon: ReactNode; label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} className="flex items-center gap-2.5 rounded-ctl border border-line bg-surface px-3 py-2 text-left text-[13px] font-medium text-ink transition-colors hover:border-brand hover:bg-brand-soft disabled:opacity-50">
      <span className="text-ink-2">{icon}</span>
      {label}
    </button>
  );
}

/** Pick an image from the Creatives library. */
/** Pick an image or (C20b) a video from the Creatives library. */
function LibraryPicker({ open, onClose, onPick, kind = "image" }: { open: boolean; onClose: () => void; onPick: (c: Creative) => void; kind?: "image" | "video" }) {
  const video = kind === "video";
  const q = useApi((c) => (open ? c.getCreatives({ type: video ? "VIDEO" : "IMAGE", limit: 60 }) : new Promise<never>(() => {})), [open, kind], { key: `editor-library-${kind}` });
  const list = (q.data?.creatives ?? []).filter((c) => {
    const x = (c.content ?? {}) as Record<string, unknown>;
    if (video) return typeof x.videoAssetId === "string" || typeof x.videoUrl === "string" || typeof x.videoId === "string" || typeof x.url === "string";
    return typeof x.imageUrl === "string" || typeof x.url === "string" || typeof x.dataUrl === "string" || typeof x.assetId === "string";
  });
  const src = (c: Creative) => {
    const x = (c.content ?? {}) as Record<string, unknown>;
    // A video's picture: its poster (a pasted video link has none).
    if (video) return (x.thumbnailUrl ?? (typeof x.videoId === "string" || typeof x.videoAssetId === "string" ? x.url : undefined)) as string | undefined;
    return (x.dataUrl ?? x.imageUrl ?? x.url) as string | undefined;
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={video ? "Add a video from Creatives" : "Add from Creatives"}
      sub={video ? "Videos in your library. A copy goes into this design (it takes a moment to prepare)." : "Images in your library. A copy goes into this design."}
      width={720}
      footer={<Button variant="secondary" onClick={onClose}>Close</Button>}
    >
      {q.loading && !q.data ? (
        <Skeleton className="h-48 rounded-card" />
      ) : list.length === 0 ? (
        <p className="m-0 text-sm text-ink-2">{video ? "No videos in Creatives yet. Use Upload video instead." : "No images in Creatives yet. Upload one with Upload image instead."}</p>
      ) : (
        <div className="grid max-h-[60vh] grid-cols-[repeat(auto-fill,minmax(130px,1fr))] gap-2.5 overflow-y-auto">
          {list.map((c) => (
            <button key={c.id} type="button" onClick={() => onPick(c)} className="group flex flex-col gap-1 rounded-ctl border border-line p-1.5 text-left hover:border-brand">
              <span className="relative block">
                {src(c) ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={src(c)} alt="" className="aspect-square w-full rounded-md bg-surface-2 object-cover" loading="lazy" />
                ) : (
                  <span className="flex aspect-square w-full items-center justify-center rounded-md bg-surface-2 text-ink-3">
                    <Film size={22} aria-hidden="true" />
                  </span>
                )}
                {video && <Film size={14} className="absolute bottom-1.5 left-1.5 rounded bg-black/60 p-0.5 text-white" aria-hidden="true" />}
              </span>
              <span className="truncate text-xs text-ink-2 group-hover:text-ink">{c.name}</span>
            </button>
          ))}
        </div>
      )}
    </Dialog>
  );
}

export default function Editor({ designId }: { designId: string }) {
  const api = useApiClient();
  const router = useRouter();
  const params = useSearchParams();
  const canEdit = useAccess().can("edit");
  const { confirm, dialog } = useConfirm();

  const rootRef = useRef<HTMLDivElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const guidesRef = useRef("");
  // Frames: the one an image is being dragged over, and the one whose photo is being repositioned.
  const hoverFrame = useRef<FrameImage | null>(null);
  const adjustRef = useRef<FrameImage | null>(null);
  const panFrom = useRef<Point | null>(null);
  const elRef = useRef<HTMLCanvasElement>(null);
  const canvasRef = useRef<Canvas | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const bgFileRef = useRef<HTMLInputElement>(null);
  const clipFileRef = useRef<HTMLInputElement>(null);
  // Where the next picked video goes: into this frame, after this clip, or (null) wherever fits.
  const clipTarget = useRef<{ into?: FrameImage; after?: FrameImage } | null>(null);
  const history = useRef<{ stack: string[]; at: number; quiet: boolean }>({ stack: [], at: -1, quiet: true });
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The revision this editor's copy is based on (a save from an older copy is refused).
  const revisionRef = useRef(0);
  // Saved at least once (Save draft / Save to Creatives)? Until then, leaving asks whether to keep it.
  const keptRef = useRef(true);
  const [leaving, setLeaving] = useState<string | null>(null);
  const [leaveBusy, setLeaveBusy] = useState<"keep" | "delete" | null>(null);

  const [doc, setDoc] = useState<DesignDoc | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [size, setSize] = useState({ width: 1080, height: 1080 });
  const [zoom, setZoom] = useState(0.5);
  const [selected, setSelected] = useState<Obj | null>(null);
  const [, setRev] = useState(0);
  const [layers, setLayers] = useState<Obj[]>([]);
  const [guides, setGuides] = useState<Guides>({ v: [], h: [] });
  const [status, setStatusState] = useState<Status>("saved");
  const statusRef = useRef<Status>("saved");
  // Once changed elsewhere, stay in that state until reload (no saving over the other copy).
  const setStatus = (s: Status) => {
    if (statusRef.current === "conflict" && s !== "conflict") return;
    statusRef.current = s;
    setStatusState(s);
  };
  const [busy, setBusy] = useState<string | null>(null);
  const [picker, setPicker] = useState(false);
  const [safeZone, setSafeZone] = useState(true);
  const [narrow, setNarrow] = useState(false);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  // The editor fills the window below whatever sits above it (top bar, banners), so the page never scrolls.
  const [height, setHeight] = useState<number | null>(null);
  const [manualSave, setManualSave] = useState(false);
  const [adjusting, setAdjusting] = useState<FrameImage | null>(null);
  // An image on its way in: upload progress, then the server preparing it, then placing it.
  const [uploads, setUploads] = useState<DesignImage[]>([]);
  // C20b: the design's video clips ("Your videos"), and the library picker for videos.
  const [clips, setClips] = useState<DesignClip[]>([]);
  const [videoPicker, setVideoPicker] = useState(false);
  // C19b: the design client's brand kit (or the workspace's shared one), and the template gallery.
  const [kit, setKit] = useState<BrandKit | null>(null);
  const [gallery, setGallery] = useState(false);
  const [resizing, setResizing] = useState(false);
  // C19c: AI text and the design check.
  const [writing, setWriting] = useState(false);
  // C20b: the "Add captions" dialog (a script timed into lines).
  const [captionsDialog, setCaptionsDialog] = useState(false);
  const [findings, setFindings] = useState<Finding[] | null>(null);
  // C20a: video. `motion` (the video's length) makes the design a video ad; each layer carries its own animation.
  const previewRef = useRef<MotionPreview | null>(null);
  const timelineRef = useRef<TimelineHandle>(null);
  const motionRef = useRef<DocMotion | null>(null);
  const [motion, setMotionState] = useState<DocMotion | null>(null);
  const [videoOpen, setVideoOpen] = useState(false);
  const [video, setVideo] = useState<VideoRender | null>(null);
  const [videoStale, setVideoStale] = useState(false);
  const [making, setMaking] = useState(false);
  const [watching, setWatching] = useState(false);
  const pollFails = useRef(0);
  // "Save to Creatives" is waiting for the video it asked for.
  const exportAfter = useRef(false);
  const duration = motion?.duration ?? DEFAULT_DURATION;
  // C20b: the moment a video design is edited at (null = where the opening has come in).
  const editAtRef = useRef<number | null>(null);
  const [editAt, setEditAt] = useState<number | null>(null);
  const videoOpenRef = useRef(videoOpen);
  videoOpenRef.current = videoOpen;
  /**
   * Show the layers on screen at the editing moment, hide the rest (never saved). A selected layer
   * that isn't on screen then moves the moment to when it is.
   */
  const reapplyMoment = () => {
    const cv = canvasRef.current;
    if (!cv || previewRef.current?.active) return;
    const m = motionRef.current;
    const caps = cv.getObjects().filter(isCaptions) as CaptionsObj[];
    if (!videoOpenRef.current || !m) {
      const cleared = clearEditMoment(cv);
      // Not editing a video: captions show their first line.
      const shown = caps.map((o) => showCaptionAt(o, 0, m?.duration ?? MAX_DURATION)).some(Boolean);
      if (cleared || shown) cv.requestRenderAll();
      setEditAt(null);
      return;
    }
    let t = Math.min(editAtRef.current ?? defaultEditMoment(cv, m.duration), m.duration - 0.05);
    applyEditMoment(cv, t, m.duration);
    const act = cv.getActiveObject() as Obj | undefined;
    if (act && isOffscreen(act)) {
      t = settleTime(act.anim, m.duration);
      editAtRef.current = t;
      applyEditMoment(cv, t, m.duration);
    }
    // Captions show the line at the editing moment (typing on the canvas edits that line).
    caps.forEach((o) => showCaptionAt(o, t, m.duration));
    setEditAt(Math.round(t * 10) / 10);
    cv.requestRenderAll();
  };
  const reapplyRef = useRef(reapplyMoment);
  reapplyRef.current = reapplyMoment;
  // Opening or closing the timeline, or a new length: show the right layers.
  useEffect(() => reapplyRef.current(), [videoOpen, motion?.duration]);
  const scope = useClientScope();
  const kitClient = doc ? doc.clientId ?? "shared" : null;
  const kitOwner = doc?.clientId ? scope.clients.find((x) => x.id === doc.clientId)?.name ?? "This client" : "Shared";
  useEffect(() => {
    if (!kitClient) return;
    let live = true;
    api
      .getBrandKit(kitClient === "shared" ? null : kitClient)
      .then((k) => live && setKit(k))
      .catch(() => live && setKit({ clientId: kitClient === "shared" ? null : kitClient, colors: [], headingFont: null, bodyFont: null, logos: [], updatedAt: null }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reload only when the design's client changes
  }, [kitClient]);
  const [incoming, setIncoming] = useState<{ stage: "uploading" | "preparing" | "adding"; share: number; video?: boolean } | null>(null);
  const onUploadProgress = (share: number) => setIncoming({ stage: share >= 1 ? "preparing" : "uploading", share });

  const bump = () => setRev((r) => r + 1);
  const W = size.width;
  const H = size.height;
  const vertical = H > W;

  /* ── load ─────────────────────────────────────────────────────────────── */
  useEffect(() => {
    addFontStylesheet();
    const mq = () => setNarrow(window.innerWidth < 900);
    mq();
    window.addEventListener("resize", mq);
    let alive = true;
    api
      .getDesign(designId)
      .then((d) => {
        if (!alive) return;
        setDoc(d);
        keptRef.current = d.kept !== false;
        setUploads(d.uploads ?? []);
        setClips(d.clips ?? []);
        revisionRef.current = d.revision ?? 0;
        setName(d.name);
        setSize({ width: d.width, height: d.height });
        const saved = (d.data ?? {}).motion;
        if (saved && typeof saved === "object") {
          const m = { duration: clampDuration((saved as { duration?: unknown }).duration) };
          motionRef.current = m;
          setMotionState(m);
          setVideoOpen(true);
          // A video design: its latest render, if it has one.
          api
            .getDesignVideo(designId)
            .then((r) => {
              if (!alive) return;
              setVideo(r.render);
              setVideoStale(Boolean(r.render?.outdated));
            })
            .catch(() => undefined);
        }
      })
      .catch((err) => alive && setLoadError(err instanceof Error ? err.message : "This design didn't load."));
    return () => {
      alive = false;
      window.removeEventListener("resize", mq);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [designId]);

  const refreshLayers = useCallback(() => {
    const c = canvasRef.current;
    if (!c) return;
    setLayers([...(c.getObjects() as Obj[])].reverse());
  }, []);

  const save = useCallback(
    async (opts: { preview?: boolean; quiet?: boolean; keep?: boolean } = {}) => {
      const c = canvasRef.current;
      if (!c || !canEdit || statusRef.current === "conflict") return;
      if (saveTimer.current) clearTimeout(saveTimer.current);
      setStatus("saving");
      try {
        // Saved as the still it is, even while a video preview is playing.
        const data = { ...(previewRef.current ? previewRef.current.atRest(() => serialize(c)) : serialize(c)), ...(motionRef.current ? { motion: motionRef.current } : {}) };
        const saved = await api.saveDesign(designId, { data, name: name.trim() || "Untitled design", width: W, height: H, revision: revisionRef.current, ...(opts.keep ? { keep: true } : {}) });
        if (opts.keep) keptRef.current = true;
        revisionRef.current = saved.revision;
        if (opts.preview) {
          previewRef.current?.exit();
          c.discardActiveObject();
          c.requestRenderAll();
          const url = c.toDataURL({ format: "png", multiplier: 480 / (W * c.getZoom()), enableRetinaScaling: false });
          await api.saveDesignPreview(designId, await dataUrlToBlob(url));
        }
        setStatus("saved");
        if (!opts.quiet) toast.success("Draft saved");
      } catch (err) {
        // Changed in another tab or by a teammate: stop saving over it, and say so once.
        if ((err as { status?: number }).status === 409) {
          setStatus("conflict");
          toast.error("This design was changed in another tab or by a teammate. Reload to get the latest; changes made here since then weren't saved.", { duration: 9000, id: "design-conflict" });
          return;
        }
        setStatus("error");
        if (!opts.quiet) toast.error(err instanceof Error ? err.message : "Couldn't save the draft.");
      }
    },
    [api, canEdit, designId, name, W, H]
  );

  /** Remember the canvas for undo, and save a few seconds later. */
  const record = useCallback(() => {
    const c = canvasRef.current;
    const h = history.current;
    if (!c || h.quiet) return;
    // Never remember a moment of a playing preview: the still.
    previewRef.current?.exit();
    setVideoStale(true);
    // Undo keeps the live image links; the saved form (asset references) can't be loaded back directly.
    // The video's length goes with each step (adding a clip or an end card also lengthens the video).
    const snapshot = JSON.stringify({ ...c.toObject(EXTRA_PROPS), motion: motionRef.current });
    if (h.stack[h.at] === snapshot) return;
    h.stack = h.stack.slice(0, h.at + 1);
    h.stack.push(snapshot);
    if (h.stack.length > HISTORY_MAX) h.stack.shift();
    h.at = h.stack.length - 1;
    setCanUndo(h.at > 0);
    setCanRedo(false);
    refreshLayers();
    reapplyRef.current();
    if (!canEdit) return;
    setStatus("dirty");
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void saveRef.current({ quiet: true }), 2500);
  }, [canEdit, refreshLayers]);
  const saveRef = useRef(save);
  saveRef.current = save;
  const recordRef = useRef(record);
  recordRef.current = record;

  /** Load JSON into the canvas (fonts first, so text measures right). */
  const loadJson = useCallback(async (json: Record<string, unknown>) => {
    const c = canvasRef.current;
    if (!c) return;
    previewRef.current?.exit();
    history.current.quiet = true;
    await Promise.all(fontsIn(json).map((f) => loadFont(f.family, f.weight, f.italic)));
    await c.loadFromJSON(json);
    c.getObjects().forEach((o) => {
      if (o instanceof Textbox) o.initDimensions();
      if (isLocked(o)) setLocked(o, true);
    });
    c.requestRenderAll();
    history.current.quiet = false;
    refreshLayers();
    reapplyRef.current();
  }, [refreshLayers]);

  /* ── canvas ───────────────────────────────────────────────────────────── */
  useEffect(() => {
    if (!doc || !elRef.current || canvasRef.current) return;
    const c = new Canvas(elRef.current, { preserveObjectStacking: true, backgroundColor: "#ffffff", selectionColor: "rgba(100,72,242,0.08)", selectionBorderColor: "#6448f2", selectionLineWidth: 1 });
    canvasRef.current = c;
    const preview = new MotionPreview(c);
    // After a preview: edit where it was scrubbed or paused (after playing through, the moment stays).
    preview.afterExit = (parkedAt) => {
      if (parkedAt != null) {
        editAtRef.current = Math.round(parkedAt * 100) / 100;
        // The moment they chose wins: a selected layer that isn't on screen then is let go (not jumped to).
        const act = c.getActiveObject() as Obj | undefined;
        const m = motionRef.current;
        if (act && m && !onScreenAt(act.anim, parkedAt, m.duration)) c.discardActiveObject();
      }
      reapplyRef.current();
    };
    previewRef.current = preview;
    const onSel = () => {
      if (preview.quiet) return;
      // A layer picked in the timeline or Layers that isn't on screen now: edit at its moment.
      if (isOffscreen(c.getActiveObject())) reapplyRef.current();
      setSelected((c.getActiveObject() as Obj) ?? null);
      bump();
    };
    c.on("selection:created", onSel);
    c.on("selection:updated", onSel);
    c.on("selection:cleared", () => {
      if (preview.quiet) return;
      setSelected(null);
      stopAdjustRef.current();
    });
    c.on("object:modified", (e) => {
      guidesRef.current = "";
      setGuides({ v: [], h: [] });
      const target = e.target as FabricObject | undefined;
      // A frame's resize goes into its box (the photo re-fills it, never stretched).
      if (isFrame(target)) target.bakeScale();
      // An image dropped on a frame goes into the frame.
      const into = hoverFrame.current;
      if (into && target instanceof FabricImage && !isFrame(target)) {
        hoverFrame.current = null;
        into.hover = false;
        const assetId = (target as Obj).assetId;
        if (assetId) {
          into.setPhoto(target.getElement() as HTMLImageElement, assetId);
          history.current.quiet = true;
          c.remove(target);
          history.current.quiet = false;
          c.setActiveObject(into);
        }
        c.requestRenderAll();
      }
      recordRef.current();
      bump();
    });
    c.on("mouse:dblclick", (e) => {
      if (isFrame(e.target) && !e.target.empty) startAdjustRef.current(e.target);
      // Small text (zoomed out, or a caption) is mostly covered by its handles: a double-click still starts typing.
      const t = e.target;
      if (t instanceof Textbox && !t.isEditing && t.editable !== false && c.getActiveObject() === t && !previewRef.current?.active) {
        t.enterEditing();
        t.selectAll();
        c.requestRenderAll();
      }
    });
    // Repositioning a photo inside its frame: drag moves the photo, not the frame.
    c.on("mouse:down", (e) => {
      if (adjustRef.current && e.target === adjustRef.current) panFrom.current = c.getScenePoint(e.e);
      else if (adjustRef.current && e.target !== adjustRef.current) stopAdjustRef.current();
    });
    c.on("mouse:move", (e) => {
      const fr = adjustRef.current;
      if (!fr || !panFrom.current) return;
      const p = c.getScenePoint(e.e);
      fr.pan(p.x - panFrom.current.x, p.y - panFrom.current.y);
      panFrom.current = p;
      c.requestRenderAll();
    });
    c.on("object:added", () => recordRef.current());
    c.on("object:removed", () => recordRef.current());
    c.on("text:changed", () => {
      bump();
      refreshLayers();
    });
    c.on("text:editing:exited", (e) => {
      const target = (e as { target?: FabricObject }).target;
      // Captions: what was typed goes into the line shown, and the layer shows lines again.
      if (isCaptions(target)) {
        const next = captionsAfterEdit(target);
        if (next) target.captions = next;
        reapplyRef.current();
      }
      recordRef.current();
    });
    // Snap while dragging; re-render only when the guides change, not on every mouse move.
    const showGuides = (g: Guides) => {
      const key = `${g.v.join(",")}|${g.h.join(",")}`;
      if (key === guidesRef.current) return;
      guidesRef.current = key;
      setGuides(g);
    };
    c.on("object:moving", (e) => {
      const z = c.getZoom();
      const target = e.target as FabricObject;
      // Dragging an image over a frame: highlight the frame it would go into.
      if (target instanceof FabricImage && !isFrame(target)) {
        const p = c.getScenePoint(e.e);
        const under = (c.getObjects().filter((o) => isFrame(o) && o !== target && o.visible !== false) as unknown as FrameImage[]).reverse().find((fr) => fr.containsPoint(p)) ?? null;
        if (under !== hoverFrame.current) {
          if (hoverFrame.current) hoverFrame.current.hover = false;
          if (under) under.hover = true;
          hoverFrame.current = under;
          c.requestRenderAll();
        }
        if (under) return showGuides({ v: [], h: [] });
      }
      showGuides(snap(target, c.getWidth() / z, c.getHeight() / z, 8 / z));
    });
    c.on("mouse:up", () => {
      showGuides({ v: [], h: [] });
      if (panFrom.current) {
        panFrom.current = null;
        recordRef.current();
      }
    });

    void (async () => {
      const json = hydrate((doc.data ?? {}) as Record<string, unknown>, doc.assets);
      if (Array.isArray(json.objects) && json.objects.length) await loadJson(json);
      else {
        if (typeof json.background === "string") c.backgroundColor = json.background;
        history.current.quiet = false;
      }
      history.current.stack = [JSON.stringify({ ...c.toObject(EXTRA_PROPS), motion: motionRef.current })];
      history.current.at = 0;
      refreshLayers();
      // Opened from a library image ("Open in editor"): place it as the background.
      const from = params.get("import");
      if (from && c.getObjects().length === 0) await addFromCreative(from, "background");
      // A brand-new, empty design: offer the templates first (C19b).
      else if (!from && doc.kept === false && c.getObjects().length === 0 && canEdit) setGallery(true);
    })();
    return () => {
      preview.onChange = null;
      preview.exit();
      previewRef.current = null;
      void c.dispose();
      canvasRef.current = null;
    };
    // Built once per design. Not on every change to `doc`: Save to Creatives updates it, and rebuilding
    // would reload the design as it was when the page opened (and autosave would then write that back).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc?.id]);

  // Fit the design in the space available.
  useEffect(() => {
    const el = wrapRef.current;
    const c = canvasRef.current;
    if (!el || !doc) return;
    const fit = () => {
      const z = Math.min((el.clientWidth - 64) / W, (el.clientHeight - 64) / H, 1);
      const zz = Math.max(0.05, z);
      setZoom(zz);
      if (c) {
        c.setDimensions({ width: Math.round(W * zz), height: Math.round(H * zz) });
        c.setZoom(zz);
        c.requestRenderAll();
      }
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [doc, W, H, narrow]);

  // Fill the window from the editor's top edge down (banners above may come and go).
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => {
      const top = el.getBoundingClientRect().top + window.scrollY;
      setHeight((h) => {
        const next = Math.max(520, Math.floor(window.innerHeight - top));
        return h === next ? h : next;
      });
    };
    measure();
    window.addEventListener("resize", measure);
    const ro = new ResizeObserver(measure);
    if (el.parentElement?.parentElement) ro.observe(el.parentElement.parentElement);
    return () => {
      window.removeEventListener("resize", measure);
      ro.disconnect();
    };
  }, [narrow, loadError]);

  // Leaving: the browser's own prompt for closing / reloading (a never-saved design is cleaned up after a day)…
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (!canEdit) return;
      if (!keptRef.current || status === "dirty" || status === "saving") e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [status, canEdit]);

  // …and for any link inside Advertix (sidebar, Back), our own question when it was never saved.
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (!canEdit || keptRef.current || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target === "_blank" || a.hasAttribute("download")) return;
      const url = new URL(a.href, window.location.href);
      if (url.origin !== window.location.origin || url.pathname === window.location.pathname) return;
      e.preventDefault();
      e.stopPropagation();
      setLeaving(url.pathname + url.search + url.hash);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [canEdit]);

  /** Go where the person was heading: after saving any pending change. */
  const leaveTo = async (href: string, how: "keep" | "delete") => {
    setLeaveBusy(how);
    try {
      if (how === "keep") await save({ preview: true, keep: true, quiet: true });
      else {
        if (saveTimer.current) clearTimeout(saveTimer.current);
        await api.deleteDesign(designId);
        keptRef.current = true; // gone: nothing left to ask about
      }
      setLeaving(null);
      router.push(href);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : how === "keep" ? "Couldn't save the draft." : "Couldn't delete it.");
    } finally {
      setLeaveBusy(null);
    }
  };

  /* ── actions ─────────────────────────────────────────────────────────── */
  const c = () => canvasRef.current!;
  const add = (o: FabricObject, select = true) => {
    c().add(o);
    if (select) c().setActiveObject(o);
    c().requestRenderAll();
  };

  const addText = async (kind: "heading" | "subheading" | "body") => {
    // Brand fonts when the kit has them (C19b); the weight falls back to one the font has.
    const headingFamily = kit?.headingFont ?? "Poppins";
    const bodyFamily = kit?.bodyFont ?? DEFAULT_FONT;
    const base = {
      heading: { text: "Your headline", size: 0.085, weight: 800, family: headingFamily, name: "Heading" },
      subheading: { text: "A short line that explains the offer", size: 0.045, weight: 600, family: bodyFamily, name: "Subheading" },
      body: { text: "Add more details here", size: 0.032, weight: 400, family: bodyFamily, name: "Text" },
    }[kind];
    const preset = { ...base, weight: nearestWeight(base.family, base.weight) };
    await loadFont(preset.family, preset.weight);
    add(new Textbox(preset.text, { left: W / 2, top: H * (kind === "heading" ? 0.3 : kind === "subheading" ? 0.45 : 0.55), width: W * 0.8, fontSize: Math.round(Math.min(W, H) * preset.size * (W > H ? 1.3 : 1)), fontWeight: preset.weight, fontFamily: preset.family, fill: "#111827", textAlign: "center", lineHeight: 1.15, name: preset.name } as Partial<Textbox>));
  };

  const addShape = (kind: ShapeKind) => {
    const s = Math.min(W, H);
    const [w, h] =
      kind === "rect" ? [s * 0.45, s * 0.3] : kind === "rounded" ? [s * 0.45, s * 0.12] : kind === "oval" ? [s * 0.4, s * 0.26] : kind === "arrow" || kind === "slanted" ? [s * 0.45, s * 0.2] : kind === "line" ? [s * 0.5, 0] : kind === "diagonal" ? [s * 0.4, s * 0.4] : kind === "arch" ? [s * 0.3, s * 0.4] : [s * 0.3, s * 0.3];
    const o = makeShape(kind, w, h);
    o.set({ left: W / 2, top: H / 2 });
    add(o);
  };

  /** A new empty frame: drop or add a photo into it. */
  const addFrame = (kind: ShapeKind) => {
    const s = Math.min(W, H);
    const [w, h] = kind === "oval" || kind === "slanted" || kind === "rect" || kind === "rounded" || kind === "arrow" ? [s * 0.55, s * 0.38] : kind === "arch" ? [s * 0.38, s * 0.52] : [s * 0.42, s * 0.42];
    const fr = makeFrame(kind, w, h);
    fr.set({ left: W / 2, top: H / 2 });
    add(fr);
  };

  /** Drop a file from the computer: into the frame under the pointer, or as a new image there. */
  const onDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    const dropped = Array.from(e.dataTransfer.files ?? []);
    const file = dropped.find((x) => x.type.startsWith("image/"));
    const footage = dropped.find((x) => x.type.startsWith("video/"));
    const cv = canvasRef.current;
    if ((!file && !footage) || !cv || !canEdit) return;
    const p = cv.getScenePoint(e.nativeEvent as unknown as MouseEvent);
    const under = (cv.getObjects().filter((o) => isFrame(o) && o.visible !== false) as unknown as FrameImage[]).reverse().find((fr) => fr.containsPoint(p));
    // A video file: into the frame under the pointer, or as the ad's background video.
    if (!file) {
      cv.discardActiveObject();
      return uploadClip(footage, under ?? null);
    }
    setBusy("upload");
    setIncoming({ stage: "uploading", share: 0 });
    try {
      const img = await api.uploadDesignImage(designId, file, onUploadProgress);
      setUploads((u) => [img, ...u]);
      setIncoming({ stage: "adding", share: 1 });
      if (under) await fillFrame(under, img);
      else {
        cv.discardActiveObject();
        await placeImage(img, "image", { x: p.x, y: p.y });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't add the image.");
    } finally {
      setBusy(null);
      setIncoming(null);
    }
  };

  /** Reposition the photo inside a frame (double-click it, or Adjust image). */
  const startAdjust = (fr: FrameImage) => {
    adjustRef.current = fr;
    fr.set({ lockMovementX: true, lockMovementY: true, hasControls: false, hoverCursor: "move" } as Partial<FrameImage>);
    c().setActiveObject(fr);
    c().requestRenderAll();
    setAdjusting(fr);
  };
  const stopAdjust = () => {
    const fr = adjustRef.current;
    if (!fr) return;
    adjustRef.current = null;
    panFrom.current = null;
    if (isLocked(fr)) setLocked(fr, true);
    else fr.set({ lockMovementX: false, lockMovementY: false, hasControls: true, hoverCursor: null } as Partial<FrameImage>);
    canvasRef.current?.requestRenderAll();
    setAdjusting(null);
  };
  const startAdjustRef = useRef(startAdjust);
  startAdjustRef.current = startAdjust;
  const stopAdjustRef = useRef(stopAdjust);
  stopAdjustRef.current = stopAdjust;

  /** Take a legacy crop off an image (designs saved before frames). */
  const removeCrop = () => {
    const o = c().getActiveObject() as FabricImage | undefined;
    if (!o) return;
    o.clipPath = undefined;
    o.set({ dirty: true });
    c().requestRenderAll();
    recordRef.current();
    bump();
  };

  /** Put a stored image into a frame (the photo covers it). */
  const fillFrame = async (fr: FrameImage, img: { id: string; url: string }) => {
    const el = await util.loadImage(img.url, { crossOrigin: "anonymous" });
    fr.setPhoto(el, img.id);
    c().setActiveObject(fr);
    c().requestRenderAll();
    recordRef.current();
    bump();
  };

  /** Put a stored image on the canvas: in the selected frame, fitted in the middle (or at a point), or as a background. */
  const placeImage = async (img: { id: string; url: string }, mode: "image" | "background" | "logo", at?: { x: number; y: number }) => {
    const active = c().getActiveObject();
    if (mode === "image" && isFrame(active)) return fillFrame(active, img);
    const fi = await FabricImage.fromURL(img.url, { crossOrigin: "anonymous" });
    const iw = fi.width ?? 1;
    const ih = fi.height ?? 1;
    // Logos: about a quarter of the width, near the top; photos: up to 60% of the ad.
    const scale = mode === "background" ? fitScale(iw, ih, W, H, "cover") : mode === "logo" ? fitScale(iw, ih, W * 0.28, H * 0.14, "contain") : fitScale(iw, ih, W * 0.6, H * 0.6, "contain");
    const top = mode === "logo" ? Math.max(ih * scale * 0.5 + H * 0.05, H * 0.1) : H / 2;
    fi.set({ left: at?.x ?? W / 2, top: at?.y ?? top, scaleX: scale, scaleY: scale, assetId: img.id, name: mode === "background" ? "Background" : mode === "logo" ? "Logo" : "Image" } as Partial<FabricImage>);
    if (mode === "background") {
      c().getObjects().filter((o) => (o as Obj).name === "Background").forEach((o) => c().remove(o));
      setLocked(fi, true);
      c().add(fi);
      c().sendObjectToBack(fi);
      c().discardActiveObject();
      c().requestRenderAll();
    } else add(fi);
  };

  const upload = async (file: File | undefined, mode: "image" | "background") => {
    if (!file) return;
    setBusy("upload");
    setIncoming({ stage: "uploading", share: 0 });
    try {
      const img = await api.uploadDesignImage(designId, file, onUploadProgress);
      setUploads((u) => [img, ...u]);
      setIncoming({ stage: "adding", share: 1 });
      await placeImage(img, mode);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't add the image.");
    } finally {
      setBusy(null);
      setIncoming(null);
    }
  };

  /** Put a stored clip on the canvas (C20b): in the given or selected frame, else as a new frame filling the ad behind everything. */
  /** When a layer's footage starts playing: when the layer comes in. */
  const clipAt = (fr: FrameImage) => {
    const a = cleanAnim((fr as Obj).anim, duration);
    return a && a.in !== "none" ? a.at ?? 0 : 0;
  };
  const clipEndsAt = (fr: FrameImage) => clipAt(fr) + Math.max(0, fr.clipEnd - fr.clipStart);
  const clipFrames = () => (canvasRef.current?.getObjects().filter((o) => isFrame(o) && o.clip && o.visible !== false) ?? []) as unknown as FrameImage[];

  /** The next clip of a sequence: the same frame as `prev`, stacked just above it, fading in as `prev` ends. The video grows to fit. */
  const placeClipAfter = async (clip: DesignClip, prev: FrameImage) => {
    const cv = c();
    const FADE = 0.5;
    const at = Math.max(0, Math.round((clipEndsAt(prev) - FADE) * 10) / 10);
    if (at > MAX_DURATION - 1) return void toast.error(`A video can be up to ${MAX_DURATION} seconds, and this one is already full. Shorten a clip first.`);
    const el = await loadVideo(clip.url);
    const fr = makeFrame(prev.frame, prev.width * Math.abs(prev.scaleX), prev.height * Math.abs(prev.scaleY));
    fr.set({ left: prev.left, top: prev.top, angle: prev.angle, name: "Video" } as Partial<FrameImage>);
    fr.setClip(el, clip);
    const want = at + clip.durationMs / 1000;
    const next = clampDuration(Math.max(duration, want));
    fr.set({ anim: cleanAnim({ in: at > 0 ? "fade" : "none", at, dur: FADE }, next) ?? undefined } as Partial<FrameImage>);
    const h = history.current;
    h.quiet = true;
    try {
      cv.add(fr);
      cv.moveObjectTo(fr, cv.getObjects().indexOf(prev) + 1);
    } finally {
      h.quiet = false;
    }
    cv.setActiveObject(fr);
    cv.requestRenderAll();
    if (next !== duration) setDuration(next);
    setVideoOpen(true);
    recordRef.current();
    bump();
    if (want > MAX_DURATION + 0.05) toast(`A video can be up to ${MAX_DURATION} seconds: this clip is cut there. Trim the clips to fit.`, { icon: "✂️", duration: 6000 });
  };

  const placeClip = async (clip: DesignClip, into?: FrameImage | null, after?: FrameImage | null) => {
    const cv = c();
    const active = cv.getActiveObject();
    const target = into ?? (!after && isFrame(active) && !active.clip ? active : null);
    // No frame chosen and the ad already has footage: this is the next clip in the sequence.
    const last = after ?? (target ? null : clipFrames().sort((x, y) => clipEndsAt(y) - clipEndsAt(x))[0] ?? null);
    if (last && cv.getObjects().includes(last)) return placeClipAfter(clip, last);
    const el = await loadVideo(clip.url);
    const firstClip = !cv.getObjects().some((o) => isFrame(o) && o.clip);
    const animated = (cv.getObjects() as Obj[]).some((o) => cleanAnim(o.anim, duration));
    const h = history.current;
    h.quiet = true;
    try {
      if (target) target.setClip(el, clip);
      else {
        const fr = makeFrame("rect", W, H);
        fr.set({ left: W / 2, top: H / 2, name: "Video" } as Partial<FrameImage>);
        fr.setClip(el, clip);
        cv.add(fr);
        cv.sendObjectToBack(fr);
        cv.setActiveObject(fr);
      }
    } finally {
      h.quiet = false;
    }
    if (target) cv.setActiveObject(target);
    cv.requestRenderAll();
    // A design with footage is a video. Its first clip sets the length, unless layers are already timed.
    if (firstClip && !animated) setDuration(clip.durationMs / 1000);
    else if (!motionRef.current) setDuration(DEFAULT_DURATION);
    setVideoOpen(true);
    recordRef.current();
    bump();
  };

  const uploadClip = async (file: File | undefined, into?: FrameImage | null, after?: FrameImage | null) => {
    if (!file) return;
    if (file.size > MAX_CLIP_BYTES) return void toast.error("Videos can be up to 100 MB. Export a smaller file and try again.");
    setBusy("upload");
    setIncoming({ stage: "uploading", share: 0, video: true });
    try {
      const clip = await api.uploadDesignClip(designId, file, (share) => setIncoming({ stage: share >= 1 ? "preparing" : "uploading", share, video: true }));
      setClips((list) => [clip, ...list.filter((x) => x.id !== clip.id)]);
      setIncoming({ stage: "adding", share: 1, video: true });
      await placeClip(clip, into, after);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't add the video.");
    } finally {
      setBusy(null);
      setIncoming(null);
    }
  };

  /** A clip that's already in the design's videos, added again: into the selected frame, else after the last clip. */
  const reuseClip = async (clip: DesignClip) => {
    setBusy("upload");
    setIncoming({ stage: "adding", share: 1, video: true });
    try {
      await placeClip(clip);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't add the video.");
    } finally {
      setBusy(null);
      setIncoming(null);
    }
  };

  /** A video from the Creatives library (copied and prepared on the server), placed like an upload. */
  const clipFromCreative = async (creativeId: string) => {
    setVideoPicker(false);
    const into = clipTarget.current?.into ?? null;
    const after = clipTarget.current?.after ?? null;
    clipTarget.current = null;
    setBusy("upload");
    setIncoming({ stage: "preparing", share: 1, video: true });
    try {
      const clip = await api.importDesignClip(designId, creativeId);
      setClips((list) => [clip, ...list.filter((x) => x.id !== clip.id)]);
      setIncoming({ stage: "adding", share: 1, video: true });
      await placeClip(clip, into, after);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't add that video.");
    } finally {
      setBusy(null);
      setIncoming(null);
    }
  };

  /** Trim or sound of the footage in a frame. `final` false while a slider is dragged. */
  const setClipProps = (fr: FrameImage, patch: Record<string, unknown>, final = true) => {
    previewRef.current?.exit();
    const endedAt = clipEndsAt(fr);
    fr.set({ ...patch, dirty: true } as Partial<FrameImage>);
    // Trimming a clip moves the clips that follow it (and the video's end, if it ended with the sequence) by the same amount.
    const delta = Math.round((clipEndsAt(fr) - endedAt) * 100) / 100;
    if (delta) {
      const all = clipFrames();
      const endOfAll = Math.max(...all.map((x) => (x === fr ? endedAt : clipEndsAt(x))));
      const later = all.filter((x) => x !== fr && clipAt(x) > 0 && clipAt(x) >= endedAt - 0.75);
      const next = clampDuration(duration + delta);
      for (const x of later) (x as Obj).set({ anim: cleanAnim({ ...((x as Obj).anim ?? {}), at: Math.max(0, clipAt(x) + delta) }, Math.max(duration, next)) ?? undefined } as Partial<FabricObject>);
      if (Math.abs(endOfAll - duration) < 0.15 && next !== duration) setDuration(next);
    }
    if ("clipStart" in patch) fr.seekPoster();
    c().requestRenderAll();
    if (final) recordRef.current();
    bump();
  };

  /* ── captions (C20b) ── */
  /** Edit the video at `t` seconds (the canvas shows what's on screen then). */
  const moveEditAt = (t: number) => {
    previewRef.current?.exit();
    editAtRef.current = Math.round(Math.max(0, t) * 100) / 100;
    reapplyRef.current();
    bump();
  };
  /**
   * Show a caption line: stay at the editing moment if the line is on screen then; else edit once the
   * opening has come in, if that's during the line; else at the line's start.
   */
  const showLine = (start: number, end: number) => {
    const cv = c();
    const now = editAtRef.current ?? defaultEditMoment(cv, duration);
    if (now >= start && now < end) return;
    const settled = defaultEditMoment(cv, duration);
    moveEditAt(settled >= start && settled < end - 0.05 ? settled : start + 0.01);
  };
  /** New lines for the captions layer. `final` false while typing in a line: one undo step when the field is left. */
  const setCaptions = (o: CaptionsObj, lines: Caption[], final = true) => {
    previewRef.current?.exit();
    o.captions = final ? storeCaptions(lines) : lines;
    reapplyRef.current();
    c().requestRenderAll();
    if (final) recordRef.current();
    bump();
  };
  const setCaptionLook = (o: CaptionsObj, look: CaptionLook) => {
    previewRef.current?.exit();
    o.set({ ...captionLook(look, paletteFor(kit), o.fontSize ?? 40), dirty: true } as Partial<Textbox>);
    c().requestRenderAll();
    recordRef.current();
    bump();
  };
  /** How each line arrives; the line being edited plays to show it. */
  const setCaptionIn = (o: CaptionsObj, how: CaptionIn) => {
    previewRef.current?.exit();
    o.captionIn = how;
    recordRef.current();
    bump();
    const lines = cleanCaptions(o.captions, duration) ?? [];
    const line = lines[captionAt(lines, (editAtRef.current ?? 0) + 0.001)?.index ?? 0];
    if (line && how !== "none" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) timelineRef.current?.play(Math.max(0, line.start - 0.1), Math.min(duration, line.start + 1));
  };
  /** "Add captions": the captions layer if there is one, else the dialog. */
  const openCaptions = () => {
    const cv = c();
    const existing = findCaptions(cv);
    if (!existing) return setCaptionsDialog(true);
    previewRef.current?.exit();
    cv.setActiveObject(existing);
    cv.requestRenderAll();
    setSelected(existing as unknown as Obj);
  };
  /**
   * From the dialog: a new captions layer (one undo step), or new lines for the one there is. Then the first line plays;
   * the editing moment stays (the layer shows the line at it, or the next one).
   * Lines in another script (Urdu, Arabic, Hindi) switch the layer to a font that has it (and right-to-left where it reads so).
   */
  const applyCaptions = async (lines: Caption[], language: string | null = null) => {
    setCaptionsDialog(false);
    const cv = c();
    previewRef.current?.exit();
    const existing = findCaptions(cv);
    const script = scriptFont(lines, language);
    const latin = kit?.headingFont ?? "Poppins";
    try {
      if (existing) {
        const family = script?.family ?? (SCRIPT_FONTS.includes(existing.fontFamily ?? "") ? latin : null);
        if (family) {
          const weight = nearestWeight(family, 800);
          await loadFont(family, weight);
          existing.set({ fontFamily: family, fontWeight: weight, direction: script?.rtl ? "rtl" : "ltr", lineHeight: script?.lineHeight ?? 1.2 } as Partial<Textbox>);
        }
        cv.setActiveObject(existing);
        setCaptions(existing, lines);
        toast.success(`Captions replaced: ${lines.length} line${lines.length === 1 ? "" : "s"}.`);
      } else {
        const family = script?.family ?? latin;
        const weight = nearestWeight(family, 800);
        await loadFont(family, weight);
        const o = makeCaptions(W, H, { family, weight, pal: paletteFor(kit), lines });
        if (script) o.set({ direction: script.rtl ? "rtl" : "ltr", lineHeight: script.lineHeight } as Partial<Textbox>);
        // Low on the design, clear of its text and buttons when there's room.
        const clear = placeCaptions(o, cv, W, H);
        add(o);
        const where = clear ? "" : " They cover part of the design: drag them where you want them.";
        toast.success((lines.length ? `Captions added: ${lines.length} line${lines.length === 1 ? "" : "s"}. Change any line on the right.` : "Captions added. Add lines on the right.") + where, { duration: clear ? 4000 : 7000 });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't add the captions.");
      return;
    }
    bump();
    if (lines.length && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) timelineRef.current?.play(Math.max(0, lines[0].start - 0.1), Math.min(duration, lines[0].start + 4));
  };

  /** Seconds of footage heard in the ad: the used part of each clip whose sound is on. */
  const heardSeconds = () =>
    clipFrames()
      .filter((fr) => !fr.muted && (fr.volume ?? 1) > 0)
      .reduce((s, fr) => s + Math.max(0, Math.min(fr.clipEnd - fr.clipStart, duration - clipAt(fr))), 0);
  /** Auto captions: the saved design's footage, to speech-to-text, into the captions layer. Throws a message for the dialog. */
  const transcribe = async (language: string, provider: "auto" | CaptionProvider) => {
    previewRef.current?.exit();
    await save({ quiet: true });
    if (statusRef.current !== "saved") throw new Error("The design couldn't be saved, so its sound wasn't sent. Try again.");
    const r = await api.transcribeDesign(designId, { language, provider });
    if (!r.lines.length) throw new Error(`No speech was heard in the footage (${r.credits} AI credit${r.credits === 1 ? "" : "s"} used). Check the clip's sound, or write the script.`);
    await applyCaptions(r.lines, r.language);
    toast.success(`Captions made from ${r.seconds} s of sound with ${r.provider === "deepgram" ? "Deepgram" : `Whisper${r.via ? ` on ${r.via === "groq" ? "Groq" : "OpenAI"}` : ""}`} (${r.credits} AI credit${r.credits === 1 ? "" : "s"}). Check the wording.`, { duration: 6000 });
  };

  /** A brand end card (C20b): the last 2.5 seconds on the brand colour, with the logo and a line to act on. One undo step. */
  const addEndCard = async () => {
    const cv = c();
    previewRef.current?.exit();
    const LEN = 2.5;
    const next = clampDuration(duration + LEN);
    const t0 = Math.round((next - LEN) * 10) / 10;
    const pal = paletteFor(kit);
    setBusy("endcard");
    try {
      const headingFamily = kit?.headingFont ?? "Poppins";
      const weight = nearestWeight(headingFamily, 800);
      await loadFont(headingFamily, weight);
      let logo: FabricImage | null = null;
      if (kit?.logos[0]) {
        const img = await api.addDesignBrandLogo(designId, kit.logos[0].id);
        setUploads((u) => [img, ...u]);
        logo = await FabricImage.fromURL(img.url, { crossOrigin: "anonymous" });
        const s = fitScale(logo.width ?? 1, logo.height ?? 1, W * 0.42, H * 0.2, "contain");
        logo.set({ left: W / 2, top: H * 0.4, scaleX: s, scaleY: s, assetId: img.id, name: "End card logo", anim: cleanAnim({ in: "pop", at: t0 + 0.25, dur: 0.6 }, next) } as Partial<FabricImage>);
      }
      const panel = makeShape("rect", W, H, { fill: pal.primary, name: "End card" });
      panel.set({ left: W / 2, top: H / 2, anim: cleanAnim({ in: "fade", at: t0, dur: 0.4 }, next) } as Partial<FabricObject>);
      const line = new Textbox("Shop now at yourbrand.com", { left: W / 2, top: logo ? H * 0.6 : H / 2, width: W * 0.8, fontSize: Math.round(Math.min(W, H) * 0.07), fontWeight: weight, fontFamily: headingFamily, fill: pal.onPrimary, textAlign: "center", lineHeight: 1.15, name: "End card text", anim: cleanAnim({ in: "slide-up", at: t0 + 0.45, dur: 0.6 }, next) } as Partial<Textbox>);
      const h = history.current;
      h.quiet = true;
      try {
        cv.add(panel);
        if (logo) cv.add(logo);
        cv.add(line);
      } finally {
        h.quiet = false;
      }
      cv.setActiveObject(line);
      cv.requestRenderAll();
      if (next !== duration) setDuration(next);
      setVideoOpen(true);
      recordRef.current();
      bump();
      toast.success(next !== duration ? `End card added: the video is now ${next} s. Edit its text on the canvas.` : "End card added over the last 2.5 s. Edit its text on the canvas.");
      if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) timelineRef.current?.play(Math.max(0, t0 - 0.5));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't add the end card.");
    } finally {
      setBusy(null);
    }
  };

  /** Replace the canvas with a template (C19b): one undo step; the kit's first logo is copied into the design. */
  const applyTemplate = async (tpl: Template) => {
    const cv = c();
    if (cv.getObjects().length && !(await confirm({ title: `Use “${tpl.name}”?`, body: "It replaces everything on the canvas. You can undo it with Ctrl+Z.", confirmLabel: "Use template" }))) return;
    setGallery(false);
    setBusy("template");
    try {
      const els = tpl.build(aspectOf(W, H));
      let logo: DesignImage | null = null;
      if (kit?.logos[0] && els.some((e) => e.t === "logo")) {
        logo = await api.addDesignBrandLogo(designId, kit.logos[0].id);
        setUploads((u) => [logo!, ...u]);
      }
      const fonts = fontsFor(tpl, kit);
      await loadTemplateFonts(els, fonts);
      const h = history.current;
      h.quiet = true;
      try {
        cv.discardActiveObject();
        cv.getObjects().forEach((o) => cv.remove(o));
        await renderTemplate(cv, els, { W, H, pal: paletteFor(kit), fonts, logo, tplId: tpl.id });
        // A video design: the template arrives with its animation (C20a).
        if (motionRef.current && videoOpen) applyTemplateMotion(cv, tpl, els, motionRef.current.duration);
      } finally {
        h.quiet = false;
      }
      cv.requestRenderAll();
      recordRef.current();
      bump();
      if (motionRef.current && videoOpen && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) timelineRef.current?.play(0);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't use that template.");
    } finally {
      setBusy(null);
    }
  };

  /** C19c: write every text box with AI (one undo step); template buttons re-fit around their new label. */
  const writeWithAi = async (source: { campaignId?: string; brief?: string }) => {
    const cv = c();
    const { fields, byId } = collectCopyFields(cv);
    if (!fields.length) return void toast.error("There's no text on the design to write.");
    try {
      const r = await api.writeDesignCopy({ designId, ...source, fields });
      const h = history.current;
      h.quiet = true;
      let changed = 0;
      try {
        for (const f of r.fields) {
          const t = byId.get(f.id);
          if (!t || !f.text || f.text === t.text) continue;
          t.set({ text: f.text });
          t.initDimensions();
          changed++;
          // A template button: the label's width, then the pill around it.
          const slot = (t as Textbox & { slot?: string }).slot;
          if (slot?.endsWith("|label")) {
            const rect = cv.getObjects().find((o) => (o as FabricObject & { slot?: string }).slot === slot.replace(/\|label$/, "|button"));
            t.set({ width: W });
            const tw = Math.ceil(t.calcTextWidth()) + 4;
            t.set({ width: tw });
            t.initDimensions();
            if (rect) {
              rect.set({ width: (tw + (t.fontSize ?? 40) * 1.35 * 2) / (rect.scaleX || 1) });
              rect.setCoords();
            }
          }
          t.setCoords();
        }
      } finally {
        h.quiet = false;
      }
      cv.requestRenderAll();
      recordRef.current();
      bump();
      toast.success(changed ? `Wrote ${changed} text box${changed === 1 ? "" : "es"}. Ctrl+Z puts the old text back.` : "The AI kept the current text.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't write the text.");
      throw err;
    }
  };

  /** Start over on the same design: everything off the canvas, white background; one undo step brings it back. */
  const clearCanvas = async () => {
    const cv = c();
    if (!cv.getObjects().length && (cv.backgroundColor === "#ffffff" || !cv.backgroundColor)) return void toast("The canvas is already empty.");
    if (!(await confirm({ title: "Clear the canvas?", body: "Everything on this design is removed and the background turns white. Ctrl+Z brings it back. Your uploads stay in Your uploads.", confirmLabel: "Clear canvas", danger: true }))) return;
    const h = history.current;
    h.quiet = true;
    try {
      cv.discardActiveObject();
      cv.getObjects().forEach((o) => cv.remove(o));
      cv.backgroundColor = "#ffffff";
    } finally {
      h.quiet = false;
    }
    cv.requestRenderAll();
    recordRef.current();
    bump();
  };

  const runCheck = () => {
    previewRef.current?.exit();
    c().discardActiveObject();
    setFindings(checkDesign(c(), W, H, { kitHasLogo: Boolean(kit?.logos.length) }));
  };

  /** One-click resize (C19b): this design laid out in another size, saved as a new design with its own copies of the images. */
  const makeVersion = async (s: AdSize) => {
    const cv = c();
    previewRef.current?.exit();
    cv.discardActiveObject();
    const source = cv.toObject(EXTRA_PROPS) as Record<string, unknown>;
    const { data, preview } = await resizeDesign(source, { W, H }, { W: s.W, H: s.H }, kit);
    const base = name.trim().replace(/ · (Square|Landscape|Story)$/, "") || "Untitled design";
    // A video stays a video: the new size keeps the length (layers keep their animation, except ones a template draws again).
    const d = await api.copyDesign(designId, { name: `${base} · ${s.suffix}`, width: s.W, height: s.H, data: { ...data, ...(motionRef.current ? { motion: motionRef.current } : {}) } });
    await api.saveDesignPreview(d.id, preview).catch(() => undefined);
    return { id: d.id, preview: URL.createObjectURL(preview) };
  };

  /** A brand-kit logo: copied into the design (so it stays even if the kit changes), placed near the top. */
  const placeBrandLogo = async (logo: DesignImage) => {
    try {
      const img = await api.addDesignBrandLogo(designId, logo.id);
      setUploads((u) => [img, ...u]);
      await placeImage(img, "logo");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't add the logo.");
    }
  };

  /** A brand colour: text colour or shape fill of the selection; the background when nothing is selected. */
  const applyBrandColor = (hex: string) => {
    const o = c().getActiveObject();
    if (!o) return setBackgroundColor(hex);
    if (isFrame(o) || o.type === "image") return void toast("Select text or a shape to colour it, or click empty space to colour the background.");
    if (o.type === "activeselection") {
      (o as unknown as { getObjects: () => FabricObject[] }).getObjects().forEach((x) => !isFrame(x) && x.type !== "image" && x.set({ fill: hex }));
      c().requestRenderAll();
      recordRef.current();
      bump();
      return;
    }
    change({ fill: hex });
  };

  const addFromCreative = async (creativeId: string, mode: "image" | "background" = "image") => {
    setPicker(false);
    setBusy("upload");
    setIncoming({ stage: "preparing", share: 1 });
    try {
      const img = await api.importDesignImage(designId, creativeId);
      setUploads((u) => [img, ...u]);
      setIncoming({ stage: "adding", share: 1 });
      await placeImage(img, mode);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't add that image.");
    } finally {
      setBusy(null);
      setIncoming(null);
    }
  };

  /** `final` false while dragging in the colour picker: preview only, one undo step when it's let go. */
  const setBackgroundColor = (color: string, final = true) => {
    c().backgroundColor = color;
    c().requestRenderAll();
    if (!final) return;
    recordRef.current();
    bump();
  };

  const change = (props: Record<string, unknown>, final = true) => {
    const o = c().getActiveObject();
    if (!o) return;
    o.set(props);
    if (o instanceof Textbox) o.initDimensions();
    o.setCoords();
    c().requestRenderAll();
    if (!final) return;
    recordRef.current();
    bump();
  };

  const setFont = async (family: string) => {
    const o = c().getActiveObject() as TextObj | undefined;
    if (!o) return;
    await loadFont(family, o.fontWeight ?? 400, o.fontStyle === "italic");
    change({ fontFamily: family });
  };

  const toggleBullets = () => {
    const o = c().getActiveObject() as TextObj | undefined;
    if (!o) return;
    const lines = (o.text ?? "").split("\n");
    const on = lines.every((l) => l.startsWith("• "));
    change({ text: lines.map((l) => (on ? l.replace(/^• /, "") : `• ${l.replace(/^• /, "")}`)).join("\n") });
  };

  const toggleCase = () => {
    const o = c().getActiveObject() as TextObj | undefined;
    if (!o) return;
    const t = o.text ?? "";
    change({ text: t === t.toUpperCase() ? t.toLowerCase().replace(/(^|[.!?]\s+|\n)(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase()) : t.toUpperCase() });
  };

  const removeSelected = () => {
    const sel = c().getActiveObjects();
    if (!sel.length) return;
    c().discardActiveObject();
    sel.forEach((o) => c().remove(o));
    c().requestRenderAll();
  };

  const duplicate = async () => {
    const o = c().getActiveObject() as Obj | undefined;
    if (!o || o.type?.toLowerCase() === "activeselection") return;
    const copy = (await o.clone(["assetId", "name", "locked", "anim"])) as Obj;
    copy.set({ left: (o.left ?? 0) + 24, top: (o.top ?? 0) + 24 });
    if (isLocked(copy)) setLocked(copy, false);
    add(copy);
  };

  const toggleLock = (o: Obj | null = selected) => {
    if (!o) return;
    setLocked(o, !isLocked(o));
    c().requestRenderAll();
    recordRef.current();
    bump();
  };

  const toggleVisible = (o: Obj) => {
    o.set({ visible: !o.visible });
    if (!o.visible && c().getActiveObject() === o) c().discardActiveObject();
    c().requestRenderAll();
    recordRef.current();
    bump();
  };

  const order = (dir: "up" | "down" | "front" | "back", o: Obj | null = selected) => {
    if (!o) return;
    if (dir === "up") c().bringObjectForward(o);
    if (dir === "down") c().sendObjectBackwards(o);
    if (dir === "front") c().bringObjectToFront(o);
    if (dir === "back") c().sendObjectToBack(o);
    c().requestRenderAll();
    recordRef.current();
  };

  const align = (a: Align) => {
    const o = c().getActiveObject();
    if (!o) return;
    alignTo(o, a, W, H);
    c().requestRenderAll();
    recordRef.current();
  };

  const nudge = (dx: number, dy: number) => {
    const o = c().getActiveObject();
    if (!o || isLocked(o)) return;
    o.set({ left: (o.left ?? 0) + dx, top: (o.top ?? 0) + dy });
    o.setCoords();
    c().requestRenderAll();
    recordRef.current();
  };

  const step = async (dir: -1 | 1) => {
    const h = history.current;
    const to = h.at + dir;
    if (to < 0 || to >= h.stack.length) return;
    previewRef.current?.exit();
    c().discardActiveObject();
    try {
      const snap = JSON.parse(h.stack[to]) as Record<string, unknown> & { motion?: DocMotion | null };
      await loadJson(snap);
      // Undo / redo also restores the video's length (a still design has none).
      if (snap.motion !== undefined && JSON.stringify(snap.motion) !== JSON.stringify(motionRef.current)) {
        motionRef.current = snap.motion ?? null;
        setMotionState(snap.motion ?? null);
      }
    } catch {
      // Couldn't restore that step (e.g. an image didn't load): keep what's on the canvas.
      await loadJson(JSON.parse(h.stack[h.at])).catch(() => undefined);
      toast.error("Couldn't undo that step. Your design is unchanged.");
      return;
    }
    h.at = to;
    setCanUndo(h.at > 0);
    setCanRedo(h.at < h.stack.length - 1);
    setSelected(null);
    setVideoStale(true);
    setStatus("dirty");
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void saveRef.current({ quiet: true }), 2500);
  };

  const changeSize = async (w: number, h: number) => {
    if (w === W && h === H) return;
    setSize({ width: w, height: h });
    toast("Size changed. Layers keep their place; move them to fit the new shape.", { icon: "↔️" });
    setStatus("dirty");
    setTimeout(() => void saveRef.current({ quiet: true }), 300);
  };

  const exportPng = () => {
    previewRef.current?.exit();
    c().discardActiveObject();
    c().requestRenderAll();
    return c().toDataURL({ format: "png", multiplier: 1 / c().getZoom(), enableRetinaScaling: false });
  };

  const download = () => {
    const a = document.createElement("a");
    a.href = exportPng();
    a.download = `${(name.trim() || "design").replace(/[^\w-]+/g, "-")}-${W}x${H}.png`;
    a.click();
  };

  /** The finished video becomes the design's Creative (a video ad), uploaded to Meta when connected. */
  const exportVideo = async () => {
    setBusy("export");
    try {
      const r = await api.exportDesignVideo(designId);
      if (r.metaUploaded) toast.success("Video saved to Creatives, and uploaded to Meta: ready to publish.");
      else if (r.metaError) toast(`Video saved to Creatives. Meta didn't take it yet (${r.metaError}); it uploads when you publish.`, { icon: "⚠️", duration: 7000 });
      else toast.success("Video saved to Creatives.");
      keptRef.current = true;
      setDoc((d) => (d ? { ...d, creativeId: r.creativeId, kept: true } : d));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't save the video to Creatives.");
    } finally {
      setBusy(null);
    }
  };

  const toCreatives = async () => {
    // A design with animation is saved as a video ad: the current video if it's up to date, else a new one first.
    if ((c().getObjects() as Obj[]).some((o) => cleanAnim(o.anim, duration) || (isFrame(o) && o.clip) || (isCaptions(o) && o.captions.length > 0))) {
      if (video?.status === "done" && !videoStale && statusRef.current === "saved") return exportVideo();
      setBusy("export");
      exportAfter.current = true;
      if (video?.status === "queued" || video?.status === "rendering") return;
      const started = await makeVideo();
      if (!started) {
        exportAfter.current = false;
        setBusy(null);
      }
      return;
    }
    setBusy("export");
    try {
      await save({ quiet: true });
      const r = await api.exportDesign(designId, await dataUrlToBlob(exportPng()));
      if (r.metaUploaded) toast.success("Saved to Creatives, and uploaded to Meta: ready to publish.");
      else if (r.metaError) toast(`Saved to Creatives. Meta didn't take the image yet (${r.metaError}); it uploads when you publish.`, { icon: "⚠️", duration: 7000 });
      else toast.success("Saved to Creatives.");
      keptRef.current = true;
      setDoc((d) => (d ? { ...d, creativeId: r.creativeId, kept: true } : d));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't save to Creatives.");
    } finally {
      setBusy(null);
    }
  };

  /* ── video (C20a) ────────────────────────────────────────────────────── */
  /** A change that isn't on the canvas (the video's length): save soon. */
  const touch = () => {
    if (!canEdit) return;
    setVideoStale(true);
    setStatus("dirty");
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void saveRef.current({ quiet: true }), 2500);
  };

  const setDuration = (seconds: number) => {
    previewRef.current?.exit();
    const m = { duration: clampDuration(seconds) };
    motionRef.current = m;
    setMotionState(m);
    // Times past the new end move inside it.
    (canvasRef.current?.getObjects() as Obj[] | undefined)?.forEach((o) => o.anim && o.set({ anim: cleanAnim(o.anim, m.duration) ?? undefined } as Partial<FabricObject>));
    touch();
  };

  const toggleVideo = () => {
    if (videoOpen) {
      previewRef.current?.exit();
      return setVideoOpen(false);
    }
    // Opening the timeline for the first time makes this a video design (8 seconds to start with).
    if (!motionRef.current && canEdit) setDuration(DEFAULT_DURATION);
    setVideoOpen(true);
  };

  /** Change one layer's animation (null takes it off). `final` false while dragging on the timeline. */
  const setAnim = (o: Obj, patch: Partial<Anim> | null, final = true) => {
    previewRef.current?.exit();
    const next = patch ? cleanAnim({ ...(o.anim ?? {}), ...patch }, duration) : null;
    o.set({ anim: next ?? undefined } as Partial<FabricObject>);
    if (final) recordRef.current();
    bump();
  };

  /** Play the part of a layer's animation that was just changed. */
  const showAnim = (o: Obj, part: "in" | "hold" | "out") => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const a = cleanAnim(o.anim, duration);
    if (!a) return;
    const at = a.at ?? 0;
    if (part === "in" && a.in !== "none") timelineRef.current?.play(Math.max(0, at - 0.15), Math.min(duration, at + (a.dur ?? 0.6) + 0.5));
    else if (part === "out" && a.out !== "none" && a.outAt != null) timelineRef.current?.play(Math.max(0, a.outAt - (a.outDur ?? 0.4) - 0.4), Math.min(duration, a.outAt + 0.2));
    else if (part === "hold" && a.hold !== "none") timelineRef.current?.play(Math.max(0, at), Math.min(duration, at + 3));
  };

  /** "Animate for me": every layer gets a fitting animation (one undo step), then it plays. */
  const animateAll = () => {
    const cv = c();
    previewRef.current?.exit();
    const plan = autoAnimate(cv, W, H, duration);
    // Parts of a template move the way that template is meant to; everything else by what it is and where it sits.
    const slot = (cv.getObjects() as (Obj & { slot?: string })[]).find((o) => typeof o.slot === "string")?.slot;
    const tpl = slot ? TEMPLATES.find((x) => x.id === slot.split("|")[0]) : undefined;
    if (tpl) {
      const kept = new Map((cv.getObjects() as Obj[]).map((o) => [o, o.anim] as const));
      applyTemplateMotion(cv, tpl, tpl.build(aspectOf(W, H)), duration);
      for (const o of cv.getObjects() as (Obj & { slot?: string })[]) {
        if (o.slot?.startsWith(`${tpl.id}|`)) plan.set(o, o.anim ?? null);
        o.set({ anim: kept.get(o) ?? undefined } as Partial<FabricObject>);
      }
    }
    let count = 0;
    plan.forEach((anim, o) => {
      o.set({ anim: anim ?? undefined } as Partial<FabricObject>);
      if (anim) count++;
    });
    recordRef.current();
    bump();
    if (!count) return void toast("There's nothing to animate yet. Add text, an image or a shape.");
    toast.success(`Animated ${count} layer${count === 1 ? "" : "s"}. Ctrl+Z puts it back.`);
    timelineRef.current?.play(0);
  };

  const clearAnims = () => {
    previewRef.current?.exit();
    (c().getObjects() as Obj[]).forEach((o) => o.anim && o.set({ anim: undefined } as Partial<FabricObject>));
    recordRef.current();
    bump();
    toast("Animation removed from every layer. Ctrl+Z puts it back.");
  };

  /** Render the saved design to an MP4 (in the background; the timeline shows progress). */
  const makeVideo = async () => {
    if (!canEdit || making) return false;
    setMaking(true);
    try {
      previewRef.current?.exit();
      if (!motionRef.current) {
        motionRef.current = { duration: DEFAULT_DURATION };
        setMotionState(motionRef.current);
      }
      await save({ quiet: true, keep: true });
      if (statusRef.current !== "saved") throw new Error("The design couldn't be saved, so the video wasn't started. Try again.");
      const r = await api.startDesignVideo(designId);
      pollFails.current = 0;
      setVideoStale(false);
      setVideo(r.render);
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't start the video.");
      return false;
    } finally {
      setMaking(false);
    }
  };

  // Follow a render until it's done (a reload picks it up again).
  useEffect(() => {
    if (!video || (video.status !== "queued" && video.status !== "rendering")) return;
    let live = true;
    const timer = setTimeout(async () => {
      try {
        const r = await api.getDesignVideo(designId);
        if (!live) return;
        pollFails.current = 0;
        const wanted = exportAfter.current;
        if (r.render?.status === "done") {
          if (wanted) {
            exportAfter.current = false;
            void exportVideo();
          } else {
            toast.success("Your video is ready.");
            setWatching(true);
          }
        } else if (r.render?.status === "failed" || !r.render) {
          if (r.render) toast.error(r.render.error ?? "The video couldn't be made. Try again.", { duration: 7000 });
          if (wanted) {
            exportAfter.current = false;
            setBusy(null);
          }
        }
        setVideo(r.render);
      } catch {
        if (!live) return;
        // The connection dropped: keep asking for a while, then say so (the render itself carries on).
        if (++pollFails.current > 20) {
          toast.error("Lost touch with the server while making the video. Reload the page to see it.", { duration: 8000 });
          setVideo(null);
          if (exportAfter.current) {
            exportAfter.current = false;
            setBusy(null);
          }
        } else setVideo((v) => (v ? { ...v } : v));
      }
    }, 1500);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-armed by each answer
  }, [video]);

  const remove = async () => {
    if (!(await confirm({ title: "Delete this design?", body: doc?.creativeId ? "The design, its ad in Creatives and its images are deleted. Ads already running on Meta aren't affected." : "The design and its images are deleted.", confirmLabel: "Delete", danger: true }))) return;
    try {
      await api.deleteDesign(designId);
      toast.success("Design deleted");
      router.push("/creatives");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't delete it.");
    }
  };

  /* ── keyboard ────────────────────────────────────────────────────────── */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      const cv = canvasRef.current;
      if (!cv) return;
      const editing = (cv.getActiveObject() as Textbox | undefined)?.isEditing;
      if (editing) return;
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      // Space plays / pauses the video; any other key ends a preview first.
      if (k === " " && videoOpen && !mod) {
        if (t?.tagName === "BUTTON" || t?.tagName === "A") return;
        e.preventDefault();
        return timelineRef.current?.toggle();
      }
      if (!t?.closest?.("[data-video-ui]")) previewRef.current?.exit();
      if (mod && k === "z") {
        e.preventDefault();
        void step(e.shiftKey ? 1 : -1);
      } else if (mod && k === "y") {
        e.preventDefault();
        void step(1);
      } else if (mod && k === "d") {
        e.preventDefault();
        void duplicate();
      } else if (mod && k === "s") {
        e.preventDefault();
        void save({ preview: true, keep: true });
      } else if (k === "delete" || k === "backspace") {
        if (cv.getActiveObject()) {
          e.preventDefault();
          removeSelected();
        }
      } else if (k === "escape") {
        if (adjustRef.current) return stopAdjust();
        cv.discardActiveObject();
        cv.requestRenderAll();
      } else if (k.startsWith("arrow")) {
        if (!cv.getActiveObject()) return;
        e.preventDefault();
        const d = e.shiftKey ? 10 : 1;
        nudge(k === "arrowleft" ? -d : k === "arrowright" ? d : 0, k === "arrowup" ? -d : k === "arrowdown" ? d : 0);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  /* ── render ──────────────────────────────────────────────────────────── */
  const sel = selected;
  const kind = sel?.type?.toLowerCase() ?? "";
  const isText = kind === "textbox" || kind === "i-text" || kind === "text";
  const isImage = kind === "image";
  const fr = isFrame(sel) ? sel : null;
  const capSel = isCaptions(sel) ? sel : null;
  const isShape = ["rect", "circle", "ellipse", "line", "polygon", "path", "triangle"].includes(kind);
  const t = sel as TextObj | null;
  const statusText = useMemo(() => ({ saved: "All changes saved", dirty: "Unsaved changes", saving: "Saving…", error: "Not saved: try again", conflict: "Changed elsewhere: reload" })[status], [status]);
  const bgColor = typeof canvasRef.current?.backgroundColor === "string" ? (canvasRef.current.backgroundColor as string) : "#ffffff";

  if (narrow) {
    return (
      <div className="flex flex-col items-center gap-3 px-6 py-16 text-center">
        <Smartphone size={28} className="text-ink-3" aria-hidden="true" />
        <h1 className="m-0 text-lg font-semibold">Open on a computer to edit</h1>
        <p className="m-0 max-w-[360px] text-sm text-ink-2">The ad editor needs a bigger screen. Your design is saved and waiting.</p>
        <Link href="/creatives" className="text-sm font-semibold text-brand no-underline">
          Back to Creatives
        </Link>
      </div>
    );
  }
  if (loadError) {
    return (
      <div className="flex flex-col items-center gap-3 px-6 py-16 text-center">
        <h1 className="m-0 text-lg font-semibold">This design didn&apos;t load</h1>
        <p className="m-0 text-sm text-ink-2">{loadError}</p>
        <Link href="/creatives" className="text-sm font-semibold text-brand no-underline">
          Back to Creatives
        </Link>
      </div>
    );
  }

  return (
    <BrandColors.Provider value={kit?.colors ?? EMPTY_COLORS}>
    <div
      ref={rootRef}
      className="flex min-h-[520px] flex-col overflow-hidden"
      style={{ height: height ?? "calc(100vh - 64px)" }}
      // A video preview ends (the design back as it was) the moment anything but the video controls is touched.
      onPointerDownCapture={(e) => !(e.target as HTMLElement).closest?.("[data-video-ui]") && previewRef.current?.exit()}
    >
      {/* Top bar: one line, fixed height (nothing in it may change the canvas size) */}
      <div className="flex h-[52px] flex-none items-center gap-2 overflow-hidden border-b border-line bg-surface px-3">
        <Link href="/creatives" className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-ink-2 hover:bg-surface-2 hover:text-ink" aria-label="Back to Creatives">
          <ArrowLeft size={18} />
        </Link>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => doc && name.trim() !== doc.name && void save({ quiet: true })}
          aria-label="Design name"
          maxLength={120}
          disabled={!canEdit}
          className="h-8 w-[clamp(120px,16vw,240px)] min-w-0 rounded-ctl border border-transparent bg-transparent px-2 text-[15px] font-semibold text-ink outline-none hover:border-line focus:border-brand"
        />
        <select value={`${W}x${H}`} onChange={(e) => void changeSize(Number(e.target.value.split("x")[0]), Number(e.target.value.split("x")[1]))} aria-label="Ad size" disabled={!canEdit} className={field}>
          {SIZES.map((s) => (
            <option key={`${s.width}x${s.height}`} value={`${s.width}x${s.height}`}>
              {s.label} · {s.width}×{s.height}
            </option>
          ))}
        </select>
        <span className="mx-1 h-5 w-px bg-line" aria-hidden="true" />
        <ToolButton label="Undo (Ctrl+Z)" onClick={() => void step(-1)} disabled={!canUndo}>
          <Undo2 size={16} />
        </ToolButton>
        <ToolButton label="Redo (Ctrl+Shift+Z)" onClick={() => void step(1)} disabled={!canRedo}>
          <Redo2 size={16} />
        </ToolButton>
        {vertical && (
          <ToolButton label="Show Stories and Reels safe zone" active={safeZone} onClick={() => setSafeZone((v) => !v)}>
            <Smartphone size={16} />
          </ToolButton>
        )}
        <span className="w-10 text-xs tabular-nums text-ink-3">{Math.round(zoom * 100)}%</span>
        <span className="min-w-0 flex-1" />
        {status === "conflict" && (
          <Button variant="secondary" size="sm" onClick={() => window.location.reload()}>
            Reload
          </Button>
        )}
        <span className={cn("hidden w-[118px] truncate text-right text-xs min-[1200px]:inline", status === "error" || status === "conflict" ? "text-neg" : "text-ink-3")} aria-live="polite" title={canEdit ? statusText : "View only"}>
          {canEdit ? statusText : "View only"}
        </span>
        <Button variant={videoOpen ? "soft" : "ghost"} size="sm" icon={<Film size={15} />} disabled={!doc} aria-pressed={videoOpen} title="Turn this ad into a video: animate its layers" onClick={toggleVideo}>
          <span className="hidden min-[1280px]:inline">Video</span>
        </Button>
        <IconButton label="Download PNG" size={32} onClick={download} disabled={!doc}>
          <Download size={16} />
        </IconButton>
        {canEdit && (
          <>
            <Button variant="ghost" size="sm" icon={<ShieldCheck size={15} />} disabled={!doc} title="Check text size, contrast, edges and safe zones" onClick={runCheck}>
              Check
            </Button>
            <Button
              variant="ghost"
              size="sm"
              icon={<Scaling size={15} />}
              disabled={!doc}
              title="Get this ad in the other sizes"
              onClick={async () => {
                // The original counts as saved before versions are made from it.
                await save({ keep: true, quiet: true });
                setResizing(true);
              }}
            >
              Resize
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={async () => {
                setManualSave(true);
                await save({ preview: true, keep: true });
                setManualSave(false);
              }}
              loading={manualSave}
              disabled={!doc}
            >
              Save draft
            </Button>
            <Button variant="primary" size="sm" onClick={() => void toCreatives()} loading={busy === "export"} disabled={!doc}>
              Save to Creatives
            </Button>
            <Menu align="end" width={200} trigger={(p) => <IconButton {...p} label="More" size={32}><MoreHorizontal size={16} /></IconButton>}>
              {(close) => (
                <>
                  <MenuItem icon={<Eraser size={15} />} onSelect={() => (close(), void clearCanvas())}>
                    Clear canvas
                  </MenuItem>
                  <MenuItem icon={<Trash2 size={15} />} onSelect={() => (close(), void remove())}>
                    Delete design
                  </MenuItem>
                </>
              )}
            </Menu>
          </>
        )}
      </div>

      <div className="flex min-h-0 flex-1">
        {/* Left: add */}
        <aside className="w-[232px] flex-none overflow-y-auto border-r border-line bg-surface" aria-label="Add to the design">
          <Section title="Templates">
            <PanelButton icon={<LayoutTemplate size={16} />} label={busy === "template" ? "Applying…" : "Browse templates"} onClick={() => setGallery(true)} disabled={!doc || !canEdit || busy === "template"} />
          </Section>
          <Section title={kitOwner === "Shared" ? "Brand kit" : `Brand · ${kitOwner}`}>
            <BrandPanel kit={kit} owner={kitOwner} canEdit={Boolean(doc) && canEdit} onKit={setKit} onPlaceLogo={placeBrandLogo} onApplyColor={applyBrandColor} />
          </Section>
          <Section title="Text">
            <PanelButton icon={<Heading1 size={16} />} label="Add a heading" onClick={() => void addText("heading")} disabled={!doc || !canEdit} />
            <PanelButton icon={<Type size={16} />} label="Add a subheading" onClick={() => void addText("subheading")} disabled={!doc || !canEdit} />
            <PanelButton icon={<Type size={14} />} label="Add body text" onClick={() => void addText("body")} disabled={!doc || !canEdit} />
            <PanelButton icon={<Sparkles size={16} />} label="Write the text with AI" onClick={() => setWriting(true)} disabled={!doc || !canEdit} />
            {videoOpen && <PanelButton icon={<CaptionsIcon size={16} />} label={layers.some(isCaptions) ? "Edit captions" : "Add captions"} onClick={openCaptions} disabled={!doc || !canEdit} />}
          </Section>
          <Section title="Images and video">
            <PanelButton icon={<ImageIcon size={16} />} label={busy === "upload" ? "Adding…" : "Upload image"} onClick={() => fileRef.current?.click()} disabled={!doc || !canEdit || busy === "upload"} />
            <PanelButton icon={<Images size={16} />} label="From Creatives" onClick={() => setPicker(true)} disabled={!doc || !canEdit || busy === "upload"} />
            <PanelButton icon={<Film size={16} />} label={busy === "upload" && incoming?.video ? "Adding…" : clipFrames().length ? "Add another video clip" : "Upload video"} onClick={() => ((clipTarget.current = null), clipFileRef.current?.click())} disabled={!doc || !canEdit || busy === "upload"} />
            <input ref={clipFileRef} type="file" accept={CLIP_TYPES} className="hidden" onChange={(e) => { const to = clipTarget.current; clipTarget.current = null; void uploadClip(e.target.files?.[0], to?.into ?? null, to?.after ?? null); e.target.value = ""; }} />
            <PanelButton icon={<Images size={16} />} label="Video from Creatives" onClick={() => ((clipTarget.current = null), setVideoPicker(true))} disabled={!doc || !canEdit || busy === "upload"} />
            {videoOpen && <PanelButton icon={<LayoutTemplate size={16} />} label={busy === "endcard" ? "Adding…" : "Add a brand end card"} onClick={() => void addEndCard()} disabled={!doc || !canEdit || busy !== null} />}
            <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp,image/gif" className="hidden" onChange={(e) => { void upload(e.target.files?.[0], "image"); e.target.value = ""; }} />
            {uploads.length > 0 && (
              <div className="flex flex-col gap-1.5 pt-1">
                <span className="text-[11px] font-medium text-ink-3">Your uploads · click to add again</span>
                <div className="grid grid-cols-3 gap-1.5">
                  {uploads.slice(0, 12).map((u) => (
                    <button key={u.id} type="button" title="Add to the design (into the selected frame, if one is selected)" onClick={() => void placeImage(u, "image")} disabled={!canEdit} className="overflow-hidden rounded-md border border-line bg-surface-2 hover:border-brand">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={u.url} alt="" loading="lazy" className="aspect-square w-full object-cover" />
                    </button>
                  ))}
                </div>
              </div>
            )}
            {clips.length > 0 && (
              <div className="flex flex-col gap-1.5 pt-1">
                <span className="text-[11px] font-medium text-ink-3">Your videos · click to add again</span>
                <div className="grid grid-cols-3 gap-1.5">
                  {clips.slice(0, 12).map((v) => (
                    <button key={v.id} type="button" title="Add to the design (into the selected frame, or after the last clip)" onClick={() => void reuseClip(v)} disabled={!canEdit || busy === "upload"} className="relative overflow-hidden rounded-md border border-line bg-surface-2 hover:border-brand">
                      {/* The first frame as the picture; nothing plays or downloads beyond what that needs. */}
                      <video src={`${v.url}#t=0.1`} muted playsInline preload="metadata" className="pointer-events-none aspect-square w-full object-cover" aria-hidden="true" />
                      <span className="absolute bottom-0.5 right-0.5 rounded bg-black/65 px-1 text-[10px] font-medium tabular-nums text-white">{Math.round(v.durationMs / 1000)}s</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </Section>
          <Section title="Shapes">
            <div className="grid grid-cols-5 gap-1">
              {SHAPES.map((s) => (
                <ToolButton key={s.kind} label={s.label} onClick={() => addShape(s.kind)} disabled={!doc || !canEdit}>
                  <ShapeIcon kind={s.kind} size={20} />
                </ToolButton>
              ))}
            </div>
          </Section>
          <Section title="Frames">
            <div className="grid grid-cols-5 gap-1">
              {FRAME_SHAPES.map((s) => (
                <ToolButton key={s.kind} label={`${s.label} frame`} onClick={() => addFrame(s.kind)} disabled={!doc || !canEdit}>
                  <span className="relative inline-flex">
                    <ShapeIcon kind={s.kind} size={20} />
                    <ImageIcon size={9} className="absolute -bottom-0.5 -right-1 rounded-sm bg-surface text-ink-2" aria-hidden="true" />
                  </span>
                </ToolButton>
              ))}
            </div>
            <p className="m-0 text-[11px] text-ink-3">Add a frame, then drag an image onto it (or drop an image or video file). Resizing the frame never squashes the photo; double-click to move the photo inside.</p>
          </Section>
          <Section title="Background">
            <div className="flex flex-wrap gap-1.5">
              {SWATCHES.map((s) => (
                <button key={s} type="button" aria-label={`Background ${s}`} onClick={() => setBackgroundColor(s)} disabled={!doc || !canEdit} className={cn("h-7 w-7 rounded-full border border-line-2", bgColor.toLowerCase() === s && "ring-2 ring-brand ring-offset-1")} style={{ background: s }} />
              ))}
              <ColorPicker value={bgColor} label="Background colour (any colour and opacity)" onChange={setBackgroundColor} disabled={!doc || !canEdit} />
            </div>
            <PanelButton icon={<Wallpaper size={16} />} label="Background image" onClick={() => bgFileRef.current?.click()} disabled={!doc || !canEdit || busy === "upload"} />
            <input ref={bgFileRef} type="file" accept="image/jpeg,image/png,image/webp" className="hidden" onChange={(e) => { void upload(e.target.files?.[0], "background"); e.target.value = ""; }} />
          </Section>
        </aside>

        {/* Centre: toolbar + canvas */}
        <div className="flex min-w-0 flex-1 flex-col bg-bg">
          <div className="flex h-[48px] flex-none items-center gap-1 overflow-x-auto overflow-y-hidden whitespace-nowrap border-b border-line bg-surface px-3 [scrollbar-width:thin]" role="toolbar" aria-label="Selected layer">
            {!sel ? (
              <span className="px-1 text-xs text-ink-3">Select a layer to edit it. Drag to move; corners resize; the top handle rotates.</span>
            ) : (
              <>
                {isText && t && (
                  <>
                    <select value={t.fontFamily as string} onChange={(e) => void setFont(e.target.value)} aria-label="Font" className={cn(field, "w-[150px]")}>
                      {FONTS.map((f) => (
                        <option key={f.family} value={f.family}>
                          {f.family}
                        </option>
                      ))}
                    </select>
                    <input type="number" min={8} max={600} value={Math.round(t.fontSize ?? 40)} onChange={(e) => change({ fontSize: Math.max(8, Math.min(600, Number(e.target.value) || 8)) })} aria-label="Font size" className={cn(field, "w-[64px] tabular-nums")} />
                    <ColorPicker value={typeof t.fill === "string" ? t.fill : "#111827"} label="Text colour" onChange={(col, final) => change({ fill: col }, final)} />
                    <ToolButton label="Bold" active={Number(t.fontWeight) >= 600 || t.fontWeight === "bold"} onClick={async () => { const next = Number(t.fontWeight) >= 600 || t.fontWeight === "bold" ? 400 : 700; await loadFont(t.fontFamily as string, next, t.fontStyle === "italic"); change({ fontWeight: next }); }}><Bold size={15} /></ToolButton>
                    <ToolButton label="Italic" active={t.fontStyle === "italic"} onClick={async () => { await loadFont(t.fontFamily as string, t.fontWeight ?? 400, t.fontStyle !== "italic"); change({ fontStyle: t.fontStyle === "italic" ? "normal" : "italic" }); }}><Italic size={15} /></ToolButton>
                    <ToolButton label="Underline" active={Boolean(t.underline)} onClick={() => change({ underline: !t.underline })}><Underline size={15} /></ToolButton>
                    <ToolButton label="Strikethrough" active={Boolean(t.linethrough)} onClick={() => change({ linethrough: !t.linethrough })}><Strikethrough size={15} /></ToolButton>
                    <ToolButton label="Upper / sentence case" onClick={toggleCase}><span className="text-[12px] font-semibold">Aa</span></ToolButton>
                    <ToolButton label="Align left" active={t.textAlign === "left"} onClick={() => change({ textAlign: "left" })}><AlignLeft size={15} /></ToolButton>
                    <ToolButton label="Align centre" active={t.textAlign === "center"} onClick={() => change({ textAlign: "center" })}><AlignCenter size={15} /></ToolButton>
                    <ToolButton label="Align right" active={t.textAlign === "right"} onClick={() => change({ textAlign: "right" })}><AlignRight size={15} /></ToolButton>
                    <ToolButton label="Bullet list" active={(t.text ?? "").split("\n").every((l) => l.startsWith("• "))} onClick={toggleBullets}><List size={15} /></ToolButton>
                    <label className="flex items-center gap-1 px-1 text-[11px] text-ink-3" title="Letter spacing">
                      Spacing
                      <input type="range" min={-50} max={400} step={10} value={t.charSpacing ?? 0} onChange={(e) => change({ charSpacing: Number(e.target.value) })} className="w-[70px] accent-[#6448f2]" aria-label="Letter spacing" />
                    </label>
                    <label className="flex items-center gap-1 px-1 text-[11px] text-ink-3" title="Line height">
                      Lines
                      <input type="range" min={0.8} max={2.4} step={0.05} value={t.lineHeight ?? 1.16} onChange={(e) => change({ lineHeight: Number(e.target.value) })} className="w-[70px] accent-[#6448f2]" aria-label="Line height" />
                    </label>
                  </>
                )}
                {isShape && (
                  <>
                    {kind !== "line" && (
                      <ColorPicker value={typeof sel.fill === "string" ? sel.fill : "#6448f2"} label="Fill colour" onChange={(col, final) => change({ fill: col }, final)} />
                    )}
                    <ColorPicker kind="outline" value={typeof sel.stroke === "string" ? sel.stroke : ""} label="Outline colour" onChange={(col, final) => change({ stroke: col, strokeWidth: sel.strokeWidth || 4 }, final)} />
                    <input type="number" min={0} max={80} value={Math.round(sel.strokeWidth ?? 0)} onChange={(e) => change({ strokeWidth: Math.max(0, Number(e.target.value) || 0) })} aria-label="Outline width" title="Outline width" className={cn(field, "w-[56px] tabular-nums")} />
                    {kind === "rect" && (
                      <label className="flex items-center gap-1 px-1 text-[11px] text-ink-3" title="Corner radius">
                        Corners
                        <input type="range" min={0} max={Math.round(Math.min((sel as Rect).width ?? 100, (sel as Rect).height ?? 100) / 2)} value={(sel as Rect).rx ?? 0} onChange={(e) => change({ rx: Number(e.target.value), ry: Number(e.target.value) })} className="w-[80px] accent-[#6448f2]" aria-label="Corner radius" />
                      </label>
                    )}
                  </>
                )}
                {fr && (
                  <>
                    <Button variant="ghost" size="sm" icon={<ImageIcon size={15} />} onClick={() => fileRef.current?.click()} disabled={busy === "upload"}>
                      {fr.empty ? "Add image" : fr.clip ? "Use an image" : "Replace image"}
                    </Button>
                    <Button variant="ghost" size="sm" icon={<Film size={15} />} onClick={() => ((clipTarget.current = { into: fr }), clipFileRef.current?.click())} disabled={busy === "upload"}>
                      {fr.clip ? "Replace video" : "Add video"}
                    </Button>
                    <Button variant="ghost" size="sm" icon={<Images size={15} />} onClick={() => ((clipTarget.current = { into: fr }), setVideoPicker(true))} disabled={busy === "upload"} title="A video from Creatives, into this frame">
                      Video from Creatives
                    </Button>
                    <Button variant="ghost" size="sm" icon={<Images size={15} />} onClick={() => setPicker(true)} disabled={busy === "upload"}>
                      From Creatives
                    </Button>
                    {!fr.empty && (
                      <>
                        <ToolButton label={adjusting === fr ? "Done repositioning" : fr.clip ? "Reposition the video (or double-click the frame)" : "Reposition image (or double-click the frame)"} active={adjusting === fr} onClick={() => (adjusting === fr ? stopAdjust() : startAdjust(fr))}>
                          <Move size={15} />
                        </ToolButton>
                        <label className="flex items-center gap-1 px-1 text-[11px] text-ink-3" title="Zoom the photo inside the frame">
                          Zoom
                          <input type="range" min={1} max={3} step={0.05} value={fr.zoom} onChange={(e) => change({ zoom: Number(e.target.value), dirty: true })} className="w-[80px] accent-[#6448f2]" aria-label="Zoom the photo" />
                        </label>
                        <ToolButton label={fr.clip ? "Remove video (keep the frame)" : "Remove image (keep the frame)"} onClick={() => { stopAdjust(); fr.clearPhoto(); c().requestRenderAll(); recordRef.current(); bump(); }}>
                          <ImageOff size={15} />
                        </ToolButton>
                      </>
                    )}
                    <Menu
                      width={232}
                      trigger={(p) => (
                        <button type="button" {...p} className={cn("inline-flex h-8 items-center gap-1.5 rounded-lg px-2 text-[13px] font-medium text-ink-2 hover:bg-surface-2 hover:text-ink", p.className)}>
                          <ShapeIcon kind={fr.frame} size={15} />
                          Shape
                        </button>
                      )}
                    >
                      {(close) => (
                        <div className="grid grid-cols-4 gap-1 p-1">
                          {FRAME_SHAPES.map((s) => (
                            <button key={s.kind} type="button" title={s.label} aria-label={`Frame shape: ${s.label.toLowerCase()}`} onClick={() => (close(), change({ frame: s.kind, dirty: true }))} className={cn("flex h-12 items-center justify-center rounded-lg border text-ink-2 hover:border-brand hover:bg-brand-soft hover:text-brand-ink", fr.frame === s.kind ? "border-brand bg-brand-soft text-brand-ink" : "border-line")}>
                              <ShapeIcon kind={s.kind} size={24} />
                            </button>
                          ))}
                        </div>
                      )}
                    </Menu>
                    {adjusting === fr && <span className="px-1 text-[11px] font-medium text-brand-ink">Drag to move the photo · Esc when done</span>}
                  </>
                )}
                {isImage && (
                  <>
                    {sel.clipPath && (
                      <Button variant="ghost" size="sm" onClick={removeCrop}>
                        Remove crop
                      </Button>
                    )}
                    <ToolButton label="Flip" onClick={() => change({ flipX: !sel.flipX })}><FlipHorizontal size={15} /></ToolButton>
                    <Button variant="ghost" size="sm" onClick={() => { const o = sel as FabricImage; const s = fitScale(o.width ?? 1, o.height ?? 1, W, H, "cover"); o.set({ left: W / 2, top: H / 2, scaleX: s, scaleY: s, angle: 0, name: "Background" } as Partial<FabricImage>); setLocked(o, true); c().sendObjectToBack(o); c().discardActiveObject(); c().requestRenderAll(); recordRef.current(); }}>
                      Set as background
                    </Button>
                  </>
                )}
                <label className="flex items-center gap-1 px-1 text-[11px] text-ink-3" title="Opacity">
                  Opacity
                  <input type="range" min={0.05} max={1} step={0.05} value={sel.opacity ?? 1} onChange={(e) => change({ opacity: Number(e.target.value) })} className="w-[70px] accent-[#6448f2]" aria-label="Opacity" />
                </label>
                <span className="mx-1 h-5 w-px bg-line" aria-hidden="true" />
                <Menu
                  width={180}
                  trigger={(p) => (
                    <button type="button" {...p} title="Align on the ad" aria-label="Align on the ad" className={cn("inline-flex h-8 min-w-8 items-center justify-center rounded-lg px-1.5 text-ink-2 hover:bg-surface-2 hover:text-ink", p.className)}>
                      <AlignCenterHorizontal size={15} />
                    </button>
                  )}
                >
                  {(close) =>
                    ([
                      ["left", "Left", <AlignStartVertical key="l" size={15} />],
                      ["center", "Centre", <AlignCenterVertical key="c" size={15} />],
                      ["right", "Right", <AlignEndVertical key="r" size={15} />],
                      ["top", "Top", <AlignStartHorizontal key="t" size={15} />],
                      ["middle", "Middle", <AlignCenterHorizontal key="m" size={15} />],
                      ["bottom", "Bottom", <AlignEndHorizontal key="b" size={15} />],
                    ] as [Align, string, ReactNode][]).map(([a, label, icon]) => (
                      <MenuItem key={a} icon={icon} onSelect={() => (close(), align(a))}>
                        {label}
                      </MenuItem>
                    ))
                  }
                </Menu>
                <ToolButton label="Bring to front" onClick={() => order("front")}><BringToFront size={15} /></ToolButton>
                <ToolButton label="Send to back" onClick={() => order("back")}><SendToBack size={15} /></ToolButton>
                <ToolButton label={isLocked(sel) ? "Unlock" : "Lock"} active={isLocked(sel)} onClick={() => toggleLock()}>{isLocked(sel) ? <Lock size={15} /> : <Unlock size={15} />}</ToolButton>
                <ToolButton label="Duplicate (Ctrl+D)" onClick={() => void duplicate()}><Copy size={15} /></ToolButton>
                <ToolButton label="Delete (Delete)" onClick={removeSelected}><Trash2 size={15} /></ToolButton>
              </>
            )}
          </div>

          <div ref={wrapRef} className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden" onDragOver={(e) => canEdit && e.preventDefault()} onDrop={(e) => void onDrop(e)}>
            {incoming && (
              <div role="status" aria-live="polite" className="absolute left-1/2 top-4 z-20 flex w-[260px] -translate-x-1/2 flex-col gap-2 rounded-card border border-line bg-surface px-4 py-3 shadow-pop">
                <span className="flex items-center gap-2.5 text-[13px] font-medium text-ink">
                  <span className="h-4 w-4 flex-none animate-spin rounded-full border-2 border-brand-soft-2 border-t-brand motion-reduce:animate-none" aria-hidden="true" />
                  {incoming.stage === "uploading" ? `Uploading ${incoming.video ? "video" : "image"}… ${Math.round(incoming.share * 100)}%` : incoming.stage === "preparing" ? (incoming.video ? "Preparing video (up to a minute)…" : "Preparing image…") : "Adding to the design…"}
                </span>
                <span className="h-1.5 overflow-hidden rounded-full bg-surface-3" aria-hidden="true">
                  <span className={cn("block h-full rounded-full bg-brand transition-[width] duration-200", incoming.stage !== "uploading" && "animate-pulse")} style={{ width: `${incoming.stage === "uploading" ? Math.max(4, incoming.share * 100) : 100}%` }} />
                </span>
              </div>
            )}
            {!doc ? (
              <Skeleton className="h-[60%] w-[40%] rounded-card" />
            ) : (
              <div className="relative shadow-[0_8px_40px_rgba(17,24,39,0.18)]" style={{ width: Math.round(W * zoom), height: Math.round(H * zoom) }}>
                <canvas ref={elRef} />
                {/* Guides and the safe zone are drawn over the canvas, so they never end up in the export. */}
                {guides.v.map((x) => (
                  <span key={`v${x}`} className="pointer-events-none absolute inset-y-0 w-px bg-[#ec4899]" style={{ left: x * zoom }} aria-hidden="true" />
                ))}
                {guides.h.map((y) => (
                  <span key={`h${y}`} className="pointer-events-none absolute inset-x-0 h-px bg-[#ec4899]" style={{ top: y * zoom }} aria-hidden="true" />
                ))}
                {vertical && safeZone && (
                  <>
                    <span className="pointer-events-none absolute inset-x-0 top-0 flex items-end justify-center border-b border-dashed border-[#ec4899]/70 bg-[#ec4899]/10 pb-1 text-[10px] font-semibold uppercase tracking-[.06em] text-[#be185d]" style={{ height: H * SAFE_TOP * zoom }} aria-hidden="true">
                      Kept clear by Meta
                    </span>
                    <span className="pointer-events-none absolute inset-x-0 bottom-0 flex items-start justify-center border-t border-dashed border-[#ec4899]/70 bg-[#ec4899]/10 pt-1 text-[10px] font-semibold uppercase tracking-[.06em] text-[#be185d]" style={{ height: H * SAFE_BOTTOM * zoom }} aria-hidden="true">
                      Captions and buttons sit here
                    </span>
                  </>
                )}
              </div>
            )}
          </div>
          {videoOpen && doc && (
            <Timeline
              ref={timelineRef}
              getPreview={() => previewRef.current}
              W={W}
              H={H}
              duration={duration}
              layers={layers}
              selected={sel}
              canEdit={canEdit}
              onDuration={setDuration}
              onSelect={(o) => {
                previewRef.current?.exit();
                c().setActiveObject(o);
                c().requestRenderAll();
                setSelected(o as Obj);
              }}
              onAnim={(o, patch, final) => setAnim(o as Obj, patch, final)}
              onAuto={animateAll}
              onClear={clearAnims}
              onClose={toggleVideo}
              video={video}
              stale={videoStale}
              making={making}
              onMake={() => void makeVideo()}
              onWatch={() => setWatching(true)}
              editAt={editAt}
              onMoment={showLine}
            />
          )}
        </div>

        {/* Right: layers */}
        <aside className="w-[220px] flex-none overflow-y-auto border-l border-line bg-surface" aria-label="Layers">
          {fr?.clip && (
            <Section title="Video clip">
              <ClipFields o={fr as unknown as ClipFrame} duration={duration} canEdit={canEdit} onChange={(patch, final) => setClipProps(fr, patch, final)} onFit={() => setDuration(clipEndsAt(fr))} onAddAfter={() => ((clipTarget.current = { after: fr }), clipFileRef.current?.click())} />
            </Section>
          )}
          {videoOpen && capSel && (
            <Section title="Captions">
              <CaptionFields
                lines={capSel.captions}
                how={cleanCaptionIn(capSel.captionIn)}
                look={lookOf(capSel, paletteFor(kit))}
                duration={duration}
                editAt={editAtRef.current ?? editAt}
                canEdit={canEdit}
                onLines={(lines, final) => setCaptions(capSel, lines, final)}
                onLook={(look) => setCaptionLook(capSel, look)}
                onHow={(how) => setCaptionIn(capSel, how)}
                onPick={showLine}
                onScript={() => setCaptionsDialog(true)}
              />
            </Section>
          )}
          {videoOpen && !capSel && (
            <Section title="Animation">
              {sel && kind !== "activeselection" ? (
                <AnimationFields
                  o={sel}
                  duration={duration}
                  canEdit={canEdit}
                  onChange={(patch, show) => {
                    setAnim(sel, patch);
                    if (show) showAnim(sel, show);
                  }}
                  onRemove={() => setAnim(sel, null)}
                />
              ) : (
                <p className="m-0 text-xs text-ink-3">{sel ? "Select one layer to animate it." : "Select a layer to choose how it comes in, or use Animate for me on the timeline."}</p>
              )}
            </Section>
          )}
          <Section title={`Layers${layers.length ? ` · ${layers.length}` : ""}`}>
            {layers.length === 0 ? (
              <p className="m-0 text-xs text-ink-3">Add text, an image or a shape to start.</p>
            ) : (
              <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                {layers.map((o, i) => (
                  <li key={i} className={cn("group flex items-center gap-1 rounded-lg px-1.5 py-1", sel === o ? "bg-brand-soft" : "hover:bg-surface-2")}>
                    <button
                      type="button"
                      onClick={() => {
                        c().setActiveObject(o);
                        c().requestRenderAll();
                        setSelected(o);
                      }}
                      className={cn("min-w-0 flex-1 truncate text-left text-[13px]", o.visible === false ? "text-ink-3 line-through" : "text-ink")}
                    >
                      {layerName(o)}
                    </button>
                    <button type="button" onClick={() => order("up", o)} disabled={i === 0} aria-label="Move up" className="rounded p-0.5 text-ink-3 opacity-0 hover:text-ink disabled:invisible group-hover:opacity-100"><ArrowUp size={13} /></button>
                    <button type="button" onClick={() => order("down", o)} disabled={i === layers.length - 1} aria-label="Move down" className="rounded p-0.5 text-ink-3 opacity-0 hover:text-ink disabled:invisible group-hover:opacity-100"><ArrowDown size={13} /></button>
                    <button type="button" onClick={() => toggleLock(o)} aria-label={isLocked(o) ? "Unlock" : "Lock"} className={cn("rounded p-0.5 hover:text-ink", isLocked(o) ? "text-ink-2" : "text-ink-3 opacity-0 group-hover:opacity-100")}>{isLocked(o) ? <Lock size={13} /> : <Unlock size={13} />}</button>
                    <button type="button" onClick={() => toggleVisible(o)} aria-label={o.visible === false ? "Show" : "Hide"} className={cn("rounded p-0.5 hover:text-ink", o.visible === false ? "text-ink-2" : "text-ink-3 opacity-0 group-hover:opacity-100")}>{o.visible === false ? <EyeOff size={13} /> : <Eye size={13} />}</button>
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section title="Shortcuts">
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[12px] text-ink-2">
              <li>Undo · Ctrl+Z, redo · Ctrl+Shift+Z</li>
              <li>Duplicate · Ctrl+D</li>
              <li>Delete · Delete</li>
              <li>Nudge · arrows (Shift: 10 px)</li>
              <li>Save draft · Ctrl+S</li>
              <li>Play the video · Space</li>
            </ul>
          </Section>
        </aside>
      </div>
      <LibraryPicker open={picker} onClose={() => setPicker(false)} onPick={(cr) => void addFromCreative(cr.id)} />
      <LibraryPicker kind="video" open={videoPicker} onClose={() => ((clipTarget.current = null), setVideoPicker(false))} onPick={(cr) => void clipFromCreative(cr.id)} />
      <CaptionsDialog
        open={captionsDialog}
        onClose={() => setCaptionsDialog(false)}
        duration={duration}
        range={captionsDialog && canvasRef.current ? captionRange(canvasRef.current, duration) : { from: 0, to: duration }}
        replacing={layers.some(isCaptions)}
        onApply={(lines) => void applyCaptions(lines)}
        captioning={doc?.captioning ?? null}
        heardSeconds={captionsDialog ? heardSeconds() : 0}
        onTranscribe={transcribe}
      />
      <WriteCopyDialog open={writing} onClose={() => setWriting(false)} clientId={doc?.clientId ?? null} boxes={writing ? collectCopyFields(c()).fields.length : 0} onWrite={writeWithAi} onTemplates={() => setGallery(true)} onAddHeading={() => void addText("heading")} />
      <CheckDialog
        findings={findings}
        onClose={() => setFindings(null)}
        onShow={(f) => {
          setFindings(null);
          if (f.target) {
            c().setActiveObject(f.target);
            c().requestRenderAll();
            bump();
          }
        }}
      />
      <VideoDialog open={watching} onClose={() => setWatching(false)} video={video} stale={videoStale} name={name} onSave={canEdit ? () => (setWatching(false), void (videoStale ? toCreatives() : exportVideo())) : undefined} saving={busy === "export"} />
      <ResizeDialog open={resizing} onClose={() => setResizing(false)} W={W} H={H} make={makeVersion} />
      <TemplateGallery open={gallery} onClose={() => setGallery(false)} W={W} H={H} kit={kit} owner={kitOwner} onPick={(t) => void applyTemplate(t)} video={videoOpen && Boolean(motion)} onVideo={canEdit ? (v) => v !== (videoOpen && Boolean(motion)) && toggleVideo() : undefined} />
      {dialog}
      <Dialog
        open={leaving !== null}
        onClose={() => leaveBusy === null && setLeaving(null)}
        title="You haven't saved this design"
        sub="Keep it as a draft to finish later, or delete it together with the images you uploaded to it."
        width={480}
        footer={
          <>
            <Button variant="secondary" onClick={() => setLeaving(null)} disabled={leaveBusy !== null}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => leaving && void leaveTo(leaving, "delete")} loading={leaveBusy === "delete"} disabled={leaveBusy !== null}>
              Delete
            </Button>
            <Button variant="primary" onClick={() => leaving && void leaveTo(leaving, "keep")} loading={leaveBusy === "keep"} disabled={leaveBusy !== null}>
              Keep as draft
            </Button>
          </>
        }
      >
        <p className="m-0 text-[13px] text-ink-2">Drafts are in Creatives → Design an ad → Your designs. A design that&apos;s never saved is deleted automatically after a day.</p>
      </Dialog>
    </div>
    </BrandColors.Provider>
  );
}
