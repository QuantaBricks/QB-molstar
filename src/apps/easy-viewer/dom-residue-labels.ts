/**
 * Interaction 残基标签：直接画在叠于 WebGL canvas 上方的 2D canvas 里。
 *
 * 为什么不用「HTML 字 + CSS mask」：
 * 旧实现每 90ms 给每个标签生成一次 `canvas.toDataURL()` 作为 mask。单次约 10ms，
 * 十个标签就足以吃满主线程（聚焦配体后明显卡顿）；而且每块采样矩形单独模糊，
 * 边缘呈斑点状，看起来很不自然。
 *
 * 现在：
 * - 文字/背景只光栅化一次并缓存，之后每帧只做 drawImage
 * - 遮挡按 pick 深度在标签范围内 2px 采样，双线性放大得到柔和边缘
 * - 深度数据只在相机变化时刷新（约 10Hz），静止时零开销
 */

import { PluginContext } from '../../mol-plugin/context';
import { Structure, StructureElement, StructureProperties, Unit } from '../../mol-model/structure';
import { BoundaryHelper } from '../../mol-math/geometry/boundary-helper';
import { Vec2, Vec3 } from '../../mol-math/linear-algebra';
import { AsyncPickData } from '../../mol-canvas3d/passes/pick';
import { getLabelStyle, type LabelStyle } from './residue-labels';

/** 只躲开深度缓冲的量化误差。残基自己的表面如果在文字前面，应该把字切掉。 */
const DEPTH_SLACK = 0.45;
/** 深度采样间隔（css px）：越小边缘越准，越大越省 */
const SAMPLE_STEP = 2;
/** 遮挡超过这个比例就整段隐藏，避免只剩几个像素的残字 */
const HIDE_COVERAGE = 0.92;
/** 相机变化时最多每 45ms 重新采样一次深度（约 22Hz，跟手且不卡） */
const OCCLUSION_INTERVAL = 45;

/** Canvas3D 本身没有 canvas 字段，实际元素在 canvas3dContext 上 */
function viewCanvas(plugin: PluginContext): HTMLCanvasElement | undefined {
    return plugin.canvas3dContext?.canvas
        ?? plugin.layout?.root?.querySelector('canvas') ?? undefined;
}

function labelMountParent(plugin: PluginContext): HTMLElement | undefined {
    const canvas = viewCanvas(plugin);
    let el: HTMLElement | null | undefined = canvas?.parentElement;
    while (el) {
        if (el.classList.contains('msp-viewport')) return el;
        el = el.parentElement;
    }
    return canvas?.parentElement ?? plugin.layout?.root ?? undefined;
}

export interface DomLabelSpec {
    id: string;
    text: string;
    x: number;
    y: number;
    z: number;
}

const boundaryHelper = new BoundaryHelper('98');
const tmpVec = Vec3();
const tmpEye = Vec3();
const tmpLabel = Vec3();
const tmpPick = Vec2.create(0, 0);

function projectPoint(plugin: PluginContext, x: number, y: number, z: number, width: number, height: number): [number, number] | null {
    try {
        const camera = plugin.canvas3d?.camera;
        if (!camera) return null;
        camera.update();
        const p = camera.projectionView;
        const cx = p[0] * x + p[4] * y + p[8] * z + p[12];
        const cy = p[1] * x + p[5] * y + p[9] * z + p[13];
        const cw = p[3] * x + p[7] * y + p[11] * z + p[15];
        if (Math.abs(cw) < 1e-9) return null;
        const px = (cx / cw + 1) * 0.5 * width;
        const py = (1 - cy / cw) * 0.5 * height;
        if (px < -40 || px > width + 40 || py < -40 || py > height + 40) return null;
        return [px, py];
    } catch {
        return null;
    }
}

