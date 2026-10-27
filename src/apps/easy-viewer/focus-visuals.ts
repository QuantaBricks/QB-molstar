/**
 * Copyright (c) 2026 mol* contributors, licensed under MIT, See LICENSE file for more info.
 *
 * @author QB-molstar contributors
 *
 * 焦点可视化：
 * - 高亮：焦点周边的残基（按「原子-原子最小距离」，不是中心），
 *   并把与焦点有非共价相互作用的对方残基也一并高亮。
 * - 相互作用：focus 配体时显示「配体 ↔ 周围」的非共价相互作用（不显示残基-残基）。
 */

import { PluginContext } from '../../mol-plugin/context';
import { Bond, Structure, StructureElement, StructureProperties, Unit } from '../../mol-model/structure';
import { MolScriptBuilder as MS } from '../../mol-script/language/builder';
import { OrderedSet } from '../../mol-data/int/ordered-set';
import { InteractionsProvider } from '../../mol-model-props/computed/interactions';
import { computeInteractions } from '../../mol-model-props/computed/interactions/interactions';
import { InteractionsRepresentationProvider } from '../../mol-model-props/computed/representations/interactions';
import { StructureFocusRepresentation } from '../../mol-plugin/behavior/dynamic/selection/structure-focus-representation';
import { getDomResidueLabelLayer } from './dom-residue-labels';
import { ParamDefinition as PD } from '../../mol-util/param-definition';
import { ValueBox } from '../../mol-util';
import { Task } from '../../mol-task';
import { Color } from '../../mol-util/color';

const FocusInteractionsKey = 'easy-focus-interactions';
const FocusHighlightKey = 'easy-focus-highlight';
const FocusPartnersKey = 'easy-focus-partners';
/** 高亮周边半径（Å）：配体-残基最小原子距离 ≤ 此值 */
const HighlightRadius = 3;

/** Interaction 高亮：C 原子与背景对比（浅底深灰碳、深底白碳），其它元素仍用 element-symbol */
const InteractionCarbonOnLightBg = 0x404040;

function interactionHighlightColorParams(plugin: PluginContext) {
    const bg = (plugin.canvas3d?.props.renderer.backgroundColor as number | undefined) ?? 0xffffff;
    const carbon = Color.luminance(bg) < 0.5 ? 0xffffff : InteractionCarbonOnLightBg;
    return { carbonColor: { name: 'uniform' as const, params: { value: Color(carbon) } } };
}

/** 水分子原子的表达式 */
function waterExpression() {
    return MS.struct.generator.atomGroups({
        'entity-test': MS.core.rel.eq([MS.struct.atomProperty.macromolecular.entityType(), 'water'])
    });
}

/**
 * 在根结构上重算相互作用并覆盖属性值：
 * includeWater=false 时用 unitPairTest 排除所有水所在 unit 的相互作用对。
 * 因为 Structure.create 会把 parent 塌到根结构，无法靠父结构排除水，只能重算。
 *
 * 注意：includeWater=true 也必须「显式重算并写回」，不能只删缓存依赖惰性重算，
 * 否则从「无水」切回「有水」时相互作用不会重新出现。
 */
async function applyWaterFilterToInteractions(plugin: PluginContext, structure: any, includeWater: boolean) {
    const root = structure.root;
    const key = InteractionsProvider.descriptor.name;
    const waterUnitIds = new Set<number>();
    if (!includeWater) {
        const l = StructureElement.Location.create(root);
        for (const u of root.units) {
            l.unit = u; l.element = u.elements[0];
            if (StructureProperties.entity.type(l) === 'water') waterUnitIds.add(u.id);
        }
    }
    const options = !includeWater && waterUnitIds.size > 0
        ? { unitPairTest: (a: any, b: any) => !waterUnitIds.has(a.id) && !waterUnitIds.has(b.id) }
        : {};
    try {
        await plugin.runTask(Task.create('Compute interactions', async taskCtx => {
            const ctx = { runtime: taskCtx, assetManager: plugin.managers.asset, errorContext: plugin.errorContext };
            const value = await computeInteractions(ctx as any, root, {}, options);
            root.currentPropertyData[key] = {
                props: PD.getDefaultValues(InteractionsProvider.defaultParams),
                data: ValueBox.create(value)
            };
        }));
    } catch (e) {
        console.warn('Interactions filter failed:', e);
    }
}

