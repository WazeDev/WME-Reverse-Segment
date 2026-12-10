// ==UserScript==
// @name         WME Reverse Segment
// @description  Reverses a selected segment's geometry and swaps all direction-dependent attributes (direction, speed limits, lanes, turns, lane guidance, turn guidance, traffic lights, speed cameras, house number stop points, paths, segment restrictions).
// @namespace    https://github.com/WazeDev/WME-Reverse-Segment
// @license      MIT
// @version      1.3.0
// @match        /^https:\/\/(www|beta)\.waze\.com\/(?!user\/)(.{2,6}\/)?editor\/?.*$/
// @include      /^https:\/\/(www|beta)\.waze\.com\/(?!user\/)(.{2,6}\/)?editor\/?.*$/
// @exclude      *://*.waze.com/user/editor*
// @exclude      *://*.waze.com/editor/sdk/*
// @require      https://greasyfork.org/scripts/24851-wazewrap/code/WazeWrap.js
// @grant        none
// ==/UserScript==

/* global WazeWrap, getWmeSdk */
// for...of and continue are fine in a userscript (no transpiling, so airbnb's regenerator-runtime concern doesn't apply)
/* eslint no-restricted-syntax: ["error", "ForInStatement", "LabeledStatement", "WithStatement"] */
/* eslint-disable no-continue */
// SDK calls are async; the edits of a reverse have to run one after another
/* eslint-disable no-await-in-loop */