export function residueLabelSpecsFromStructure(structure: Structure): DomLabelSpec[] {
    const out: DomLabelSpec[] = [];
    const loc = StructureElement.Location.create(structure);
    for (const unit of structure.units) {
        if (!Unit.isAtomic(unit)) continue;
        loc.unit = unit;
        const { elements } = unit;
        const residueIndex = unit.model.atomicHierarchy.residueAtomSegments.index;
        const c = unit.conformation;
        let j = 0;
        while (j < elements.length) {
            const start = j;
            const rI = residueIndex[elements[j]];
            j++;
            while (j < elements.length && residueIndex[elements[j]] === rI) j++;

            boundaryHelper.reset();
            for (let e = start; e < j; e++) {
                c.position(elements[e], tmpVec);
                boundaryHelper.includePosition(tmpVec);
            }
            boundaryHelper.finishedIncludeStep();
            for (let e = start; e < j; e++) {
                c.position(elements[e], tmpVec);
                boundaryHelper.radiusPosition(tmpVec);
            }
            loc.element = elements[start];
            const entityType = StructureProperties.entity.type(loc);
            if (entityType !== 'polymer' && entityType !== 'water') continue;
            const comp = StructureProperties.atom.label_comp_id(loc);
            const isWater = entityType === 'water';
            const text = isWater ? comp : `${comp} ${StructureProperties.residue.auth_seq_id(loc)}`;
            const { center } = boundaryHelper.getSphere();
            out.push({
                id: `${unit.id}:${rI}`,
                text,
                x: center[0],
                y: center[1],
                z: center[2],
            });
        }
    }
    return out;
}

/**
 * 同一个残基可能同时来自 focus 结构和 highlight/partner 结构（unit id 不同），
 * 位置相同就会画出两层重影，这里按「文字 + 世界坐标」去重。
 */
function specKey(s: DomLabelSpec) {
    return `${s.text}|${s.x.toFixed(2)}|${s.y.toFixed(2)}|${s.z.toFixed(2)}`;
}

function mergeSpecs(out: DomLabelSpec[], seen: Set<string>, specs: DomLabelSpec[]) {
    for (const s of specs) {
        const key = specKey(s);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(s);
    }
}

function specsFromComponentRefs(plugin: PluginContext, refs: (string | undefined)[], focusLoci?: StructureElement.Loci): DomLabelSpec[] {
    const out: DomLabelSpec[] = [];
    const seen = new Set<string>();
    if (focusLoci && !StructureElement.Loci.isEmpty(focusLoci)) {
        try {
            mergeSpecs(out, seen, residueLabelSpecsFromStructure(StructureElement.Loci.toStructure(focusLoci)));
        } catch {
            // ignore invalid loci
        }
    }
    for (const ref of refs) {
        if (!ref) continue;
        const data = plugin.state.data.cells.get(ref)?.obj?.data;
        if (!data?.units) continue;
        mergeSpecs(out, seen, residueLabelSpecsFromStructure(data as Structure));
    }
    return out;
}

/** 字号随相机 zoom（像素/世界单位）变化，zoom out 时文字缩小 */
function labelFontPx(style: LabelStyle, zoom: number): number {
    const world = 0.28 + style.scale * 0.48;
    const px = world * (zoom > 0 ? zoom : 1);
    return Math.max(4, Math.min(48, px));
}

function labelFont(fontPx: number) {
    return `600 ${fontPx.toFixed(1)}px system-ui, -apple-system, "Segoe UI", sans-serif`;
}

function cssColor(color: number, alpha = 1) {
    const hex = color.toString(16).padStart(6, '0');
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    return `rgba(${r},${g},${b},${alpha})`;
}

interface LabelMetrics {
    fontPx: number;
    w: number;
    h: number;
    padX: number;
    padY: number;
}

interface OcclusionGrid {
    cols: number;
    rows: number;
    /** 255 = 被结构挡住 */
    alpha: Uint8Array;
    covered: number;
    hidden: boolean;
    version: number;
}

interface LabelCache {
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D;
    mask: HTMLCanvasElement;
    key: string;
    w: number;
    h: number;
}