function targetKey(loc: StructureElement.Location) {
    return [loc.unit.model.id, loc.unit.id, StructureProperties.residue.key(loc)].join(':');
}

function focusRadius(plugin: PluginContext): number {
    const params = plugin.state.behaviors.cells.get(StructureFocusRepresentation.id)?.transform.params as any;
    return typeof params?.expandRadius === 'number' ? params.expandRadius : HighlightRadius;
}

async function deleteRef(plugin: PluginContext, ref: string | undefined) {
    if (!ref) return;
    try {
        await plugin.build().delete(ref).commit();
    } catch {
        // structure may already be gone
    }
}

/** 与焦点有非共价相互作用的「对方原子」所在残基的表达式（来自已算好的相互作用数据） */
function interactionPartnerExpression(interactions: any, structure: any, focusLoci: StructureElement.Loci) {
    if (!interactions || !interactions.unitsFeatures) return undefined;
    const { contacts, unitsContacts, bridges, unitsFeatures } = interactions;

    // 焦点原子集合（按 unit id → element index）
    const focusUnits = new Map<number, Set<number>>();
    for (const el of focusLoci.elements) {
        let s = focusUnits.get(el.unit.id);
        if (!s) focusUnits.set(el.unit.id, s = new Set());
        OrderedSet.forEach(el.indices, i => s.add(i));
    }
    const isFocus = (unitId: number, element: number) => focusUnits.get(unitId)?.has(element) === true;

    const byUnit = new Map<number, number[]>();
    const addPartner = (unitId: number, element: number) => {
        let arr = byUnit.get(unitId);
        if (!arr) byUnit.set(unitId, arr = []);
        arr.push(element);
    };

    // 跨单元接触：edges[i].unitA / unitB 是 unit id（数字）
    if (contacts?.edges) {
        for (const e of contacts.edges) {
            const fA = unitsFeatures.get(e.unitA);
            const fB = unitsFeatures.get(e.unitB);
            if (!fA || !fB) continue;
            const eA = fA.members[fA.offsets[e.indexA]];
            const eB = fB.members[fB.offsets[e.indexB]];
            const aIn = isFocus(e.unitA, eA);
            const bIn = isFocus(e.unitB, eB);
            if (aIn && !bIn) addPartner(e.unitB, eB);
            else if (bIn && !aIn) addPartner(e.unitA, eA);
        }
    }

    // 单元内接触（配体和蛋白常常在同一个 unit 里）：a[i] / b[i] 是「feature 索引」，
    // 需要经 features.members[features.offsets[...]] 映射到 unit 内 element 索引
    if (unitsContacts) {
        for (const unit of structure.units) {
            const ic = unitsContacts.get(unit.id);
            const features = unitsFeatures.get(unit.id);
            if (!ic?.edgeCount || !features) continue;
            const { edgeCount, a, b } = ic;
            for (let i = 0; i < edgeCount; i++) {
                const ia = features.members[features.offsets[a[i]]];
                const ib = features.members[features.offsets[b[i]]];
                const aIn = isFocus(unit.id, ia);
                const bIn = isFocus(unit.id, ib);
                if (aIn && !bIn) addPartner(unit.id, ib);
                else if (bIn && !aIn) addPartner(unit.id, ia);
            }
        }
    }

    // 水桥：A - (水 M) - B，两端 A/B 是重原子
    if (bridges) {
        for (const b of bridges) {
            const fA = unitsFeatures.get(b.unitA);
            const fB = unitsFeatures.get(b.unitB);
            if (!fA || !fB) continue;
            const eA = fA.members[fA.offsets[b.indexA]];
            const eB = fB.members[fB.offsets[b.indexB]];
            const aIn = isFocus(b.unitA, eA);
            const bIn = isFocus(b.unitB, eB);
            if (aIn && !bIn) addPartner(b.unitB, eB);
            else if (bIn && !aIn) addPartner(b.unitA, eA);
        }
    }

    if (byUnit.size === 0) return undefined;

    const elements: { unit: any, indices: any }[] = [];
    for (const [unitId, indices] of byUnit) {
        const unit = structure.unitMap.get(unitId);
        if (!unit) continue;
        indices.sort((a, b) => a - b);
        elements.push({ unit, indices: OrderedSet.ofSortedArray(indices) });
    }
    if (elements.length === 0) return undefined;

    const partnerLoci = StructureElement.Loci.extendToWholeResidues(StructureElement.Loci(structure, elements));
    return StructureElement.Loci.toExpression(partnerLoci);
}