(function main() {
  "use strict";

  const SCRIPT_NAME = "WME Reverse Segment";
  const SCRIPT_VERSION = GM_info.script.version;
  const STORAGE_KEY = "wme-reverse-segment";
  const GREASYFORK_URL = "https://greasyfork.org/scripts/604901-wme-reverse-segment";

  const changeLog = [
    { version: "0.9.1", message: "Initial version." },
    { version: "0.10.0", message: "Traffic lights and speed cameras are kept on the same spot with flipped direction." },
    { version: "0.11.0", message: "Turn guidance (TTS, road shields, exit signs, towards, visual instructions), traffic light guidance settings and turn restrictions are now restored." },
    { version: "0.11.1", message: "Fixed reversing next to segments with closures (skip them)." },
    { version: "0.12.0", message: "Keyboard shortcut for Flip A/B (default Alt+R, can be changed in the WME keyboard shortcuts)." },
    { version: "0.12.1", message: "Fixed \"illegal turn\" on save after switching a segment to one-way before reversing." },
    { version: "1.0.0", message: "First public release on Greasy Fork." },
    { version: "1.0.1", message: "Messages name the affected node as node A or node B. Segments with turn guidance you are not allowed to edit (rank) are no longer reversed." },
    { version: "1.0.2", message: "Improved order of the checks. Segments locked above your level are reported as such." },
    { version: "1.1.0", message: "House numbers keep their navigation stop point on the same spot." },
    { version: "1.1.1", message: "Fixed the Flip A/B button missing from the segment panel after a WME update." },
    {
      version: "1.2.0",
      message: "New layer \"Reverse Segment\" (layers menu, Scripts) marks one-way segments with \"B →\" / \"A →\". "
        + "Choose which directions to mark in the new \"Reverse\" script tab.<br>"
        + "Paths (far turns) are now supported: paths going through, starting or ending at the segment are kept, "
        + "including the lane guidance of the segments before it.<br>"
        + "Internal: switched to the asynchronous mode of the WME SDK.",
    },
    { version: "1.3.0", message: "Now supporting segment restrictions: their direction (A→B / B→A) is flipped along with the segment." },
  ];

  // ---------------------------------------------------------------------------
  // Action class cache + am.add hook
  // ConnectSegment, DisconnectSegment and SetTurn are private to the editor
  // bundle. The hook caches them automatically as soon as any matching action
  // runs. One manual connect/turn per session is enough to seed the cache.
  // ---------------------------------------------------------------------------
  let W = null;
  let am = null;

  const _classCache = {};
  function _cache(a) {
    if (!a || !a.constructor) return;
    if (!_classCache[a.constructor.name]) _classCache[a.constructor.name] = a.constructor;
    if (a.subActions) for (const s of a.subActions) _cache(s);
  }

  function getActionClass(name) {
    if (_classCache[name]) return _classCache[name];
    for (const stack of [am._undoStack, am._redoStack]) for (const a of stack) _cache(a);
    return _classCache[name] || null;
  }

  // Replace all undo stack entries added since `start` by one CompositeAction,
  // so the whole operation is a single undo/redo step. The group is pushed via
  // am.add so WME fires its usual events (undo counter etc.); its doAction is a
  // no-op because the wrapped actions are already done. Undo/redo use the
  // inherited undoAction/redoAction, which walk the subActions.
  // Undoing/redoing all subActions in one event batch leaves the map showing a
  // stale segment, so am._undoAction/_redoAction are patched (see bootstrap) to
  // process each subAction on its own first, like separate undo steps would.
  let GroupAction = null;

  function patchUndoForGroups() {
    if (am.__wrsUndoPatched) return;
    const origUndoAction = am._undoAction;
    am._undoAction = function wrsUndoAction(action, opts) {
      if (!GroupAction || !(action instanceof GroupAction) || !this.canUndoAction(action)) return origUndoAction.call(this, action, opts);
      for (let i = action.subActions.length - 1; i >= 0; i--) {
        const sub = action.subActions[i];
        this._undoStack.push(sub);
        origUndoAction.call(this, sub, { supportRedo: false });
      }
      action._subActionsDone = true;
      try { return origUndoAction.call(this, action, opts); } finally { action._subActionsDone = false; }
    };

    const origRedoAction = am._redoAction;
    am._redoAction = function wrsRedoAction(action, ...rest) {
      if (!GroupAction || !(action instanceof GroupAction) || !this.canRedoAction(action)) return origRedoAction.call(this, action, ...rest);
      for (const sub of action.subActions) {
        this._redoStack.push(sub);
        origRedoAction.call(this, sub);
        this._undoStack.splice(this._undoStack.indexOf(sub), 1);
      }
      action._subActionsDone = true;
      try { return origRedoAction.call(this, action, ...rest); } finally { action._subActionsDone = false; }
    };
    am.__wrsUndoPatched = true;
  }

  function groupActionsSince(start, description) {
    const added = am._undoStack.slice(start);
    if (added.length < 2) return;

    if (!GroupAction) {
      let Composite = null;
      for (let c = added[0].constructor; c && c !== Function.prototype; c = Object.getPrototypeOf(c)) if (c.name === "CompositeAction") { Composite = c; break; }
      if (!Composite) { console.warn("[WME RS] CompositeAction class not found – undo steps not grouped."); return; }
      GroupAction = class ReverseSegmentAction extends Composite {
        // eslint-disable-next-line class-methods-use-this
        doAction() { return true; }
        undoAction(dm) { if (!this._subActionsDone) super.undoAction(dm); }
        redoAction(dm) { if (!this._subActionsDone) super.redoAction(dm); }
      };
    }

    am._undoStack.splice(start, added.length);
    am.add(new GroupAction({ _description: description, description }, added));
  }

  const samePt = (a, b, eps = 1e-7) => Math.abs(a[0] - b[0]) < eps && Math.abs(a[1] - b[1]) < eps;

  // ---------------------------------------------------------------------------
  // connectEndToEnd
  // ---------------------------------------------------------------------------
  async function connectEndToEnd(segIdA, segIdB, sdk, createDefaultTurns = true) {
    const ConnectSegment = getActionClass("ConnectSegment");
    const DisconnectSegment = getActionClass("DisconnectSegment");
    if (!ConnectSegment || !DisconnectSegment) {
      console.warn("[WME RS] Action classes not cached yet. Manually connect two segments once to seed the cache.");
      return;
    }

    const segA = W.model.segments.objects[segIdA];
    const segB = W.model.segments.objects[segIdB];
    if (!segA || !segB) { console.warn("[WME RS] Segment(s) not found:", segIdA, segIdB); return; }

    const gA = segA.getGeometry();
    const gB = segB.getGeometry();
    const lastA = gA.coordinates.length - 1;
    const lastB = gB.coordinates.length - 1;

    let aWhich = null;
    let bWhich = null;
    for (const [ai, aw] of [[0, "fromNodeID"], [lastA, "toNodeID"]]) {
      if (samePt(gA.coordinates[ai], gB.coordinates[0])) { aWhich = aw; bWhich = "fromNodeID"; break; }
      if (samePt(gA.coordinates[ai], gB.coordinates[lastB])) { aWhich = aw; bWhich = "toNodeID"; break; }
    }
    if (!aWhich) { console.warn("[WME RS] No overlapping endpoint found."); return; }

    const aNode = W.model.nodes.objects[segA.getAttribute(aWhich)];
    const bNode = W.model.nodes.objects[segB.getAttribute(bWhich)];
    if (aNode === bNode) return;

    if (!aNode || !bNode) throw new Error(`node missing while connecting ${segIdA} -> ${segIdB}`);

    const run = () => {
      am.add(new DisconnectSegment(segA, aNode, { deleteNode: true }));
      am.add(new ConnectSegment(bNode, segA, { createDefaultTurns }));
    };

    if (sdk && sdk.Editing && sdk.Editing.doActions) await sdk.Editing.doActions(run, "Connect segments end-to-end");
    else run();

    // ConnectSegment reports success even when WME skips it (e.g. read-only node)
    if (segA.getAttribute(aWhich) !== bNode.getID()) throw new Error(`segment ${segIdA} could not be connected to node ${bNode.getID()}`);
  }

  // ---------------------------------------------------------------------------
  // Internal turn data
  // The SDK only exposes flags for turn guidance (TTS, shields, ...), not the
  // data itself. The internal TurnData holds everything (state, lanes, turn
  // guidance, map entity guidance, restrictions) and is copied as a whole.
  // ---------------------------------------------------------------------------
  const GUIDANCE_FLAGS = {
    hasCustomTTS: "TTS",
    hasShieldsPopulated: "road shields",
    hasTowardsGuidance: "towards",
    hasTurnGuidance: "turn guidance",
    hasVisualInstruction: "visual instruction",
  };

  function getInternalTurn(fromSegmentId, fromFwd, toSegmentId, toFwd) {
    const tg = W.model.turnGraph;
    const anyTurn = tg.getAllTurns()[0];
    if (!anyTurn) return null;
    const Vertex = anyTurn.getFromVertex().constructor;
    const dir = fwd => (fwd ? "fwd" : "rev");
    return tg.getTurn(new Vertex(fromSegmentId, dir(fromFwd)), new Vertex(toSegmentId, dir(toFwd)));
  }

  // Map entity guidance = traffic light / sign "Show"/"At" settings
  const countEntityGuidance = turnData => (turnData?.getMapEntitiesGuidance?.() ?? []).filter(e => !(e.isEffectivelyDefault?.() ?? false)).length;

  const countRestrictions = turnData => (turnData?.getRestrictions?.() ?? turnData?.restrictions ?? []).length;

  // ---------------------------------------------------------------------------
  // Preconditions
  // Both end nodes are disconnected and reconnected, so they must be fully
  // editable as well. A connected segment locked above the editor's rank makes
  // its node read-only, and WME then silently skips the reconnect.
  // ---------------------------------------------------------------------------
  // eslint-disable-next-line no-bitwise
  const NODE_EDIT_FLAGS = 1 | 4 | 8; // EDIT_GEOMETRY | EDIT_OPEN_TURNS | EDIT_CLOSE_TURNS

  // Rank as used by WME internally: 0-based (L1 = 0)
  function getUserRank() {
    const { user } = W.loginManager;
    return user?.getAttribute?.("rank") ?? user?.attributes?.rank ?? user?.rank ?? 0;
  }

  // Reversing changes geometry, properties (lanes, speed limits), direction and the
  // turns of the segment; connected segments only need their turns to be editable.
  // hasPermissions() without a permission is already true if suggesting is allowed.
  const SEGMENT_PERMISSIONS = ["EDIT_GEOMETRY", "EDIT_PROPERTIES", "EDIT_DIRECTIONS", "EDIT_CONNECTIONS"];
  const NEIGHBOR_PERMISSIONS = ["EDIT_CONNECTIONS"];

  // Returns why the segment can't be fully edited (e.g. locked higher), or null if it can
  async function getEditBlocker(segmentId, permissions, sdk) {
    const allowed = await Promise.all(permissions.map(permission => sdk.DataModel.Segments.hasPermissions({ segmentId, permission })));
    if (allowed.every(Boolean)) return null;
    const lockRank = W.model.segments.getObjectById(segmentId)?.getAttribute("lockRank");
    const rank = getUserRank();
    if (lockRank != null && lockRank > rank) return `is locked at level ${lockRank + 1} (your level: ${rank + 1})`;
    return "can't be fully edited by you";
  }

  // Mirrors WME's check for country/rank based permissions such as
  // "allowEditingTurnGuidanceRank": a boolean user permission wins, otherwise the
  // country's minimum rank applies; null means nobody may edit it.
  function hasRankPermission(key, countryId) {
    const id = countryId ?? W.model.getTopCountry?.()?.getID();
    if (id == null) return false;
    let value = W.model.getUserPermissions?.()?.[id]?.[key];
    if (typeof value !== "boolean") value = W.model.countries?.getObjectById(id)?.getAttribute(key) ?? null;
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return getUserRank() >= value;
    return false;
  }

  function getSegmentCountryId(seg) {
    const street = W.model.streets.getObjectById(seg.getAttribute("primaryStreetID"));
    const city = street && W.model.cities.getObjectById(street.getAttribute("cityID"));
    return city?.getAttribute("countryID") ?? null;
  }

  // Turn guidance of a turn can be edited if its from segment allows it and the
  // editor's rank is high enough for the country (same as WME's turn panel).
  function canEditTurnGuidance(fromSegmentId) {
    const seg = W.model.segments.getObjectById(fromSegmentId);
    if (!seg?.canEditTurnGuidance?.()) return false;
    return hasRankPermission("allowEditingTurnGuidanceRank", getSegmentCountryId(seg));
  }

  // Path turns (far turns) the segment is part of: going through it (in their
  // segmentPath) as well as starting or ending at it (found via the segment's pathIds).
  function getSegmentPaths(segmentId) {
    const seg = W.model.segments.getObjectById(segmentId);
    if (!seg || !W.model.turnGraph.getPathsGoingThroughSegment) return [];
    return W.model.turnGraph.getPathsGoingThroughSegment(seg);
  }

  // Vertex ids look like "420423416f" (A->B) or "420423416r" (B->A)
  const vertexSegmentId = vertex => parseInt(vertex.getID(), 10);
  const isFwdVertex = vertex => vertex.getID().endsWith("f");

  // All turns from and to the segment
  async function getSegmentTurns(segmentId, sdk) {
    const { Turns } = sdk.DataModel;
    const [from, to] = await Promise.all([Turns.getTurnsFromSegment({ segmentId }), Turns.getTurnsToSegment({ segmentId })]);
    return [...from, ...to];
  }

  // Returns why the segment can't be reversed, or null if it can
  async function getReverseBlocker(segmentId, sdk) {
    const segment = await sdk.DataModel.Segments.getById({ segmentId });
    if (!segment) return "segment not found";
    if (await sdk.DataModel.Segments.connectsToBigJunction({ segmentId })) return "segment is part of a big junction";
    // Closures take edit rights away (geometry, direction), so check them first
    if (segment.hasClosures) return "segment has active closures";
    const editBlocker = await getEditBlocker(segmentId, SEGMENT_PERMISSIONS, sdk);
    if (editBlocker) return `segment ${editBlocker}, edits could only be submitted for review`;
    for (const [end, nodeId] of [["A", segment.fromNodeId], ["B", segment.toNodeId]]) {
      if (nodeId == null) continue;
      const nodeName = `node ${end} (id ${nodeId})`;
      const node = W.model.nodes.getObjectById(nodeId);
      if (!node) return `${nodeName} is not loaded`;
      for (const segId of node.getAttribute("segIDs") || []) if (!W.model.segments.getObjectById(segId)) return `connected segment ${segId} at ${nodeName} is not loaded`;
      for (const segId of node.getAttribute("segIDs") || []) {
        if (segId === +segmentId) continue;
        if ((await sdk.DataModel.Segments.getById({ segmentId: segId }))?.hasClosures) return `connected segment ${segId} at ${nodeName} has closures`;
        const neighborBlocker = await getEditBlocker(segId, NEIGHBOR_PERMISSIONS, sdk);
        if (neighborBlocker) return `connected segment ${segId} at ${nodeName} ${neighborBlocker}`;
      }
      // eslint-disable-next-line no-bitwise
      if ((node.getAttribute("permissions") & NODE_EDIT_FLAGS) !== NODE_EDIT_FLAGS) return `insufficient permissions on ${nodeName} (a connected segment is not fully editable)`;
    }
    // Restoring the turns rewrites their turn guidance, which needs the rights for it
    const turns = await getSegmentTurns(segmentId, sdk);
    const guided = turns.find(t => t.isAllowed && Object.keys(GUIDANCE_FLAGS).some(f => t[f]) && !canEditTurnGuidance(t.fromSegmentId));
    if (guided) {
      // Turns leaving A->B and entering B->A pass node B, all others node A
      const atB = guided.fromSegmentId === +segmentId ? guided.fromSegmentFwd : !guided.toSegmentFwd;
      const [end, nodeId] = atB ? ["B", segment.toNodeId] : ["A", segment.fromNodeId];
      return `a turn at node ${end} (id ${nodeId}) has turn guidance you are not allowed to edit`;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // reverseSegment
  // ---------------------------------------------------------------------------
  async function reverseSegment(segmentId, sdk) {
    const showBlocker = blocker => {
      const msg = `Segment ${segmentId} can't be reversed: ${blocker}.`;
      console.log("[WME RS]", msg);
      WazeWrap.Alerts.warning(SCRIPT_NAME, msg);
    };
    let blocker = await getReverseBlocker(segmentId, sdk);
    if (blocker) { showBlocker(blocker); return; }

    // House numbers are only in the data model once loaded (e.g. house number editor),
    // but their stop points have to be put back after the reverse
    try {
      await sdk.DataModel.HouseNumbers.fetchHouseNumbers({ segmentIds: [segmentId] });
    } catch (e) {
      console.warn("[WME RS] fetchHouseNumbers", e);
      showBlocker("its house numbers could not be loaded");
      return;
    }
    // Anything could have changed while loading
    blocker = await getReverseBlocker(segmentId, sdk);
    if (blocker) { showBlocker(blocker); return; }

    const start = am._undoStack.length;
    try {
      await reverseSegmentSteps(segmentId, sdk);
    } catch (e) {
      // Never leave a half reversed segment behind
      console.error("[WME RS] Reverse failed, undoing all changes.", e);
      for (let guard = 1000; am._undoStack.length > start && guard > 0; guard--) am.undo();
      WazeWrap.Alerts.error(SCRIPT_NAME, `Segment ${segmentId} could not be reversed (${e.message}). All changes have been undone.`);
      return;
    }
    groupActionsSince(start, `Reverse segment ${segmentId}`);
  }

  async function reverseSegmentSteps(segmentId, sdk) {
    const segment = await sdk.DataModel.Segments.getById({ segmentId });

    const { fwdSpeedLimit } = segment;
    const { revSpeedLimit } = segment;
    const { isAtoB } = segment;
    const { isBtoA } = segment;
    const fromLanesInfo = segment.fromLanesInfo ? structuredClone(segment.fromLanesInfo) : null;
    const toLanesInfo = segment.toLanesInfo ? structuredClone(segment.toLanesInfo) : null;

    // Point hazards (traffic lights, speed cameras, ...) are placed relative to the
    // segment direction (traffic lights: REV = A end, FWD = B end). Remember them so
    // they can be put back on the same physical spot with flipped direction afterwards.
    const hazards = W.model.permanentHazards.getObjectArray()
      .filter(h => h.getAttribute("segmentId") === +segmentId && h.getGeometry()?.type === "Point")
      .map(h => ({ id: h.getID(), direction: h.getAttribute("direction"), geometry: structuredClone(h.getGeometry()) }));

    // House numbers: WME re-snaps the stop point (fractionPoint) on every geometry
    // change (side is updated by WME itself). Remember the stop points so they can be
    // put back on the same spot afterwards.
    // Segment restrictions (internal objects with isBidi/isForward/with)
    const restrictions = [...(W.model.segments.getObjectById(segmentId).getAttribute("restrictions") || [])];
    if (restrictions.some(r => typeof r?.isBidi !== "function" || typeof r.isForward !== "function" || typeof r.with !== "function")) {
      throw new Error("unknown format of the segment restrictions");
    }

    const houseNumbers = (W.model.segmentHouseNumbers?.getObjectArray() || [])
      .filter(h => h.getAttribute("segID") === +segmentId && h.getAttribute("fractionPoint")?.type === "Point")
      .map(h => ({ id: h.getID(), number: h.getAttribute("number"), fractionPoint: structuredClone(h.getAttribute("fractionPoint")) }));

    // Paths (far turns) the segment is part of: a path turn from a segment over one or
    // more segments in between (segmentPath) to another segment. Disconnecting the
    // segment deletes them, so they are created again afterwards like WME's own
    // SetPathTurn does.
    const paths = getSegmentPaths(segmentId).map(turn => ({ turn, segmentPath: (turn.getTurnData().getSegmentPath?.() ?? []).map(Number) }));

    const { Turns } = sdk.DataModel;

    const grabTurn = t => {
      const turnData = getInternalTurn(t.fromSegmentId, t.fromSegmentFwd, t.toSegmentId, t.toSegmentFwd)?.getTurnData() ?? null;
      return {
        id: t.id,
        isAllowed: t.isAllowed,
        fromSegmentId: t.fromSegmentId,
        fromSegmentFwd: t.fromSegmentFwd,
        toSegmentId: t.toSegmentId,
        toSegmentFwd: t.toSegmentFwd,
        lanes: t.lanes ? structuredClone(t.lanes) : null,
        hasCustomTTS: t.hasCustomTTS,
        hasShieldsPopulated: t.hasShieldsPopulated,
        hasTowardsGuidance: t.hasTowardsGuidance,
        hasTurnGuidance: t.hasTurnGuidance,
        hasVisualInstruction: t.hasVisualInstruction,
        // Snapshot before anything is changed (lane counts are cleared below)
        turnData,
        entityGuidance: countEntityGuidance(turnData),
        restrictions: countRestrictions(turnData),
      };
    };
    const allTurns = (await getSegmentTurns(segmentId, sdk)).map(grabTurn);

    const fromTurns = allTurns.filter(t => t.fromSegmentId === segmentId);
    const sides = [
      {
        name: "A_TO_B",
        captureDir: "A_TO_B",
        restoreDir: "B_TO_A",
        laneCount: segment.fromNodeLanesCount,
        turns: fromTurns.filter(t => t.fromSegmentFwd === true),
      },
      {
        name: "B_TO_A",
        captureDir: "B_TO_A",
        restoreDir: "A_TO_B",
        laneCount: segment.toNodeLanesCount,
        turns: fromTurns.filter(t => t.fromSegmentFwd === false),
      },
    ];

    // Clear lane counts before disconnect (only if non-zero)
    for (const side of sides) {
      if (side.laneCount === 0) continue;
      try { await Turns.setSegmentTurnsLaneCount({ segmentId, laneDirection: side.captureDir, laneCount: 0 }); } catch (e) { console.warn("[WME RS] clear lane count", side.name, e); }
    }

    // Collect neighbours before disconnecting
    const neighborIds = new Set();
    for (const nodeId of [segment.fromNodeId, segment.toNodeId]) {
      if (nodeId == null) continue;
      const node = await sdk.DataModel.Nodes.getById({ nodeId });
      if (!node) continue;
      for (const segId of (node.connectedSegmentIds || [])) if (segId !== segmentId) neighborIds.add(segId);
    }

    // Shift endpoints to disconnect both nodes
    const endpointsMoved = structuredClone(segment.geometry);
    const c = endpointsMoved.coordinates;
    const last = c.length - 1;
    c[0] = [c[0][0] + 0.0001, c[0][1]];
    c[last] = [c[last][0] + 0.0001, c[last][1]];
    await sdk.DataModel.Segments.updateSegment({ segmentId, geometry: endpointsMoved });

    // Reversed geometry + swap all direction-dependent attributes
    const inverted = structuredClone(segment.geometry);
    inverted.coordinates.reverse();
    {
      const update = { segmentId, geometry: inverted };
      if (isAtoB) update.direction = "B_TO_A";
      else if (isBtoA) update.direction = "A_TO_B";
      if (fromLanesInfo != null || toLanesInfo != null) {
        update.fromLanesInfo = toLanesInfo;
        update.toLanesInfo = fromLanesInfo;
      }
      if (fwdSpeedLimit !== revSpeedLimit) {
        update.fwdSpeedLimit = revSpeedLimit;
        update.revSpeedLimit = fwdSpeedLimit;
      }
      await sdk.DataModel.Segments.updateSegment(update);
    }

    // Segment restrictions (permanent and scheduled) apply to A->B, B->A or both
    // directions. The SDK can't edit them, so the internal list is written back
    // with each one-way restriction flipped (same as WME Reverse Nodes does).
    if (restrictions.some(r => !r.isBidi())) {
      const UpdateObject = getActionClass("UpdateObject");
      if (!UpdateObject) throw new Error("UpdateObject class not cached, segment restrictions can't be flipped");
      const flipped = restrictions.map(r => (r.isBidi() ? r : r.with({ direction: r.isForward() ? "REV" : "FWD" })));
      am.add(new UpdateObject(W.model.segments.getObjectById(segmentId), { restrictions: flipped }));
      // Never save a segment whose restrictions apply to the wrong direction
      const now = W.model.segments.getObjectById(segmentId).getAttribute("restrictions") || [];
      if (now.length !== restrictions.length || now.some((r, i) => !restrictions[i].isBidi() && r.isForward() === restrictions[i].isForward())) {
        throw new Error("segment restrictions could not be flipped");
      }
    }

    // Reconnect to all original neighbours (turns restored below)
    for (const neighborId of neighborIds) await connectEndToEnd(segmentId, neighborId, sdk, false);

    // Flip hazard direction and pin it to its original position. Runs last, because
    // WME re-snaps hazards (e.g. speed cameras) while turns and lanes are restored.
    const restoreHazards = () => {
      if (!hazards.length) return;
      const UpdateObject = getActionClass("UpdateObject");
      if (!UpdateObject) { console.warn("[WME RS] UpdateObject class not cached – hazards not restored."); return; }
      for (const hz of hazards) {
        const hazard = W.model.permanentHazards.getObjectById(hz.id);
        if (!hazard) { console.warn("[WME RS] hazard not found:", hz.id); continue; }
        const attrs = { geoJSONGeometry: hz.geometry };
        const direction = { FWD: "REV", REV: "FWD" }[hz.direction];
        if (direction) attrs.direction = direction;
        try { am.add(new UpdateObject(hazard, attrs)); } catch (e) { console.warn("[WME RS] hazard", hz.id, e); }
      }
    };

    // Uses the SDK (same action as moving the stop point by hand): a plain UpdateObject
    // is serialized without the segment and rejected on save.
    const restoreHouseNumbers = async() => {
      const failed = [];
      for (const old of houseNumbers) {
        try {
          await sdk.DataModel.HouseNumbers.moveHouseNumberFractionPoint({ houseNumberId: old.id, fractionPoint: old.fractionPoint });
        } catch (e) {
          console.warn("[WME RS] house number", old.id, e);
          failed.push(old.number);
        }
      }
      if (!failed.length) return;
      const msg = `Segment ${segmentId}: could not restore the stop point of house number(s) ${failed.join(", ")}. Please check them or undo.`;
      console.warn("[WME RS]", msg);
      WazeWrap.Alerts.warning(SCRIPT_NAME, msg);
    };

    // Same as WME's SetPathTurn: the path turn with a new path id, and that id in the
    // pathIds of every segment of the path. The old id was deleted with the path.
    // A path starting or ending at the reversed segment now uses its other direction.
    // Paths that can't be driven any more (one-way) are dropped, like turns.
    let expectedPaths = paths.length;
    const restorePaths = async() => {
      if (!paths.length) return;
      const SetTurn = getActionClass("SetTurn");
      const UpdateObject = getActionClass("UpdateObject");
      const tg = W.model.turnGraph;
      const flipVertex = v => (vertexSegmentId(v) === +segmentId ? new v.constructor(+segmentId, isFwdVertex(v) ? "rev" : "fwd") : v);
      let failed = 0;
      for (const { turn, segmentPath } of paths) {
        try {
          const from = flipVertex(turn.getFromVertex());
          const to = flipVertex(turn.getToVertex());
          const drivable = async v => isDrivable(vertexSegmentId(v), isFwdVertex(v));
          if (!await drivable(from) || !await drivable(to)) { expectedPaths--; continue; }
          const oldId = turn.getTurnData().getPathID();
          const newId = tg.generateUniquePathID();
          am.add(new SetTurn(tg, turn.withFromVertex(from).withToVertex(to).withTurnData(turn.getTurnData().withPathID(newId)), {}));
          const segIds = [vertexSegmentId(turn.getFromVertex()), ...segmentPath, vertexSegmentId(turn.getToVertex())];
          for (const segId of new Set(segIds)) {
            const s = W.model.segments.getObjectById(segId);
            if (!s) throw new Error(`segment ${segId} of the path is not loaded`);
            const pathIds = (s.getAttribute("pathIds") || []).filter(id => id !== oldId && id !== newId);
            am.add(new UpdateObject(s, { pathIds: [...pathIds, newId] }));
          }
        } catch (e) {
          console.warn("[WME RS] path", turn.toString?.(), e);
          failed++;
        }
      }
      if (!failed) return;
      const msg = `Segment ${segmentId}: could not restore ${failed} path(s) (far turns). Please check the lanes of the segments before it or undo.`;
      console.warn("[WME RS]", msg);
      WazeWrap.Alerts.warning(SCRIPT_NAME, msg);
    };

    // Direction flags of a turn after reverse (only the reversed segment flips)
    const newFwd = (segId, fwd) => (segId === +segmentId ? !fwd : fwd);

    // Turns against a one-way direction keep their allowed state in WME (e.g. after
    // switching a segment to one-way), but setting them explicitly is rejected on
    // save ("illegal turn"). Only restore turns that can be driven after reverse.
    // Unknown direction (neither A->B nor B->A) counts as drivable.
    const isDrivable = async(segId, fwd) => {
      const s = await sdk.DataModel.Segments.getById({ segmentId: segId });
      if (!s || s.isTwoWay || (!s.isAtoB && !s.isBtoA)) return true;
      return fwd ? s.isAtoB : s.isBtoA;
    };
    // Evaluated once after the reverse (the direction of the segment has changed)
    const restorableIds = new Set();
    for (const old of allTurns) {
      if (old.isAllowed
        && await isDrivable(old.fromSegmentId, newFwd(old.fromSegmentId, old.fromSegmentFwd))
        && await isDrivable(old.toSegmentId, newFwd(old.toSegmentId, old.toSegmentFwd))) restorableIds.add(old.id);
    }
    const isRestorable = old => restorableIds.has(old.id);

    // Compare the restored turns with the snapshot and warn about anything lost
    const verifyTurns = async() => {
      const newTurns = await getSegmentTurns(segmentId, sdk);
      const lost = new Set();
      for (const old of allTurns) {
        if (!isRestorable(old)) continue;
        const fromFwd = newFwd(old.fromSegmentId, old.fromSegmentFwd);
        const toFwd = newFwd(old.toSegmentId, old.toSegmentFwd);
        const now = newTurns.find(t => t.fromSegmentId === old.fromSegmentId && t.fromSegmentFwd === fromFwd
          && t.toSegmentId === old.toSegmentId && t.toSegmentFwd === toFwd);
        if (!now || !now.isAllowed) { lost.add("allowed turns"); continue; }
        for (const [flag, label] of Object.entries(GUIDANCE_FLAGS)) if (old[flag] && !now[flag]) lost.add(label);
        const turnData = getInternalTurn(old.fromSegmentId, fromFwd, old.toSegmentId, toFwd)?.getTurnData();
        if (countEntityGuidance(turnData) < old.entityGuidance) lost.add("traffic light guidance");
        if (countRestrictions(turnData) < old.restrictions) lost.add("turn restrictions");
      }
      if (getSegmentPaths(segmentId).length < expectedPaths) lost.add("paths (far turns)");
      if (!lost.size) return;
      const msg = `Segment ${segmentId}: could not restore ${[...lost].join(", ")}. Please check the turns or undo.`;
      console.warn("[WME RS]", msg);
      WazeWrap.Alerts.warning(SCRIPT_NAME, msg);
    };

    // Restore allowed turns including all turn data (guidance, restrictions, ...)
    const SetTurn = getActionClass("SetTurn");
    if (!SetTurn) { console.warn("[WME RS] SetTurn class not cached. Manually set a turn once to seed the cache."); restoreHazards(); await restoreHouseNumbers(); await verifyTurns(); return; }

    const tg = W.model.turnGraph;
    const newIdByOld = new Map();

    for (const old of allTurns) {
      if (!isRestorable(old)) continue;
      const existing = getInternalTurn(
        old.fromSegmentId,
        newFwd(old.fromSegmentId, old.fromSegmentFwd),
        old.toSegmentId,
        newFwd(old.toSegmentId, old.toSegmentFwd),
      );
      if (!existing) { console.warn("[WME RS] turn not in graph:", old.fromSegmentId, "->", old.toSegmentId); continue; }
      let restored = null;
      if (old.turnData) {
        try {
          restored = existing.withTurnData(old.turnData.withState(1));
          am.add(new SetTurn(tg, restored, {}));
        } catch (e) {
          console.warn("[WME RS] SetTurn with original turn data", old.fromSegmentId, "->", old.toSegmentId, e);
          restored = null;
        }
      }
      // Fallback: at least allow the turn
      if (!restored) {
        try {
          restored = existing.withTurnData(existing.getTurnData().withState(1));
          am.add(new SetTurn(tg, restored, {}));
        } catch (e) { console.warn("[WME RS] SetTurn", old.fromSegmentId, "->", old.toSegmentId, e); continue; }
      }
      newIdByOld.set(old.id, restored.getID());
    }

    // Restore lane counts and lane guidance per direction
    for (const side of sides) {
      if (side.turns.length === 0) continue;
      try { await Turns.setSegmentTurnsLaneCount({ segmentId, laneDirection: side.restoreDir, laneCount: side.laneCount }); } catch (e) { console.warn("[WME RS] setSegmentTurnsLaneCount", side.name, e); }

      for (const old of side.turns) {
        if (!old.lanes || !isRestorable(old)) continue;
        const newTurnId = newIdByOld.get(old.id);
        if (!newTurnId) { console.warn("[WME RS] no new turn ID for", old.id); continue; }
        const laneIndexes = [];
        for (let i = old.lanes.fromLaneIndex; i <= old.lanes.toLaneIndex; i++) laneIndexes.push(i);
        try { await Turns.setTurnLaneGuidance({ turnId: newTurnId, laneIndexes }); } catch (e) { console.warn("[WME RS] setTurnLaneGuidance", newTurnId, e); }
      }
    }

    await restorePaths();
    restoreHazards();
    await restoreHouseNumbers();
    await verifyTurns();
  }

  // ---------------------------------------------------------------------------
  // UI injection
  // ---------------------------------------------------------------------------
  let sdk = null;

  const INFO_TIP = "Reverses the selected segment's geometry and swaps direction-dependent attributes (direction, speed limits, lanes, "
    + "turns incl. turn guidance and restrictions, traffic lights, speed cameras, house number stop points, paths, segment restrictions). Not supported for segments that are part of a big junction, "
    + "have closures or you can't fully edit (both also apply to the segments connected to it).";

  // The level section used to have the class "segment-level-select". Now it is an
  // unnamed div (with hashed CSS module classes) directly in the segment form, so
  // start from the level dropdown and walk up to the form's child.
  function findLevelSection(panel) {
    const legacy = panel.querySelector(".segment-level-select");
    if (legacy) return legacy;
    const select = panel.querySelector("wz-select[name=level]");
    if (!select) return null;
    let el = select;
    while (el.parentElement && el.parentElement !== panel && el.parentElement.tagName !== "FORM") el = el.parentElement;
    return el;
  }

  async function injectButton() {
    // Only inject when a single segment is selected and panel is present
    const panel = document.querySelector(".segment-edit-section");
    if (!panel) return;
    if (document.getElementById("wrs-container")) return;

    // Find the anchor element to insert after
    const levelSelect = findLevelSection(panel);
    if (!levelSelect) { console.warn("[WME RS] Level selection not found in the segment panel – button not added."); return; }

    const container = document.createElement("div");
    container.id = "wrs-container";
    container.innerHTML = `
      <wz-label>Reverse Segment</wz-label>
      <div style="display:flex; flex-direction:row; align-items:center; margin: 0 5px;">
        <wz-button color="secondary" size="sm" type="button" id="wrs-btn">
          <i class="w-icon w-icon-switch"></i>
          Flip A/B
        </wz-button>
        <span class="wrs-info" style="margin-left:0.5rem;" role="button" tabindex="0"
              data-tip="${INFO_TIP}">
          <i class="w-icon w-icon-info" style="font-size:1.25rem;"></i>
        </span>
        <span id="wrs-reason" class="wrs-reason" hidden></span>
      </div>
    `;

    levelSelect.insertAdjacentElement("afterend", container);

    container.querySelectorAll(".wrs-info").forEach(setupInfoTooltip);

    // Local references: the panel may be replaced while the blocker is determined
    const btn = container.querySelector("#wrs-btn");
    btn.addEventListener("click", flipSelectedSegment);
    const selected = await sdk.Editing.getSelection();
    if (selected && selected.ids.length === 1) {
      const blocker = await getReverseBlocker(selected.ids[0], sdk);
      if (blocker && container.isConnected) {
        btn.setAttribute("disabled", "true");
        // Disabled buttons may not receive hover events, so the row carries the title too
        btn.title = blocker;
        btn.parentElement.title = blocker;
        const reason = container.querySelector("#wrs-reason");
        reason.textContent = blocker.charAt(0).toUpperCase() + blocker.slice(1);
        reason.hidden = false;
      }
    }
  }

  let flipRunning = false;

  async function flipSelectedSegment() {
    if (!sdk) { console.warn("[WME RS] SDK not ready."); return; }
    // Ignore repeated clicks / shortcut presses while a reverse is running
    if (flipRunning) return;
    const selected = await sdk.Editing.getSelection();
    if (!selected || selected.objectType !== "segment" || selected.ids.length !== 1) {
      WazeWrap.Alerts.info(SCRIPT_NAME, "Please select exactly one segment.");
      return;
    }
    // Shows why the segment can't be reversed, if so
    flipRunning = true;
    try { await reverseSegment(selected.ids[0], sdk); } finally { flipRunning = false; }
  }

  // ---------------------------------------------------------------------------
  // Keyboard shortcut
  // Registered via the SDK, so it shows up in (and can be changed via) the WME
  // keyboard shortcuts dialog. Changed keys are saved when the dialog changes
  // and on unload, and restored on the next start.
  // ---------------------------------------------------------------------------
  const SHORTCUT_ID = "wme-reverse-segment-flip";
  const SHORTCUT_DESCRIPTION = "Flip A/B of the selected segment";
  const DEFAULT_SHORTCUT_KEYS = "A+82"; // Alt+R

  async function initShortcut() {
    const shortcut = {
      shortcutId: SHORTCUT_ID,
      description: SHORTCUT_DESCRIPTION,
      shortcutKeys: loadSettings().shortcutKeys ?? DEFAULT_SHORTCUT_KEYS,
      callback: flipSelectedSegment,
    };
    try {
      if (shortcut.shortcutKeys && await sdk.Shortcuts.areShortcutKeysInUse({ shortcutKeys: shortcut.shortcutKeys })) {
        console.warn("[WME RS] Shortcut keys already in use:", shortcut.shortcutKeys);
        shortcut.shortcutKeys = null;
      }
      await sdk.Shortcuts.createShortcut(shortcut);
    } catch (e) {
      console.warn("[WME RS] Failed to create shortcut, registering it without keys.", e);
      try { await sdk.Shortcuts.createShortcut({ ...shortcut, shortcutKeys: null }); } catch (e2) { console.error("[WME RS] createShortcut", e2); }
    }

    window.addEventListener("beforeunload", saveShortcut);

    // Save right away when the keys are changed in the keyboard shortcuts dialog
    document.addEventListener("click", e => {
      if (!e.target.closest?.("#keyboard-dialog-link")) return;
      setTimeout(() => {
        const dialog = document.querySelector("#wz-dialog-container");
        if (dialog) new MutationObserver(saveShortcut).observe(dialog, { subtree: true, childList: true, characterData: true });
      }, 100);
    });
  }

  async function saveShortcut() {
    let current;
    try { current = (await sdk.Shortcuts.getAllShortcuts()).find(s => s.shortcutId === SHORTCUT_ID); } catch (e) { return; }
    if (!current) return;
    const keys = formatShortcutKeys(current.shortcutKeys);
    const settings = loadSettings();
    if (settings.shortcutKeys === keys) return;
    settings.shortcutKeys = keys;
    saveSettings(settings);
  }

  // getAllShortcuts returns "<modifiers>,<keyCode>" (e.g. "1,81"), createShortcut
  // expects "<C|S|A>+<keyCode>" (e.g. "C+81"), see
  // https://www.waze.com/editor/sdk/interfaces/index.SDK.KeyboardShortcut.html#shortcutkeys
  function formatShortcutKeys(input) {
    if (!input) return "";
    if (!input.includes(",")) return input;
    const [mods, key] = input.split(",");
    const m = parseInt(mods, 10);
    if (!m) return key;
    // eslint-disable-next-line no-bitwise
    const prefix = (m & 1 ? "C" : "") + (m & 2 ? "S" : "") + (m & 4 ? "A" : "");
    return `${prefix}+${key}`;
  }

  // ---------------------------------------------------------------------------
  // Settings (localStorage)
  // ---------------------------------------------------------------------------
  function loadSettings() {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {}; } catch (e) { return {}; }
  }

  function saveSettings(settings) {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch (e) { /* storage unavailable */ }
  }

  // ---------------------------------------------------------------------------
  // Info tooltips: shown on hover, pinned on click/tap, closed on outside click or Esc
  // ---------------------------------------------------------------------------
  let tipEl = null;
  let tipOwner = null;
  let tipPinned = false;

  function showTip(owner) {
    if (!tipEl) {
      tipEl = document.createElement("div");
      tipEl.id = "wrs-tooltip";
      document.body.appendChild(tipEl);
    }
    tipOwner = owner;
    tipEl.textContent = owner.dataset.tip;
    tipEl.style.display = "block";

    // Position below the icon (above if no room), clamped to the viewport
    const r = owner.getBoundingClientRect();
    const t = tipEl.getBoundingClientRect();
    const left = Math.max(8, Math.min(r.left + r.width / 2 - t.width / 2, window.innerWidth - t.width - 8));
    let top = r.bottom + 6;
    if (top + t.height > window.innerHeight - 8) top = r.top - t.height - 6;
    tipEl.style.left = `${left}px`;
    tipEl.style.top = `${top}px`;
  }

  function hideTip() {
    if (tipEl) tipEl.style.display = "none";
    tipOwner = null;
    tipPinned = false;
  }

  function setupInfoTooltip(el) {
    el.addEventListener("mouseenter", () => { if (!tipPinned) showTip(el); });
    el.addEventListener("mouseleave", () => { if (!tipPinned) hideTip(); });
    const toggle = e => {
      e.preventDefault();
      e.stopPropagation();
      if (tipPinned && tipOwner === el) { hideTip(); return; }
      showTip(el);
      tipPinned = true;
    };
    el.addEventListener("click", toggle);
    el.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") toggle(e); });
  }

  document.addEventListener("click", e => {
    if (tipPinned && !tipEl?.contains(e.target)) hideTip();
  });
  document.addEventListener("keydown", e => { if (e.key === "Escape") hideTip(); });

  function injectStyles() {
    if (document.getElementById("wrs-styles")) return;
    const style = document.createElement("style");
    style.id = "wrs-styles";
    style.textContent = `
      .wrs-info { display:inline-flex; align-items:center; cursor:pointer; }
      .wrs-info:focus-visible { outline:2px solid var(--primary, #0075e3); border-radius:50%; }
      .wrs-reason {
        flex:1; min-width:0; margin-left:0.5rem;
        font-size:11px; line-height:1.3; white-space:normal; overflow-wrap:anywhere;
        color:var(--content_p2, #72767d);
      }
      #wrs-tooltip {
        display:none; position:fixed; z-index:10000; max-width:260px;
        padding:6px 10px; border-radius:6px;
        background:var(--background_default_inverse, #202124);
        color:var(--content_default_inverse, #fff);
        font-size:12px; line-height:1.4;
        box-shadow:0 2px 8px rgba(0,0,0,.3);
      }
      #wrs-tab { display:flex; flex-direction:column; gap:8px; padding:8px 0; }
      #wrs-tab .wrs-title { font-size:14px; font-weight:600; }
      #wrs-tab .wrs-version { font-size:11px; margin-left:11px; color:#aaa; }
      #wrs-tab .wrs-field { border:1px solid silver; border-radius:4px; padding:0 8px 8px; margin:0; display:flex; flex-direction:column; gap:6px; }
      #wrs-tab .wrs-field legend { width:auto; margin:0; padding:0 4px; border:none; font-size:13px; font-weight:600; }
      #wrs-tab .wrs-cb { display:flex; align-items:center; gap:4px; }
      #wrs-tab .wrs-cb input { margin:0; cursor:pointer; }
      #wrs-tab .wrs-cb label { margin:0; font-weight:normal; cursor:pointer; }
      #wrs-tab .wrs-sample { flex:none; margin-left:auto; }
      #wrs-tab .wrs-hint { font-size:12px; line-height:1.4; color:var(--content_p2, #6c7680); }
    `;
    document.head.appendChild(style);
  }

  function removeButton() {
    hideTip();
    const el = document.getElementById("wrs-container");
    if (el) el.remove();
  }

  // ---------------------------------------------------------------------------
  // One-way layer
  // Shows "B →" / "A →" on one-way segments in the visible area, on the spot
  // where WME draws its small one-way arrow (middle of each geometry part).
  // The label is an SVG image, so it can be rotated along the segment.
  // Features are removed by id before redrawing (removeAllFeaturesFromLayer
  // leaves them in the SDK's internal feature map, see Color Speeds).
  // ---------------------------------------------------------------------------
  const ONEWAY_LAYER = "Reverse Segment";
  const ONEWAY_MIN_ZOOM = 16;
  const ONEWAY_MIN_PART_PX = 40; // shorter geometry parts get no label
  const ONEWAY_LABEL = { width: 34, height: 16 };
  const ONEWAY_COLORS = { A: "#1a73e8", B: "#e8710a" };
  const EARTH_RADIUS = 6378137;
  const onewayFeatureIds = new Set();
  const onewayGraphics = {};

  function getOnewaySettings() {
    const s = loadSettings();
    return { markBtoA: s.markBtoA ?? true, markAtoB: s.markAtoB ?? false, visible: s.onewayLayerVisible ?? false };
  }

  function updateSetting(key, value) {
    const settings = loadSettings();
    settings[key] = value;
    saveSettings(settings);
  }

  // from = start of travel ("A" or "B"); flipped = label turned by 180° to stay readable
  function getOnewayGraphic(from, flipped) {
    const key = `${from}${flipped ? "-" : "+"}`;
    if (!onewayGraphics[key]) {
      const { width, height } = ONEWAY_LABEL;
      const text = flipped ? `← ${from}` : `${from} →`;
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
        + `<rect x="0.75" y="0.75" width="${width - 1.5}" height="${height - 1.5}" rx="${(height - 1.5) / 2}"`
        + ` fill="${ONEWAY_COLORS[from]}" stroke="#fff" stroke-width="1.5"/>`
        + `<text x="${width / 2}" y="${height / 2 + 4}" text-anchor="middle"`
        + ` font-family="Arial, sans-serif" font-size="11" font-weight="bold" fill="#fff">${text}</text>`
        + "</svg>";
      onewayGraphics[key] = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    }
    return onewayGraphics[key];
  }

  // Web Mercator (the map projection), so angles and lengths match the screen
  const DEG = Math.PI / 180;
  const toMercator = ([lon, lat]) => [EARTH_RADIUS * (lon * DEG), EARTH_RADIUS * Math.log(Math.tan(Math.PI / 4 + (lat * DEG) / 2))];

  function getOnewayFeatures(seg, from, metersPerPixel, extent) {
    // Geometry in driving direction
    const coords = from === "B" ? [...seg.geometry.coordinates].reverse() : seg.geometry.coordinates;
    const [minLon, minLat, maxLon, maxLat] = extent;
    const features = [];
    for (let i = 0; i < coords.length - 1; i++) {
      const [x1, y1] = toMercator(coords[i]);
      const [x2, y2] = toMercator(coords[i + 1]);
      if (Math.hypot(x2 - x1, y2 - y1) / metersPerPixel < ONEWAY_MIN_PART_PX) continue;
      const mid = [(coords[i][0] + coords[i + 1][0]) / 2, (coords[i][1] + coords[i + 1][1]) / 2];
      if (mid[0] < minLon || mid[0] > maxLon || mid[1] < minLat || mid[1] > maxLat) continue;
      // Clockwise degrees on screen (y points down), 0 = east
      const angle = Math.atan2(-(y2 - y1), x2 - x1) / DEG;
      const flipped = Math.abs(angle) > 90;
      features.push({
        type: "Feature",
        id: `wrs-oneway-${seg.id}-${i}`,
        geometry: { type: "Point", coordinates: mid },
        properties: {
          styleName: "wrsOneway",
          graphic: getOnewayGraphic(from, flipped),
          rotation: flipped ? angle - 180 * Math.sign(angle) : angle,
        },
      });
    }
    return features;
  }

  async function clearOnewayLayer() {
    if (!onewayFeatureIds.size) return;
    try { await sdk.Map.removeFeaturesFromLayer({ featureIds: [...onewayFeatureIds], layerName: ONEWAY_LAYER }); } catch (e) { console.warn("[WME RS] removeFeaturesFromLayer", e); }
    onewayFeatureIds.clear();
  }

  async function drawOnewayLayer() {
    await clearOnewayLayer();
    const { markBtoA, markAtoB, visible } = getOnewaySettings();
    if (!onewayVisible || !visible || (!markBtoA && !markAtoB)) return;
    const zoom = await sdk.Map.getZoomLevel();
    if (zoom < ONEWAY_MIN_ZOOM) return;
    const extent = await sdk.Map.getMapExtent();
    const metersPerPixel = (2 * Math.PI * EARTH_RADIUS) / 256 / 2 ** zoom;

    const features = [];
    for (const seg of await sdk.DataModel.Segments.getAll()) {
      if (!seg.geometry || seg.isTwoWay) continue;
      if (seg.isBtoA && markBtoA) features.push(...getOnewayFeatures(seg, "B", metersPerPixel, extent));
      else if (seg.isAtoB && markAtoB) features.push(...getOnewayFeatures(seg, "A", metersPerPixel, extent));
    }
    if (!features.length) return;

    try {
      await sdk.Map.addFeaturesToLayer({ features, layerName: ONEWAY_LAYER });
      for (const f of features) onewayFeatureIds.add(f.id);
    } catch (e) {
      // One broken feature must not hide all others
      console.warn("[WME RS] addFeaturesToLayer, adding one by one", e);
      for (const feature of features) {
        try {
          await sdk.Map.addFeatureToLayer({ feature, layerName: ONEWAY_LAYER });
          onewayFeatureIds.add(feature.id);
        } catch (e2) { console.warn("[WME RS] addFeatureToLayer", feature.id, e2); }
      }
    }
  }

  // Map events come in bursts: redraw once after they settle, never twice at the same time
  let onewayTimer = null;
  let onewayRunning = false;
  let onewayPending = false;
  // Kept in memory, so map events cost nothing while the layer is off
  let onewayVisible = false;

  function scheduleOnewayRedraw() {
    // Layer off and nothing left to remove: no timer, no data model access
    if (!onewayVisible && !onewayFeatureIds.size) return;
    clearTimeout(onewayTimer);
    onewayTimer = setTimeout(redrawOnewayLayer, 150);
  }

  async function redrawOnewayLayer() {
    if (onewayRunning) { onewayPending = true; return; }
    onewayRunning = true;
    try { await drawOnewayLayer(); } catch (e) { console.warn("[WME RS] one-way layer", e); } finally {
      onewayRunning = false;
      if (onewayPending) { onewayPending = false; scheduleOnewayRedraw(); }
    }
  }

  async function initOnewayLayer() {
    await sdk.Map.addLayer({
      layerName: ONEWAY_LAYER,
      styleContext: {
        graphic: context => context?.feature?.properties?.graphic,
        rotation: context => context?.feature?.properties?.rotation,
      },
      styleRules: [{
        predicate: properties => properties.styleName === "wrsOneway",
        style: {
          externalGraphic: "${graphic}",
          graphicWidth: ONEWAY_LABEL.width,
          graphicHeight: ONEWAY_LABEL.height,
          graphicOpacity: 1,
          rotation: "${rotation}",
        },
      }],
    });
    try { await sdk.Map.setLayerZIndex({ layerName: ONEWAY_LAYER, zIndex: 2105 }); } catch (e) { console.warn("[WME RS] setLayerZIndex", e); }

    // Layer switch in the layers menu (category Scripts)
    const { visible } = getOnewaySettings();
    onewayVisible = visible;
    await sdk.LayerSwitcher.addLayerCheckbox({ name: ONEWAY_LAYER, isChecked: visible });
    await sdk.Map.setLayerVisibility({ layerName: ONEWAY_LAYER, visibility: visible });
    sdk.Events.on({
      eventName: "wme-layer-checkbox-toggled",
      eventHandler: async payload => {
        if (payload.name !== ONEWAY_LAYER) return;
        onewayVisible = payload.checked;
        updateSetting("onewayLayerVisible", payload.checked);
        await sdk.Map.setLayerVisibility({ layerName: ONEWAY_LAYER, visibility: payload.checked });
        scheduleOnewayRedraw();
      },
    });

    const redrawEvents = ["wme-map-move-end", "wme-map-zoom-changed", "wme-map-data-loaded", "wme-after-edit", "wme-after-undo", "wme-after-redo-clear"];
    for (const eventName of redrawEvents) {
      try { sdk.Events.on({ eventName, eventHandler: scheduleOnewayRedraw }); } catch (e) { console.warn("[WME RS] event", eventName, e); }
    }
    scheduleOnewayRedraw();
  }

  // ---------------------------------------------------------------------------
  // Script tab "Reverse"
  // ---------------------------------------------------------------------------
  async function initScriptTab() {
    const { tabLabel, tabPane } = await sdk.Sidebar.registerScriptTab();
    tabLabel.textContent = "Reverse";
    tabLabel.title = SCRIPT_NAME;
    tabPane.innerHTML = `
      <div id="wrs-tab">
        <div>
          <span class="wrs-title">${SCRIPT_NAME}</span>
          <span class="wrs-version">${SCRIPT_VERSION}</span>
        </div>
        <fieldset class="wrs-field">
          <legend>One-way layer</legend>
          <div class="wrs-cb">
            <input type="checkbox" id="wrs-mark-btoa">
            <label for="wrs-mark-btoa">Mark B→A one-way segments</label>
            <img class="wrs-sample" src="${getOnewayGraphic("B", false)}" alt="B →">
          </div>
          <div class="wrs-cb">
            <input type="checkbox" id="wrs-mark-atob">
            <label for="wrs-mark-atob">Mark A→B one-way segments</label>
            <img class="wrs-sample" src="${getOnewayGraphic("A", false)}" alt="A →">
          </div>
          <div class="wrs-hint">
            Turn the layer on in the layers menu under Scripts ("${ONEWAY_LAYER}").
            Labels are shown from zoom ${ONEWAY_MIN_ZOOM} in the visible area.
          </div>
        </fieldset>
      </div>
    `;
    const settings = getOnewaySettings();
    for (const [id, key] of [["wrs-mark-btoa", "markBtoA"], ["wrs-mark-atob", "markAtoB"]]) {
      const cb = tabPane.querySelector(`#${id}`);
      cb.checked = settings[key];
      cb.addEventListener("change", () => {
        updateSetting(key, cb.checked);
        scheduleOnewayRedraw();
      });
    }

    // Same side padding as other script tabs (e.g. URComments-Enhanced)
    try { await W.userscripts?.waitForElementConnected(tabPane); } catch (e) { /* padding is cosmetic */ }
    if (tabPane.parentElement) Object.assign(tabPane.parentElement.style, { width: "auto", padding: "0 15px" });
  }

  // ---------------------------------------------------------------------------
  // Bootstrap
  // ---------------------------------------------------------------------------
  async function bootstrap() {
    await window.SDK_INITIALIZED;

    W = window.W;
    am = W.model.actionManager;

    // Install am.add hook now that am is available
    if (!am.__wmeToolsHooked) {
      const _origAdd = am.add.bind(am);
      am.add = function wrsAdd(action) {
        const r = _origAdd(action);
        try { _cache(action); } catch (e) { /* caching is best effort */ }
        return r;
      };
      am.__wmeToolsHooked = true;
    }
    patchUndoForGroups();

    sdk = getWmeSdk({ scriptId: "wme-reverse-segment", scriptName: SCRIPT_NAME, mode: "async" });

    if (!await sdk.State.isReady()) await sdk.Events.once({ eventName: "wme-ready" });

    sdk.Events.on({
      eventName: "wme-selection-changed",
      eventHandler: async() => {
        removeButton();
        const sel = await sdk.Editing.getSelection();
        if (sel && sel.objectType === "segment" && sel.ids.length === 1) {
          setTimeout(injectButton, 300);
        }
      },
    });

    console.log("[WME RS] WME Reverse Segment ready.");

    // Expose reverseSegment on window for manual console use
    window.wmeRS = {
      reverseSegment: segmentId => reverseSegment(segmentId, sdk),
    };

    await initShortcut();
    // Layer and tab are extras: a failure there must not stop the reverse function
    try { await initOnewayLayer(); } catch (e) { console.error("[WME RS] one-way layer", e); }
    try { await initScriptTab(); } catch (e) { console.error("[WME RS] script tab", e); }
    showChangeLog();
  }

  // ---------------------------------------------------------------------------
  // Changelog: shows the entries newer than the last seen version once per update
  // ---------------------------------------------------------------------------
  function compareVersions(a, b) {
    const pa = a.split(".").map(Number);
    const pb = b.split(".").map(Number);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d;
    }
    return 0;
  }

  function showChangeLog() {
    if (!WazeWrap?.Ready) { setTimeout(showChangeLog, 200); return; }

    const settings = loadSettings();
    const previousVersion = settings.version;
    if (previousVersion === SCRIPT_VERSION) return;

    // Fresh install or unknown previous version: only show the current release
    const entries = previousVersion
      ? changeLog.filter(c => compareVersions(c.version, previousVersion) > 0 && compareVersions(c.version, SCRIPT_VERSION) <= 0)
      : changeLog.filter(c => c.version === SCRIPT_VERSION);

    if (entries.length) {
      const html = `<ul>${entries.map(c => `<li>v${c.version}: ${c.message}</li>`).join("")}</ul>`;
      WazeWrap.Interface.ShowScriptUpdate(SCRIPT_NAME, SCRIPT_VERSION, html, GREASYFORK_URL, "");
    }

    settings.version = SCRIPT_VERSION;
    saveSettings(settings);
  }

  // Inject styles
  injectStyles();
  bootstrap();
})();