export class DomResidueLabelLayer {
    private root: HTMLDivElement | undefined;
    private canvas: HTMLCanvasElement | undefined;
    private ctx: CanvasRenderingContext2D | undefined;
    private raf = 0;
    private specs: DomLabelSpec[] = [];

    private labels = new Map<string, LabelCache>();
    private metricsCache = new Map<string, LabelMetrics>();
    private metricCtx: CanvasRenderingContext2D | undefined;

    private occlusion = new Map<string, OcclusionGrid>();
    private occlusionVersion = 0;
    private occlusionProbe: AsyncPickData | undefined;
    private occlusionWaiting = false;
    private nextOcclusionAt = 0;
    private lastOcclusionKey = '';

    private cssW = 0;
    private cssH = 0;
    private dpr = 1;
    /** 上一帧的场景签名；相机/样式/遮挡都没变时直接跳过重绘 */
    private lastFrameKey = '';

    constructor(private readonly plugin: PluginContext) {}

    attach() {
        if (this.root) return;
        const parent = labelMountParent(this.plugin);
        if (!parent) return;
        if (getComputedStyle(parent).position === 'static') {
            parent.style.position = 'relative';
        }
        const root = document.createElement('div');
        root.className = 'easy-dom-residue-labels';
        Object.assign(root.style, {
            position: 'absolute',
            left: '0',
            top: '0',
            width: '100%',
            height: '100%',
            pointerEvents: 'none',
            overflow: 'hidden',
            zIndex: '2',
        });

        const canvas = document.createElement('canvas');
        Object.assign(canvas.style, {
            position: 'absolute',
            left: '0',
            top: '0',
            width: '100%',
            height: '100%',
            pointerEvents: 'none',
        });
        root.appendChild(canvas);

        parent.appendChild(root);
        this.root = root;
        this.canvas = canvas;
        this.ctx = canvas.getContext('2d') ?? undefined;
    }

    setFromComponentRefs(refs: (string | undefined)[], focusLoci?: StructureElement.Loci) {
        this.specs = specsFromComponentRefs(this.plugin, refs, focusLoci);
        this.labels.clear();
        this.occlusion.clear();
        this.lastOcclusionKey = '';
        this.occlusionWaiting = false;
        this.occlusionProbe = undefined;
        this.nextOcclusionAt = 0;
        this.lastFrameKey = '';
        this.attach();
        if (this.specs.length > 0) this.startLoop();
        else this.renderFrame();
    }

    clear() {
        this.specs = [];
        this.labels.clear();
        this.occlusion.clear();
        this.lastOcclusionKey = '';
        this.occlusionWaiting = false;
        this.occlusionProbe = undefined;
        this.lastFrameKey = '';
        this.renderFrame();
        this.stopLoop();
    }

    refreshStyle() {
        this.metricsCache.clear();
        this.labels.clear();
        this.occlusion.clear();
        this.lastOcclusionKey = '';
        this.lastFrameKey = '';
        this.occlusionVersion++;
    }

    dispose() {
        this.clear();
        this.root?.remove();
        this.root = undefined;
        this.canvas = undefined;
        this.ctx = undefined;
    }

    // ---- 渲染 ----

    private renderFrame() {
        const view = viewCanvas(this.plugin);
        const ctx = this.ctx;
        if (!view || !ctx) return;
        const width = view.clientWidth;
        const height = view.clientHeight;
        if (width < 2 || height < 2) return;

        const style = getLabelStyle();
        const zoom = this.plugin.canvas3d?.camera.zoom ?? 0;
        const baseKey = `${this.cameraKey()}|${width}x${height}|${this.specs.length}|${style.color}|${style.backgroundColor}|${style.backgroundOpacity}|${style.scale}`;
        if (`${baseKey}|${this.occlusionVersion}` === this.lastFrameKey) return;

        const dpr = Math.max(1, Math.min(2, view.width / Math.max(1, width)));
        this.resize(width, height, dpr);

        this.updateOcclusion(width, height);
        this.lastFrameKey = `${baseKey}|${this.occlusionVersion}`;

        ctx.clearRect(0, 0, width, height);
        if (this.specs.length === 0) return;

        for (const s of this.specs) {
            const grid = this.occlusion.get(s.id);
            if (grid?.hidden) continue;
            const p = projectPoint(this.plugin, s.x, s.y, s.z, width, height);
            if (!p) continue;
            const cache = this.getLabel(s, style, zoom, dpr, grid);
            if (!cache) continue;
            ctx.drawImage(cache.canvas, p[0] - cache.w / 2, p[1] - cache.h / 2, cache.w, cache.h);
        }

        this.clipPanelArea();
    }