/** 取相互作用数据：必须用 repr 实际使用的结构（asParent() 代理），否则拿不到 */
function getInteractions(plugin: PluginContext, componentRef: string) {
    const structure = plugin.state.data.cells.get(componentRef)?.obj?.data as any;
    const proxy = structure?.asParent?.() ?? structure;
    return proxy ? (InteractionsProvider as any).get(proxy)?.value : undefined;
}

function installFocusVisuals(plugin: PluginContext) {
    let interactionsRef: string | undefined;
    let highlightRef: string | undefined;
    let partnerRef: string | undefined;
    let activeKey: string | null = null;
    let interactionsSeq = 0;
    let lastEntry: any;
    let disposed = false;
    let queue = Promise.resolve();

    const domLabels = getDomResidueLabelLayer(plugin);

    const clear = async () => {
        domLabels.clear();
        const a = interactionsRef, b = highlightRef, c = partnerRef;
        interactionsRef = undefined;
        highlightRef = undefined;
        partnerRef = undefined;
        highlightReprRefsOf(plugin).length = 0;
        interactionsReprRefByPlugin.delete(plugin);
        activeKey = null;
        setHighlightedResidues([]);
        await deleteRef(plugin, a);
        await deleteRef(plugin, b);
        await deleteRef(plugin, c);
    };

    const schedule = (entry: any) => {
        // 让点选的即时反馈先渲染，再做较重的周边高亮/相互作用计算，避免点选时卡顿
        queue = queue
            .then(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
            .then(() => update(entry))
            .catch(err => console.warn('Focus visuals:', err));
    };

    const update = async (entry: any) => {
        if (disposed) return;
        let loci = entry?.loci;
        if (Bond.isLoci(loci)) loci = Bond.toStructureElementLoci(loci);
        if (!StructureElement.Loci.is(loci) || StructureElement.Loci.isEmpty(loci)) { await clear(); return; }

        const firstLocation = StructureElement.Loci.getFirstLocation(loci);
        if (!firstLocation) { await clear(); return; }

        const parent = plugin.helpers.substructureParent.get(loci.structure);
        const parentStructure = parent?.obj?.data;
        if (!parent || !parentStructure) { setHighlightedResidues([]); return; }

        const entityType = StructureProperties.entity.type(firstLocation);
        const isLigand = entityType !== 'polymer' && entityType !== 'water';
        const key = targetKey(firstLocation) + ':' + (isLigand ? 'lig' : 'pol');
        if (key === activeKey && highlightRef) return;

        const focusLoci = StructureElement.Loci.extendToWholeResidues(StructureElement.Loci.remap(loci, parentStructure));
        const focusExpression = StructureElement.Loci.toExpression(focusLoci);

        await clear();
        if (disposed) return;

        let partnerExpression: any;
        if (isLigand) {
            // 隐藏与水的相互作用：Structure.create 会把 parent 塌到根结构，
            // 无法靠父结构排除水；改为在根结构上重算相互作用并排除水的 unit 对，覆盖属性值。
            await applyWaterFilterToInteractions(plugin, parentStructure, interactionsIncludeWater);
            const ligandComponent: any = await plugin.builders.structure.tryCreateComponentFromExpression(
                parent, focusExpression, FocusInteractionsKey + '-' + (interactionsSeq++), { label: 'Focus interactions' }
            );
            if (!ligandComponent || disposed) {
                if (!disposed) domLabels.setFromComponentRefs([], focusLoci);
                return;
            }
            const ligandRef: string = ligandComponent.ref;
            interactionsRef = ligandRef;
            currentInteractionsRef = ligandRef;
            const interactionsRepr: any = await plugin.builders.structure.representation.addRepresentation(ligandComponent, {
                type: InteractionsRepresentationProvider,
                typeParams: { includeParent: true, parentDisplay: 'between', sizeFactor: interactionLineScale },
            });
            interactionsReprRefByPlugin.set(plugin, interactionsRepr?.ref);
            const interactions = getInteractions(plugin, ligandRef);
            partnerExpression = interactionPartnerExpression(interactions, parentStructure, focusLoci);
        }

        // 高亮：周边（配体-残基最小原子距离 ≤ radius）∪ 相互作用对方残基（各自独立组件，避免 union 出错）
        const radius = Math.max(focusRadius(plugin), HighlightRadius);
        const around = MS.struct.modifier.includeSurroundings({ 0: focusExpression, radius, 'as-whole-residues': true });
        // 配体自身已有表示，不重复高亮；点选聚合物残基时要把被点中的残基一起高亮，
        // 否则它混在卡通带状里看起来「点了没反应」。
        let nearby = isLigand ? MS.struct.modifier.exceptBy({ 0: around, by: focusExpression }) : around;
        if (!interactionsIncludeWater) {
            nearby = MS.struct.modifier.exceptBy({ 0: nearby, by: waterExpression() });
        }

        const highlightComponent: any = await plugin.builders.structure.tryCreateComponentFromExpression(
            parent, nearby, FocusHighlightKey, { label: `Focus highlight (${radius} A)` }
        );
        if (highlightComponent && !disposed) {
            highlightRef = highlightComponent.ref;
            const hr: any = await plugin.builders.structure.representation.addRepresentation(highlightComponent, {
                type: highlightMode,
                color: 'element-symbol',
                colorParams: interactionHighlightColorParams(plugin),
                size: 'physical',
                sizeParams: { scale: highlightScale },
                typeParams: highlightTypeParams(plugin),
            });
            if (hr?.ref) highlightReprRefsOf(plugin).push(hr.ref);
        }

        if (partnerExpression) {
            const partnerComponent: any = await plugin.builders.structure.tryCreateComponentFromExpression(
                parent, partnerExpression, FocusPartnersKey, { label: 'Focus interaction partners' }
            );
            if (partnerComponent && !disposed) {
                partnerRef = partnerComponent.ref;
                const pr: any = await plugin.builders.structure.representation.addRepresentation(partnerComponent, {
                    type: highlightMode,
                    color: 'element-symbol',
                    colorParams: interactionHighlightColorParams(plugin),
                    size: 'physical',
                    sizeParams: { scale: highlightScale },
                    typeParams: highlightTypeParams(plugin),
                });
                if (pr?.ref) highlightReprRefsOf(plugin).push(pr.ref);
            }
        }

        domLabels.setFromComponentRefs([highlightRef, partnerRef], focusLoci);
        setHighlightedResidues(collectHighlightedResidues(plugin, [highlightRef, partnerRef]));
    };

    const sub = plugin.managers.structure.focus.behaviors.current.subscribe((entry: any) => {
        lastEntry = entry;
        schedule(entry);
    });

    forceRefresh = () => {
        if (disposed || !lastEntry) return;
        activeKey = null;
        schedule(lastEntry);
    };

    return { dispose() { disposed = true; forceRefresh = undefined; sub.unsubscribe(); domLabels.dispose(); void clear(); } };
}

interface FocusVisualsState {
    focus?: { dispose: () => void };
}

const states = new WeakMap<PluginContext, FocusVisualsState>();
/** Highlight representation refs belong to one plugin. A second viewer must not update the first viewer's nodes. */
const highlightReprRefsByPlugin = new WeakMap<PluginContext, string[]>();
const interactionsReprRefByPlugin = new WeakMap<PluginContext, string | undefined>();

function highlightReprRefsOf(plugin: PluginContext): string[] {
    let refs = highlightReprRefsByPlugin.get(plugin);
    if (!refs) {
        refs = [];
        highlightReprRefsByPlugin.set(plugin, refs);
    }
    return refs;
}

function liveHighlightRefs(plugin: PluginContext): string[] {
    const transforms = plugin.state.data.tree.transforms;
    const live = highlightReprRefsOf(plugin).filter(ref => transforms.has(ref));
    highlightReprRefsByPlugin.set(plugin, live);
    return live;
}

let interactionsVisible = true;
let interactionsIncludeWater = true;
let currentInteractionsRef: string | undefined;
let forceRefresh: (() => void) | undefined;
const interactionsVisListeners = new Set<() => void>();

/** 高亮残基列表项 */
export interface HighlightedResidue { chain: string; comp: string; seq: string; }

let highlightedResidues: HighlightedResidue[] = [];
const highlightedResidueListeners = new Set<() => void>();

export function getHighlightedResidues(): HighlightedResidue[] {
    return highlightedResidues;
}

export function subscribeHighlightedResidues(fn: () => void) {
    highlightedResidueListeners.add(fn);
    return { unsubscribe: () => { highlightedResidueListeners.delete(fn); } };
}

function setHighlightedResidues(list: HighlightedResidue[]) {
    highlightedResidues = list;
    for (const fn of highlightedResidueListeners) fn();
}

/** 枚举一个结构里出现过的残基（去重；仅原子 unit，避免 hierarchy 列缺失） */
function residuesOf(structure: Structure): HighlightedResidue[] {
    const result: HighlightedResidue[] = [];
    const seen = new Set<string>();
    const loc = StructureElement.Location.create(structure);
    for (const unit of structure.units) {
        if (!Unit.isAtomic(unit)) continue;
        loc.unit = unit;
        const elements = unit.elements;
        for (let i = 0, il = elements.length; i < il; i++) {
            loc.element = elements[i];
            const chain = StructureProperties.chain.label_asym_id(loc);
            const comp = StructureProperties.atom.label_comp_id(loc);
            const isWater = StructureProperties.entity.type(loc) === 'water';
            const seq = isWater ? '' : String(StructureProperties.residue.auth_seq_id(loc));
            const id = isWater ? `${chain}:${comp}:w:${unit.id}` : `${chain}:${comp}:${seq}`;
            if (seen.has(id)) continue;
            seen.add(id);
            result.push({ chain, comp, seq });
        }
    }
    return result;
}

function collectHighlightedResidues(plugin: PluginContext, refs: (string | undefined)[]): HighlightedResidue[] {
    const result: HighlightedResidue[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
        if (!ref) continue;
        const data = plugin.state.data.cells.get(ref)?.obj?.data;
        if (!data?.units) continue;
        for (const r of residuesOf(data as Structure)) {
            const id = `${r.chain}:${r.comp}:${r.seq}`;
            if (seen.has(id)) continue;
            seen.add(id);
            result.push(r);
        }
    }
    result.sort((a, b) => {
        if (a.chain !== b.chain) return a.chain < b.chain ? -1 : 1;
        const na = parseInt(a.seq, 10), nb = parseInt(b.seq, 10);
        if (!isNaN(na) && !isNaN(nb) && na !== nb) return na - nb;
        return a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0;
    });
    return result;
}

/** 是否显示与水分子的相互作用 */
export function areWaterInteractionsVisible() { return interactionsIncludeWater; }

export function setInteractionsIncludeWater(plugin: PluginContext, include: boolean) {
    interactionsIncludeWater = include;
    forceRefresh?.();
    for (const fn of interactionsVisListeners) fn();
}

/** 显示/隐藏配体-残基相互作用 */
export function setInteractionsVisible(plugin: PluginContext, visible: boolean) {
    interactionsVisible = visible;
    if (currentInteractionsRef) {
        try { plugin.state.data.updateCellState(currentInteractionsRef, { isHidden: !visible }); } catch { /* gone */ }
    }
    for (const fn of interactionsVisListeners) fn();
}

export function areInteractionsVisible() {
    return interactionsVisible;
}

export function subscribeInteractionsVisible(fn: () => void) {
    interactionsVisListeners.add(fn);
    return { unsubscribe: () => { interactionsVisListeners.delete(fn); } };
}

let highlightScale = 0.5;
let highlightLineScale = 2;
let interactionLineScale = 0.2;
let highlightMode: 'ball-and-stick' | 'line' = 'line';

export function getHighlightScale() { return highlightScale; }
export function getHighlightLineScale() { return highlightLineScale; }
export function getInteractionLineScale() { return interactionLineScale; }
export function getHighlightMode() { return highlightMode; }

function highlightTypeParams(plugin: PluginContext) {
    const opts = plugin.managers.structure.component.state.options;
    const h = opts.hydrogens;
    const hydrogenParams = {
        ignoreHydrogens: h !== 'all',
        ignoreHydrogensVariant: (h === 'only-polar' ? 'non-polar' : 'all') as 'all' | 'non-polar',
    };
    const styleParams = { ignoreLight: opts.ignoreLight, material: opts.materialStyle };
    return highlightMode === 'line'
        ? { sizeFactor: highlightLineScale, ...hydrogenParams, ...styleParams }
        : { sizeFactor: 0.16, excludeTypes: ['hydrogen-bond', 'metal-coordination'], ...hydrogenParams, ...styleParams };
}

/** 背景变化时同步 Interaction 高亮残基的碳配色 */
export async function refreshInteractionHighlightColors(plugin: PluginContext) {
    const highlightReprRefs = liveHighlightRefs(plugin);
    if (highlightReprRefs.length === 0) return;
    const colorParams = interactionHighlightColorParams(plugin);
    const b = plugin.build();
    for (const ref of highlightReprRefs) {
        b.to(ref).update((old: any) => {
            if (old.colorTheme?.name !== 'element-symbol') return;
            if (!old.colorTheme.params) old.colorTheme.params = {};
            old.colorTheme.params.carbonColor = colorParams.carbonColor;
        });
    }
    await b.commit({ canUndo: 'Interaction Highlight Carbon' });
}

/** 高亮残基的表现形式：球棍 / line */
export async function setHighlightMode(plugin: PluginContext, mode: 'ball-and-stick' | 'line') {
    highlightMode = mode;
    const highlightReprRefs = liveHighlightRefs(plugin);
    if (highlightReprRefs.length === 0) return;
    const b = plugin.build();
    for (const ref of highlightReprRefs) {
        b.to(ref).update((old: any) => {
            old.type = { name: mode, params: highlightTypeParams(plugin) };
        });
    }
    await b.commit({ canUndo: 'Highlight Mode' });
    for (const fn of interactionsVisListeners) fn();
}

/** 高亮残基球棍的粗细 */
export async function setHighlightScale(plugin: PluginContext, scale: number) {
    highlightScale = scale;
    const highlightReprRefs = liveHighlightRefs(plugin);
    if (highlightReprRefs.length === 0) return;
    const b = plugin.build();
    for (const ref of highlightReprRefs) {
        b.to(ref).update((old: any) => { old.sizeTheme = { ...old.sizeTheme, params: { ...(old.sizeTheme?.params || {}), scale } }; });
    }
    await b.commit({ canUndo: 'Highlight Scale' });
    for (const fn of interactionsVisListeners) fn();
}

/** 高亮残基 line 的粗细 */
export async function setHighlightLineScale(plugin: PluginContext, scale: number) {
    highlightLineScale = scale;
    const highlightReprRefs = liveHighlightRefs(plugin);
    if (highlightReprRefs.length === 0) return;
    const b = plugin.build();
    for (const ref of highlightReprRefs) {
        b.to(ref).update((old: any) => { old.type = { ...old.type, params: { ...old.type.params, sizeFactor: scale } }; });
    }
    await b.commit({ canUndo: 'Highlight Line Scale' });
    for (const fn of interactionsVisListeners) fn();
}

/** 相互作用虚线的粗细 */
export async function setInteractionLineScale(plugin: PluginContext, scale: number) {
    interactionLineScale = scale;
    const interactionsReprRef = interactionsReprRefByPlugin.get(plugin);
    if (!interactionsReprRef || !plugin.state.data.tree.transforms.has(interactionsReprRef)) return;
    const b = plugin.build();
    b.to(interactionsReprRef).update((old: any) => { old.type.params.sizeFactor = scale; });
    await b.commit({ canUndo: 'Interaction Line Scale' });
    for (const fn of interactionsVisListeners) fn();
}

/** 安装：focus 高亮周边残基 + 配体-残基相互作用 */
export function setupFocusVisuals(plugin: PluginContext) {
    let s = states.get(plugin);
    if (!s) {
        s = {};
        states.set(plugin, s);
    }
    s.focus = installFocusVisuals(plugin);
}