    private resize(width: number, height: number, dpr: number) {
        if (!this.canvas) return;
        const pxW = Math.max(1, Math.round(width * dpr));
        const pxH = Math.max(1, Math.round(height * dpr));
        if (this.canvas.width !== pxW || this.canvas.height !== pxH) {
            this.canvas.width = pxW;
            this.canvas.height = pxH;
        }
        this.cssW = width;
        this.cssH = height;
        this.dpr = dpr;
        this.ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    /** 宽屏浮动侧栏区域不绘制标签，避免半透明面板下透出文字 */
    private clipPanelArea() {
        const ctx = this.ctx;
        if (!ctx) return;
        const panel = document.querySelector('.msp-layout-left .easy-panel') as HTMLElement | null;
        if (!panel || panel.offsetParent === null) return;
        const rootRect = this.root?.getBoundingClientRect();
        const panelRect = panel.getBoundingClientRect();
        if (!rootRect || rootRect.width <= 0) return;
        const left = Math.max(0, Math.min(this.cssW, panelRect.right - rootRect.left));
        if (left > 1) ctx.clearRect(0, 0, left, this.cssH);
    }

    // ---- 标签贴图 ----

    private measure(text: string, style: LabelStyle, zoom: number): LabelMetrics {
        const fontPx = labelFontPx(style, zoom);
        const padX = style.backgroundOpacity > 0.001 ? 5 : 1;
        const padY = style.backgroundOpacity > 0.001 ? 2 : 1;
        const key = `${text}|${fontPx.toFixed(2)}|${padX}`;
        const cached = this.metricsCache.get(key);
        if (cached) return cached;

        if (!this.metricCtx) {
            this.metricCtx = document.createElement('canvas').getContext('2d') ?? undefined;
        }
        const ctx = this.metricCtx;
        let textWidth = text.length * fontPx * 0.55;
        if (ctx) {
            ctx.font = labelFont(fontPx);
            textWidth = ctx.measureText(text).width;
        }
        const metrics: LabelMetrics = {
            fontPx,
            padX,
            padY,
            w: Math.max(2, Math.ceil(textWidth + padX * 2)),
            h: Math.max(2, Math.ceil(fontPx * 1.15 + padY * 2)),
        };
        this.metricsCache.set(key, metrics);
        return metrics;
    }

    private getLabel(spec: DomLabelSpec, style: LabelStyle, zoom: number, dpr: number, grid: OcclusionGrid | undefined): LabelCache | undefined {
        const metrics = this.measure(spec.text, style, zoom);
        const styleKey = `${style.color}|${style.backgroundColor}|${style.backgroundOpacity}`;
        const key = `${spec.text}|${metrics.fontPx.toFixed(2)}|${styleKey}|${grid ? grid.version : -1}|${dpr}`;

        let cache = this.labels.get(spec.id);
        if (!cache) {
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d');
            if (!ctx) return undefined;
            cache = { canvas, ctx, mask: document.createElement('canvas'), key: '', w: 0, h: 0 };
            this.labels.set(spec.id, cache);
        }
        if (cache.key === key && cache.w === metrics.w && cache.h === metrics.h) return cache;

        this.paintLabel(cache, spec, metrics, style, grid, dpr);
        cache.key = key;
        return cache;
    }

    private paintLabel(cache: LabelCache, spec: DomLabelSpec, metrics: LabelMetrics, style: LabelStyle, grid: OcclusionGrid | undefined, dpr: number) {
        const w = metrics.w;
        const h = metrics.h;
        const wPx = Math.max(1, Math.round(w * dpr));
        const hPx = Math.max(1, Math.round(h * dpr));
        if (cache.canvas.width !== wPx || cache.canvas.height !== hPx) {
            cache.canvas.width = wPx;
            cache.canvas.height = hPx;
        }

        const ctx = cache.ctx;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);

        if (style.backgroundOpacity > 0.001) {
            const radius = 3;
            ctx.beginPath();
            ctx.moveTo(radius, 0.5);
            ctx.arcTo(w - 0.5, 0.5, w - 0.5, h - 0.5, radius);
            ctx.arcTo(w - 0.5, h - 0.5, 0.5, h - 0.5, radius);
            ctx.arcTo(0.5, h - 0.5, 0.5, 0.5, radius);
            ctx.arcTo(0.5, 0.5, w - 0.5, 0.5, radius);
            ctx.closePath();
            ctx.fillStyle = cssColor(style.backgroundColor, style.backgroundOpacity);
            ctx.fill();
        }

        ctx.font = labelFont(metrics.fontPx);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = cssColor(style.color);
        // +0.5 让文字在整数像素行上，避免发虚
        ctx.fillText(spec.text, w / 2, h / 2 + 0.5);

        if (grid && grid.covered > 0 && !grid.hidden) {
            this.eraseOccluded(cache, grid, w, h);
        }

        cache.w = w;
        cache.h = h;
    }

    /** 用深度采样结果挖掉被结构挡住的像素；遮罩按双线性放大，边缘自然过渡 */
    private eraseOccluded(cache: LabelCache, grid: OcclusionGrid, w: number, h: number) {
        const mask = cache.mask;
        if (mask.width !== grid.cols || mask.height !== grid.rows) {
            mask.width = grid.cols;
            mask.height = grid.rows;
        }
        const mctx = mask.getContext('2d');
        if (!mctx) return;
        const img = mctx.createImageData(grid.cols, grid.rows);
        const data = img.data;
        for (let i = 0; i < grid.alpha.length; i++) {
            data[i * 4 + 3] = grid.alpha[i];
        }
        mctx.putImageData(img, 0, 0);

        const ctx = cache.ctx;
        ctx.save();
        ctx.globalCompositeOperation = 'destination-out';
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.filter = 'blur(0.7px)';
        ctx.drawImage(mask, 0, 0, grid.cols, grid.rows, 0, 0, w, h);
        ctx.filter = 'none';
        ctx.restore();
    }

    // ---- 深度遮挡 ----

    private cameraKey(): string {
        const camera = this.plugin.canvas3d?.camera;
        if (!camera) return '';
        const p = camera.projectionView;
        let key = '';
        for (let i = 0; i < 16; i++) key += Math.round(p[i] * 1e5) + ',';
        return key + camera.zoom.toFixed(3);
    }

    private updateOcclusion(width: number, height: number) {
        const canvas3d = this.plugin.canvas3d;
        if (!canvas3d) {
            this.occlusion.clear();
            return;
        }

        if (this.occlusionWaiting) {
            const got = this.occlusionProbe?.tryGet();
            if (got === 'pending') return;
            this.occlusionWaiting = false;
            this.occlusionProbe = undefined;
            this.rebuildOcclusion(width, height);
            return;
        }

        const style = getLabelStyle();
        const key = `${this.cameraKey()}|${width}x${height}|${labelFontPx(style, this.plugin.canvas3d?.camera.zoom ?? 0).toFixed(2)}`;
        if (key === this.lastOcclusionKey) return;

        const now = performance.now();
        if (now < this.nextOcclusionAt) return;
        this.nextOcclusionAt = now + OCCLUSION_INTERVAL;

        const probe = this.probePixel(width, height);
        if (!probe) return;
        Vec2.set(tmpPick, probe[0], probe[1]);
        this.lastOcclusionKey = key;

        const pending = canvas3d.asyncIdentify(tmpPick);
        if (!pending) {
            this.rebuildOcclusion(width, height);
            return;
        }
        this.occlusionProbe = pending;
        this.occlusionWaiting = true;
        if (pending.tryGet() !== 'pending') {
            this.occlusionWaiting = false;
            this.occlusionProbe = undefined;
            this.rebuildOcclusion(width, height);
        }
    }

    private probePixel(width: number, height: number): [number, number] | undefined {
        for (const s of this.specs) {
            const p = projectPoint(this.plugin, s.x, s.y, s.z, width, height);
            if (p) return p;
        }
        return undefined;
    }

    private rebuildOcclusion(width: number, height: number) {
        const canvas3d = this.plugin.canvas3d;
        const camera = canvas3d?.camera;
        if (!canvas3d?.frontAt || !camera) {
            this.occlusion.clear();
            return;
        }

        const scale = camera.scale || 1;
        Vec3.scale(tmpEye, camera.state.position, scale);
        const slack = DEPTH_SLACK * scale;
        const style = getLabelStyle();
        const zoom = camera.zoom;
        const grids = new Map<string, OcclusionGrid>();
        const version = ++this.occlusionVersion;

        for (const s of this.specs) {
            const p = projectPoint(this.plugin, s.x, s.y, s.z, width, height);
            if (!p) continue;

            const metrics = this.measure(s.text, style, zoom);
            const cols = Math.max(1, Math.ceil(metrics.w / SAMPLE_STEP));
            const rows = Math.max(1, Math.ceil(metrics.h / SAMPLE_STEP));
            const alpha = new Uint8Array(cols * rows);
            const left = p[0] - metrics.w / 2;
            const top = p[1] - metrics.h / 2;

            Vec3.set(tmpLabel, s.x * scale, s.y * scale, s.z * scale);
            const dLabel = Vec3.distance(tmpEye, tmpLabel);

            let covered = 0;
            for (let gy = 0; gy < rows; gy++) {
                const y = top + (gy + 0.5) * SAMPLE_STEP;
                for (let gx = 0; gx < cols; gx++) {
                    const x = left + (gx + 0.5) * SAMPLE_STEP;
                    const front = canvas3d.frontAt(x, y);
                    if (!front) continue;
                    if (Vec3.distance(tmpEye, front) + slack < dLabel) {
                        alpha[gy * cols + gx] = 255;
                        covered++;
                    }
                }
            }

            const total = cols * rows;
            const grid: OcclusionGrid = {
                cols,
                rows,
                alpha,
                covered,
                hidden: covered / total > HIDE_COVERAGE,
                version,
            };
            grids.set(s.id, grid);
        }

        this.occlusion = grids;
        this.lastOcclusionKey = `${this.cameraKey()}|${width}x${height}|${labelFontPx(style, zoom).toFixed(2)}`;
    }

    // ---- 循环 ----

    private tick = () => {
        this.renderFrame();
        this.raf = requestAnimationFrame(this.tick);
    };

    private startLoop() {
        if (this.raf) return;
        this.raf = requestAnimationFrame(this.tick);
    }

    private stopLoop() {
        if (this.raf) cancelAnimationFrame(this.raf);
        this.raf = 0;
    }
}

const layers = new WeakMap<PluginContext, DomResidueLabelLayer>();

export function getDomResidueLabelLayer(plugin: PluginContext): DomResidueLabelLayer {
    let layer = layers.get(plugin);
    if (!layer) {
        layer = new DomResidueLabelLayer(plugin);
        layers.set(plugin, layer);
    }
    return layer;
}

export function refreshDomResidueLabelStyle(plugin: PluginContext) {
    layers.get(plugin)?.refreshStyle();
}
